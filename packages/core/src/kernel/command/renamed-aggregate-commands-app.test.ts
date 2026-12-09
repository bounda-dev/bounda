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
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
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

// Every command run, `PayPurchase:{"orderId":"o-1","amount":5}`; the `idempotencyKey` each payment
// run got; what fails while it is in `failing`.
const ran: string[] = [];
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

const payment = (fields: (args: CommandPayloadArgs) => object) =>
  command(fields, ({ command: { payload }, events, idempotencyKey }) => {
    keys.push(idempotencyKey);
    if (failing.has("provider")) throw new Error("the payment provider is down");
    return [events.orderPaid?.({ amount: payload.amount ?? payload.total })];
  });

const note = ({ z, person, personal }: CommandPayloadArgs) => ({
  customerId: person(z.string()),
  note: personal(z.string()),
});

const noting = command(note, ({ events }) => [events.orderNoted?.({})]);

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
  name: string,
  state: object,
  commands: Readonly<Record<string, unknown>>,
  pay: ReturnType<typeof payOnOrderNoted>,
): Registry =>
  stamped({
    aggregates: {
      [name]: {
        state,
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

// Before: the aggregate `order` settles with a `total` and notes.
const before = app(
  "order",
  { initialState: {} },
  {
    settleOrder: payment(({ z, notPersonal }) => ({ total: notPersonal(z.number()) })),
    noteOrder: noting,
  },
  payOnOrderNoted("settleOrder", (orderId) => ({ orderId, total: 1 })),
);

// After: the aggregate is `purchase`, whose commands are renamed too: `SettleOrder` is
// `PayPurchase`, which takes an `amount`, and `NoteOrder` is `AnnotatePurchase`.
const after = app(
  "purchase",
  { initialState: {}, aggregateId: "orderId", formerly: ["order"] },
  {
    payPurchase: {
      ...payment(({ z, notPersonal }) => ({ amount: notPersonal(z.number()) })),
      upcasts: {
        formerly: ["SettleOrder"],
        upcasts: [({ orderId, total }: Record<string, unknown>) => ({ orderId, amount: total })],
      },
    },
    annotatePurchase: { ...noting, upcasts: { formerly: ["NoteOrder"] } },
  },
  payOnOrderNoted("payPurchase", (orderId) => ({ orderId, amount: 1 })),
);

interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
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

const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-renamed-aggregate-commands-"));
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

// An instance of the app, with ids of its own. A failed reaction is retried an hour later.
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

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an app that renamed an aggregate and its commands at once, on %s", (_name, storeOf) => {
  it("runs, and hands out, under the names of now what the code before scheduled and dead-lettered", async () => {
    const store = storeOf();
    const older = await start(store, before);
    await send(older.app, "settleOrder", { orderId: "o-1", total: 7 }, { delay: "1m" });
    await send(older.app, "settleOrder", { orderId: "o-2", total: 5 }, { delay: "1h" });
    failing.add("SettleOrder");
    older.clock.advance(60_000);
    await older.app.runUntilIdle();
    await older.app.stop();
    failing.clear();

    const newer = await start(store, after, new Date(START.getTime() + HOUR));
    const letters = await newer.app.deadLetters.list({ handler: "PayPurchase" });
    expect(letters).toMatchObject([
      {
        kind: "scheduled",
        handler: "PayPurchase",
        eventType: "PayPurchase",
        aggregateType: "purchase",
        aggregateId: "o-1",
        payload: { orderId: "o-1", total: 7 },
        schemaVersion: 1,
      },
    ]);
    expect(await newer.app.deadLetters.count({ handler: "SettleOrder" })).toBe(1);
    await newer.app.deadLetters.retry(letters[0]?.id ?? "");
    await newer.app.runUntilIdle();
    expect(ran).toEqual([
      'PayPurchase:{"orderId":"o-1","amount":7}',
      'PayPurchase:{"orderId":"o-2","amount":5}',
    ]);
    const paid = (
      await (await store.open().createStorage()).eventStore.readAll({ afterPosition: 0, limit: 10 })
    )
      .filter(({ type }) => type === "OrderPaid")
      .map(({ aggregateType, aggregateId }) => `${aggregateType}:${aggregateId}`);
    // The streams stay under the aggregate's identity, whichever code wrote them.
    expect(paid).toEqual(["order:o-1", "order:o-2"]);
  });

  it("keeps the commands' remembered answers, their marks and the ids of a reaction's commands across the rename", async () => {
    const store = storeOf();
    const noted = { orderId: "o-1", customerId: "c-1", note: "ring twice" };
    const once = { idempotencyKey: "note-o-1" };
    failing.add("provider");
    const first = await start(store, before);
    const answer = await send(first.app, "noteOrder", noted, once);
    await first.app.runUntilIdle();
    await first.app.stop();

    failing.clear();
    const renamed = await start(store, after, new Date(START.getTime() + 2 * HOUR));
    // An answer sealed under other marks than the app's would read as erased.
    expect(await send(renamed.app, "annotatePurchase", noted, once)).toEqual({
      ...answer,
      aggregateType: "purchase",
    });
    await renamed.app.runUntilIdle();
    expect(ran.filter((run) => !run.startsWith("NoteOrder:"))).toEqual([
      'SettleOrder:{"orderId":"o-1","total":1}',
      'PayPurchase:{"orderId":"o-1","amount":1}',
    ]);
    // The payment the reaction sends got the same key from each version that ran it.
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });
});
