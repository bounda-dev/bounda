import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import {
  type ForgetLedger,
  type ForgetLedgerEntry,
  LANDED_PER_MS,
  type ReadForgetLedgerArgs,
  type ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { pendingEvent, testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError, ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type LogFields, type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { RESTORE_COVERED, RESTORE_GENERATION } from "../shared/restores.ts";
import { createRecordingLogger, withoutLedger } from "../test-support.ts";
import type { RecordAccess, RecordAccessArgs } from "./access.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { HOLD_MS } from "./hold.ts";
import { createForgetIntentions } from "./intention.ts";
import { FORGET_LEDGER_STORE_MARK, type Landing, landedRowIn, landedRowOf } from "./landing.ts";
import {
  createForgetLedgerReconciliation,
  FORGET_LEDGER_ATTEMPTS,
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_GRACE_MS,
  FORGET_LEDGER_HELD_UNTIL,
  FORGET_LEDGER_LANDED,
  FORGET_LEDGER_LAST_RUN,
  FORGET_LEDGER_REREAD_MS,
  type ForgetAgainEntry,
  forgetAgain,
  NEVER_DUE,
} from "./reconciliation.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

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

const recordingLedger = (entries: readonly ForgetLedgerEntry[], visibilityDelayMs?: number) => {
  const reads: ReadForgetLedgerArgs[] = [];
  const inner = memory();
  const ledger: ForgetLedger = {
    ...(visibilityDelayMs === undefined ? {} : { visibilityDelayMs }),
    readMark: async () => [],
    raiseMark: async () => undefined,
    clear: async () => true,
    fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    append: async () => {},
    read: async (args) => {
      reads.push(args);
      const opened = await inner.createForgetLedger({ tenant: DEFAULT_TENANT });
      await opened.append(entries);
      return opened.read(args);
    },
  };
  return { ledger, reads };
};

const setUp = async ({
  entries,
  persons = [],
  pageSize = 2,
  visibilityDelayMs,
  logger = silentLogger,
  forgotten,
  recordAccess,
  readsBeforeFailing = Number.POSITIVE_INFINITY,
}: {
  readonly entries: readonly ForgetLedgerEntry[];
  readonly persons?: readonly string[];
  readonly pageSize?: number;
  readonly visibilityDelayMs?: number;
  readonly logger?: Logger;
  readonly forgotten?: (personId: string) => void;
  readonly recordAccess?: RecordAccess;
  readonly readsBeforeFailing?: number;
}) => {
  const storage = await memory().createStorage();
  await keyed(storage, persons);
  const recording = recordingLedger(entries, visibilityDelayMs);
  const { reads } = recording;
  const ledger: ForgetLedger = {
    ...recording.ledger,
    read: async (args) => {
      if (reads.length >= readsBeforeFailing) throw new Error("ledger is down");
      return recording.ledger.read(args);
    },
  };
  const reconciliation = createForgetLedgerReconciliation({
    recipients: NO_RECIPIENTS,
    intentions: withoutLedger({ ids: createSequentialIdGenerator(), clock: createFixedClock(NOW) }),
    retentionDue: NEVER_DUE,
    ledger,
    storage,
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(NOW),
    logger,
    concurrencyRetries: 3,
    categories: NO_CATEGORIES,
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
    expect(reads[1]).toEqual({ after: { forgottenAt: at(1), eventId: "e-1" }, limit: 2 });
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

  it("reads from the very start of the window before the cursor", async () => {
    const { reconciliation, storage } = await setUp({
      entries: [entry("c-1", "A-first", at(0))],
      persons: ["c-1"],
    });
    await storage.checkpointStore.set(
      FORGET_LEDGER_CURSOR,
      Date.parse(at(0)) + FORGET_LEDGER_REREAD_MS,
    );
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
    const later = Date.parse(at(1)) + FORGET_LEDGER_REREAD_MS - 1;
    await storage.checkpointStore.set(FORGET_LEDGER_CURSOR, later);
    await reconciliation.reconcile(NOW);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(later);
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

  it("reads a ledger without delay once, and one with a delay once more after it", async () => {
    const none = await setUp({ entries: [], visibilityDelayMs: 0 });
    await none.reconciliation.reconcile(NOW);
    expect(none.reconciliation.nextDueAt()).toBeNull();

    const late = await setUp({
      entries: [entry("c-1", "e-1", at(0))],
      persons: ["c-1"],
      visibilityDelayMs: 1,
    });
    await late.reconciliation.reconcile(NOW);
    expect(late.reconciliation.nextDueAt()).toEqual(new Date(NOW.getTime() + 1));
    expect(await late.reconciliation.sweep(NOW)).toBe(0);
    expect(await late.reconciliation.sweep(new Date(NOW.getTime() + 1))).toBe(0);
    expect(late.reconciliation.nextDueAt()).toBeNull();
  });

  it("reads a ledger with a delay once more after it once a restore was found, and one without delay no more", async () => {
    for (const [delay, due] of [
      [1, new Date(NOW.getTime() + 1)],
      [0, null],
    ] as const) {
      const { reconciliation, reads } = await setUp({ entries: [], visibilityDelayMs: delay });
      await reconciliation.reconcile(NOW);
      await reconciliation.sweep(new Date(NOW.getTime() + 1));
      await reconciliation.restored(true);
      await reconciliation.sweep(NOW);
      expect(reconciliation.nextDueAt()).toEqual(due);
      const read = reads.length;
      await reconciliation.sweep(new Date(NOW.getTime() + 1));
      expect(reads.length - read).toBe(delay);
    }
  });

  it("reads a ledger with a delay once more after it once a restore its entries told is declared, and one without delay no more", async () => {
    for (const [delay, due] of [
      [1_000, new Date(NOW.getTime() + 1_000)],
      [0, null],
    ] as const) {
      const { reconciliation } = await setUp({
        entries: [entry("c-1", "e-1", at(1))],
        persons: ["c-1"],
        visibilityDelayMs: delay,
      });
      await reconciliation.reconcile(NOW);
      await reconciliation.sweep(new Date(NOW.getTime() + delay));
      expect(reconciliation.nextDueAt()).toBeNull();
      reconciliation.declared(1);
      expect(reconciliation.nextDueAt()).toEqual(due);
    }
  });

  it("keeps a reconciliation due sooner than the read a declared restore asks a delay later", async () => {
    const { reconciliation } = await setUp({
      entries: [
        entry("c-1", "e-1", at(1)),
        // Younger than the grace: due again once it comes of age.
        intended("c-2", "e-2", new Date(NOW.getTime() - 1_000).toISOString()),
      ],
      persons: ["c-1", "c-2"],
      visibilityDelayMs: 10 * FORGET_LEDGER_GRACE_MS,
    });
    await reconciliation.reconcile(NOW);
    reconciliation.declared(1);
    expect(reconciliation.nextDueAt()).toEqual(
      new Date(NOW.getTime() - 1_000 + FORGET_LEDGER_GRACE_MS),
    );
  });

  it("tells a committed entry it applies again as undone only when written after the latest restore counted, whether the ledger's reads lag or not", async () => {
    for (const [delay, covered, undone] of [
      [1, Date.parse(at(1)) - 1, 1],
      [1, Date.parse(at(1)), 0],
      [undefined, Date.parse(at(1)) - 1, 1],
      [undefined, Date.parse(at(1)), 0],
    ] as const) {
      const { reconciliation, storage } = await setUp({
        entries: [entry("c-1", "e-1", at(1))],
        persons: ["c-1"],
        ...(delay === undefined ? {} : { visibilityDelayMs: delay }),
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
        read: async (args) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("down");
          }
          return inner.read(args);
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
        read: async () => {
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

  it("reads the hold on a pass a ledger's delay calls for once, after the cursor, only to clear it", async () => {
    const storage = await memory().createStorage();
    const asked: string[] = [];
    const reconciliation = createForgetLedgerReconciliation({
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      ledger: recordingLedger([], 1).ledger,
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
    await reconciliation.sweep(new Date(NOW.getTime() + 1));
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
const landingLedger = async (visibilityDelayMs?: number) => {
  const reads: ReadLandedForgetLedgerArgs[] = [];
  const inner = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  const ledger: ForgetLedger = {
    ...inner,
    ...(visibilityDelayMs === undefined ? {} : { visibilityDelayMs }),
    readLanded: async (args) => {
      reads.push(args);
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
  { landing, logger = silentLogger }: { readonly landing?: Landing; readonly logger?: Logger } = {},
) => {
  const storage = await memory().createStorage();
  await keyed(storage, persons);
  const clock = createFixedClock(NOW);
  return {
    storage,
    reconciliation: createForgetLedgerReconciliation({
      ...(landing === undefined ? {} : { landing }),
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({ ids: createSequentialIdGenerator(), clock }),
      retentionDue: NEVER_DUE,
      ledger,
      storage,
      ids: createSequentialIdGenerator(),
      clock,
      logger,
      concurrencyRetries: 3,
      categories: NO_CATEGORIES,
      batchSize: 10,
      reconcileEveryMs: EVERY,
      keepForMs: null,
      pageSize: 2,
    }),
  };
};

// Where the database reads the store from, as the test says: the row of the store's value, and
// how far it may move it now.
const landingAt = (initial: number, cap = Number.POSITIVE_INFINITY) => {
  let store = initial;
  const renewals: number[] = [];
  let refusing = false;
  const landing: Landing = {
    row: async () => landedRowOf(store),
    renew: async () => {
      if (refusing) throw new Error("refused");
      store += 1;
      renewals.push(store);
    },
    cap: () => cap,
  };
  return {
    landing,
    renewals,
    refuse: (refused: boolean) => {
      refusing = refused;
    },
  };
};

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

  it("moves the store's row no further than where the landing lets it, the highest landing read as far as it read", async () => {
    const { ledger, append } = await landingLedger();
    const { landing } = landingAt(5, 7);
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-2"], { landing });
    await append([entry("c-1", "e-1", at(1)), entry("c-2", "e-2", at(2))]);
    expect(await reconciliation.reconcile(NOW)).toBe(2);
    const [, last] = (await ledger.readLanded?.({ limit: 2 })) ?? [];
    expect(await storage.checkpointStore.get(landedRowOf(5))).toBe(7);
    expect(await storage.checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(last?.landed);
  });

  it("gives the store a row anew after a restore found on a ledger whose reads lag, read from the first, and reads it so while that is refused", async () => {
    const { ledger, reads, append } = await landingLedger(60_000);
    const { landing, renewals, refuse } = landingAt(5);
    const { logger, entries: logged } = createRecordingLogger();
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1", "c-2"], {
      landing,
      logger,
    });
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    const [first] = (await ledger.readLanded?.({ limit: 1 })) ?? [];
    expect(await storage.checkpointStore.get(landedRowOf(5))).toBe(first?.landed);
    expect(renewals).toEqual([]);
    // Refused: read from the first, its row left as it was.
    refuse(true);
    await reconciliation.restored(true);
    await append([entry("c-2", "e-2", at(2))]);
    reads.length = 0;
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    expect(renewals).toEqual([]);
    expect(await storage.checkpointStore.get(landedRowOf(5))).toBe(first?.landed);
    expect(
      logged.find(
        ({ message }) => message === "forget ledger's store could not be read from the first again",
      )?.fields,
    ).toMatchObject({ errorName: "Error", errorMessage: "refused" });
    // Nothing kept of where it read.
    expect(await storage.checkpointStore.get(null as unknown as string)).toBe(0);
    refuse(false);
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(renewals).toEqual([6]);
    expect(reads[0]).toStrictEqual({ limit: 2 });
    const [, second] = (await ledger.readLanded?.({ limit: 2 })) ?? [];
    expect(await storage.checkpointStore.get(landedRowOf(6))).toBe(second?.landed);
    // Renewed once a restore.
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(renewals).toEqual([6]);
    expect(reads[0]).toEqual({
      after: { landed: (second?.landed ?? 0) - 60_000 * LANDED_PER_MS, eventId: "" },
      limit: 2,
    });
  });

  it("reads a ledger without readLanded by time, though its reads lag and a restore was found, and gives its store no row", async () => {
    const { ledger: landed, append } = await landingLedger(60_000);
    const { readLanded: _, ...ledger } = landed;
    const asked: string[] = [];
    const landing: Landing = {
      row: async () => {
        asked.push("row");
        return landedRowOf(5);
      },
      renew: async () => {
        asked.push("renew");
      },
      cap: () => {
        asked.push("cap");
        return Number.POSITIVE_INFINITY;
      },
    };
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { landing });
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    await reconciliation.restored(true);
    await reconciliation.reconcile(NOW);
    expect(asked).toEqual([]);
  });

  it("keeps the store's row after a restore found on a ledger whose reads show every write at once", async () => {
    const { ledger, reads, append } = await landingLedger();
    const { landing, renewals } = landingAt(5);
    const { reconciliation } = await reconcilingOn(ledger, ["c-1"], { landing });
    await append([entry("c-1", "e-1", at(1))]);
    await reconciliation.reconcile(NOW);
    const [first] = (await ledger.readLanded?.({ limit: 1 })) ?? [];
    await reconciliation.restored(true);
    reads.length = 0;
    await reconciliation.reconcile(NOW);
    expect(renewals).toEqual([]);
    expect(reads[0]).toEqual({ after: { landed: first?.landed, eventId: "" }, limit: 2 });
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
    // Older by far than what a read by time takes again.
    const old = new Date(Date.parse(at(55)) - 2 * FORGET_LEDGER_REREAD_MS).toISOString();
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

  it("reads a ledger whose reads lag from its delay before the cursor", async () => {
    const { ledger, reads, append } = await landingLedger(60_000);
    const { reconciliation, storage } = await reconcilingOn(ledger, ["c-1"]);
    await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, { value: 7, raisedAt: at(0) });
    await storage.checkpointStore.set(landedRowOf(7), 5 * 60_000 * LANDED_PER_MS);
    await append([entry("c-1", "e-1", at(1))]);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reads[0]).toEqual({
      after: { landed: 4 * 60_000 * LANDED_PER_MS, eventId: "" },
      limit: 2,
    });
  });
});

describe("the forget ledger's periodic reconciliation", () => {
  const periodic = async ({
    checkpoints = (store: CheckpointStore) => store,
    prune,
    keepForMs = null,
    logger = silentLogger,
    failures = 0,
  }: {
    readonly checkpoints?: (store: CheckpointStore) => CheckpointStore;
    readonly prune?: ForgetLedger["prune"];
    readonly keepForMs?: number | null;
    readonly logger?: Logger;
    readonly failures?: number;
  } = {}) => {
    const storage = await memory().createStorage();
    const { ledger, reads } = recordingLedger([]);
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
        read: async (args) => {
          if (left > 0) {
            left -= 1;
            reads.push(args);
            throw new Error("down");
          }
          return ledger.read(args);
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

  it("commits a forgetting the retention made only while the retention would forget the person now", async () => {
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
    expect(due).toEqual([
      `c-1 ${NOW.toISOString()}`,
      `c-1 ${NOW.toISOString()}`,
      `c-1 ${NOW.toISOString()}`,
    ]);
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

  it("tells a committed entry the database lacks and nobody it holds as undone when written after the latest restore counted, however the generation moved, whether the ledger's reads lag or not", async () => {
    for (const [delay, covered, undone] of [
      [1_000, Date.parse(at(1)) - 1, 1],
      [1_000, Date.parse(at(1)), 0],
      [undefined, Date.parse(at(1)) - 1, 1],
      [undefined, Date.parse(at(1)), 0],
      [undefined, 0, 1],
    ] as const) {
      const entries: ForgetLedgerEntry[] = [
        { ...entry("c-1", "e-1", at(1)), reached: { position: 0, generation: 2 } },
        // Without where the database stood, as an entry written before entries kept it.
        entry("c-2", "e-2", at(0)),
      ];
      const { reconciliation, storage } = await setUp({
        entries,
        ...(delay === undefined ? {} : { visibilityDelayMs: delay }),
      });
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
      recipient: "Mailer",
      kind: "processor",
      country: "IE",
      transfer: null,
      category: "default",
    };
    const told: unknown[] = [];
    const logger: Logger = {
      ...silentLogger,
      info: (message, fields) => told.push([message, fields]),
    };
    const { reconciliation, storage } = await setUp({
      entries: [{ ...entry("c-1", "d-1", at(0)), committed: false, disclosure }],
      persons: ["c-1"],
      logger,
    });
    expect(await reconciliation.reconcile(NOW)).toBe(0);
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
    await reconciliation.reconcile(NOW);
    expect(reconciliation.past()).toBe(6);
    // Kept while a restore it told is not declared yet.
    await reconciliation.reconcile(NOW);
    expect(reconciliation.undone()).toBe(2);
    reconciliation.declared(1);
    expect(reconciliation.past()).toBe(6);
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

  it("is due at the sooner of a ledger's delay and an entry's grace", async () => {
    const young = new Date(NOW.getTime() - 1).toISOString();
    const late = await setUp({
      entries: [intended("c-1", "e-1", young)],
      visibilityDelayMs: 1_000,
    });
    await late.reconciliation.reconcile(NOW);
    expect(late.reconciliation.nextDueAt()).toEqual(new Date(NOW.getTime() + 1_000));
    const slow = await setUp({
      entries: [intended("c-1", "e-1", young)],
      visibilityDelayMs: 10 * FORGET_LEDGER_GRACE_MS,
    });
    await slow.reconciliation.reconcile(NOW);
    expect(slow.reconciliation.nextDueAt()).toEqual(
      new Date(Date.parse(young) + FORGET_LEDGER_GRACE_MS),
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
      sources: ["data-subject"],
    } as const;
    const categories = buildPersonalCategories({
      module: {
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
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "consent",
            retention: "30d",
            purposes: ["Serve the person"],
            sources: ["data-subject"],
          },
          invoices: {
            basis: "legal-obligation",
            retention: "30d",
            purposes: ["Serve the person"],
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
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "consent",
            retention: "30d",
            purposes: ["Serve the person"],
            sources: ["data-subject"],
          },
          invoices: {
            basis: "legal-obligation",
            retention: "30d",
            purposes: ["Serve the person"],
            sources: ["data-subject"],
          },
        },
      },
      retention: null,
    });
    await storage.personalKeys.add("c-1", "default", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("3"));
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
      ledger: {
        store: boundForgetLedger({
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
          },
          timeoutMs: 1_000,
          clock,
        }),
        strict: true,
      },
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

  it("forgets nobody, when strict, while the ledger does not take the entry", async () => {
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

  it("never commits again a forgetting the retention made without a retention", async () => {
    expect(await NEVER_DUE(await memory().createStorage(), "c-1", NOW, null)).toBe(false);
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

describe("the reconciliation's status and restores", () => {
  it("says where it stands from the database's rows, and that it read the ledger through", async () => {
    const { storage, reconciliation } = await setUp({ entries: [entry("c-1", "e-1", at(-5))] });
    expect(await reconciliation.status()).toEqual({
      reconciled: false,
      appliedThrough: null,
      lastRunAt: null,
      held: null,
    });
    await reconciliation.reconcile(NOW);
    expect(await reconciliation.status()).toEqual({
      reconciled: true,
      appliedThrough: at(-5),
      lastRunAt: NOW.toISOString(),
      held: null,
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
      payload: { personId, ground: "legal-claims", categories: null, restrictions },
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
      { ground: "legal-claims", category: null, since: at },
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
});
