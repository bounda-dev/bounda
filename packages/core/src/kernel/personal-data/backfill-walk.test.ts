import { describe, expect, it, onTestFinished } from "vitest";
import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { PendingEvent } from "../../adapter/storage/event-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { SchemaAheadError } from "../../contracts/errors.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { GuardedEventStore } from "../aggregate/upcasting.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { Lease } from "../shared/lease.ts";
import { ATTRIBUTES, tracer } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { newStoredKey, openedKey, readingAll, testWrapping } from "../test-support.ts";
import {
  BACKFILL_EXPIRY_MS,
  BACKFILL_FOLLOW_INTERVAL_MS,
  BACKFILL_LEASE_MS,
  BACKFILL_PREFIX,
  createBackfillLease,
  createPersonalDataBackfill,
  othersRunningIn,
  type PersonalDataBackfillStatus,
  walkedThrough,
} from "./backfill.ts";
import { buildPersonalCategories, type PersonalCategories } from "./categories.ts";
import { seal } from "./crypto.ts";
import type { EndedToldReader } from "./ended-told.ts";
import { HOLD_MS } from "./hold.ts";
import { answerPlace } from "./places.ts";
import { waitsRowOf } from "./redaction-waits.ts";
import { currentMarkSets, NO_STORED_MARKS } from "./stored-marks.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

// `CustomerRegistered` was `CustomerSignedUp`.
const signedUp = { type: "CustomerRegistered", retired: false, identity: "CustomerSignedUp" };

const shipOrder = {
  aggregate: { identity: "order" },
  command: {
    identity: "ship",
    personal: { person: "customerId", fields: ["address"], categories: {} },
    schemaVersion: 1,
    upcasts: [],
  },
};

const aggregates = {
  byName: {
    customer: {
      name: "customer",
      snapshot: null,
      retired: new Set(),
      retiredProcesses: new Set(),
      lineage: new Map([
        ["CustomerSignedUp", signedUp],
        ["CustomerRegistered", signedUp],
      ]),
      eventsByType: {
        CustomerRegistered: { personal: { person: null, fields: ["email"], categories: {} } },
      },
    },
    order: {
      name: "order",
      snapshot: null,
      retired: new Set(),
      retiredProcesses: new Set(),
      lineage: new Map(),
      eventsByType: {
        OrderPlaced: { personal: { person: "customerId", fields: ["address"], categories: {} } },
      },
    },

    contact: {
      name: "contact",
      snapshot: null,
      retired: new Set(),
      retiredProcesses: new Set(),
      lineage: new Map(),
      eventsByType: {
        ContactAdded: {
          personal: { person: null, fields: ["email"], categories: {} },
          schemaVersion: 2,
          upcasts: [(payload: { mail?: string }) => ({ email: payload.mail })],
        },
      },
    },
  },
  commandsByType: { ShipOrder: shipOrder },
  commandLineage: new Map([["ShipOrder", shipOrder]]),
  storedMarks: NO_STORED_MARKS,
  categories: new Set(["default"]),
  retiredAggregates: [],
  storedStream: (type: string) => type,
} as unknown as AggregatesRuntime;

// `aggregates`, but the upcasts of `ContactAdded` throw on the contacts `unread` names.
const throwingOn = (...unread: readonly string[]): AggregatesRuntime => {
  const contact = aggregates.byName.contact as AggregatesRuntime["byName"][string];
  return {
    ...aggregates,
    byName: {
      ...aggregates.byName,
      contact: {
        ...contact,
        eventsByType: {
          ContactAdded: {
            ...contact.eventsByType.ContactAdded,
            upcasts: [
              (payload: { mail?: string }, { aggregateId }: { aggregateId: string }) => {
                if (unread.includes(aggregateId)) throw new Error(`cannot read ${aggregateId}`);
                return { email: payload.mail };
              },
            ],
          },
        },
      },
    },
  } as unknown as AggregatesRuntime;
};

const processes: Pick<ProcessesRuntime, "byName" | "all"> = { byName: {}, all: [] };

const metadata = {
  correlationId: "c",
  causationId: "c",
  commandId: "c",
  depth: 0,
  schemaVersion: 1,
  system: false,
};

const pending = (
  aggregateType: string,
  aggregateId: string,
  type: string,
  payload: unknown,
): PendingEvent => ({
  id: `${aggregateType}-${aggregateId}-${type}`,
  aggregateType,
  aggregateId,
  version: 1,
  type,
  payload,
  timestamp: START.toISOString(),
  metadata,
  person: aggregateType === BOUNDA_AGGREGATE ? aggregateId : null,
});

const recording = () => {
  const logs: [string, string, unknown][] = [];
  const logger: Logger = {
    ...silentLogger,
    debug: (message, fields) => logs.push(["debug", message, fields]),
    info: (message, fields) => logs.push(["info", message, fields]),
    warn: (message, fields) => logs.push(["warn", message, fields]),
    error: (message, fields) => logs.push(["error", message, fields]),
  };
  return { logs, logger };
};

interface WalkerArgs {
  readonly storage: Storage;
  readonly marks?: string;
  readonly batchSize?: number;
  readonly logger?: Logger;
  readonly eventStore?: GuardedEventStore;
  readonly code?: AggregatesRuntime;
  readonly settle?: (after: number) => Promise<boolean>;
  // What the walk takes of the lease of its marks, the lease itself unless a test says otherwise.
  readonly leased?: (lease: Lease) => Lease;
  readonly sealedForGood?: () => void;
  readonly walkEnded?: (declaration: AcceptedDeclaration) => Promise<boolean>;
  readonly endedTold?: EndedToldReader;
  readonly categories?: PersonalCategories;
}

const walker = ({
  storage,
  marks = "m1",
  batchSize = 10,
  logger = silentLogger,
  eventStore = readingAll(storage.eventStore),
  code = aggregates,
  settle,
  leased = (lease) => lease,
  sealedForGood,
  walkEnded,
  endedTold,
  categories,
}: WalkerArgs) => {
  const clock = createFixedClock(START);
  const backfill = createPersonalDataBackfill({
    tracer,
    storage: { ...storage, eventStore },
    reading: storage.eventStore,
    atRest: null,
    aggregates: code,
    processes,
    wrapping: testWrapping(clock),
    marks,
    lease: leased(createBackfillLease({ storage, marks, clock, logger })),
    answerMarks: marks,
    batchSize,
    recordsActivity: false,
    clock,
    logger,
    errorText: "omit",
    ...(settle === undefined ? {} : { settle }),
    ...(sealedForGood === undefined ? {} : { sealedForGood }),
    ...(categories === undefined ? {} : { categories }),
    walkEnded,
    endedTold,
  });
  return { backfill, clock };
};

const append = async (storage: Storage, ...events: PendingEvent[]) => {
  for (const event of events) {
    await storage.eventStore.append({
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      expectedVersion: 0,
      events: [event],
    });
  }
};

// The storage with the stores of each transaction it runs as `over` makes them.
const transacting = (
  storage: Storage,
  over: (transaction: StorageTransaction) => StorageTransaction,
): Storage => ({
  ...storage,
  transact: (work) => storage.transact((transaction) => work(over(transaction))),
});

// A store that seals nothing again: every reseal a transaction makes fails while `down` says so.
const resealsFailing = (storage: Storage, down: () => boolean): Storage =>
  transacting(storage, (transaction) => ({
    ...transaction,
    eventStore: {
      ...transaction.eventStore,
      reseal: (resealed) =>
        down()
          ? Promise.reject(new Error("store is down"))
          : transaction.eventStore.reseal(resealed),
    },
  }));

const rows = async (storage: Storage) =>
  Object.fromEntries(
    (await storage.checkpointStore.list())
      .filter(({ subscriber }) => subscriber.startsWith(BACKFILL_PREFIX))
      .map(({ subscriber, position }) => [subscriber.slice(BACKFILL_PREFIX.length), position]),
  );

const sealingCode = () => {
  const customer = aggregates.byName.customer as AggregatesRuntime["byName"][string];
  const code = {
    ...aggregates,
    byName: {
      customer: {
        ...customer,
        eventsByType: {
          CustomerRegistered: {
            ...customer.eventsByType.CustomerRegistered,
            type: "CustomerRegistered",
          },
        },
      },
    },
  } as unknown as AggregatesRuntime;
  const [own] = currentMarkSets(code, { all: [] });
  if (own === undefined) throw new Error("no set");
  return { code, own };
};

// The storage whose next listing of the checkpoints runs what `meanwhile` was given once it read
// them, before the pass goes on.
const listingMeanwhile = (storage: Storage) => {
  let next: (() => Promise<unknown>) | null = null;
  const listing: Storage = {
    ...storage,
    checkpointStore: {
      ...storage.checkpointStore,
      list: async () => {
        const listed = await storage.checkpointStore.list();
        const run = next;
        next = null;
        await run?.();
        return listed;
      },
    },
  };
  return {
    listing,
    meanwhile: (run: () => Promise<unknown>) => {
      next = run;
    },
  };
};

