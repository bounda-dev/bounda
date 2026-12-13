import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  DeadLetterNotRetriableError,
  NotFoundError,
  ValidationError,
} from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { createRecordingLogger } from "../test-support.ts";
import { PROCESS_DEADLINE_COMMAND } from "./deadlines.ts";
import { PROCESS_EVENTS } from "./lifecycle.ts";
import { PROCESSES_SUBSCRIBER } from "./runner.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;

// The steps the process ran, `paid:o-1`.
const seen: string[] = [];
const failing = { paid: false };

afterEach(() => {
  seen.length = 0;
  failing.paid = false;
});

interface StepArgs {
  readonly event?: { readonly aggregateId: string };
  readonly after: (delay: string) => string;
}

const command = (event: string) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ orderId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, () => unknown> }) => [events[event]?.()],
  },
});

const kept = { evolve: ({ state }: { state: object }) => state };

interface Names {
  // The order aggregate's name, and the names it had.
  readonly aggregate: string;
  readonly aggregateFormerly?: readonly string[];
  // The process's key within it, and the keys it had.
  readonly process: string;
  readonly processFormerly?: readonly string[];
}

// The app with a process that sets a reminder when an order is placed, handles its payment, which
// fails while `failing.paid`, and its notes, and ends when it is archived.
const registryOf = ({ aggregate, aggregateFormerly = [], process, processFormerly = [] }: Names) =>
  stamped({
    aggregates: {
      [aggregate]: {
        state: {
          initialState: {},
          ...(aggregateFormerly.length === 0
            ? {}
            : { aggregateId: "orderId", formerly: aggregateFormerly }),
        },
        events: { orderPlaced: kept, orderPaid: kept, orderNoted: kept, orderArchived: kept },
        commands: {
          placeOrder: command("orderPlaced"),
          payOrder: command("orderPaid"),
          noteOrder: command("orderNoted"),
          archiveOrder: command("orderArchived"),
        },
        policies: {},
        processes: {
          [process]: {
            module: {
              config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
                startedBy: [events[aggregate]?.OrderPlaced],
                completedBy: [events[aggregate]?.OrderArchived],
                timeout: "48h",
              }),
              state: ({ z, deadline }: ProcessStateArgs) => z.object({ reminder: deadline() }),
              ...(processFormerly.length === 0 ? {} : { formerly: processFormerly }),
            },
            handlers: {
              [aggregate]: {
                orderPlaced: { handler: ({ after }: StepArgs) => ({ reminder: after("1h") }) },
                orderPaid: {
                  handler: ({ event }: StepArgs) => {
                    if (failing.paid) throw new ValidationError("declined", []);
                    seen.push(`paid:${event?.aggregateId}`);
                  },
                },
                orderNoted: {
                  handler: ({ event }: StepArgs) => {
                    seen.push(`noted:${event?.aggregateId}`);
                  },
                },
              },
            },
            deadlines: {
              reminder: {
                handler: () => {
                  seen.push("reminder");
                  return { reminder: null };
                },
              },
            },
          },
        },
        ports: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): (() => Adapter) => {
  const adapter = memory();
  return () => adapter;
};

const onFile = (): (() => Adapter) => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-renamed-process-"));
  directories.push(directory);
  return () => {
    const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
    databases.push(sqlite.db);
    return sqlite.adapter;
  };
};

// The store as a Bounda that recorded no lineage leaves it, whatever code runs on it.
const unrecorded =
  (open: () => Adapter): (() => Adapter) =>
  () => {
    const adapter = open();
    return {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          eventStore: { ...storage.eventStore, recordLineage: async () => undefined },
        };
      },
    };
  };

let starts = 0;

interface Started {
  readonly app: BoundaApp<Registry>;
  readonly adapter: Adapter;
  readonly clock: FixedClock;
}

const start = async (
  open: () => Adapter,
  registry: Registry,
  logger: Logger = silentLogger,
): Promise<Started> => {
  starts += 1;
  const adapter = open();
  const clock = createFixedClock(START);
  const app = await createApp<Registry>({
    registry,
    config: { storage: adapter, runtime: { processes: { retry: { strategy: "none" } } } },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger,
  });
  stops.push(() => app.stop());
  return { app, adapter, clock };
};

const send = async (app: BoundaApp<Registry>, type: string, orderId = "o-1"): Promise<void> => {
  await (app.commands as Record<string, (payload: object) => Promise<unknown>>)[type]?.({
    orderId,
  });
  await app.runUntilIdle();
};

