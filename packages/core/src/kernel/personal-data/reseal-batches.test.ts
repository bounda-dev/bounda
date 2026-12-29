import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { NewDeadLetter, StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { PendingEvent, RecordedPersonalMarks } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson, SealedValue } from "../../adapter/storage/personal-key-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { SchemaAheadError, SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { withUpcasting } from "../aggregate/upcasting.ts";
import { letterCommandOf, scheduledCommandOf } from "../command/stored-commands.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processAggregateType } from "../process/lifecycle.ts";
import { settledTypes } from "../read-model/settled-scrubs.ts";
import {
  createTestSealer,
  keysOver,
  newStoredKey,
  openedKey,
  placeWrites,
  removeKeys,
  testMaster,
  testTenantKeys,
  testWrapping,
} from "../test-support.ts";
import { type AtRestSealer, createAtRestSealer } from "./at-rest.ts";
import { sealedKeys } from "./commands.ts";
import { isSealed, seal, unseal } from "./crypto.ts";
import { endedCommandId } from "./ended-moves.ts";
import { endedDigest } from "./ended-told.ts";
import { letterText, openTextWith } from "./errors.ts";
import { withPersonalData } from "./event-store.ts";
import { answerPlace, commandPlaces, eventPlaces, letterPlaces } from "./places.ts";
import {
  type CreateResealBatchesArgs,
  createResealBatches,
  NOTHING_SEALED,
  type ResealBatches,
} from "./reseal-batches.ts";
import type { SealedAt } from "./sealed-place.ts";
import { marksSetFingerprint, NO_STORED_MARKS, storedMarksOf } from "./stored-marks.ts";
import { createPersonalKeyWrapping } from "./wrapped-keys.ts";

const metadata = {
  correlationId: "c",
  causationId: "c",
  commandId: "c",
  depth: 0,
  schemaVersion: 1,
  system: false,
};

const customer = {
  name: "customer",
  identity: "customer",
  lineage: new Map(),
  snapshot: { every: 1, verify: 0, fingerprint: "f" },
  retired: new Set(),
  retiredProcesses: new Set(),
};
const order = {
  name: "order",
  identity: "order",
  lineage: new Map(),
  snapshot: null,
  retired: new Set(),
  retiredProcesses: new Set(),
};

const marked = (personal: object) => ({
  aggregate: customer,
  command: { identity: "command", personal, schemaVersion: 1, upcasts: [] },
});

const commands = {
  RemindCustomer: marked({ person: null, fields: ["email"], categories: {} }),
  // Once `RemindCustomer`, which took a `mail`, or `NotifyCustomer`, which threw it away.
  ContactCustomer: {
    aggregate: customer,
    command: {
      identity: "command",
      personal: { person: null, fields: ["email"], categories: {} },
      schemaVersion: 2,
      schema: null,
      upcasts: [
        ({ mail }: { mail: string }) => {
          if (mail === "unreadable") throw new Error("cannot read it");
          return { email: mail };
        },
      ],
    },
  },
  ContactBuyer: {
    aggregate: customer,
    command: {
      identity: "command",
      personal: { person: "customerId", fields: ["email"], categories: {} },
      schemaVersion: 2,
      schema: null,
      upcasts: [({ mail, ...rest }: { mail: string }) => ({ ...rest, email: mail })],
    },
  },
  JoinCustomers: {
    aggregate: customer,
    command: {
      identity: "command",
      personal: { person: null, fields: ["email"], categories: {} },
      schemaVersion: 2,
      schema: null,
      upcasts: [
        ({ mail, backup }: { mail: string; backup: string }) => ({ email: `${mail} or ${backup}` }),
      ],
    },
  },
  NameCustomer: marked({ person: null, fields: ["nickname"], categories: { nickname: "profile" } }),
  ShipOrder: marked({ person: "customerId", fields: ["address"], categories: {} }),
};

const aggregates = {
  byName: {
    customer: {
      ...customer,
      eventsByType: {
        CustomerRegistered: { personal: { person: null, fields: ["email"], categories: {} } },
        CustomerProfiled: {
          personal: {
            person: null,
            fields: ["email", "nickname"],
            categories: { nickname: "profile" },
          },
        },
      },
    },
    order: {
      ...order,
      eventsByType: {
        OrderPlaced: { personal: { person: "customerId", fields: ["address"], categories: {} } },
      },
    },
  },
  commandsByType: commands,
  commandLineage: new Map(Object.entries(commands)),
  storedMarks: NO_STORED_MARKS,
  categories: new Set(["default"]),
  storedStream: (type: string) => type,
} as unknown as AggregatesRuntime;

const processes = {
  byName: {
    "signup.onboarding": {
      identity: "signup.onboarding",
      personal: { person: "customerId", fields: ["email"], categories: {} },
    },
  },
} as unknown as Pick<ProcessesRuntime, "byName">;

const event = (
  aggregateType: string,
  aggregateId: string,
  version: number,
  type: string,
  payload: unknown,
): PendingEvent => ({
  id: `${aggregateType}-${aggregateId}-${version}`,
  aggregateType,
  aggregateId,
  version,
  type,
  payload,
  timestamp: `2026-01-0${version}T00:00:00.000Z`,
  metadata,
  person: null,
});

const forgotten = (person: string, version = 1, payload: object = {}): PendingEvent => ({
  ...event(BOUNDA_AGGREGATE, person, version, PERSONAL_DATA_FORGOTTEN_EVENT, {
    personId: person,
    ...payload,
  }),
  timestamp: "2026-01-05T00:00:00.000Z",
  metadata: { ...metadata, system: true },
  person,
});

// Seals values for whatever record a test writes them in.
const sealer = createTestSealer();

const newStorage = async (): Promise<Storage> => {
  const storage = await memory().createStorage();
  placeWrites(storage, sealer);
  return storage;
};

// Where the stores keep a field of what a test reads back.
const inEvent = (event: StoredEvent | undefined, field: string): SealedAt =>
  eventPlaces({ storedStream: (type) => type }, event as StoredEvent)(field);
const inCommand = (entry: ScheduledCommand | undefined, field: string): SealedAt =>
  commandPlaces(scheduledCommandOf(entry as ScheduledCommand))(field);
const inPayload = (letter: StoredDeadLetter | null, field: string): SealedAt =>
  commandPlaces(letterCommandOf(letter as StoredDeadLetter))(field);
const inText = (letter: StoredDeadLetter | null | undefined, field = "errorMessage"): SealedAt =>
  letterPlaces(letter as StoredDeadLetter)(field);

const setup = async (
  recordsActivity = true,
  atRest: AtRestSealer | null = null,
  logger = silentLogger,
) => {
  const storage = await newStorage();
  const wrapping = testWrapping();
  const reseal = createResealBatches({
    storage,
    reading: storage.eventStore,
    aggregates,
    processes,
    wrapping,
    atRest,
    marks: "m1",
    logger,
    recordsActivity,
  });
  const append = async (...events: PendingEvent[]) => {
    for (const pending of events) {
      const { version } = await storage.eventStore.load({
        aggregateType: pending.aggregateType,
        aggregateId: pending.aggregateId,
      });
      await storage.eventStore.append({
        aggregateType: pending.aggregateType,
        aggregateId: pending.aggregateId,
        expectedVersion: version,
        events: [{ ...pending, version: version + 1 }],
      });
    }
  };
  // Opens a value sealed under one key or several, one inside the other.
  const opened = async (value: unknown, at: SealedAt): Promise<unknown> => {
    let current = value;
    while (isSealed(current)) {
      const { person, key: fingerprint } = (current as SealedValue).$personal;
      const found = await storage.personalKeys.find(person, fingerprint);
      const key = found === null ? null : await openedKey(found.key);
      current = await unseal({ key, sealed: current as SealedValue, ...at });
    }
    return current;
  };
  return { storage, reseal, append, opened };
};

// A value of the person under their key, as something copied it from another record.
const copiedFor = async (storage: Storage, person: string): Promise<SealedValue> =>
  seal({
    key: await openedKey(await storage.personalKeys.add(person, "default", await newStoredKey())),
    place: ["event", "another"],
    person,
    category: "default",
    value: "copied",
  });
const elsewhere = expect.any(SealedElsewhereError);
const LEFT = "a sealed value does not open where it is stored; it stays as it is";

const fieldOf = (value: unknown, name: string): unknown =>
  (value as Readonly<Record<string, unknown>> | undefined)?.[name];

const all = (storage: Storage) => storage.eventStore.readAll({ afterPosition: 0, limit: 100 });

const batchesOver = (
  storage: CreateResealBatchesArgs["storage"] & Pick<Storage, "eventStore">,
  wrapping = testWrapping(),
  judging: Pick<CreateResealBatchesArgs, "due"> = {},
) =>
  createResealBatches({
    storage,
    reading: storage.eventStore,
    aggregates,
    processes,
    wrapping,
    atRest: null,
    marks: "m1",
    logger: silentLogger,
    recordsActivity: false,
    ...judging,
  });

// The storage, telling whose keys are read outside a transaction, by whatever read, and its keys,
// telling whether each was unwrapped inside one or ahead of it.
const unwrapping = (storage: Storage) => {
  let inside = false;
  const read: string[] = [];
  const unwrapped: string[] = [];
  const keys = storage.personalKeys;
  const of = (person: string): string => {
    read.push(person);
    return person;
  };
  const watched: Storage = {
    ...storage,
    personalKeys: {
      ...keys,
      get: (person, category) => keys.get(of(person), category),
      find: (person, fingerprint) => keys.find(of(person), fingerprint),
      list: (person) => keys.list(of(person)),
      listMany: (persons) => keys.listMany(persons.map(of)),
    },
    transact: (work) =>
      storage.transact(async (transaction) => {
        inside = true;
        try {
          return await work(transaction);
        } finally {
          inside = false;
        }
      }),
  };
  const wrapping = createPersonalKeyWrapping({
    tenantKeys: {
      ...testTenantKeys,
      keyOf: (kid) => {
        unwrapped.push(inside ? "inside" : "ahead");
        return testTenantKeys.keyOf(kid);
      },
    },
    master: testMaster,
    clock: createFixedClock(),
  });
  return { storage: watched, wrapping, read, unwrapped };
};

// The storage, telling what a batch writes to a transaction's events and dead letters.
const written = (storage: Storage) => {
  const events: unknown[] = [];
  const letters: unknown[] = [];
  const watched: Storage = {
    ...storage,
    transact: (work) =>
      storage.transact((transaction) =>
        work({
          ...transaction,
          eventStore: {
            ...transaction.eventStore,
            reseal: (resealed) => {
              events.push(...resealed);
              return transaction.eventStore.reseal(resealed);
            },
          },
          deadLetterStore: {
            ...transaction.deadLetterStore,
            reseal: (id, letter) => {
              letters.push(letter);
              return transaction.deadLetterStore.reseal(id, letter);
            },
          },
        }),
      ),
  };
  return { storage: watched, events, letters };
};

describe("resealing a batch of events", () => {
  it("seals each one under its person, discarding a key for a person forgotten after it, and counts what names nobody", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "c-2", 1, "CustomerRegistered", { email: "bob@example.com" }),
      event("order", "o-1", 1, "OrderPlaced", { customerId: "c-1", address: "Bilbao" }),
      event("order", "o-2", 1, "OrderPlaced", { customerId: "", address: "Getxo" }),
      forgotten("c-2"),
    );
    await storage.snapshotStore.put({
      aggregateType: "customer",
      aggregateId: "c-1",
      version: 1,
      fingerprint: "f",
      state: "{}",
      persons: [],
    });
    const sealed = await reseal.events(await all(storage), true, NO_STORED_MARKS);

    expect(sealed).toEqual({
      resealed: 3,
      discarded: 1,
      unsealable: 1,
      left: 0,
      discardedTypes: new Set(["customer.CustomerRegistered"]),
      unsealableTypes: new Set(["order.OrderPlaced"]),
      unread: [],
      held: null,
    });
    const [ada, bob, placed, nameless] = await all(storage);
    expect([ada?.person, bob?.person, placed?.person, nameless?.person]).toEqual([
      "c-1",
      "c-2",
      "c-1",
      null,
    ]);
    expect(await opened(fieldOf(ada?.payload, "email"), inEvent(ada, "email"))).toBe(
      "ada@example.com",
    );
    expect(await opened(fieldOf(placed?.payload, "address"), inEvent(placed, "address"))).toBe(
      "Bilbao",
    );
    expect(isSealed(fieldOf(bob?.payload, "email"))).toBe(true);
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    expect(nameless?.payload).toEqual({ customerId: "", address: "Getxo" });
    expect(
      await storage.snapshotStore.get({ aggregateType: "customer", aggregateId: "c-1" }),
    ).toBeNull();
    expect(await storage.persons.get("c-1")).toMatchObject({
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await reseal.events(await all(storage), true, NO_STORED_MARKS)).toEqual({
      resealed: 0,
      discarded: 0,
      unsealable: 1,
      left: 0,
      discardedTypes: new Set(),
      unsealableTypes: new Set(["order.OrderPlaced"]),
      unread: [],
      held: null,
    });
  });

  it("drops only the snapshots of aggregates that take them, and records no activity without a retention, nor for an event that named its person", async () => {
    const { storage, reseal, append } = await setup(false);
    await append(event("order", "o-1", 1, "OrderPlaced", { customerId: "c-1", address: "Bilbao" }));
    const snapshot = {
      aggregateType: "order",
      aggregateId: "o-1",
      version: 1,
      fingerprint: "f",
      state: "{}",
      persons: [],
    };
    await storage.snapshotStore.put(snapshot);
    await reseal.events(await all(storage), true, NO_STORED_MARKS);
    expect(await storage.snapshotStore.get(snapshot)).toEqual(snapshot);
    expect(await storage.persons.get("c-1")).toBeNull();

    const retained = await setup(true);
    await retained.append({
      ...event("customer", "c-1", 1, "CustomerRegistered", { email: "a" }),
      person: "c-1",
    });
    await retained.reseal.events(await all(retained.storage), true, NO_STORED_MARKS);
    expect(await retained.storage.persons.get("c-1")).toBeNull();
  });
});

