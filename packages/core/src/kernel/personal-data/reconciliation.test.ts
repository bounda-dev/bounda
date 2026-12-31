import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import {
  type ForgetLedger,
  type ForgetLedgerEntry,
  LANDED_PER_MS,
  type LedgerRestriction,
  type ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { fenceError } from "../../adapter/storage/tenant-fence.ts";
import { pendingEvent, testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "../../config/defaults.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  CategoryAheadError,
  ForgetLedgerEntryAheadError,
  ForgetLedgerUnavailableError,
  ValidationError,
} from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type LogFields, type Logger, silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { RESTORE_COVERED, RESTORE_GENERATION, RESTORES_FOUND } from "../shared/restores.ts";
import {
  called,
  createRecordingLogger,
  NEVER_DUE,
  unrecordedCategories,
  withoutLedger,
} from "../test-support.ts";
import type { RecordAccess, RecordAccessArgs } from "./access.ts";
import { entryAgain } from "./applied-record.ts";
import { buildPersonalCategories, type PersonalCategories } from "./categories.ts";
import { untoldEntryId } from "./ended-moves.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { HOLD_MS } from "./hold.ts";
import {
  type ChangeBeforeLift,
  createForgetIntentions,
  type ForgetIntentions,
} from "./intention.ts";
import {
  landingLedger as formerLanding,
  keepRestoreFound,
  type Landing,
  landedRowIn,
  landedRowOf,
} from "./landing.ts";
import { appliesNow, type ReconciliationRules } from "./ledger-prune.ts";
import type { ReachesFunction, ValuePlacing } from "./placing.ts";
import {
  applyEntryAgain,
  coverageOf,
  createForgetLedgerReconciliation,
  dueKeysOf,
  FORGET_LEDGER_ATTEMPTS,
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_GRACE_MS,
  FORGET_LEDGER_HELD_UNTIL,
  FORGET_LEDGER_LANDED,
  FORGET_LEDGER_LAST_RUN,
  FORGET_LEDGER_RESTORED,
  type ForgetAgainEntry,
  forgetAgain,
  restrictedSince,
} from "./reconciliation.ts";
import { withdrawalOf } from "./redaction-withdrawal.ts";
import { type LiftRestrictionPayload, liftAnnounced, restrictAgain } from "./restriction.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";
import { createYetNamed } from "./yet-named.ts";

// Each error line as its message, marked when it carries no error.
const loggingErrors = (errors: unknown[]): Logger => ({
  ...silentLogger,
  error: (message: string, fields?: LogFields) => {
    errors.push(fields?.error instanceof Error ? message : `${message} (without its error)`);
  },
});

const NOW = new Date("2026-03-01T00:00:00.000Z");
const NO_CATEGORIES = buildPersonalCategories({ module: undefined, retention: null });
const EVERY = 5 * 60_000;

const keyed = async (storage: Storage, persons: readonly string[]): Promise<void> => {
  for (const person of persons) {
    await storage.transact((transaction) =>
      transaction.personalKeys.add(person, "default", {
        key: `key-${person}`,
        fingerprint: `f-${person}`,
        kid: null,
      }),
    );
  }
};

// A ledger holding `entries`, as the test adds to them, landed in the order given, whose reads by
// landing are recorded.
const recordingLedger = (entries: readonly ForgetLedgerEntry[]) => {
  const reads: ReadLandedForgetLedgerArgs[] = [];
  const inner = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
  const appended = async (): Promise<void> => {
    for (const each of entries) await inner.append([each]);
  };
  const ledger: ForgetLedger = {
    readMark: async () => [],
    raiseMark: async () => undefined,
    clear: async () => true,
    fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    append: async () => {},
    read: async (args) => {
      await appended();
      return inner.read(args);
    },
    readLanded: async (args) => {
      called(reads, args);
      await appended();
      return inner.readLanded(args);
    },
  };
  return { ledger, reads };
};

const setUp = async ({
  entries,
  persons = [],
  pageSize = 2,
  logger = silentLogger,
  forgotten,
  recordAccess,
  readsBeforeFailing = Number.POSITIVE_INFINITY,
  categories = NO_CATEGORIES,
  intentions = withoutLedger({ ids: createSequentialIdGenerator(), clock: createFixedClock(NOW) }),
  wrap = (storage) => storage,
}: {
  readonly entries: readonly ForgetLedgerEntry[];
  readonly persons?: readonly string[];
  readonly pageSize?: number;
  readonly logger?: Logger;
  readonly forgotten?: (personId: string) => void;
  readonly recordAccess?: RecordAccess;
  readonly readsBeforeFailing?: number;
  readonly categories?: PersonalCategories;
  readonly intentions?: ForgetIntentions;
  // What the reconciliation is given in place of the store.
  readonly wrap?: (storage: Storage) => Storage;
}) => {
  const storage = await memory().createStorage();
  await keyed(storage, persons);
  const recording = recordingLedger(entries);
  const { reads } = recording;
  const ledger: ForgetLedger = {
    ...recording.ledger,
    readLanded: async (args) => {
      if (reads.length >= readsBeforeFailing) throw new Error("ledger is down");
      return recording.ledger.readLanded(args);
    },
  };
  const reconciliation = createForgetLedgerReconciliation({
    recipients: NO_RECIPIENTS,
    intentions,
    retentionDue: NEVER_DUE,
    ledger,
    storage: wrap(storage),
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(NOW),
    logger,
    concurrencyRetries: 3,
    categories,
    batchSize: 10,
    reconcileEveryMs: EVERY,
    keepForMs: null,
    pageSize,
    ...(forgotten === undefined ? {} : { forgotten }),
    ...(recordAccess === undefined ? {} : { recordAccess }),
  });
  return { storage, reconciliation, reads };
};

// Three events of nobody's, positions 1 to 3.
const threeEvents = async (storage: Storage): Promise<void> => {
  for (let version = 1; version <= 3; version += 1) {
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: version - 1,
      events: [pendingEvent({ aggregateId: "o-1", version })],
    });
  }
};

const entry = (personId: string, eventId: string, forgottenAt: string): ForgetLedgerEntry => ({
  personId,
  eventId,
  forgottenAt,
  categories: null,
  reason: "requested",
});

// An entry written before its commit, which a younger than the grace may still be committing.
const intended = (personId: string, eventId: string, forgottenAt: string): ForgetLedgerEntry => ({
  ...entry(personId, eventId, forgottenAt),
  committed: false,
});

// A change of restrictions as written before changes named what they call off, lift or replace.
const written = (change: object): LedgerRestriction => change as LedgerRestriction;

// Minutes into the hour before `NOW`: every entry is past the grace a reconciliation gives.
const at = (minute: number): string =>
  new Date(NOW.getTime() - 60 * 60_000 + minute * 60_000).toISOString();

describe("the forget ledger's reconciliation", () => {
  it("reads every page of the ledger, and stops at the first short one", async () => {
    const persons = ["c-1", "c-2", "c-3", "c-4", "c-5"];
    const { reconciliation, reads, storage } = await setUp({
      entries: persons.map((person, index) => entry(person, `e-${index}`, at(index))),
      persons,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(5);
    expect(reads).toHaveLength(3);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    expect(reads[1]).toEqual({
      after: { landed: expect.any(Number), eventId: "e-1" },
      limit: 2,
    });
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(at(4)));
  });

  it("skips a redaction the ledger holds when it is given nothing to redact with", async () => {
    const { reconciliation, storage } = await setUp({
      entries: [
        {
          ...entry("c-1", "d-1", at(1)),
          redaction: {
            events: [
              { id: "e-1", aggregateType: "c", aggregateId: "c-1", type: "T", fields: ["f"] },
            ],
          },
        },
      ],
      persons: ["c-1"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await storage.eventStore.lastPosition()).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(at(1)));
  });

  it("reads a full last page once more, and finds it empty", async () => {
    const { reconciliation, reads } = await setUp({
      entries: [entry("c-1", "e-1", at(1)), entry("c-2", "e-2", at(2))],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reads).toHaveLength(2);
  });

  it("reads from the first entry while the cursor was never moved, however old the entry", async () => {
    const { reconciliation } = await setUp({
      entries: [entry("c-1", "e-1", "1969-07-20T20:17:00.000Z")],
      persons: ["c-1"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
  });

  it("leaves the cursor where it was for an entry whose time it cannot read", async () => {
    const { reconciliation, storage } = await setUp({
      entries: [entry("c-1", "e-1", "not a time")],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(0);
  });

  it("never moves the cursor back", async () => {
    const { reconciliation, storage } = await setUp({ entries: [entry("c-1", "e-1", at(1))] });
    const later = Date.parse(at(1)) + 60_000;
    await storage.checkpointStore.set(FORGET_LEDGER_CURSOR, later);
    await reconciliation.reconcile(NOW);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(later);
  });

  it("reads where the database stands once, while no entry it reads says where it was written", async () => {
    let stands = 0;
    const { reconciliation } = await setUp({
      entries: [entry("c-1", "e-1", at(1)), entry("c-2", "e-2", at(2)), entry("c-3", "e-3", at(3))],
      wrap: (storage) => ({
        ...storage,
        eventStore: {
          ...storage.eventStore,
          lastPosition: () => {
            stands += 1;
            return storage.eventStore.lastPosition();
          },
        },
      }),
    });
    await reconciliation.reconcile(NOW);
    await reconciliation.reconcile(NOW);
    expect(stands).toBe(1);
  });

  it("commits a restriction asked though it leaves another entry of the person's for being young, when that is no lift announced", async () => {
    const asked: ForgetLedgerEntry = {
      ...intended("c-1", "r-1", at(1)),
      restriction: {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: [],
          restrictions: [],
        },
      },
    };
    const { reconciliation, storage } = await setUp({
      entries: [asked, intended("c-1", "e-2", NOW.toISOString())],
      persons: ["c-1"],
    });
    await reconciliation.reconcile(NOW);
    expect((await storage.persons.restrictions("c-1")).map(({ ground }) => ground)).toEqual([
      "legal-claims",
    ]);
  });

  it("is not reconciled before its first reconciliation, nor due again until the period ends", async () => {
    const { reconciliation, reads } = await setUp({ entries: [] });
    expect(reconciliation.reconciled()).toBe(false);
    expect(reconciliation.nextDueAt()).toBeNull();
    expect(await reconciliation.sweep(NOW)).toBe(0);
    expect(reads).toEqual([]);
    await reconciliation.reconcile(NOW);
    expect(reconciliation.reconciled()).toBe(true);
    expect(reconciliation.nextDueAt()).toBeNull();
    expect(await reconciliation.sweep(new Date(NOW.getTime() + EVERY - 1))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(new Date(NOW.getTime() + EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
    expect(reconciliation.nextDueAt()).toBeNull();
  });

  it("tells a committed entry it applies again as undone only when written after the latest restore counted", async () => {
    for (const [covered, undone] of [
      [Date.parse(at(1)) - 1, 1],
      [Date.parse(at(1)), 0],
    ] as const) {
      const { reconciliation, storage } = await setUp({
        entries: [entry("c-1", "e-1", at(1))],
        persons: ["c-1"],
      });
      await storage.checkpointStore.set(RESTORE_COVERED, covered);
      expect(await reconciliation.reconcile(NOW)).toBe(1);
      expect(reconciliation.undone()).toBe(undone);
    }
  });

  it("says in a sweep how many persons it forgot", async () => {
    let failures = 1;
    const storage = await memory().createStorage();
    await keyed(storage, ["c-1"]);
    const inner = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    await inner.append([entry("c-1", "e-1", at(0))]);
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: {
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async () => {},
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("down");
          }
          return inner.readLanded(args);
        },
      },
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: silentLogger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
      pageSize: 10,
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: new Error("down") });
    const due = reconciliation.nextDueAt() as Date;
    expect(await reconciliation.sweep(due)).toBe(1);
  });

  it("waits for newer code it met with a warning, spending no attempt, and reconciles once its hold ends", async () => {
    const storage = await memory().createStorage();
    const ahead = new CategoryAheadError("profile");
    let reads = 0;
    const { logger, entries } = createRecordingLogger("omit");
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: {
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async () => {},
        read: async () => [],
        readLanded: async () => {
          reads += 1;
          if (reads === 1) throw ahead;
          return [];
        },
      },
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: ahead });
    expect(entries).toEqual([
      {
        level: "warn",
        message:
          "forget ledger's reconciliation waits for code that knows what newer code wrote; persons a restored backup brought back are not forgotten yet",
        fields: { errorName: "CategoryAheadError", errorCode: "SCHEMA_AHEAD" },
      },
    ]);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_ATTEMPTS)).toBe(0);
    expect(reconciliation.nextDueAt()).toEqual(new Date(NOW.getTime() + HOLD_MS));
    expect(await reconciliation.sweep(new Date(NOW.getTime() + HOLD_MS))).toBe(0);
    expect(reads).toBe(2);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL)).toBe(0);
  });

  it("keeps its own hold when the store cannot keep it, and logs it", async () => {
    const storage = await memory().createStorage();
    const holdRows = new Set([FORGET_LEDGER_HELD_UNTIL, FORGET_LEDGER_ATTEMPTS]);
    const refuse = (name: string): void => {
      if (holdRows.has(name)) throw new Error("read-only");
    };
    const checkpoints: CheckpointStore = {
      ...storage.checkpointStore,
      get: async (name) => {
        refuse(name);
        return storage.checkpointStore.get(name);
      },
      set: async (name, value) => {
        refuse(name);
        return storage.checkpointStore.set(name, value);
      },
    };
    const errors: unknown[] = [];
    let reads = 0;
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: {
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async () => {},
        read: async () => [],
        readLanded: async () => {
          reads += 1;
          throw new Error("down");
        },
      },
      storage: { ...storage, checkpointStore: checkpoints },
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: loggingErrors(errors),
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: new Error("down") });
    expect(errors).toEqual([
      "forget ledger could not be reconciled; persons a restored backup brought back are not forgotten yet",
      "forget ledger's reconciliation could not be held",
    ]);
    expect(reconciliation.nextDueAt()).toEqual(new Date(NOW.getTime() + HOLD_MS));
    expect(await reconciliation.sweep(new Date(NOW.getTime() + HOLD_MS - 1))).toBe(0);
    expect(reads).toBe(1);
    const due = new Date(NOW.getTime() + HOLD_MS);
    expect(await reconciliation.sweep(due)).toBe(0);
    expect(reads).toBe(2);
    expect(reconciliation.nextDueAt()).toEqual(new Date(due.getTime() + 2 * HOLD_MS));
  });

  it("writes no hold when it succeeds with none, and clears one another instance left", async () => {
    const storage = await memory().createStorage();
    const written: string[] = [];
    let removable = true;
    const checkpoints: CheckpointStore = {
      ...storage.checkpointStore,
      set: async (name, value) => {
        written.push(`set ${name}`);
        return storage.checkpointStore.set(name, value);
      },
      remove: async (name) => {
        written.push(`remove ${name}`);
        if (!removable) throw new Error("read-only");
        return storage.checkpointStore.remove(name);
      },
    };
    const errors: unknown[] = [];
    const create = () =>
      createForgetLedgerReconciliation({
        recipients: NO_RECIPIENTS,
        intentions: withoutLedger({
          ids: createSequentialIdGenerator(),
          clock: createFixedClock(NOW),
        }),
        retentionDue: NEVER_DUE,
        ledger: recordingLedger([]).ledger,
        storage: { ...storage, checkpointStore: checkpoints },
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
        logger: loggingErrors(errors),
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        batchSize: 10,
        reconcileEveryMs: EVERY,
        keepForMs: null,
      });
    expect(await create().reconcile(NOW)).toBe(0);
    expect(written).toEqual([]);
    await storage.checkpointStore.set(FORGET_LEDGER_ATTEMPTS, 3);
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + HOLD_MS);
    removable = false;
    expect(await create().reconcile(NOW)).toBe(0);
    expect(errors).toEqual(["forget ledger's reconciliation hold could not be cleared"]);
    removable = true;
    expect(await create().reconcile(NOW)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_ATTEMPTS)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL)).toBe(0);
  });

  it("reads the hold on a pass an entry's grace calls for once, after the cursor, only to clear it", async () => {
    const young = new Date(NOW.getTime() - 1).toISOString();
    const storage = await memory().createStorage();
    await keyed(storage, ["c-1"]);
    const asked: string[] = [];
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: recordingLedger([intended("c-1", "e-1", young)]).ledger,
      storage: {
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          get: async (name) => {
            asked.push(name);
            return storage.checkpointStore.get(name);
          },
        },
      },
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: silentLogger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
    });
    await reconciliation.reconcile(NOW);
    asked.length = 0;
    expect(await reconciliation.sweep(new Date(Date.parse(young) + FORGET_LEDGER_GRACE_MS))).toBe(
      1,
    );
    expect(asked.filter((name) => name === FORGET_LEDGER_HELD_UNTIL)).toHaveLength(1);
    expect(asked.indexOf(FORGET_LEDGER_HELD_UNTIL)).toBeGreaterThan(
      asked.indexOf(FORGET_LEDGER_CURSOR),
    );
  });

  it("clears a hold left with its end alone, and tells whom it forgot again", async () => {
    const storage = await memory().createStorage();
    await keyed(storage, ["c-1"]);
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + 60_000);
    const told: string[] = [];
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: recordingLedger([entry("c-1", "e-1", at(0))]).ledger,
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: silentLogger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
      forgotten: (personId) => told.push(personId),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(told).toEqual(["c-1"]);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL)).toBe(0);
    // Its attempts alone, too.
    await storage.checkpointStore.set(FORGET_LEDGER_ATTEMPTS, 3);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_ATTEMPTS)).toBe(0);
  });

  it("records once a pass that applied entries, by kind, naming no one, and none that applied nothing", async () => {
    const accesses: unknown[] = [];
    const recordAccess: RecordAccess = async (access) => {
      accesses.push(access);
    };
    const { reconciliation } = await setUp({
      entries: [entry("c-1", "e-1", at(0)), { ...entry("c-2", "e-2", at(1)), committed: false }],
      persons: ["c-1", "c-2"],
      recordAccess,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(accesses).toEqual([
      {
        operation: "reconciliation",
        detail: { forgettings: 2, restrictions: 0, redactions: 0, disclosures: 0, intended: 1 },
        actor: undefined,
        persons: [],
        personCount: 2,
        outcome: "ok",
        error: undefined,
      },
    ]);
  });

  it("commits and records once a restriction asked that a record of an application by hand names too", async () => {
    const accesses: unknown[] = [];
    const asked: ForgetLedgerEntry = {
      ...intended("c-1", "r-1", at(0)),
      restriction: {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: [],
          restrictions: [],
        },
      },
    };
    const { reconciliation, storage } = await setUp({
      entries: [
        asked,
        {
          ...asked,
          eventId: "record-1",
          forgottenAt: at(1),
          appliedAgain: { eventId: asked.eventId, forgottenAt: asked.forgottenAt },
        },
      ],
      persons: ["c-1"],
      recordAccess: async (access) => {
        accesses.push(access);
      },
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: at(0), by: "r-1" },
    ]);
    expect(accesses).toMatchObject([
      {
        detail: { forgettings: 0, restrictions: 1, redactions: 0, disclosures: 0, intended: 1 },
        personCount: 1,
        outcome: "ok",
      },
    ]);
  });

  it("records a pass that failed once it applied some as failed, with what it applied by then", async () => {
    const accesses: { readonly outcome: string; readonly detail: unknown }[] = [];
    const { reconciliation } = await setUp({
      entries: [entry("c-1", "e-1", at(0)), entry("c-2", "e-2", at(1))],
      persons: ["c-1", "c-2"],
      pageSize: 1,
      readsBeforeFailing: 1,
      recordAccess: async (access) => {
        accesses.push(access);
      },
    });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: new Error("ledger is down") });
    expect(accesses).toMatchObject([
      {
        outcome: "failed",
        error: new Error("ledger is down"),
        personCount: 1,
        detail: { forgettings: 1, intended: 0 },
      },
    ]);
  });

  it("records nothing of a pass that failed before it applied any, and goes on when the record fails", async () => {
    const failed = await setUp({
      entries: [entry("c-1", "e-1", at(0))],
      persons: ["c-1"],
      readsBeforeFailing: 0,
      recordAccess: async () => {
        throw new Error("never recorded");
      },
    });
    expect(await failed.reconciliation.reconcile(NOW)).toEqual({
      failed: new Error("ledger is down"),
    });
    const unrecorded = await setUp({
      entries: [entry("c-1", "e-1", at(0))],
      persons: ["c-1"],
      recordAccess: async () => {
        throw new Error("audit sink down");
      },
    });
    expect(await unrecorded.reconciliation.reconcile(NOW)).toBe(1);
  });

  it("warns only when it forgot someone", async () => {
    const warnings: unknown[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => warnings.push(message) };
    const { reconciliation } = await setUp({ entries: [entry("c-1", "e-1", at(0))], logger });
    await reconciliation.reconcile(NOW);
    expect(warnings).toEqual([]);
  });
});