// The types of an instance's stream as stored.
const storedTypes = async (adapter: Adapter, stream: string): Promise<readonly string[]> =>
  (
    await (
      await adapter.createStorage()
    ).eventStore.load({ aggregateType: stream, aggregateId: "o-1" })
  ).events.map(({ type }) => type);

const renames: readonly (readonly [string, Names, Names, string])[] = [
  [
    "a renamed process",
    { aggregate: "order", process: "payment" },
    { aggregate: "order", process: "orderPayment", processFormerly: ["payment"] },
    "order.orderPayment",
  ],
  [
    "a process of a renamed aggregate",
    { aggregate: "order", process: "payment" },
    { aggregate: "purchase", aggregateFormerly: ["order"], process: "payment" },
    "purchase.payment",
  ],
  // Its identity stays the oldest name the store recorded, not the first its formerly lists now.
  [
    "a process whose former names were reordered",
    { aggregate: "order", process: "billing", processFormerly: ["payment", "charge"] },
    { aggregate: "order", process: "billing", processFormerly: ["charge", "payment"] },
    "order.billing",
  ],
];

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an instance the code before opened, on %s", (_store, storeOf) => {
  describe.each(renames)("of %s", (_rename, was, is, name) => {
    const before = registryOf(was);
    const after = registryOf(is);

    it("handles its next event once, in the stream it was opened in and claimed under the name it was opened by, and nothing again when that event is delivered again", async () => {
      const open = storeOf();
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await old.app.stop();

      const renamed = await start(open, after);
      await send(renamed.app, "payOrder");
      expect(seen).toEqual(["paid:o-1"]);
      expect(await storedTypes(renamed.adapter, "process:order.payment")).toEqual([
        PROCESS_EVENTS.started,
        PROCESS_EVENTS.handled,
        PROCESS_EVENTS.handled,
      ]);
      const storage = await renamed.adapter.createStorage();
      const { events } = await storage.eventStore.load({
        aggregateType: "order",
        aggregateId: "o-1",
      });
      const paid = events.find(({ type }) => type === "OrderPaid");
      expect(
        await storage.inboxLedger.get({ handler: "order.payment", eventId: paid?.id ?? "" }),
      ).toMatchObject({ status: "succeeded" });
      await storage.checkpointStore.set(PROCESSES_SUBSCRIBER, 0);
      await renamed.app.runUntilIdle();
      expect(seen).toEqual(["paid:o-1"]);
      expect(await storedTypes(renamed.adapter, "process:order.payment")).toHaveLength(3);
    });

    it("reaches once the deadline the code before set", async () => {
      const open = storeOf();
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await old.app.stop();

      const renamed = await start(open, after);
      const entries = await (await renamed.adapter.createStorage()).scheduler.list();
      expect(entries.map(({ dedupeKey }) => dedupeKey)).toEqual([
        "process-deadline:order.payment:o-1",
      ]);
      renamed.clock.advance(HOUR_MS);
      await renamed.app.runUntilIdle();
      renamed.clock.advance(HOUR_MS);
      await renamed.app.runUntilIdle();
      expect(seen).toEqual(["reminder"]);
      expect(await storedTypes(renamed.adapter, "process:order.payment")).toContain(
        PROCESS_EVENTS.deadlineReached,
      );
    });

    it("hands out the deadline the code before set under the name it has now in the tenant's export", async () => {
      const open = storeOf();
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await old.app.stop();

      const renamed = await start(open, after);
      await renamed.app.freezeTenant("default");
      const deadlines: unknown[] = [];
      for await (const part of await renamed.app.exportTenant("default")) {
        if (part.kind === "scheduledCommand") deadlines.push(part.scheduledCommand);
      }
      expect(deadlines).toMatchObject([
        { type: PROCESS_DEADLINE_COMMAND, payload: { process: name, aggregateId: "o-1" } },
      ]);
    });

    it("hands out the letter of a failure the code before filed under the name it has now, and resumes what was parked behind it once it is retried", async () => {
      const open = storeOf();
      failing.paid = true;
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await send(old.app, "payOrder");
      await send(old.app, "noteOrder");
      await old.app.stop();
      failing.paid = false;

      const renamed = await start(open, after);
      const [letter, ...others] = await renamed.app.deadLetters.list({ handler: name });
      expect(others).toEqual([]);
      expect(letter).toMatchObject({ kind: "process", handler: name, parked: 1 });
      expect(letter?.aggregateType).toBe(is.aggregate);
      await renamed.app.deadLetters.retry(letter?.id ?? "");
      await renamed.app.runUntilIdle();
      expect(seen).toEqual(["paid:o-1", "noted:o-1"]);
    });

    it("logs the instance a failure the code before filed holds, once its letter is discarded, as abandoned by the process under the name it has now", async () => {
      const open = storeOf();
      failing.paid = true;
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await send(old.app, "payOrder");
      await old.app.stop();

      const { logger, entries } = createRecordingLogger("omit");
      const renamed = await start(open, after, logger);
      const [letter] = await renamed.app.deadLetters.list({ handler: name });
      await renamed.app.deadLetters.discard(letter?.id ?? "");
      expect(entries.filter(({ message }) => message === "process abandoned")).toEqual([
        {
          level: "info",
          message: "process abandoned",
          fields: { process: name, letterId: letter?.id },
        },
      ]);
    });

    it("names the process as it is now when it refuses to retry a letter the code before filed for an event it does not handle, or for an instance it never opened", async () => {
      const open = storeOf();
      const old = await start(open, before);
      await send(old.app, "placeOrder");
      await send(old.app, "archiveOrder");
      await send(old.app, "payOrder", "o-2");
      await old.app.stop();

      const renamed = await start(open, after);
      const storage = await renamed.adapter.createStorage();
      const file = async (id: string, orderId: string, type: string): Promise<void> => {
        const { events } = await storage.eventStore.load({
          aggregateType: "order",
          aggregateId: orderId,
        });
        await storage.deadLetterStore.add({
          id,
          kind: "process",
          handler: "order.payment",
          eventId: events.find((event) => event.type === type)?.id ?? "",
          eventType: type,
          aggregateType: "order",
          aggregateId: orderId,
          errorType: "terminal",
          person: null,
          errorName: "Error",
          errorMessage: "x",
          attempts: 1,
          firstFailedAt: START.toISOString(),
          lastFailedAt: START.toISOString(),
        });
      };
      await file("archived", "o-1", "OrderArchived");
      await file("paid", "o-2", "OrderPaid");
      await expect(renamed.app.deadLetters.retry("archived")).rejects.toThrow(
        new DeadLetterNotRetriableError(`Process "${name}" no longer handles OrderArchived`),
      );
      await expect(renamed.app.deadLetters.retry("paid")).rejects.toThrow(
        new NotFoundError(`Process "${name}" has no instance for ${is.aggregate}:o-2`),
      );
    });
  });

  it.each(
    renames.filter(([, was, is]) => was.aggregate !== is.aggregate || was.process !== is.process),
  )(
    "handles an event of %s once while the code before runs beside the code after, delivered to both again, and refuses the code before a restart",
    async (_rename, was, is) => {
      const open = storeOf();
      const old = await start(open, registryOf(was));
      await send(old.app, "placeOrder");
      const renamed = await start(open, registryOf(is));
      await (old.app.commands as Record<string, (payload: object) => Promise<unknown>>).payOrder?.({
        orderId: "o-1",
      });
      const drained = () => Promise.all([old.app.runUntilIdle(), renamed.app.runUntilIdle()]);
      await drained();
      await (await renamed.adapter.createStorage()).checkpointStore.set(PROCESSES_SUBSCRIBER, 0);
      await drained();
      expect(seen).toEqual(["paid:o-1"]);
      expect(await storedTypes(renamed.adapter, "process:order.payment")).toEqual([
        PROCESS_EVENTS.started,
        PROCESS_EVENTS.handled,
        PROCESS_EVENTS.handled,
      ]);
      await old.app.stop();
      await expect(start(open, registryOf(was))).rejects.toThrow(ConfigurationError);
    },
  );
});

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an instance a Bounda that recorded no lineage opened, on %s", (_store, storeOf) => {
  const opened = async (open: () => Adapter, registry: Registry): Promise<void> => {
    const old = await start(unrecorded(open), registry);
    await send(old.app, "placeOrder");
    await old.app.stop();
  };

  it.each([
    ["a process", { aggregate: "order", process: "payment", processFormerly: ["charge"] }],
    [
      "a process of an aggregate",
      { aggregate: "purchase", aggregateFormerly: ["sale", "order"], process: "payment" },
    ],
  ] as const)(
    "is handled by %s listing first in formerly a name the store never held, in the stream it was opened in",
    async (_of, names) => {
      const open = storeOf();
      await opened(open, registryOf({ aggregate: "order", process: "payment" }));

      const renamed = await start(open, registryOf(names));
      await send(renamed.app, "payOrder");
      expect(seen).toEqual(["paid:o-1"]);
      expect(await storedTypes(renamed.adapter, "process:order.payment")).toEqual([
        PROCESS_EVENTS.started,
        PROCESS_EVENTS.handled,
        PROCESS_EVENTS.handled,
      ]);
    },
  );

  it("refuses to start a process whose keys the store holds two sets of instances under, as when it was renamed without formerly before", async () => {
    const open = storeOf();
    // The code ran the process as `payment`, then as `charge` too.
    const both = registryOf({ aggregate: "order", process: "payment" });
    const order = both.aggregates.order as unknown as { readonly processes: object };
    const charge = registryOf({ aggregate: "order", process: "charge" }).aggregates
      .order as unknown as { readonly processes: object };
    await opened(
      open,
      stamped({
        aggregates: {
          order: { ...order, processes: { ...order.processes, ...charge.processes } },
        },
        readModels: {},
      } as unknown as Registry),
    );

    const renamed = start(
      open,
      registryOf({ aggregate: "order", process: "charge", processFormerly: ["payment"] }),
    );
    await expect(renamed).rejects.toThrow(ConfigurationError);
    await expect(renamed).rejects.toThrow(
      'order.charge: the store holds streams under "charge" and "payment", and has recorded no name of this process: they are the streams of different processes, not of one renamed. Take out of formerly each name whose streams it does not read, and retire that process: a folder of its name holding only its index.ts, exporting `export const retired = true`',
    );
  });
});