describe("the backfill's walk", () => {
  it("moves nothing while the ledger does not tell what the moves taken in from it ended", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { logs, logger } = recording();
    let down = true;
    const asked: boolean[] = [];
    const endedTold: EndedToldReader = {
      names: () => false,
      complete: () => false,
      read: async (_, again) => {
        asked.push(again);
        if (down) throw new Error("the ledger is down");
      },
    };
    const { backfill } = walker({ storage, logger, endedTold });
    const later = (passes: number) =>
      new Date(START.getTime() + passes * BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(START)).toBe(0);
    expect(await backfill.nextDueAt()).toEqual(later(1));
    expect(await backfill.sweep(later(1))).toBe(0);
    expect(await backfill.status()).toEqual({ position: 0, caughtUp: false });
    // Said once, however long it lasts.
    const refused = () => logs.filter(([level]) => level === "error").length;
    expect(refused()).toBe(1);
    down = false;
    expect(await backfill.sweep(later(2))).toBe(1);
    // Of those that landed since, only until a pass settled that it runs alone.
    await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
    await backfill.sweep(later(3));
    expect(asked).toEqual([true, true, true, false]);
    down = true;
    await backfill.sweep(later(4));
    expect(refused()).toBe(2);
  });

  it("walks a batch a pass, then the stores, and logs what it sealed once it catches up", async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending("customer", "c-2", "CustomerRegistered", { email: "b" }),
      pending(BOUNDA_AGGREGATE, "c-2", PERSONAL_DATA_FORGOTTEN_EVENT, { personId: "c-2" }),
      pending("order", "o-1", "OrderPlaced", { customerId: "", address: "x" }),
    );
    await storage.scheduler.schedule({
      dedupeKey: "s",
      command: { type: "ShipOrder", aggregateId: "o-1", payload: { customerId: "", address: "x" } },
      executeAt: START,
      scheduledAt: START,
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    const { logs, logger } = recording();
    let told = 0;
    const { backfill } = walker({
      storage,
      batchSize: 2,
      logger,
      sealedForGood: () => {
        told += 1;
      },
    });
    expect(await backfill.status()).toEqual({ position: 0, caughtUp: false });
    expect(await backfill.nextDueAt()).toEqual(START);

    expect(await backfill.sweep(START)).toBe(2);
    expect(await backfill.status()).toEqual({ position: 2, caughtUp: false });
    // With the values, for the read models that projected them in the clear.
    expect(told).toBe(1);
    const settled = Object.fromEntries(
      (await storage.checkpointStore.list())
        .filter(({ subscriber }) => subscriber.startsWith("read-models:"))
        .map(({ subscriber, position }) => [subscriber, position]),
    );
    const mark = settled["read-models:last-settled"];
    expect(mark).toBeGreaterThan(0);
    expect(settled).toEqual({
      "read-models:last-settled": mark,
      "read-models:sealed-for-good:customer.CustomerRegistered": mark,
      "read-models:sealed-clear:customer.CustomerRegistered": expect.any(Number),
      "read-models:sealed-clear-at:customer.CustomerRegistered": 4,
      "read-models:sealed-clear-through:customer.CustomerRegistered": 4,
    });
    expect(await backfill.sweep(START)).toBe(2);
    expect(await backfill.sweep(START)).toBe(0);
    expect(told).toBe(1);
    expect(await backfill.status()).toEqual({ position: 4, caughtUp: true });
    expect(await backfill.nextDueAt()).toBeNull();
    expect(await rows(storage)).toEqual({
      "m1:started": START.getTime(),
      "m1:position": 4,
      "m1:stores": START.getTime(),
      "m1:lease": START.getTime() + BACKFILL_LEASE_MS,
    });
    expect(logs.filter(([level]) => level !== "debug")).toEqual([
      [
        "warn",
        "personal data of persons forgotten before it was marked is sealed for good; the read models that project it are rebuilt",
        {
          events: 1,
          eventTypes: ["customer.CustomerRegistered"],
          afterPosition: 0,
          throughPosition: 2,
        },
      ],
      [
        "warn",
        "personal data written before its marks names no person and stays in the clear",
        { events: 1, eventTypes: ["order.OrderPlaced"], afterPosition: 2, throughPosition: 4 },
      ],
      [
        "warn",
        "commands stored before their marks name no person and stay in the clear",
        { scheduledCommands: 1, deadLetters: 0, commandTypes: ["ShipOrder"] },
      ],
      [
        "info",
        "personal data written before its marks is sealed",
        {
          marks: "m1",
          events: 2,
          discarded: 1,
          unsealable: 2,
          scheduledCommands: 0,
          deadLetters: 0,
          answers: 0,
        },
      ],
    ]);
  });

  it("goes through the stores in pages, counting what it sealed of them, on the pass that catches up", async () => {
    const telemetry = installFakeTelemetry();
    onTestFinished(() => telemetry.restore());
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending(BOUNDA_AGGREGATE, "c-9", PERSONAL_DATA_FORGOTTEN_EVENT, { personId: "c-9" }),
    );
    const context = { correlationId: "c", causationId: "c", depth: 0 };
    for (const [id, customerId] of [
      ["s-1", "c-1"],
      ["s-2", "c-1"],
      ["s-3", "c-9"],
    ] as const) {
      await storage.scheduler.schedule({
        dedupeKey: id,
        command: {
          type: "ShipOrder",
          aggregateId: id,
          payload: { customerId, address: id },
        },
        executeAt: START,
        scheduledAt: START,
        context,
      });
    }
    const letter = {
      kind: "scheduled" as const,
      handler: "ShipOrder",
      eventType: "ShipOrder",
      aggregateType: "order",
      aggregateId: "o-1",
      person: null,
      errorType: "terminal" as const,
      errorName: "Error",
      errorMessage: "boom",
      attempts: 1,
      firstFailedAt: START.toISOString(),
      lastFailedAt: START.toISOString(),
    };
    await storage.deadLetterStore.add({
      ...letter,
      id: "d-1",
      eventId: "command:d-1",
      payload: { customerId: "c-9", address: "x" },
    });
    await storage.deadLetterStore.add({
      ...letter,
      id: "d-2",
      eventId: "command:d-2",
      payload: { customerId: "", address: "x" },
    });
    await storage.deadLetterStore.add({
      ...letter,
      id: "d-3",
      eventId: "command:d-3",
      payload: { customerId: "c-1", address: "x" },
    });
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, batchSize: 2, logger });
    expect(await backfill.status()).toEqual({ position: 0, caughtUp: false });
    expect(await backfill.sweep(START)).toBe(2);
    expect(await backfill.sweep(START)).toBe(5);
    expect(await backfill.status()).toEqual({ position: 2, caughtUp: true });
    expect(JSON.stringify(await storage.scheduler.list())).not.toContain('"address":"s-');
    expect(logs).toContainEqual([
      "debug",
      "personal data written before its marks sealed",
      { events: 1, afterPosition: 0, throughPosition: 2 },
    ]);
    expect(logs).toContainEqual([
      "warn",
      "commands stored before their marks name no person and stay in the clear",
      { scheduledCommands: 0, deadLetters: 1, commandTypes: ["ShipOrder"] },
    ]);
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      {
        marks: "m1",
        events: 1,
        discarded: 2,
        unsealable: 1,
        scheduledCommands: 3,
        deadLetters: 2,
        answers: 0,
      },
    ]);
    expect(telemetry.spans).toMatchObject([
      {
        name: "bounda.backfill",
        attributes: { [ATTRIBUTES.afterPosition]: 0, [ATTRIBUTES.eventCount]: 2 },
      },
    ]);
  });

  it("reads the stores again until a reading seals nothing, so a row a removal moved past its page is sealed", async () => {
    const base = await memory().createStorage();
    for (const id of ["a", "b", "c", "d", "e"]) {
      await base.scheduler.schedule({
        dedupeKey: id,
        command: {
          type: "ShipOrder",
          aggregateId: id,
          payload: { customerId: "c-1", address: id },
        },
        executeAt: START,
        scheduledAt: START,
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    }
    let removed = false;
    const storage: Storage = {
      ...base,
      scheduler: {
        ...base.scheduler,
        list: async (args) => {
          if (args?.offset === 2 && !removed) {
            removed = true;
            await base.scheduler.cancel("a");
          }
          return base.scheduler.list(args);
        },
      },
    };
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, batchSize: 2, logger });
    expect(await backfill.sweep(START)).toBe(5);
    const entries = await base.scheduler.list();
    expect(entries.map((entry) => entry.persons?.length)).toEqual([1, 1, 1, 1]);
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      expect.objectContaining({ scheduledCommands: 5 }),
    ]);
  });

  it("stops going through the stores once another instance takes the walk", async () => {
    const base = await memory().createStorage();
    await base.scheduler.schedule({
      dedupeKey: "a",
      command: {
        type: "ShipOrder",
        aggregateId: "a",
        payload: { customerId: "c-1", address: "a" },
      },
      executeAt: START,
      scheduledAt: START,
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    const taken = START.getTime() + BACKFILL_LEASE_MS - 1;
    const storage: Storage = {
      ...base,
      scheduler: {
        ...base.scheduler,
        list: async (args) => {
          await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:lease`, taken);
          return base.scheduler.list(args);
        },
      },
    };
    const { backfill } = walker({ storage });
    expect(await backfill.sweep(START)).toBe(0);
    expect(await rows(base)).not.toHaveProperty("m1:stores");
    expect(await backfill.nextDueAt()).toEqual(new Date(taken));
  });

  it("goes through no store after the one it was listing when another instance took the walk", async () => {
    const taken = START.getTime() + BACKFILL_LEASE_MS - 1;
    const handOver = async <Listed>(base: Storage, list: () => Promise<Listed>) => {
      await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:lease`, taken);
      return list();
    };
    const cases: readonly ((base: Storage) => Storage)[] = [
      (base) => ({
        ...base,
        scheduler: {
          ...base.scheduler,
          list: (args) => handOver(base, () => base.scheduler.list(args)),
        },
      }),
      (base) => ({
        ...base,
        deadLetterStore: {
          ...base.deadLetterStore,
          list: (args) => handOver(base, () => base.deadLetterStore.list(args)),
        },
      }),
    ];
    for (const handingOver of cases) {
      const base = await memory().createStorage();
      let answersListed = 0;
      const storage = handingOver({
        ...base,
        idempotencyStore: {
          ...base.idempotencyStore,
          list: (args) => {
            answersListed += 1;
            return base.idempotencyStore.list(args);
          },
        },
      });
      const { backfill } = walker({ storage });

      expect(await backfill.sweep(START)).toBe(0);

      expect(answersListed).toBe(0);
      expect(await rows(base)).not.toHaveProperty("m1:stores");
    }
  });

  it.each([
    ["the scheduled commands", []],
    ["the dead letters", ["commands"]],
    ["the remembered answers", ["commands", "letters"]],
  ])(
    "stops going through the stores once the walk is taken at %s, though it takes it back for the next",
    async (_store, before) => {
      const base = await memory().createStorage();
      const read: string[] = [];
      const storage: Storage = {
        ...base,
        scheduler: {
          ...base.scheduler,
          list: (page) => {
            read.push("commands");
            return base.scheduler.list(page);
          },
        },
        deadLetterStore: {
          ...base.deadLetterStore,
          list: (page) => {
            read.push("letters");
            return base.deadLetterStore.list(page);
          },
        },
        idempotencyStore: {
          ...base.idempotencyStore,
          list: (page) => {
            read.push("answers");
            return base.idempotencyStore.list(page);
          },
        },
      };
      const { logs, logger } = recording();
      // Taken once: at the first take past the pass's own that finds read the stores before it.
      let takes = 0;
      let taken = false;
      const takenNow = (): boolean => {
        takes += 1;
        if (taken || takes === 1 || read.length !== before.length) return false;
        taken = true;
        return true;
      };
      const { backfill } = walker({
        storage,
        logger,
        leased: (lease) => ({
          ...lease,
          take: async (at) => (await lease.take(at)) && !takenNow(),
        }),
      });
      expect(await backfill.sweep(START)).toBe(0);
      expect(read).toEqual(before);
      expect(await rows(base)).not.toHaveProperty("m1:stores");
      expect(logs.filter(([level]) => level === "error")).toEqual([]);
    },
  );

  it("is due while a batch is left to walk, and wakes nothing once it caught up, whatever comes in the clear after", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { backfill, clock } = walker({ storage, batchSize: 1 });
    expect(await backfill.sweep(clock.now())).toBe(1);
    expect(await backfill.nextDueAt()).toEqual(START);
    expect(await backfill.sweep(clock.now())).toBe(0);
    expect(await backfill.nextDueAt()).toBeNull();

    // An instance on older marks writes a batch in the clear: the stores are to go through again,
    // on a pass the worker runs anyway.
    await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(clock.now())).toBe(1);
    expect(await backfill.status()).toMatchObject({ caughtUp: false });
    expect(await backfill.nextDueAt()).toBeNull();

    // Other marks walked since: these walk again from the first event, due until they catch up.
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m2:started`, clock.now().getTime());
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(clock.now())).toBe(1);
    expect(await rows(storage)).toMatchObject({ "m1:position": 1 });
    expect(await backfill.nextDueAt()).toEqual(clock.now());
  });

  it("wakes nothing once another instance caught up, on one that started before or since", async () => {
    const storage = await memory().createStorage();
    const started = walker({ storage });
    expect(await started.backfill.nextDueAt()).toEqual(START);
    expect(await walker({ storage }).backfill.sweep(START)).toBe(0);
    expect(await started.backfill.nextDueAt()).toBeNull();
    expect(await walker({ storage }).backfill.nextDueAt()).toBeNull();
  });

  it("rests a follow interval at the head, then seals what came in the clear and goes through the stores again", async () => {
    const storage = await memory().createStorage();
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, logger });
    expect(await backfill.sweep(START)).toBe(0);
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const soon = new Date(START.getTime() + BACKFILL_FOLLOW_INTERVAL_MS - 1);
    expect(await backfill.sweep(soon)).toBe(0);
    const later = new Date(START.getTime() + BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(later)).toBe(1);
    expect((await rows(storage))["m1:stores"]).toBe(later.getTime());
    expect(logs.filter(([level]) => level === "warn")).toEqual([]);
    expect(logs.filter(([level]) => level === "info")).toEqual([
      [
        "info",
        "personal data written before its marks is sealed",
        expect.objectContaining({ events: 0 }),
      ],
      [
        "info",
        "personal data written before its marks is sealed",
        expect.objectContaining({ events: 1 }),
      ],
    ]);
    const quiet = new Date(later.getTime() + BACKFILL_FOLLOW_INTERVAL_MS);
    await append(storage, pending("customer", "c-2", "CustomerNoted", {}));
    expect(await backfill.sweep(quiet)).toBe(1);
    expect((await rows(storage))["m1:stores"]).toBe(later.getTime());
  });

  it("lets one instance walk, renewing its lease once half of it is spent, and hands it over when given back", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const one = walker({ storage, batchSize: 1 });
    const other = walker({ storage, batchSize: 1 });
    expect(await one.backfill.sweep(START)).toBe(1);
    expect(await other.backfill.sweep(START)).toBe(0);
    expect(await other.backfill.nextDueAt()).toEqual(new Date(START.getTime() + BACKFILL_LEASE_MS));
    const half = START.getTime() + BACKFILL_LEASE_MS / 2;
    expect(await one.backfill.sweep(START)).toBe(0);
    expect((await rows(storage))["m1:lease"]).toBe(START.getTime() + BACKFILL_LEASE_MS);
    await one.backfill.sweep(new Date(half));
    expect((await rows(storage))["m1:lease"]).toBe(half + BACKFILL_LEASE_MS);
    one.clock.set(new Date(half + 2));
    await one.backfill.release();
    expect((await rows(storage))["m1:lease"]).toBe(half + 2);
    await one.backfill.release();
    expect(await other.backfill.sweep(new Date(half + 3))).toBe(0);
    expect((await rows(storage))["m1:lease"]).toBe(half + 3 + BACKFILL_LEASE_MS);
  });

  it("walks nothing when another instance takes the lease first", async () => {
    const base = await memory().createStorage();
    await append(base, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const storage = transacting(base, (transaction) => ({
      ...transaction,
      checkpointStore: {
        ...transaction.checkpointStore,
        compareAndSet: async (subscriber, expected, position) =>
          subscriber.endsWith(":lease")
            ? false
            : transaction.checkpointStore.compareAndSet(subscriber, expected, position),
      },
    }));
    const { backfill } = walker({ storage });
    expect(await backfill.sweep(START)).toBe(0);
    expect(await rows(base)).toEqual({});
  });

  it("takes a lease that lapsed, or one set by a clock ahead by more than a lease", async () => {
    const storage = await memory().createStorage();
    const { backfill } = walker({ storage });
    const lease = `${BACKFILL_PREFIX}m1:lease`;
    await storage.checkpointStore.set(lease, START.getTime() + BACKFILL_LEASE_MS + 1);
    await backfill.sweep(START);
    expect((await rows(storage))["m1:lease"]).toBe(START.getTime() + BACKFILL_LEASE_MS);
    const other = walker({ storage });
    await storage.checkpointStore.set(lease, START.getTime());
    await other.backfill.sweep(START);
    expect((await rows(storage))["m1:lease"]).toBe(START.getTime() + BACKFILL_LEASE_MS);
  });

  it("stops at a position another instance moved, walking nothing past it", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const moving: Storage = {
      ...storage,
      checkpointStore: {
        ...storage.checkpointStore,
        compareAndSet: async (subscriber, expected, position) =>
          subscriber.endsWith(":position")
            ? false
            : storage.checkpointStore.compareAndSet(subscriber, expected, position),
      },
    };
    const { backfill } = walker({ storage: moving });
    expect(await backfill.sweep(START)).toBe(0);
    expect((await rows(storage))["m1:stores"]).toBeUndefined();
    expect(await backfill.nextDueAt()).toEqual(START);
  });

  it("walks back to an event it left no further once another instance moved the position, keeping it to walk back to", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const earlier = START.getTime() - 1_000;
    for (const [name, value] of [
      ["started", earlier],
      ["position", 1],
      ["stores", earlier],
      ["rewrite", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    const moving: Storage = {
      ...storage,
      checkpointStore: {
        ...storage.checkpointStore,
        compareAndSet: async (subscriber, expected, position) =>
          subscriber.endsWith(":position")
            ? false
            : storage.checkpointStore.compareAndSet(subscriber, expected, position),
      },
    };
    const { backfill } = walker({ storage: moving });

    expect(await backfill.sweep(START)).toBe(0);

    expect(await rows(storage)).toMatchObject({ "m1:position": 1, "m1:rewrite": 1 });
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 }))[0]?.metadata,
    ).toMatchObject({ schemaVersion: 1 });
  });

  it("holds the walk on a failure for every instance, waiting for another's hold, and clears it once it succeeds", async () => {
    const base = await memory().createStorage();
    await append(base, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    let down = true;
    const storage = resealsFailing(base, () => down);
    const { logs, logger } = recording();
    const one = walker({ storage, logger });
    expect(await one.backfill.sweep(START)).toBe(0);
    expect(logs).toContainEqual([
      "error",
      "personal data written before its marks could not be sealed",
      expect.objectContaining({ error: expect.objectContaining({ message: "store is down" }) }),
    ]);
    expect(await rows(base)).toMatchObject({
      "m1:attempts": 1,
      "m1:held-until": START.getTime() + HOLD_MS,
    });
    expect(await one.backfill.nextDueAt()).toEqual(new Date(START.getTime() + HOLD_MS));
    expect(await one.backfill.sweep(new Date(START.getTime() + HOLD_MS - 1))).toBe(0);

    // Waiting, it takes the lease that lapsed, and walks nothing until it gives it back.
    const other = walker({ storage });
    await base.checkpointStore.remove(`${BACKFILL_PREFIX}m1:lease`);
    expect(await other.backfill.sweep(new Date(START.getTime() + 1))).toBe(0);
    expect(await rows(base)).toMatchObject({
      "m1:attempts": 1,
      "m1:lease": START.getTime() + 1 + BACKFILL_LEASE_MS,
    });
    await other.backfill.release();

    const due = new Date(START.getTime() + HOLD_MS);
    expect(await one.backfill.sweep(due)).toBe(0);
    expect(await rows(base)).toMatchObject({
      "m1:attempts": 2,
      "m1:held-until": due.getTime() + 2 * HOLD_MS,
    });
    down = false;
    expect(await one.backfill.sweep(new Date(due.getTime() + 2 * HOLD_MS))).toBe(1);
    const left = await rows(base);
    expect(left).not.toHaveProperty("m1:attempts");
    expect(left).not.toHaveProperty("m1:held-until");
  });

  it("seals up to an event newer code wrote, then holds the walk before it, warning, until the code that reads it walks on", async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending("customer", "c-2", "CustomerRegistered", { email: "b" }),
      pending("customer", "c-3", "CustomerRegistered", { email: "c" }),
    );
    const error = new SchemaAheadError({
      eventId: "customer-c-2-CustomerRegistered",
      aggregateType: "customer",
      aggregateId: "c-2",
      type: "CustomerRegistered",
      position: 2,
      schemaVersion: 2,
      known: 1,
    });
    let ahead = true;
    const older: GuardedEventStore = {
      ...readingAll(storage.eventStore),
      readReadable: async (args) => {
        const events = await storage.eventStore.readAll(args);
        const at = ahead ? events.findIndex((event) => event.position === 2) : -1;
        const unreadable = events[at];
        return unreadable === undefined
          ? { events }
          : { events: events.slice(0, at), unreadable: { event: unreadable, error } };
      },
    };
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, logger, eventStore: older });
    expect(await backfill.sweep(START)).toBe(0);
    expect(await backfill.status()).toEqual({ position: 1, caughtUp: false });
    expect(await rows(storage)).toMatchObject({
      "m1:attempts": 1,
      "m1:held-until": START.getTime() + HOLD_MS,
    });
    const due = new Date(START.getTime() + HOLD_MS);
    expect(await backfill.sweep(due)).toBe(0);
    expect(await backfill.status()).toEqual({ position: 1, caughtUp: false });
    expect(await rows(storage)).toMatchObject({
      "m1:attempts": 2,
      "m1:held-until": due.getTime() + 2 * HOLD_MS,
    });
    const waiting = [
      "warn",
      "personal data backfill waits at an event newer code wrote",
      { error },
    ];
    expect(logs.filter(([level]) => level === "warn" || level === "error")).toEqual([
      waiting,
      waiting,
    ]);

    ahead = false;
    expect(await backfill.sweep(new Date(due.getTime() + 2 * HOLD_MS))).toBe(2);
    expect(await backfill.status()).toEqual({ position: 3, caughtUp: true });
    const left = await rows(storage);
    expect(left).not.toHaveProperty("m1:attempts");
    expect(left).not.toHaveProperty("m1:held-until");
  });

  it("waits for the hold another instance set while this one was failing, counting no failure more", async () => {
    const base = await memory().createStorage();
    await append(base, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const heldUntil = START.getTime() + 5 * HOLD_MS;
    const storage: Storage = {
      ...base,
      transact: async () => {
        await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:held-until`, heldUntil);
        await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:attempts`, 3);
        throw new Error("store is down");
      },
    };
    const { backfill } = walker({ storage });
    expect(await backfill.sweep(START)).toBe(0);
    expect(await rows(base)).toMatchObject({ "m1:attempts": 3, "m1:held-until": heldUntil });
    expect(await backfill.nextDueAt()).toEqual(new Date(heldUntil));
  });

  it("rests through a long hold a follow interval at a time, reading nothing of the store in between", async () => {
    const base = await memory().createStorage();
    let down = false;
    const storage: Storage = {
      ...base,
      checkpointStore: {
        ...base.checkpointStore,
        get: (subscriber) =>
          down
            ? Promise.reject(new Error("checkpoints are down"))
            : base.checkpointStore.get(subscriber),
      },
    };
    await base.checkpointStore.set(
      `${BACKFILL_PREFIX}m1:held-until`,
      START.getTime() + 30 * BACKFILL_FOLLOW_INTERVAL_MS,
    );
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, logger });
    expect(await backfill.sweep(START)).toBe(0);
    down = true;
    const next = START.getTime() + BACKFILL_FOLLOW_INTERVAL_MS;
    expect(await backfill.sweep(new Date(next - 1))).toBe(0);
    expect(logs).toEqual([]);
    down = false;
    expect(await backfill.sweep(new Date(next))).toBe(0);
    expect((await rows(base))["m1:lease"]).toBe(next + BACKFILL_LEASE_MS);
  });

  it("pauses in this instance when the store cannot keep the hold", async () => {
    const base = await memory().createStorage();
    let broken = true;
    const storage: Storage = {
      ...base,
      checkpointStore: {
        ...base.checkpointStore,
        get: (subscriber) =>
          broken
            ? Promise.reject(new Error("checkpoints are down"))
            : base.checkpointStore.get(subscriber),
      },
    };
    const { logs, logger } = recording();
    const { backfill } = walker({ storage, logger });
    expect(await backfill.sweep(START)).toBe(0);
    expect(logs).toEqual([
      [
        "error",
        "personal data written before its marks could not be sealed",
        { error: expect.any(Error) },
      ],
      ["error", "personal data backfill could not be held", { error: expect.any(Error) }],
    ]);
    broken = false;
    expect(await backfill.sweep(new Date(START.getTime() + 1))).toBe(0);
    expect(await backfill.nextDueAt()).toEqual(new Date(START.getTime() + HOLD_MS));
    expect(await backfill.sweep(new Date(START.getTime() + HOLD_MS))).toBe(0);
    expect(await backfill.nextDueAt()).toBeNull();
    // Answered in full, the store's next failure waits as long as the first.
    broken = true;
    const again = START.getTime() + HOLD_MS + BACKFILL_FOLLOW_INTERVAL_MS;
    expect(await backfill.sweep(new Date(again))).toBe(0);
    broken = false;
    expect(await backfill.sweep(new Date(again + HOLD_MS - 1))).toBe(0);
    expect(logs.filter(([, message]) => message.includes("could not be sealed"))).toHaveLength(2);
    broken = true;
    expect(await backfill.sweep(new Date(again + HOLD_MS))).toBe(0);
    expect(logs.filter(([, message]) => message.includes("could not be sealed"))).toHaveLength(3);
  });

  it("logs a lease it could not give back, and gives none back it does not hold", async () => {
    const base = await memory().createStorage();
    let refusing = false;
    const storage = transacting(base, (transaction) => ({
      ...transaction,
      checkpointStore: {
        ...transaction.checkpointStore,
        compareAndSet: (subscriber, expected, position) =>
          refusing
            ? Promise.reject(new Error("cannot write"))
            : transaction.checkpointStore.compareAndSet(subscriber, expected, position),
      },
    }));
    const { logs, logger } = recording();
    const idle = walker({ storage, logger });
    await idle.backfill.release();
    expect(logs).toEqual([]);
    const { backfill } = walker({ storage, logger });
    await backfill.sweep(START);
    refusing = true;
    await backfill.release();
    expect(logs).toContainEqual([
      "error",
      "background job could not give its lease back",
      expect.objectContaining({
        lease: `${BACKFILL_PREFIX}m1:lease`,
        error: expect.objectContaining({ message: "cannot write" }),
      }),
    ]);
  });

  it("removes the rows of marks no instance has run for a while, and keeps the others", async () => {
    const storage = await memory().createStorage();
    const at = START.getTime();
    const set = (row: string, value: number) =>
      storage.checkpointStore.set(`${BACKFILL_PREFIX}${row}`, value);
    await set("old:lease", at - BACKFILL_EXPIRY_MS);
    await set("old:position", 9);
    await set("recent:lease", at - BACKFILL_EXPIRY_MS + 1);
    await set("recent:position", 9);
    await set("leaseless:position", 9);
    await storage.checkpointStore.set("policies", 3);
    const { backfill } = walker({ storage });
    await backfill.sweep(START);
    expect(Object.keys(await rows(storage)).sort()).toEqual([
      "m1:lease",
      "m1:started",
      "m1:stores",
      "recent:lease",
      "recent:position",
    ]);
    expect(await storage.checkpointStore.get("policies")).toBe(3);
  });

  it("keeps its own rows, however long ago its lease reads as lapsed when it removes those of other marks", async () => {
    const base = await memory().createStorage();
    const at = START.getTime();
    await base.checkpointStore.set(`${BACKFILL_PREFIX}old:lease`, at - BACKFILL_EXPIRY_MS);
    // An instance on these marks whose clock runs far behind took the lease since the pass did.
    const storage = transacting(base, (transaction) => ({
      ...transaction,
      checkpointStore: {
        ...transaction.checkpointStore,
        list: async () =>
          (await transaction.checkpointStore.list()).map((row) =>
            row.subscriber === `${BACKFILL_PREFIX}m1:lease`
              ? { ...row, position: at - BACKFILL_EXPIRY_MS }
              : row,
          ),
      },
    }));
    await walker({ storage }).backfill.sweep(START);
    expect(Object.keys(await rows(base)).sort()).toEqual(["m1:lease", "m1:started", "m1:stores"]);
  });

  it("walks on from its position when no row tells when its marks started, though other marks did, and takes the pass as their first", async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending("customer", "c-2", "CustomerRegistered", { email: "b" }),
    );
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m0:started`, START.getTime() - 1);
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:position`, 1);
    expect(await walker({ storage }).backfill.sweep(START)).toBe(1);
    expect(await rows(storage)).toMatchObject({
      "m1:started": START.getTime(),
      "m1:position": 2,
    });
  });

  it("keeps when it started from the first pass under its marks", async () => {
    const storage = await memory().createStorage();
    await walker({ storage }).backfill.sweep(START);
    const later = walker({ storage });
    await storage.checkpointStore.remove(`${BACKFILL_PREFIX}m1:lease`);
    await later.backfill.sweep(new Date(START.getTime() + 5_000));
    expect((await rows(storage))["m1:started"]).toBe(START.getTime());
  });

  it("starts over at once after a restore, clearing the copy's hold on the instance that found it first", async () => {
    const storage = await memory().createStorage();
    const { logs, logger } = recording();
    const one = walker({ storage, logger });
    await one.backfill.sweep(START);
    expect(await one.backfill.nextDueAt()).toBeNull();
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:attempts`, 3);
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:held-until`, START.getTime() + HOLD_MS);
    await storage.checkpointStore.remove(`${BACKFILL_PREFIX}m1:stores`);
    await one.backfill.restored(false);
    expect(await rows(storage)).toMatchObject({ "m1:attempts": 3 });
    expect(await one.backfill.nextDueAt()).toEqual(START);
    await one.backfill.sweep(START);
    expect(await one.backfill.status()).toMatchObject({ caughtUp: false });
    await one.backfill.restored(true);
    const left = await rows(storage);
    expect(left).not.toHaveProperty("m1:attempts");
    expect(left).not.toHaveProperty("m1:held-until");
    expect(await one.backfill.nextDueAt()).toEqual(START);
    await one.backfill.sweep(START);
    expect(await one.backfill.status()).toMatchObject({ caughtUp: true });
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
  });

  it("passes at once after a restore, whatever paused it or held the walk elsewhere before", async () => {
    const base = await memory().createStorage();
    await append(
      base,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending("customer", "c-2", "CustomerRegistered", { email: "b" }),
    );
    let broken = true;
    const storage: Storage = {
      ...base,
      checkpointStore: {
        ...base.checkpointStore,
        get: (subscriber) =>
          broken
            ? Promise.reject(new Error("checkpoints are down"))
            : base.checkpointStore.get(subscriber),
      },
    };
    const paused = walker({ storage, batchSize: 1 });
    expect(await paused.backfill.sweep(START)).toBe(0);
    broken = false;
    expect(await paused.backfill.sweep(START)).toBe(0);
    await paused.backfill.restored(false);
    expect(await paused.backfill.sweep(START)).toBe(1);

    const waiting = walker({ storage, batchSize: 1 });
    expect(await waiting.backfill.sweep(START)).toBe(0);
    expect(await waiting.backfill.nextDueAt()).toEqual(
      new Date(START.getTime() + BACKFILL_LEASE_MS),
    );
    await waiting.backfill.restored(false);
    expect(await waiting.backfill.nextDueAt()).toEqual(START);
  });

  it("logs a hold it could not clear after a restore", async () => {
    const base = await memory().createStorage();
    const storage: Storage = {
      ...base,
      checkpointStore: {
        ...base.checkpointStore,
        get: () => Promise.reject(new Error("store is down")),
      },
    };
    const { logs, logger } = recording();
    await walker({ storage, logger }).backfill.restored(true);
    expect(logs).toContainEqual([
      "error",
      "personal data backfill's hold could not be cleared",
      expect.objectContaining({ error: expect.objectContaining({ message: "store is down" }) }),
    ]);
  });
});

describe("the backfill's walk beside an instance on other marks", () => {
  it("leaves an event newer code rewrote while this pass read it, walking no further than it", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "ada@example.com" }));
    // The code before the event's shape changed, which seals the field by its old name.
    const older = {
      ...aggregates,
      byName: {
        ...aggregates.byName,
        contact: {
          name: "contact",
          snapshot: null,
          eventsByType: {
            ContactAdded: { personal: { person: null, fields: ["mail"], categories: {} } },
          },
          retired: new Set(),
          retiredProcesses: new Set(),
        },
      },
    } as unknown as AggregatesRuntime;
    // Newer code takes the walk once this pass has outlasted its lease and a follow interval.
    const newer = walker({ storage, marks: "m2" });
    const later = new Date(START.getTime() + BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    const read = readingAll(storage.eventStore);
    const { backfill } = walker({
      storage,
      code: older,
      eventStore: {
        ...read,
        readReadable: async (args) => {
          const batch = await read.readReadable(args);
          await newer.backfill.sweep(later);
          return batch;
        },
      },
    });

    expect(await backfill.sweep(START)).toBe(0);

    const [rewritten] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(rewritten?.metadata.schemaVersion).toBe(2);
    expect(Object.keys(rewritten?.payload as object)).toEqual(["email"]);
    expect(await rows(storage)).toMatchObject({ "m2:position": 1 });
    expect(await rows(storage)).not.toHaveProperty("m1:position");
  });

  it("leaves older shapes while that instance runs, goes through the stores on each pass, and walks back once it stops", async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("customer", "c-1", "CustomerRegistered", { email: "a" }),
      pending("contact", "c-2", "ContactAdded", { mail: "b" }),
    );
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m0:started`, START.getTime() - 1);
    const { logger, logs } = recording();
    const { backfill, clock } = walker({ storage, logger });
    const contact = async () =>
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).find(
        (event) => event.type === "ContactAdded",
      );

    expect(await backfill.sweep(clock.now())).toBe(2);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 2 });
    expect(await rows(storage)).not.toHaveProperty("m1:stores");
    expect((await contact())?.metadata.schemaVersion).toBe(1);
    expect(await backfill.status()).toEqual({ position: 2, caughtUp: false });
    expect(await backfill.nextDueAt()).not.toBeNull();
    expect(logs.filter(([, message]) => message.endsWith("is sealed"))).toEqual([]);

    // Later than a follow interval after its lease ended, that instance has stopped.
    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(clock.now())).toBe(1);
    const rewritten = await contact();
    expect(rewritten?.metadata.schemaVersion).toBe(2);
    expect(rewritten?.person).toBe("c-2");
    expect(Object.keys(rewritten?.payload as object)).toEqual(["email"]);
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(await rows(storage)).toHaveProperty("m1:stores");
    expect(await backfill.status()).toEqual({ position: 2, caughtUp: true });
    expect(await backfill.nextDueAt()).toBeNull();
    expect(logs.filter(([, message]) => message.endsWith("is sealed"))).toHaveLength(1);
  });

  it("notes the earliest event it left, and takes no lease of other marks long gone for one still running", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}gone:lease`,
      START.getTime() - BACKFILL_FOLLOW_INTERVAL_MS,
    );
    // Held when it stopped: only its lease tells whether it still runs.
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}gone:held-until`,
      START.getTime() + HOLD_MS,
    );
    const { backfill, clock } = walker({ storage });
    await backfill.sweep(clock.now());
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(await backfill.status()).toMatchObject({ caughtUp: true });

    const later = await memory().createStorage();
    await append(
      later,
      pending("contact", "c-1", "ContactAdded", { mail: "a" }),
      pending("contact", "c-2", "ContactAdded", { mail: "b" }),
    );
    await later.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    await later.checkpointStore.set(`${BACKFILL_PREFIX}m1:started`, START.getTime() - 1);
    await later.checkpointStore.set(`${BACKFILL_PREFIX}m1:rewrite`, 2);
    const second = walker({ storage: later, batchSize: 1 });
    await second.backfill.sweep(second.clock.now());
    expect(await rows(later)).toMatchObject({ "m1:rewrite": 1 });
    await second.backfill.sweep(second.clock.now());
    expect(await rows(later)).toMatchObject({ "m1:rewrite": 1 });
  });

  it("counts as running only an instance whose lease lapsed less than a follow interval ago", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    // Started later than these, which walk again from the first event once they see it.
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}idle:started`,
      START.getTime() + BACKFILL_FOLLOW_INTERVAL_MS,
    );
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}idle:position`, START.getTime());
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}stalled:lease`,
      START.getTime() - BACKFILL_FOLLOW_INTERVAL_MS + 1,
    );
    const { backfill, clock } = walker({ storage });
    await backfill.sweep(clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:rewrite": 1 });
    expect(await rows(storage)).toHaveProperty("m1:started");
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
  });

  it("counts as running only an instance on other marks by its lease, never by its other rows", () => {
    const at = START.getTime();
    const row = (name: string) => ({ subscriber: `${BACKFILL_PREFIX}m2:${name}`, position: at });
    expect(
      othersRunningIn({
        checkpoints: [row("started"), row("held-until"), row("stores")],
        marks: "m1",
        at,
      }),
    ).toBe(false);
    expect(othersRunningIn({ checkpoints: [row("lease")], marks: "m1", at })).toBe(true);
    expect(othersRunningIn({ checkpoints: [row("lease")], marks: "m2", at })).toBe(false);
  });

  it("counts as running an instance whose walk is held, which renews its lease through the hold", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const failing = resealsFailing(storage, () => true);
    const held = walker({ storage: failing, marks: "m0" });
    expect(await held.backfill.sweep(START)).toBe(0);
    // Held far longer than a lease, as after failures in a row.
    const holdEnd = START.getTime() + 30 * BACKFILL_FOLLOW_INTERVAL_MS;
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m0:held-until`, holdEnd);
    expect(await held.backfill.nextDueAt()).toEqual(new Date(START.getTime() + HOLD_MS));

    const { backfill } = walker({ storage });
    for (let interval = 1; interval <= 20; interval += 1) {
      const at = new Date(START.getTime() + interval * BACKFILL_FOLLOW_INTERVAL_MS);
      await held.backfill.sweep(at);
      await backfill.sweep(at);
    }
    expect(await held.backfill.nextDueAt()).toEqual(new Date(holdEnd));
    expect(await backfill.status()).toMatchObject({ caughtUp: false });
    expect(await rows(storage)).toMatchObject({
      "m0:held-until": holdEnd,
      "m0:attempts": 1,
      "m1:rewrite": 1,
    });
  });

  it("records its sets sealed through its position once caught up with none running, and again once another walk recorded its own since", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    const older = { ...own, fingerprint: "older", marks: null };
    await storage.eventStore.recordMarks({ marks: [own, older], at: START.toISOString() });
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf()).map(({ fingerprint, sealedThrough }) => [
          fingerprint === own.fingerprint ? "own" : fingerprint,
          sealedThrough,
        ]),
      );
    const { backfill, clock } = walker({ storage, code });
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ own: null, older: null });

    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await backfill.status()).toMatchObject({ caughtUp: true });
    expect(await sealed()).toEqual({ own: 1, older: null });

    // A walk under the older set caught up as far since, while this instance was stalled.
    await storage.eventStore.recordSealed({ sets: [older], through: 1 });
    expect(await sealed()).toEqual({ own: null, older: 1 });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ own: 1, older: null });
  });

  it("tells the set of its type sealed furthest among those of every name it had, and records its own again once a former name's is", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    const former = { ...own, type: "CustomerSignedUp", fingerprint: "former", marks: null };
    await storage.eventStore.recordMarks({ marks: [former], at: START.toISOString() });
    await storage.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf()).map(({ type, sealedThrough }) => [
          type,
          sealedThrough,
        ]),
      );
    const { backfill, clock } = walker({ storage, code });
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerSignedUp: null, CustomerRegistered: 1 });

    // A walk of code from before the rename, stalled until now, sealed as far under its own set
    // since: as far is not further, and this one's set was recorded after, so it stays the last.
    await storage.eventStore.recordSealed({ sets: [former], through: 1 });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerSignedUp: 1, CustomerRegistered: 1 });

    // Then further, over an event written meanwhile: this walk follows and records its own again.
    await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
    await storage.eventStore.recordSealed({ sets: [former], through: 2 });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerSignedUp: 2, CustomerRegistered: 2 });
  });

  it("records its set again while another of its type is recorded sealed as far, which leaves its own the one sealed last", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    const older = { ...own, fingerprint: "older", marks: null };
    await storage.eventStore.recordMarks({ marks: [own, older], at: START.toISOString() });
    // Given together, as no walk gives them, both are sealed through the same event.
    await storage.eventStore.recordSealed({ sets: [own, older], through: 1 });
    await walker({ storage, code }).backfill.sweep(START);
    expect(
      (await storage.eventStore.marksOf()).map(({ fingerprint, sealedThrough }) => [
        fingerprint === own.fingerprint ? "own" : fingerprint,
        sealedThrough,
      ]),
    ).toEqual([
      ["own", 1],
      ["older", null],
    ]);
  });

  it("tells the set of its type sealed furthest by aggregate, type and marks, and records its own again only once it is not", async () => {
    const storage = await memory().createStorage();
    const { code, own } = sealingCode();
    const older = { ...own, fingerprint: "older", marks: null };
    // Recorded before its own: the same marks on a type of another aggregate and on another type
    // of its own, those types under other marks too, which their walks sealed on the empty store,
    // and its type's older set.
    const alike = [
      { ...own, aggregateType: "client" },
      { ...own, type: "CustomerImported" },
    ];
    const unlike = alike.map((set) => ({ ...set, fingerprint: "older", marks: null }));
    await storage.eventStore.recordMarks({
      marks: [...alike, ...unlike, older],
      at: START.toISOString(),
    });
    await storage.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    await storage.eventStore.recordSealed({ sets: unlike, through: 0 });
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf({ aggregateType: "customer", type: own.type })).map(
          ({ fingerprint, sealedThrough }) => [
            fingerprint === own.fingerprint ? "own" : fingerprint,
            sealedThrough,
          ],
        ),
      );
    // Runs once the pass caught up, before it reads the sets to record.
    let meanwhile: (() => Promise<unknown>) | null = null;
    const read = readingAll(storage.eventStore);
    const { backfill, clock } = walker({
      storage,
      code,
      eventStore: {
        ...read,
        marksOf: async (of) => {
          const run = meanwhile;
          meanwhile = null;
          await run?.();
          return read.marksOf(of);
        },
      },
    });
    const pass = async (...events: PendingEvent[]) => {
      await append(storage, ...events);
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await backfill.sweep(clock.now());
    };

    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ own: 0, older: null });
    await pass(pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    expect(await sealed()).toEqual({ own: 0, older: null });

    await storage.eventStore.recordSealed({ sets: [older], through: 1 });
    await pass();
    expect(await sealed()).toEqual({ own: 1, older: null });
    // A walk under the older set, stalled since the store was empty, records its set late.
    await storage.eventStore.recordSealed({ sets: [older], through: 0 });
    await pass();
    expect(await sealed()).toEqual({ own: 1, older: 0 });

    // One on a clock far behind walks an event written meanwhile, and records its set first.
    meanwhile = async () => {
      await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
      await storage.eventStore.recordSealed({ sets: [older], through: 2 });
    };
    await pass();
    expect(await sealed()).toEqual({ own: 1, older: 2 });
    await pass();
    expect(await sealed()).toEqual({ own: 2, older: null });
  });

  it("records its own set no further while it is the last sealed, though a former name's recorded before it is sealed as far", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    const former = { ...own, type: "CustomerSignedUp", fingerprint: "former", marks: null };
    await storage.eventStore.recordMarks({ marks: [former], at: START.toISOString() });
    await storage.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf()).map(({ type, sealedThrough }) => [
          type,
          sealedThrough,
        ]),
      );
    const { backfill, clock } = walker({ storage, code });
    await backfill.sweep(clock.now());
    await storage.eventStore.recordSealed({ sets: [former], through: 1 });

    await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await backfill.status()).toEqual({ position: 2, caughtUp: true });
    expect(await sealed()).toEqual({ CustomerSignedUp: 1, CustomerRegistered: 1 });
  });

  it("records its own set again once a former name's set of the same marks is sealed further", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    // A rename that changed no mark: the set under the former name has the same fingerprint.
    const former = { ...own, type: "CustomerSignedUp" };
    await storage.eventStore.recordMarks({ marks: [former], at: START.toISOString() });
    await storage.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf()).map(({ type, sealedThrough }) => [
          type,
          sealedThrough,
        ]),
      );
    const { backfill, clock } = walker({ storage, code });
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerSignedUp: null, CustomerRegistered: 1 });

    await append(storage, pending("customer", "c-2", "CustomerRegistered", { email: "b" }));
    await storage.eventStore.recordSealed({ sets: [former], through: 2 });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerSignedUp: 2, CustomerRegistered: 2 });
  });

  it("tells the set sealed last of each type apart from those of its other types", async () => {
    const storage = await memory().createStorage();
    const { code: one } = sealingCode();
    const customer = one.byName.customer as AggregatesRuntime["byName"][string];
    const registered = customer.eventsByType.CustomerRegistered;
    const code = {
      ...one,
      byName: {
        customer: {
          ...customer,
          eventsByType: {
            CustomerRegistered: registered,
            CustomerVerified: { ...registered, type: "CustomerVerified" },
          },
        },
      },
    } as unknown as AggregatesRuntime;
    await storage.eventStore.recordMarks({
      marks: currentMarkSets(code, { all: [] }),
      at: START.toISOString(),
    });
    const sealed = async () =>
      Object.fromEntries(
        (await storage.eventStore.marksOf()).map(({ type, sealedThrough }) => [
          type,
          sealedThrough,
        ]),
      );
    const { backfill, clock } = walker({ storage, code });
    await backfill.sweep(clock.now());
    expect(await sealed()).toEqual({ CustomerRegistered: 0, CustomerVerified: 0 });

    // Each is the last sealed of its type: neither is recorded further.
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await backfill.status()).toEqual({ position: 1, caughtUp: true });
    expect(await sealed()).toEqual({ CustomerRegistered: 0, CustomerVerified: 0 });
  });

  it("records no set sealed once a walk on other marks took its lease after the pass read none running, and does once that lease lapsed", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    await storage.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    // A walk on other marks that stopped a follow interval ago, and takes its lease again.
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m2:lease`,
      START.getTime() - BACKFILL_FOLLOW_INTERVAL_MS,
    );
    const { listing, meanwhile } = listingMeanwhile(storage);
    const sealedThrough = async () =>
      (await storage.eventStore.marksOf()).map(({ sealedThrough: through }) => through);
    const { backfill, clock } = walker({ storage: listing, code });
    const retiring = createBackfillLease({ storage, marks: "m2", clock, logger: silentLogger });
    meanwhile(() => retiring.take(clock.now().getTime()));
    await backfill.sweep(clock.now());
    expect(await backfill.status()).toMatchObject({ caughtUp: true });
    expect((await rows(storage))["m2:lease"]).toBe(START.getTime() + BACKFILL_LEASE_MS);
    expect(await sealedThrough()).toEqual([null]);

    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await sealedThrough()).toEqual([1]);
  });

  it("records its sets sealed though rows besides the leases of other marks changed since the pass read them, its own lease among them, in whatever order the store lists them", async () => {
    const base = await memory().createStorage();
    await append(base, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    const { code, own } = sealingCode();
    await base.eventStore.recordMarks({ marks: [own], at: START.toISOString() });
    for (const other of ["m2", "m3"]) {
      await base.checkpointStore.set(
        `${BACKFILL_PREFIX}${other}:lease`,
        START.getTime() - BACKFILL_FOLLOW_INTERVAL_MS,
      );
    }
    const { listing, meanwhile } = listingMeanwhile(
      transacting(base, (transaction) => ({
        ...transaction,
        checkpointStore: {
          ...transaction.checkpointStore,
          list: async () => [...(await transaction.checkpointStore.list())].reverse(),
        },
      })),
    );
    const { backfill, clock } = walker({ storage: listing, code });
    // Half its lease spent meanwhile, the pass renews it as it goes through the stores; a walk on
    // other marks that failed before it took its lease holds itself.
    meanwhile(async () => {
      clock.advance(BACKFILL_LEASE_MS / 2);
      await base.checkpointStore.set(`${BACKFILL_PREFIX}m2:attempts`, 1);
      await base.checkpointStore.set(`${BACKFILL_PREFIX}m2:held-until`, START.getTime() + HOLD_MS);
    });
    await backfill.sweep(START);
    expect((await rows(base))["m1:lease"]).toBe(
      START.getTime() + BACKFILL_LEASE_MS / 2 + BACKFILL_LEASE_MS,
    );
    expect((await base.eventStore.marksOf()).map(({ sealedThrough }) => sealedThrough)).toEqual([
      1,
    ]);
  });

  it("leaves an event a waiting redaction holds back in its older shape, writes the rest, and walks back to it once the redaction waits no more", async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("contact", "c-1", "ContactAdded", { mail: "a" }),
      pending("contact", "c-2", "ContactAdded", { mail: "b" }),
    );
    const held = waitsRowOf({ eventId: "r-1", forgottenAt: START.toISOString() }, "e-1");
    await storage.checkpointStore.set(held, 1);
    const { backfill, clock } = walker({ storage });
    const versions = async () =>
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ metadata }) => metadata.schemaVersion,
      );

    expect(await backfill.sweep(clock.now())).toBe(2);
    expect(await versions()).toEqual([1, 2]);
    expect(await rows(storage)).toMatchObject({ "m1:rewrite": 1 });
    expect(await backfill.status()).toMatchObject({ caughtUp: false });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await versions()).toEqual([1, 2]);

    await storage.checkpointStore.remove(held);
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(await versions()).toEqual([2, 2]);
    expect(await backfill.status()).toMatchObject({ caughtUp: true });
  });

  it("runs the reconciliation it is given before it writes any event in its current shape once an instance on other marks stopped, and writes none while that fails", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m0:started`, START.getTime() - 1);
    const version = async () =>
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 }))[0]?.metadata
        .schemaVersion;
    const settled: (number | undefined)[] = [];
    // After when a run of it settles the walk: the first pass that no longer saw that instance.
    const afters: number[] = [];
    let reads = false;
    const { backfill, clock } = walker({
      storage,
      settle: async (after) => {
        settled.push(await version());
        afters.push(after);
        return reads;
      },
    });

    await backfill.sweep(clock.now());
    expect(settled).toEqual([]);
    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    expect(await backfill.sweep(clock.now())).toBe(0);
    expect(settled).toEqual([1]);
    const gone = clock.now().getTime();
    expect(afters).toEqual([gone]);
    expect(await version()).toBe(1);
    // It rests a follow interval before it tries again.
    expect(await backfill.sweep(clock.now())).toBe(0);
    expect(settled).toEqual([1]);

    reads = true;
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(settled).toEqual([1, 1]);
    expect(afters).toEqual([gone, gone]);
    expect(await version()).toBe(2);
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(settled).toEqual([1, 1]);
    // A copy restored may hold what that code left again: it runs the reconciliation once more.
    await backfill.restored(false);
    await backfill.sweep(clock.now());
    expect(settled).toEqual([1, 1, 2]);
  });

  it("ends a pass whose walk back another instance moved first, and walks back on the next", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const earlier = START.getTime() - 1_000;
    for (const [name, value] of [
      ["started", earlier],
      ["position", 1],
      ["rewrite", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    let raced = false;
    const racing: Storage = {
      ...storage,
      checkpointStore: {
        ...storage.checkpointStore,
        compareAndSet: async (subscriber, expected, next) => {
          if (raced || subscriber !== `${BACKFILL_PREFIX}m1:position`) {
            return storage.checkpointStore.compareAndSet(subscriber, expected, next);
          }
          raced = true;
          return false;
        },
      },
    };
    const { backfill, clock } = walker({ storage: racing });

    expect(await backfill.sweep(clock.now())).toBe(0);
    expect(await rows(storage)).toMatchObject({ "m1:position": 1, "m1:rewrite": 1 });
    expect(await rows(storage)).not.toHaveProperty("m1:stores");
    expect(await backfill.sweep(clock.now())).toBe(1);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 1 }))[0]?.metadata,
    ).toMatchObject({
      schemaVersion: 2,
    });
  });

  it("runs the reconciliation once an instance on other marks stopped, though it left no event in an older shape", async () => {
    const storage = await memory().createStorage();
    await append(storage, {
      ...pending("contact", "c-1", "ContactAdded", { mail: "a" }),
      metadata: { ...metadata, schemaVersion: 2 },
    });
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    let settled = 0;
    const { backfill, clock } = walker({
      storage,
      settle: async () => {
        settled += 1;
        return true;
      },
    });

    await backfill.sweep(clock.now());
    expect(settled).toBe(0);
    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());
    expect(settled).toBe(1);
  });

  it("runs the reconciliation before it walks back to an event an earlier walk left in an older shape, with no instance on other marks seen", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const earlier = START.getTime() - 1_000;
    for (const [name, value] of [
      ["started", earlier],
      ["position", 1],
      ["stores", earlier],
      ["rewrite", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    let settled = 0;
    const { backfill, clock } = walker({
      storage,
      settle: async () => {
        settled += 1;
        return true;
      },
    });

    await backfill.sweep(clock.now());
    expect(settled).toBe(1);
  });

  it("runs the reconciliation once before its first pass, though it saw no instance on other marks and nothing was left in an older shape", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    let settled = 0;
    const { backfill, clock } = walker({
      storage,
      settle: async (after) => {
        // Any run since this instance started settles it.
        expect(after).toBe(Number.NEGATIVE_INFINITY);
        settled += 1;
        return true;
      },
    });

    await backfill.sweep(clock.now());
    await append(storage, pending("contact", "c-2", "ContactAdded", { mail: "b" }));
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await backfill.sweep(clock.now());

    expect(settled).toBe(1);
    expect(await backfill.status()).toMatchObject({ caughtUp: true });
  });

  it("is not caught up while a rewrite is left, and goes through the stores again after walking back", async () => {
    const storage = await memory().createStorage();
    await append(storage, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const earlier = START.getTime() - 1_000;
    for (const [name, value] of [
      ["started", earlier],
      ["position", 1],
      ["stores", earlier],
      ["rewrite", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    const { backfill, clock } = walker({ storage });
    expect(await backfill.status()).toEqual({ position: 1, caughtUp: false });
    expect(await backfill.sweep(clock.now())).toBe(1);
    expect(await rows(storage)).toMatchObject({ "m1:stores": START.getTime(), "m1:position": 1 });
    expect(await backfill.status()).toEqual({ position: 1, caughtUp: true });
  });

  it("walks nothing on a pass that finds its position moved as it walks back", async () => {
    const base = await memory().createStorage();
    await append(base, pending("contact", "c-1", "ContactAdded", { mail: "a" }));
    const position = `${BACKFILL_PREFIX}m1:position`;
    for (const [name, value] of [
      ["started", START.getTime() - 1_000],
      ["position", 1],
      ["rewrite", 1],
    ] as const) {
      await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    // Another instance walks an event on as this one walks back.
    const storage: Storage = {
      ...base,
      checkpointStore: {
        ...base.checkpointStore,
        compareAndSet: async (subscriber, expected, next) => {
          if (subscriber === position) await base.checkpointStore.set(position, expected + 1);
          return base.checkpointStore.compareAndSet(subscriber, expected, next);
        },
      },
    };
    const read = readingAll(base.eventStore);
    const walked: unknown[] = [];
    const { backfill } = walker({
      storage,
      eventStore: {
        ...read,
        readReadable: (args) => {
          walked.push(args);
          return read.readReadable(args);
        },
      },
    });
    expect(await backfill.sweep(START)).toBe(0);
    expect(walked).toEqual([]);
    expect(await rows(base)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
  });

  it("is not caught up once an instance that lost the walk noted an event it left while the pass ran", async () => {
    const base = await memory().createStorage();
    // Stalled since it read an instance on other marks running, it notes what it left late.
    const storage: Storage = {
      ...base,
      scheduler: {
        ...base.scheduler,
        list: async (args) => {
          await base.checkpointStore.set(`${BACKFILL_PREFIX}m1:rewrite`, 1);
          return base.scheduler.list(args);
        },
      },
    };
    const { backfill } = walker({ storage });
    expect(await backfill.sweep(START)).toBe(0);
    expect(await backfill.nextDueAt()).toEqual(
      new Date(START.getTime() + BACKFILL_FOLLOW_INTERVAL_MS),
    );
  });

  it("erases the answers remembered under other marks on the stores' pass, and counts them", async () => {
    const storage = await memory().createStorage();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const key = await openedKey(stored);
    const answer = (id: string, marks: string) =>
      seal({
        key,
        place: answerPlace({ key: id, persons: [] }).place,
        person: "c-1",
        category: "default",
        value: { key: "k", fingerprint: "fp", outcome: {}, marks },
      });
    const remember = async (id: string, marks: string) =>
      storage.idempotencyStore.put({
        key: id,
        answer: await answer(id, marks),
        expiresAt: new Date(START.getTime() + 86_400_000).toISOString(),
        persons: [{ person: "c-1", fingerprint: stored.fingerprint }],
        now: START,
      });
    await remember("older", "m0");
    await remember("current", "m1");
    const { logger, logs } = recording();
    const { backfill, clock } = walker({ storage, logger });
    expect(await backfill.sweep(clock.now())).toBe(1);
    const left = await storage.idempotencyStore.list({ now: START });
    expect(left.map(({ key: id, answer: kept }) => [id, kept === null])).toEqual([
      ["current", false],
      ["older", true],
    ]);
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      expect.objectContaining({ answers: 1 }),
    ]);
  });
});

describe("the backfill's walk past an event its upcasts throw on", () => {
  // `aggregates`, but the upcasts of `ContactAdded` throw on the contact c-1 unless they `read` it.
  const upcasting = (read: boolean): AggregatesRuntime => (read ? throwingOn() : throwingOn("c-1"));

  // The store, telling where each read of the walk started.
  const watched = (storage: Storage) => {
    const read = readingAll(storage.eventStore);
    const after: number[] = [];
    const eventStore: GuardedEventStore = {
      ...read,
      readReadable: (args) => {
        after.push(args.afterPosition);
        return read.readReadable(args);
      },
    };
    return { eventStore, after };
  };

  const versions = async (storage: Storage) =>
    (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
      ({ metadata }) => metadata.schemaVersion,
    );

  const contacts = async () => {
    const storage = await memory().createStorage();
    await append(
      storage,
      pending("contact", "c-1", "ContactAdded", { mail: "a" }),
      pending("contact", "c-2", "ContactAdded", { mail: "b" }),
    );
    return storage;
  };

  it("leaves it as stored and noted, warning once, and walks back to it once on each instance that walks after it, which code that reads it writes", async () => {
    const storage = await contacts();
    const { logger, logs } = recording();
    const first = watched(storage);
    const one = walker({ storage, code: upcasting(false), eventStore: first.eventStore, logger });
    expect(await one.backfill.sweep(one.clock.now())).toBe(2);
    expect(await versions(storage)).toEqual([1, 2]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
    expect(await one.backfill.status()).toEqual({ position: 2, caughtUp: false });
    for (let pass = 0; pass < 2; pass += 1) {
      one.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await one.backfill.sweep(one.clock.now());
    }
    expect(first.after).toEqual([0, 2, 2]);
    expect(logs.filter(([level]) => level === "warn")).toEqual([
      [
        "warn",
        "an event stored in an older shape stays as stored, as the error says; what only its current shape marks stays in the clear until code that reads it runs",
        expect.objectContaining({ eventId: "contact-c-1-ContactAdded" }),
      ],
    ]);
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
    await one.backfill.release();

    // Another instance of the same code walks back to it once, and finds it as unreadable.
    const second = watched(storage);
    const two = walker({ storage, code: upcasting(false), eventStore: second.eventStore });
    two.clock.advance(3 * BACKFILL_FOLLOW_INTERVAL_MS);
    for (let pass = 0; pass < 2; pass += 1) {
      await two.backfill.sweep(two.clock.now());
      two.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    }
    expect(second.after).toEqual([0, 2]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
    await two.backfill.release();

    const fixed = walker({ storage, code: upcasting(true) });
    fixed.clock.advance(6 * BACKFILL_FOLLOW_INTERVAL_MS);
    await fixed.backfill.sweep(fixed.clock.now());
    expect(await versions(storage)).toEqual([2, 2]);
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(await fixed.backfill.status()).toEqual({ position: 2, caughtUp: true });
  });

  it("walks past it to the head while another event it noted is held back, and back to it once that one is released", async () => {
    const storage = await contacts();
    await append(storage, pending("contact", "c-3", "ContactAdded", { mail: "c" }));
    const held = waitsRowOf({ eventId: "r-1", forgottenAt: START.toISOString() }, "e-1");
    await storage.checkpointStore.set(held, 2);
    const { eventStore, after } = watched(storage);
    const { logger, logs } = recording();
    const { backfill, clock } = walker({
      storage,
      code: upcasting(false),
      eventStore,
      logger,
      batchSize: 1,
    });
    const sweeps = async (count: number) => {
      for (let sweep = 0; sweep < count; sweep += 1) await backfill.sweep(clock.now());
    };
    const pass = async () => {
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await sweeps(1);
    };

    await sweeps(4);
    await pass();
    expect(after).toEqual([0, 1, 2, 3, 3]);
    expect(await versions(storage)).toEqual([1, 1, 2]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 3, "m1:rewrite": 1 });

    await storage.checkpointStore.remove(held);
    await pass();
    await sweeps(3);
    await pass();
    expect(after).toEqual([0, 1, 2, 3, 3, 0, 1, 2, 3, 3]);
    expect(await versions(storage)).toEqual([1, 2, 2]);
    expect(await backfill.status()).toEqual({ position: 3, caughtUp: false });
    expect(logs.filter(([level]) => level === "warn")).toHaveLength(1);
  });

  it("walks back to it once another instance may have walked, it left another event while one on other marks ran, or the database went back to a copy", async () => {
    const storage = await contacts();
    const { eventStore, after } = watched(storage);
    let lost = false;
    const { backfill, clock } = walker({
      storage,
      code: upcasting(false),
      eventStore,
      leased: (lease) => ({ ...lease, take: async (at) => !lost && (await lease.take(at)) }),
    });
    const pass = async () => {
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await backfill.sweep(clock.now());
    };

    await backfill.sweep(clock.now());
    await pass();
    lost = true;
    await pass();
    lost = false;
    await pass();
    await pass();
    expect(after).toEqual([0, 2, 0, 2]);

    // An instance on other marks writes an event in an older shape, which this walk leaves.
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      clock.now().getTime() + BACKFILL_FOLLOW_INTERVAL_MS + BACKFILL_LEASE_MS,
    );
    await append(storage, pending("contact", "c-3", "ContactAdded", { mail: "c" }));
    await pass();
    expect(after).toEqual([0, 2, 0, 2, 2]);
    clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await pass();
    await pass();
    expect(after).toEqual([0, 2, 0, 2, 2, 0, 3]);
    expect(await versions(storage)).toEqual([1, 2, 2]);

    await backfill.restored(true);
    await backfill.sweep(clock.now());
    expect(after).toEqual([0, 2, 0, 2, 2, 0, 3, 0]);
  });

  it("walks back to it once another instance took the lease while this one stalled, though it gave it back", async () => {
    const storage = await contacts();
    const first = watched(storage);
    const one = walker({ storage, code: upcasting(false), eventStore: first.eventStore });
    await one.backfill.sweep(one.clock.now());

    const two = walker({ storage, code: upcasting(false) });
    for (const { clock } of [one, two])
      clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await two.backfill.sweep(two.clock.now());
    await two.backfill.release();

    await one.backfill.sweep(one.clock.now());
    expect(first.after).toEqual([0, 0]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
  });
});

describe.each([
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
] as const)("the backfill's walk back to what it noted, on %s", (_name, adapterOf) => {
  const added = (id: string): PendingEvent => pending("contact", id, "ContactAdded", { mail: id });

  const stored = async (...events: readonly PendingEvent[]): Promise<Storage> => {
    const storage = await adapterOf().createStorage();
    await append(storage, ...events);
    return storage;
  };

  const versions = async (storage: Storage) =>
    (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
      ({ metadata }) => metadata.schemaVersion,
    );

  // Enough sweeps for a walk of a few batches to rest at the head.
  const sweeps = async ({ backfill, clock }: ReturnType<typeof walker>): Promise<void> => {
    for (let sweep = 0; sweep < 10; sweep += 1) await backfill.sweep(clock.now());
  };

  // The first walk: c-1 left and noted, and whatever else its upcasts throw on left.
  const noted = async (storage: Storage, ...unread: readonly string[]): Promise<void> => {
    const first = walker({ storage, code: throwingOn("c-1", ...unread) });
    await first.backfill.sweep(first.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:rewrite": 1 });
    await first.backfill.release();
  };

  interface Seen {
    readonly at: string;
    readonly position: number;
    readonly caughtUp: boolean;
  }

  const caughtUp = (seen: readonly Seen[]): readonly Seen[] => seen.filter((each) => each.caughtUp);

  const named = (row: string): string => row.slice(row.lastIndexOf(":") + 1);

  // An instance whose `status()` is read, into `seen`, after each write it makes and as each batch
  // starts.
  const probed = (storage: Storage, args: Omit<WalkerArgs, "storage" | "eventStore"> = {}) => {
    const seen: Seen[] = [];
    const reader: { status?: () => Promise<PersonalDataBackfillStatus> } = {};
    const say = async (at: string): Promise<void> => {
      if (reader.status !== undefined) seen.push({ at, ...(await reader.status()) });
    };
    const { checkpointStore } = storage;
    const read = readingAll(storage.eventStore);
    const walked = walker({
      ...args,
      storage: {
        ...storage,
        transact: async (work) => {
          const result = await storage.transact(work);
          await say("transaction");
          return result;
        },
        checkpointStore: {
          ...checkpointStore,
          set: async (row, position) => {
            await checkpointStore.set(row, position);
            await say(`set ${named(row)}`);
          },
          compareAndSet: async (row, expected, position) => {
            const moved = await checkpointStore.compareAndSet(row, expected, position);
            await say(`compare and set ${named(row)}`);
            return moved;
          },
          remove: async (row) => {
            await checkpointStore.remove(row);
            await say(`remove ${named(row)}`);
          },
        },
      },
      eventStore: {
        ...read,
        readReadable: async (batch) => {
          await say(`batch after ${batch.afterPosition}`);
          return read.readReadable(batch);
        },
      },
    });
    reader.status = walked.backfill.status;
    return { ...walked, seen };
  };

  // The storage of an instance that stops for good after `writes` writes: every later one hangs.
  const stoppingAfter = (storage: Storage, writes: number) => {
    let made = 0;
    const stopped = Promise.withResolvers<false>();
    const write = <T>(run: () => Promise<T>): Promise<T> => {
      if (made === writes) {
        stopped.resolve(false);
        return new Promise<T>(() => {});
      }
      made += 1;
      return run();
    };
    const { checkpointStore } = storage;
    const stopping: Storage = {
      ...storage,
      transact: (work) => write(() => storage.transact(work)),
      checkpointStore: {
        ...checkpointStore,
        set: (row, position) => write(() => checkpointStore.set(row, position)),
        compareAndSet: (row, expected, position) =>
          write(() => checkpointStore.compareAndSet(row, expected, position)),
        remove: (row) => write(() => checkpointStore.remove(row)),
      },
    };
    return { storage: stopping, stopped: stopped.promise };
  };

  // The storage and store of an instance that waits at each step `pauseAt` names, as it reads the
  // batch after a position or once it moved its own to one, until that pause is resumed.
  const pausing = (storage: Storage) => {
    const pauses = new Map<
      string,
      { readonly reached: PromiseWithResolvers<void>; readonly resumed: PromiseWithResolvers<void> }
    >();
    const wait = async (step: string): Promise<void> => {
      const pause = pauses.get(step);
      if (pause === undefined) return;
      pauses.delete(step);
      pause.reached.resolve();
      await pause.resumed.promise;
    };
    const { checkpointStore } = storage;
    const read = readingAll(storage.eventStore);
    const pauseAt = (step: `batch after ${number}` | `moved to ${number}`) => {
      const pause = {
        reached: Promise.withResolvers<void>(),
        resumed: Promise.withResolvers<void>(),
      };
      pauses.set(step, pause);
      return { reached: pause.reached.promise, resume: () => pause.resumed.resolve() };
    };
    return {
      storage: {
        ...storage,
        checkpointStore: {
          ...checkpointStore,
          compareAndSet: async (row, expected, position) => {
            const moved = await checkpointStore.compareAndSet(row, expected, position);
            if (moved && row.endsWith(":position")) await wait(`moved to ${position}`);
            return moved;
          },
        },
      } satisfies Storage,
      eventStore: {
        ...read,
        readReadable: async (batch) => {
          await wait(`batch after ${batch.afterPosition}`);
          return read.readReadable(batch);
        },
      } satisfies GuardedEventStore,
      pauseAt,
    };
  };

  // The storage and store of an instance that, once it read a batch, runs `meanwhile`, as another
  // instance writing the note, right after its next `step`: reading the note, or moving its
  // position.
  const writingMeanwhile = (
    storage: Storage,
    step: "read" | "moved",
    meanwhile: (storage: Storage) => Promise<unknown>,
  ) => {
    let armed = false;
    const run = async (): Promise<void> => {
      if (!armed) return;
      armed = false;
      await meanwhile(storage);
    };
    const { checkpointStore } = storage;
    const read = readingAll(storage.eventStore);
    return {
      storage: {
        ...storage,
        checkpointStore: {
          ...checkpointStore,
          get: async (row) => {
            const position = await checkpointStore.get(row);
            if (step === "read" && row.endsWith(":rewrite")) await run();
            return position;
          },
          compareAndSet: async (row, expected, position) => {
            const moved = await checkpointStore.compareAndSet(row, expected, position);
            if (step === "moved" && row.endsWith(":position")) await run();
            return moved;
          },
        },
      } satisfies Storage,
      eventStore: {
        ...read,
        readReadable: async (batch) => {
          const readable = await read.readReadable(batch);
          armed = true;
          return readable;
        },
      } satisfies GuardedEventStore,
    };
  };

  const rewriteRow = `${BACKFILL_PREFIX}m1:rewrite`;

  const waits = waitsRowOf({ eventId: "r-1", forgottenAt: START.toISOString() }, "e-1");

  it("is never caught up as an instance restarted walks back to an event its upcasts throw on", async () => {
    const storage = await stored(added("c-1"), added("c-2"));
    await noted(storage);

    const restarted = probed(storage, { code: throwingOn("c-1") });
    restarted.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await restarted.backfill.sweep(restarted.clock.now());

    expect(restarted.seen).toContainEqual({
      at: "batch after 0",
      position: 0,
      caughtUp: false,
    });
    expect(caughtUp(restarted.seen)).toEqual([]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
  });

  it("is never caught up as it walks back to an event a waiting redaction held back, until it is back at the head", async () => {
    const storage = await stored(added("c-1"), added("c-2"), added("c-3"));
    await storage.checkpointStore.set(waits, 1);
    const walk = probed(storage, { batchSize: 1 });
    await sweeps(walk);
    expect(await walk.backfill.status()).toEqual({ position: 3, caughtUp: false });
    walk.seen.splice(0);

    await storage.checkpointStore.remove(waits);
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await sweeps(walk);

    expect(walk.seen).toContainEqual({ at: "batch after 0", position: 0, caughtUp: false });
    const head = walk.seen.findIndex(({ at }) => at === "batch after 3");
    expect(head).toBeGreaterThan(0);
    expect(caughtUp(walk.seen.slice(0, head + 1))).toEqual([]);
    expect(await versions(storage)).toEqual([2, 2, 2]);
    expect(await walk.backfill.status()).toEqual({ position: 3, caughtUp: true });
  });

  it("is never caught up as it walks back through events it noted in different batches, the first of which code now reads", async () => {
    const storage = await stored(...["c-1", "c-2", "c-3", "c-4", "c-5"].map(added));
    const before = walker({ storage, code: throwingOn("c-1", "c-3", "c-5"), batchSize: 1 });
    await sweeps(before);
    expect(await rows(storage)).toMatchObject({ "m1:position": 5, "m1:rewrite": 1 });
    await before.backfill.release();

    const after = probed(storage, { code: throwingOn("c-3", "c-5"), batchSize: 1 });
    after.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await sweeps(after);

    expect(after.seen).toContainEqual({ at: "batch after 0", position: 0, caughtUp: false });
    expect(caughtUp(after.seen)).toEqual([]);
    expect(await versions(storage)).toEqual([2, 2, 1, 2, 1]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 5, "m1:rewrite": 3 });
  });

  it("keeps the note past the event it names, which needs nothing any more, until it is back at the head", async () => {
    // The event noted needs nothing now, as one a redaction wrote since.
    const storage = await stored(pending("order", "o-1", "OrderShipped", {}), added("c-2"));
    const earlier = START.getTime() - 1_000;
    for (const [name, value] of [
      ["started", earlier],
      ["position", 2],
      ["stores", earlier],
      ["rewrite", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, value);
    }
    const walk = probed(storage, { code: throwingOn("c-2"), batchSize: 1 });
    await sweeps(walk);

    expect(walk.seen).toContainEqual({ at: "batch after 1", position: 1, caughtUp: false });
    expect(caughtUp(walk.seen)).toEqual([]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 2 });
  });

  it.each([
    [
      "an event its upcasts throw on, with code that reads it",
      { before: throwingOn("c-1"), after: throwingOn(), held: false, written: true },
    ],
    [
      "an event its upcasts throw on, with code that does not",
      { before: throwingOn("c-1"), after: throwingOn("c-1"), held: false, written: false },
    ],
    [
      "an event a waiting redaction held back, once released",
      { before: aggregates, after: aggregates, held: true, written: true },
    ],
  ])(
    "is not caught up wherever an instance walking back to %s stops, and another wakes to walk back again",
    async (_noted, { before, after, held, written }) => {
      let stops = 0;
      for (; ; stops += 1) {
        const storage = await stored(added("c-1"), added("c-2"));
        if (held) await storage.checkpointStore.set(waits, 1);
        const first = walker({ storage, code: before, batchSize: 1 });
        await sweeps(first);
        expect(await first.backfill.status()).toEqual({ position: 2, caughtUp: false });
        await first.backfill.release();
        if (held) await storage.checkpointStore.remove(waits);

        const { storage: stopping, stopped } = stoppingAfter(storage, stops);
        const gone = walker({ storage: stopping, code: after, batchSize: 1 });
        gone.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
        const walkedBack = sweeps(gone).then(() => true);
        if (await Promise.race([walkedBack, stopped])) break;

        const other = walker({ storage, code: after, batchSize: 1 });
        other.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
        if ((await other.backfill.status()).caughtUp) {
          expect(written).toBe(true);
          expect(await versions(storage)).toEqual([2, 2]);
          expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
        } else {
          expect(await other.backfill.nextDueAt()).toEqual(other.clock.now());
          await other.backfill.sweep(other.clock.now());
          expect(await other.backfill.nextDueAt()).not.toBeNull();
        }

        other.clock.advance(BACKFILL_LEASE_MS);
        await sweeps(other);
        expect(await other.backfill.status()).toEqual({ position: 2, caughtUp: written });
        expect(await versions(storage)).toEqual(written ? [2, 2] : [1, 2]);
      }
      // It stopped after each write a walk back makes, through the stores' pass at the head.
      expect(stops).toBeGreaterThan(5);
    },
  );

  it("is not caught up for another instance while one walks back, and keeps what that one noted meanwhile", async () => {
    const storage = await stored(added("c-1"), added("c-2"));
    await noted(storage);

    const { storage: paused, eventStore, pauseAt } = pausing(storage);
    const back = pauseAt("batch after 0");
    const head = pauseAt("moved to 2");
    const one = walker({ storage: paused, eventStore, code: throwingOn() });
    one.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    const walking = one.backfill.sweep(one.clock.now());

    // Code that cannot read c-3, which an instance writes once the walk back has read the head.
    const two = walker({ storage, code: throwingOn("c-3") });
    two.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await back.reached;
    expect(await two.backfill.status()).toEqual({ position: 0, caughtUp: false });
    expect(await two.backfill.nextDueAt()).toEqual(two.clock.now());
    back.resume();

    await head.reached;
    await append(storage, added("c-3"));
    two.clock.advance(BACKFILL_LEASE_MS);
    await sweeps(two);
    expect(await rows(storage)).toMatchObject({ "m1:position": 3, "m1:rewrite": 3 });

    head.resume();
    expect(await walking).toBe(2);
    expect(await rows(storage)).toMatchObject({ "m1:position": 3, "m1:rewrite": 3 });
    expect(await two.backfill.status()).toEqual({ position: 3, caughtUp: false });
    expect(await versions(storage)).toEqual([2, 2, 1]);
  });

  it("gives the note way once back at the head on a later pass, when the store failed it the first time", async () => {
    const storage = await stored(added("c-1"), added("c-2"));
    await noted(storage);
    let failed = false;
    const failing = transacting(storage, (transaction) => ({
      ...transaction,
      checkpointStore: {
        ...transaction.checkpointStore,
        compareAndSet: (row, expected, position) => {
          if (failed || !row.endsWith(":rewrite")) {
            return transaction.checkpointStore.compareAndSet(row, expected, position);
          }
          failed = true;
          return Promise.reject(new Error("store is down"));
        },
      },
    }));
    const walk = walker({ storage: failing, code: throwingOn() });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await walk.backfill.sweep(walk.clock.now());
    expect(failed).toBe(true);
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 1 });
    expect(await walk.backfill.status()).toEqual({ position: 2, caughtUp: false });

    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await walk.backfill.sweep(walk.clock.now());
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(await walk.backfill.status()).toEqual({ position: 2, caughtUp: true });
  });

  it("walks back again once another instance moved the position as this one walked back", async () => {
    const storage = await stored(added("c-1"), added("c-2"), added("c-3"), added("c-4"));
    await noted(storage, "c-3");
    // Another instance walks c-2 and c-3 first, leaving c-3, which comes after the note.
    let raced = false;
    const { checkpointStore } = storage;
    const racing: Storage = {
      ...storage,
      checkpointStore: {
        ...checkpointStore,
        compareAndSet: async (row, expected, position) => {
          if (!raced && row.endsWith(":position") && expected === 1) {
            raced = true;
            await checkpointStore.set(row, 3);
          }
          return checkpointStore.compareAndSet(row, expected, position);
        },
      },
    };
    const walk = walker({ storage: racing, code: throwingOn("c-3"), batchSize: 1 });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await sweeps(walk);

    expect(raced).toBe(true);
    expect(await rows(storage)).toMatchObject({ "m1:position": 4, "m1:rewrite": 3 });
    expect(await versions(storage)).toEqual([2, 2, 1, 2]);
    expect(await walk.backfill.status()).toEqual({ position: 4, caughtUp: false });
  });

  it("keeps the note once it takes the walk back from another instance that walked meanwhile, while an instance on other marks runs", async () => {
    const storage = await stored(added("c-1"), added("c-2"), added("c-3"), added("c-4"));
    await noted(storage, "c-3");
    const one = walker({ storage, code: throwingOn("c-3"), batchSize: 1 });
    one.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await one.backfill.sweep(one.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 1, "m1:rewrite": 2 });

    // It stalls; another takes the walk, walks on past c-3, which it leaves, and stops.
    const two = walker({ storage, code: throwingOn("c-3"), batchSize: 1 });
    two.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS + BACKFILL_LEASE_MS);
    for (let sweep = 0; sweep < 2; sweep += 1) await two.backfill.sweep(two.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 3, "m1:rewrite": 3 });

    one.clock.advance(3 * BACKFILL_LEASE_MS);
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      one.clock.now().getTime() + BACKFILL_LEASE_MS,
    );
    await sweeps(one);
    expect(await rows(storage)).toMatchObject({ "m1:position": 4, "m1:rewrite": 3 });

    // Once that instance stopped, the walk back meets c-3 again.
    one.clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
    await sweeps(one);
    expect(await rows(storage)).toMatchObject({ "m1:position": 4, "m1:rewrite": 3 });
    expect(await versions(storage)).toEqual([2, 2, 1, 2]);
  });

  it("walks back again once another instance walked over this one's walk back and gave the lease back as it found it", async () => {
    const storage = await stored(...["c-1", "c-2", "c-3", "c-4"].map(added));
    const first = walker({ storage, code: throwingOn("c-1", "c-3"), batchSize: 1 });
    await sweeps(first);
    await first.backfill.release();
    const one = walker({ storage, code: throwingOn(), batchSize: 1 });
    one.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    for (let sweep = 0; sweep < 2; sweep += 1) await one.backfill.sweep(one.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 3 });

    // Another takes the lease the moment it lapses, walks to the head leaving c-3, and gives it
    // back in the same millisecond: the lease reads as this instance last wrote it.
    const two = walker({ storage, code: throwingOn("c-3"), batchSize: 1 });
    two.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS + BACKFILL_LEASE_MS);
    await sweeps(two);
    await two.backfill.release();
    expect(await rows(storage)).toMatchObject({ "m1:position": 4, "m1:rewrite": 3 });

    one.clock.advance(BACKFILL_LEASE_MS);
    await sweeps(one);
    expect(await versions(storage)).toEqual([2, 2, 2, 2]);
    expect(await one.backfill.status()).toEqual({ position: 4, caughtUp: true });
  });

  it("keeps what a stalled pass of another instance leaves past where this one took the walk back over", async () => {
    const storage = await stored(...["c-1", "c-2", "c-3", "c-4", "c-5"].map(added));
    const first = walker({ storage, code: throwingOn("c-1", "c-3"), batchSize: 1 });
    await sweeps(first);
    await first.backfill.release();
    const { storage: paused, eventStore, pauseAt } = pausing(storage);
    const stall = pauseAt("batch after 2");
    const stalling = walker({ storage: paused, eventStore, code: throwingOn("c-3"), batchSize: 1 });
    stalling.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    for (let sweep = 0; sweep < 2; sweep += 1) {
      await stalling.backfill.sweep(stalling.clock.now());
    }
    const stalled = stalling.backfill.sweep(stalling.clock.now());
    await stall.reached;

    const walk = walker({ storage, code: throwingOn("c-3"), batchSize: 1 });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS + 2 * BACKFILL_LEASE_MS);
    for (let sweep = 0; sweep < 2; sweep += 1) await walk.backfill.sweep(walk.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 4, "m1:rewrite": 3 });
    stall.resume();
    expect(await stalled).toBe(0);
    await sweeps(walk);

    expect(await versions(storage)).toEqual([2, 2, 1, 2, 2]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 5, "m1:rewrite": 3 });
    expect(await walk.backfill.status()).toEqual({ position: 5, caughtUp: false });
  });

  it("takes a walk back another instance stopped midway on from where that one stopped", async () => {
    const storage = await stored(...["c-1", "c-2", "c-3", "c-4", "c-5", "c-6"].map(added));
    await noted(storage);
    const reached: number[] = [];
    for (let handed = 0; handed < 3; handed += 1) {
      const walk = walker({ storage, code: throwingOn(), batchSize: 1 });
      walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      for (let sweep = 0; sweep < 2; sweep += 1) await walk.backfill.sweep(walk.clock.now());
      expect((await walk.backfill.status()).caughtUp).toBe(false);
      reached.push((await walk.backfill.status()).position);
      await walk.backfill.release();
    }
    expect(reached).toEqual([2, 4, 6]);

    const last = walker({ storage, code: throwingOn(), batchSize: 1 });
    last.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await last.backfill.sweep(last.clock.now());
    expect(await versions(storage)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(await last.backfill.status()).toEqual({ position: 6, caughtUp: true });
  });

  it("notes what it left beside the note another instance removed as this one walked back", async () => {
    const storage = await stored(added("c-1"), added("c-2"));
    await noted(storage, "c-2");
    // One that reads c-2 finds nothing left on a walk back of its own.
    const meanwhile = writingMeanwhile(storage, "moved", (written) =>
      written.checkpointStore.remove(rewriteRow),
    );
    const walk = walker({ ...meanwhile, code: throwingOn("c-2") });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await walk.backfill.sweep(walk.clock.now());

    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 2 });
    expect(await walk.backfill.status()).toEqual({ position: 2, caughtUp: false });
  });

  it("walks back again to a note another instance wrote before this one was back at the head", async () => {
    const storage = await stored(added("c-1"), added("c-2"));
    await noted(storage);
    const walk = walker({ storage, code: throwingOn(), batchSize: 2 });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await walk.backfill.sweep(walk.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 3 });

    await storage.checkpointStore.set(rewriteRow, 2);
    await walk.backfill.sweep(walk.clock.now());
    expect(await rows(storage)).toMatchObject({ "m1:position": 2, "m1:rewrite": 2 });
    expect(await walk.backfill.status()).toEqual({ position: 2, caughtUp: false });

    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await sweeps(walk);
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(await walk.backfill.status()).toEqual({ position: 2, caughtUp: true });
  });

  it("goes back on its next pass to a note another instance wrote before it as this one walked back", async () => {
    const storage = await stored(added("c-1"), added("c-2"), added("c-3"));
    await noted(storage);
    let raced = false;
    const { checkpointStore } = storage;
    const racing: Storage = {
      ...storage,
      checkpointStore: {
        ...checkpointStore,
        compareAndSet: async (row, expected, position) => {
          const moved = await checkpointStore.compareAndSet(row, expected, position);
          if (!raced && row.endsWith(":position") && position === 2) {
            raced = true;
            await checkpointStore.set(rewriteRow, 1);
          }
          return moved;
        },
      },
    };
    const walk = walker({ storage: racing, code: throwingOn(), batchSize: 1 });
    walk.clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    for (let sweep = 0; sweep < 3; sweep += 1) await walk.backfill.sweep(walk.clock.now());

    expect(raced).toBe(true);
    expect(await rows(storage)).toMatchObject({ "m1:position": 1, "m1:rewrite": 2 });
    await sweeps(walk);
    expect(await walk.backfill.status()).toEqual({ position: 3, caughtUp: true });
  });

  it("notes an event it left before the one another instance noted as this one read the note", async () => {
    const storage = await stored(added("c-1"), added("c-2"), added("c-3"));
    const meanwhile = writingMeanwhile(storage, "read", (written) =>
      written.checkpointStore.set(rewriteRow, 3),
    );
    const walk = walker({ ...meanwhile, code: throwingOn("c-2") });
    await walk.backfill.sweep(walk.clock.now());

    expect(await rows(storage)).toMatchObject({ "m1:position": 3, "m1:rewrite": 2 });
  });
});