describe("resealing a batch of events, by transaction", () => {
  it("takes one transaction a person, and none for what names nobody when nothing does", async () => {
    const { storage, append } = await setup(false);
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "c-2", 1, "CustomerRegistered", { email: "bob@example.com" }),
    );
    let transactions = 0;
    const reseal = createResealBatches({
      storage: {
        ...storage,
        transact: (work) => {
          transactions += 1;
          return storage.transact(work);
        },
      },
      reading: storage.eventStore,
      aggregates,
      processes,
      wrapping: testWrapping(),
      atRest: null,
      marks: "m1",
      logger: silentLogger,
      recordsActivity: false,
    });
    expect((await reseal.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(2);
    expect(transactions).toBe(2);
  });

  it("unwraps the keys each person holds before their transaction opens, reading no one else's", async () => {
    const { storage, append } = await setup(false);
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "c-2", 1, "CustomerRegistered", { email: "bob@example.com" }),
    );
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const watched = unwrapping(storage);
    const reseal = batchesOver(watched.storage, watched.wrapping);
    expect((await reseal.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(2);
    expect(watched.read).toEqual(["c-1", "c-2"]);
    expect(watched.unwrapped).toEqual(["ahead"]);
  });

  it("unwraps ahead a key a reseal superseded and has not destroyed, which a value to move is still sealed under", async () => {
    const { storage, append } = await setup(false);
    const old = await newStoredKey();
    await storage.personalKeys.add("c-1", "default", old);
    const key = await openedKey(old);
    const sealed = (value: string) =>
      sealer.seal({ key, person: "c-1", category: "default", value });
    await append({
      ...event("customer", "c-1", 1, "CustomerProfiled", {
        email: await sealed("ada@example.com"),
        nickname: await sealed("ada"),
      }),
      person: "c-1",
    });
    const next = { ...(await newStoredKey()), at: "2026-01-02T00:00:00.000Z" };
    await storage.transact((transaction) => transaction.personalKeys.supersede("c-1", old, next));
    const watched = unwrapping(storage);
    const reseal = batchesOver(watched.storage, watched.wrapping);
    expect((await reseal.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(1);
    expect(watched.unwrapped).toEqual(["ahead", "ahead"]);
  });

  it("stops before the transaction at a person one of whose keys does not unwrap, whatever the batch seals", async () => {
    const { storage, append } = await setup(false);
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }));
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.personalKeys.add("c-1", "profile", { ...(await newStoredKey()), kid: "gone" });
    let transactions = 0;
    const reseal = batchesOver({
      ...storage,
      transact: (work) => {
        transactions += 1;
        return storage.transact(work);
      },
    });
    await expect(reseal.events(await all(storage), true, NO_STORED_MARKS)).rejects.toThrow(
      "A key is wrapped under gone",
    );
    expect(transactions).toBe(0);
  });

  it("names no schema version for an event it seals in the shape it is stored in", async () => {
    const { storage, append } = await setup(false);
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }));
    const watched = written(storage);
    await batchesOver(watched.storage).events(await all(storage), true, NO_STORED_MARKS);
    expect(watched.events).toStrictEqual([
      {
        position: 1,
        payload: { email: expect.anything() },
        person: "c-1",
        from: { payload: { email: "ada@example.com" }, schemaVersion: 1 },
      },
    ]);
  });
});

describe("resealing a batch of events by category", () => {
  it("seals each field under its category's key, discarding only the key of a category forgotten after it", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(
      event("customer", "c-1", 1, "CustomerProfiled", {
        email: "ada@example.com",
        nickname: "Ada",
      }),
      forgotten("c-1", 1, { whole: false, categories: ["profile"], retained: [], expired: [] }),
    );
    expect(await reseal.events(await all(storage), true, NO_STORED_MARKS)).toEqual({
      resealed: 1,
      discarded: 1,
      unsealable: 0,
      left: 0,
      discardedTypes: new Set(["customer.CustomerProfiled"]),
      unsealableTypes: new Set(),
      unread: [],
      held: null,
    });
    const [profiled] = await all(storage);
    expect(await opened(fieldOf(profiled?.payload, "email"), inEvent(profiled, "email"))).toBe(
      "ada@example.com",
    );
    expect(fieldOf(profiled?.payload, "nickname")).toMatchObject({
      $personal: { category: "profile" },
    });
    expect(
      await opened(fieldOf(profiled?.payload, "nickname"), inEvent(profiled, "nickname")),
    ).toBeNull();
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
    ]);
  });
});

