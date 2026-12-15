import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { PersonalKeyStore } from "../../adapter/storage/personal-key-store.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { expectForgotten } from "../../testing/expect-forgotten.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";
import {
  BACKFILL_EXPIRY_MS,
  BACKFILL_FOLLOW_INTERVAL_MS,
  BACKFILL_LEASE_MS,
  BACKFILL_PREFIX,
} from "./backfill.ts";
import { HOLD_MS } from "./hold.ts";

const START = new Date("2026-05-01T00:00:00.000Z");
const MINUTE_MS = 60_000;

interface Marks {
  // Which fields of the registry are marked: none before the marks, the email and address after,
  // and the name too for marks that change once more.
  readonly email: boolean;
  readonly name?: boolean;
}

// Toggled by a test: the policy, and the reminder when it runs, fail and quote the email.
const failing = { greet: false, remind: false };

const registryOf = ({ email, name = false }: Marks): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                email: email ? personal(z.email()) : notPersonal(z.email()),
                name: name ? personal(z.string()) : notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  email: notPersonal(z.email()),
                  name: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string; name: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [
                events.customerRegistered?.({
                  email: command.payload.email,
                  name: command.payload.name,
                }),
              ],
            },
          },
          remindCustomer: {
            module: {
              payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  email: email ? personal(z.email()) : notPersonal(z.email()),
                }),
              handler: ({ command }: { command: { payload: { email: string } } }) => {
                if (failing.remind) {
                  throw new ValidationError(`cannot remind ${command.payload.email}`, []);
                }
                return [];
              },
            },
          },
        },
        policies: {
          greetOnRegistered: {
            module: {
              on: "CustomerRegistered",
              handler: async ({ event }: { event: { payload: { email: string | null } } }) => {
                if (failing.greet) {
                  throw new ValidationError(`cannot greet ${event.payload.email}`, []);
                }
              },
            },
          },
        },
        processes: {},
      },
      order: {
        state: { initialState: {} },
        events: {
          orderPlaced: {
            payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                customerId: email ? person(z.string()) : notPersonal(z.string()),
                address: email ? personal(z.string()) : notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  orderId: notPersonal(z.string()),
                  customerId: notPersonal(z.string()),
                  address: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { customerId: string; address: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [
                events.orderPlaced?.({
                  customerId: command.payload.customerId,
                  address: command.payload.address,
                }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  failing.greet = false;
  failing.remind = false;
});

const recording = () => {
  const logs: [string, string, unknown][] = [];
  const logger: Logger = {
    ...silentLogger,
    info: (message, fields) => logs.push(["info", message, fields]),
    warn: (message, fields) => logs.push(["warn", message, fields]),
    error: (message, fields) => logs.push(["error", message, fields]),
  };
  return { logs, logger };
};

interface StartArgs {
  readonly adapter: Adapter;
  readonly marks: Marks;
  readonly now?: Date;
  readonly logger?: Logger;
  readonly runtime?: RuntimeConfig;
}

let starts = 0;

const start = async ({
  adapter,
  marks,
  now = START,
  logger = silentLogger,
  runtime = {},
}: StartArgs) => {
  starts += 1;
  const clock = createFixedClock(now);
  const app = await createApp({
    registry: registryOf(marks),
    config: {
      storage: adapter,
      runtime: {
        ...runtime,
        personalData: { forgetLedger: { store: ledgerFor(adapter) }, ...runtime.personalData },
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown, options?: { readonly delay?: string }) => Promise<unknown>
  >;
  return { app, clock, commands, stop };
};

const unmarked: Marks = { email: false };
const marked: Marks = { email: true };

const raw = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 });

const registered = (events: readonly StoredEvent[]) =>
  events.filter((event) => event.type === "CustomerRegistered");

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("the backfill of personal data on %s", (_name, adapterOf) => {
  it("seals in place what events, scheduled commands and dead letters hold of fields marked after they were written", async () => {
    const adapter = adapterOf();
    const before = await start({ adapter, marks: unmarked });
    failing.greet = true;
    failing.remind = true;
    await before.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await before.commands.placeOrder?.({ orderId: "o-1", customerId: "c-2", address: "Bilbao" });
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "ada@example.com" },
      { delay: "1m" },
    );
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "ada@example.com" },
      { delay: "1d" },
    );
    before.clock.advance(MINUTE_MS);
    await before.app.runUntilIdle();
    await before.stop();
    failing.greet = false;
    failing.remind = false;
    const storage = await adapter.createStorage();
    expect(await storage.deadLetterStore.count()).toBe(2);
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();

    const { logger, logs } = recording();
    const after = await start({
      adapter,
      marks: marked,
      now: new Date(before.clock.now().getTime() + MINUTE_MS),
      logger,
    });
    expect(await after.app.getLag()).toMatchObject({
      personalDataBackfill: { position: 0, caughtUp: false },
    });
    await after.app.runUntilIdle();

    const key = await storage.personalKeys.get("c-1", "default");
    // Without a retention, nobody's activity is recorded.
    expect(await storage.persons.get("c-1")).toBeNull();
    const events = await raw(adapter);
    const [customer] = registered(events);
    expect(customer?.person).toBe("c-1");
    expect(customer?.payload).toMatchObject({
      email: { $personal: { person: "c-1", key: key?.fingerprint } },
      name: "Ada",
    });
    const order = events.find((event) => event.type === "OrderPlaced");
    expect(order?.person).toBe("c-2");
    expect(order?.payload).toMatchObject({
      customerId: "c-2",
      address: { $personal: { person: "c-2" } },
    });
    const [scheduled] = await storage.scheduler.list();
    expect(scheduled?.persons).toEqual([{ person: "c-1", fingerprint: key?.fingerprint }]);
    expect(scheduled?.command.payload).toMatchObject({ email: { $personal: { person: "c-1" } } });
    const letters = await storage.deadLetterStore.list();
    expect(letters.map((letter) => [letter.kind, letter.person]).sort()).toEqual([
      ["policy", "c-1"],
      ["scheduled", "c-1"],
    ]);
    expect(JSON.stringify(letters)).not.toContain("ada@example.com");
    expect(JSON.stringify(events)).not.toContain("ada@example.com");
    expect(await after.app.getLag()).toMatchObject({
      personalDataBackfill: { position: events.at(-1)?.position, caughtUp: true },
    });
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      expect.objectContaining({ events: 2, scheduledCommands: 1, deadLetters: 2 }),
    ]);

    const exported = await after.app.exportPersonalData("c-1");
    expect(exported.events.map((event) => event.data)).toEqual([{ email: "ada@example.com" }]);
    expect(exported.scheduledCommands.map((command) => command.data)).toEqual([
      { email: "ada@example.com" },
    ]);
    expect(exported.deadLetters.map((letter) => letter.errorMessage).sort()).toEqual([
      "cannot greet ada@example.com",
      "cannot remind ada@example.com",
    ]);

    await after.app.forget("c-1");
    expect(await storage.scheduler.list()).toEqual([]);
    expect((await storage.deadLetterStore.list()).map((letter) => letter.kind)).toEqual(["policy"]);
    expect((await after.app.deadLetters.list()).map((letter) => letter.errorMessage)).toEqual([
      null,
    ]);
    expect(
      (await after.app.exportPersonalData("c-1")).events.map((event) => event.data),
    ).toContainEqual({ email: null });
    await expectForgotten(adapter, "c-1", { values: ["ada@example.com"] });
  });

  it("seals under a key nobody holds what a person forgotten before the marks had, and gives them no key", async () => {
    const adapter = adapterOf();
    const before = await start({ adapter, marks: unmarked });
    await before.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await before.app.forget("c-1");
    await before.commands.registerCustomer?.({
      customerId: "c-2",
      email: "grace@example.com",
      name: "Grace",
    });
    await before.app.forget("c-2");
    await before.commands.registerCustomer?.({
      customerId: "c-2",
      email: "grace@again.example",
      name: "Grace",
    });
    await before.app.runUntilIdle();
    await before.stop();

    const { logger, logs } = recording();
    const after = await start({ adapter, marks: marked, logger });
    await after.app.runUntilIdle();

    const storage = await adapter.createStorage();
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    const key = await storage.personalKeys.get("c-2", "default");
    const sealedUnder = registered(await raw(adapter)).map(
      (event) => (event.payload as { email: { $personal: { key: string } } }).email.$personal.key,
    );
    expect(sealedUnder[2]).toBe(key?.fingerprint);
    expect(new Set(sealedUnder).size).toBe(3);
    const emails = async (person: string) =>
      (await after.app.exportPersonalData(person)).events
        .filter((event) => event.type === "CustomerRegistered")
        .map((event) => event.data);
    expect(await emails("c-1")).toEqual([{ email: null }]);
    expect(await emails("c-2")).toEqual([{ email: null }, { email: "grace@again.example" }]);
    expect(logs).toContainEqual([
      "warn",
      "personal data of persons forgotten before it was marked is sealed for good; the read models that project it are rebuilt",
      expect.objectContaining({ events: 2, eventTypes: ["customer.CustomerRegistered"] }),
    ]);
  });
});

