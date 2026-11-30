import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ReadForgetLedgerArgs,
  ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { RESTORE_GENERATION } from "../shared/restores.ts";
import { withoutLedger } from "../test-support.ts";
import type { RecordAccess } from "./access.ts";
import { buildPersonalCategories } from "./categories.ts";
import { type Landing, landedRowIn, landedRowOf, landingLedger } from "./landing.ts";
import {
  type CreateForgetLedgerReconciliationArgs,
  createForgetLedgerReconciliation,
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_LANDED,
  type FormerLedger,
  type FormerLedgersOpened,
  NEVER_DUE,
} from "./reconciliation.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");
const DELAY_MS = 60_000;

const entry = (personId: string, eventId: string, minute = 0): ForgetLedgerEntry => ({
  personId,
  eventId,
  forgottenAt: new Date(NOW.getTime() - 60 * 60_000 + minute * 60_000).toISOString(),
  categories: null,
  reason: "requested",
});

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

// A memory ledger, a store of its own, its reads recorded: by landing, or by time alone.
const storeOf = async ({
  entries = [],
  visibilityDelayMs,
  landed = true,
}: {
  readonly entries?: readonly ForgetLedgerEntry[];
  readonly visibilityDelayMs?: number;
  readonly landed?: boolean;
} = {}) => {
  const inner = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  await inner.append(entries);
  const reads: (ReadForgetLedgerArgs | ReadLandedForgetLedgerArgs)[] = [];
  const { readLanded, ...rest } = inner;
  const ledger: ForgetLedger = {
    ...rest,
    ...(visibilityDelayMs === undefined ? {} : { visibilityDelayMs }),
    read: async (args) => {
      reads.push(args);
      return inner.read(args);
    },
    ...(landed && readLanded !== undefined
      ? {
          readLanded: async (args: ReadLandedForgetLedgerArgs) => {
            reads.push(args);
            return readLanded.call(inner, args);
          },
        }
      : {}),
  };
  return { ledger, reads, append: (more: readonly ForgetLedgerEntry[]) => inner.append(more) };
};

const setUp = async ({
  inForce,
  landing,
  formers,
  persons = [],
  clock = createFixedClock(NOW),
  logger = silentLogger,
  keepForMs = 0,
  pruneFormer,
  recordAccess,
}: {
  readonly inForce: ForgetLedger | null;
  readonly landing?: Landing;
  readonly formers: () => Promise<FormerLedgersOpened>;
  readonly persons?: readonly string[];
  readonly clock?: FixedClock;
  readonly logger?: Logger;
  readonly keepForMs?: number | null;
  readonly pruneFormer?: CreateForgetLedgerReconciliationArgs["pruneFormer"];
  readonly recordAccess?: RecordAccess;
}) => {
  const storage = await memory().createStorage();
  await keyed(storage, persons);
  return {
    storage,
    clock,
    reconciliation: createForgetLedgerReconciliation({
      ledger: inForce,
      ...(landing === undefined ? {} : { landing }),
      formers,
      ...(pruneFormer === undefined ? {} : { pruneFormer }),
      ...(recordAccess === undefined ? {} : { recordAccess }),
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({ ids: createSequentialIdGenerator(), clock }),
      retentionDue: NEVER_DUE,
      storage,
      ids: createSequentialIdGenerator(),
      clock,
      logger,
      concurrencyRetries: 3,
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      batchSize: 10,
      reconcileEveryMs: 5 * 60_000,
      keepForMs,
      pageSize: 2,
    }),
  };
};

// The former store as the app reads it: its row in the database's checkpoints.
const formerOn = (
  ledger: ForgetLedger,
  storage: () => Storage,
  clock: FixedClock,
): FormerLedger => ({
  ledger,
  landing: landingLedger({ ledger, checkpoints: () => storage().checkpointStore, clock }).landing,
});

const opened =
  (ledgers: readonly FormerLedger[], failure: unknown = null) =>
  async () => ({
    ledgers,
    failure: failure === null ? null : { error: failure },
  });