describe("resealing a field moved to another category", () => {
  it("seals it anew under its category's key", async () => {
    const { storage, reseal, append, opened } = await setup();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const old = await openedKey(stored);
    const nickname = await sealer.seal({
      key: old,
      person: "c-1",
      category: "default",
      value: "Ada",
    });
    await append({
      ...event("customer", "c-1", 1, "CustomerProfiled", { email: "ada@example.com", nickname }),
      person: "c-1",
    });
    expect((await reseal.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(1);
    const [profiled] = await all(storage);
    expect(fieldOf(profiled?.payload, "nickname")).toMatchObject({
      $personal: { category: "profile" },
    });
    expect(
      await opened(fieldOf(profiled?.payload, "nickname"), inEvent(profiled, "nickname")),
    ).toBe("Ada");
  });

  it("leaves one sealed elsewhere where it is, sealing what is in the clear beside it and in the rest", async () => {
    const warnings: unknown[] = [];
    const { storage, reseal, append } = await setup(true, null, {
      ...silentLogger,
      warn: (message, fields) => warnings.push([message, fields]),
    });
    const nickname = await copiedFor(storage, "c-1");
    await append(
      {
        ...event("customer", "c-1", 1, "CustomerProfiled", { email: "ada@example.com", nickname }),
        person: "c-1",
      },
      event("customer", "c-2", 1, "CustomerRegistered", { email: "bo@example.com" }),
    );
    const persons = [{ person: "c-1", fingerprint: nickname.$personal.key }];
    const command = { type: "NameCustomer", aggregateId: "c-1", payload: { nickname } };
    await storage.scheduler.schedule({
      dedupeKey: "a",
      command,
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
      persons,
    });
    await storage.deadLetterStore.add({
      id: "l-1",
      kind: "scheduled",
      handler: "NameCustomer",
      eventId: "b",
      eventType: "NameCustomer",
      aggregateType: "customer",
      aggregateId: "c-1",
      payload: { nickname },
      persons,
      person: "c-1",
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "boom",
      attempts: 1,
      firstFailedAt: "2026-02-01T00:00:00.000Z",
      lastFailedAt: "2026-02-01T00:00:00.000Z",
    });

    expect((await reseal.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(2);
    const [profiled, registered] = await all(storage);
    expect(fieldOf(profiled?.payload, "nickname")).toEqual(nickname);
    expect(isSealed(fieldOf(profiled?.payload, "email"))).toBe(true);
    expect(isSealed(fieldOf(registered?.payload, "email"))).toBe(true);
    expect((await reseal.commands(await storage.scheduler.list(), 0, true)).resealed).toBe(0);
    expect((await storage.scheduler.get("a"))?.command.payload).toEqual({ nickname });
    await reseal.letters(await storage.deadLetterStore.list(), 0, NO_STORED_MARKS, true);
    expect((await storage.deadLetterStore.get("l-1"))?.payload).toEqual({ nickname });
    expect(warnings).toEqual([
      [LEFT, { eventId: "customer-c-1-1", error: elsewhere }],
      [LEFT, { dedupeKey: "a", error: elsewhere }],
      [LEFT, { deadLetter: "l-1", error: elsewhere }],
    ]);
  });

  it("names a resealed command's person under the key it moved to, keeping who else it named", async () => {
    const { storage, reseal, opened } = await setup();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const nickname = await sealer.seal({
      key: await openedKey(stored),
      person: "c-1",
      category: "default",
      value: "Ada",
    });
    await storage.scheduler.schedule({
      dedupeKey: "a",
      command: { type: "NameCustomer", aggregateId: "c-1", payload: { nickname } },
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
      persons: [
        { person: "c-1", fingerprint: stored.fingerprint },
        { person: "c-2", fingerprint: "f-other" },
        { person: "c-1", fingerprint: null },
        { person: "c-2", fingerprint: stored.fingerprint },
      ],
    });
    expect((await reseal.commands(await storage.scheduler.list(), 0, true)).resealed).toBe(1);
    const [entry] = await storage.scheduler.list();
    const profile = await storage.personalKeys.get("c-1", "profile");
    expect(entry?.persons).toEqual([
      { person: "c-2", fingerprint: "f-other" },
      { person: "c-1", fingerprint: null },
      { person: "c-2", fingerprint: stored.fingerprint },
      { person: "c-1", fingerprint: profile?.fingerprint },
    ]);
    expect(
      await opened(fieldOf(entry?.command.payload, "nickname"), inCommand(entry, "nickname")),
    ).toBe("Ada");
  });

  it("names a resealed command's person under their own keys alone, whoever else its payload holds a value sealed for", async () => {
    const { storage, reseal } = await setup();
    const other = await openedKey(await newStoredKey());
    const gift = await sealer.seal({
      key: other,
      person: "c-2",
      category: "default",
      value: "a book",
    });
    await storage.scheduler.schedule({
      dedupeKey: "a",
      command: {
        type: "ShipOrder",
        aggregateId: "o-1",
        payload: { customerId: "c-1", address: "Bilbao", gift },
      },
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    const [before] = await storage.scheduler.list();
    expect((await reseal.commands(await storage.scheduler.list(), 0, true)).resealed).toBe(1);
    const [entry] = await storage.scheduler.list();
    const key = await storage.personalKeys.get("c-1", "default");
    expect(entry?.persons).toEqual([{ person: "c-1", fingerprint: key?.fingerprint }]);
    expect(fieldOf(entry?.command.payload, "gift")).toEqual(
      fieldOf(before?.command.payload, "gift"),
    );
  });

  it("leaves a value no key opens any more as it is", async () => {
    const { storage, reseal, append } = await setup();
    const gone = await openedKey(await newStoredKey());
    const nickname = await sealer.seal({
      key: gone,
      person: "c-1",
      category: "default",
      value: "Ada",
    });
    await append({
      ...event("customer", "c-1", 1, "CustomerProfiled", { email: "ada@example.com", nickname }),
      person: "c-1",
    });
    const [before] = await all(storage);
    await reseal.events(await all(storage), true, NO_STORED_MARKS);
    const [profiled] = await all(storage);
    expect(isSealed(fieldOf(before?.payload, "nickname"))).toBe(true);
    expect(fieldOf(profiled?.payload, "nickname")).toEqual(fieldOf(before?.payload, "nickname"));
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
    ]);
  });

  it("writes nothing of a record that holds only a value no key opens any more, but the text of a letter that names nobody yet", async () => {
    const { storage, reseal, append, opened } = await setup();
    const gone = await openedKey(await newStoredKey());
    const nickname = await sealer.seal({
      key: gone,
      person: "c-1",
      category: "default",
      value: "Ada",
    });
    await append({
      ...event("customer", "c-1", 1, "CustomerProfiled", { nickname }),
      person: "c-1",
    });
    await storage.scheduler.schedule({
      dedupeKey: "a",
      command: { type: "NameCustomer", aggregateId: "c-1", payload: { nickname } },
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.deadLetterStore.add({
      id: "scheduled",
      kind: "scheduled",
      handler: "NameCustomer",
      eventId: "command:n",
      eventType: "NameCustomer",
      aggregateType: "customer",
      aggregateId: "c-1",
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "cannot name Ada",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
      payload: { nickname },
    });

    const before = await all(storage);
    expect((await reseal.events(before, true, NO_STORED_MARKS)).resealed).toBe(0);
    expect(await all(storage)).toEqual(before);
    const entries = await storage.scheduler.list();
    expect((await reseal.commands(entries, 0, true)).resealed).toBe(0);
    expect(await storage.scheduler.list()).toEqual(entries);
    const filed = await storage.deadLetterStore.get("scheduled");
    const letters = async () =>
      reseal.letters(
        await storage.deadLetterStore.list(),
        Date.parse("2026-01-03T00:00:00.000Z"),
        NO_STORED_MARKS,
        true,
      );
    expect(await letters()).toMatchObject({ resealed: 1, left: 0 });
    expect(await letters()).toMatchObject({ resealed: 0, left: 0 });
    const letter = await storage.deadLetterStore.get("scheduled");
    expect(letter).toMatchObject({ person: "c-1", payload: filed?.payload });
    expect(isSealed(fieldOf(filed?.payload, "nickname"))).toBe(true);
    expect(letter).not.toHaveProperty("persons");
    expect(await opened(letter?.errorMessage, inText(letter))).toBe("cannot name Ada");
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
    ]);
  });
});

describe("resealing a value past its days when its field moved", () => {
  const MOVED = "2026-03-01T00:00:00.000Z";

  // The nickname of c-1 in an event, a scheduled command and a dead letter, sealed in `default`,
  // whose days were over when the database accepted the field in `profile`. What the batch notes on
  // the key, or tells of the walk, is refused outside its first transaction, which fails to commit
  // unless `commits`.
  // On SQLite, whose transactions read what they wrote, as the batch does of a command.
  const overdue = async (commits: boolean) => {
    const storage = await createNodeSqliteAdapter().adapter.createStorage();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.personalKeys.touch("c-1", "2026-01-01T00:00:00.000Z");
    const key = await openedKey(stored);
    const holding = async ({ place }: SealedAt) => ({
      nickname: await seal({ key, place, person: "c-1", category: "default", value: "Ada" }),
    });
    const place = { categories: ["profile"], acceptedAt: MOVED, ended: 0 };
    const kept = { survivesRequest: false, survivesObjection: false, survivesTenant: false };
    await storage.acceptedDeclaration.put({
      categories: {
        default: {
          ...kept,
          retention: { months: 0, ms: 7 * 86_400_000 },
          acceptedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      fields: {
        "event:customer.CustomerProfiled:nickname": place,
        "command:customer.command:nickname": place,
      },
    });
    const persons = [{ person: "c-1", fingerprint: stored.fingerprint }];
    const profiled = event("customer", "c-1", 1, "CustomerProfiled", {});
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        {
          ...profiled,
          payload: await holding(inEvent({ ...profiled, position: 1 }, "nickname")),
          person: "c-1",
        },
      ],
    });
    const scheduled = {
      dedupeKey: "a",
      command: { type: "NameCustomer", aggregateId: "c-1", payload: {} },
      executeAt: "2026-02-01T00:00:00.000Z",
      schemaVersion: 1,
      attempts: 0,
      context: { correlationId: "c", causationId: "c", depth: 0 },
      persons,
    };
    await storage.scheduler.schedule({
      ...scheduled,
      command: {
        ...scheduled.command,
        payload: await holding(inCommand(scheduled, "nickname")),
      },
      executeAt: new Date(scheduled.executeAt),
      scheduledAt: new Date(scheduled.executeAt),
    });
    const letter: NewDeadLetter = {
      id: "l-1",
      kind: "scheduled",
      handler: "NameCustomer",
      eventId: "b",
      eventType: "NameCustomer",
      aggregateType: "customer",
      aggregateId: "c-1",
      persons,
      person: "c-1",
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "boom",
      attempts: 1,
      firstFailedAt: "2026-02-01T00:00:00.000Z",
      lastFailedAt: "2026-02-01T00:00:00.000Z",
    };
    await storage.deadLetterStore.add({
      ...letter,
      payload: await holding(inPayload(letter as StoredDeadLetter, "nickname")),
    });
    const stop = async () => {
      throw new Error("the process stopped");
    };
    let over = false;
    const stopping: Storage = {
      ...storage,
      personalKeys: { ...storage.personalKeys, noteEnded: stop },
      acceptedDeclaration: { ...storage.acceptedDeclaration, put: stop },
      transact: (work) => {
        if (over) return stop();
        return storage
          .transact(async (transaction) => {
            const { personalKeys, acceptedDeclaration } = transaction;
            const result = await work({
              ...transaction,
              personalKeys: {
                ...personalKeys,
                noteEnded: (...noted) => (over ? stop() : personalKeys.noteEnded(...noted)),
              },
              acceptedDeclaration: {
                ...acceptedDeclaration,
                put: (declaration) => (over ? stop() : acceptedDeclaration.put(declaration)),
              },
            });
            if (!commits) throw new Error("the process stopped");
            return result;
          })
          .finally(() => {
            over = true;
          });
      },
    };
    const noted = async () => (await storage.personalKeys.list("c-1"))[0]?.endedMoves;
    const told = async () =>
      Object.values((await storage.acceptedDeclaration.get())?.fields ?? {}).map(
        ({ ended, own }) => ({ ended, own }),
      );
    const reseal = batchesOver(stopping, testWrapping(), { due: async () => true });
    return { storage, stopping, reseal, noted, told };
  };

  const holders = [
    {
      holder: "an event",
      record: "customer-c-1-1",
      walk: async (reseal: ResealBatches, storage: Storage) =>
        reseal.events(await all(storage), true, NO_STORED_MARKS),
      payload: async (storage: Storage) => (await all(storage))[0]?.payload,
    },
    {
      holder: "a scheduled command",
      record: endedCommandId("a"),
      walk: async (reseal: ResealBatches, storage: Storage) =>
        reseal.commands(await storage.scheduler.list(), 0, true),
      payload: async (storage: Storage) => (await storage.scheduler.get("a"))?.command.payload,
    },
    {
      holder: "a dead letter",
      record: endedCommandId("b"),
      walk: async (reseal: ResealBatches, storage: Storage) =>
        reseal.letters(await storage.deadLetterStore.list(), 0, NO_STORED_MARKS, true),
      payload: async (storage: Storage) => (await storage.deadLetterStore.get("l-1"))?.payload,
    },
  ];

  it.each(holders)(
    "notes on its key, and tells of the walk, what it ended of $holder in the transaction that ends it",
    async ({ record, walk, payload }) => {
      const { storage, reseal, noted, told } = await overdue(true);
      const before = await payload(storage);
      expect(await walk(reseal, storage)).toMatchObject({ resealed: 1, discarded: 1 });
      expect(await payload(storage)).not.toEqual(before);
      expect(await noted()).toEqual([
        { acceptedAt: MOVED, category: "default", records: [record] },
      ]);
      const ended = endedDigest("c-1", "default", record);
      expect(await told()).toEqual(
        expect.arrayContaining([
          { ended, own: true },
          { ended, own: undefined },
        ]),
      );
    },
  );

  it("notes nothing on its key of an event the store left as another had written it", async () => {
    const { storage, stopping, noted } = await overdue(true);
    const leaving: Storage = {
      ...stopping,
      transact: (work) =>
        stopping.transact((transaction) =>
          work({
            ...transaction,
            eventStore: {
              ...transaction.eventStore,
              reseal: async (resealed) => resealed.map(({ position }) => position),
            },
          }),
        ),
    };
    const reseal = batchesOver(leaving, testWrapping(), { due: async () => true });
    expect(await reseal.events(await all(storage), true, NO_STORED_MARKS)).toMatchObject({
      resealed: 0,
      left: 1,
    });
    expect(await noted()).toBeUndefined();
  });

  it.each(holders)(
    "notes and tells nothing of $holder, which stays as it was, when that transaction fails",
    async ({ walk, payload }) => {
      const { storage, reseal, noted, told } = await overdue(false);
      const before = await payload(storage);
      await expect(walk(reseal, storage)).rejects.toThrow("the process stopped");
      expect(await payload(storage)).toEqual(before);
      expect(await noted()).toBeUndefined();
      const none = { ended: 0, own: undefined };
      expect(await told()).toEqual([none, none]);
    },
  );
});

describe("resealing a process's lifecycle events", () => {
  it("seals their state under whom it names, with no snapshot to drop", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(
      event("process:signup.onboarding", "s-1", 1, "ProcessHandled", {
        step: "x",
        state: { customerId: "c-1", email: "ada@example.com" },
      }),
    );
    expect(await reseal.events(await all(storage), true, NO_STORED_MARKS)).toMatchObject({
      resealed: 1,
    });
    const [handled] = await all(storage);
    expect(handled?.person).toBe("c-1");
    expect(
      await opened(fieldOf(fieldOf(handled?.payload, "state"), "email"), inEvent(handled, "email")),
    ).toBe("ada@example.com");
  });
});

describe("resealing a retired type's events", () => {
  const retiring = {
    ...aggregates,
    byName: {
      ...aggregates.byName,
      customer: {
        ...aggregates.byName.customer,
        retired: new Set(["CustomerImported", "CustomerMerged"]),
        retiredProcesses: new Set(),
        // `CustomerImported` was `CustomerLoaded` before it was retired.
        lineage: new Map(
          [
            ["CustomerImported", "CustomerLoaded"],
            ["CustomerLoaded", "CustomerLoaded"],
            ["CustomerMerged", "CustomerMerged"],
          ].map(([name, identity]) => [
            name,
            {
              type: name === "CustomerMerged" ? name : "CustomerImported",
              retired: true,
              identity,
            },
          ]),
        ),
      },
    },
  } as unknown as AggregatesRuntime;
  const byAggregate: RecordedPersonalMarks = { person: null, fields: ["email"], categories: {} };
  const retired = async (sets: Readonly<Record<string, readonly RecordedPersonalMarks[]>>) => {
    const { storage, append } = await setup(false);
    await storage.eventStore.recordMarks({
      marks: Object.entries(sets).flatMap(([type, recorded]) =>
        recorded.map((marks) => ({
          aggregateType: "customer",
          type,
          fingerprint: marksSetFingerprint(marks),
          marks,
        })),
      ),
      at: "2026-01-01T00:00:00.000Z",
    });
    const reseal = createResealBatches({
      storage,
      reading: storage.eventStore,
      aggregates: retiring,
      processes,
      wrapping: testWrapping(),
      atRest: null,
      marks: "m1",
      logger: silentLogger,
      recordsActivity: false,
    });
    const read = async () => storedMarksOf(await storage.eventStore.marksOf(), retiring);
    return { storage, append, reseal, read };
  };

  it("seals what its sets agree on, counting unsealable an event that holds a field they give different categories", async () => {
    const { storage, append, reseal, read } = await retired({
      CustomerImported: [
        { person: null, fields: ["email", "phone"], categories: { email: "profile" } },
        byAggregate,
      ],
    });
    await append(
      event("customer", "c-1", 1, "CustomerImported", { email: "ada@example.com", phone: "600" }),
    );
    expect(await reseal.events(await all(storage), true, await read())).toEqual({
      resealed: 1,
      discarded: 0,
      unsealable: 1,
      left: 0,
      discardedTypes: new Set(),
      unsealableTypes: new Set(["customer.CustomerImported"]),
      unread: [],
      held: null,
    });
    const [imported] = await all(storage);
    expect(fieldOf(imported?.payload, "email")).toBe("ada@example.com");
    expect(isSealed(fieldOf(imported?.payload, "phone"))).toBe(true);
  });

  it("leaves them to the batch that follows while it brings a copy's values where its database had them", async () => {
    const { storage, append, reseal, read } = await retired({ CustomerImported: [byAggregate] });
    await append(event("customer", "c-1", 1, "CustomerImported", { email: "ada@example.com" }));
    const marks = await read();
    const before = await all(storage);
    expect(await reseal.events(before, false, marks, () => "profile")).toMatchObject({
      resealed: 0,
      unsealable: 0,
    });
    expect(await all(storage)).toEqual(before);
    expect(await reseal.events(before, false, marks)).toMatchObject({ resealed: 1 });
  });

  it("leaves every event of a person as it is, counting them left, once the sets of any of their retired types changed since they were read", async () => {
    const { storage, append, reseal, read } = await retired({
      CustomerImported: [byAggregate],
      CustomerMerged: [byAggregate],
    });
    await append(
      event("customer", "c-1", 1, "CustomerImported", { email: "ada@example.com" }),
      event("customer", "c-1", 2, "CustomerMerged", { email: "ada@example.org" }),
    );
    const before = await read();
    // A walk sealed every value of the first type under its set alone since.
    await storage.eventStore.recordSealed({
      sets: [
        {
          aggregateType: "customer",
          type: "CustomerImported",
          fingerprint: marksSetFingerprint(byAggregate),
        },
      ],
      through: 2,
    });
    expect(await reseal.events(await all(storage), true, before)).toMatchObject({
      resealed: 0,
      left: 2,
    });
    expect((await all(storage)).map(({ person }) => person)).toEqual([null, null]);
    expect(await reseal.events(await all(storage), true, await read())).toMatchObject({
      resealed: 2,
      left: 0,
    });
  });

  it("seals by the sets of every name of the type's lineage, and leaves its events once a set of a former name changed since they were read", async () => {
    const formerly: RecordedPersonalMarks = { person: null, fields: ["phone"], categories: {} };
    const { storage, append, reseal, read } = await retired({
      CustomerLoaded: [formerly],
      CustomerImported: [byAggregate],
    });
    await append(
      event("customer", "c-1", 1, "CustomerImported", { email: "ada@example.com", phone: "600" }),
    );
    const before = await read();
    await storage.eventStore.recordSealed({
      sets: [
        {
          aggregateType: "customer",
          type: "CustomerLoaded",
          fingerprint: marksSetFingerprint(formerly),
        },
      ],
      through: 1,
    });
    expect(await reseal.events(await all(storage), true, before)).toMatchObject({
      resealed: 0,
      left: 1,
    });
    expect(await reseal.events(await all(storage), true, await read())).toMatchObject({
      resealed: 1,
      left: 0,
    });
    const [imported] = await all(storage);
    expect(isSealed(fieldOf(imported?.payload, "email"))).toBe(true);
    expect(isSealed(fieldOf(imported?.payload, "phone"))).toBe(true);
  });
});

describe("resealing scheduled commands", () => {
  it("writes, once asked to, a command stored in an older shape in its current one, sealed, leaving one whose upcasts throw and one newer code stored", async () => {
    const warnings: unknown[] = [];
    const { storage, reseal, opened } = await setup(true, null, {
      ...silentLogger,
      warn: (message, fields) => warnings.push([message, fields]),
    });
    const schedule = (dedupeKey: string, payload: object, schemaVersion = 1) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type: "ContactCustomer", aggregateId: "c-1", payload },
        executeAt: new Date("2026-02-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        schemaVersion,
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    await schedule("a", { mail: "ada@example.com" });
    await schedule("b", { mail: "unreadable" });
    // Newer code holds the address in a field these marks name, in the clear.
    await schedule("c", { email: "newer@example.com" }, 3);
    const before = await storage.scheduler.list();

    expect(await reseal.commands(before, 0, false)).toEqual(NOTHING_SEALED);
    expect(await storage.scheduler.list()).toEqual(before);
    expect(await reseal.commands(before, 0, true)).toMatchObject({ resealed: 1, left: 1 });
    const [a, b, c] = await storage.scheduler.list();
    expect(a).toMatchObject({ schemaVersion: 2, persons: [{ person: "c-1" }] });
    expect(await opened(fieldOf(a?.command.payload, "email"), inCommand(a, "email"))).toBe(
      "ada@example.com",
    );
    expect(a?.command.payload).not.toHaveProperty("mail");
    expect([b, c]).toEqual(before.slice(1));
    expect(warnings).toEqual([
      [
        "a scheduled command stored in an older shape stays as stored, as the error says; it fails when it runs",
        {
          dedupeKey: "b",
          command: "ContactCustomer",
          schemaVersion: 1,
          error: new Error("cannot read it"),
        },
      ],
    ]);
  });

  it("leaves in its older shape one that holds a value sealed elsewhere, and writes the rest", async () => {
    const { storage, reseal } = await setup();
    const mail = await copiedFor(storage, "c-1");
    const schedule = (dedupeKey: string, payload: object, persons: readonly KeyedPerson[]) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type: "ContactCustomer", aggregateId: "c-1", payload },
        executeAt: new Date("2026-02-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        schemaVersion: 1,
        context: { correlationId: "c", causationId: "c", depth: 0 },
        persons,
      });
    await schedule("a", { mail }, [{ person: "c-1", fingerprint: mail.$personal.key }]);
    await schedule("b", { mail: "bo@example.com" }, []);
    expect(await reseal.commands(await storage.scheduler.list(), 0, true)).toMatchObject({
      resealed: 1,
      left: 1,
    });
    const [a, b] = await storage.scheduler.list();
    expect(a).toMatchObject({ schemaVersion: 1, command: { payload: { mail } } });
    expect(b?.schemaVersion).toBe(2);
  });

  it("writes one in its current shape under the key its person held when it was scheduled, whatever its older shape holds of the marks of now, and counts what names nobody now", async () => {
    const { storage, reseal, append } = await setup();
    await append(forgotten("c-1"));
    const held = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const schedule = (dedupeKey: string, type: string, payload: object, scheduledAt: string) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type, aggregateId: "c-1", payload },
        executeAt: new Date("2026-02-01T00:00:00.000Z"),
        scheduledAt: new Date(scheduledAt),
        schemaVersion: 1,
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    const after = "2026-01-06T00:00:00.000Z";
    await schedule("after", "ContactCustomer", { mail: "ada@x.com", email: "old@x.com" }, after);
    await schedule("before", "ContactCustomer", { mail: "ada@x.com" }, "2026-01-04T00:00:00.000Z");
    await schedule("nobody", "ContactBuyer", { mail: "ada@x.com" }, after);

    expect(await reseal.commands(await storage.scheduler.list(), 0, true)).toMatchObject({
      resealed: 2,
      discarded: 1,
      unsealable: 1,
      left: 0,
      unsealableTypes: new Set(["ContactBuyer"]),
    });
    const keyOf = async (dedupeKey: string) =>
      (fieldOf((await storage.scheduler.get(dedupeKey))?.command.payload, "email") as SealedValue)
        .$personal.key;
    expect(await storage.scheduler.get("after")).toMatchObject({ schemaVersion: 2 });
    expect((await storage.scheduler.get("after"))?.command.payload).not.toHaveProperty("mail");
    expect(await keyOf("after")).toBe(held.fingerprint);
    expect(await keyOf("before")).not.toBe(held.fingerprint);
    expect(await storage.scheduler.get("nobody")).toMatchObject({
      schemaVersion: 1,
      command: { payload: { mail: "ada@x.com" } },
    });
  });

  it("seals each payload under its person, keeping the persons it named, and counts what names nobody", async () => {
    const { storage, reseal, append, opened } = await setup();
    const old = await openedKey(await newStoredKey());
    await append(forgotten("c-9"));
    const schedule = (dedupeKey: string, type: string, aggregateId: string, payload: unknown) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type, aggregateId, payload },
        executeAt: new Date("2026-02-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
        context: { correlationId: "c", causationId: "c", depth: 0 },
        ...(dedupeKey === "a"
          ? { persons: [{ person: "c-1", fingerprint: old.fingerprint }] }
          : {}),
      });
    await schedule("a", "RemindCustomer", "c-1", { email: "ada@example.com" });
    await schedule("b", "ShipOrder", "o-1", { customerId: "", address: "Bilbao" });
    await schedule("c", "RemindCustomer", "c-9", { email: "gone@example.com" });
    await schedule("d", "Unmarked", "x", { email: "x@example.com" });

    expect(await reseal.commands(await storage.scheduler.list(), 0, true)).toEqual({
      resealed: 2,
      discarded: 1,
      unsealable: 1,
      left: 0,
      discardedTypes: new Set(),
      unsealableTypes: new Set(["ShipOrder"]),
      unread: [],
      held: null,
    });
    const [a, b, c, d] = await storage.scheduler.list();
    const key = await storage.personalKeys.get("c-1", "default");
    expect(a?.persons).toEqual([
      { person: "c-1", fingerprint: old.fingerprint },
      { person: "c-1", fingerprint: key?.fingerprint },
    ]);
    expect(await opened(fieldOf(a?.command.payload, "email"), inCommand(a, "email"))).toBe(
      "ada@example.com",
    );
    expect(b?.command.payload).toEqual({ customerId: "", address: "Bilbao" });
    expect(c?.persons).toHaveLength(1);
    expect(await storage.personalKeys.get("c-9", "default")).toBeNull();
    expect(d?.command.payload).toEqual({ email: "x@example.com" });
  });

  it("seals a payload under the key the person holds when it was scheduled after their last forgetting, and under none before", async () => {
    const { storage, reseal, append } = await setup();
    await append(forgotten("c-1"));
    const held = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const schedule = (dedupeKey: string, scheduledAt: string) =>
      storage.scheduler.schedule({
        dedupeKey,
        command: { type: "RemindCustomer", aggregateId: "c-1", payload: { email: "ada@x.com" } },
        executeAt: new Date("2026-02-01T00:00:00.000Z"),
        scheduledAt: new Date(scheduledAt),
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    await schedule("after", "2026-01-06T00:00:00.000Z");
    await schedule("before", "2026-01-04T00:00:00.000Z");
    expect((await reseal.commands(await storage.scheduler.list(), 0, true)).discarded).toBe(1);
    const keyOf = async (dedupeKey: string) =>
      (fieldOf((await storage.scheduler.get(dedupeKey))?.command.payload, "email") as SealedValue)
        .$personal.key;
    expect(await keyOf("after")).toBe(held.fingerprint);
    expect(await keyOf("before")).not.toBe(held.fingerprint);
  });
});