// A ledger read by landing, the memory one, its reads recorded, and what a test appends to it.
const landingLedger = async () => {
  const reads: ReadLandedForgetLedgerArgs[] = [];
  const inner = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  const ledger: ForgetLedger = {
    ...inner,
    readLanded: async (args) => {
      called(reads, args);
      return (inner.readLanded as NonNullable<ForgetLedger["readLanded"]>).call(inner, args);
    },
  };
  return {
    ledger,
    reads,
    append: (entries: readonly ForgetLedgerEntry[]) => inner.append(entries),
  };
};

const reconcilingOn = async (
  ledger: ForgetLedger,
  persons: readonly string[],
  {
    landing,
    logger = silentLogger,
    wrap = (storage) => storage,
    held,
    placing,
    categories = NO_CATEGORIES,
    keepForMs = null,
  }: {
    readonly landing?: Landing;
    // The database another instance left, in place of a new one.
    readonly held?: Storage;
    readonly placing?: ValuePlacing;
    readonly categories?: typeof NO_CATEGORIES;
    readonly keepForMs?: number | null;
    readonly logger?: Logger;
    // What the reconciliation is given in place of the store.
    readonly wrap?: (storage: Storage) => Storage;
  } = {},
) => {
  const storage = held ?? (await memory().createStorage());
  await keyed(storage, persons);
  const clock = createFixedClock(NOW);
  return {
    storage,
    reconciliation: createForgetLedgerReconciliation({
      ...(landing === undefined ? {} : { landing }),
      recipients: NO_RECIPIENTS,
      intentions: {
        ...withoutLedger({ ids: createSequentialIdGenerator(), clock }),
        ...(placing !== undefined && { placing: () => placing }),
        ...(keepForMs !== null && { record: (entry: ForgetLedgerEntry) => ledger.append([entry]) }),
      },
      retentionDue: NEVER_DUE,
      ledger,
      storage: wrap(storage),
      ids: createSequentialIdGenerator(),
      clock,
      logger,
      concurrencyRetries: 3,
      categories,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs,
      pageSize: 2,
    }),
  };
};

// Where the database reads the store from, as the test says: the row of the store's value.
const landingAt = (store: number): Landing => ({ row: async () => landedRowOf(store) });

describe("the forget ledger's reconciliation, by landing", () => {
  it("reads a store it never read from the first, however far it read the store a ledger left", async () => {
    const { ledger, reads, append } = await landingLedger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1"]);
    // Read far in the store before, a clock an hour ahead.
    const ahead = (Date.now() + 3_600_000) * LANDED_PER_MS;
    await storage.checkpointStore.set(FORGET_LEDGER_LANDED, ahead);
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    const [read] = (await ledger.readLanded?.({ limit: 1 })) ?? [];
    expect(await storage.checkpointStore.get((await landedRowIn(ledger)) ?? "")).toBe(read?.landed);
    // The highest landing read stays.
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(ahead);
  });

  it("reads a store that refuses a mark from the first every time, and keeps nothing of where", async () => {
    const { ledger, reads, append } = await landingLedger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-2"], {
      landing: { row: async () => null },
    });
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    await append([entry("c-2", "e-2", at(2))]);
    reads.length = 0;
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    expect(await storage.checkpointStore.get(null as unknown as string)).toBe(0);
    expect(await storage.checkpointStore.get("null")).toBe(0);
  });

  it("reads the store from the start after a restore found, whose copy a run under way may have moved the row of, and past it again then", async () => {
    const { ledger, reads, append } = await landingLedger();
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { landing: landingAt(5) });
    await append([entry("c-1", "e-1", at(1))]);
    await reconciliation.reconcile(NOW);
    const [first] = (await ledger.readLanded?.({ limit: 1 })) ?? [];
    await reconciliation.restored(true);
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(reads[0]).toEqual({ after: { landed: first?.landed, eventId: "" }, limit: 2 });
  });

  it("forgets again whom a restore brought back while a run read, though that run moved the copy's row past their entry", async () => {
    const { ledger, append } = await landingLedger();
    await append([entry("c-1", "e-1", at(1)), entry("c-2", "e-2", at(2))]);
    const before = await reconcilingOn(ledger, ["c-1", "c-2"]);
    expect(await before.reconciliation.reconcile(NOW)).toBe(2);
    const moved = await before.storage.checkpointStore.get(FORGET_LEDGER_LANDED);
    // The copy, which holds both again, once the run wrote into it.
    const copy = await reconcilingOn(ledger, ["c-1", "c-2"]);
    await copy.storage.checkpointStore.set(FORGET_LEDGER_LANDED, moved);
    copy.reconciliation.outdated();
    expect(await copy.reconciliation.reconcile(NOW)).toBe(2);
    expect(copy.reconciliation.behindRestore()).toBe(false);
    expect(await copy.storage.checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(moved);
  });

  it("reconciles a frozen tenant that holds all the ledger tells, and reads the ledger whole again once it thaws", async () => {
    const { ledger, reads, append } = await landingLedger();
    await append([entry("c-1", "e-1", at(1))]);
    let frozen = false;
    const taking = async <Result>(write: () => Promise<Result>): Promise<Result> => {
      if (frozen) throw fenceError({ state: "frozen", tenant: DEFAULT_TENANT, since: at(0) });
      return write();
    };
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], {
      wrap: (storage) => ({
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          remove: (name) => taking(() => storage.checkpointStore.remove(name)),
          compareAndSet: (name, expected, position) =>
            taking(() => storage.checkpointStore.compareAndSet(name, expected, position)),
        },
      }),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    frozen = true;
    reconciliation.outdated();
    const wholes: boolean[] = [];
    for (const thawing of [false, true, false]) {
      if (thawing) frozen = false;
      reads.length = 0;
      expect(await reconciliation.reconcile(NOW)).toBe(0);
      expect(reconciliation.behindRestore()).toBe(false);
      wholes.push(reads[0]?.after === undefined);
    }
    expect(wholes).toEqual([true, true, false]);
  });

  it("takes the restore it read of alone: one another instance keeps while it runs waits still", async () => {
    const { ledger, append } = await landingLedger();
    await append([entry("c-1", "e-1", at(1))]);
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1"]);
    const clock = createFixedClock(new Date(NOW));
    const waits = () => storage.checkpointStore.get(FORGET_LEDGER_RESTORED);
    reconciliation.outdated();
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await waits()).toBe(0);
    const first = await keepRestoreFound(storage.checkpointStore, clock);
    reconciliation.outdated();
    const read = ledger.readLanded.bind(ledger);
    let second = 0;
    ledger.readLanded = async (args) => {
      second ||= await keepRestoreFound(storage.checkpointStore, clock);
      return read(args);
    };
    await reconciliation.reconcile(NOW);
    expect(second).toBeGreaterThan(first);
    expect(await waits()).toBe(second);
  });

  it("reads an entry that lands after the cursor passed its time, however old, from where the last write it read landed", async () => {
    const { ledger, reads, append } = await landingLedger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-2", "c-3"]);
    await append([entry("c-1", "e-1", at(50)), entry("c-2", "e-2", at(55))]);
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    // From the first while the cursor never moved.
    expect(reads[0]).toStrictEqual({ limit: 2 });
    const cursor = await storage.checkpointStore.get(FORGET_LEDGER_LANDED);
    expect(cursor).toBeGreaterThan(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(at(55)));
    // Older by far than the last entry read: a day before it.
    const old = new Date(Date.parse(at(55)) - 24 * 60 * 60_000).toISOString();
    await append([entry("c-3", "e-3", old)]);
    reads.length = 0;
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toEqual({ after: { landed: cursor, eventId: "" }, limit: 2 });
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LANDED)).toBeGreaterThan(cursor);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(at(55)));
  });

  it("keeps the cursor where the first young intention it leaves landed, and reads it again once it comes of age", async () => {
    const { ledger, append } = await landingLedger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-2", "c-3", "c-4"]);
    const young = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 2).toISOString();
    const younger = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 1).toISOString();
    await append([entry("c-1", "e-1", at(0))]);
    await append([intended("c-2", "e-2", young)]);
    await append([intended("c-3", "e-3", younger)]);
    await append([entry("c-4", "e-4", at(1))]);
    const landed = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    // The store's cursor stays at the young intention; the database read past it all the same.
    const row = (await landedRowIn(ledger)) ?? "";
    expect(await storage.checkpointStore.get(row)).toBe(landed[1]?.landed);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(landed[3]?.landed);
    // Due once the youngest by time comes of age, whichever landed first.
    expect(reconciliation.nextDueAt()).toEqual(
      new Date(Date.parse(young) + FORGET_LEDGER_GRACE_MS),
    );
    expect(await reconciliation.sweep(new Date(Date.parse(young) + FORGET_LEDGER_GRACE_MS))).toBe(
      2,
    );
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-3", "default")).toBeNull();
    expect(await storage.checkpointStore.get(row)).toBe(landed[3]?.landed);
  });

  it("writes no row a pass leaves where it stands", async () => {
    const { ledger, append } = await landingLedger();
    let moves = 0;
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], {
      wrap: (storage) => ({
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          compareAndSet: (name, expected, value) => {
            moves += 1;
            return storage.checkpointStore.compareAndSet(name, expected, value);
          },
        },
      }),
    });
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    const moved = moves;
    expect(moved).toBeGreaterThan(0);
    // The same entry again, at the same time: every row stands where it would move it.
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(moves).toBe(moved);
  });

  it("keeps the cursor where an entry only newer code knows landed, and waits for it on every read after", async () => {
    const { ledger, append } = await landingLedger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-3"]);
    const newer = { ...entry("c-2", "e-2", at(1)), consent: { purpose: "marketing" } };
    await append([entry("c-1", "e-1", at(0))]);
    await append([newer]);
    await append([entry("c-3", "e-3", at(2))]);
    const landed = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    const row = (await landedRowIn(ledger)) ?? "";
    expect(await storage.checkpointStore.get(row)).toBe(landed[1]?.landed);
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });
  });

  it("settles once it read the ledger through and left no redaction for being young, though it left a forgetting", async () => {
    const young = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 1).toISOString();
    const forgetting = await setUp({ entries: [intended("c-1", "e-1", young)], persons: ["c-1"] });
    expect(await forgetting.reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(true);
    expect(await forgetting.storage.personalKeys.get("c-1", "default")).not.toBeNull();
    const redaction = {
      ...intended("c-1", "d-1", young),
      redaction: {
        events: [{ id: "e-1", aggregateType: "c", aggregateId: "c-1", type: "T", fields: ["f"] }],
      },
    };
    const redacting = await setUp({ entries: [redaction], persons: ["c-1"] });
    expect(await redacting.reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(false);
    const failing = await setUp({ entries: [], readsBeforeFailing: 0 });
    expect(await failing.reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(false);
  });

  it("settles at once after a run past the time asked that read the ledger through and left nothing young or waiting, and reconciles again otherwise", async () => {
    const { reconciliation, reads } = await setUp({ entries: [] });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    const read = reads.length;
    expect(await reconciliation.settle(NOW, NOW.getTime() - 1)).toBe(true);
    expect(reads.length).toBe(read);
    expect(await reconciliation.settle(NOW, NOW.getTime())).toBe(true);
    expect(reads.length).toBeGreaterThan(read);
    // A copy restored may hold again what an instance of other code left.
    await reconciliation.restored(false);
    const restored = reads.length;
    expect(await reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(true);
    expect(reads.length).toBeGreaterThan(restored);

    const young = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 1).toISOString();
    const redacting = await setUp({
      entries: [
        {
          ...intended("c-1", "d-1", young),
          redaction: {
            events: [
              { id: "e-1", aggregateType: "c", aggregateId: "c-1", type: "T", fields: ["f"] },
            ],
          },
        },
      ],
      persons: ["c-1"],
    });
    expect(await redacting.reconciliation.reconcile(NOW)).toBe(0);
    const redactingRead = redacting.reads.length;
    expect(await redacting.reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(false);
    expect(redacting.reads.length).toBeGreaterThan(redactingRead);

    const waiting = await setUp({
      entries: [{ ...entry("c-1", "e-1", at(1)), categories: ["health"] }],
      persons: ["c-1"],
    });
    await waiting.reconciliation.reconcile(NOW);
    const waitingRead = waiting.reads.length;
    expect(await waiting.reconciliation.settle(NOW, Number.NEGATIVE_INFINITY)).toBe(true);
    expect(waiting.reads.length).toBeGreaterThan(waitingRead);
  });

  it("reads every page past the last landing of the one before, whatever the order of the event ids", async () => {
    const { ledger, reads, append } = await landingLedger();
    const persons = ["c-1", "c-2", "c-3", "c-4", "c-5"];
    const { reconciliation } = await reconcilingOn(ledger, persons);
    for (const [index, person] of persons.entries()) {
      await append([entry(person, `e-${9 - index}`, at(index))]);
    }
    expect(await reconciliation.reconcile(NOW)).toBe(5);
    const landed = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    expect(reads.slice(0, 3)).toEqual([
      { limit: 2 },
      { after: { landed: landed[1]?.landed, eventId: "e-8" }, limit: 2 },
      { after: { landed: landed[3]?.landed, eventId: "e-6" }, limit: 2 },
    ]);
  });
});

describe("the forget ledger's reconciliation, for what the code marks since it last read it", () => {
  const placing: ValuePlacing = {
    reaches: async () => false,
    renamed: async ({ origins }) => origins,
    yetNamed: createYetNamed(null),
    now: async () => {},
    bring: async () => {},
    unwrap: async () => {},
    marks: "newer",
    asOf: async () => ({ keys: [], own: [], ended: [], kept: [], committed: () => {} }),
  };

  // A database that read the entries, restored so many times, under an instance of newer code.
  const readBefore = async (entries: readonly ForgetLedgerEntry[], restores: number) => {
    const { ledger, reads, append } = await landingLedger();
    const { storage, reconciliation } = await reconcilingOn(ledger, []);
    await append(entries);
    await reconciliation.reconcile(NOW);
    const row = (await landedRowIn(ledger)) ?? "";
    const last = (await ledger.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await storage.checkpointStore.set(row, last);
    await storage.checkpointStore.set(RESTORES_FOUND, restores);
    reads.length = 0;
    return { ledger, reads, storage, row, last };
  };

  it("reads a copy restored from the first again, once, telling no restore by what it had read", async () => {
    const entries = ["c-1", "c-2", "c-3"].map((person, index) =>
      entry(person, `e-${index}`, at(index)),
    );
    const { ledger, reads, storage, row, last } = await readBefore(entries, 1);
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { held: storage, placing });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    // The last alone tells it: the row stands at it, so every start reads it again.
    expect(reconciliation.undone()).toBe(1);
    expect(await storage.checkpointStore.get(row)).toBe(last);
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(reads[0]?.after?.landed).toBe(last);
  });

  it("reads on from where it was in a database never restored", async () => {
    const { ledger, reads, storage, last } = await readBefore(
      [entry("c-1", "e-1", at(1)), entry("c-2", "e-2", at(2))],
      0,
    );
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { held: storage, placing });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reads[0]?.after?.landed).toBe(last);
  });

  it("reads again later what it left as it read from the first", async () => {
    const { ledger, storage } = await readBefore(
      [intended("c-1", "e-1", NOW.toISOString()), entry("c-2", "e-2", at(2))],
      1,
    );
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { held: storage, placing });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    const later = new Date(NOW.getTime() + 2 * FORGET_LEDGER_GRACE_MS);
    expect(await reconciliation.reconcile(later)).toBe(1);
  });

  it("leaves where it reads from as it was when a pass fails, and the next reads as it did", async () => {
    const entries = ["c-1", "c-2", "c-3"].map((person, index) =>
      entry(person, `e-${index}`, at(index)),
    );
    const { ledger, reads, storage, row, last } = await readBefore(entries, 1);
    let fails = true;
    const failing: ForgetLedger = {
      ...ledger,
      readLanded: async (args) => {
        if (fails && args.after !== undefined) throw new Error("cannot read");
        return (await ledger.readLanded?.(args)) ?? [];
      },
    };
    const { reconciliation } = await reconcilingOn(failing, ["c-3"], { held: storage, placing });
    expect(await reconciliation.reconcile(NOW)).toStrictEqual({ failed: expect.anything() });
    expect(await storage.checkpointStore.get(row)).toBe(last);
    fails = false;
    reads.length = 0;
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    expect(reconciliation.undone()).toBe(1);
  });

  it("leaves waiting none it had read for naming a category dropped since, and forgets nothing for one that names no other", async () => {
    const { ledger, storage } = await readBefore(
      [
        { ...entry("c-1", "e-1", at(1)), categories: ["default", "dropped"] },
        { ...entry("c-3", "e-3", at(1)), categories: ["dropped"] },
        entry("c-2", "e-2", at(2)),
      ],
      1,
    );
    const { reconciliation } = await reconcilingOn(ledger, ["c-1", "c-3"], {
      held: storage,
      placing,
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await reconciliation.status()).toMatchObject({ reconciled: true, waiting: 0 });
    const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(events.map(({ id }) => id)).toStrictEqual(["e-1"]);
  });

  it("carries one it had read and could not apply yet, unless it names a category dropped since", async () => {
    const { ledger, storage } = await readBefore(
      [
        entry("c-1", "e-1", at(1)),
        { ...entry("c-2", "e-2", at(2)), categories: ["default", "dropped"] },
        entry("c-3", "e-3", at(3)),
        entry("c-4", "e-4", at(4)),
      ],
      1,
    );
    const { reconciliation } = await reconcilingOn(ledger, ["c-1", "c-2", "c-3"], {
      held: storage,
      placing,
      keepForMs: 4 * EVERY,
      wrap: (stores) => ({
        ...stores,
        transact: async () => {
          throw new CategoryAheadError("profile");
        },
      }),
    });
    const later = new Date(NOW.getTime() + 4 * EVERY);
    expect(await reconciliation.reconcile(later)).toEqual({ failed: expect.anything() });
    const carried = (await ledger.read({ limit: 20 })).slice(4);
    expect(carried.map(({ personId }) => personId)).toStrictEqual(["c-1", "c-3", "c-4"]);
  });

  it("tells no restore by one it had read and commits ahead of its turn", async () => {
    // The one asked for first landed two pages after the other.
    const entries = [
      entry("c-1", "e-late", at(9)),
      entry("c-2", "e-2", at(2)),
      entry("c-3", "e-3", at(3)),
      { ...entry("c-1", "e-first", at(1)), fingerprints: ["f-c-1"] },
      entry("c-4", "e-4", at(4)),
    ];
    const { ledger, storage } = await readBefore(entries, 1);
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { held: storage, placing });
    expect(await reconciliation.reconcile(NOW)).toBeGreaterThan(0);
    expect(reconciliation.undone()).toBe(1);
  });

  it("tells a restore by one it commits ahead of its turn though the pass stops before it", async () => {
    const { ledger, storage, row } = await readBefore(
      [
        entry("c-1", "e-late", at(9)),
        entry("c-2", "e-2", at(2)),
        { ...entry("c-1", "e-first", at(1)), fingerprints: ["f-c-1"] },
        entry("c-3", "e-3", at(3)),
      ],
      1,
    );
    const second = (await ledger.readLanded?.({ limit: 2 }))?.at(-1)?.landed ?? 0;
    await storage.checkpointStore.set(row, second);
    let fails = true;
    const failing: ForgetLedger = {
      ...ledger,
      readLanded: async (args) => {
        if (fails && args.after !== undefined) throw new Error("cannot read");
        return (await ledger.readLanded?.(args)) ?? [];
      },
    };
    const { reconciliation } = await reconcilingOn(failing, ["c-1"], { held: storage, placing });
    await reconciliation.reconcile(NOW);
    // By the one committed ahead, which the next pass finds held, and by the one the row stands at.
    expect(reconciliation.undone()).toBe(2);
    fails = false;
    await reconciliation.reconcile(NOW);
    // Once more by the last, which nobody holds.
    expect(reconciliation.undone()).toBe(3);
  });

  it("commits in the order asked one it had read that names a category dropped since", async () => {
    const { ledger, storage } = await readBefore(
      [
        entry("c-1", "e-late", at(9)),
        {
          ...entry("c-1", "e-first", at(1)),
          categories: ["default", "dropped"],
          fingerprints: ["f-c-1"],
        },
        entry("c-2", "e-2", at(2)),
      ],
      1,
    );
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { held: storage, placing });
    await reconciliation.reconcile(NOW);
    const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(events.map(({ id }) => id)).toStrictEqual(["e-first"]);
  });
});