// A landing that names the row the test says, and counts its renewals.
const landingAt = (store: number) => {
  let value = store;
  const renewals: number[] = [];
  const rows: string[] = [];
  const landing: Landing = {
    row: async () => {
      rows.push(landedRowOf(value));
      return landedRowOf(value);
    },
    renew: async () => {
      value += 1;
      renewals.push(value);
    },
    cap: () => Number.POSITIVE_INFINITY,
  };
  return { landing, renewals, rows };
};

const forgotten = async (storage: Storage, person: string): Promise<boolean> =>
  (await storage.personalKeys.list(person)).length === 0;

describe("the reconciliation of the stores a ledger was kept in before", () => {
  it("reads each former store after the ledger in force, from the row of its own, and leaves the database's cursors to the ledger in force", async () => {
    const inForce = await storeOf();
    const former = await storeOf({ entries: [entry("c-1", "e-1")] });
    let storage: Storage | undefined;
    const clock = createFixedClock(NOW);
    const formerLedger = formerOn(former.ledger, () => storage as Storage, clock);
    const set = await setUp({
      inForce: inForce.ledger,
      formers: opened([formerLedger]),
      persons: ["c-1", "c-2"],
      clock,
    });
    storage = set.storage;
    expect(await set.reconciliation.reconcile(NOW)).toBe(1);
    // Its reads show every write at once: nothing is due again.
    expect(set.reconciliation.nextDueAt()).toBeNull();
    expect(await forgotten(set.storage, "c-1")).toBe(true);
    expect(inForce.reads).toHaveLength(1);
    const { checkpointStore } = set.storage;
    expect(await checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(0);
    expect(await checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(0);
    const row = await landedRowIn(former.ledger);
    expect(row).not.toBeNull();
    const read = await checkpointStore.get(row as string);
    expect(read).toBeGreaterThan(0);

    // The next read starts where the row stands, and takes what landed since.
    await former.append([entry("c-2", "e-2", 1)]);
    expect(await set.reconciliation.reconcile(NOW)).toBe(1);
    // The cursor's own landing is read again, a full page, then the next.
    expect(former.reads.at(-2)).toStrictEqual({ after: { landed: read, eventId: "" }, limit: 2 });
    expect(await forgotten(set.storage, "c-2")).toBe(true);
  });

  it("reads a former store without readLanded whole, every time", async () => {
    const former = await storeOf({ entries: [entry("c-1", "e-1")], landed: false });
    const { landing, rows } = landingAt(1);
    const { reconciliation, storage } = await setUp({
      inForce: null,
      formers: opened([{ ledger: former.ledger, landing }]),
      persons: ["c-1"],
    });
    const asked: unknown[] = [];
    const { checkpointStore } = storage;
    const get = checkpointStore.get.bind(checkpointStore);
    checkpointStore.get = (name) => {
      asked.push(name);
      return get(name);
    };
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(former.reads).toStrictEqual([{ limit: 2 }, { limit: 2 }]);
    // No store's row: it has no landing to keep.
    expect(rows).toEqual([]);
    expect(asked.every((name) => typeof name === "string")).toBe(true);
  });

  it("reads a former store that shares the row of the ledger in force from where the database read it, and leaves the row to that ledger", async () => {
    const inForce = await storeOf({ entries: [entry("c-1", "e-1")] });
    const former = await storeOf({
      entries: [entry("c-2", "e-2"), entry("c-3", "e-3", 1), entry("c-4", "e-4", 2)],
    });
    // A copy of the store the ledger in force keeps its entries in: the same row.
    const { reconciliation, storage } = await setUp({
      inForce: inForce.ledger,
      landing: landingAt(7).landing,
      formers: opened([{ ledger: former.ledger, landing: landingAt(7).landing }]),
      persons: ["c-1", "c-2", "c-3", "c-4"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(4);
    expect(former.reads[0]).toStrictEqual({ limit: 2 });
    const [own] = (await inForce.ledger.readLanded?.({ limit: 1 })) ?? [];
    expect(await storage.checkpointStore.get(landedRowOf(7))).toBe(own?.landed);
  });

  it("reads the other former stores when one cannot be opened or read, then fails, keeping what the ledger in force and the others applied", async () => {
    const inForce = await storeOf({ entries: [entry("c-1", "e-1")] });
    const failing = await storeOf();
    const down: ForgetLedger = {
      ...failing.ledger,
      readLanded: async () => {
        throw new Error("former down");
      },
    };
    const good = await storeOf({ entries: [entry("c-2", "e-2")] });
    const unopened = new Error("former unopened");
    const { reconciliation, storage } = await setUp({
      inForce: inForce.ledger,
      formers: opened(
        [
          { ledger: down, landing: landingAt(1).landing },
          { ledger: good.ledger, landing: landingAt(2).landing },
        ],
        unopened,
      ),
      persons: ["c-1", "c-2"],
    });
    expect(await reconciliation.reconcile(NOW)).toStrictEqual({ failed: unopened });
    expect(await forgotten(storage, "c-1")).toBe(true);
    expect(await forgotten(storage, "c-2")).toBe(true);
    expect(reconciliation.reconciled()).toBe(false);

    const read = await setUp({
      inForce: null,
      formers: opened([
        { ledger: down, landing: landingAt(1).landing },
        { ledger: good.ledger, landing: landingAt(2).landing },
      ]),
    });
    const result = await read.reconciliation.reconcile(NOW);
    expect(result).toMatchObject({ failed: { message: "former down" } });
  });

  it("tells a restore by a committed entry a former store holds that the database lacks, once though a copy of the store holds it too", async () => {
    const lost = entry("c-1", "e-1");
    const inForce = await storeOf({ entries: [lost] });
    const former = await storeOf({ entries: [lost] });
    const { reconciliation } = await setUp({
      inForce: inForce.ledger,
      formers: opened([{ ledger: former.ledger, landing: landingAt(2).landing }]),
      persons: ["c-1"],
    });
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reconciliation.undone()).toBe(1);

    const alone = await setUp({
      inForce: (await storeOf()).ledger,
      formers: opened([{ ledger: former.ledger, landing: landingAt(2).landing }]),
      persons: ["c-1"],
    });
    expect(await alone.reconciliation.reconcile(NOW)).toBe(1);
    expect(alone.reconciliation.undone()).toBe(1);
  });

  it("keeps what a store read told of a restore though a former store fails after it", async () => {
    // Committed, and nothing left to forget of a person who holds no key: lost to a restore.
    const inForce = await storeOf({ entries: [entry("c-9", "e-9")] });
    const { reconciliation } = await setUp({
      inForce: inForce.ledger,
      formers: opened([], new Error("former unopened")),
    });
    expect(await reconciliation.reconcile(NOW)).toMatchObject({ failed: expect.any(Error) });
    expect(reconciliation.undone()).toBe(1);
  });

  it("reads a former store whose reads lag once more its delay after first reading it, and after a restore found renews its row first", async () => {
    const former = await storeOf({ visibilityDelayMs: DELAY_MS });
    const { landing, renewals } = landingAt(1);
    const quick = await storeOf({ entries: [entry("c-1", "e-1")] });
    const quickLanding = landingAt(5);
    const { reconciliation, clock, storage } = await setUp({
      persons: ["c-1", "c-2"],
      inForce: (await storeOf()).ledger,
      formers: opened([
        { ledger: former.ledger, landing },
        { ledger: quick.ledger, landing: quickLanding.landing },
      ]),
    });
    expect(reconciliation.nextDueAt()).toBeNull();
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(reconciliation.nextDueAt()).toStrictEqual(new Date(NOW.getTime() + DELAY_MS));
    const quickRead = await storage.checkpointStore.get(landedRowOf(5));
    expect(quickRead).toBeGreaterThan(0);
    expect(renewals).toEqual([]);
    clock.advance(DELAY_MS);
    expect(await reconciliation.reconcile(clock.now())).toBe(0);
    expect(reconciliation.nextDueAt()).toBeNull();

    await reconciliation.restored(true);
    await former.append([entry("c-2", "e-2")]);
    expect(await reconciliation.reconcile(clock.now())).toBe(1);
    expect(renewals).toEqual([2]);
    // Read from the row its new value names, which it moves.
    expect(await storage.checkpointStore.get(landedRowOf(2))).toBeGreaterThan(0);
    // One whose reads show every write keeps its row, and reads from it.
    expect(quickLanding.renewals).toEqual([]);
    expect(quick.reads.at(-1)).toMatchObject({ after: { landed: quickRead } });
    // Due once more its delay later, for what the restore lost that its reads did not show yet.
    expect(reconciliation.nextDueAt()).toStrictEqual(new Date(clock.now().getTime() + DELAY_MS));
    expect(await reconciliation.reconcile(clock.now())).toBe(0);
    expect(renewals).toEqual([2]);
    reconciliation.declared(0);
  });

  it("reads a former store whose row cannot be renewed from the first, keeping nothing of where", async () => {
    const former = await storeOf({ entries: [entry("c-1", "e-1")], visibilityDelayMs: DELAY_MS });
    const landing: Landing = {
      row: async () => landedRowOf(3),
      renew: async () => {
        throw new Error("refused");
      },
      cap: () => Number.POSITIVE_INFINITY,
    };
    const errors: string[] = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, fields) => {
        if (fields?.error instanceof Error) errors.push(`${message}: ${fields.error.message}`);
      },
    };
    const { reconciliation, storage } = await setUp({
      inForce: null,
      formers: opened([{ ledger: former.ledger, landing }]),
      persons: ["c-1"],
      logger,
    });
    await reconciliation.restored(true);
    expect(await reconciliation.reconcile(NOW)).toBe(1);
    expect(former.reads).toStrictEqual([{ limit: 2 }]);
    expect(await storage.checkpointStore.get(landedRowOf(3))).toBe(0);
    expect(errors).toEqual([
      "former forget ledger's store could not be read from the first again: refused",
    ]);
  });

  it("reconciles former stores alone when the configuration names no ledger in force, and prunes nothing", async () => {
    const former = await storeOf({ entries: [entry("c-1", "e-1")] });
    const { reconciliation, storage } = await setUp({
      inForce: null,
      formers: opened([{ ledger: former.ledger, landing: landingAt(4).landing }]),
      persons: ["c-1"],
    });
    expect(await reconciliation.sweep(new Date(NOW.getTime() + 10 * 60_000))).toBe(1);
    expect(await forgotten(storage, "c-1")).toBe(true);
    expect(await reconciliation.drain(NOW)).toBe(0);
  });

  it("keeps the highest generation an entry a former store holds was written at, of those that tell a restore with nothing left to apply", async () => {
    const lost = (eventId: string, generation: number): ForgetLedgerEntry => ({
      ...entry("c-9", eventId),
      reached: { generation, position: 0 },
    });
    const former = await storeOf({ entries: [lost("e-1", 3), lost("e-2", 2)] });
    const { reconciliation, storage } = await setUp({
      inForce: null,
      formers: opened([{ ledger: former.ledger, landing: landingAt(1).landing }]),
    });
    // The database stands past where each was written: only their loss tells the restore.
    await storage.checkpointStore.set(RESTORE_GENERATION, 5);
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reconciliation.undone()).toBe(1);
    expect(reconciliation.past()).toBe(3);
  });

  it("prunes in the periodic reconciliation each former store that prunes, past keepFor, after the ledger in force, each recorded as a former store's", async () => {
    const inForce = await storeOf();
    const pruning = await storeOf({ entries: [entry("c-1", "e-1")] });
    const failing = await storeOf();
    const without = await storeOf();
    const { prune: _, ...unprunable } = without.ledger;
    const pruned: string[] = [];
    const records: {
      readonly operation: string;
      readonly outcome: string;
      readonly detail: unknown;
    }[] = [];
    const errors: string[] = [];
    const DAY = 24 * 60 * 60_000;
    const { reconciliation } = await setUp({
      inForce: inForce.ledger,
      formers: opened([
        { ledger: pruning.ledger, landing: landingAt(1).landing },
        {
          ledger: { ...failing.ledger, prune: async () => 0 },
          landing: landingAt(2).landing,
        },
        { ledger: unprunable, landing: landingAt(3).landing },
      ]),
      persons: ["c-1"],
      keepForMs: 30 * DAY,
      logger: {
        ...silentLogger,
        error: (message, fields) => {
          errors.push(`${message}: ${String((fields?.error as Error | undefined)?.message)}`);
        },
      },
      recordAccess: async (record) => {
        records.push(record);
      },
      pruneFormer: async (ledger, now, keepForMs) => {
        if (ledger.read === pruning.ledger.read) {
          pruned.push(`${now.toISOString()} ${keepForMs}`);
          return { before: "2026-01-30T00:00:00.000Z", entries: 1 };
        }
        throw new Error("former store down");
      },
    });
    const at = new Date(NOW.getTime() + 10 * 60_000);
    await reconciliation.sweep(at);
    expect(pruned).toEqual([`${at.toISOString()} ${30 * DAY}`]);
    expect(errors).toEqual(["former forget ledger could not be pruned: former store down"]);
    expect(
      records
        .filter(({ operation }) => operation === "pruneForgetLedger")
        .map(({ outcome, detail }) => [outcome, detail]),
    ).toEqual([
      ["ok", { before: "2026-01-30T00:00:00.000Z", entries: 1, named: false, former: true }],
      ["failed", null],
    ]);
  });

  it("prunes no former store without keepFor, nor without what prunes one", async () => {
    const pruning = await storeOf({ entries: [entry("c-1", "e-1")] });
    let asked = 0;
    const pruneFormer = async () => {
      asked += 1;
      return { before: NOW.toISOString(), entries: 0 };
    };
    const kept = await setUp({
      inForce: null,
      formers: opened([{ ledger: pruning.ledger, landing: landingAt(1).landing }]),
      keepForMs: null,
      pruneFormer,
    });
    await kept.reconciliation.sweep(new Date(NOW.getTime() + 10 * 60_000));
    const errors: string[] = [];
    const unpruned = await setUp({
      inForce: null,
      formers: opened([{ ledger: pruning.ledger, landing: landingAt(1).landing }]),
      keepForMs: 60_000,
      logger: {
        ...silentLogger,
        error: (message) => {
          errors.push(message);
        },
      },
    });
    await unpruned.reconciliation.sweep(new Date(NOW.getTime() + 10 * 60_000));
    // What prunes them, without any to prune.
    const none = createForgetLedgerReconciliation({
      ledger: (await storeOf()).ledger,
      pruneFormer,
      recipients: NO_RECIPIENTS,
      intentions: withoutLedger({
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(NOW),
      }),
      retentionDue: NEVER_DUE,
      storage: await memory().createStorage(),
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: {
        ...silentLogger,
        error: (message) => {
          errors.push(message);
        },
      },
      concurrencyRetries: 3,
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      batchSize: 10,
      reconcileEveryMs: 5 * 60_000,
      keepForMs: 60_000,
    });
    expect(await none.sweep(new Date(NOW.getTime() + 10 * 60_000))).toBe(0);
    // One without its prune is left as it is, and nothing fails.
    expect(unpruned.reconciliation.reconciled()).toBe(true);
    expect(errors).toEqual([]);
    expect(asked).toBe(0);
    expect(await pruning.ledger.read({ limit: 10 })).toHaveLength(1);
  });

  it("tells nothing of a restore from a page that failed, which the next reconciliation reads again", async () => {
    // Written where the database had gone further than it stands: it tells a restore.
    const ahead: ForgetLedgerEntry = {
      ...entry("c-9", "e-1"),
      committed: false,
      reached: { generation: 7, position: 0 },
    };
    const inForce = await storeOf({ entries: [ahead, entry("boom", "e-2", 1)] });
    const { reconciliation, storage } = await setUp({
      inForce: inForce.ledger,
      formers: opened([]),
    });
    const { eventStore } = storage;
    const readOne = eventStore.readOne.bind(eventStore);
    let failing = true;
    eventStore.readOne = async (args) => {
      if (failing && args.aggregateId === "boom") throw new Error("database down");
      return readOne(args);
    };
    expect(await reconciliation.reconcile(NOW)).toMatchObject({
      failed: { message: "database down" },
    });
    expect(reconciliation.undone()).toBe(0);
    failing = false;
    expect(await reconciliation.reconcile(NOW)).toBe(0);
    expect(reconciliation.undone()).toBe(1);
    expect(reconciliation.past()).toBe(7);
  });
});