describe("the backfill of personal data", () => {
  it("walks once per set of marks: a start with the same marks reseals nothing, other marks walk again", async () => {
    const adapter = memory();
    const before = await start({ adapter, marks: unmarked });
    await before.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await before.stop();
    const first = await start({ adapter, marks: marked });
    await first.app.runUntilIdle();
    await first.stop();
    const [sealed] = registered(await raw(adapter));

    const again = await start({ adapter, marks: marked });
    expect(await again.app.nextDueAt()).toBeNull();
    expect(await again.app.getLag()).toMatchObject({ personalDataBackfill: { caughtUp: true } });
    await again.app.runUntilIdle();
    expect(registered(await raw(adapter))).toEqual([sealed]);
    await again.stop();

    const storage = await adapter.createStorage();
    const rows = async () =>
      (await storage.checkpointStore.list())
        .map(({ subscriber }) => subscriber)
        .filter((subscriber) => subscriber.startsWith(BACKFILL_PREFIX));
    const before2 = await rows();
    const other = await start({ adapter, marks: { email: true, name: true } });
    expect(await other.app.getLag()).toMatchObject({ personalDataBackfill: { caughtUp: false } });
    await other.app.runUntilIdle();
    const [resealed] = registered(await raw(adapter));
    expect(resealed?.payload).toMatchObject({
      email: (sealed?.payload as { email: unknown } | undefined)?.email,
      name: { $personal: { person: "c-1" } },
    });
    // The rows of the first marks stay while an instance may still run them.
    expect(await rows()).toEqual(expect.arrayContaining(before2));
    other.clock.advance(BACKFILL_EXPIRY_MS + BACKFILL_LEASE_MS);
    await other.app.runUntilIdle();
    expect((await rows()).some((row) => before2.includes(row))).toBe(false);
  });

  it("follows the stream, sealing a follow interval later what older marks still write, and the stores again", async () => {
    const adapter = memory();
    const app = await start({ adapter, marks: marked });
    await app.app.runUntilIdle();
    const storage = await adapter.createStorage();
    // What an instance still running without the marks writes, as in a rolling deploy.
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        {
          id: "late",
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "CustomerRegistered",
          payload: { email: "ada@example.com", name: "Ada" },
          timestamp: START.toISOString(),
          metadata: {
            correlationId: "c",
            causationId: "c",
            commandId: "c",
            depth: 0,
            schemaVersion: 1,
            system: false,
          },
          person: null,
        },
      ],
    });
    await storage.scheduler.schedule({
      dedupeKey: "late",
      command: {
        type: "RemindCustomer",
        aggregateId: "c-1",
        payload: { customerId: "c-1", email: "ada@example.com" },
      },
      executeAt: new Date(START.getTime() + 86_400_000),
      scheduledAt: new Date(START.getTime() + 86_400_000),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await app.app.runUntilIdle();
    expect(JSON.stringify(await raw(adapter))).toContain("ada@example.com");
    expect(await app.app.nextDueAt()).not.toBeNull();

    app.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await app.app.runUntilIdle();
    expect(JSON.stringify(await raw(adapter))).not.toContain("ada@example.com");
    expect(JSON.stringify(await storage.scheduler.list())).not.toContain("ada@example.com");
  });

  it("lets one instance walk at a time, and hands the walk over when it stops", async () => {
    const adapter = memory();
    const before = await start({ adapter, marks: unmarked });
    for (const customerId of ["c-1", "c-2", "c-3"]) {
      await before.commands.registerCustomer?.({
        customerId,
        email: `${customerId}@example.com`,
        name: customerId,
      });
    }
    await before.stop();
    const runtime: RuntimeConfig = { dispatcher: { batchSize: 1 } };
    const one = await start({ adapter, marks: marked, runtime });
    const other = await start({ adapter, marks: marked });
    await one.app.runUntilIdle({ maxPasses: 1 });
    await other.app.runUntilIdle();
    expect(await other.app.getLag()).toMatchObject({
      personalDataBackfill: { position: 1, caughtUp: false },
    });
    expect(await other.app.nextDueAt()).toEqual(new Date(START.getTime() + BACKFILL_LEASE_MS));
    await one.stop();
    await other.app.runUntilIdle();
    expect(await other.app.getLag()).toMatchObject({
      personalDataBackfill: { position: 3, caughtUp: true },
    });
    expect(JSON.stringify(await raw(adapter))).not.toContain("@example.com");
  });

  it("holds the walk for every instance after a failure, longer after each, until one succeeds", async () => {
    let down = false;
    const inner = memory();
    // The key table refuses new keys while it is down, as a database that fails would.
    const refusing = <Keys extends PersonalKeyStore>(keys: Keys): Keys => ({
      ...keys,
      add: (...args: Parameters<PersonalKeyStore["add"]>) =>
        down ? Promise.reject(new Error("key table is down")) : keys.add(...args),
    });
    const adapter: Adapter = {
      ...inner,
      createStorage: async () => {
        const storage = await inner.createStorage();
        return {
          ...storage,
          personalKeys: refusing(storage.personalKeys),
          transact: (work) =>
            storage.transact((transaction) =>
              work({ ...transaction, personalKeys: refusing(transaction.personalKeys) }),
            ),
        };
      },
    };
    const before = await start({ adapter, marks: unmarked });
    await before.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await before.stop();
    down = true;
    const { logger, logs } = recording();
    const one = await start({ adapter, marks: marked, logger });
    await one.app.runUntilIdle();
    expect(logs).toContainEqual([
      "error",
      "personal data written before its marks could not be sealed",
      expect.objectContaining({ errorName: "Error" }),
    ]);
    expect(await one.app.nextDueAt()).toEqual(new Date(START.getTime() + HOLD_MS));
    await one.stop();

    const other = await start({ adapter, marks: marked });
    await other.app.runUntilIdle();
    expect(await other.app.getLag()).toMatchObject({ personalDataBackfill: { position: 0 } });
    expect(await other.app.nextDueAt()).toEqual(new Date(START.getTime() + HOLD_MS));
    other.clock.advance(HOLD_MS);
    await other.app.runUntilIdle();
    expect(await other.app.nextDueAt()).toEqual(new Date(START.getTime() + 3 * HOLD_MS));
    down = false;
    other.clock.advance(2 * HOLD_MS);
    await other.app.runUntilIdle();
    expect(await other.app.getLag()).toMatchObject({ personalDataBackfill: { caughtUp: true } });
    const storage = await adapter.createStorage();
    const rows = (await storage.checkpointStore.list()).map(({ subscriber }) => subscriber);
    expect(rows.some((row) => row.endsWith(":held-until") || row.endsWith(":attempts"))).toBe(
      false,
    );
  });

  it("records the activity of whom an event names once resealed, for the retention", async () => {
    const adapter = memory();
    const before = await start({ adapter, marks: unmarked });
    await before.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await before.stop();
    const after = await start({
      adapter,
      marks: marked,
      runtime: { personalData: { retention: "30d" } },
      now: new Date(START.getTime() + MINUTE_MS),
    });
    await after.app.runUntilIdle();
    const storage = await adapter.createStorage();
    expect(await storage.persons.get("c-1")).toMatchObject({
      lastActiveAt: START.toISOString(),
      forgottenAt: null,
    });
  });

  it("leaves in the clear, and says so, what names no person to seal it under", async () => {
    const adapter = memory();
    const before = await start({ adapter, marks: unmarked });
    await before.commands.placeOrder?.({ orderId: "o-1", customerId: "", address: "Bilbao" });
    await before.stop();
    const { logger, logs } = recording();
    const after = await start({ adapter, marks: marked, logger });
    await after.app.runUntilIdle();
    const order = (await raw(adapter)).find((event) => event.type === "OrderPlaced");
    expect(order).toMatchObject({ person: null, payload: { customerId: "", address: "Bilbao" } });
    expect(logs).toContainEqual([
      "warn",
      "personal data written before its marks names no person and stays in the clear",
      expect.objectContaining({ events: 1, eventTypes: ["order.OrderPlaced"] }),
    ]);
    expect(await after.app.getLag()).toMatchObject({ personalDataBackfill: { caughtUp: true } });
  });

  it("does not run without marks", async () => {
    const adapter = memory();
    const app = await start({ adapter, marks: unmarked });
    await app.commands.registerCustomer?.({
      customerId: "c-1",
      email: "ada@example.com",
      name: "Ada",
    });
    await app.app.runUntilIdle();
    expect(await app.app.getLag()).toMatchObject({ personalDataBackfill: null });
    expect(await app.app.nextDueAt()).toBeNull();
  });
});