describe("the forget ledger's periodic reconciliation", () => {
  const periodic = async ({
    checkpoints = (store: CheckpointStore) => store,
    prune,
    keepForMs = null,
    logger = silentLogger,
    failures = 0,
    entries = [],
  }: {
    readonly checkpoints?: (store: CheckpointStore) => CheckpointStore;
    readonly prune?: ForgetLedger["prune"];
    readonly keepForMs?: number | null;
    readonly logger?: Logger;
    readonly failures?: number;
    readonly entries?: readonly ForgetLedgerEntry[];
  } = {}) => {
    const storage = await memory().createStorage();
    const { ledger, reads } = recordingLedger(entries);
    const accesses: RecordAccessArgs<"pruneForgetLedger">[] = [];
    const hook = { fails: false };
    let left = failures;
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: {
        ...ledger,
        readLanded: async (args) => {
          if (left > 0) {
            left -= 1;
            reads.push(args);
            throw new Error("down");
          }
          return ledger.readLanded(args);
        },
        ...(prune === undefined ? {} : { prune }),
      },
      storage: { ...storage, checkpointStore: checkpoints(storage.checkpointStore) },
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs,
      recordAccess: async (args) => {
        if (hook.fails) throw new Error("sink down");
        accesses.push(args as unknown as RecordAccessArgs<"pruneForgetLedger">);
      },
    });
    const fail = (times: number): void => {
      left = times;
    };
    return { storage, reconciliation, reads, fail, accesses, hook };
  };

  const later = (milliseconds: number): Date => new Date(NOW.getTime() + milliseconds);

  it("keeps when it last reconciled, and leaves the period to whichever instance took it last", async () => {
    const { storage, reconciliation, reads } = await periodic();
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LAST_RUN)).toBe(NOW.getTime());
    // Another instance took the period since.
    await storage.checkpointStore.set(FORGET_LEDGER_LAST_RUN, NOW.getTime() + 1_000);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(EVERY + 999))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(EVERY + 1_000))).toBe(0);
    expect(reads).toHaveLength(2);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LAST_RUN)).toBe(
      NOW.getTime() + EVERY + 1_000,
    );
  });

  it("takes a period whose last run a clock ahead wrote more than a round from now", async () => {
    const { storage, reconciliation, reads } = await periodic();
    await reconciliation.reconcile(NOW);
    await storage.checkpointStore.set(FORGET_LEDGER_LAST_RUN, NOW.getTime() + 2 * EVERY + 1);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LAST_RUN)).toBe(NOW.getTime() + EVERY);
    await storage.checkpointStore.set(FORGET_LEDGER_LAST_RUN, NOW.getTime() + 3 * EVERY);
    expect(await reconciliation.sweep(later(2 * EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
  });

  it("reconciles at once when a restore took the last run back", async () => {
    const { storage, reconciliation, reads } = await periodic();
    await reconciliation.reconcile(NOW);
    await storage.checkpointStore.set(FORGET_LEDGER_LAST_RUN, NOW.getTime() - EVERY);
    expect(await reconciliation.sweep(later(EVERY - 1))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
  });

  it("leaves the period to the instance that moved the row first", async () => {
    const { reconciliation, reads } = await periodic({
      checkpoints: (store) => ({
        ...store,
        compareAndSet: async (name, expected, position) =>
          name === FORGET_LEDGER_LAST_RUN && position === NOW.getTime() + EVERY
            ? false
            : store.compareAndSet(name, expected, position),
      }),
    });
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(2 * EVERY - 1))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(2 * EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
  });

  it("reconciles when the store cannot say whether another instance did", async () => {
    let readable = true;
    const { reconciliation, reads } = await periodic({
      checkpoints: (store) => ({
        ...store,
        get: async (name) => {
          if (!readable && name === FORGET_LEDGER_LAST_RUN) throw new Error("read-only");
          return store.get(name);
        },
      }),
    });
    await reconciliation.reconcile(NOW);
    readable = false;
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(2);
    readable = true;
    const writes = await periodic({
      checkpoints: (store) => ({
        ...store,
        compareAndSet: async (name, expected, position) => {
          if (name === FORGET_LEDGER_LAST_RUN && position === NOW.getTime() + EVERY) {
            throw new Error("read-only");
          }
          return store.compareAndSet(name, expected, position);
        },
      }),
    });
    await writes.reconciliation.reconcile(NOW);
    expect(await writes.reconciliation.sweep(later(EVERY))).toBe(0);
    expect(writes.reads).toHaveLength(2);
  });

  it("logs a last run it cannot keep, and stays reconciled", async () => {
    const errors: unknown[] = [];
    const { reconciliation } = await periodic({
      checkpoints: (store) => ({
        ...store,
        compareAndSet: async (name, expected, position) => {
          if (name === FORGET_LEDGER_LAST_RUN) throw new Error("read-only");
          return store.compareAndSet(name, expected, position);
        },
      }),
      logger: loggingErrors(errors),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(errors).toEqual(["forget ledger's last reconciliation could not be kept"]);
    expect(reconciliation.reconciled()).toBe(true);
  });

  it("waits for a failure's hold, of any instance, before the period", async () => {
    const { storage, reconciliation, reads } = await periodic();
    await reconciliation.reconcile(NOW);
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + EVERY + 1_000);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(reads).toHaveLength(1);
    expect(await reconciliation.sweep(later(EVERY + 1_000))).toBe(0);
    expect(reads).toHaveLength(2);
  });

  it("prunes the entries past keepFor after a periodic reconciliation, never after a start or a failure", async () => {
    const pruned: string[] = [];
    const prune: ForgetLedger["prune"] = async ({ before }) => {
      pruned.push(before);
      return 0;
    };
    const { reconciliation } = await periodic({ prune, keepForMs: 60_000, failures: 1 });
    expect(await reconciliation.reconcile(NOW)).toEqual({ failed: new Error("down") });
    await reconciliation.reconcile(NOW);
    expect(pruned).toEqual([]);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(pruned).toEqual([new Date(NOW.getTime() + EVERY - 60_000).toISOString()]);
    const failing = await periodic({ prune, keepForMs: 60_000 });
    await failing.reconciliation.reconcile(NOW);
    failing.fail(1);
    expect(await failing.reconciliation.sweep(later(EVERY))).toBe(0);
    expect(failing.reads).toHaveLength(2);
    expect(pruned).toHaveLength(1);
    const down = await periodic({ prune, keepForMs: 60_000, failures: 2 });
    await down.reconciliation.reconcile(NOW);
    await down.reconciliation.sweep(later(EVERY));
    expect(pruned).toHaveLength(1);
    const keeping = await periodic({ prune });
    await keeping.reconciliation.reconcile(NOW);
    await keeping.reconciliation.sweep(later(EVERY));
    expect(pruned).toHaveLength(1);
  });

  it("keeps, pruning past keepFor, the oldest entry it left to apply later and every one after it", async () => {
    const pruned: string[] = [];
    const prune: ForgetLedger["prune"] = async ({ before }) => {
      pruned.push(before);
      return 0;
    };
    // Naming a category only newer code declares, it waits for that code past keepFor.
    const waiting = { ...entry("c-1", "e-1", at(10)), categories: ["profile"] };
    const { reconciliation } = await periodic({
      prune,
      keepForMs: 60_000,
      entries: [entry("c-0", "e-0", at(0)), waiting, entry("c-2", "e-2", at(20))],
    });
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.sweep(later(EVERY))).toBe(0);
    expect(pruned).toEqual([waiting.forgottenAt]);
  });

  it("keeps, pruning past keepFor, the oldest of the entries it left to apply later, in whatever order they landed, and prunes up to keepFor past one younger", async () => {
    const pruned: string[] = [];
    const prune: ForgetLedger["prune"] = async ({ before }) => {
      pruned.push(before);
      return 0;
    };
    const waiting = (personId: string, minute: number) => ({
      ...entry(personId, `e-${personId}`, at(minute)),
      categories: ["profile"],
    });
    const { reconciliation } = await periodic({
      prune,
      keepForMs: 60_000,
      entries: [waiting("c-1", 10), waiting("c-2", 5), waiting("c-3", 20)],
    });
    await reconciliation.reconcile(NOW);
    await reconciliation.sweep(later(EVERY));
    expect(pruned).toEqual([at(5)]);
    const keepForMs = 2 * 60 * 60_000;
    const young = await periodic({ prune, keepForMs, entries: [waiting("c-4", 10)] });
    await young.reconciliation.reconcile(NOW);
    await young.reconciliation.sweep(later(EVERY));
    expect(pruned).toEqual([at(5), new Date(later(EVERY).getTime() - keepForMs).toISOString()]);
  });

  it("records a prune that removed entries, or that rejected, in the access log, and one that removed none nowhere", async () => {
    const before = new Date(NOW.getTime() + EVERY - 60_000).toISOString();
    const record = (outcome: string, detail: unknown, error: unknown = undefined) => ({
      operation: "pruneForgetLedger",
      detail,
      actor: undefined,
      persons: [],
      personCount: 0,
      outcome,
      error,
    });
    const none = await periodic({ prune: async () => 0, keepForMs: 60_000 });
    await none.reconciliation.reconcile(NOW);
    await none.reconciliation.sweep(later(EVERY));
    expect(none.accesses).toEqual([]);
    const some = await periodic({ prune: async () => 3, keepForMs: 60_000 });
    await some.reconciliation.reconcile(NOW);
    await some.reconciliation.sweep(later(EVERY));
    expect(some.accesses).toEqual([
      record("ok", { before, entries: 3, named: true, former: false }),
    ]);
    const down = new Error("given up on");
    const recording = createRecordingLogger();
    const rejecting = await periodic({
      prune: () => Promise.reject(down),
      keepForMs: 60_000,
      logger: recording.logger,
    });
    await rejecting.reconciliation.reconcile(NOW);
    await rejecting.reconciliation.sweep(later(EVERY));
    expect(rejecting.accesses).toEqual([record("failed", null, down)]);
    expect(recording.entries).toContainEqual(
      expect.objectContaining({ level: "error", message: "forget ledger could not be pruned" }),
    );
    // A hook that fails to take it leaves the reconciliation as it was.
    const unrecorded = await periodic({ prune: async () => 1, keepForMs: 60_000 });
    unrecorded.hook.fails = true;
    await unrecorded.reconciliation.reconcile(NOW);
    expect(await unrecorded.reconciliation.sweep(later(EVERY))).toBe(0);
    expect(unrecorded.accesses).toEqual([]);
  });
});