// The app once the process, or its aggregate with it, is retired.
const retiring = {
  process: stamped({
    aggregates: {
      order: {
        ...(registryOf({ aggregate: "order", process: "payment" }).aggregates.order as object),
        processes: {},
        retiredProcesses: { payment: { retired: true } },
      },
    },
    readModels: {},
  } as unknown as Registry),
  aggregate: stamped({
    aggregates: {},
    retiredAggregates: { order: { state: { retired: true }, literals: {} } },
    readModels: {},
  } as unknown as Registry),
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an instance of a process retired since it was opened, on %s", (_store, storeOf) => {
  describe.each([["process"], ["aggregate"]] as const)("with its %s", (retired) => {
    it("starts, cancels its deadline when due with a warning, and refuses to retry its letter, which it discards", async () => {
      const open = storeOf();
      const old = await start(open, registryOf({ aggregate: "order", process: "payment" }));
      await send(old.app, "placeOrder");
      // Another instance fails, which files its letter and holds its deadline off.
      failing.paid = true;
      await send(old.app, "placeOrder", "o-2");
      await send(old.app, "payOrder", "o-2");
      await old.app.stop();

      const { logger, entries } = createRecordingLogger("omit");
      const { app, adapter, clock } = await start(open, retiring[retired], logger);
      const scheduler = (await adapter.createStorage()).scheduler;
      expect((await scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
        "process-deadline:order.payment:o-1",
      ]);
      clock.advance(HOUR_MS);
      await app.runUntilIdle();
      expect(await scheduler.list()).toEqual([]);
      expect(entries.filter(({ level }) => level === "warn")).toEqual([
        {
          level: "warn",
          message: "a deadline of a retired process came due and was cancelled",
          fields: { process: "order.payment", aggregateId: "o-1" },
        },
      ]);

      const [letter] = await app.deadLetters.list();
      expect(letter).toMatchObject({
        kind: "process",
        handler: "order.payment",
        aggregateId: "o-2",
      });
      await expect(app.deadLetters.retry(letter?.id ?? "")).rejects.toThrow(
        new DeadLetterNotRetriableError(
          'Process "order.payment" is retired: discard its dead letter',
        ),
      );
      expect(await app.deadLetters.discard(letter?.id ?? "")).toMatchObject({
        status: "discarded",
      });
      expect(seen).toEqual([]);
    });

    it("hands out the deadline it set, not yet due, in the tenant's export under the name it was set by", async () => {
      const open = storeOf();
      const old = await start(open, registryOf({ aggregate: "order", process: "payment" }));
      await send(old.app, "placeOrder");
      await old.app.stop();

      const { app } = await start(open, retiring[retired]);
      await app.freezeTenant("default");
      const deadlines: unknown[] = [];
      for await (const part of await app.exportTenant("default")) {
        if (part.kind === "scheduledCommand") deadlines.push(part.scheduledCommand);
      }
      expect(deadlines).toMatchObject([
        {
          type: PROCESS_DEADLINE_COMMAND,
          payload: { process: "order.payment", aggregateId: "o-1" },
        },
      ]);
    });
  });
});