describe("what the backfill tells the forget ledger of the walks that ended", () => {
  const FIELD = "event:customer.CustomerRegistered:email";
  // A declaration whose field's walk ended at `walked`, or is yet to with values left behind.
  const declared = (walked: number, behind = false): AcceptedDeclaration => ({
    categories: {},
    fields: {
      [FIELD]: {
        categories: ["audits"],
        acceptedAt: START.toISOString(),
        walked,
        ...(behind ? { behind: { orders: "audits" } } : {}),
      },
    },
  });
  const put = (storage: Storage, declaration: AcceptedDeclaration) =>
    storage.transact((transaction) => transaction.acceptedDeclaration.put(declaration));
  // A walk whose ledger answers each telling with the next of `answers`, then takes every one.
  const telling = (storage: Storage, ...answers: readonly (boolean | Error)[]) => {
    const heard: AcceptedDeclaration[] = [];
    const { logs, logger } = recording();
    const pending = [...answers];
    const walk = () =>
      walker({
        storage,
        logger,
        walkEnded: async (declaration) => {
          heard.push(declaration);
          const answer = pending.shift() ?? true;
          if (answer instanceof Error) throw answer;
          return answer;
        },
      }).backfill;
    let at = START.getTime();
    // One pass, a follow interval after the last.
    const pass = async (backfill: ReturnType<typeof walk>) => {
      await backfill.sweep(new Date(at));
      at += BACKFILL_FOLLOW_INTERVAL_MS;
    };
    const errors = () => logs.filter(([level]) => level === "error");
    return { heard, walk, pass, errors };
  };

  it("tells it nothing of a database none of whose walks ended, nor anything without one", async () => {
    const storage = await memory().createStorage();
    const { heard, walk, pass } = telling(storage);
    const backfill = walk();
    await pass(backfill);
    // A field that never moved, at the first pass of another process too.
    await put(storage, {
      categories: {},
      fields: { [FIELD]: { categories: ["audits"], acceptedAt: START.toISOString() } },
    });
    await pass(backfill);
    await pass(walk());
    await put(storage, declared(3, true));
    await pass(backfill);
    expect((await backfill.status()).caughtUp).toBe(true);
    expect(heard).toEqual([]);
    await put(storage, declared(3));
    const { logs, logger } = recording();
    const { backfill: without } = walker({ storage, logger });
    await without.sweep(START);
    expect((await without.status()).caughtUp).toBe(true);
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
  });

  it("tells it nothing while an instance on other marks runs", async () => {
    const storage = await memory().createStorage();
    await put(storage, declared(3));
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    const { heard, walk, pass } = telling(storage);
    await pass(walk());
    expect(heard).toEqual([]);
  });

  it("tells it once how far they went, and again what another instance noted since", async () => {
    const storage = await memory().createStorage();
    await put(storage, declared(3));
    const { heard, walk, pass } = telling(storage);
    const backfill = walk();
    await pass(backfill);
    expect(heard).toEqual([declared(3)]);
    await pass(backfill);
    await backfill.restored(false);
    await pass(backfill);
    expect(heard).toHaveLength(1);
    // Noted by an instance that stopped before it told the ledger.
    await put(storage, declared(5));
    await pass(backfill);
    await pass(backfill);
    expect(heard).toEqual([declared(3), declared(5)]);
    expect(await rows(storage)).not.toHaveProperty("m1:told");
  });

  it("tells it again once the declaration changed, as that change may have been recorded without them", async () => {
    const storage = await memory().createStorage();
    await put(storage, declared(3));
    const { heard, walk, pass } = telling(storage);
    const backfill = walk();
    await pass(backfill);
    const changed: AcceptedDeclaration = {
      ...declared(3),
      categories: {
        orders: {
          retention: null,
          survivesRequest: false,
          survivesObjection: false,
          survivesTenant: false,
          acceptedAt: new Date(START.getTime() + 1).toISOString(),
        },
      },
    };
    await put(storage, changed);
    await pass(backfill);
    await pass(backfill);
    expect(heard).toEqual([declared(3), changed]);
  });

  it("tells a ledger that was down on each pass until it takes it, and logs it once", async () => {
    const storage = await memory().createStorage();
    await put(storage, declared(3));
    const down = new Error("the ledger is down");
    const { heard, walk, pass, errors } = telling(storage, down, down, true, down);
    const backfill = walk();
    await pass(backfill);
    await pass(backfill);
    expect((await backfill.status()).caughtUp).toBe(true);
    expect(heard).toHaveLength(2);
    expect(errors()).toEqual([
      [
        "error",
        "the forget ledger did not take how far the walk of personal data went: until it does, a copy restored from before that walk judges its values where it holds them",
        { error: down },
      ],
    ]);
    await pass(backfill);
    await pass(backfill);
    expect(heard).toHaveLength(3);
    // Down again for a walk that ended since: said again.
    await put(storage, declared(5));
    await pass(backfill);
    expect(errors()).toHaveLength(2);
    await pass(backfill);
    expect(heard).toEqual([declared(3), declared(3), declared(3), declared(5), declared(5)]);
  });

  it("tells it once the tenant's fence is open again, having logged nothing", async () => {
    const storage = await memory().createStorage();
    await put(storage, declared(3));
    const { heard, walk, pass, errors } = telling(storage, false, false);
    const backfill = walk();
    await pass(backfill);
    await pass(backfill);
    await pass(backfill);
    await pass(backfill);
    expect(heard).toHaveLength(3);
    expect(errors()).toEqual([]);
  });
});