describe("what the reconciliation commits again", () => {
  const named = (fingerprints: readonly string[] | undefined, minute = 0): ForgetLedgerEntry => ({
    ...entry("c-1", `e-${String(fingerprints)}`, at(minute)),
    ...(fingerprints === undefined ? {} : { fingerprints }),
  });

  it("commits a forgetting while the person holds a key it names, or any key when it names none recorded", async () => {
    for (const [fingerprints, forgotten] of [
      [["f-c-1"], 1],
      [["f-other", "f-c-1"], 1],
      [undefined, 1],
      [["f-other"], 0],
      [[], 0],
    ] as const) {
      const { reconciliation, storage } = await setUp({
        entries: [named(fingerprints)],
        persons: ["c-1"],
      });
      expect(await reconciliation.reconcile(NOW)).toBe(forgotten);
      expect((await storage.personalKeys.get("c-1", "default")) === null).toBe(forgotten === 1);
    }
  });

  it("commits it under its own id, time and reason, naming the key it destroyed", async () => {
    const retained = named(["f-c-1"], 7);
    const { reconciliation, storage } = await setUp({ entries: [retained], persons: ["c-1"] });
    await reconciliation.reconcile(NOW);
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toMatchObject([
      {
        id: retained.eventId,
        timestamp: retained.forgottenAt,
        aggregateType: "bounda",
        aggregateId: "c-1",
        person: "c-1",
        payload: { personId: "c-1", reason: "requested", fingerprints: ["f-c-1"] },
      },
    ]);
  });

  it("commits a forgetting the retention made only while the retention would have forgotten the person when it was made", async () => {
    const due: string[] = [];
    for (const [answer, forgotten] of [
      [false, 0],
      [true, 1],
    ] as const) {
      const storage = await memory().createStorage();
      await keyed(storage, ["c-1"]);
      const clock = createFixedClock(NOW);
      const reconciliation = createForgetLedgerReconciliation({
        recipients: NO_RECIPIENTS,
        ledger: recordingLedger([{ ...named(["f-c-1"]), reason: "retention" }]).ledger,
        intentions: withoutLedger({ ids: createSequentialIdGenerator(), clock }),
        retentionDue: async (_, personId, now) => {
          due.push(`${personId} ${now.toISOString()}`);
          return answer;
        },
        storage,
        ids: createSequentialIdGenerator(),
        clock,
        logger: silentLogger,
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        batchSize: 10,
        reconcileEveryMs: EVERY,
        keepForMs: null,
      });
      expect(await reconciliation.reconcile(NOW)).toBe(forgotten);
    }
    // Once before the transaction, and once more in it for the one it forgot.
    expect(due).toEqual([`c-1 ${at(0)}`, `c-1 ${at(0)}`, `c-1 ${at(0)}`]);
  });

  it("leaves an intention younger than its grace for a reconciliation due once the youngest comes of age, and commits a young committed entry at once", async () => {
    const young = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 1).toISOString();
    const younger = new Date(NOW.getTime() - FORGET_LEDGER_GRACE_MS + 2).toISOString();
    const { reconciliation, storage } = await setUp({
      entries: [
        entry("c-1", "e-1", at(0)),
        intended("c-2", "e-2", young),
        entry("c-4", "e-4", young),
        intended("c-3", "e-3", younger),
      ],
      persons: ["c-1", "c-2", "c-3", "c-4"],
    });
    // A committed entry's commit came before the entry: none is still committing.
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await storage.personalKeys.get("c-4", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).not.toBeNull();
    expect(reconciliation.nextDueAt()).toEqual(
      new Date(Date.parse(younger) + FORGET_LEDGER_GRACE_MS),
    );
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(younger));
    const due = new Date(Date.parse(younger) + FORGET_LEDGER_GRACE_MS);
    expect(await reconciliation.sweep(due)).toBe(2);
    expect(reconciliation.nextDueAt()).toBeNull();
  });

  it("commits a young entry at once after a restore, and gives the grace again after that", async () => {
    const young = new Date(NOW.getTime() - 1).toISOString();
    const entries: ForgetLedgerEntry[] = [intended("c-1", "e-1", young)];
    const { reconciliation, storage } = await setUp({ entries, persons: ["c-1", "c-2"] });
    await reconciliation.restored(false);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    entries.push(intended("c-2", "e-2", young));
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await storage.personalKeys.get("c-2", "default")).not.toBeNull();
  });

  it("drains every entry at once, young ones included, and rejects when the ledger cannot be read", async () => {
    const young = new Date(NOW.getTime() - 1).toISOString();
    const entries: ForgetLedgerEntry[] = [
      entry("c-1", "e-1", at(0)),
      intended("c-2", "e-2", young),
    ];
    const { reconciliation, storage } = await setUp({ entries, persons: ["c-1", "c-2", "c-3"] });
    expect(await reconciliation.drain(NOW)).toBe(2);
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(young));
    expect(await reconciliation.drain(NOW)).toBe(0);
    // The grace holds again for the reconciliations after it.
    entries.push(intended("c-3", "e-3", young));
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    const failing = await setUp({ entries: [entry("", "e-x", at(0))] });
    await expect(failing.reconciliation.drain(NOW)).rejects.toThrow("person");
  });

  it("tells the committed entries it applied again while no restore was known from the intentions, until they are declared", async () => {
    const intention = (personId: string, eventId: string): ForgetLedgerEntry => ({
      ...entry(personId, eventId, at(1)),
      committed: false,
    });
    const entries: ForgetLedgerEntry[] = [
      entry("c-1", "e-1", at(0)),
      intention("c-2", "e-2"),
      entry("c-3", "e-3", at(2)),
    ];
    const { logger, entries: logs } = createRecordingLogger();
    const { reconciliation } = await setUp({ entries, persons: ["c-1", "c-2", "c-3"], logger });
    expect(reconciliation.undone()).toBe(0);
    expect(await reconciliation.reconcile(NOW)).toBe(3);
    expect(reconciliation.undone()).toBe(2);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "committed again forgettings the database did not hold",
        fields: { forgotten: 3, intentions: 1 },
      }),
    );
    reconciliation.declared(1);
    expect(reconciliation.undone()).toBe(1);
    reconciliation.declared(5);
    expect(reconciliation.undone()).toBe(0);
  });

  it("tells a committed entry the database lacks, once an earlier entry forgot its person again, as undone when written after the latest restore counted", async () => {
    for (const [covered, undone] of [
      [Date.parse(at(1)) - 1, 1],
      [Date.parse(at(1)), 0],
    ] as const) {
      const entries: ForgetLedgerEntry[] = [
        intended("c-1", "e-0", at(0)),
        { ...entry("c-1", "e-1", at(1)), fingerprints: [] },
      ];
      const { reconciliation, storage } = await setUp({ entries, persons: ["c-1"] });
      await storage.checkpointStore.set(RESTORE_COVERED, covered);
      expect(await reconciliation.reconcile(NOW)).toBe(1);
      expect(reconciliation.undone()).toBe(undone);
    }
  });

  it("tells an entry written where the database had gone further than it stands as undone, unless written by the time the latest restore was counted", async () => {
    for (const [covered, undone] of [
      [Date.parse(at(0)) - 1, 1],
      [Date.parse(at(0)), 0],
    ] as const) {
      const entries: ForgetLedgerEntry[] = [
        { ...intended("c-1", "e-1", at(0)), reached: { position: 0, generation: 4 } },
      ];
      const { reconciliation, storage } = await setUp({ entries });
      await storage.checkpointStore.set(RESTORE_GENERATION, 3);
      await storage.checkpointStore.set(RESTORE_COVERED, covered);
      expect(await reconciliation.reconcile(NOW)).toBe(0);
      expect(reconciliation.undone()).toBe(undone);
      expect(reconciliation.past()).toBe(undone === 1 ? 4 : 0);
    }
  });

  it("tells a committed entry the database lacks and nobody it holds as undone when written after the latest restore counted, however the generation moved", async () => {
    for (const [covered, undone] of [
      [Date.parse(at(1)) - 1, 1],
      [Date.parse(at(1)), 0],
      [0, 1],
    ] as const) {
      const entries: ForgetLedgerEntry[] = [
        { ...entry("c-1", "e-1", at(1)), reached: { position: 0, generation: 2 } },
        // Without where the database stood, as an entry written before entries kept it.
        entry("c-2", "e-2", at(0)),
      ];
      const { reconciliation, storage } = await setUp({ entries });
      await storage.checkpointStore.set(RESTORE_GENERATION, 3);
      await storage.checkpointStore.set(RESTORE_COVERED, covered);
      expect(await reconciliation.reconcile(NOW)).toBe(0);
      expect(reconciliation.undone()).toBe(undone);
    }
  });

  it("commits again what a record of a hand application names, under that entry's id and time, read where the record sits", async () => {
    // Applied by hand long after its own time, which the cursor is past.
    const applied = { ...named(["f-c-1"]), forgottenAt: "2025-01-01T00:00:00.000Z" };
    const record: ForgetLedgerEntry = {
      ...applied,
      eventId: "r-1",
      forgottenAt: at(30),
      appliedAgain: { eventId: applied.eventId, forgottenAt: applied.forgottenAt },
    };
    const accesses: unknown[] = [];
    const { reconciliation, storage } = await setUp({
      entries: [record],
      persons: ["c-1"],
      recordAccess: async (access) => {
        accesses.push(access);
      },
    });
    await storage.checkpointStore.set(FORGET_LEDGER_CURSOR, Date.parse(at(20)));
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    // Recorded as the reconciliation's, by what the record applied.
    expect(accesses).toEqual([
      expect.objectContaining({
        operation: "reconciliation",
        detail: { forgettings: 1, restrictions: 0, redactions: 0, disclosures: 0, intended: 0 },
        persons: [],
        personCount: 1,
        outcome: "ok",
      }),
    ]);
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toMatchObject([
      { id: applied.eventId, timestamp: applied.forgottenAt, aggregateId: "c-1" },
    ]);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(Date.parse(at(30)));
    // Held since, it commits nothing more.
    expect(await reconciliation.reconcile(NOW)).toBe(0);
  });

  it("tells a committed record whose applied entry the database lacks as undone when the record was written after the latest restore counted, whatever that entry's time", async () => {
    const lost = "2025-01-01T00:00:00.000Z";
    for (const [covered, holds, undone] of [
      [Date.parse(at(1)) - 1, false, 1],
      [Date.parse(at(1)), false, 0],
      [Date.parse(lost), false, 1],
      [Date.parse(at(1)) - 1, true, 0],
    ] as const) {
      const record: ForgetLedgerEntry = {
        ...entry("c-1", "r-1", at(1)),
        appliedAgain: { eventId: "e-1", forgottenAt: lost },
      };
      // Holding it, the person held a key it destroyed.
      const { reconciliation, storage } = await setUp({
        entries: [record],
        persons: holds ? ["c-1"] : [],
      });
      if (holds) {
        await forgetAgain({
          storage,
          intentions: withoutLedger({
            ids: createSequentialIdGenerator(),
            clock: createFixedClock(NOW),
          }),
          ids: createSequentialIdGenerator(),
          clock: createFixedClock(NOW),
          concurrencyRetries: 3,
          categories: NO_CATEGORIES,
          recipients: NO_RECIPIENTS,
          batchSize: 10,
          entry: { personId: "c-1", eventId: "e-1", forgottenAt: lost, reason: "requested" },
          retentionDue: NEVER_DUE,
          record: false,
        });
      }
      await storage.checkpointStore.set(RESTORE_COVERED, covered);
      expect(await reconciliation.reconcile(NOW)).toBe(0);
      expect(reconciliation.undone()).toBe(undone);
    }
  });

  it("tells as undone, once, a record written since the latest restore counted whose entry the stream's copy, read first, applied without telling", async () => {
    const lost = "2025-01-01T00:00:00.000Z";
    const applied = entry("c-1", "e-1", lost);
    const record = (eventId: string, minute: number, committed = true): ForgetLedgerEntry => ({
      ...entry("c-1", eventId, at(minute)),
      appliedAgain: { eventId: "e-1", forgottenAt: lost },
      ...(committed ? {} : { committed: false as const }),
    });
    for (const [name, entries, covered, undone] of [
      ["after a copy that told nothing", [applied, record("r-1", 2)], at(1), 1],
      ["an intention tells nothing", [applied, record("r-1", 2, false)], at(1), 0],
      ["written by the time it was counted", [applied, record("r-1", 2)], at(3), 0],
      ["two records, one restore", [applied, record("r-1", 2), record("r-2", 3)], at(1), 1],
      // The copy itself told it: the record tells it no more.
      [
        "after a copy that told it",
        [{ ...applied, forgottenAt: at(1) }, record("r-1", 2)],
        at(0),
        1,
      ],
    ] as const) {
      const { reconciliation, storage } = await setUp({
        entries,
        persons: ["c-1"],
      });
      await storage.checkpointStore.set(RESTORE_COVERED, Date.parse(covered));
      expect(await reconciliation.reconcile(NOW), name).toBe(1);
      expect(reconciliation.undone(), name).toBe(undone);
    }
  });

  it("records a disclosure again without counting anyone forgotten or undone", async () => {
    const disclosure = {
      port: "customer.mailer",
      implementation: "mailer",
      recipient: "Mailer",
      laws: { gdpr: { kind: "processor", transfer: null } } as const,
      country: "IE",
      category: "default",
    };
    const told: unknown[] = [];
    const logger: Logger = {
      ...silentLogger,
      info: (message, fields) => told.push([message, fields]),
    };
    // Where the reconciliation would write: it records nothing it applies from the ledger.
    const written = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const clock = createFixedClock(NOW);
    const ids = createSequentialIdGenerator({ prefix: "w" });
    const { reconciliation, storage } = await setUp({
      entries: [{ ...entry("c-1", "d-1", at(0)), committed: false, disclosure }],
      persons: ["c-1"],
      logger,
      intentions: createForgetIntentions({
        categories: unrecordedCategories,
        ledger: boundForgetLedger({ ledger: written, timeoutMs: 1_000, clock }),
        ids,
        clock,
        logger: silentLogger,
      }),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await written.read({ limit: 10 })).toEqual([]);
    expect(reconciliation.undone()).toBe(0);
    expect(await storage.recipients.disclosures("c-1")).toEqual([
      expect.objectContaining({ person: "c-1", ...disclosure }),
    ]);
    expect(told).toEqual([
      [
        "disclosure recorded again from the forget ledger",
        { personId: "c-1", port: "customer.mailer" },
      ],
    ]);
    // Held now, it is recorded, and told, no more.
    told.length = 0;
    await reconciliation.reconcile(NOW);
    expect(told).toEqual([]);
  });

  it("counts one restore undone from entries written where the database had gone further, whatever they are", async () => {
    const reached = (position: number, generation: number) => ({ position, generation });
    // c-1's forgetting the database holds already, as a store holding key-less persons tells.
    const entries: ForgetLedgerEntry[] = [
      { ...entry("c-1", "e-1", at(0)), committed: false, reached: reached(4, 0) },
      { ...entry("c-2", "e-2", at(1)), committed: false, reached: reached(5, 0) },
    ];
    const { reconciliation, storage } = await setUp({ entries, persons: ["c-2"] });
    // The database holds three events and no restore counted: it went back past both.
    await threeEvents(storage);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reconciliation.undone()).toBe(1);
    // Declared, the restore is counted after both were written: read again, they tell nothing more.
    reconciliation.declared(1);
    await storage.checkpointStore.set(RESTORE_GENERATION, 1);
    await storage.checkpointStore.set(RESTORE_COVERED, Date.parse(at(1)));
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reconciliation.undone()).toBe(0);
  });

  it.each([
    ["standing where the entry was written", 3, 0, 0, 0],
    ["standing past it", 2, 0, 0, 0],
    ["behind it, a restore counted since", 9, 0, 1, 0],
    ["behind it, no restore counted since", 9, 0, 0, 1],
    ["holding a generation behind the entry's", 3, 1, 0, 1],
  ])("tells whether a database %s went back", async (_, position, generation, moved, undone) => {
    const entries: ForgetLedgerEntry[] = [
      { ...entry("c-1", "e-1", at(0)), committed: false, reached: { position, generation } },
    ];
    const { reconciliation, storage } = await setUp({ entries });
    await threeEvents(storage);
    await storage.checkpointStore.set(RESTORE_GENERATION, moved);
    // A restore counted moves the generation, and keeps the time it was counted at.
    if (moved > 0) await storage.checkpointStore.set(RESTORE_COVERED, Date.parse(at(0)));
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(undone);
  });

  it("tells a database holding fewer events than where an entry was written after the latest restore counted as gone back, however far its generation moved", async () => {
    const entries: ForgetLedgerEntry[] = [
      { ...entry("c-1", "e-1", at(1)), committed: false, reached: { position: 9, generation: 0 } },
    ];
    const { reconciliation, storage } = await setUp({ entries });
    await threeEvents(storage);
    await storage.checkpointStore.set(RESTORE_GENERATION, 4);
    await storage.checkpointStore.set(RESTORE_COVERED, Date.parse(at(0)));
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(1);
  });

  it("tells an entry written before the instance started, read only later, from where its first reconciliation found the database, though it wrote since", async () => {
    const entries: ForgetLedgerEntry[] = [];
    const { reconciliation, storage } = await setUp({ entries });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reconciliation.undone()).toBe(0);
    // Its writes take the positions back the copy lost.
    await threeEvents(storage);
    entries.push({
      ...entry("c-1", "e-1", at(0)),
      committed: false,
      reached: { position: 2, generation: 0 },
    });
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(1);
  });

  it("keeps the highest generation of the entries that told a restore, until it is declared or found", async () => {
    const entries: ForgetLedgerEntry[] = [
      { ...entry("c-1", "e-1", at(0)), committed: false, reached: { position: 9, generation: 5 } },
      { ...entry("c-2", "e-2", at(1)), committed: false, reached: { position: 1, generation: 6 } },
      { ...entry("c-3", "e-3", at(2)), committed: false, reached: { position: 9, generation: 3 } },
    ];
    const { reconciliation, storage } = await setUp({ entries });
    await threeEvents(storage);
    await storage.checkpointStore.set(RESTORE_GENERATION, 5);
    expect(reconciliation.past()).toBe(0);
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(1);
    // c-2's stands at the generation past the database's, though at a position it holds.
    expect(reconciliation.past()).toBe(6);
    reconciliation.declared(1);
    expect(reconciliation.past()).toBe(0);
    // Read again from the start, they tell it no more, though none is covered yet.
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(0);
    entries.push({
      ...entry("c-4", "e-4", at(3)),
      committed: false,
      reached: { position: 1, generation: 7 },
    });
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(1);
    expect(reconciliation.past()).toBe(7);
    // Another restore handled before it was declared leaves it to be told again.
    await reconciliation.restored(false);
    expect(reconciliation.undone()).toBe(0);
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(1);
    expect(reconciliation.past()).toBe(7);
    await reconciliation.restored(false);
    expect(reconciliation.past()).toBe(0);
  });

  it("counts nothing undone written by the time the latest restore was counted, nor what a drain applies of intentions", async () => {
    const entries: ForgetLedgerEntry[] = [entry("c-1", "e-1", at(0))];
    const { reconciliation, storage } = await setUp({ entries, persons: ["c-1", "c-2", "c-3"] });
    await storage.checkpointStore.set(RESTORE_COVERED, Date.parse(at(0)));
    await reconciliation.restored(true);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reconciliation.undone()).toBe(0);
    entries.push({ ...entry("c-2", "e-2", at(1)), committed: false }, entry("c-3", "e-3", at(2)));
    expect(await reconciliation.drain(NOW)).toBe(2);
    expect(reconciliation.undone()).toBe(1);
    // A restore found since explains what was undone before it.
    await reconciliation.restored(false);
    expect(reconciliation.undone()).toBe(0);
  });

  it("counts a restriction and a redaction the database lost as undone, and their intentions not", async () => {
    const restriction = (eventId: string, committed: boolean): ForgetLedgerEntry => ({
      ...entry("c-1", eventId, at(eventId === "r-1" ? 0 : 1)),
      restriction: {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "accuracy-contested",
          categories: null,
          callsOff: [],
          restrictions: [{ ground: "accuracy-contested", categories: null, since: at(0) }],
        },
      },
      ...(committed ? {} : { committed: false as const }),
    });
    for (const [committed, undone] of [
      [true, 1],
      [false, 0],
    ] as const) {
      const told: string[] = [];
      const { reconciliation } = await setUp({
        entries: [restriction("r-1", committed)],
        persons: ["c-1"],
        forgotten: (personId) => told.push(personId),
      });
      expect(await reconciliation.reconcile(NOW)).toBe(1);
      expect(reconciliation.undone()).toBe(undone);
      // A restriction forgets nobody.
      expect(told).toEqual([]);
    }
  });

  it("commits the intention of a restriction though the person was restricted the same before it could commit, beside that one", async () => {
    const since = new Date(Date.parse(at(0)) - 1_000);
    const { reconciliation, storage } = await setUp({
      entries: [
        {
          ...entry("c-1", "r-1", at(0)),
          restriction: {
            type: "ProcessingRestricted",
            payload: {
              personId: "c-1",
              ground: "accuracy-contested",
              categories: null,
              callsOff: [],
              restrictions: [{ ground: "accuracy-contested", categories: null, since: at(0) }],
            },
          },
          committed: false,
        },
      ],
      persons: ["c-1"],
    });
    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since,
      by: "other",
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "accuracy-contested", category: null, since: since.toISOString(), by: "other" },
      { ground: "accuracy-contested", category: null, since: at(0), by: "r-1" },
    ]);
    expect(await storage.eventStore.lastPosition()).toBe(1);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
  });

  it("names on a forgetting it commits the actor its entry names, as one whose call died before its commit or a restore lost, and nobody for an entry that names none", async () => {
    const { reconciliation, storage } = await setUp({
      entries: [
        { ...intended("c-1", "f-1", at(0)), actor: "officer-1" },
        { ...entry("c-2", "f-2", at(1)), actor: "officer-2" },
        entry("c-3", "f-3", at(2)),
      ],
      persons: ["c-1", "c-2", "c-3"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(3);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ id, metadata }) => [id, metadata.actor],
      ),
    ).toEqual([
      ["f-1", "officer-1"],
      ["f-2", "officer-2"],
      ["f-3", undefined],
    ]);
  });

  it("names on a restriction it commits the actor its entry names, as one whose call died before its commit, and nobody for an entry that names none", async () => {
    const restricted = (personId: string, eventId: string): ForgetLedgerEntry => ({
      ...entry(personId, eventId, at(0)),
      restriction: {
        type: "ProcessingRestricted",
        payload: {
          personId,
          ground: "accuracy-contested",
          categories: null,
          callsOff: [],
          restrictions: [{ ground: "accuracy-contested", categories: null, since: at(0) }],
        },
      },
      committed: false,
    });
    const { reconciliation, storage } = await setUp({
      entries: [{ ...restricted("c-1", "r-1"), actor: "officer-1" }, restricted("c-2", "r-2")],
      persons: ["c-1", "c-2"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ id, metadata }) => [id, metadata.actor],
      ),
    ).toEqual([
      ["r-1", "officer-1"],
      ["r-2", undefined],
    ]);
  });

  it("applies, with the rest of its page, a restriction asked or committed and a lift written before changes named what they call off or lift", async () => {
    // As they were written then, without the lists.
    const restricted: ForgetLedgerEntry = {
      ...entry("c-1", "r-1", at(1)),
      restriction: written({
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          restrictions: [{ ground: "legal-claims", categories: null, since: at(0) }],
        },
      }),
    };
    const lifted: ForgetLedgerEntry = {
      ...entry("c-1", "l-1", at(1)),
      restriction: written({
        type: "ProcessingRestrictionLifted",
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          restrictions: [{ ground: "accuracy-contested", categories: null, since: at(0) }],
        },
      }),
    };
    // Made before rows kept the change that made them, as the migration leaves them.
    const held = [
      { ground: "accuracy-contested", category: null, since: at(0), by: "" },
      { ground: "legal-claims", category: null, since: at(0), by: "" },
    ] as const;
    for (const [change, left] of [
      [restricted, [...held, { ground: "legal-claims", category: null, since: at(1), by: "r-1" }]],
      [
        { ...restricted, committed: false as const },
        [...held, { ground: "legal-claims", category: null, since: at(1), by: "r-1" }],
      ],
      [lifted, [held[0]]],
    ] as const) {
      const { reconciliation, storage } = await setUp({
        entries: [entry("c-0", "f-0", at(0)), change, entry("c-2", "f-2", at(2))],
        persons: ["c-0", "c-1", "c-2"],
      });
      for (const { ground, since, by } of held) {
        await storage.persons.restrict("c-1", {
          ground,
          categories: null,
          since: new Date(since),
          by,
        });
      }
      expect(await reconciliation.reconcile(NOW)).toBe(3);
      expect(await storage.persons.restrictions("c-1")).toEqual(left);
      expect(await storage.personalKeys.get("c-0", "default")).toBeNull();
      expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    }
  });
});

