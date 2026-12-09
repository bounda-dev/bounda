import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { CommandUpcastContext } from "../../modules/upcast.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;

interface HandlerArgs {
  readonly command: { readonly type: string; readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
  readonly idempotencyKey: string;
}

// Every command run, `PayOrder:{"orderId":"o-1","amount":5}`; what each upcast was told; the
// `idempotencyKey` each payment run got; what fails while it is in `failing`.
const ran: string[] = [];
const upcasts: CommandUpcastContext[] = [];
const keys: string[] = [];
const failing = new Set<string>();

const command = (
  fields: (args: CommandPayloadArgs) => object,
  run: (args: HandlerArgs) => unknown[] = () => [],
) => ({
  module: {
    payload: (args: CommandPayloadArgs) =>
      args.z.object({ orderId: args.notPersonal(args.z.string()), ...fields(args) }),
    handler: (args: HandlerArgs) => {
      if (failing.has(args.command.type)) throw new ValidationError(`${args.command.type}`, []);
      ran.push(`${args.command.type}:${JSON.stringify(args.command.payload)}`);
      return run(args);
    },
  },
});

// A payment: a provider that is down fails it for a while, the key it was given kept.
const payment = (fields: (args: CommandPayloadArgs) => object) =>
  command(fields, ({ command: { payload }, events, idempotencyKey }) => {
    keys.push(idempotencyKey);
    if (failing.has("provider")) throw new Error("the payment provider is down");
    return [events.orderPaid?.({ amount: payload.amount ?? payload.total })];
  });

const upcast =
  (to: (payload: Record<string, unknown>) => object) =>
  (payload: Record<string, unknown>, context: CommandUpcastContext) => {
    upcasts.push(context);
    return to(payload);
  };

const totalToAmount = upcast(({ orderId, total }) => ({ orderId, amount: total }));

const atToWhen = upcast(({ orderId, at }) => ({ orderId, when: at }));

const amount = ({ z, notPersonal }: CommandPayloadArgs) => ({ amount: notPersonal(z.number()) });

const note = ({ z, person, personal }: CommandPayloadArgs) => ({
  customerId: person(z.string()),
  note: personal(z.string()),
});

// What pays for a noted order, under the name the version gives the payment.
const payOnOrderNoted = (pay: string, payload: (orderId: string) => object) => ({
  module: {
    handler: async ({
      event,
      commands,
    }: {
      event: StoredEvent;
      commands: Record<string, (payload: object) => Promise<unknown>>;
    }) => {
      await commands[pay]?.(payload(event.aggregateId));
    },
  },
});

const app = (
  commands: Readonly<Record<string, unknown>>,
  pay: ReturnType<typeof payOnOrderNoted>,
): Registry =>
  stamped({
    aggregates: {
      order: {
        events: {
          orderPaid: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ amount: notPersonal(z.number()) }),
            evolve: ({ state }: { state: object }) => state,
          },
          orderNoted: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        commands,
        policies: { payOnOrderNoted: pay },
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const noteOrder = command(note, ({ events }) => [events.orderNoted?.({})]);

// Before the change: an order is settled with a `total`, archived, reminded `at` a time and noted.
const before = app(
  {
    settleOrder: payment(({ z, notPersonal }) => ({ total: notPersonal(z.number()) })),
    archiveOrder: command(() => ({})),
    remindOrder: command(({ z, notPersonal }) => ({ at: notPersonal(z.string()) })),
    noteOrder,
  },
  payOnOrderNoted("settleOrder", (orderId) => ({ orderId, total: 1 })),
);

// After it: `SettleOrder` is `PayOrder`, which takes an `amount`; a reminder takes `when`; a note
// is `AnnotateOrder`; archiving is gone, and a refund is new.
const after = app(
  {
    payOrder: {
      ...payment(amount),
      upcasts: { formerly: ["SettleOrder"], upcasts: [totalToAmount] },
    },
    remindOrder: {
      ...command(({ z, notPersonal }) => ({ when: notPersonal(z.string()) })),
      upcasts: { upcasts: [atToWhen] },
    },
    annotateOrder: { ...noteOrder, upcasts: { formerly: ["NoteOrder"] } },
    refundOrder: command(() => ({})),
  },
  payOnOrderNoted("payOrder", (orderId) => ({ orderId, amount: 1 })),
);

// And back: `PayOrder` is `SettleOrder` again, still taking an `amount`, and a note `NoteOrder`.
const back = app(
  {
    settleOrder: {
      ...payment(amount),
      upcasts: { formerly: ["PayOrder"], upcasts: [totalToAmount] },
    },
    remindOrder: after.aggregates.order?.commands.remindOrder,
    noteOrder: { ...noteOrder, upcasts: { formerly: ["AnnotateOrder"] } },
    refundOrder: command(() => ({})),
  },
  payOnOrderNoted("settleOrder", (orderId) => ({ orderId, amount: 1 })),
);

// The data an app runs on, opened by each start as a restart opens it.
interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
  upcasts.length = 0;
  keys.length = 0;
  failing.clear();
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return { open: () => adapter, personalData: {} };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-command-evolution-"));
  directories.push(directory);
  return {
    open: () => {
      const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

let starts = 0;

// An instance of the app, with ids of its own, as each instance over one store has. A failed
// reaction is retried an hour later, up to five times.
const start = async (store: Store, registry: Registry, now = START) => {
  starts += 1;
  const clock = createFixedClock(now);
  const started = await createApp<Registry>({
    registry,
    config: {
      storage: store.open(),
      runtime: {
        policies: { retry: { strategy: "fixed", baseDelay: "1h", maxAttempts: 5 } },
        personalData: store.personalData,
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => started.stop());
  return { app: started, clock };
};

const send = (
  app: BoundaApp<Registry>,
  type: string,
  payload: object,
  options?: object,
): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object, options?: object) => Promise<StoredDispatch>>)[
    type
  ]?.(payload, options) as Promise<StoredDispatch>;

// The scheduled commands as stored: their name, schema version and attempts.
const scheduledOf = async (store: Store) =>
  (await (await store.open().createStorage()).scheduler.list()).map(
    ({ command: { type }, schemaVersion, attempts }) => `${type}@${schemaVersion}:${attempts}`,
  );

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an app whose commands were renamed or changed, on %s", (_name, storeOf) => {
  it("runs what the code before scheduled as the commands they became, through their upcasts, after a restart too", async () => {
    const store = storeOf();
    const older = await start(store, before);
    await send(older.app, "settleOrder", { orderId: "o-1", total: 5 }, { delay: "1h" });
    await send(older.app, "remindOrder", { orderId: "o-1", at: "noon" }, { delay: "2h" });
    await older.app.stop();

    const newer = await start(store, after);
    newer.clock.advance(HOUR);
    await newer.app.runUntilIdle();
    expect(ran).toEqual(['PayOrder:{"orderId":"o-1","amount":5}']);
    expect(upcasts).toEqual([
      { type: "SettleOrder", aggregateId: "o-1", timestamp: START.toISOString() },
    ]);
    await newer.app.stop();

    const restarted = await start(store, after, new Date(START.getTime() + 2 * HOUR));
    await restarted.app.runUntilIdle();
    expect(ran).toEqual([
      'PayOrder:{"orderId":"o-1","amount":5}',
      'RemindOrder:{"orderId":"o-1","when":"noon"}',
    ]);
    expect(await restarted.app.deadLetters.list()).toEqual([]);
    expect(await scheduledOf(store)).toEqual([]);
  });

  it("retries, as the command it became, a letter the code before filed, which it hands out under the current name", async () => {
    const store = storeOf();
    const older = await start(store, before);
    failing.add("SettleOrder");
    await send(older.app, "settleOrder", { orderId: "o-1", total: 7 }, { delay: "1h" });
    older.clock.advance(HOUR);
    await older.app.runUntilIdle();
    await older.app.stop();
    failing.clear();

    const newer = await start(store, after, new Date(START.getTime() + HOUR));
    const [letter] = await newer.app.deadLetters.list();
    expect(letter).toMatchObject({
      kind: "scheduled",
      handler: "PayOrder",
      eventType: "PayOrder",
      aggregateType: "order",
      payload: { orderId: "o-1", total: 7 },
      schemaVersion: 1,
      scheduledAt: START.toISOString(),
    });
    expect(await newer.app.deadLetters.retry(letter?.id ?? "")).toMatchObject({
      status: "retried",
    });
    expect(ran).toEqual(['PayOrder:{"orderId":"o-1","amount":7}']);
  });

  it("waits, in code from before, for what newer code scheduled, while newer code runs what it scheduled and letters a command it removed", async () => {
    const store = storeOf();
    const older = await start(store, before);
    await send(older.app, "archiveOrder", { orderId: "o-1" }, { delay: "1h" });
    const newer = await start(store, after);
    await send(newer.app, "payOrder", { orderId: "o-1", amount: 3 }, { delay: "1h" });
    await send(newer.app, "remindOrder", { orderId: "o-1", when: "noon" }, { delay: "1h" });
    await send(newer.app, "refundOrder", { orderId: "o-1" }, { delay: "1h" });

    // Archived as it was scheduled; a payment renamed, a reminder in a newer version and a refund
    // added since it started wait for the code that knows them.
    older.clock.advance(HOUR);
    await older.app.runUntilIdle();
    expect(ran).toEqual(['ArchiveOrder:{"orderId":"o-1"}']);
    expect(await older.app.deadLetters.list()).toEqual([]);
    expect((await scheduledOf(store)).sort()).toEqual([
      "PayOrder@2:0",
      "RefundOrder@1:0",
      "RemindOrder@2:0",
    ]);

    await send(older.app, "archiveOrder", { orderId: "o-2" }, { delay: "1h" });
    newer.clock.advance(3 * HOUR);
    await newer.app.runUntilIdle();
    expect(ran.slice(1).sort()).toEqual([
      'PayOrder:{"orderId":"o-1","amount":3}',
      'RefundOrder:{"orderId":"o-1"}',
      'RemindOrder:{"orderId":"o-1","when":"noon"}',
    ]);
    expect(await newer.app.deadLetters.list()).toMatchObject([
      {
        kind: "scheduled",
        eventType: "ArchiveOrder",
        aggregateType: "",
        errorCode: "NOT_FOUND",
        errorType: "terminal",
      },
    ]);
    expect(await scheduledOf(store)).toEqual([]);
  });

  it("keeps a command's identity across a rename and back: its remembered answer, its marks and the ids of a reaction's commands", async () => {
    const store = storeOf();
    const noted = { orderId: "o-1", customerId: "c-1", note: "ring twice" };
    const once = { idempotencyKey: "note-o-1" };
    failing.add("provider");
    const first = await start(store, before);
    const answer = await send(first.app, "noteOrder", noted, once);
    await first.app.runUntilIdle();
    await first.app.stop();

    // An answer sealed under other marks than the app's is erased: answered, the marks held.
    const renamed = await start(store, after, new Date(START.getTime() + 2 * HOUR));
    expect(await send(renamed.app, "annotateOrder", noted, once)).toEqual(answer);
    await renamed.app.runUntilIdle();
    await renamed.app.stop();

    failing.clear();
    const backAgain = await start(store, back, new Date(START.getTime() + 4 * HOUR));
    expect(await send(backAgain.app, "noteOrder", noted, once)).toEqual(answer);
    await backAgain.app.runUntilIdle();
    // The payment the reaction sends got one key from each version that ran it.
    expect(ran.filter((run) => !run.startsWith("NoteOrder:"))).toEqual([
      'SettleOrder:{"orderId":"o-1","total":1}',
      'PayOrder:{"orderId":"o-1","amount":1}',
      'SettleOrder:{"orderId":"o-1","amount":1}',
    ]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  it("takes a delayed command sent again under its new name, with its key, as the one scheduled, and runs it once", async () => {
    const store = storeOf();
    const noted = { orderId: "o-1", customerId: "c-1", note: "ring twice" };
    const once = { idempotencyKey: "note-o-1", delay: "1h" };
    const older = await start(store, before);
    const answer = await send(older.app, "noteOrder", noted, once);
    await older.app.stop();

    const newer = await start(store, after, new Date(START.getTime() + HOUR));
    expect(await send(newer.app, "annotateOrder", noted, once)).toEqual(answer);
    expect(await scheduledOf(store)).toEqual(["NoteOrder@1:0"]);
    await newer.app.runUntilIdle();
    expect(ran.filter((run) => run.startsWith("AnnotateOrder:"))).toHaveLength(1);
    expect(ran.filter((run) => run.startsWith("NoteOrder:"))).toEqual([]);
  });

  it("refuses a start that takes the former name of a command as a new one", async () => {
    const store = storeOf();
    await (await start(store, before)).app.stop();
    await (await start(store, after)).app.stop();
    const reused = app(
      {
        ...after.aggregates.order?.commands,
        payOrder: payment(amount),
        settleOrder: command(() => ({})),
      },
      payOnOrderNoted("payOrder", (orderId) => ({ orderId, amount: 1 })),
    );
    const refused = start(store, reused);
    await expect(refused).rejects.toBeInstanceOf(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'the store holds "PayOrder" and "SettleOrder" as names of one command',
    );
  });
});