describe("resealing dead letters", () => {
  const letter = (id: string, overrides: Partial<NewDeadLetter> = {}): NewDeadLetter => ({
    id,
    kind: "policy",
    handler: "customer.greet",
    eventId: "customer-c-1-1",
    eventType: "CustomerRegistered",
    aggregateType: "customer",
    aggregateId: "c-1",
    person: null,
    errorType: "terminal",
    errorName: "Error",
    errorMessage: "cannot greet ada@example.com",
    errorStack: "Error: cannot greet ada@example.com\n    at greet",
    attempts: 1,
    firstFailedAt: "2026-01-02T00:00:00.000Z",
    lastFailedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  });

  const started = Date.parse("2026-01-03T00:00:00.000Z");

  it("seals what a letter filed before the marks holds of the person its work names now", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "c-3", 1, "CustomerRegistered", {}),
    );
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.deadLetterStore.add(letter("policy"));
    await storage.deadLetterStore.add(
      letter("scheduled", {
        kind: "scheduled",
        handler: "RemindCustomer",
        eventType: "RemindCustomer",
        eventId: "command:r",
        payload: { email: "ada@example.com" },
      }),
    );
    await storage.deadLetterStore.add(
      letter("since", { lastFailedAt: "2026-01-04T00:00:00.000Z" }),
    );
    await storage.deadLetterStore.add(
      letter("nobody", { eventId: "customer-c-3-1", aggregateId: "c-3" }),
    );
    await storage.deadLetterStore.add(letter("missing", { eventId: "gone" }));
    await storage.deadLetterStore.add(letter("named", { person: "c-1" }));
    await storage.deadLetterStore.add(
      letter("nameless", {
        kind: "scheduled",
        handler: "ShipOrder",
        eventType: "ShipOrder",
        aggregateId: "o-1",
        payload: { customerId: "", address: "Bilbao" },
      }),
    );

    expect(
      await reseal.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true),
    ).toEqual({
      resealed: 2,
      discarded: 0,
      unsealable: 1,
      left: 0,
      discardedTypes: new Set(),
      unsealableTypes: new Set(["ShipOrder"]),
      unread: [],
      held: null,
    });
    const policy = await storage.deadLetterStore.get("policy");
    expect(policy?.person).toBe("c-1");
    expect(await opened(policy?.errorMessage, inText(policy))).toBe("cannot greet ada@example.com");
    expect(await opened(policy?.errorStack, inText(policy, "errorStack"))).toContain("at greet");
    expect(policy).not.toHaveProperty("payload");
    expect(policy).not.toHaveProperty("persons");
    const scheduled = await storage.deadLetterStore.get("scheduled");
    const key = await storage.personalKeys.get("c-1", "default");
    expect(scheduled).toMatchObject({
      person: "c-1",
      persons: [{ person: "c-1", fingerprint: key?.fingerprint }],
    });
    expect(await opened(fieldOf(scheduled?.payload, "email"), inPayload(scheduled, "email"))).toBe(
      "ada@example.com",
    );
    expect(await opened(scheduled?.errorMessage, inText(scheduled))).toBe(
      "cannot greet ada@example.com",
    );
    for (const id of ["since", "nobody", "missing", "named", "nameless"]) {
      expect(await storage.deadLetterStore.get(id)).toMatchObject({
        errorMessage: "cannot greet ada@example.com",
      });
    }
    expect((await storage.deadLetterStore.get("nameless"))?.payload).toEqual({
      customerId: "",
      address: "Bilbao",
    });
  });

  it("seals the text of a person forgotten after it failed, or without a key, under a key nobody keeps", async () => {
    const { storage, reseal, append } = await setup();
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      forgotten("c-1"),
    );
    const { errorStack: _stack, ...stackless } = letter("policy");
    await storage.deadLetterStore.add(stackless);
    await storage.deadLetterStore.add(
      letter("scheduled", {
        kind: "scheduled",
        handler: "RemindCustomer",
        eventType: "RemindCustomer",
        eventId: "command:r",
        payload: { email: "ada@example.com" },
      }),
    );
    expect(
      await reseal.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true),
    ).toMatchObject({
      resealed: 2,
      discarded: 2,
    });
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    const policy = await storage.deadLetterStore.get("policy");
    expect(isSealed(policy?.errorMessage)).toBe(true);
    expect(policy).not.toHaveProperty("errorStack");
  });

  it("writes of a letter only the parts it holds", async () => {
    const { storage, append } = await setup();
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }));
    const { errorStack: _stack, ...stackless } = letter("policy");
    await storage.deadLetterStore.add(stackless);
    const watched = written(storage);
    await batchesOver(watched.storage).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(watched.letters).toStrictEqual([{ person: "c-1", errorMessage: expect.anything() }]);
  });

  it("seals the text of a letter under every key the person holds, one inside the other", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }));
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const profile = await storage.personalKeys.add("c-1", "profile", await newStoredKey());
    await storage.deadLetterStore.add(letter("policy"));
    await reseal.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true);
    const policy = await storage.deadLetterStore.get("policy");
    expect(policy?.errorMessage).toMatchObject({
      $personal: { person: "c-1", category: "profile", key: profile.fingerprint },
    });
    expect(await opened(policy?.errorMessage, inText(policy))).toBe("cannot greet ada@example.com");
    await storage.personalKeys.remove("c-1", profile.fingerprint);
    expect(await opened(policy?.errorMessage, inText(policy))).toBeNull();
  });

  it("seals the payload of a letter that names its person already, leaving its text as it is", async () => {
    const { storage, reseal, opened } = await setup();
    const key = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const sealedText = { $personal: { person: "c-1", key: key.fingerprint, iv: "iv", data: "d" } };
    await storage.deadLetterStore.add(
      letter("scheduled", {
        kind: "scheduled",
        handler: "RemindCustomer",
        eventType: "RemindCustomer",
        eventId: "command:r",
        person: "c-1",
        errorMessage: sealedText,
        errorStack: sealedText,
        payload: { email: "ada@example.com" },
      }),
    );
    await storage.deadLetterStore.add(
      letter("unmarked", {
        kind: "scheduled",
        handler: "Unmarked",
        eventType: "Unmarked",
        eventId: "command:u",
        payload: { email: "ada@example.com" },
      }),
    );
    expect(
      await reseal.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true),
    ).toMatchObject({
      resealed: 1,
    });
    const resealed = await storage.deadLetterStore.get("scheduled");
    expect(resealed).toMatchObject({
      person: "c-1",
      errorMessage: sealedText,
      errorStack: sealedText,
    });
    expect(await opened(fieldOf(resealed?.payload, "email"), inPayload(resealed, "email"))).toBe(
      "ada@example.com",
    );
    expect((await storage.deadLetterStore.get("unmarked"))?.payload).toEqual({
      email: "ada@example.com",
    });
  });

  it("counts a letter discarded when its payload is, though its text opens under the key the person holds again", async () => {
    const { storage, reseal, append, opened } = await setup();
    await append(forgotten("c-1"));
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.deadLetterStore.add(
      letter("scheduled", {
        kind: "scheduled",
        handler: "RemindCustomer",
        eventType: "RemindCustomer",
        eventId: "command:r",
        payload: { email: "ada@example.com" },
        firstFailedAt: "2026-01-01T00:00:00.000Z",
        lastFailedAt: "2026-01-09T00:00:00.000Z",
      }),
    );
    expect(
      await reseal.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true),
    ).toMatchObject({
      resealed: 1,
      discarded: 1,
    });
    const resealed = await storage.deadLetterStore.get("scheduled");
    expect(
      await opened(fieldOf(resealed?.payload, "email"), inPayload(resealed, "email")),
    ).toBeNull();
    expect(await opened(resealed?.errorMessage, inText(resealed))).toBe(
      "cannot greet ada@example.com",
    );
  });

  it("writes, once asked to, the payload of a command's letter stored in an older shape in its current one, leaving one whose upcasts throw, one newer code stored and one that names nobody now", async () => {
    const warnings: unknown[] = [];
    const { storage, reseal, append } = await setup(true, null, {
      ...silentLogger,
      warn: (message, fields) => warnings.push([message, fields]),
    });
    await append(forgotten("c-1"));
    const held = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const after = "2026-01-06T00:00:00.000Z";
    const scheduled = (id: string, overrides: Partial<NewDeadLetter>) =>
      storage.deadLetterStore.add(
        letter(id, {
          kind: "scheduled",
          handler: "ContactCustomer",
          eventType: "ContactCustomer",
          eventId: `command:${id}`,
          firstFailedAt: after,
          lastFailedAt: after,
          ...overrides,
        }),
      );
    await scheduled("now", {
      payload: { mail: "ada@x.com", email: "old@x.com" },
      schemaVersion: 1,
    });
    // Its text named its person already: only its payload is sealed under a key nobody keeps.
    await scheduled("before", {
      person: "c-1",
      payload: { mail: "ada@x.com" },
      schemaVersion: 1,
      firstFailedAt: "2026-01-04T00:00:00.000Z",
      lastFailedAt: "2026-01-04T00:00:00.000Z",
    });
    await scheduled("throws", { payload: { mail: "unreadable" } });
    await scheduled("newer", { payload: { email: "newer@x.com" }, schemaVersion: 3 });
    await scheduled("nobody", {
      handler: "ContactBuyer",
      eventType: "ContactBuyer",
      payload: { mail: "ada@x.com" },
      schemaVersion: 1,
    });
    const read = await storage.deadLetterStore.list();

    expect(await reseal.letters(read, started, NO_STORED_MARKS, true)).toMatchObject({
      resealed: 2,
      discarded: 1,
      unsealable: 1,
      left: 1,
      unsealableTypes: new Set(["ContactBuyer"]),
    });
    const now = await storage.deadLetterStore.get("now");
    expect(now).toMatchObject({
      person: "c-1",
      schemaVersion: 2,
      persons: [{ person: "c-1", fingerprint: held.fingerprint }],
    });
    expect(now?.payload).not.toHaveProperty("mail");
    expect(fieldOf(now?.payload, "email")).toMatchObject({ $personal: { key: held.fingerprint } });
    expect(
      fieldOf((await storage.deadLetterStore.get("before"))?.payload, "email"),
    ).not.toMatchObject({ $personal: { key: held.fingerprint } });
    for (const id of ["throws", "newer", "nobody"]) {
      expect(await storage.deadLetterStore.get(id)).toEqual(read.find((one) => one.id === id));
    }
    expect(warnings).toEqual([
      [
        "a scheduled command stored in an older shape stays as stored, as the error says; it fails when it runs",
        {
          letterId: "throws",
          command: "ContactCustomer",
          schemaVersion: 1,
          error: new Error("cannot read it"),
        },
      ],
    ]);
  });

  it("leaves as stored, counting it left with a warning, a command or its letter a field of whose current shape the values of several persons feed", async () => {
    const warnings: unknown[] = [];
    const { storage, reseal } = await setup(true, null, {
      ...silentLogger,
      warn: (message, fields) => warnings.push([message, fields]),
    });
    const persons: KeyedPerson[] = [];
    const sealedFor = async (person: string, value: string) => {
      const key = await storage.personalKeys.add(person, "default", await newStoredKey());
      persons.push({ person, fingerprint: key.fingerprint });
      return sealer.seal({ key: await openedKey(key), person, category: "default", value });
    };
    const payload = {
      mail: await sealedFor("c-1", "ada@x.com"),
      backup: await sealedFor("c-2", "bob@x.com"),
    };
    await storage.scheduler.schedule({
      dedupeKey: "a",
      command: { type: "JoinCustomers", aggregateId: "c-1", payload },
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      schemaVersion: 1,
      persons,
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await storage.deadLetterStore.add(
      letter("l", {
        kind: "scheduled",
        handler: "JoinCustomers",
        eventType: "JoinCustomers",
        eventId: "command:l",
        person: "c-1",
        payload,
        schemaVersion: 1,
        persons,
      }),
    );
    const entries = await storage.scheduler.list();
    const letters = await storage.deadLetterStore.list();

    expect(await reseal.commands(entries, 0, true)).toMatchObject({ resealed: 0, left: 1 });
    expect(await reseal.letters(letters, started, NO_STORED_MARKS, true)).toMatchObject({
      resealed: 0,
      left: 1,
    });
    expect(await storage.scheduler.list()).toEqual(entries);
    expect(await storage.deadLetterStore.list()).toEqual(letters);
    const shared =
      "a scheduled command stored in an older shape stays as stored, the values of several persons feeding a field of its current shape; it runs as stored";
    expect(warnings).toEqual([
      [shared, { dedupeKey: "a", command: "JoinCustomers", schemaVersion: 1, shared: ["email"] }],
      [shared, { letterId: "l", command: "JoinCustomers", schemaVersion: 1, shared: ["email"] }],
    ]);
  });

  it("keeps what was written of a letter since the batch read it, sealing only what is as read", async () => {
    const { storage, append, opened } = await setup();
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }));
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const scheduled = (id: string, overrides: Partial<NewDeadLetter> = {}) =>
      letter(id, {
        kind: "scheduled",
        handler: "RemindCustomer",
        eventType: "RemindCustomer",
        eventId: `command:${id}`,
        payload: { email: "ada@example.com" },
        ...overrides,
      });
    await storage.deadLetterStore.add(scheduled("scrubbed", { person: "c-1" }));
    await storage.deadLetterStore.add(scheduled("rewritten"));
    await storage.deadLetterStore.add(scheduled("discarded"));
    await storage.deadLetterStore.add(scheduled("both", { person: "c-1" }));
    await storage.deadLetterStore.add(scheduled("stack"));
    const read = await storage.deadLetterStore.list();
    const forGood = { $personal: { person: "c-1", key: "gone", iv: "iv", data: "d" } };
    const elsewhere = {
      email: { $personal: { person: "c-1", key: "other", iv: "iv", data: "d" } },
    };
    // What a redaction and another writer leave between the read and the transaction.
    let raced = false;
    const racing: Storage = {
      ...storage,
      transact: async (work) => {
        if (!raced) {
          raced = true;
          await storage.deadLetterStore.reseal("scrubbed", {
            person: "c-1",
            errorMessage: forGood,
            errorStack: forGood,
            payload: { email: "ada@example.com" },
          });
          await storage.deadLetterStore.reseal("rewritten", {
            person: null,
            errorMessage: "cannot greet ada@example.com",
            errorStack: "Error: cannot greet ada@example.com\n    at greet",
            payload: elsewhere,
            persons: [{ person: "c-1", fingerprint: "other" }],
          });
          await storage.deadLetterStore.remove("discarded");
          await storage.deadLetterStore.reseal("both", {
            person: "c-1",
            errorMessage: forGood,
            payload: elsewhere,
          });
          await storage.deadLetterStore.reseal("stack", {
            person: null,
            errorMessage: "cannot greet ada@example.com",
            errorStack: forGood,
            payload: { email: "ada@example.com" },
          });
        }
        return storage.transact(work);
      },
    };
    expect(await batchesOver(racing).letters(read, started, NO_STORED_MARKS, true)).toMatchObject({
      resealed: 3,
      left: 2,
    });
    const scrubbed = await storage.deadLetterStore.get("scrubbed");
    expect(scrubbed).toMatchObject({ person: "c-1", errorMessage: forGood, errorStack: forGood });
    expect(isSealed(fieldOf(scrubbed?.payload, "email"))).toBe(true);
    expect(await opened(fieldOf(scrubbed?.payload, "email"), inPayload(scrubbed, "email"))).toBe(
      "ada@example.com",
    );
    const stack = await storage.deadLetterStore.get("stack");
    expect(stack).toMatchObject({
      person: null,
      errorMessage: "cannot greet ada@example.com",
      errorStack: forGood,
    });
    expect(await opened(fieldOf(stack?.payload, "email"), inPayload(stack, "email"))).toBe(
      "ada@example.com",
    );
    expect(isSealed(fieldOf(stack?.payload, "email"))).toBe(true);
    const rewritten = await storage.deadLetterStore.get("rewritten");
    expect(rewritten).toMatchObject({
      person: "c-1",
      payload: elsewhere,
      persons: [{ person: "c-1", fingerprint: "other" }],
    });
    expect(await opened(rewritten?.errorMessage, inText(rewritten))).toBe(
      "cannot greet ada@example.com",
    );
    expect(await storage.deadLetterStore.get("discarded")).toBeNull();
    expect(await storage.deadLetterStore.get("both")).toMatchObject({
      errorMessage: forGood,
      payload: elsewhere,
    });
  });
});