describe("coverageOf", () => {
  const KEEPING = { ends: () => () => false };

  it("covers the person as a whole, or the categories asked the app has, and nothing when it has none of them", () => {
    expect(coverageOf({}, NO_CATEGORIES, KEEPING)?.scope).toEqual({ kind: "whole" });
    expect(coverageOf({ categories: ["default", "gone"] }, NO_CATEGORIES, KEEPING)?.scope).toEqual({
      kind: "categories",
      categories: ["default"],
    });
    expect(coverageOf({ categories: ["gone"] }, NO_CATEGORIES, KEEPING)).toBeNull();
    expect(coverageOf({ categories: [] }, NO_CATEGORIES, KEEPING)).toBeNull();
  });

  it("covers the keys a retention's end of what an earlier forgetting kept names", () => {
    const ended = { categories: [], fingerprints: ["kept"] };
    expect(coverageOf({ ...ended, reason: "retention" }, NO_CATEGORIES, KEEPING)?.scope).toEqual({
      kind: "keys",
      fingerprints: ["kept"],
    });
    expect(coverageOf({ ...ended, reason: "requested" }, NO_CATEGORIES, KEEPING)).toBeNull();
    expect(coverageOf({ categories: [], reason: "retention" }, NO_CATEGORIES, KEEPING)).toBeNull();
  });
});

describe("dueKeysOf", () => {
  it("takes one the retention made, whose keys are gone, for what it reached under a key whose days it would end now", async () => {
    const storage = await memory().createStorage();
    for (const category of ["old", "new"]) {
      await storage.personalKeys.add("c-1", category, testPersonalKey(category));
    }
    const offers = {
      basis: "consent",
      retention: "7d",
      purposes: ["Make offers"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: { offers },
      } as unknown as PersonalDataModule,
      retention: null,
    });
    const dueWith = (reachedUnder: string) =>
      dueKeysOf({
        entry: {
          ...entry("c-1", "e-1", at(1)),
          categories: ["offers"],
          reason: "retention",
          fingerprints: ["gone"],
        },
        categories,
        retentionDue: async (_, __, ___, keys) =>
          keys?.every(({ key }) => key.fingerprint === testPersonalKey("old").fingerprint) ?? false,
        clock: createFixedClock(NOW),
        batchSize: 10,
        reaches: async (stores, person, _, covers) =>
          (await stores.personalKeys.list(person)).some(
            (key) => key.category === reachedUnder && covers({ ...key, category: "offers" }),
          ),
      })(storage);
    expect(await dueWith("old")).toEqual([]);
    expect(await dueWith("new")).toBeNull();
  });

  // It names an entry the first left out, whose forgetting ended the rest.
  it("takes of an entry that only tells what one the stores hold left out what the moves ended, and nothing else", async () => {
    const storage = await memory().createStorage();
    await storage.personalKeys.add("c-1", "offers", testPersonalKey("offers"));
    const append = (id: string) =>
      storage.eventStore.append({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            id,
            aggregateType: BOUNDA_AGGREGATE,
            aggregateId: "c-1",
            version: 1,
            type: "PersonalDataForgotten",
          }),
        ],
      });
    const endedMoves = [{ acceptedAt: at(0), category: "offers", records: ["order-1"] }];
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          offers: {
            basis: "consent",
            retention: "7d",
            purposes: ["Make offers"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      } as unknown as PersonalDataModule,
      retention: null,
    });
    const told = {
      ...entry("c-1", untoldEntryId("e-1", endedMoves), at(1)),
      categories: ["offers"],
      reason: "retention" as const,
      fingerprints: ["gone"],
      endedMoves,
    };
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    // What the moves ended is sealed in the stores while `held`; the key in force is of another value.
    const applying = (held: boolean) => {
      const alone: (boolean | undefined)[] = [];
      const reaches: ReachesFunction = async (stores, person, _, covers) =>
        held || (await stores.personalKeys.list(person)).some(covers);
      const placing: ValuePlacing = {
        reaches,
        renamed: async ({ origins }) => origins,
        yetNamed: createYetNamed(null),
        now: async () => {},
        bring: async () => {},
        unwrap: async () => {},
        marks: "",
        asOf: async (_, { endedAlone }) => {
          alone.push(endedAlone);
          return { keys: [], own: [], ended: [], kept: [], committed: () => {} };
        },
      };
      return {
        alone,
        due: () =>
          dueKeysOf({
            entry: told,
            categories,
            retentionDue: async () => true,
            clock,
            batchSize: 10,
            reaches,
          })(storage),
        forget: () =>
          forgetAgain({
            recipients: NO_RECIPIENTS,
            storage,
            intentions: { ...withoutLedger({ ids, clock }), placing: () => placing },
            ids,
            clock,
            concurrencyRetries: 3,
            categories,
            batchSize: 10,
            entry: told,
            retentionDue: async () => true,
            record: false,
          }),
      };
    };
    expect(await applying(false).due()).toEqual([]);
    await append("e-1");
    expect(await applying(false).due()).toBeNull();
    expect(await applying(true).due()).toEqual([]);
    // Where no field is marked personal there is nothing to reach, and the entry names no key held.
    expect(
      await dueKeysOf({
        entry: told,
        categories,
        retentionDue: async () => true,
        clock,
        batchSize: 10,
      })(storage),
    ).toBeNull();
    const { alone, forget } = applying(true);
    await forget();
    expect(alone).toEqual([true]);
  });

  it("asks the retention as of when the forgetting was made, and as of now when that is past now or not recorded", async () => {
    const storage = await memory().createStorage();
    await keyed(storage, ["c-1"]);
    const future = new Date(NOW.getTime() + 60_000).toISOString();
    for (const [made, judgedAt] of [
      [{ eventId: "e-1", forgottenAt: at(1) }, at(1)],
      [{ eventId: "e-1", forgottenAt: future }, NOW.toISOString()],
      [{ eventId: "e-1" }, NOW.toISOString()],
      [{}, NOW.toISOString()],
    ] as const) {
      const asked: string[] = [];
      await dueKeysOf({
        entry: { personId: "c-1", reason: "retention", ...made },
        categories: NO_CATEGORIES,
        retentionDue: async (_, __, now) => {
          asked.push(now.toISOString());
          return true;
        },
        clock: createFixedClock(NOW),
        batchSize: 10,
      })(storage);
      expect(asked).toEqual([judgedAt]);
    }
  });

  describe("of a retention's end of what an earlier forgetting kept", () => {
    const ended = {
      ...entry("c-1", "e-1", at(1)),
      categories: [],
      reason: "retention",
      fingerprints: [testPersonalKey("kept").fingerprint],
    } as const;
    const dueIn = (storage: Awaited<ReturnType<ReturnType<typeof memory>["createStorage"]>>) =>
      dueKeysOf({
        entry: ended,
        categories: NO_CATEGORIES,
        retentionDue: async () => true,
        clock: createFixedClock(NOW),
        batchSize: 10,
        reaches: async (stores, person, _, covers) =>
          (await stores.personalKeys.list(person)).some(covers),
      })(storage);

    it("takes the key it names once kept, and leaves it while the database holds it in force", async () => {
      const storage = await memory().createStorage();
      await storage.personalKeys.add("c-1", "default", testPersonalKey("kept"));
      expect(await dueIn(storage)).toBeNull();
      await storage.personalKeys.retain("c-1", testPersonalKey("kept").fingerprint, {
        since: at(0),
        lastActiveAt: at(0),
      });
      expect((await dueIn(storage))?.map(({ key }) => key.fingerprint)).toEqual(ended.fingerprints);
    });

    it("is held by a restriction made since of what it is due for, only when it may never have committed", async () => {
      const storage = await memory().createStorage();
      await storage.personalKeys.add("c-1", "default", testPersonalKey("kept"));
      const held = await storage.personalKeys.list("c-1");
      const restricted = (categories: readonly string[] | null) => async () => [
        {
          ...entry("c-1", "e-2", at(2)),
          restriction: {
            type: "ProcessingRestricted",
            payload: { ground: "accuracy-contested", categories },
          },
        } as unknown as ChangeBeforeLift,
      ];
      const uncommitted = { ...ended, committed: false } as const;
      expect(await restrictedSince(ended, held, restricted(null))).toBe(false);
      expect(await restrictedSince(uncommitted, held, restricted(null))).toBe(true);
      expect(await restrictedSince(uncommitted, held, restricted(["default"]))).toBe(true);
      expect(await restrictedSince(uncommitted, held, restricted(["other"]))).toBe(false);
      // One that only tells what a move had ended names no key it is due for.
      expect(await restrictedSince(uncommitted, [], restricted(["default"]))).toBe(false);
      expect(await restrictedSince(uncommitted, held, async () => [])).toBe(false);
    });

    it("lets the prune tell it applied as the reconciliation leaves it, a restriction made since lifted", async () => {
      const storage = await memory().createStorage();
      await storage.personalKeys.add("c-1", "default", testPersonalKey("kept"));
      await storage.personalKeys.retain("c-1", testPersonalKey("kept").fingerprint, {
        since: at(0),
        lastActiveAt: at(0),
      });
      const restriction = {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: [],
          restrictions: [],
        },
      } as LedgerRestriction;
      const rules = {
        categories: NO_CATEGORIES,
        batchSize: 10,
        fingerprint: () => null,
      } as unknown as ReconciliationRules;
      const applies = (entries: readonly ForgetLedgerEntry[]) =>
        appliesNow(
          storage,
          { ...ended, committed: false },
          rules,
          NOW,
          recordingLedger(entries).ledger,
        );
      expect(await applies([])).toBe(true);
      expect(await applies([{ ...entry("c-1", "e-2", at(2)), restriction }])).toBe(false);
    });

    it("refuses one given by hand while newer code may keep the person restricted, as no ledger holds it to be read again", async () => {
      const storage = await memory().createStorage();
      await storage.personalKeys.add("c-1", "default", testPersonalKey("kept"));
      await storage.personalKeys.retain("c-1", testPersonalKey("kept").fingerprint, {
        since: at(0),
        lastActiveAt: at(0),
      });
      const newer = new ForgetLedgerEntryAheadError({
        eventId: "x-1",
        field: "consent",
        type: null,
      });
      const ids = createSequentialIdGenerator();
      const clock = createFixedClock(NOW);
      const given = (record: boolean) =>
        applyEntryAgain({
          recipients: NO_RECIPIENTS,
          storage,
          intentions: {
            ...withoutLedger({ ids, clock }),
            asked: async () => {
              throw newer;
            },
          },
          ids,
          clock,
          logger: silentLogger,
          concurrencyRetries: 3,
          categories: NO_CATEGORIES,
          batchSize: 10,
          retentionDue: NEVER_DUE,
          redactions: undefined,
          ledger: null,
          entry: { ...ended, committed: false },
          record,
        });
      await expect(given(true)).rejects.toBe(newer);
      expect(await given(false)).toEqual({ waits: newer });
    });

    it("waits for newer code that may keep the person restricted, and holds up nobody after it", async () => {
      const { reconciliation, storage } = await setUp({
        entries: [
          { ...ended, fingerprints: ["f-c-1"], committed: false },
          entry("c-2", "e-2", at(20)),
        ],
        persons: ["c-1", "c-2"],
        intentions: {
          ...withoutLedger({
            ids: createSequentialIdGenerator(),
            clock: createFixedClock(NOW),
          }),
          asked: async () => {
            throw new ForgetLedgerEntryAheadError({
              eventId: "x-1",
              field: "consent",
              type: null,
            });
          },
        },
      });
      await storage.personalKeys.retain("c-1", "f-c-1", { since: at(0), lastActiveAt: at(0) });
      expect(await reconciliation.reconcile(NOW)).toBe(1);
      expect(await storage.personalKeys.list("c-1")).toHaveLength(1);
      expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    });
  });
});

describe("applyEntryAgain", () => {
  it("refuses, applying nothing, an entry of any kind that records a field only newer code knows", async () => {
    const storage = await memory().createStorage();
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const newer = {
      ...entry("c-1", "x-1", at(1)),
      redaction: { events: [] },
      consent: { purpose: "marketing" },
    };
    const refused = applyEntryAgain({
      recipients: NO_RECIPIENTS,
      storage,
      intentions: withoutLedger({ ids, clock }),
      ids,
      clock,
      logger: silentLogger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      retentionDue: NEVER_DUE,
      redactions: undefined,
      ledger: null,
      entry: newer,
      record: false,
    });
    await expect(refused).rejects.toEqual(
      new ForgetLedgerEntryAheadError({ eventId: "x-1", field: "consent", type: null }),
    );
  });
});