interface Interleaved {
  readonly adapter: Adapter;
  // Runs `work` once, right after the storage's next read of the checkpoint `row`: what lands
  // between that read and what acts on it.
  readonly after: (row: string, work: () => Promise<unknown>) => void;
}

const interleaved = (inner: Adapter): Interleaved => {
  let next: { readonly row: string; readonly work: () => Promise<unknown> } | null = null;
  const get = async (target: CheckpointStore, row: string): Promise<number> => {
    const read = await target.get(row);
    const due = next;
    if (due?.row === row) {
      next = null;
      await due.work();
    }
    return read;
  };
  return {
    adapter: {
      ...inner,
      createStorage: async () => {
        const storage = await inner.createStorage();
        const checkpointStore = new Proxy(storage.checkpointStore, {
          get: (target, property, receiver) =>
            property === "get"
              ? (row: string) => get(target, row)
              : Reflect.get(target, property, receiver),
        });
        return { ...storage, checkpointStore };
      },
    },
    after: (row, work) => {
      next = { row, work };
    },
  };
};

describe("the backfill's rows of marks no instance runs any more", () => {
  const LATER = new Date(START.getTime() + BACKFILL_EXPIRY_MS + BACKFILL_LEASE_MS);

  const backfillRows = async (adapter: Adapter): Promise<readonly string[]> =>
    (await (await adapter.createStorage()).checkpointStore.list())
      .map(({ subscriber }) => subscriber)
      .filter((subscriber) => subscriber.startsWith(BACKFILL_PREFIX));

  // The rows of marks walked once and left long ago, and the one of their lease.
  const leftLongAgo = async (adapter: Adapter) => {
    const first = await start({ adapter, marks: marked });
    await first.app.runUntilIdle();
    await first.stop();
    const rows = await backfillRows(adapter);
    return { rows, lease: rows.find((row) => row.endsWith(":lease")) ?? "" };
  };

  it("keeps them once a start of those marks took their lease after a pass of other marks read them stale", async () => {
    const adapter = memory();
    const { rows, lease } = await leftLongAgo(adapter);
    const other = interleaved(adapter);
    const walking = await start({
      adapter: other.adapter,
      marks: { email: true, name: true },
      now: LATER,
    });
    // A pass reads its own marks' `started` once it read every row.
    const own = (await backfillRows(adapter)).find(
      (row) => row.endsWith(":lease") && row !== lease,
    );
    other.after(own?.replace(/:lease$/, ":started") ?? "", () =>
      start({ adapter, marks: marked, now: LATER }),
    );
    await walking.app.runUntilIdle();
    const storage = await adapter.createStorage();
    expect(await storage.checkpointStore.get(lease)).toBe(LATER.getTime() + BACKFILL_LEASE_MS);
    expect(await backfillRows(adapter)).toEqual(expect.arrayContaining([...rows]));
  });

  it("lets a start of those marks take their lease again when a pass of other marks removed it as the start read it", async () => {
    const adapter = memory();
    const { rows, lease } = await leftLongAgo(adapter);
    const walking = await start({ adapter, marks: { email: true, name: true }, now: LATER });
    const starting = interleaved(adapter);
    starting.after(lease, () => walking.app.runUntilIdle());
    await start({ adapter: starting.adapter, marks: marked, now: LATER });
    const storage = await adapter.createStorage();
    expect(await storage.checkpointStore.get(lease)).toBe(LATER.getTime() + BACKFILL_LEASE_MS);
    expect((await backfillRows(adapter)).filter((row) => rows.includes(row))).toEqual([lease]);
  });
});