describe("how far a walk left every value where its marks say", () => {
  const row = (name: string, position: number, marks = "m1") => ({
    subscriber: `${BACKFILL_PREFIX}${marks}:${name}`,
    position,
  });
  it.each([
    ["nowhere before it walks", [], 0],
    ["where it walked to", [row("started", 5), row("position", 40)], 40],
    [
      "before the first event it left in an older shape",
      [row("position", 40), row("rewrite", 7)],
      6,
    ],
    ["before the first value that waits", [row("position", 40), row("waiting", 9)], 8],
    ["no further than it walked", [row("position", 4), row("waiting", 9)], 4],
    [
      "nowhere once other marks walked since",
      [row("started", 5), row("position", 40), row("started", 6, "m0")],
      0,
    ],
    [
      "as far, other marks having walked before",
      [row("started", 5), row("position", 40), row("started", 4, "m2")],
      40,
    ],
  ])("is %s", (_, checkpoints, through) => {
    expect(walkedThrough(checkpoints, "m1")).toBe(through);
  });
});

describe("what the walk leaves for later", () => {
  const FIELD = "event:contact.ContactAdded:email";
  const older = (id: string): PendingEvent => pending("contact", id, "ContactAdded", { mail: id });
  const put = (storage: Storage, declaration: AcceptedDeclaration) =>
    storage.transact((transaction) => transaction.acceptedDeclaration.put(declaration));
  // `aggregates`, its marks naming the field the older shape of `ContactAdded` holds, with `upcast`.
  const markingMail = (upcast: () => never): AggregatesRuntime => {
    const contact = aggregates.byName.contact as AggregatesRuntime["byName"][string];
    return {
      ...aggregates,
      byName: {
        ...aggregates.byName,
        contact: {
          ...contact,
          eventsByType: {
            ContactAdded: {
              ...contact.eventsByType.ContactAdded,
              personal: { person: null, fields: ["mail"], categories: {} },
              upcasts: [upcast],
            },
          },
        },
      },
    } as unknown as AggregatesRuntime;
  };
  // With the identity the ids of its fields carry.
  const identified = (code: AggregatesRuntime): AggregatesRuntime => ({
    ...code,
    byName: {
      ...code.byName,
      contact: {
        ...(code.byName.contact as AggregatesRuntime["byName"][string]),
        identity: "contact",
      },
    },
  });
  const othersRun = async (storage: Storage): Promise<void> => {
    await storage.checkpointStore.set(
      `${BACKFILL_PREFIX}m0:lease`,
      START.getTime() + BACKFILL_LEASE_MS,
    );
    await storage.checkpointStore.set(`${BACKFILL_PREFIX}m0:started`, START.getTime() - 1);
  };
  const payloads = async (storage: Storage) =>
    (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
      (event) => event.payload,
    );
  const acceptedAt = (at: Date): AcceptedDeclaration => ({
    categories: {
      default: {
        retention: null,
        survivesRequest: false,
        survivesObjection: false,
        survivesTenant: false,
        acceptedAt: at.toISOString(),
      },
    },
  });
  // Rows as an earlier process left them: what waits from the first event, noted at `noted`.
  const leftWaiting = async (noted: number) => {
    const storage = await memory().createStorage();
    await append(storage, pending("customer", "c-1", "CustomerRegistered", { email: "a" }));
    await put(storage, acceptedAt(START));
    for (const [name, position] of [
      ["position", 1],
      ["waiting", 1],
      ["waiting-at", noted],
      ["whole", 1],
    ] as const) {
      await storage.checkpointStore.set(`${BACKFILL_PREFIX}m1:${name}`, position);
    }
    return storage;
  };

  it("goes back for what waits once the database accepted something since, and not before", async () => {
    const waits = await leftWaiting(START.getTime() + 1);
    await walker({ storage: waits }).backfill.sweep(START);
    expect(await rows(waits)).toMatchObject({ "m1:waiting": 1, "m1:whole": 1 });
    expect(await payloads(waits)).toEqual([{ email: "a" }]);

    const accepted = await leftWaiting(START.getTime() - 1);
    await walker({ storage: accepted }).backfill.sweep(START);
    const after = await rows(accepted);
    for (const name of ["waiting", "waiting-at", "whole"]) {
      expect(after).not.toHaveProperty(`m1:${name}`);
    }
    expect(await payloads(accepted)).not.toEqual([{ email: "a" }]);
  });

  it("leaves the pass to the next when another instance moved the walk as it went back", async () => {
    const storage = await leftWaiting(START.getTime() - 1);
    await othersRun(storage);
    const { logs, logger } = recording();
    const { backfill } = walker({
      storage: {
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          compareAndSet: async (row, expected, position) =>
            row === `${BACKFILL_PREFIX}m1:position`
              ? false
              : storage.checkpointStore.compareAndSet(row, expected, position),
        },
      },
      logger,
    });
    expect(await backfill.sweep(START)).toBe(0);
    expect(logs).toEqual([]);
    expect(await rows(storage)).toMatchObject({ "m1:position": 1, "m1:waiting": 1 });
  });

  it.each([
    ["while an instance on other marks runs", aggregates, true],
    ["as its upcasts throw on it", throwingOn("c-1"), false],
  ])("tells the field's walk of an event left in an older shape %s", async (_, code, others) => {
    const storage = await memory().createStorage();
    await append(storage, older("c-1"));
    if (others) await othersRun(storage);
    await put(storage, {
      categories: {},
      fields: {
        [FIELD]: {
          categories: ["default"],
          acceptedAt: START.toISOString(),
          behind: { audits: "default" },
        },
      },
    });
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {},
      } as unknown as PersonalDataModule,
      retention: null,
      fields: new Map([[FIELD, { name: "contact.ContactAdded.email", category: "default" }]]),
    });
    await walker({ storage, code: identified(code), categories }).backfill.sweep(START);
    expect((await storage.acceptedDeclaration.get())?.fields?.[FIELD]?.skipped).toEqual({
      first: 1,
      last: 1,
      version: 1,
    });
  });

  it("seals as stored, in the same pass, an event its upcasts throw on", async () => {
    const storage = await memory().createStorage();
    await append(storage, older("c-1"));
    const code = markingMail(() => {
      throw new Error("cannot read");
    });
    await walker({ storage, code }).backfill.sweep(START);
    expect(await payloads(storage)).not.toEqual([{ mail: "c-1" }]);
  });

  it("neither writes nor notes as older an event whose upcasts met what newer code wrote", async () => {
    const storage = await memory().createStorage();
    await append(storage, older("c-1"));
    const ahead = new SchemaAheadError({
      eventId: "contact-c-1-ContactAdded",
      aggregateType: "contact",
      aggregateId: "c-1",
      type: "ContactAdded",
      position: 1,
      schemaVersion: 3,
      known: 2,
    });
    const code = markingMail(() => {
      throw ahead;
    });
    const { logs, logger } = recording();
    await walker({ storage, code, logger }).backfill.sweep(START);
    expect(await payloads(storage)).toEqual([{ mail: "c-1" }]);
    expect(await rows(storage)).not.toHaveProperty("m1:rewrite");
    expect(logs.map(([level]) => level)).toEqual(["warn"]);
  });

  it("forgets what a redaction held back once no note of it is left, and waits for code that reads a later one", async () => {
    const storage = await memory().createStorage();
    await append(storage, older("c-2"));
    const waits = waitsRowOf({ eventId: "r-1", forgottenAt: START.toISOString() }, "e-1");
    await storage.checkpointStore.set(waits, 1);
    const read = readingAll(storage.eventStore);
    const after: number[] = [];
    const { backfill, clock } = walker({
      storage,
      code: throwingOn("c-1"),
      eventStore: {
        ...read,
        readReadable: (args) => {
          after.push(args.afterPosition);
          return read.readReadable(args);
        },
      },
    });
    const sweep = async () => {
      clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
      await backfill.sweep(clock.now());
    };
    await sweep();
    // Another instance walked back to it.
    await storage.checkpointStore.remove(`${BACKFILL_PREFIX}m1:rewrite`);
    await storage.checkpointStore.remove(waits);
    await sweep();
    await append(storage, older("c-1"));
    await sweep();
    after.length = 0;
    await sweep();
    expect(after).toEqual([2]);
  });

  it("counts once an event it writes in its current shape", async () => {
    const storage = await memory().createStorage();
    await append(storage, older("c-1"));
    const { logs, logger } = recording();
    await walker({ storage, logger }).backfill.sweep(START);
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      expect.objectContaining({ events: 1 }),
    ]);
  });
});

