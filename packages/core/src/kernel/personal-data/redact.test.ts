import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { NewDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { StoredPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { SealedElsewhereError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { PERSONAL_DATA_REDACTED_EVENT } from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { startedBy } from "../shared/causation.ts";
import {
  newStoredKey,
  openedKey,
  testMaster,
  testTenantKeys,
  withoutLedger,
} from "../test-support.ts";
import { seal } from "./crypto.ts";
import { commandPlaces, eventPlaces, letterPlaces } from "./places.ts";
import { type Redactions, redactIntended, redactPersonalData, settleRedaction } from "./redact.ts";
import {
  REDACTION_SCRUB_COMMAND,
  type RedactionScrubPayload,
  redactionScrubKey,
  scrubPlaces,
} from "./redaction.ts";
import type { FieldPlaces, SealedAt } from "./sealed-place.ts";
import { NO_STORED_MARKS } from "./stored-marks.ts";
import { createPersonalKeyWrapping } from "./wrapped-keys.ts";

const aggregates = {
  byName: {
    customer: {
      name: "customer",
      snapshot: null,
      retired: new Set(),
      retiredProcesses: new Set(),
      lineage: new Map(),
      eventsByType: {
        CustomerRegistered: {
          schemaVersion: 1,
          upcasts: [],
          personal: { person: null, fields: ["email"], categories: {} },
        },
      },
    },
  },
  commandsByType: {},
  commandLineage: new Map(),
  storedMarks: NO_STORED_MARKS,
  categories: new Set(["default"]),
  retiredAggregates: [],
  storedStream: (type: string) => type,
} as unknown as AggregatesRuntime;

const stream = { aggregateType: "customer", aggregateId: "c-1" };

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

const redactionsOver = (storage: Storage, wrapping: Redactions["wrapping"]): Redactions => {
  const ids = createSequentialIdGenerator({ prefix: "r" });
  const clock = createFixedClock();
  return {
    storage,
    wrapping,
    intentions: withoutLedger({ ids, clock }),
    aggregates,
    processes: { byName: {} },
    ids,
    clock,
    logger: silentLogger,
    concurrencyRetries: 0,
    addressOf: (address) => address,
    ledgered: false,
    rewrites: async () => false,
  };
};

const inEvent = eventPlaces(aggregates, {
  ...stream,
  id: "e-1",
  type: "CustomerRegistered",
  person: "c-1",
});

const inCommand = (dedupeKey: string, type: string): FieldPlaces =>
  commandPlaces({ dedupeKey, type, aggregateId: "c-1" });

// The value sealed there for the person under a key of theirs.
const sealedUnder = async (
  stored: StoredPersonalKey,
  { place }: Pick<SealedAt, "place">,
  person: string,
  value: unknown,
  category = "default",
) => seal({ key: await openedKey(stored), place, person, category, value });

// A key of each person, in force for the default category.
const keyed = async (storage: Storage, ...persons: readonly string[]) => {
  const keys: Record<string, StoredPersonalKey> = {};
  for (const person of persons) {
    keys[person] = await storage.personalKeys.add(person, "default", await newStoredKey());
  }
  return (person: string): StoredPersonalKey => keys[person] as StoredPersonalKey;
};

// The customer's `CustomerRegistered`, its email sealed under `key`.
const register = async (storage: Storage, key: StoredPersonalKey, payload?: object) => {
  await storage.eventStore.append({
    ...stream,
    expectedVersion: 0,
    events: [
      {
        ...stream,
        id: "e-1",
        version: 1,
        type: "CustomerRegistered",
        payload: payload ?? {
          email: await sealedUnder(key, inEvent("email"), "c-1", "ada@example.com"),
        },
        timestamp: "2026-01-01T00:00:00.000Z",
        metadata: {
          correlationId: "c",
          causationId: "c",
          commandId: "c",
          depth: 0,
          schemaVersion: 1,
          system: false,
        },
        person: "c-1",
      },
    ],
  });
};

const redactEmail = (redactions: Redactions, actor?: string) =>
  redactPersonalData({
    redactions,
    personId: "c-1",
    actor,
    options: {
      events: [{ ...stream, id: "e-1", type: "CustomerRegistered", fields: ["email"] }],
    },
    report: { changing: () => undefined, changed: () => undefined },
  });

const at = new Date("2026-01-02T00:00:00.000Z");

const letter: NewDeadLetter = {
  id: "l-1",
  kind: "policy",
  handler: "customer.greet",
  eventId: "e-1",
  eventType: "CustomerRegistered",
  ...stream,
  person: "c-1",
  errorType: "terminal",
  errorName: "Error",
  errorMessage: "boom",
  attempts: 1,
  firstFailedAt: at.toISOString(),
  lastFailedAt: at.toISOString(),
};

const message = letterPlaces(letter)("errorMessage");

describe("redact", () => {
  it("keeps in the ledger who asked a redaction whose call died before its commit", async () => {
    const storage: Storage = await memory().createStorage();
    const keyOf = await keyed(storage, "c-1");
    await register(storage, keyOf("c-1"));
    const died: Storage = { ...storage, transact: () => Promise.reject(new Error("process died")) };
    const redactions = redactionsOver(died, unwrapping(storage).wrapping);
    const recorded: ForgetLedgerEntry[] = [];
    const recording: Redactions = {
      ...redactions,
      intentions: {
        ...redactions.intentions,
        record: async (entry) => {
          recorded.push(entry);
        },
      },
    };

    await expect(redactEmail(recording, "officer-1")).rejects.toThrow("process died");

    expect(recorded).toEqual([
      expect.objectContaining({ actor: "officer-1", redaction: expect.any(Object) }),
    ]);
  });

  it("unwraps ahead of its transaction a key a reseal superseded and has not destroyed, which a value it redacts is still sealed under", async () => {
    const storage: Storage = await memory().createStorage();
    const old = await newStoredKey();
    await storage.personalKeys.add("c-1", "default", old);
    await register(storage, old);
    const next = { ...(await newStoredKey()), at: "2026-01-02T00:00:00.000Z" };
    await storage.transact((transaction) => transaction.personalKeys.supersede("c-1", old, next));
    const watched = unwrapping(storage);

    const dispatch = await redactEmail(redactionsOver(watched.storage, watched.wrapping));

    expect(dispatch.eventTypes).toEqual([PERSONAL_DATA_REDACTED_EVENT]);
    const held = await storage.eventStore.readOne({ ...stream, eventId: "e-1" });
    expect(held?.payload).toMatchObject({ email: { $personal: { redacted: true } } });
    expect(watched.unwrapped).toEqual(["ahead", "ahead"]);
  });

  it("unwraps ahead of its transaction the keys of everyone a scheduled command or a dead letter of the person is sealed under, reading no one else's", async () => {
    const storage: Storage = await memory().createStorage();
    const keyOf = await keyed(storage, "c-1", "agent-1", "agent-2", "agent-3", "agent-4", "z-1");
    await register(storage, keyOf("c-1"));
    const payloadWith = async (agent: string, places: FieldPlaces) => ({
      payload: {
        orderId: "o-1",
        email: await sealedUnder(keyOf("c-1"), places("email"), "c-1", "ada@example.com"),
        agent: await sealedUnder(keyOf(agent), places("agent"), agent, "grace"),
      },
      persons: [
        { person: "c-1", fingerprint: keyOf("c-1").fingerprint },
        { person: agent, fingerprint: keyOf(agent).fingerprint },
      ],
    });
    const { payload, persons } = await payloadWith("agent-1", inCommand("later", "Greet"));
    await storage.scheduler.schedule({
      dedupeKey: "later",
      command: { type: "Greet", aggregateId: "c-1", payload },
      executeAt: at,
      scheduledAt: at,
      context: startedBy("c", undefined),
      persons,
    });
    await storage.deadLetterStore.add({
      ...letter,
      id: "dropped",
      kind: "scheduled",
      handler: "Greet",
      eventType: "Greet",
      ...(await payloadWith("agent-2", inCommand(letter.eventId, "Greet"))),
    });
    // Its text under the keys of the person, of whom its instance's state names around them, and
    // of whom the step read around those.
    await storage.deadLetterStore.add({
      ...letter,
      kind: "process",
      handler: "shop.delivery",
      statePerson: "agent-3",
      readPersons: ["agent-4"],
      errorMessage: await sealedUnder(
        keyOf("agent-4"),
        message,
        "agent-4",
        await sealedUnder(
          keyOf("agent-3"),
          message,
          "agent-3",
          await sealedUnder(keyOf("c-1"), message, "c-1", "no ada@example.com"),
        ),
      ),
    });
    const watched = unwrapping(storage);

    const dispatch = await redactEmail(redactionsOver(watched.storage, watched.wrapping));

    expect(dispatch.eventTypes).toEqual([PERSONAL_DATA_REDACTED_EVENT]);
    expect(await storage.scheduler.get("later")).toBeNull();
    expect(await storage.deadLetterStore.get("dropped")).toBeNull();
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      errorMessage: { $personal: { person: "c-1", redacted: true } },
    });
    expect(watched.unwrapped).toEqual(["ahead", "ahead", "ahead", "ahead", "ahead"]);
    expect([...watched.read].sort()).toEqual(["agent-1", "agent-2", "agent-3", "agent-4", "c-1"]);
  });

  it("settles past an event and an old value kept that hold what is sealed elsewhere, making unreadable the old one beside it and in a dead letter", async () => {
    const storage: Storage = await memory().createStorage();
    const key = (await keyed(storage, "c-1"))("c-1");
    const email = await sealedUnder(key, { place: ["event", "another"] }, "c-1", "copied");
    const nick = await sealedUnder(key, inEvent("nick"), "c-1", "ada@example.com");
    await register(storage, key, { email, nick });
    await storage.deadLetterStore.add({
      ...letter,
      errorMessage: await sealedUnder(key, message, "c-1", "no ada@example.com"),
    });
    const warnings: unknown[] = [];
    const redactions: Redactions = {
      ...redactionsOver(storage, unwrapping(storage).wrapping),
      logger: { ...silentLogger, warn: (_, fields) => warnings.push(fields) },
    };
    const dedupeKey = redactionScrubKey("r-1");
    const { place } = scrubPlaces({ dedupeKey, personId: "c-1" })("values", 0);
    await settleRedaction({
      redactions,
      entry: {
        dedupeKey,
        command: {
          type: REDACTION_SCRUB_COMMAND,
          aggregateId: "c-1",
          payload: {
            personId: "c-1",
            position: 0,
            values: [
              await sealedUnder(key, { place }, "c-1", "ada@example.com"),
              await sealedUnder(key, { place }, "c-1", "the first of them again"),
            ],
            types: ["customer.CustomerRegistered"],
          } satisfies RedactionScrubPayload,
        },
        executeAt: at.toISOString(),
        schemaVersion: 1,
        context: startedBy("c", undefined),
        attempts: 0,
      },
      batchSize: 10,
    });
    const { events } = await storage.eventStore.load(stream);
    expect(events[0]?.payload).toMatchObject({ email, nick: { $personal: { redacted: true } } });
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      errorMessage: { $personal: { redacted: true } },
    });
    expect(warnings).toEqual([
      { redaction: dedupeKey, error: expect.any(SealedElsewhereError) },
      { eventId: "e-1", field: "email", error: expect.any(SealedElsewhereError) },
    ]);
  });

  it("refuses to redact a value sealed elsewhere when asked, and makes it unreadable when what asked comes from the ledger", async () => {
    const storage: Storage = await memory().createStorage();
    const key = (await keyed(storage, "c-1"))("c-1");
    const email = await sealedUnder(key, { place: ["event", "another"] }, "c-1", "copied");
    await register(storage, key, { email });
    const redactions = redactionsOver(storage, unwrapping(storage).wrapping);
    await expect(redactEmail(redactions)).rejects.toThrow(SealedElsewhereError);
    await redactIntended({
      redactions,
      personId: "c-1",
      targets: [{ ...stream, id: "e-1", type: "CustomerRegistered", fields: ["email"] }],
      identity: { id: "r-9", timestamp: at.toISOString() },
      context: startedBy("c", undefined),
      strict: false,
      record: true,
    });
    const { events } = await storage.eventStore.load(stream);
    expect(events[0]?.payload).toMatchObject({
      email: { $personal: { person: "c-1", redacted: true } },
    });
  });

  it("unwraps ahead of the transaction of a redaction's late scrub every key the person's scheduled commands and dead letters are sealed under: theirs of another category, and someone else's", async () => {
    const storage: Storage = await memory().createStorage();
    const keyOf = await keyed(storage, "c-1", "agent-1");
    const contact = await storage.personalKeys.add("c-1", "contact", await newStoredKey());
    await storage.scheduler.schedule({
      dedupeKey: "later",
      command: {
        type: "Call",
        aggregateId: "c-1",
        payload: {
          orderId: "o-1",
          phone: await sealedUnder(
            contact,
            inCommand("later", "Call")("phone"),
            "c-1",
            "+34 600",
            "contact",
          ),
        },
      },
      executeAt: at,
      scheduledAt: at,
      context: startedBy("c", undefined),
      persons: [{ person: "c-1", fingerprint: contact.fingerprint }],
    });
    await storage.deadLetterStore.add({
      ...letter,
      readPersons: ["agent-1"],
      errorMessage: await sealedUnder(
        keyOf("agent-1"),
        message,
        "agent-1",
        await sealedUnder(contact, message, "c-1", "no ada@example.com", "contact"),
      ),
    });
    const watched = unwrapping(storage);

    await settleRedaction({
      redactions: redactionsOver(watched.storage, watched.wrapping),
      entry: {
        dedupeKey: redactionScrubKey("r-1"),
        command: {
          type: REDACTION_SCRUB_COMMAND,
          aggregateId: "c-1",
          payload: {
            personId: "c-1",
            position: 0,
            values: [
              await sealedUnder(
                keyOf("c-1"),
                scrubPlaces({ dedupeKey: redactionScrubKey("r-1"), personId: "c-1" })("values", 0),
                "c-1",
                "ada@example.com",
              ),
            ],
            types: ["customer.CustomerRegistered"],
          } satisfies RedactionScrubPayload,
        },
        executeAt: at.toISOString(),
        schemaVersion: 1,
        context: startedBy("c", undefined),
        attempts: 0,
      },
      batchSize: 10,
    });

    expect(await storage.scheduler.get("later")).not.toBeNull();
    expect(await storage.deadLetterStore.get("l-1")).toMatchObject({
      errorMessage: { $personal: { person: "c-1", redacted: true } },
    });
    expect(watched.unwrapped).toEqual(["ahead", "ahead", "ahead"]);
  });
});