describe("marks walked again once others walked since", () => {
  const startedRow = async (adapter: Adapter): Promise<[string, number]> => {
    const rows = await (await adapter.createStorage()).checkpointStore.list();
    const row = rows.find(
      ({ subscriber }) => subscriber.startsWith(BACKFILL_PREFIX) && subscriber.endsWith(":started"),
    );
    if (row === undefined) throw new Error("no walk started");
    return [row.subscriber, row.position];
  };

  it("walks again only when other marks started later, or at the same moment under a later name", async () => {
    const adapter = memory();
    const { app, clock } = await start({ adapter, marks: marked });
    await app.runUntilIdle();
    const [own, first] = await startedRow(adapter);
    const digest = own.slice(BACKFILL_PREFIX.length).split(":")[0] ?? "";
    const checkpoints = (await adapter.createStorage()).checkpointStore;
    const pass = async (): Promise<number> => {
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await app.runUntilIdle();
      return checkpoints.get(own);
    };
    await checkpoints.set(`${BACKFILL_PREFIX}other:position`, first + 10 * MINUTE_MS);
    await checkpoints.set(`${BACKFILL_PREFIX}0:started`, first);
    await checkpoints.set(`${BACKFILL_PREFIX}older:started`, first - 1);
    await checkpoints.set("projection:x", first + 10 * MINUTE_MS);
    expect(await pass()).toBe(first);
    await checkpoints.set(`${BACKFILL_PREFIX}${digest}z:started`, first);
    const again = await pass();
    expect(again).toBeGreaterThan(first);
    await checkpoints.set(`${BACKFILL_PREFIX}newer:started`, again + 1);
    expect(await pass()).toBeGreaterThan(again);
  });
});

describe("the backfill's standing when it cannot be read", () => {
  it("reports it unreadable in the lag and the status, logs why, and still reports the rest", async () => {
    const base = memory();
    let down = false;
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const ports = await base.createStorage();
        return {
          ...ports,
          checkpointStore: {
            ...ports.checkpointStore,
            get: (name) =>
              down && name.startsWith(BACKFILL_PREFIX)
                ? Promise.reject(new Error("the backfill's rows are down"))
                : ports.checkpointStore.get(name),
          },
        };
      },
    };
    const { logger, logs } = recording();
    const { app } = await start({ adapter, marks: marked, logger });
    const read = await app.getLag();
    expect(read.personalDataBackfill).toMatchObject({ caughtUp: expect.any(Boolean) });
    down = true;
    expect(await app.getLag()).toEqual({ ...read, personalDataBackfill: { unreadable: true } });
    expect(logs.filter(([level]) => level === "error")).toEqual([
      [
        "error",
        "the personal data backfill could not be read",
        expect.objectContaining({ errorName: "Error" }),
      ],
    ]);
    expect((await app.status()).personalDataBackfill).toEqual({ unreadable: true });
  });
});