describe("resealing remembered answers", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const outcome = { rejected: "Taken", message: "Ada is taken" };
  const base = () =>
    crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), "HKDF", false, [
      "deriveKey",
    ]);

  it("erases those sealed under other marks, or under none, or for another answer, or no key opens, and files one kept in the clear under its HMAC", async () => {
    const atRest = createAtRestSealer(await base());
    const { storage, reseal } = await setup(true, atRest);
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const key = await openedKey(stored);
    const remembered = (marks?: string | null) => ({
      key: "k",
      fingerprint: "fp",
      outcome,
      ...(marks === undefined ? {} : { marks }),
    });
    const filed = (key: string) => answerPlace({ key, persons: [] }).place;
    const put = (key: string, answer: object, persons: readonly KeyedPerson[] = []) =>
      storage.idempotencyStore.put({
        key,
        answer,
        expiresAt: "2099-01-01T00:00:00.000Z",
        persons,
        now,
      });
    const named = [{ person: "c-1", fingerprint: stored.fingerprint }] as const;
    await put(
      "current",
      await sealer.seal({ key, person: "c-1", category: "default", value: remembered("m1") }),
      named,
    );
    await put(
      "other",
      await sealer.seal({ key, person: "c-1", category: "default", value: remembered("m0") }),
      named,
    );
    await put("unmarked", await atRest.seal(JSON.stringify(remembered()), filed("unmarked")));
    await put("nobody", await atRest.seal(JSON.stringify(remembered("m1")), filed("nobody")));
    await put(
      "gone",
      await sealer.seal({
        key: await openedKey(await newStoredKey()),
        person: "c-1",
        category: "default",
        value: remembered("m1"),
      }),
    );
    await put("copied", await atRest.seal(JSON.stringify(remembered("m1")), filed("nobody")));
    await put("plain", { fingerprint: "fp", outcome });
    await put("erased-before", { $sealed: { salt: "s", data: "d" } });
    await storage.idempotencyStore.erase({ key: "erased-before", now });

    const swept = await reseal.answers(await storage.idempotencyStore.list({ now }), now);
    expect(swept.resealed).toBe(5);
    const after = new Map(
      (await storage.idempotencyStore.list({ now })).map((record) => [record.key, record]),
    );
    expect(after.get("current")?.persons).toEqual(named);
    expect(after.get("nobody")?.answer).not.toBeNull();
    for (const erased of ["other", "unmarked", "gone", "copied", "erased-before"]) {
      expect(after.get(erased)).toMatchObject({ answer: null, persons: [] });
    }
    expect(after.has("plain")).toBe(false);
    expect(after.get(await atRest.lookup("plain"))).toMatchObject({ answer: null });
    expect((await reseal.answers(await storage.idempotencyStore.list({ now }), now)).resealed).toBe(
      0,
    );
  });

  it("opens an answer found under these marks once, until it expires", async () => {
    const { storage, reseal } = await setup();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const expiresAt = "2026-01-02T00:00:00.000Z";
    await storage.idempotencyStore.put({
      key: "current",
      answer: await sealer.seal({
        key: await openedKey(stored),
        person: "c-1",
        category: "default",
        value: { key: "k", fingerprint: "fp", outcome, marks: "m1" },
      }),
      expiresAt,
      persons: [{ person: "c-1", fingerprint: stored.fingerprint }],
      now,
    });
    const records = await storage.idempotencyStore.list({ now });
    expect((await reseal.answers(records, now)).resealed).toBe(0);
    // No key opens it any more: opened again, it would be erased.
    await storage.personalKeys.remove("c-1", stored.fingerprint);
    const before = new Date(Date.parse(expiresAt) - 1);
    expect((await reseal.answers(records, before)).resealed).toBe(0);
    expect((await reseal.answers(records, new Date(expiresAt))).resealed).toBe(1);
  });

  it("leaves an answer kept in the clear as it is when nothing files it under an HMAC", async () => {
    const { storage, reseal } = await setup();
    const answer = { fingerprint: "fp", outcome };
    await storage.idempotencyStore.put({
      key: "plain",
      answer,
      expiresAt: "2099-01-01T00:00:00.000Z",
      persons: [],
      now,
    });
    const records = await storage.idempotencyStore.list({ now });
    expect((await reseal.answers(records, now)).resealed).toBe(0);
    expect(await storage.idempotencyStore.list({ now })).toEqual(records);
  });
});