describe("forgetAgain", () => {
  it("refuses an entry without a person's id", async () => {
    const storage = await memory().createStorage();
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const refused = forgetAgain({
      recipients: NO_RECIPIENTS,
      storage,
      intentions: withoutLedger({ ids, clock }),
      ids,
      clock,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      entry: { personId: "" },
      retentionDue: NEVER_DUE,
      record: true,
    });
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(refused).rejects.toThrow("forgetting again needs the id of the person");
  });

  it("refuses, writing nothing, to forget again a category only newer code declares", async () => {
    const storage = await memory().createStorage();
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("1"));
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const refused = forgetAgain({
      recipients: NO_RECIPIENTS,
      storage,
      intentions: withoutLedger({ ids, clock }),
      ids,
      clock,
      concurrencyRetries: 3,
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
      batchSize: 10,
      entry: { personId: "c-1", eventId: "e-1", categories: ["profile"] },
      retentionDue: NEVER_DUE,
      record: true,
    });
    await expect(refused).rejects.toEqual(new CategoryAheadError("profile"));
    expect(await storage.personalKeys.list("c-1")).toHaveLength(1);
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("refuses, forgetting nobody, an entry that records a field only newer code knows", async () => {
    const storage = await memory().createStorage();
    await keyed(storage, ["c-1"]);
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const newer = { ...entry("c-1", "e-1", at(1)), consent: { purpose: "marketing" } };
    const refused = forgetAgain({
      recipients: NO_RECIPIENTS,
      storage,
      intentions: withoutLedger({ ids, clock }),
      ids,
      clock,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      entry: newer,
      retentionDue: NEVER_DUE,
      record: true,
    });
    await expect(refused).rejects.toEqual(
      new ForgetLedgerEntryAheadError({ eventId: "e-1", field: "consent", type: null }),
    );
    expect(await storage.personalKeys.list("c-1")).toHaveLength(1);
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("takes no transaction for a person it has nothing to forget", async () => {
    const storage = await memory().createStorage();
    let transactions = 0;
    const counted: Storage = {
      ...storage,
      transact: (work) => {
        transactions += 1;
        return storage.transact(work);
      },
    };
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const run = (entry: ForgetAgainEntry) =>
      forgetAgain({
        recipients: NO_RECIPIENTS,
        storage: counted,
        intentions: withoutLedger({ ids, clock }),
        ids,
        clock,
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        batchSize: 10,
        entry,
        retentionDue: NEVER_DUE,
        record: true,
      });
    expect(await run({ personId: "c-1", eventId: "e-1" })).toBeNull();
    expect(transactions).toBe(0);
    await keyed(storage, ["c-1"]);
    // An entry that records a disclosure forgets nothing, though the person has keys.
    expect(
      await run({ personId: "c-1", eventId: "e-1", disclosure: { port: "customer.mailer" } }),
    ).toBeNull();
    expect(transactions).toBe(0);
    expect(await run({ personId: "c-1", eventId: "e-1" })).not.toBeNull();
    expect(transactions).toBe(1);
  });

  it("forgets again after an objection what an earlier forgetting kept that the objection reaches, until it is gone", async () => {
    const storage = await memory().createStorage();
    const said = {
      retention: "30d",
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    } as const;
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          census: { basis: "public-task", ...said },
          invoices: { basis: "legal-obligation", ...said },
        },
      },
      retention: null,
    });
    await storage.personalKeys.add("c-1", "census", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("2"));
    for (const fingerprint of ["f-1", "f-2"]) {
      await storage.personalKeys.retain("c-1", fingerprint, { since: at(0), lastActiveAt: at(0) });
    }
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const run = (entry: ForgetAgainEntry) =>
      forgetAgain({
        recipients: NO_RECIPIENTS,
        storage,
        intentions: withoutLedger({ ids, clock }),
        ids,
        clock,
        concurrencyRetries: 3,
        categories,
        batchSize: 10,
        entry,
        retentionDue: NEVER_DUE,
        record: false,
      });
    const asked = { personId: "c-1", categories: ["census", "invoices"], reason: "objection" };
    // A request ends nothing a forgetting kept.
    expect(await run({ ...asked, reason: "requested" })).toBeNull();
    expect(
      (await run({ ...asked, eventId: "e-1", forgottenAt: at(1) } as ForgetAgainEntry))?.payload,
    ).toMatchObject({
      reason: "objection",
      whole: false,
      categories: ["census"],
      retained: ["invoices"],
      fingerprints: ["f-1"],
    });
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "invoices",
    ]);
    expect(await run(asked as ForgetAgainEntry)).toBeNull();
  });

  it("forgets again only the categories the entry asked for, while one of them still has a key in force", async () => {
    const storage = await memory().createStorage();
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "consent",
            retention: "30d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
          invoices: {
            basis: "legal-obligation",
            retention: "30d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      },
      retention: null,
    });
    await storage.personalKeys.add("c-1", "default", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("2"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("3"));
    await storage.personalKeys.retain("c-1", "f-3", { since: at(0), lastActiveAt: at(0) });
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const run = (asked: readonly string[] | null) =>
      forgetAgain({
        recipients: NO_RECIPIENTS,
        storage,
        intentions: withoutLedger({ ids, clock }),
        ids,
        clock,
        concurrencyRetries: 3,
        categories,
        batchSize: 10,
        entry: { personId: "c-1", eventId: "e-1", categories: asked },
        retentionDue: NEVER_DUE,
        record: false,
      });
    expect(await run([])).toBeNull();
    expect(await run(["orders"])).toBeNull();
    expect(await run(["invoices"])).toBeNull();
    expect((await run(["profile", "orders"]))?.payload).toMatchObject({
      reason: "requested",
      whole: false,
      categories: ["profile"],
      retained: [],
    });
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
      "invoices",
    ]);
    expect(await run(["profile"])).toBeNull();
    expect((await run(null))?.payload).toMatchObject({
      whole: true,
      categories: ["default", "profile"],
    });
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "invoices",
    ]);
    expect(await run(null)).toBeNull();
  });

  it("commits again a category's retention only while it would still end the keys it names, destroying those alone", async () => {
    const storage = await memory().createStorage();
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "consent",
            retention: "30d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
          invoices: {
            basis: "legal-obligation",
            retention: "30d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      },
      retention: null,
    });
    await storage.personalKeys.add("c-1", "default", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("3"));
    await storage.persons.record({
      person: "c-1",
      position: 1,
      lastActiveAt: at(0),
      forgottenAt: null,
    });
    const asked: (readonly string[] | null)[] = [];
    let due = false;
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const run = (entry: ForgetAgainEntry) =>
      forgetAgain({
        recipients: NO_RECIPIENTS,
        storage,
        intentions: withoutLedger({ ids, clock }),
        ids,
        clock,
        concurrencyRetries: 3,
        categories,
        batchSize: 10,
        entry,
        retentionDue: async (_stores, _person, _now, keys) => {
          asked.push(keys === null ? null : keys.map(({ key }) => key.fingerprint));
          return due;
        },
        record: false,
      });
    const entry: ForgetAgainEntry = {
      personId: "c-1",
      eventId: "e-1",
      forgottenAt: at(0),
      reason: "retention",
      categories: ["invoices"],
      fingerprints: ["f-3"],
    };
    expect(await run(entry)).toBeNull();
    expect(asked).toEqual([["f-3"]]);
    due = true;
    expect(
      (await run({ personId: "c-1", reason: "retention", categories: ["invoices"] }))?.payload,
    ).toMatchObject({
      reason: "retention",
      whole: false,
      categories: ["invoices"],
      retained: [],
      fingerprints: ["f-3"],
    });
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
    ]);
    expect(await run(entry)).toBeNull();
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("4"));
    asked.length = 0;
    expect((await run({ personId: "c-1", reason: "retention" }))?.payload).toMatchObject({
      whole: true,
    });
    expect(asked).toEqual([null, null]);
  });

  const ledgered = async () => {
    const base = await memory().createStorage();
    let transactions = 0;
    const beforeTransaction: (() => Promise<void>)[] = [];
    const storage: Storage = {
      ...base,
      transact: async (work) => {
        transactions += 1;
        await beforeTransaction.shift()?.();
        return base.transact(work);
      },
    };
    const recorded: ForgetLedgerEntry[] = [];
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    let down = false;
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: boundForgetLedger({
        ledger: {
          readMark: async () => [],
          raiseMark: async () => undefined,
          clear: async () => true,
          fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
          append: async (entries) => {
            if (down) throw new Error("ledger is down");
            recorded.push(...entries);
          },
          read: async () => [],
          readLanded: async () => [],
        },
        timeoutMs: 1_000,
        clock,
      }),
      ids,
      clock,
      logger: silentLogger,
    });
    const run = (entry: ForgetAgainEntry) =>
      forgetAgain({
        recipients: NO_RECIPIENTS,
        storage,
        intentions,
        ids,
        clock,
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        batchSize: 10,
        entry,
        retentionDue: NEVER_DUE,
        record: true,
      });
    return {
      storage,
      recorded,
      run,
      intentions,
      ids,
      clock,
      transactions: () => transactions,
      beforeTransaction: (step: () => Promise<void>) => beforeTransaction.push(step),
      fail: () => {
        down = true;
      },
    };
  };

  it("records a whole entry from elsewhere in the ledger as it is, then commits it under its id", async () => {
    const { storage, recorded, run } = await ledgered();
    await keyed(storage, ["c-1", "c-2"]);
    const whole: ForgetLedgerEntry = { ...entry("c-1", "e-1", at(3)), fingerprints: ["f-c-1"] };
    const unrecorded = entry("c-2", "e-2", at(4));
    expect(await run(whole)).toMatchObject({ event: { id: "e-1", timestamp: at(3) } });
    expect(await run(unrecorded)).toMatchObject({ event: { id: "e-2" } });
    expect(recorded).toEqual([
      { ...whole, committed: false },
      { ...unrecorded, committed: false },
    ]);
    expect(recorded[1]).not.toHaveProperty("fingerprints");
  });

  it("takes an intention of its own for a bare id, naming the key the person holds, and none for one who holds none", async () => {
    const { storage, recorded, run } = await ledgered();
    await keyed(storage, ["c-1"]);
    expect(await run({ personId: "c-2" })).toBeNull();
    expect(await run({ personId: "c-1", eventId: "elsewhere" })).toMatchObject({
      event: { id: "id-2", payload: { reason: "requested", fingerprints: ["f-c-1"] } },
    });
    expect(recorded).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: "id-2",
        forgottenAt: NOW.toISOString(),
        reason: "requested",
        fingerprints: ["f-c-1"],
        committed: false,
      },
    ]);
  });

  it("forgets nobody while the ledger does not take the entry", async () => {
    const { storage, run, fail } = await ledgered();
    await keyed(storage, ["c-1"]);
    fail();
    await expect(run({ ...entry("c-1", "e-1", at(3)) })).rejects.toBeInstanceOf(
      ForgetLedgerUnavailableError,
    );
    await expect(run({ personId: "c-1" })).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("leaves a key the entry does not name, and a person a store holds the forgetting of", async () => {
    const { storage, run } = await ledgered();
    await keyed(storage, ["c-1"]);
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-other"] })).toBeNull();
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-c-1"] })).not.toBeNull();
    await keyed(storage, ["c-1"]);
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-c-1"] })).toBeNull();
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
  });

  it("leaves a key the entry does not name without a transaction", async () => {
    const { storage, run, transactions } = await ledgered();
    await keyed(storage, ["c-1"]);
    const keying = transactions();
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-other"] })).toBeNull();
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: [] })).toBeNull();
    expect(transactions()).toBe(keying);
  });

  it("leaves an entry naming no keys whose forgetting the store holds, whatever key the person holds", async () => {
    const { storage, run } = await ledgered();
    await keyed(storage, ["c-1"]);
    const legacy = entry("c-1", "e-1", at(3));
    expect(await run(legacy)).not.toBeNull();
    await keyed(storage, ["c-1"]);
    expect(await run(legacy)).toBeNull();
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
  });

  it("takes an intention of its own for an entry missing its id, its time or its reason", async () => {
    const { storage, recorded, run } = await ledgered();
    await keyed(storage, ["c-1", "c-2", "c-3"]);
    const { forgottenAt, eventId } = entry("c-1", "e-1", at(3));
    await run({ personId: "c-1", eventId, reason: "requested" });
    await run({ personId: "c-2", forgottenAt, reason: "requested" });
    await run({ personId: "c-3", eventId: "e-3", forgottenAt });
    expect(
      recorded.map(({ personId, eventId: id, forgottenAt: at, reason }) => [
        personId,
        id,
        at,
        reason,
      ]),
    ).toEqual([
      ["c-1", "id-2", NOW.toISOString(), "requested"],
      ["c-2", "id-4", NOW.toISOString(), "requested"],
      ["c-3", "id-6", NOW.toISOString(), "requested"],
    ]);
  });

  it("takes a new intention for a bare id when the person is given a key between the intention and the commit", async () => {
    const { storage, recorded, run, beforeTransaction } = await ledgered();
    await keyed(storage, ["c-1"]);
    beforeTransaction(async () => {
      await storage.personalKeys.remove("c-1", "f-c-1");
      await storage.personalKeys.add("c-1", "default", {
        key: "k-2",
        fingerprint: "f-2",
        kid: null,
      });
    });
    expect(await run({ personId: "c-1" })).toMatchObject({
      event: { id: "id-3", payload: { fingerprints: ["f-2"] } },
    });
    expect(recorded.map(({ eventId, fingerprints }) => [eventId, fingerprints])).toEqual([
      ["id-2", ["f-c-1"]],
      ["id-3", ["f-2"]],
    ]);
  });

  it("records nothing as it reconciles: the entries are the ledger's own", async () => {
    const { storage, recorded, intentions, ids, clock } = await ledgered();
    await keyed(storage, ["c-1"]);
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      ledger: recordingLedger([{ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-c-1"] }]).ledger,
      intentions,
      retentionDue: NEVER_DUE,
      storage,
      ids,
      clock,
      logger: silentLogger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(recorded).toEqual([]);
  });

  it("forgets nobody whose key went between its check and its transaction", async () => {
    const { storage, run, beforeTransaction } = await ledgered();
    await keyed(storage, ["c-1"]);
    beforeTransaction(async () => {
      await storage.personalKeys.remove("c-1", "f-c-1");
    });
    expect(await run({ ...entry("c-1", "e-1", at(3)), fingerprints: ["f-c-1"] })).toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("forgets nobody again whom another instance forgot under its intention meanwhile", async () => {
    const { storage, recorded, run, beforeTransaction } = await ledgered();
    await keyed(storage, ["c-1"]);
    beforeTransaction(async () => {
      const [intended] = recorded;
      if (intended !== undefined) await run(intended);
      await keyed(storage, ["c-1"]);
    });
    expect(await run({ personId: "c-1" })).toBeNull();
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(({ id }) => id),
    ).toEqual([recorded[0]?.eventId]);
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
  });
});

describe("an entry the reconciliation leaves to apply later, in a ledger kept for keepFor", () => {
  const KEEP_FOR_MS = 4 * 60 * 60_000;
  const HALF_MS = KEEP_FOR_MS / 2;
  // For a category no code of now declares, as one newer code recorded.
  const waiting = { ...entry("c-1", "e-1", NOW.toISOString()), categories: ["profile"] };

  const setUpKept = async (
    keepForMs: number | null = KEEP_FOR_MS,
    {
      entries = [waiting],
      categories = NO_CATEGORIES,
      reconcileEveryMs = EVERY,
      pageSize,
      logger = silentLogger,
    }: {
      readonly entries?: readonly ForgetLedgerEntry[];
      readonly categories?: typeof NO_CATEGORIES;
      readonly reconcileEveryMs?: number;
      readonly pageSize?: number;
      readonly logger?: Logger;
    } = {},
  ) => {
    const storage = await memory().createStorage();
    const clock = createFixedClock(NOW);
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    await ledger.append(entries);
    // Which reads by landing fail, counted from when the test last set it.
    let readsSince = 0;
    let fails: (read: number) => boolean = () => false;
    const failReads = (which: (read: number) => boolean): void => {
      readsSince = 0;
      fails = which;
    };
    let transactionsFail: { readonly error: Error; left: number } | null = null;
    let appendsFail = false;
    const ids = createSequentialIdGenerator({ prefix: "carried" });
    // The reconciliation of the code given, over the same database and ledger.
    const reconciliationOf = (code: typeof NO_CATEGORIES) =>
      createForgetLedgerReconciliation({
        recipients: NO_RECIPIENTS,
        intentions: createForgetIntentions({
          categories: unrecordedCategories,
          ledger: boundForgetLedger({
            ledger: {
              ...ledger,
              append: async (appended) => {
                if (appendsFail) throw new Error("ledger takes no entry");
                return ledger.append(appended);
              },
            },
            timeoutMs: 1_000,
            clock,
          }),
          ids,
          clock,
          logger: silentLogger,
        }),
        retentionDue: NEVER_DUE,
        ledger: {
          ...ledger,
          readLanded: async (args) => {
            readsSince += 1;
            if (fails(readsSince)) throw new Error("ledger is down");
            return ledger.readLanded(args);
          },
        },
        storage: {
          ...storage,
          transact: (work) => {
            if (transactionsFail === null || transactionsFail.left === 0)
              return storage.transact(work);
            transactionsFail.left -= 1;
            return Promise.reject(transactionsFail.error);
          },
        },
        ids,
        clock,
        logger,
        concurrencyRetries: 3,
        categories: code,
        batchSize: 10,
        reconcileEveryMs,
        keepForMs,
        ...(pageSize === undefined ? {} : { pageSize }),
      });
    const reconciliation = reconciliationOf(categories);
    const reconcileAt = (ms: number) => reconciliation.reconcile(new Date(NOW.getTime() + ms));
    return {
      storage,
      ledger,
      reconciliation,
      reconcileAt,
      reconciliationOf,
      failReads,
      reads: () => readsSince,
      failTransactions: (
        error: Error = new Error("database is down"),
        times = Number.POSITIVE_INFINITY,
      ) => {
        transactionsFail = { error, left: times };
      },
      failAppends: () => {
        appendsFail = true;
      },
    };
  };

  const carried = (eventId: string, ms: number): ForgetLedgerEntry => ({
    ...waiting,
    eventId,
    forgottenAt: new Date(NOW.getTime() + ms).toISOString(),
    appliedAgain: { eventId: "e-1", forgottenAt: waiting.forgottenAt, committed: true },
    committed: false,
  });

  it("is copied under a later time once half of keepFor old, and once more each half after, the copy naming it", async () => {
    const { ledger, reconciliation, reconcileAt } = await setUpKept();
    await reconcileAt(HALF_MS - 1);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting]);

    await reconcileAt(HALF_MS);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting, carried("carried-1", HALF_MS)]);
    // The copy is read as the entry it names, which waits as it does.
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });

    await reconcileAt(KEEP_FOR_MS - 1);
    expect(await ledger.read({ limit: 10 })).toHaveLength(2);
    await reconcileAt(KEEP_FOR_MS);
    expect(await ledger.read({ limit: 10 })).toEqual([
      waiting,
      carried("carried-1", HALF_MS),
      carried("carried-2", KEEP_FOR_MS),
    ]);
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });
  });

  it("is copied once keepFor less reconcileEvery old, when that comes before half of keepFor", async () => {
    const keepForMs = 8 * 60_000;
    const carriedAtMs = keepForMs - DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS;
    const { ledger, reconcileAt } = await setUpKept(keepForMs, {
      reconcileEveryMs: DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
    });
    await reconcileAt(carriedAtMs - 1);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting]);
    // The round after, one reconcileEvery later, still finds it before keepFor.
    await reconcileAt(carriedAtMs);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting, carried("carried-1", carriedAtMs)]);
  });

  it("is not copied again while its copy is young", async () => {
    const { ledger, reconcileAt } = await setUpKept();
    await reconcileAt(HALF_MS);
    await reconcileAt(HALF_MS + 1_000);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting, carried("carried-1", HALF_MS)]);
  });

  it("is not copied again by a round that fails between it and its young copy, nor by one that cannot read on from there", async () => {
    // One entry a page, so the read fails between the entry and its copy.
    const { ledger, reconcileAt, failReads } = await setUpKept(KEEP_FOR_MS, { pageSize: 1 });
    await reconcileAt(HALF_MS);
    failReads((read) => read === 2);
    expect(await reconcileAt(HALF_MS + 1_000)).toEqual({ failed: new Error("ledger is down") });
    failReads((read) => read >= 2);
    expect(await reconcileAt(HALF_MS + 2_000)).toEqual({ failed: new Error("ledger is down") });
    expect(await ledger.read({ limit: 10 })).toEqual([waiting, carried("carried-1", HALF_MS)]);
  });

  it("is copied from its copy by a round that fails between them once the copy is old enough", async () => {
    const { ledger, reconcileAt, failReads } = await setUpKept(KEEP_FOR_MS, { pageSize: 1 });
    await reconcileAt(HALF_MS);
    failReads((read) => read === 2);
    expect(await reconcileAt(KEEP_FOR_MS)).toEqual({ failed: new Error("ledger is down") });
    expect(await ledger.read({ limit: 10 })).toEqual([
      waiting,
      carried("carried-1", HALF_MS),
      carried("carried-2", KEEP_FOR_MS),
    ]);
  });

  it("is not copied again by a round that fails before its young copy, however many pages past the failure the copy lies", async () => {
    const lacked = entry("c-2", "e-2", NOW.toISOString());
    const { ledger, reconcileAt, failReads } = await setUpKept(KEEP_FOR_MS, {
      entries: [waiting, lacked],
      pageSize: 1,
    });
    await reconcileAt(HALF_MS);
    failReads((read) => read === 2);
    expect(await reconcileAt(HALF_MS + 1_000)).toEqual({ failed: new Error("ledger is down") });
    expect(await ledger.read({ limit: 10 })).toEqual([
      waiting,
      lacked,
      carried("carried-1", HALF_MS),
    ]);
  });

  it("is looked for past a failed read page by page, up to the first short one", async () => {
    const { reconcileAt, failReads, reads } = await setUpKept(KEEP_FOR_MS, {
      entries: [waiting, entry("c-2", "e-2", NOW.toISOString())],
      pageSize: 2,
    });
    await reconcileAt(HALF_MS);
    failReads((read) => read === 2);
    await reconcileAt(HALF_MS + 1_000);
    // The first page, the one that fails, and the copy's alone, which is short.
    expect(reads()).toBe(3);
  });

  it("is copied from the last copy once the store erased it on its own", async () => {
    const { ledger, reconcileAt } = await setUpKept();
    await reconcileAt(HALF_MS);
    await ledger.prune?.({ before: new Date(NOW.getTime() + 1).toISOString() });
    await reconcileAt(KEEP_FOR_MS);
    expect(await ledger.read({ limit: 10 })).toEqual([
      carried("carried-1", HALF_MS),
      carried("carried-2", KEEP_FOR_MS),
    ]);
  });

  it("is copied by a round that fails on newer code, as each entry read after it that the database lacks is", async () => {
    // Forgotten in a category only newer code declares: applying it again fails the round.
    const ahead = { ...entry("c-1", "e-1", NOW.toISOString()), categories: ["profile"] };
    const lacked = entry("c-2", "e-2", NOW.toISOString());
    const held = entry("c-3", "e-3", NOW.toISOString());
    const { storage, ledger, reconcileAt } = await setUpKept(KEEP_FOR_MS, {
      entries: [ahead, lacked, held],
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    for (const [person, id] of [
      ["c-1", "e-1"],
      ["c-3", "e-3"],
    ] as const) {
      await storage.eventStore.append({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: person,
        expectedVersion: 0,
        events: [
          pendingEvent({ aggregateType: BOUNDA_AGGREGATE, aggregateId: person, version: 1, id }),
        ],
      });
    }
    expect(await reconcileAt(HALF_MS)).toEqual({ failed: new CategoryAheadError("profile") });
    await reconcileAt(HALF_MS + 1_000);
    expect(await ledger.read({ limit: 10 })).toEqual([
      ahead,
      lacked,
      held,
      {
        ...lacked,
        eventId: "carried-1",
        forgottenAt: new Date(NOW.getTime() + HALF_MS).toISOString(),
        appliedAgain: { eventId: "e-2", forgottenAt: lacked.forgottenAt, committed: true },
        committed: false,
      },
    ]);
  });

  it("is not copied again while its young copy stands for it, though the copy landed before it", async () => {
    const copy = carried("copied", HALF_MS);
    const { ledger, reconcileAt } = await setUpKept(KEEP_FOR_MS, { entries: [copy, waiting] });
    await reconcileAt(HALF_MS + 1_000);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting, copy]);
  });

  it("is never an intention left for being young, though older than a short keepFor copies at", async () => {
    const young = intended("c-2", "e-2", NOW.toISOString());
    const { ledger, reconcileAt } = await setUpKept(4_000, {
      entries: [young],
      reconcileEveryMs: 1_000,
    });
    await reconcileAt(FORGET_LEDGER_GRACE_MS - 1);
    expect(await ledger.read({ limit: 10 })).toEqual([young]);
  });

  it("is neither a refused redaction's intention nor its withdrawal in a round that fails on newer code", async () => {
    const ahead = { ...entry("c-1", "e-1", NOW.toISOString()), categories: ["profile"] };
    const intention = {
      ...intended("c-2", "r-1", NOW.toISOString()),
      redaction: {
        events: [{ id: "e-2", aggregateType: "c", aggregateId: "c-2", type: "T", fields: ["f"] }],
      },
    };
    const withdrawal = { ...withdrawalOf(intention), committed: false as const };
    const { storage, ledger, reconcileAt } = await setUpKept(KEEP_FOR_MS, {
      entries: [ahead, intention, withdrawal],
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          version: 1,
          id: "e-1",
        }),
      ],
    });
    expect(await reconcileAt(HALF_MS)).toEqual({ failed: new CategoryAheadError("profile") });
    expect(await ledger.read({ limit: 10 })).toEqual([ahead, intention, withdrawal]);
  });

  it("is not what a round makes of an entry it fails to apply for any reason but newer code", async () => {
    const lacked = entry("c-2", "e-2", NOW.toISOString());
    const { storage, ledger, reconcileAt, failTransactions } = await setUpKept(KEEP_FOR_MS, {
      entries: [lacked],
    });
    await keyed(storage, ["c-2"]);
    failTransactions();
    expect(await reconcileAt(HALF_MS)).toEqual({ failed: new Error("database is down") });
    expect(await ledger.read({ limit: 10 })).toEqual([lacked]);
  });

  // A restriction asked whose commit no ledger read, which a round commits once it read every store.
  const asked = (personId: string, eventId: string): ForgetLedgerEntry => ({
    ...intended(personId, eventId, NOW.toISOString()),
    restriction: {
      type: "ProcessingRestricted",
      payload: {
        personId,
        ground: "legal-claims",
        categories: null,
        callsOff: [],
        restrictions: [],
      },
    },
  });
  const copiedOf = async (ledger: ForgetLedger) =>
    (await ledger.read({ limit: 10 })).map(({ appliedAgain }) => appliedAgain?.eventId ?? null);

  it("is a restriction asked read before the entry on which the round met newer code, which the round does not commit", async () => {
    const ahead = { ...entry("c-1", "e-1", NOW.toISOString()), categories: ["profile"] };
    const { storage, ledger, reconcileAt } = await setUpKept(KEEP_FOR_MS, {
      entries: [asked("c-2", "r-2"), ahead],
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          version: 1,
          id: "e-1",
        }),
      ],
    });
    expect(await reconcileAt(HALF_MS)).toEqual({ failed: new CategoryAheadError("profile") });
    expect(await storage.persons.restrictions("c-2")).toEqual([]);
    expect(await copiedOf(ledger)).toEqual([null, null, "r-2"]);
  });

  it("is a restriction known by a copy carried of it read before the entry on which the round met newer code, unless the copy names it read committed, which the round commits as it does that entry", async () => {
    const ahead = { ...entry("c-1", "e-1", NOW.toISOString()), categories: ["profile"] };
    for (const [committed, restricted, copied] of [
      [true, 1, ["r-2", null]],
      [false, 0, ["r-2", null, "r-2"]],
    ] as const) {
      const copy: ForgetLedgerEntry = {
        ...asked("c-2", "copy-2"),
        forgottenAt: new Date(NOW.getTime() - 1_000).toISOString(),
        appliedAgain: {
          eventId: "r-2",
          forgottenAt: new Date(NOW.getTime() - 2_000).toISOString(),
          ...(committed ? { committed } : {}),
        },
      };
      const { storage, ledger, reconcileAt } = await setUpKept(KEEP_FOR_MS, {
        entries: [copy, ahead],
        categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
      });
      await storage.eventStore.append({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: BOUNDA_AGGREGATE,
            aggregateId: "c-1",
            version: 1,
            id: "e-1",
          }),
        ],
      });
      expect(await reconcileAt(HALF_MS)).toEqual({ failed: new CategoryAheadError("profile") });
      expect(await storage.persons.restrictions("c-2")).toHaveLength(restricted);
      expect(await copiedOf(ledger)).toEqual(copied);
    }
  });

  it("is each restriction asked from the one whose commit fails on, on newer code or for any other reason, none of them committed by that round", async () => {
    for (const error of [new CategoryAheadError("profile"), new Error("database is down")]) {
      const { storage, ledger, reconcileAt, failTransactions } = await setUpKept(KEEP_FOR_MS, {
        entries: [asked("c-1", "r-1"), asked("c-2", "r-2")],
      });
      failTransactions(error, 1);
      expect(await reconcileAt(HALF_MS)).toEqual({ failed: error });
      expect(await storage.persons.restrictions("c-2")).toEqual([]);
      expect(await copiedOf(ledger)).toEqual([null, null, "r-1", "r-2"]);
    }
  });

  it("is a restriction asked read in a round whose read of a store failed after it, which the round does not commit, and the round after commits from its copy once the store erased it", async () => {
    const { storage, ledger, reconcileAt, failReads } = await setUpKept(KEEP_FOR_MS, {
      entries: [asked("c-2", "r-2")],
      pageSize: 1,
    });
    failReads((read) => read === 2);
    expect(await reconcileAt(HALF_MS)).toEqual({ failed: new Error("ledger is down") });
    expect(await storage.persons.restrictions("c-2")).toEqual([]);
    expect(await copiedOf(ledger)).toEqual([null, "r-2"]);
    await ledger.prune?.({ before: new Date(NOW.getTime() + 1).toISOString() });
    failReads(() => false);
    expect(await reconcileAt(HALF_MS + FORGET_LEDGER_GRACE_MS)).toBe(1);
    expect(await storage.persons.restrictions("c-2")).toMatchObject([{ by: "r-2" }]);
  });

  // Code that declares the category a round of the code before it met as newer code's.
  const NEWER_CODE = buildPersonalCategories({
    module: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        profile: {
          basis: "consent",
          retention: "30d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    retention: null,
  });
  const restrictedAt = new Date(NOW.getTime() - 3_000).toISOString();
  const lifts = [{ by: "r-2", ground: "legal-claims" as const, category: null }];
  const lifted: ForgetLedgerEntry = {
    ...entry("c-2", "l-2", new Date(NOW.getTime() - 1_000).toISOString()),
    restriction: {
      type: "ProcessingRestrictionLifted",
      payload: {
        personId: "c-2",
        grounds: ["legal-claims"],
        categories: null,
        lifts,
        restrictions: [],
      },
    },
  };
  const announced: ForgetLedgerEntry = {
    ...lifted,
    restriction: {
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "c-2",
        grounds: ["legal-claims"],
        categories: null,
        liftsAt: "2026-06-01T00:00:00.000Z",
        lifts,
        replaces: [],
      },
    },
  };

  // c-2 restricted, c-1 forgotten in a category only newer code declares, its event held, and
  // `change` of c-2's restrictions, which the database lacks: a round of the code before meets
  // newer code on the forgetting and leaves the change to its copy. Unless `erasedBefore` is
  // `false`, the store erases every entry but the copy on its own before newer code runs.
  const metBefore = async (change: ForgetLedgerEntry, erasedBefore = true) => {
    const kept = await setUpKept(KEEP_FOR_MS, {
      entries: [
        {
          ...entry("c-2", "r-2", restrictedAt),
          restriction: {
            type: "ProcessingRestricted",
            payload: {
              personId: "c-2",
              ground: "legal-claims",
              categories: null,
              callsOff: [],
              restrictions: [{ ground: "legal-claims", categories: null, since: restrictedAt }],
            },
          },
        },
        {
          ...entry("c-1", "e-1", new Date(NOW.getTime() - 2_000).toISOString()),
          categories: ["profile"],
        },
        change,
      ],
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    await kept.storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          version: 1,
          id: "e-1",
        }),
      ],
    });
    expect(await kept.reconcileAt(HALF_MS)).toEqual({ failed: new CategoryAheadError("profile") });
    expect(await kept.storage.persons.restrictions("c-2")).toHaveLength(1);
    expect(await copiedOf(kept.ledger)).toEqual([null, null, null, "l-2"]);
    if (erasedBefore) await kept.ledger.prune?.({ before: NOW.toISOString() });
    const newer = kept.reconciliationOf(NEWER_CODE);
    const newerAt = (ms: number) => newer.reconcile(new Date(NOW.getTime() + ms));
    return { ...kept, newer, newerAt };
  };
  // Once the copy, an intention, is past the grace a reconciliation gives one.
  const AFTER_GRACE = HALF_MS + FORGET_LEDGER_GRACE_MS;
  const changesOf = async (storage: Storage, personId: string) =>
    (
      await storage.eventStore.load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: personId })
    ).events.map(({ id, type }) => [id, type]);

  it("is a lift the ledger read committed, which code that applies what the round met commits again from the copy alone", async () => {
    const { storage, newerAt } = await metBefore(lifted);
    await newerAt(AFTER_GRACE);
    expect(await storage.persons.restrictions("c-2")).toEqual([]);
    expect(await changesOf(storage, "c-2")).toEqual([
      ["r-2", "ProcessingRestricted"],
      ["l-2", "ProcessingRestrictionLifted"],
    ]);
  });

  it("is a lift announced the ledger read committed, which code that applies what the round met commits again from the copy alone", async () => {
    const { storage, newerAt } = await metBefore(announced);
    await newerAt(AFTER_GRACE);
    expect(await changesOf(storage, "c-2")).toEqual([
      ["r-2", "ProcessingRestricted"],
      ["l-2", "ProcessingRestrictionLiftAnnounced"],
    ]);
    expect((await storage.scheduler.list()).map(({ executeAt }) => executeAt)).toEqual([
      "2026-06-01T00:00:00.000Z",
    ]);
  });

  it("is a lift or an announcement the ledger never read committed, which its copy leaves uncommitted, the person restricted", async () => {
    for (const change of [lifted, announced]) {
      const { storage, ledger, newerAt } = await metBefore({ ...change, committed: false });
      // A copy that says nothing of its commit, as one written before copies said it.
      expect((await ledger.read({ limit: 10 })).map(({ appliedAgain }) => appliedAgain)).toEqual([
        { eventId: "l-2", forgottenAt: change.forgottenAt },
      ]);
      await newerAt(AFTER_GRACE);
      expect(await storage.persons.restrictions("c-2")).toHaveLength(1);
      expect(await changesOf(storage, "c-2")).toEqual([["r-2", "ProcessingRestricted"]]);
      expect(await storage.scheduler.list()).toEqual([]);
    }
  });

  it("is a change committed again once though the store keeps it beside its copy, as when a keeper stopped before erasing it", async () => {
    for (const change of [lifted, announced]) {
      const { storage, newerAt } = await metBefore(change, false);
      await newerAt(AFTER_GRACE);
      expect(await newerAt(AFTER_GRACE + 1_000)).toBe(0);
      expect(await changesOf(storage, "c-2")).toEqual([
        ["r-2", "ProcessingRestricted"],
        ["l-2", change.restriction?.type],
      ]);
    }
  });

  it("is a change whose copy, committed again, tells no restore the change itself would not", async () => {
    for (const change of [lifted, announced]) {
      const { storage, newer, newerAt } = await metBefore(change);
      // Counted after the change and before its copy: the restore that lost the change.
      await storage.checkpointStore.set(RESTORE_COVERED, NOW.getTime());
      await newerAt(AFTER_GRACE);
      expect(await changesOf(storage, "c-2")).toHaveLength(2);
      expect(newer.undone()).toBe(0);
    }
  });

  it("is left as it was by a round that cannot write its copy, which fails with why, or logs why and fails with what failed first", async () => {
    const errors: unknown[] = [];
    const { ledger, reconcileAt, failReads, failAppends } = await setUpKept(KEEP_FOR_MS, {
      pageSize: 1,
      logger: loggingErrors(errors),
    });
    failAppends();
    expect(await reconcileAt(HALF_MS)).toEqual({
      failed: expect.any(ForgetLedgerUnavailableError),
    });
    failReads((read) => read === 2);
    expect(await reconcileAt(HALF_MS + 1_000)).toEqual({ failed: new Error("ledger is down") });
    const failed =
      "forget ledger could not be reconciled; persons a restored backup brought back are not forgotten yet";
    expect(errors).toEqual([
      failed,
      "forget ledger's entries left to apply later could not be carried",
      failed,
    ]);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting]);
  });

  it("is never copied in a ledger that keeps every entry", async () => {
    const { ledger, reconcileAt } = await setUpKept(null);
    await reconcileAt(10 * KEEP_FOR_MS);
    expect(await ledger.read({ limit: 10 })).toEqual([waiting]);
  });
});