describe("the walk of a restored copy", () => {
  it("counts the dead letters it seals where the database it was taken from had their values", async () => {
    const storage = await memory().createStorage();
    const code = {
      ...aggregates,
      commandLineage: new Map([
        [
          "ShipOrder",
          { aggregate: { identity: "order" }, command: { ...shipOrder.command, identity: "ship" } },
        ],
      ]),
    } as unknown as AggregatesRuntime;
    const FIELD = "command:order.ship:address";
    const later = (ms: number) => new Date(START.getTime() + ms).toISOString();
    await storage.transact((transaction) =>
      transaction.acceptedDeclaration.put({
        categories: {},
        fields: {
          [FIELD]: {
            categories: ["default", "profile"],
            acceptedAt: later(2),
            before: [{ categories: ["default"], acceptedAt: later(1) }],
            brought: {},
          },
        },
      }),
    );
    await storage.deadLetterStore.add({
      id: "l-1",
      kind: "scheduled",
      handler: "ShipOrder",
      eventId: "e-1",
      eventType: "ShipOrder",
      aggregateType: "order",
      aggregateId: "o-1",
      payload: { customerId: "c-1", address: "x" },
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "boom",
      attempts: 1,
      schemaVersion: 1,
      firstFailedAt: START.toISOString(),
      lastFailedAt: START.toISOString(),
    });
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "consent",
            retention: "1y",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      } as unknown as PersonalDataModule,
      retention: null,
      fields: new Map([[FIELD, { name: "order.ShipOrder.address", category: "profile" }]]),
    });
    const { logs, logger } = recording();
    await walker({ storage, code, categories, logger }).backfill.sweep(START);
    expect(logs).toContainEqual([
      "info",
      "personal data written before its marks is sealed",
      expect.objectContaining({ deadLetters: 1 }),
    ]);
  });
});