describe("what the backfill rewrites and names beyond the marks of a field", () => {
  const started = Date.parse("2026-01-03T00:00:00.000Z");
  const upcasting = {
    ...aggregates,
    byName: {
      ...aggregates.byName,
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
          ContactMerged: {
            personal: { person: "customerId", fields: ["email", "name"], categories: {} },
            schemaVersion: 2,
            upcasts: [
              ({ customerId, mail }: { customerId: string; mail: unknown }) => ({
                customerId,
                email: typeof mail === "object" && mail !== null ? "kept" : null,
                name: "Ana",
              }),
            ],
          },
          ContactNoted: {
            personal: { person: "customerId", fields: ["note"], categories: {} },
            schemaVersion: 2,
            upcasts: [
              (payload: { customerId?: string; text?: string }) => ({
                customerId: payload.customerId,
                note: payload.text,
              }),
            ],
          },
        },
      },
    },
  } as unknown as AggregatesRuntime;
  const delivery = {
    name: "shop.delivery",
    personal: { person: "agentId", fields: ["phone"], categories: {} },
    initialState: { agentId: null, phone: null },
    deadlineFields: [],
    instanceOf: (routed: { readonly type: string; readonly aggregateId: string }) => {
      if (routed.aggregateId === "broken") throw new Error("cannot route");
      // A type the process no longer handles, retired since or dropped from its handlers.
      if (routed.type === "CustomerMoved") return null;
      return routed.aggregateId;
    },
  };
  const anonymous = {
    ...delivery,
    name: "shop.anonymous",
    personal: { person: null, fields: ["phone"], categories: {} },
    initialState: { phone: null },
  };
  const warnings: unknown[] = [];
  const reseal = (
    storage: CreateResealBatchesArgs["storage"] & Pick<Storage, "eventStore">,
    wrapping = testWrapping(),
    reading: CreateResealBatchesArgs["reading"] = storage.eventStore,
  ) =>
    createResealBatches({
      storage,
      reading,
      aggregates: upcasting,
      processes: {
        byName: {
          ...processes.byName,
          "shop.delivery": delivery,
          "shop.unmarked": { ...delivery, name: "shop.unmarked", personal: null },
          "shop.anonymous": anonymous,
        },
      } as unknown as Pick<ProcessesRuntime, "byName">,
      wrapping,
      atRest: null,
      marks: "m1",
      logger: { ...silentLogger, warn: (message, fields) => warnings.push([message, fields]) },
      recordsActivity: false,
    });
  const appendAll = async (storage: Storage, ...events: PendingEvent[]) => {
    for (const pending of events) {
      const { version } = await storage.eventStore.load({
        aggregateType: pending.aggregateType,
        aggregateId: pending.aggregateId,
      });
      await storage.eventStore.append({
        aggregateType: pending.aggregateType,
        aggregateId: pending.aggregateId,
        expectedVersion: version,
        events: [pending],
      });
    }
  };

  it("says which fields it seals for good where the upcasts do not tell what a redaction reached gives", async () => {
    const storage = await newStorage();
    const stored = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const mail = await seal({
      key: await openedKey(stored),
      place: ["event", "contact-c-1-1", "ContactMerged", "contact", "c-1", "mail"],
      person: "c-1",
      category: "default",
      redacted: true,
      value: "ada@example.com",
    });
    await appendAll(storage, {
      ...event("contact", "c-1", 1, "ContactMerged", { customerId: "c-1", mail }),
      person: "c-1",
    });
    warnings.length = 0;
    await reseal(storage).events(await all(storage), true, NO_STORED_MARKS);
    expect(warnings).toEqual([
      [expect.stringContaining("sealed for good"), { eventId: "contact-c-1-1", fields: ["email"] }],
    ]);
  });

  it("writes an event of an older shape in its current one only when told to, sealed, or as it is when it names nobody", async () => {
    const storage = await newStorage();
    await appendAll(
      storage,
      event("contact", "c-1", 1, "ContactAdded", { mail: "ada@example.com" }),
      event("contact", "x-1", 1, "ContactNoted", {}),
    );
    const batches = reseal(storage);
    expect((await batches.events(await all(storage), false, NO_STORED_MARKS)).resealed).toBe(1);
    const [kept, untouched] = await all(storage);
    expect(kept?.metadata.schemaVersion).toBe(1);
    expect(kept?.payload).toEqual({ mail: "ada@example.com" });
    expect(untouched?.metadata.schemaVersion).toBe(1);

    expect((await batches.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(2);
    const [added, noted] = await all(storage);
    expect(added?.metadata.schemaVersion).toBe(2);
    expect(added?.person).toBe("c-1");
    expect(Object.keys(added?.payload as object)).toEqual(["email"]);
    expect(isSealed(fieldOf(added?.payload, "email"))).toBe(true);
    expect(noted).toMatchObject({ person: null, payload: {}, metadata: { schemaVersion: 2 } });
    expect((await batches.events(await all(storage), true, NO_STORED_MARKS)).resealed).toBe(0);
  });

  it("leaves as stored, unread, an event of an older shape that holds a value sealed elsewhere, and writes the rest", async () => {
    const storage = await newStorage();
    const mail = await copiedFor(storage, "c-1");
    await appendAll(
      storage,
      { ...event("contact", "c-1", 1, "ContactAdded", { mail }), person: "c-1" },
      event("contact", "c-2", 1, "ContactAdded", { mail: "bo@example.com" }),
    );
    const read = await all(storage);
    const sealed = await reseal(storage).events(read, true, NO_STORED_MARKS);
    expect(sealed).toMatchObject({ resealed: 1, unread: [{ event: read[0], error: elsewhere }] });
    const [copied, written] = await all(storage);
    expect(copied).toEqual(read[0]);
    expect(written?.metadata.schemaVersion).toBe(2);
  });

  it("leaves as it is now an event written again since the batch was read, named or not, counting it left", async () => {
    for (const [again, written] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const storage = await newStorage();
      await appendAll(
        storage,
        event("contact", "c-1", 1, "ContactAdded", { mail: "ada@example.com" }),
        event("contact", "x-1", 1, "ContactNoted", {}),
      );
      const read = await all(storage);
      await storage.eventStore.reseal([
        { position: again, payload: { by: "another" }, person: null, schemaVersion: 2 },
      ]);
      expect(await reseal(storage).events(read, true, NO_STORED_MARKS)).toMatchObject({
        resealed: 1,
        left: 1,
      });
      const events = await all(storage);
      expect(events[again - 1]).toMatchObject({
        payload: { by: "another" },
        person: null,
        metadata: { schemaVersion: 2 },
      });
      expect(events[written - 1]?.metadata.schemaVersion).toBe(2);
    }
  });

  const UNREAD = "the upcasts cannot read it";
  // `upcasting`, but the upcasts of `ContactAdded` throw on every contact but `c-2`.
  const contact = upcasting.byName.contact as AggregatesRuntime["byName"][string];
  const throwing = {
    ...upcasting,
    byName: {
      ...upcasting.byName,
      contact: {
        ...contact,
        eventsByType: {
          ...contact.eventsByType,
          ContactAdded: {
            ...contact.eventsByType.ContactAdded,
            upcasts: [
              (payload: { mail?: string }, { aggregateId }: UpcastContext) => {
                if (aggregateId !== "c-2") throw new Error(UNREAD);
                return { email: payload.mail };
              },
            ],
          },
        },
      },
    },
  } as unknown as AggregatesRuntime;

  it("leaves unwritten, counting it unread, an event its upcasts throw on, before its person's transaction or in it, and writes the rest", async () => {
    const storage = await newStorage();
    const key = await openedKey(
      await storage.personalKeys.add("c-3", "default", await newStoredKey()),
    );
    const mail = await sealer.seal({
      key,
      person: "c-3",
      category: "default",
      value: "cy@example.com",
    });
    await appendAll(
      storage,
      event("contact", "c-1", 1, "ContactAdded", { mail: "ada@example.com" }),
      event("contact", "c-2", 1, "ContactAdded", { mail: "bob@example.com" }),
      { ...event("contact", "c-3", 1, "ContactAdded", { mail }), person: "c-3" },
      // Of the same person as the one before, in the same transaction.
      event("contact", "x-3", 1, "ContactNoted", { customerId: "c-3", text: "hi" }),
    );
    const read = await all(storage);
    const sealed = await createResealBatches({
      storage,
      reading: storage.eventStore,
      aggregates: throwing,
      processes,
      wrapping: testWrapping(),
      atRest: null,
      marks: "m1",
      logger: silentLogger,
      recordsActivity: false,
    }).events(read, true, NO_STORED_MARKS);

    expect(sealed).toMatchObject({ resealed: 2, left: 0 });
    expect(
      sealed.unread.map(({ event: unread, error }) => [unread.position, (error as Error).message]),
    ).toEqual([
      [1, UNREAD],
      [3, UNREAD],
    ]);
    const events = await all(storage);
    expect(events.map(({ metadata: { schemaVersion } }) => schemaVersion)).toEqual([1, 2, 1, 2]);
    expect(events[0]).toEqual(read[0]);
    expect(events[2]).toEqual(read[2]);
    expect(events[3]?.person).toBe("c-3");
  });

  it("rejects the batch of an event whose values its person's transaction cannot open, rather than count it unread", async () => {
    const base = await newStorage();
    const key = await openedKey(
      await base.personalKeys.add("c-1", "default", await newStoredKey()),
    );
    const mail = await sealer.seal({
      key,
      person: "c-1",
      category: "default",
      value: "ada@example.com",
    });
    await appendAll(base, {
      ...event("contact", "c-1", 1, "ContactAdded", { mail }),
      person: "c-1",
    });
    const storage: Storage = {
      ...base,
      transact: (work) =>
        base.transact((transaction) =>
          work({
            ...transaction,
            personalKeys: {
              ...transaction.personalKeys,
              find: () => Promise.reject(new Error("store is down")),
            },
          }),
        ),
    };
    await expect(reseal(storage).events(await all(base), true, NO_STORED_MARKS)).rejects.toThrow(
      "store is down",
    );
  });

  it("names no state person of a process letter whose event its upcasts cannot read, warning, but waits at one whose upcasts met newer code or that the store fails to read", async () => {
    warnings.length = 0;
    const storage = await newStorage();
    await appendAll(
      storage,
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
    );
    // Filed before letters recorded their instance, so its event tells which it is.
    await storage.deadLetterStore.add({
      id: "l-1",
      kind: "process",
      handler: "shop.delivery",
      eventId: "customer-c-1-1",
      eventType: "CustomerRegistered",
      aggregateType: "customer",
      aggregateId: "c-1",
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "agent +34 away",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
    });
    const readingThrowing = (error: unknown): CreateResealBatchesArgs["reading"] => ({
      ...storage.eventStore,
      readOne: () => Promise.reject(error),
    });
    const ahead = new SchemaAheadError({
      eventId: "customer-c-1-1",
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "CustomerRegistered",
      position: 1,
      schemaVersion: 3,
      known: 2,
    });
    for (const error of [ahead, new Error("store is down")]) {
      await expect(
        reseal(storage, testWrapping(), readingThrowing(error)).letters(
          await storage.deadLetterStore.list(),
          started,
          NO_STORED_MARKS,
          true,
        ),
      ).rejects.toBe(error);
    }
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({ person: null });
    expect(warnings).toEqual([]);

    const registered = upcasting.byName.customer as AggregatesRuntime["byName"][string];
    const throwing = {
      ...upcasting,
      byName: {
        ...upcasting.byName,
        customer: {
          ...registered,
          lineage: new Map(),
          eventsByType: {
            ...registered.eventsByType,
            CustomerRegistered: {
              ...registered.eventsByType.CustomerRegistered,
              schemaVersion: 2,
              upcasts: [
                () => {
                  throw new Error(UNREAD);
                },
              ],
            },
          },
        },
      },
    } as unknown as AggregatesRuntime;
    const reading = withUpcasting({
      eventStore: storage.eventStore,
      aggregates: throwing,
      stored: storedTypesOf([]),
    });
    const sealed = await reseal(storage, testWrapping(), reading).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(1);
    const resealed = await storage.deadLetterStore.get("l-1");
    expect(resealed).toMatchObject({ person: "c-1" });
    expect(resealed).not.toHaveProperty("statePerson");
    expect(resealed?.errorMessage).toMatchObject({ $personal: { person: "c-1" } });
    expect(warnings).toEqual([
      [
        "the instance of a process letter could not be found; its state's person is not named",
        expect.objectContaining({ letterId: "l-1", error: new Error(UNREAD) }),
      ],
    ]);
  });

  it("seals a process letter's text under the person its instance's state named when the step failed, too", async () => {
    warnings.length = 0;
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    const lifecycle = (version: number, type: string, payload: object): PendingEvent => ({
      ...event(stream, "c-1", version, type, payload),
      metadata: { ...metadata, system: true },
    });
    await appendAll(
      storage,
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "broken", 1, "CustomerRegistered", { email: "bob@example.com" }),
      lifecycle(1, "ProcessStarted", { state: { agentId: "a-1", phone: "+34" }, eventId: "e" }),
      lifecycle(2, "ProcessFailed", { eventId: "e", errorName: "Error", letterId: "l-1" }),
      // Names the letter of the next failure without being it.
      lifecycle(3, "ProcessHandled", {
        state: { agentId: "a-2", phone: "+33" },
        eventId: "f",
        letterId: "l-2",
      }),
      lifecycle(4, "ProcessHandled", { state: { agentId: "a-3", phone: "+32" }, eventId: "g" }),
      lifecycle(5, "ProcessFailed", { eventId: "g", errorName: "Error", letterId: "l-2" }),
      lifecycle(6, "ProcessHandled", { state: { agentId: "a-4", phone: "+31" }, eventId: "h" }),
      forgotten("a-5"),
      {
        ...event(stream, "i-5", 1, "ProcessStarted", {
          state: { agentId: "a-5", phone: "+30" },
          eventId: "e",
        }),
        metadata: { ...metadata, system: true },
      },
    );
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    for (const person of ["a-1", "a-3", "a-4", "broken"]) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
    }
    const filed = (id: string, overrides: Partial<NewDeadLetter>): NewDeadLetter => ({
      id,
      kind: "process",
      handler: "shop.delivery",
      eventId: "customer-c-1-1",
      eventType: "CustomerRegistered",
      aggregateType: "customer",
      aggregateId: "c-1",
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "agent +34 away",
      errorStack: "Error: agent +34 away",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
      ...overrides,
    });
    const stackless = ({ errorStack: _, ...letter }: NewDeadLetter): NewDeadLetter => letter;
    await storage.deadLetterStore.add(filed("l-1", {}));
    await storage.deadLetterStore.add(
      filed("l-2", { person: "c-1", readPersons: ["r-1"], errorMessage: "sealed" }),
    );
    await storage.deadLetterStore.add(
      stackless(filed("l-3", { aggregateType: stream, eventId: "deadline:x" })),
    );
    await storage.deadLetterStore.add(
      filed("l-4", { aggregateId: "broken", eventId: "customer-broken-1" }),
    );
    await storage.deadLetterStore.add(filed("l-5", { lastFailedAt: "2026-02-01T00:00:00.000Z" }));
    await storage.deadLetterStore.add(filed("l-6", { statePerson: "a-9", person: "c-1" }));
    await storage.deadLetterStore.add(filed("l-7", { lastFailedAt: "2026-01-03T00:00:00.000Z" }));
    await storage.deadLetterStore.add(stackless(filed("l-8", {})));
    await storage.deadLetterStore.add(filed("l-9", { eventId: "gone" }));
    await storage.deadLetterStore.add(filed("l-10", { handler: "shop.unknown" }));
    await storage.deadLetterStore.add(filed("l-11", { handler: "shop.unmarked" }));
    // A policy named as the process is.
    await storage.deadLetterStore.add(filed("l-14", { kind: "policy" }));
    const readOnly = { $personal: { person: "r-2", key: "k", iv: "i", data: "d" } };
    await storage.deadLetterStore.add(
      filed("l-13", {
        handler: "shop.unknown",
        readPersons: ["r-2"],
        errorMessage: readOnly,
        errorStack: readOnly,
      }),
    );
    await storage.deadLetterStore.add(
      filed("l-12", {
        aggregateType: stream,
        aggregateId: "i-5",
        eventId: "deadline:y",
        person: "c-1",
        errorMessage: "sealed",
      }),
    );

    const batches = reseal(storage);
    const sealed = await batches.letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(10);
    expect(sealed.discarded).toBe(1);
    const after = new Map(
      (await storage.deadLetterStore.list()).map((letter) => [letter.id, letter]),
    );
    expect(after.get("l-1")).toMatchObject({ person: "c-1", statePerson: "a-1" });
    expect(after.get("l-1")?.errorStack).toBeDefined();
    expect(after.get("l-1")?.errorMessage).toMatchObject({ $personal: { person: "a-1" } });
    expect(after.get("l-1")?.errorStack).toMatchObject({ $personal: { person: "a-1" } });
    expect(after.get("l-2")).toMatchObject({
      person: "c-1",
      statePerson: "a-3",
      readPersons: ["r-1"],
    });
    expect(after.get("l-2")?.errorMessage).toMatchObject({ $personal: { person: "a-3" } });
    expect(after.get("l-3")).toMatchObject({ person: "a-4" });
    expect(after.get("l-3")).not.toHaveProperty("statePerson");
    expect(after.get("l-3")).not.toHaveProperty("errorStack");
    expect(after.get("l-4")).toMatchObject({ person: "broken" });
    expect(after.get("l-4")).not.toHaveProperty("statePerson");
    expect(warnings).toEqual([
      [
        "the instance of a process letter could not be found; its state's person is not named",
        expect.objectContaining({ letterId: "l-4", process: "shop.delivery" }),
      ],
    ]);
    expect(after.get("l-7")).toMatchObject({ person: null, errorMessage: "agent +34 away" });
    expect(after.get("l-8")).toMatchObject({ person: "c-1", statePerson: "a-4" });
    expect(after.get("l-8")).not.toHaveProperty("errorStack");
    expect(after.get("l-9")).toMatchObject({ person: null, errorMessage: "agent +34 away" });
    for (const id of ["l-10", "l-11", "l-14"]) {
      expect(after.get(id)).toMatchObject({ person: "c-1" });
      expect(after.get(id)).not.toHaveProperty("statePerson");
    }
    expect(after.get("l-13")).toMatchObject({ person: "c-1", readPersons: ["r-2"] });
    for (const text of [after.get("l-13")?.errorMessage, after.get("l-13")?.errorStack]) {
      expect(text).toMatchObject({ $personal: { person: "c-1" } });
    }
    expect(after.get("l-12")).toMatchObject({ person: "c-1", statePerson: "a-5" });

    expect(after.get("l-5")).toMatchObject({ person: null, errorMessage: "agent +34 away" });
    expect(after.get("l-6")).toMatchObject({ statePerson: "a-9", errorMessage: "agent +34 away" });

    const opened = openTextWith(sealedKeys(keysOver(storage.personalKeys)));
    expect(await opened(letterText(after.get("l-1") as StoredDeadLetter), "errorMessage")).toBe(
      "agent +34 away",
    );
    expect(
      await opened(letterText(after.get("l-12") as StoredDeadLetter), "errorMessage"),
    ).toBeNull();
    expect(
      (await batches.letters(await storage.deadLetterStore.list(), started, NO_STORED_MARKS, true))
        .resealed,
    ).toBe(0);
  });

  it("names nobody more for a letter whose instance's state names its own person, or a process that marks nothing", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    await appendAll(storage, {
      ...event(stream, "c-1", 1, "ProcessStarted", {
        state: { agentId: "c-1", phone: "+34" },
        eventId: "e",
      }),
      metadata: { ...metadata, system: true },
    });
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const base: NewDeadLetter = {
      id: "same",
      kind: "process",
      handler: "shop.delivery",
      eventId: "deadline:x",
      eventType: "bounda.ProcessDeadline",
      aggregateType: stream,
      aggregateId: "c-1",
      person: "c-1",
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "sealed",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
    };
    await storage.deadLetterStore.add(base);
    await storage.deadLetterStore.add({ ...base, id: "unmarked", handler: "signup.onboarding" });
    const sealed = await reseal(storage).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(0);
    expect(await storage.deadLetterStore.get("same")).not.toHaveProperty("statePerson");
  });

  it("unwraps before a person's transaction opens their keys and those of whom the state of their process letters names, reading no one else's", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    await appendAll(
      storage,
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      {
        ...event(stream, "c-1", 1, "ProcessStarted", {
          state: { agentId: "a-1", phone: "+34" },
          eventId: "e",
        }),
        metadata: { ...metadata, system: true },
      },
    );
    for (const person of ["c-1", "a-1"]) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
    }
    const base: NewDeadLetter = {
      id: "a",
      kind: "policy",
      handler: "customer.greet",
      eventId: "customer-c-1-1",
      eventType: "CustomerRegistered",
      aggregateType: "customer",
      aggregateId: "c-1",
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "agent +34 away",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
    };
    await storage.deadLetterStore.add(base);
    await storage.deadLetterStore.add({
      ...base,
      id: "b",
      kind: "process",
      handler: "shop.delivery",
    });
    const watched = unwrapping(storage);
    const sealed = await reseal(watched.storage, watched.wrapping).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(2);
    expect(await storage.deadLetterStore.get("b")).toMatchObject({ statePerson: "a-1" });
    expect(watched.read).toEqual(["c-1", "a-1"]);
    expect(watched.unwrapped).toEqual(["ahead", "ahead"]);
  });

  it("names whom the state of the instance a process letter recorded named, wherever its event routes now", async () => {
    warnings.length = 0;
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    const startedAs = (instance: string, agentId: string): PendingEvent => ({
      ...event(stream, instance, 1, "ProcessStarted", {
        state: { agentId, phone: "+34" },
        eventId: "e",
      }),
      metadata: { ...metadata, system: true },
    });
    await appendAll(
      storage,
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada@example.com" }),
      event("customer", "c-2", 1, "CustomerMoved", { city: "Bilbao" }),
      startedAs("i-1", "a-1"),
      // The instance the event routes to now, which the step did not run for.
      startedAs("c-1", "a-2"),
    );
    for (const person of ["c-1", "a-1", "a-2"]) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
    }
    const filed = (id: string, overrides: Partial<NewDeadLetter>): NewDeadLetter => ({
      id,
      kind: "process",
      handler: "shop.delivery",
      eventId: "customer-c-1-1",
      eventType: "CustomerRegistered",
      aggregateType: "customer",
      aggregateId: "c-1",
      person: null,
      instanceId: "i-1",
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "agent +34 away",
      errorStack: "Error: agent +34 away",
      attempts: 1,
      firstFailedAt: "2026-01-02T00:00:00.000Z",
      lastFailedAt: "2026-01-02T00:00:00.000Z",
      ...overrides,
    });
    await storage.deadLetterStore.add(
      filed("unrouted", {
        eventId: "customer-c-2-1",
        eventType: "CustomerMoved",
        aggregateId: "c-2",
      }),
    );
    await storage.deadLetterStore.add(filed("rerouted", {}));

    const sealed = await reseal(storage).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(2);
    const unrouted = await storage.deadLetterStore.get("unrouted");
    expect(unrouted).toMatchObject({ person: "a-1" });
    expect(unrouted).not.toHaveProperty("statePerson");
    for (const text of [unrouted?.errorMessage, unrouted?.errorStack]) {
      expect(text).toMatchObject({ $personal: { person: "a-1" } });
    }
    const rerouted = await storage.deadLetterStore.get("rerouted");
    expect(rerouted).toMatchObject({ person: "c-1", statePerson: "a-1" });
    for (const text of [rerouted?.errorMessage, rerouted?.errorStack]) {
      expect(text).toMatchObject({ $personal: { person: "a-1" } });
    }
    expect(warnings).toEqual([]);
  });

  const deadlineLetter = (handler: string, aggregateType: string): NewDeadLetter => ({
    id: "l-1",
    kind: "process",
    handler,
    eventId: "deadline:x",
    eventType: "bounda.ProcessDeadline",
    aggregateType,
    aggregateId: "i-1",
    person: "c-1",
    errorType: "terminal",
    errorName: "Error",
    errorMessage: "agent +34 away",
    attempts: 1,
    firstFailedAt: "2026-01-02T00:00:00.000Z",
    lastFailedAt: "2026-01-02T00:00:00.000Z",
  });

  it("names whom a process letter's state names by its person field's current name, read in the state's current shape", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    await appendAll(storage, {
      ...event(stream, "i-1", 1, "ProcessStarted", {
        state: { courierId: "a-1", phone: "+34" },
        eventId: "e",
      }),
      metadata: { ...metadata, system: true },
    });
    for (const person of ["c-1", "a-1"]) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
    }
    await storage.deadLetterStore.add(deadlineLetter("shop.delivery", stream));
    const renaming = {
      ...upcasting,
      byName: {
        ...upcasting.byName,
        shop: {
          name: "shop",
          snapshot: null,
          retired: new Set(),
          eventsByType: {},
          processStates: {
            delivery: {
              upcasts: [
                ({ courierId, ...rest }: { courierId?: string }) => ({
                  ...rest,
                  agentId: courierId,
                }),
              ],
              schemaVersion: 2,
              schema: null,
              personal: delivery.personal,
            },
          },
        },
      },
    } as unknown as AggregatesRuntime;
    const reading = withUpcasting({
      eventStore: storage.eventStore,
      aggregates: renaming,
      stored: storedTypesOf([]),
    });
    const sealed = await reseal(storage, testWrapping(), reading).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(1);
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      person: "c-1",
      statePerson: "a-1",
    });
  });

  it("names whom a process letter's state was stored naming when its upcast cannot read it, or the instance when that is nobody, never reading it in a shape not its own", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.delivery");
    const start = (instance: string, person: string | null): PendingEvent => ({
      ...event(stream, instance, 1, "ProcessStarted", {
        state: { courierId: "a-1", phone: "+34" },
        eventId: "e",
      }),
      metadata: { ...metadata, system: true },
      person,
    });
    await appendAll(storage, start("i-1", "a-1"), start("i-2", null));
    for (const person of ["c-1", "a-1", "i-2"]) {
      await storage.personalKeys.add(person, "default", await newStoredKey());
    }
    for (const instance of ["i-1", "i-2"]) {
      await storage.deadLetterStore.add({
        ...deadlineLetter("shop.delivery", stream),
        id: `l-${instance}`,
        aggregateId: instance,
      });
    }
    const unreadable = {
      ...upcasting,
      byName: {
        ...upcasting.byName,
        shop: {
          name: "shop",
          snapshot: null,
          retired: new Set(),
          eventsByType: {},
          processStates: {
            delivery: {
              upcasts: [
                () => {
                  throw new Error("cannot read the state");
                },
              ],
              schemaVersion: 2,
              schema: null,
              personal: delivery.personal,
            },
          },
        },
      },
    } as unknown as AggregatesRuntime;
    const reading = withUpcasting({
      eventStore: storage.eventStore,
      aggregates: unreadable,
      stored: storedTypesOf([]),
    });
    const sealed = await reseal(storage, testWrapping(), reading).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(2);
    expect(await storage.deadLetterStore.get("l-i-1")).toMatchObject({ statePerson: "a-1" });
    expect(await storage.deadLetterStore.get("l-i-2")).toMatchObject({ statePerson: "i-2" });
  });

  it("names the instance while its state holds a personal value in the clear, and nobody for one that never held any, when its marks name no person", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.anonymous");
    const start = (instance: string, phone: string | null): PendingEvent => ({
      ...event(stream, instance, 1, "ProcessStarted", { state: { phone }, eventId: "e" }),
      metadata: { ...metadata, system: true },
    });
    await appendAll(storage, start("i-1", "+34"), start("i-2", null));
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    for (const instance of ["i-1", "i-2"]) {
      await storage.deadLetterStore.add({
        ...deadlineLetter("shop.anonymous", stream),
        id: `l-${instance}`,
        aggregateId: instance,
      });
    }
    const sealed = await reseal(storage).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(1);
    expect(await storage.deadLetterStore.get("l-i-1")).toMatchObject({ statePerson: "i-1" });
    expect(await storage.deadLetterStore.get("l-i-2")).not.toHaveProperty("statePerson");
  });

  it("names the instance whose state held a value sealed when its marks name no person, though that value is forgotten since", async () => {
    const storage = await newStorage();
    const stream = processAggregateType("shop.anonymous");
    const opening = withPersonalData({
      eventStore: storage.eventStore,
      aggregates: upcasting,
      processes: { byName: { "shop.anonymous": anonymous } } as unknown as Pick<
        ProcessesRuntime,
        "byName"
      >,
      keys: keysOver(storage.personalKeys),
    });
    await opening.append({
      aggregateType: stream,
      aggregateId: "i-1",
      expectedVersion: 0,
      events: [
        {
          ...event(stream, "i-1", 1, "ProcessStarted", { state: { phone: "+34" }, eventId: "e" }),
          metadata: { ...metadata, system: true },
        },
      ],
    });
    // An event that carries no state after it: what held the state is the start.
    await appendAll(storage, {
      ...event(stream, "i-1", 2, "ProcessEventParked", {
        eventId: "p-1",
        eventType: "OrderPlaced",
        aggregateType: "shop",
        aggregateId: "s-1",
      }),
      metadata: { ...metadata, system: true },
    });
    expect(await removeKeys(storage.personalKeys, "i-1")).toBe(true);
    await storage.personalKeys.add("c-1", "default", await newStoredKey());
    await storage.deadLetterStore.add(deadlineLetter("shop.anonymous", stream));
    const sealed = await reseal(storage, testWrapping(), opening).letters(
      await storage.deadLetterStore.list(),
      started,
      NO_STORED_MARKS,
      true,
    );
    expect(sealed.resealed).toBe(1);
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      person: "c-1",
      statePerson: "i-1",
    });
  });
});