describe("the reconciliation's status and restores", () => {
  it("counts the entries its last reconciliation left to apply later, never one left for being young", async () => {
    const { reconciliation } = await setUp({
      entries: [
        { ...entry("c-1", "e-1", at(-5)), categories: ["profile"] },
        intended("c-2", "e-2", new Date(NOW.getTime() - 1_000).toISOString()),
        entry("c-3", "e-3", at(-4)),
      ],
    });
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.status()).toMatchObject({ waiting: 1, blocked: 0 });
  });

  it("says where it stands from the database's rows, that it read the ledger through, and nothing of what it left before its first reconciliation", async () => {
    const { storage, reconciliation } = await setUp({ entries: [entry("c-1", "e-1", at(-5))] });
    expect(await reconciliation.status()).toEqual({
      reconciled: false,
      appliedThrough: null,
      lastRunAt: null,
      held: null,
      waiting: null,
      blocked: null,
    });
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.status()).toEqual({
      reconciled: true,
      appliedThrough: at(-5),
      lastRunAt: NOW.toISOString(),
      held: null,
      waiting: 0,
      blocked: 0,
    });
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + 60_000);
    expect((await reconciliation.status()).held).toEqual({
      until: new Date(NOW.getTime() + 60_000).toISOString(),
      attempts: 0,
    });
    await storage.checkpointStore.remove(FORGET_LEDGER_HELD_UNTIL);
    await storage.checkpointStore.set(FORGET_LEDGER_ATTEMPTS, 1);
    expect((await reconciliation.status()).held).toEqual({
      until: new Date(0).toISOString(),
      attempts: 1,
    });
    await storage.checkpointStore.set(FORGET_LEDGER_ATTEMPTS, 2);
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + 60_000);
    expect((await reconciliation.status()).held).toEqual({
      until: new Date(NOW.getTime() + 60_000).toISOString(),
      attempts: 2,
    });
  });

  it("is due at once after a restore, and clears the copy's hold on the instance that found it first", async () => {
    const { storage, reconciliation } = await setUp({ entries: [] });
    await reconciliation.reconcile(NOW);
    expect(reconciliation.nextDueAt()).toBeNull();
    await storage.checkpointStore.set(FORGET_LEDGER_ATTEMPTS, 4);
    await storage.checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, NOW.getTime() + 3_600_000);
    await reconciliation.restored(false);
    expect(reconciliation.nextDueAt()).toEqual(NOW);
    expect(reconciliation.reconciled()).toBe(false);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_ATTEMPTS)).toBe(4);
    await reconciliation.restored(true);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_ATTEMPTS)).toBe(0);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL)).toBe(0);
    expect(await reconciliation.sweep(NOW)).toBe(0);
    expect(reconciliation.reconciled()).toBe(true);
  });

  it("stays behind a restore told while it ran, which it may have read from before, until the next run", async () => {
    let during: (() => Promise<void>) | undefined;
    const { reconciliation } = await setUp({
      entries: [],
      wrap: (storage) => ({
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          get: async (name) => {
            const run = during;
            during = undefined;
            await run?.();
            return storage.checkpointStore.get(name);
          },
        },
      }),
    });
    expect(reconciliation.behindRestore()).toBe(false);
    await reconciliation.restored(false);
    expect(reconciliation.behindRestore()).toBe(true);
    during = () => reconciliation.restored(false);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(during).toBeUndefined();
    expect(reconciliation.behindRestore()).toBe(true);
    expect(reconciliation.reconciled()).toBe(false);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reconciliation.behindRestore()).toBe(false);
    expect(reconciliation.reconciled()).toBe(true);
  });

  it("logs a hold it could not clear after a restore, and is due all the same", async () => {
    const storage = await memory().createStorage();
    const logged: unknown[][] = [];
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      ledger: recordingLedger([]).ledger,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      storage: {
        ...storage,
        checkpointStore: {
          ...storage.checkpointStore,
          get: () => Promise.reject(new Error("down")),
        },
      },
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: { ...silentLogger, error: (...args: unknown[]) => logged.push(args) },
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
    });
    await reconciliation.restored(true);
    expect(reconciliation.nextDueAt()).toEqual(NOW);
    expect(logged).toEqual([
      [
        "forget ledger's reconciliation hold could not be cleared",
        { error: expect.objectContaining({ message: "down" }) },
      ],
    ]);
  });
});

describe("the intention of a forgetting that waits for a lift", () => {
  const waiting: ForgetLedgerEntry = { ...intended("c-1", "e-1", at(10)), waitsForLift: true };
  const { committed: _, ...committed } = waiting;
  const restriction = (
    minute: number,
    categories: readonly ["default"] | null = null,
    ground: "legal-claims" | "objection-pending" = "legal-claims",
  ): ForgetLedgerEntry => ({
    ...entry("c-1", `r-${minute}`, at(minute)),
    restriction: {
      type: "ProcessingRestricted",
      payload: { personId: "c-1", ground, categories, callsOff: [], restrictions: [] },
    } as LedgerRestriction,
  });

  it("is left while the person is restricted, unlike a request's or one that committed", async () => {
    for (const [asked, forgotten] of [
      [waiting, 0],
      [intended("c-1", "e-1", at(10)), 1],
      [committed, 1],
    ] as const) {
      const { reconciliation, storage } = await setUp({ entries: [asked], persons: ["c-1"] });
      await storage.persons.restrict("c-1", {
        ground: "legal-claims",
        categories: null,
        since: new Date(at(5)),
        by: "r-0",
      });
      expect(await reconciliation.reconcile(NOW)).toBe(forgotten);
      expect((await storage.personalKeys.get("c-1", "default")) === null).toBe(forgotten === 1);
    }
  });

  it("is committed when nothing restricts the person", async () => {
    const { reconciliation } = await setUp({ entries: [waiting], persons: ["c-1"] });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
  });

  it("is left when the ledger holds a restriction made after it that the database has yet to read", async () => {
    for (const [asked, held, forgotten] of [
      [waiting, restriction(20), 0],
      [waiting, restriction(10), 0],
      // Dated before it committed, or by a clock running behind.
      [waiting, restriction(9.5), 0],
      [waiting, restriction(5), 1],
      [waiting, restriction(20, ["default"]), 0],
      [{ ...waiting, categories: ["other"] }, restriction(20, ["default"]), 1],
      [{ ...waiting, reason: "objection" }, restriction(20, ["default"], "objection-pending"), 1],
      [committed, restriction(20), 1],
    ] satisfies [ForgetLedgerEntry, ForgetLedgerEntry, number][]) {
      const ids = createSequentialIdGenerator();
      const clock = createFixedClock(NOW);
      const { reconciliation, storage } = await setUp({
        entries: [asked],
        persons: ["c-1"],
        categories: buildPersonalCategories({
          module: {
            laws: ["gdpr"],
            automatedDecisions: {},
            categories: {
              other: {
                basis: "consent",
                retention: "730d",
                purposes: ["Make offers"],
                holds: ["identifiers"],
                sources: ["data-subject"],
              },
            },
          } as unknown as PersonalDataModule,
          retention: null,
        }),
        intentions: {
          ...withoutLedger({ ids, clock }),
          asked: async () => [held as ChangeBeforeLift],
        },
      });
      await storage.transact(({ personalKeys }) =>
        personalKeys.add("c-1", "other", { key: "k-other", fingerprint: "f-other", kid: null }),
      );
      expect([held.eventId, await reconciliation.reconcile(NOW)]).toEqual([
        held.eventId,
        forgotten,
      ]);
    }
  });
});