describe("sealing where the database a copy was taken from had the values", () => {
  it("seals a command and a letter stored in an older shape as they are stored", async () => {
    const { storage, reseal } = await setup(false);
    const stored = {
      aggregateType: "customer",
      aggregateId: "c-1",
      attempts: 1,
      schemaVersion: 1,
    };
    await storage.scheduler.schedule({
      ...stored,
      dedupeKey: "a",
      command: { type: "ContactCustomer", aggregateId: "c-1", payload: { email: "ada" } },
      executeAt: new Date("2026-02-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await storage.deadLetterStore.add({
      ...stored,
      id: "l-1",
      kind: "scheduled",
      handler: "ContactCustomer",
      eventId: "b",
      eventType: "ContactCustomer",
      payload: { email: "ada" },
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "boom",
      firstFailedAt: "2026-02-01T00:00:00.000Z",
      lastFailedAt: "2026-02-01T00:00:00.000Z",
    });
    const marked = () => "default";
    expect(await reseal.commands(await storage.scheduler.list(), 0, false, marked)).toMatchObject({
      resealed: 1,
    });
    expect(
      await reseal.letters(await storage.deadLetterStore.list(), 0, NO_STORED_MARKS, false, marked),
    ).toMatchObject({ resealed: 1 });
  });

  it("says that a table filled before may show someone forgotten when a forgetting kept what it sealed", async () => {
    const { storage, reseal, append } = await setup(false);
    const { fingerprint } = await storage.personalKeys.add("c-1", "default", await newStoredKey());
    const since = "2026-01-05T00:00:00.000Z";
    await storage.personalKeys.retain("c-1", fingerprint, { since, lastActiveAt: since });
    await append(
      event("customer", "c-1", 1, "CustomerRegistered", { email: "ada" }),
      forgotten("c-1", 1, {
        whole: true,
        categories: [],
        retained: ["default"],
        expired: [],
        keys: [fingerprint],
      }),
    );
    await reseal.events(await all(storage), true, NO_STORED_MARKS);
    const { sealed, clear } = await settledTypes(storage.checkpointStore, {
      byName: {},
    } as unknown as AggregatesRuntime);
    expect([...sealed]).toEqual([]);
    expect(clear.kept).toEqual(clear.marks);
  });

  it("writes down nothing sealed for good when it sealed none so", async () => {
    const { storage, reseal, append } = await setup(false);
    await append(event("customer", "c-1", 1, "CustomerRegistered", { email: "ada" }));
    await reseal.events(await all(storage), true, NO_STORED_MARKS);
    const { sealed, clear } = await settledTypes(storage.checkpointStore, {
      byName: {},
    } as unknown as AggregatesRuntime);
    expect([...sealed]).toEqual([]);
    expect(clear.through("customer.CustomerRegistered")).toBe(1);
    expect(clear.kept).toEqual(new Map());
  });
});