describe("the intention of a forgetting that waits for a lift, beside an entry only newer code knows", () => {
  it("waits alone for that code: the entries after it are applied", async () => {
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const newer = new ForgetLedgerEntryAheadError({ eventId: "x-1", field: "consent", type: null });
    const { reconciliation, storage } = await setUp({
      entries: [
        { ...intended("c-1", "e-1", at(10)), waitsForLift: true },
        entry("c-2", "e-2", at(20)),
      ],
      persons: ["c-1", "c-2"],
      intentions: {
        ...withoutLedger({ ids, clock }),
        asked: async () => {
          throw newer;
        },
      },
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
  });
});

describe("the reconciliation of changes of restrictions", () => {
  const restricted = (
    personId: string,
    eventId: string,
    forgottenAt: string,
    restrictions: readonly { ground: "legal-claims"; categories: null; since: string }[],
  ): ForgetLedgerEntry => ({
    personId,
    eventId,
    forgottenAt,
    categories: null,
    reason: "requested",
    restriction: {
      type: "ProcessingRestricted",
      payload: { personId, ground: "legal-claims", categories: null, callsOff: [], restrictions },
    },
  });

  it("commits again a change the store lost, with its id and time, counts it, and logs it", async () => {
    const at = new Date(NOW.getTime() - 120_000).toISOString();
    const { logger, entries: logs } = createRecordingLogger();
    const { storage, reconciliation } = await setUp({
      entries: [
        restricted("ana", "019a6b1e-0000-7000-8000-0000000000r1", at, [
          { ground: "legal-claims", categories: null, since: at },
        ]),
      ],
      logger,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await storage.persons.restrictions("ana")).toEqual([
      {
        ground: "legal-claims",
        category: null,
        since: at,
        by: "019a6b1e-0000-7000-8000-0000000000r1",
      },
    ]);
    const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(event).toMatchObject({
      id: "019a6b1e-0000-7000-8000-0000000000r1",
      type: "ProcessingRestricted",
      timestamp: at,
      aggregateId: "ana",
    });
    expect(logs).toContainEqual({
      level: "info",
      message: "restriction committed again from the forget ledger",
      fields: {
        personId: "ana",
        eventId: "019a6b1e-0000-7000-8000-0000000000r1",
        eventType: "ProcessingRestricted",
      },
    });
    expect(await reconciliation.reconcile(new Date(NOW.getTime() + EVERY))).toBe(0);
  });

  // A lift committed on a copy that lacks the restriction it lifts, whose own categories are
  // `null`: it names `marketing` only in the row it lifts.
  const liftedMarketing = (): ForgetLedgerEntry => {
    const at = new Date(NOW.getTime() - 120_000).toISOString();
    return {
      personId: "ana",
      eventId: "019a6b1e-0000-7000-8000-0000000000l1",
      forgottenAt: at,
      categories: null,
      reason: "requested",
      restriction: {
        type: "ProcessingRestrictionLifted",
        payload: {
          personId: "ana",
          grounds: ["objection-pending"],
          categories: null,
          lifts: [
            {
              by: "019a6b1e-0000-7000-8000-0000000000r1",
              ground: "objection-pending",
              category: "marketing",
            },
          ],
          restrictions: [],
        },
      },
    };
  };

  it("records the category a lift names only in the rows it lifts when it commits the lift again", async () => {
    const said = {
      purposes: ["Write to them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    } as const;
    const { storage, reconciliation } = await setUp({
      entries: [liftedMarketing()],
      categories: buildPersonalCategories({
        module: {
          laws: ["gdpr"],
          automatedDecisions: {},
          categories: { marketing: { basis: "consent", retention: "30d", ...said } },
        },
        retention: null,
      }),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await storage.eventStore.lastPosition()).toBe(1);
    expect(await storage.personalKeys.recordedCategories()).toEqual(["marketing"]);
  });

  it("waits, committing nothing, for code that declares the category a lift names only in the rows it lifts", async () => {
    const { storage, reconciliation } = await setUp({
      entries: [liftedMarketing()],
      categories: buildPersonalCategories({ module: undefined, retention: null, recorded: [] }),
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });
    await expect(reconciliation.drain(NOW)).rejects.toEqual(new CategoryAheadError("marketing"));
    expect(await storage.eventStore.lastPosition()).toBe(0);
    expect(await storage.personalKeys.recordedCategories()).toEqual([]);
  });
});

describe("a restriction applied by hand whose lift announced a former store holds", () => {
  const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
  const LIFTS_AT = new Date(NOW.getTime() + 86_400_000).toISOString();
  const of = (eventId: string, forgottenAt: string) => ({
    personId: "p",
    eventId,
    forgottenAt,
    categories: null,
    reason: "requested" as const,
  });
  // What the restored copy holds: a restriction of the person as a whole.
  const r0 = {
    ...of("r0", ago(4)),
    restriction: written({
      type: "ProcessingRestricted",
      payload: {
        personId: "p",
        ground: "legal-claims",
        categories: null,
        callsOff: [],
        restrictions: [{ ground: "legal-claims", categories: null, since: ago(4) }],
      },
    }),
  };
  // A: r0's lift announced after the copy was taken, which only a former store holds.
  const announced: ForgetLedgerEntry = {
    ...of("a", ago(3)),
    restriction: written({
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "p",
        grounds: ["legal-claims"],
        categories: null,
        liftsAt: LIFTS_AT,
        lifts: [{ by: "r0", ground: "legal-claims", category: null }],
        replaces: [],
      },
    }),
  };
  // R as asked, after A: its commit called A off.
  const asked = {
    type: "ProcessingRestricted",
    payload: {
      personId: "p",
      ground: "legal-claims",
      categories: ["default"],
      callsOff: [],
      restrictions: [
        { ground: "legal-claims", categories: null, since: ago(4) },
        { ground: "legal-claims", categories: ["default"], since: ago(2) },
      ],
    },
  };
  const intention: ForgetLedgerEntry = {
    ...of("r", ago(2)),
    restriction: written(asked),
    committed: false,
  };
  // The record of R's application by hand.
  const record: ForgetLedgerEntry = {
    ...of("rec-r", ago(1)),
    restriction: written(asked),
    appliedAgain: { eventId: "r", forgottenAt: ago(2) },
  };
  // The stream's copy of R's commit.
  const copied: ForgetLedgerEntry = {
    ...of("r", ago(2)),
    restriction: written({ ...asked, payload: { ...asked.payload, callsOff: ["a"] } }),
  };

  // r0 and A over a category only newer code declares.
  const PROFILE = buildPersonalCategories({
    module: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        profile: {
          basis: "consent",
          retention: "30d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    retention: null,
  });
  const profileRestricted = {
    ...r0,
    restriction: written({
      type: "ProcessingRestricted",
      payload: {
        personId: "p",
        ground: "legal-claims",
        categories: ["profile"],
        callsOff: [],
        restrictions: [{ ground: "legal-claims", categories: ["profile"], since: ago(4) }],
      },
    }),
  };
  const profileAnnounced: ForgetLedgerEntry = {
    ...announced,
    restriction: written({
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "p",
        grounds: ["legal-claims"],
        categories: ["profile"],
        liftsAt: LIFTS_AT,
        lifts: [{ by: "r0", ground: "legal-claims", category: "profile" }],
        replaces: [],
      },
    }),
  };

  // A copy restored with `restricted` alone, `inForce` in the store in force and `former` in a
  // former one, the latest restore counted at `covered`, the configuration naming that store until
  // `unname` is called. Until `heal` is called, what `failing` names fails: the former store's
  // read, or A's commit, the first the reconciliation makes. `reconciliationOf` gives another
  // instance, of code that declares `categories`.
  const restoredBeside = async (
    inForce: readonly ForgetLedgerEntry[],
    {
      covered = 0,
      failing = null,
      keepForMs = null,
      restricted = r0,
      former: held = [announced],
    }: {
      readonly covered?: number;
      readonly failing?: "read" | "commit" | null;
      readonly keepForMs?: number | null;
      readonly restricted?: typeof r0;
      readonly former?: readonly ForgetLedgerEntry[];
    } = {},
  ) => {
    const clock = createFixedClock(NOW);
    const ids = createSequentialIdGenerator();
    const storage = await memory().createStorage();
    await restrictAgain({
      storage,
      ids,
      clock,
      concurrencyRetries: 3,
      entry: restricted,
      addressOf: (address) => address,
    });
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    for (const each of inForce) await ledger.append([each]);
    const former = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    for (const each of held) await former.append([each]);
    await storage.checkpointStore.set(RESTORE_COVERED, covered);
    let fails = failing;
    let named = true;
    const reconciliationOf = (categories: PersonalCategories) =>
      createForgetLedgerReconciliation({
        ledger,
        formers: async () => ({
          ledgers: named
            ? [
                {
                  ledger: {
                    ...former,
                    readLanded: async (args) => {
                      if (fails === "read") throw new Error("the former store is down");
                      return former.readLanded(args);
                    },
                  },
                  landing: formerLanding({
                    ledger: former,
                    checkpoints: () => storage.checkpointStore,
                    clock,
                  }).landing,
                },
              ]
            : [],
          failure: null,
        }),
        recipients: NO_RECIPIENTS,
        intentions: createForgetIntentions({
          categories: unrecordedCategories,
          ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
          ids,
          clock,
          logger: silentLogger,
        }),
        retentionDue: NEVER_DUE,
        storage: {
          ...storage,
          transact: (work) => {
            if (fails !== "commit") return storage.transact(work);
            fails = null;
            return Promise.reject(new Error("the commit of A failed"));
          },
        },
        ids,
        clock,
        logger: silentLogger,
        concurrencyRetries: 3,
        categories,
        batchSize: 10,
        reconcileEveryMs: EVERY,
        keepForMs,
      });
    const reconciliation = reconciliationOf(NO_CATEGORIES);
    const heal = (): void => {
      fails = null;
    };
    const unname = (): void => {
      named = false;
    };
    return { storage, ledger, ids, clock, reconciliation, reconciliationOf, heal, unname };
  };

  // A pass over such a copy that fails in nothing.
  const reconciled = async (inForce: readonly ForgetLedgerEntry[], covered = 0) => {
    const restored = await restoredBeside(inForce, { covered });
    await restored.reconciliation.reconcile(NOW);
    return restored;
  };

  // The person's restrictions once every lift scheduled came due, at its time.
  const afterLifts = async ({
    storage,
    ids,
    clock,
  }: Pick<Awaited<ReturnType<typeof restoredBeside>>, "storage" | "ids" | "clock">): Promise<
    string[]
  > => {
    clock.set(new Date(LIFTS_AT));
    for (const lift of await storage.scheduler.list()) {
      await liftAnnounced({
        storage,
        ids,
        clock,
        logger: silentLogger,
        concurrencyRetries: 3,
        categories: NO_CATEGORIES,
        intentions: { asked: async () => [] },
        addressOf: (address) => address,
        personId: "p",
        payload: lift.command.payload as LiftRestrictionPayload,
        context: { correlationId: "lift", causationId: "a", depth: 0 },
      });
    }
    return (await storage.persons.restrictions("p")).map(({ by }) => by).sort();
  };

  for (const [after, inForce] of [
    ["the record of its application by hand", [record]],
    ["that record, then the stream's copy of its commit", [record, copied]],
    ["its intention", [intention]],
    ["the stream's copy of its commit, then the record", [copied, record]],
  ] as const) {
    it(`keeps restricted what the lift it called off would lift, read after ${after}`, async () => {
      expect(await afterLifts(await reconciled(inForce))).toEqual(["r", "r0"]);
    });
  }

  for (const [known, inForce] of [
    ["its intention", intention],
    ["the record of its application by hand", record],
  ] as const) {
    for (const [what, failing] of [
      ["the former store's read", "read"],
      ["A's commit", "commit"],
    ] as const) {
      it(`commits R known by ${known} not in a pass in which ${what} failed, but in the next, calling A off`, async () => {
        const restored = await restoredBeside([inForce], { failing });
        const { storage, reconciliation } = restored;
        expect(await reconciliation.reconcile(NOW)).toEqual({ failed: expect.any(Error) });
        expect((await storage.persons.restrictions("p")).map(({ by }) => by)).toEqual(["r0"]);
        expect(await storage.scheduler.list()).toEqual([]);
        restored.heal();
        expect(await reconciliation.reconcile(NOW)).toBe(2);
        expect(
          await storage.eventStore.readOne({
            aggregateType: BOUNDA_AGGREGATE,
            aggregateId: "p",
            eventId: "r",
          }),
        ).toMatchObject({ payload: { callsOff: ["a"] } });
        expect(await storage.scheduler.list()).toEqual([]);
        expect(await afterLifts(restored)).toEqual(["r", "r0"]);
      });
    }
  }

  for (const [how, callsOff] of [
    ["answers again", ["a"]],
    ["is no longer named", []],
  ] as const) {
    it(`keeps R uncommitted while the former store fails pass after pass, copied as the store in force erases by age, and commits it in the first pass that reads every store, once that store ${how}`, async () => {
      const keepForMs = 4 * 3_600_000;
      const restored = await restoredBeside([intention], { failing: "read", keepForMs });
      const { storage, ledger, clock, reconciliation } = restored;
      let now = NOW;
      for (const hours of [0, 2, 4, 6]) {
        now = new Date(NOW.getTime() + hours * 3_600_000);
        clock.set(now);
        expect(await reconciliation.reconcile(now)).toEqual({
          failed: new Error("the former store is down"),
        });
        expect((await storage.persons.restrictions("p")).map(({ by }) => by)).toEqual(["r0"]);
        await ledger.prune?.({ before: new Date(now.getTime() - keepForMs).toISOString() });
      }
      // The store erased the intention: only copies carried since are left.
      expect(
        (await ledger.read({ limit: 10 })).map(({ appliedAgain }) => appliedAgain?.eventId),
      ).toEqual(["r", "r", "r"]);
      if (how === "answers again") restored.heal();
      else restored.unname();
      now = new Date(now.getTime() + FORGET_LEDGER_GRACE_MS);
      clock.set(now);
      expect(await reconciliation.reconcile(now)).toEqual(expect.any(Number));
      expect(
        await storage.eventStore.readOne({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "p",
          eventId: "r",
        }),
      ).toMatchObject({ payload: { callsOff } });
      expect(await storage.scheduler.list()).toEqual([]);
      expect(await afterLifts(restored)).toEqual(["r", "r0"]);
    });
  }

  // R's event as the database holds it.
  const committedR = ({ storage }: Pick<Awaited<ReturnType<typeof restoredBeside>>, "storage">) =>
    storage.eventStore.readOne({ aggregateType: BOUNDA_AGGREGATE, aggregateId: "p", eventId: "r" });

  it("keeps R uncommitted while the lift it called off waits for code that declares its category, and commits it after that lift once such code runs", async () => {
    const restored = await restoredBeside([intention], {
      restricted: profileRestricted,
      former: [profileAnnounced],
    });
    const { storage, reconciliation } = restored;
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await committedR(restored)).toBeNull();
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });
    expect(await restored.reconciliationOf(PROFILE).reconcile(NOW)).toBe(2);
    expect(await committedR(restored)).toMatchObject({ payload: { callsOff: ["a"] } });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await afterLifts(restored)).toEqual(["r", "r0"]);
  });

  it("keeps R uncommitted beside a copy of the lift it called off carried a moment ago, the lift's own entry gone, and commits it after that lift once the copy comes of age", async () => {
    const carriedAt = NOW.getTime() - FORGET_LEDGER_GRACE_MS / 2;
    const copy: ForgetLedgerEntry = {
      ...entryAgain(announced, { eventId: "a-2", forgottenAt: new Date(carriedAt).toISOString() }),
      committed: false,
    };
    const restored = await restoredBeside([intention, copy], { former: [] });
    const { storage, clock, reconciliation } = restored;
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(await committedR(restored)).toBeNull();
    const due = new Date(carriedAt + FORGET_LEDGER_GRACE_MS);
    expect(reconciliation.nextDueAt()).toEqual(due);
    clock.set(due);
    expect(await reconciliation.reconcile(due)).toBe(2);
    expect(await committedR(restored)).toMatchObject({ payload: { callsOff: ["a"] } });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await afterLifts(restored)).toEqual(["r", "r0"]);
  });

  it("commits R beside a lift announced of another person that the pass leaves", async () => {
    const other: ForgetLedgerEntry = { ...profileAnnounced, personId: "q", eventId: "a-q" };
    const restored = await restoredBeside([intention], { former: [announced, other] });
    expect(await restored.reconciliation.reconcile(NOW)).toBe(2);
    expect(await committedR(restored)).toMatchObject({ payload: { callsOff: ["a"] } });
  });

  it("tells as undone the record written since the latest restore counted, though the stream's copy read after it commits what it applied", async () => {
    for (const [covered, undone] of [
      [ago(1.5), 1],
      [ago(0.5), 0],
    ] as const) {
      const { reconciliation } = await reconciled([record, copied], Date.parse(covered));
      expect(reconciliation.undone()).toBe(undone);
    }
  });
});

describe("an entry that records what only newer code knows", () => {
  it("waits for that code, forgetting nobody by it, and applies the rest of its page", async () => {
    const newer = { ...entry("c-1", "e-1", at(1)), consent: { purpose: "marketing" } };
    const { reconciliation, storage } = await setUp({
      entries: [entry("c-0", "e-0", at(0)), newer, entry("c-2", "e-2", at(2))],
      persons: ["c-0", "c-1", "c-2"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await storage.personalKeys.get("c-0", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    expect(await reconciliation.status()).toMatchObject({ waiting: 1 });
    await expect(reconciliation.drain(NOW)).rejects.toEqual(
      new ForgetLedgerEntryAheadError({ eventId: "e-1", field: "consent", type: null }),
    );
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
  });

  it("waits on a change of restrictions of a type only that code knows, restricting and lifting nothing, and applies the rest of its page", async () => {
    const paused: ForgetLedgerEntry = {
      ...entry("c-1", "p-1", at(1)),
      restriction: written({
        type: "ProcessingRestrictionPaused",
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          liftsAt: at(30),
          restrictions: [],
        },
      }),
    };
    const { reconciliation, storage } = await setUp({
      entries: [entry("c-0", "e-0", at(0)), paused, entry("c-2", "e-2", at(2))],
      persons: ["c-0", "c-1", "c-2"],
    });
    const held = { ground: "legal-claims", category: null, since: at(0), by: "r-0" } as const;
    await storage.persons.restrict("c-1", {
      ground: held.ground,
      categories: null,
      since: new Date(held.since),
      by: held.by,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    expect(await storage.persons.restrictions("c-1")).toEqual([held]);
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(2);
    await expect(reconciliation.drain(NOW)).rejects.toEqual(
      new ForgetLedgerEntryAheadError({
        eventId: "p-1",
        field: "restriction.type",
        type: "ProcessingRestrictionPaused",
      }),
    );
  });
});
