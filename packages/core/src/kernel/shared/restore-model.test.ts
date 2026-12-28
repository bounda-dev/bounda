import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import {
  type AppendForgetLedgerOptions,
  byLanding,
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerMark,
  LANDED_PER_MS,
  type LandedForgetLedgerEntry,
  type PruneForgetLedgerArgs,
  type ReadForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnreconciledError, RestoreUnreconciledError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type LogFields, type Logger, silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { gdpr } from "../laws/gdpr.ts";
import { appliedEntryOf } from "../personal-data/applied-record.ts";
import { isSealed } from "../personal-data/crypto.ts";
import { createEphemeralKeys } from "../personal-data/ephemeral-keys.ts";
import { defineForgetLedger } from "../personal-data/forget-ledger.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowOf } from "../personal-data/landing.ts";
import {
  pruneAsApplied,
  reconciliationRulesOf,
  strandedEntries,
} from "../personal-data/ledger-prune.ts";
import { eitherReads, reconciledReadsOf } from "../personal-data/reconciled-reads.ts";
import {
  FORGET_LEDGER_GRACE_MS,
  FORGET_LEDGER_LAST_RUN,
  landedReadFrom,
} from "../personal-data/reconciliation.ts";
import { retentionDueOf } from "../personal-data/retention.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import {
  GENERATION_INTERVAL_MS,
  RESTORE_COUNT_MARK,
  RESTORE_COVERED,
  RESTORE_GENERATION,
  RESTORE_MARK,
  RESTORE_RECOUNTED_MARK,
  RESTORE_UNCLAIMED,
  RESTORES_FOUND,
} from "./restores.ts";

// The event in the database an entry stands for: for a record of a hand application, that of the
// entry it applied.
const eventOf = (entry: ForgetLedgerEntry): string => appliedEntryOf(entry).eventId;

// The model of restore counting, and a property that walks interleavings of what can happen to a
// database, its forget ledger, backups and two instances, comparing what the runtime counts with
// what the model says it must.
//
// What is true: a restore puts back a copy; it goes back when the copy lacks an event the database
// held, a restore it handled, or holds a lower generation. Restores the app touched nothing in
// between are one going back, which is all it can ever tell. What is observable: the database, the
// ledger (marks, counts, committed entries, intentions with where the database stood) and what each
// running instance read or committed. A going back is proved, at a look that reads it, by:
//   - the ledger's mark above the database's generation, or its count above the database's, which a
//     pass and a start read;
//   - an entry written after the latest restore counted, committed and whose event the database
//     lacks, or written where the database had gone further than it now stands, which a start
//     reads, and a pass whose reconciliation reads the ledger through, if it landed in the ledger
//     past the last write the database read, however old its time; one written by then is what
//     that restore lost, however late the ledger takes it;
//   - a restore the adapter counted in place, putting a copy back as `bounda restore` does, which
//     the database holds until a look takes it: the database counts each such restore, though one
//     look handles it with another;
//   - what an instance running when the copy came back read or committed past it, which its own
//     next pass reads, or its stop leaves in the ledger as a mark: a generation past the copy's, a
//     count past it, the same count counted later, or its newest event gone while the count stayed
//     as it read it.
// Each look must count, once, a going back it proves; one nothing proves reads the same as a
// database that never went back, and counts nothing. An operator's declaration counts unless the
// database stands where handling the last restore left it and nothing proves another; the operator
// then says `again` for a copy. The runtime's count
// is how many restores an instance handled first, and, while the ledger took every count, the
// count the database holds.
//
// An operator prunes the ledger with no app (`bounda forget-ledger prune`), at any moment, with a
// `keepFor` of nothing, so only what the database has applied bounds it: what the ledger proves of
// the database must read the same after a prune as before, and a prune removes only entries the
// database holds the event of or will not read again, and intentions and commits nothing can
// apply: the database stands where an intention was written or further, a commit was written by
// the time the latest restore was counted, and the person holds no key in force they name, or, for a redaction's, no event the redaction reaches holds a value their keys open, or,
// for a retention's, the retention would not forget them now, as the retention says. The ledger
// moves to another store now and then, its entries with it: the store it left keeps them, which
// no app reads, and the prune removes there only what the database holds or nothing applies,
// whatever its cursor read, so what that store would prove of the database, read again, stays.
// It also moves without its entries, its marks alone, and the operator then applies again, through
// an instance, what the store it left keeps that no app applies (`bounda forget-ledger apply`),
// or what was written there that the database never held: what it applies the database holds
// after, and the ledger a record of the application, made then, whose event is the entry's, which
// a look reads as any other entry. A copy taken before the application, restored, lacks it: the
// look that follows applies it again from that record, as it applies a
// committed entry, unless a prune or a move took the record first.
//
// The ledger shows every write it took to the next read, as every forget ledger must.

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.email()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.email()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ email: command.payload.email })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const START = new Date("2026-04-01T00:00:00.000Z");
const RECONCILE_EVERY_MS = 24 * 60 * 60_000;
const RETENTION_MS = 24 * 60 * 60_000;
// How long before it lands a stranded forgetting was made: long before, as one left in another
// store is.
const STRANDED_AGO_MS = 30 * 60_000;

type Instance = 0 | 1;
const INSTANCES: readonly Instance[] = [0, 1];

// `commitsDown` takes intentions and refuses committed copies, as a ledger that went down between.
type LedgerMode = "up" | "down" | "dropping" | "commitsDown";
type Round = "pass" | "crash" | "stop";

type InstanceAction =
  | { readonly kind: "start"; readonly instance: Instance }
  | { readonly kind: "stop"; readonly instance: Instance }
  | { readonly kind: "crash"; readonly instance: Instance }
  | { readonly kind: "write"; readonly instance: Instance }
  | { readonly kind: "forget"; readonly instance: Instance; readonly person: number }
  | { readonly kind: "forgetUncommitted"; readonly instance: Instance; readonly person: number }
  // A forgetting whose commit failed, asked again: the first intention stays, which nothing applies.
  | { readonly kind: "forgetRetried"; readonly instance: Instance; readonly person: number }
  // A redaction of the person's registration whose commit failed, and one asked again after it.
  | { readonly kind: "redactUncommitted"; readonly instance: Instance; readonly person: number }
  | { readonly kind: "redactRetried"; readonly instance: Instance; readonly person: number }
  // The person active again, which the retention reads.
  | { readonly kind: "touch"; readonly instance: Instance; readonly person: number }
  // A pass whose every commit fails, as one whose retention forgets in a database that refuses.
  | { readonly kind: "retainUncommitted"; readonly instance: Instance }
  // The operator applies again by hand, through the instance, what the store the ledger left keeps
  // that no app applies (`bounda forget-ledger apply`).
  | { readonly kind: "applyStranded"; readonly instance: Instance }
  // A forgetting of a person the database holds lands in the store the ledger left, made a while
  // ago, as one written there by an app the database went back from: stranded, until applied
  // again by hand.
  | { readonly kind: "strand"; readonly instance: Instance; readonly person: number }
  | { readonly kind: "pass"; readonly instance: Instance };

// What happens beside the instances, as the operator's prune does.
type Beside = InstanceAction | { readonly kind: "prune" };

type Action =
  | InstanceAction
  | { readonly kind: "prune" }
  | { readonly kind: "tick" }
  // As long as the retention keeps a person idle.
  | { readonly kind: "age" }
  // The ledger moves to another store, its entries with it, and the store it left keeps them.
  | { readonly kind: "move" }
  // It moves without its entries, its marks alone: the store it left keeps them, and no app reads
  // them there.
  | { readonly kind: "moveBare" }
  | { readonly kind: "backUp"; readonly slot: number }
  // A copy taken, then what the store the ledger left keeps that no app applies applied again by
  // hand: the copy lacks it, its cursor past the time it was made.
  | { readonly kind: "backUpThenApply"; readonly slot: number; readonly instance: Instance }
  | {
      readonly kind: "restore";
      readonly slot: number;
      readonly round: readonly [Round, Round];
    }
  // A copy put back by the adapter, as `bounda restore` does, which counts the restore in the same
  // transaction for the first instance that finds it to take.
  | {
      readonly kind: "restoreInPlace";
      readonly slot: number;
      readonly round: readonly [Round, Round];
    }
  | { readonly kind: "ledger"; readonly mode: LedgerMode }
  | { readonly kind: "release" }
  | { readonly kind: "declare"; readonly instance: Instance }
  | { readonly kind: "together"; readonly first: Beside; readonly second: Beside };

// ---------------------------------------------------------------------------------------------
// The world: one database, one ledger, two instances.

type Rows = ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;

interface EventRow {
  readonly id: string;
  readonly position: number;
}

interface Snapshot {
  readonly events: readonly EventRow[];
  readonly generation: number;
  readonly restores: number;
  // When the database says the latest restore was counted.
  readonly covered: number;
  // The count of a restore the adapter made in place, until an instance takes it.
  readonly unclaimed: number;
  // Who the database holds a key for, unforgotten.
  readonly holding: ReadonlySet<string>;
}

// What the runtime counted in the database's line of copies, as the model keeps it, apart from the
// rows the runtime writes: the restores it handled first, each by when it was counted, when it last
// counted one, and where handling the last one left the database. A copy brings back its own.
interface Lineage {
  readonly counts: readonly number[];
  readonly covered: number;
  readonly handled: Handled | undefined;
}

// Where the database stood once the last restore counted was handled: its newest event, and the
// restores handled, which a copy taken before holds fewer of.
interface Handled {
  readonly head: EventRow | null;
  readonly counts: readonly number[];
}

interface Copy {
  readonly rows: Rows;
  // The copy as a file, which the adapter restores in place.
  readonly file: string;
  readonly snapshot: Snapshot;
  readonly lineage: Lineage;
}

const tablesOf = (db: DatabaseSync): readonly string[] =>
  (
    db
      .prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`)
      .all() as { name: string }[]
  ).map(({ name }) => name);

// What a backup tool copies: every table, and the counter behind the events' positions.
const rowsOf = (db: DatabaseSync): Rows =>
  new Map([
    ...tablesOf(db).map(
      (name) =>
        [
          name,
          db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, SQLInputValue>[],
        ] as const,
    ),
    [
      "sqlite_sequence",
      db.prepare(`SELECT * FROM sqlite_sequence`).all() as Record<string, SQLInputValue>[],
    ],
  ]);

const putBack = (db: DatabaseSync, rows: Rows): void => {
  db.exec("BEGIN IMMEDIATE");
  for (const table of rows.keys()) db.exec(`DELETE FROM "${table}"`);
  for (const [table, kept] of rows) {
    for (const row of kept) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  db.exec("COMMIT");
};

const rowOf = (db: DatabaseSync, name: string): number =>
  (
    db.prepare(`SELECT "position" FROM "bounda_checkpoints" WHERE "subscriber" = ?`).get(name) as
      | { position: number }
      | undefined
  )?.position ?? 0;

const snapshotOf = (db: DatabaseSync): Snapshot => ({
  events: db
    .prepare(`SELECT "id", "position" FROM "bounda_events" ORDER BY "position"`)
    .all() as unknown as EventRow[],
  generation: rowOf(db, RESTORE_GENERATION),
  restores: rowOf(db, RESTORES_FOUND),
  covered: rowOf(db, RESTORE_COVERED),
  unclaimed: rowOf(db, RESTORE_UNCLAIMED),
  holding: new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT "person" FROM "bounda_personal_keys" WHERE "retained_since" IS NULL`,
        )
        .all() as { person: string }[]
    ).map(({ person }) => person),
  ),
});

// How far ahead of the model's clock, or behind it, an instance's clock may run: well past the
// generation's interval, which a look moves it by.
const SKEW_MS = 6 * GENERATION_INTERVAL_MS;

const byMarkValue = (a: ForgetLedgerMark, b: ForgetLedgerMark): number =>
  b.value - a.value || Date.parse(a.raisedAt) - Date.parse(b.raisedAt);

// A ledger as a remote store is: down, down for committed copies alone, or taking writes it lands
// only later, as a call given up for its timeout does. A mark only ever goes up, whoever raises it.
// It reads every write at once, and keeps every value raised under a mark with each time, as the
// SQL ledger does.
const createModelLedger = (gate: () => Promise<void>, now: () => number) => {
  // The store the ledger keeps its entries in, which lands each write past the one before and
  // past where it is told, as a writer's clock tells it: a ledger moved without its entries starts
  // a store anew. Its fence stays with the first.
  const storeAnew = () => createMemoryForgetLedgers({ now: () => 0 }).ledgerOf(DEFAULT_TENANT);
  let inner = storeAnew();
  const { fence } = inner;
  const marks = new Map<string, ForgetLedgerMark[]>();
  const raisedUnder = (name: string): readonly ForgetLedgerMark[] => marks.get(name) ?? [];
  const highestOf = (name: string): number =>
    raisedUnder(name).reduce((highest, { value }) => Math.max(highest, value), 0);
  let mode: LedgerMode = "up";
  // When each committed entry landed, and when the ledger last came back up.
  const committedAt = new Map<string, number>();
  let upSince = Number.NEGATIVE_INFINITY;
  let dropped: (() => Promise<void>)[] = [];
  const refuse = (): never => {
    throw new Error("the ledger is down");
  };
  const write = async (work: () => Promise<void>): Promise<void> => {
    await gate();
    if (mode === "down") refuse();
    if (mode === "dropping") {
      dropped.push(work);
      refuse();
    }
    await work();
  };
  const reading = async (): Promise<void> => {
    await gate();
    if (mode === "down" || mode === "dropping") refuse();
  };
  // Every entry with where it landed.
  const landedOf = async (): Promise<readonly LandedForgetLedgerEntry[]> =>
    inner.readLanded({ limit: Number.MAX_SAFE_INTEGER });
  // Appends as a writer whose clock runs `skew` ahead of the model's, or behind it.
  const appendAs = (
    skew: number,
    entries: readonly ForgetLedgerEntry[],
    { landedAfter = 0 }: AppendForgetLedgerOptions = {},
  ): Promise<void> => {
    if (mode === "commitsDown" && entries.some(({ committed }) => committed !== false)) {
      return gate().then(refuse);
    }
    const landed = Math.max((now() + skew) * LANDED_PER_MS, landedAfter + 1);
    return write(async () => {
      for (const { eventId, committed } of entries) {
        if (committed !== false && !committedAt.has(eventId)) committedAt.set(eventId, now());
      }
      await inner.append(entries, { landedAfter: landed - 1 });
    });
  };
  const ledger: ForgetLedger = {
    append: (entries, options) => appendAs(0, entries, options),
    read: async (args: ReadForgetLedgerArgs) => {
      await reading();
      return inner.read(args);
    },
    readLanded: async ({ after, limit }) => {
      await reading();
      return inner.readLanded({ ...(after === undefined ? {} : { after }), limit });
    },
    readMark: async (name) => {
      await reading();
      return [...raisedUnder(name)];
    },
    raiseMark: (name, mark) =>
      write(async () => {
        const held = marks.get(name) ?? [];
        if (
          held.some(({ value, raisedAt }) => value === mark.value && raisedAt === mark.raisedAt)
        ) {
          return;
        }
        marks.set(
          name,
          [...held, { value: mark.value, raisedAt: mark.raisedAt }].sort(byMarkValue),
        );
      }),
    // The highest raised before stays, at its earliest time.
    pruneMarks: async (name: string, before: string) => {
      await reading();
      const pruned = raisedUnder(name)
        .filter(({ raisedAt }) => raisedAt < before)
        .slice(1);
      marks.set(
        name,
        (marks.get(name) ?? []).filter((kept) => !pruned.includes(kept)),
      );
    },
    clear: () => inner.clear(),
    fence,
    // What a prune removes landed no longer: a write that lands it again lands it then.
    prune: async (args: PruneForgetLedgerArgs) => {
      let removed = 0;
      await write(async () => {
        removed = (await inner.prune?.(args)) ?? 0;
        const kept = new Set(
          (await inner.read({ limit: Number.MAX_SAFE_INTEGER })).map(({ eventId }) => eventId),
        );
        for (const eventId of [...committedAt.keys()]) {
          if (!kept.has(eventId)) committedAt.delete(eventId);
        }
      });
      return removed;
    },
  };
  return {
    ledger,
    // The ledger as an instance whose clock runs `skew` ahead of the model's opens it.
    forWriter: (skew: number): ForgetLedger => ({
      ...ledger,
      append: (entries, options) => appendAs(skew, entries, options),
    }),
    // The store the database reads the ledger from: the highest value of the store's mark.
    store: (): number => highestOf(FORGET_LEDGER_STORE_MARK),
    mark: (): number => highestOf(RESTORE_MARK),
    // When the highest value of the mark was first raised.
    markRaisedAt: (): number => {
      const [highest] = [...raisedUnder(RESTORE_MARK)].sort(byMarkValue);
      return highest === undefined ? 0 : Date.parse(highest.raisedAt);
    },
    // The highest count of restores raised from `after` on, a recount's aside.
    countFrom: (after: number): number => {
      const recounted = raisedUnder(RESTORE_RECOUNTED_MARK);
      return raisedUnder(RESTORE_COUNT_MARK)
        .filter(
          ({ value, raisedAt }) =>
            Date.parse(raisedAt) >= after &&
            !recounted.some((recount) => recount.value === value && recount.raisedAt === raisedAt),
        )
        .reduce((highest, { value }) => Math.max(highest, value), 0);
    },
    marks: (): readonly (readonly [string, readonly ForgetLedgerMark[]])[] =>
      [RESTORE_MARK, RESTORE_COUNT_MARK, RESTORE_RECOUNTED_MARK].flatMap((name) => {
        const raised = raisedUnder(name);
        return raised.length === 0 ? [] : [[name, raised] as const];
      }),
    // Every entry the ledger holds.
    entries: (): Promise<readonly ForgetLedgerEntry[]> =>
      inner.read({ limit: Number.MAX_SAFE_INTEGER }),
    landed: landedOf,
    // A store without the entries, the marks left as they were: what a ledger moved without its
    // entries reads in the store it moved to, which lands its writes by their writer's clock alone.
    dropEntries: (): void => {
      inner = storeAnew();
      // Nothing the new store holds landed before: a write taken only later lands there when it
      // lands.
      committedAt.clear();
    },
    mode: (): LedgerMode => mode,
    upSince: (): number => upSince,
    // The committed entries that landed by `at`.
    committedBy: async (at: number): Promise<readonly ForgetLedgerEntry[]> =>
      (await inner.read({ limit: Number.MAX_SAFE_INTEGER })).filter(
        (entry) => entry.committed !== false && (committedAt.get(entry.eventId) ?? at + 1) <= at,
      ),
    set: (next: LedgerMode): void => {
      if (next === "up" && mode !== "up") upSince = now();
      mode = next;
    },
    release: async (): Promise<void> => {
      const landing = dropped;
      dropped = [];
      for (const land of landing) await land();
    },
  };
};

interface Memory {
  readonly generation: number;
  readonly restores: number;
  readonly covered: number;
  readonly witness: EventRow | null;
}

interface Live {
  readonly app: BoundaApp<Registry>;
  readonly clock: FixedClock;
  readonly prefix: string;
  // The events it committed, whose copies it appends to the ledger again before each look.
  readonly commits: Set<string>;
  // When it last read the ledger through for a start or a restore it found: what had landed by
  // then is applied.
  anchor: number;
  memory: Memory;
}

const RESTARTED = "the database went back to an earlier copy; background jobs start over";

interface ModelRun {
  // How many restores the model says the instances must have handled first, and how many they did.
  readonly expected: number;
  readonly counted: number;
  // The count the database holds at the end, and how many restores the adapter counted in place
  // beside another no look handled yet, one it counted that no instance took, the database's or
  // the copy's, or a going back nothing proved: one look handles both, and the database counts
  // each, unless a copy put back later holds neither.
  readonly stored: number;
  readonly inPlaceBeside: number;
  readonly answered: boolean;
  readonly violations: readonly string[];
  readonly trace: readonly string[];
}

// How far ahead of the model's clock, or behind it, the clock of each instance started runs, in
// turn, again from the first once all are taken; every clock tells the model's time without any.
const skewsOf = (skews: readonly number[]): (() => number) => {
  let next = 0;
  return () => {
    const skew = skews[next % Math.max(1, skews.length)] ?? 0;
    next += 1;
    return skew;
  };
};

const createWorld = (
  scheduler?: fc.Scheduler,
  skews: readonly number[] = [],
  // Whether every instance's configuration names the store the ledger last moved from among
  // `formerForgetLedgers`, which its reconciliation then reads as it reads the ledger.
  named = false,
) => {
  const skewOf = skewsOf(skews);
  // While two instances act at once, the scheduler decides in which order each call to the ledger
  // answers.
  let interleaving = false;
  const gate = async (): Promise<void> => {
    if (interleaving && scheduler !== undefined) await scheduler.schedule(Promise.resolve());
  };
  const { adapter, db } = createNodeSqliteAdapter(":memory:");
  // Where the copies are kept as files, removed with the world.
  const copies = mkdtempSync(join(tmpdir(), "bounda-restore-model-"));
  const keys = createEphemeralKeys();
  const ledger = createModelLedger(gate, () => now);
  // The store the ledger last moved from, a store anew at each move: read by the instances of a
  // world that names it, by no app in any other.
  const storeLeft = () => createModelLedger(gate, () => now);
  let left = storeLeft();
  // Whichever store it is now, as the configuration names it.
  const former: ForgetLedger = {
    append: (entries, options) => left.ledger.append(entries, options),
    read: (args) => left.ledger.read(args),
    readLanded: (args) => left.ledger.readLanded(args),
    readMark: (name) => left.ledger.readMark(name),
    raiseMark: (name, mark) => left.ledger.raiseMark(name, mark),
    pruneMarks: (name, before) =>
      (left.ledger.pruneMarks as NonNullable<ForgetLedger["pruneMarks"]>).call(
        left.ledger,
        name,
        before,
      ),
    clear: () => left.ledger.clear(),
    fence: {
      read: () => left.ledger.fence.read(),
      set: (fence) => left.ledger.fence.set(fence),
    },
    prune: (args: PruneForgetLedgerArgs) =>
      (left.ledger.prune as NonNullable<ForgetLedger["prune"]>).call(left.ledger, args),
  };
  // The configuration of an instance whose clock runs `skew` ahead of the model's: its ledger's
  // writes land by that clock.
  const configOf = (skew: number): Config => ({
    storage: adapter,
    runtime: {
      personalData: {
        keyWrapper: keys.keyWrapper,
        tenantKeys: keys.tenantKeys,
        retention: "1d",
        forgetLedger: {
          store: defineForgetLedger(() => ledger.forWriter(skew)),
          reconcileEvery: RECONCILE_EVERY_MS,
        },
        ...(named ? { formerForgetLedgers: [defineForgetLedger(() => former)] } : {}),
      },
      policies: { retry: { strategy: "none" } },
    },
  });
  const config = configOf(0);
  // Where the database last read the store the ledger keeps its entries in, as its row says.
  const landedNow = (): number => {
    const store = ledger.store();
    return store === 0 ? 0 : rowOf(db, landedRowOf(store));
  };
  // And the store the ledger last moved from.
  const formerLandedNow = (): number => {
    const store = left.store();
    return store === 0 ? 0 : rowOf(db, landedRowOf(store));
  };
  const rules = reconciliationRulesOf({
    registry,
    config: resolveConfig(config, [gdpr], null),
    recorded: [],
  });
  const instances: (Live | null)[] = [null, null];
  const backups = new Map<number, Copy>();
  let backed = 0;
  let inPlaceBeside = 0;
  let now = START.getTime();
  let started = 0;
  let persons = 0;
  // The forgettings stranded in the store the ledger left, each by an id of its own.
  let strands = 0;
  let firsts = 0;
  const trace: string[] = [];
  // What the runtime answered that the model says it must not.
  const violations: string[] = [];

  // Going backs no look proved yet, each the database it replaced and the copy.
  interface Episode {
    readonly replaced: Snapshot;
    readonly copy: Snapshot;
    // The instances running when it happened that read or committed what the copy lacks.
    readonly remembered: Set<Live>;
  }
  let open: Episode[] = [];
  // The restores since the app last touched the database: the database the first replaced, and
  // the going back they make, if any.
  let unlooked: {
    replaced: Snapshot;
    counts: readonly number[];
    episode: Episode | null;
  } | null = null;
  let expected = 0;
  // How many times the database truly went back, as the model sees it.
  let goingBacks = 0;
  let lineage: Lineage = { counts: [], covered: 0, handled: undefined };

  const logger = (instance: Instance): Logger => {
    const at =
      (level: string) =>
      (message: string, fields?: LogFields): void => {
        if (message === RESTARTED && fields?.first === true) {
          firsts += 1;
          lineage = { ...lineage, counts: [...lineage.counts, firsts], covered: now };
        }
        const live = instances[instance];
        if (message === RESTARTED && live != null) {
          live.anchor = now;
        }
        if (process.env.BOUNDA_MODEL_LOG === "1") {
          trace.push(
            `  ! ${level} ${message} ${JSON.stringify(fields, (key, value) => (key === "error" ? String(value) : value))}`,
          );
        }
      };
    return { ...silentLogger, warn: at("warn"), error: at("error") };
  };

  // What an instance read at a look.
  const memoryOf = (): Memory => {
    const snapshot = snapshotOf(db);
    return {
      generation: snapshot.generation,
      restores: snapshot.restores,
      covered: snapshot.covered,
      witness: snapshot.events.at(-1) ?? null,
    };
  };

  // The newest event an instance committed is what it watches from then on, unless it watches a
  // newer one; one that committed nothing watches what it read.
  // `applied` names the events it committed under the ids of the entries it applied again by hand.
  const committedBy = (live: Live, applied: ReadonlySet<string> = new Set()): void => {
    const owns = snapshotOf(db).events.filter(
      ({ id }) => id.startsWith(live.prefix) || applied.has(id),
    );
    for (const { id } of owns) live.commits.add(id);
    const own = owns.at(-1);
    const { witness } = live.memory;
    if (own !== undefined && (witness === null || own.position > witness.position)) {
      live.memory = { ...live.memory, witness: own };
    }
  };

  // A restore the adapter counted in place, which the next look takes.
  const countedInPlace = ({ unclaimed, restores }: Snapshot): boolean =>
    unclaimed > 0 && unclaimed === restores;

  // What a running instance read or committed that the copy lacks.
  // A count past what it read was moved by another instance, which counted a restore of a copy
  // without its newest event as well as one taken after: the event lost tells it nothing more.
  // The same count, counted later than the copy says, is a count the copy lacks. A copy counted
  // later than it read, whatever count it holds, as one that could not read the ledger's takes a
  // lower one, reads as another instance's count of a copy that lacked what it read.
  const remembers = (memory: Memory, copy: Snapshot): boolean => {
    if (copy.covered > memory.covered) return false;
    if (memory.generation > copy.generation || memory.restores > copy.restores) return true;
    if (memory.restores === copy.restores && memory.covered > copy.covered) return true;
    const { witness } = memory;
    if (witness === null || memory.restores < copy.restores) return false;
    return copy.events.find(({ position }) => position === witness.position)?.id !== witness.id;
  };

  // A copy lacks a restore the database it replaced handled, whatever value its count took: a count
  // made while the ledger could not say the latest takes a value already counted.
  const wentBack = (
    replaced: Snapshot,
    replacedCounts: readonly number[],
    copy: Snapshot,
    copyCounts: readonly number[],
  ): boolean =>
    copy.generation < replaced.generation ||
    replacedCounts.some((count) => !copyCounts.includes(count)) ||
    replaced.events.some(
      ({ id, position }) => copy.events.find((event) => event.position === position)?.id !== id,
    );

  // What the ledger proves of the database as it now stands, for a look that reads it.
  // What the mark proves of the database: past its generation, raised since the latest restore
  // counted, or, with `all`, whenever it was raised. A count of restores past the one the database
  // holds, raised since the latest restore counted, proves it too: a copy from before that count.
  const markProves = (all: boolean, { generation, restores }: Snapshot): boolean => {
    if (all) return ledger.mark() > generation || ledger.countFrom(0) > restores;
    // A value raised before the latest restore counted is what it left behind, though a count
    // that could not read it did not move past it.
    const behind = ledger.mark() > generation && ledger.markRaisedAt() > lineage.covered;
    return behind || ledger.countFrom(lineage.covered) > restores;
  };

  const readable = (): boolean => ledger.mode() === "up" || ledger.mode() === "commitsDown";

  // `entries`: whether the look reads the entries too, as a start does.
  const ledgerProves = async (entries: boolean, all = false): Promise<boolean> => {
    if (!readable()) return false;
    const current = snapshotOf(db);
    if (markProves(all, current)) return true;
    if (!entries) return false;
    return (await entriesProve(readFromCursor(await ledger.landed()))) || (await formerProves());
  };

  // What a look of a world that names it reads of the store the ledger last moved from proves: its
  // entries past the database's row of that store, read after the ledger.
  const formerProves = async (
    cursor = formerLandedNow(),
    current: Snapshot = snapshotOf(db),
    covered = lineage.covered,
    before = Number.POSITIVE_INFINITY,
  ): Promise<boolean> =>
    named &&
    (await entriesProve(
      readFromCursor(await left.landed(), cursor).filter(
        ({ forgottenAt }) => Date.parse(forgottenAt) < before,
      ),
      current,
      covered,
    ));

  // What a reconciliation reads of the ledger: what landed since the last write the database read
  // landed, its landed cursor, which a copy brings back as it held it; however old the entries' own
  // time.
  const readFromCursor = (
    entries: readonly LandedForgetLedgerEntry[],
    cursor = landedNow(),
  ): readonly LandedForgetLedgerEntry[] => {
    const from = landedReadFrom(cursor);
    return from === undefined ? entries : entries.filter((entry) => byLanding(entry, from) > 0);
  };

  // What a look that reads these entries proves of the database as it now stands: of those
  // written after the latest restore counted, a committed one whose event the database lacks, or
  // one written where the database had gone further than it now stands. One written by then is what
  // that restore lost, or one before, as one the ledger takes only after the count tells: the
  // database holding it since, and losing it again, leaves nothing a look reads but what tells that
  // going back otherwise.
  // Events are only ever appended: a database holding fewer than when an entry was written went
  // back since, however far its generation moved.
  const entriesProve = async (
    entries: readonly ForgetLedgerEntry[],
    current: Snapshot = snapshotOf(db),
    covered = lineage.covered,
  ): Promise<boolean> => {
    const held = new Set(current.events.map(({ id }) => id));
    const last = current.events.at(-1)?.position ?? 0;
    return entries.some((entry) => {
      const { forgottenAt, committed, reached } = entry;
      if (Date.parse(forgottenAt) <= covered) return false;
      if (committed !== false && !held.has(eventOf(entry))) return true;
      return (
        reached !== undefined &&
        (reached.generation > current.generation || reached.position > last)
      );
    });
  };

  const headNow = (): Handled => {
    const snapshot = snapshotOf(db);
    return { head: snapshot.events.at(-1) ?? null, counts: lineage.counts };
  };
  // Where a pass that counted a restore left the database once it handled it: its retention runs
  // after, and forgets anew at the pass's time, where a forgetting the ledger held is committed
  // again at the time it was first made, which may be the pass's own, and so does the scrub of a
  // redaction it claims after, which redacts anew what was written since. What the database held
  // when the pass began, another instance's retention among it, is handled as it stands.
  const handledBy = (passAt: number, found: Snapshot): Handled => {
    const held = new Set(found.events.map(({ id }) => id));
    const rows = db
      .prepare(
        `SELECT "id", "position", "type", "timestamp", "payload" FROM "bounda_events" ORDER BY "position"`,
      )
      .all() as unknown as (EventRow & {
      readonly type: string;
      readonly timestamp: string;
      readonly payload: string;
    })[];
    const handling = rows.filter(
      ({ id, type, timestamp, payload }) =>
        held.has(id) ||
        Date.parse(timestamp) < passAt ||
        (type === "PersonalDataForgotten"
          ? (JSON.parse(payload) as { reason?: unknown }).reason !== "retention"
          : type !== "PersonalDataRedacted"),
    );
    const last = handling.at(-1);
    return {
      head: last === undefined ? null : { id: last.id, position: last.position },
      counts: lineage.counts,
    };
  };
  const standsWhereHandled = (): boolean => {
    const { head, counts } = headNow();
    const { handled } = lineage;
    return (
      handled !== undefined &&
      head?.id === handled.head?.id &&
      head?.position === handled.head?.position &&
      counts.length === handled.counts.length &&
      counts.every((count, index) => handled.counts[index] === count)
    );
  };

  const proved = (why: string): void => {
    if (open.length === 0) return;
    expected += 1;
    trace.push(`    proved by ${why}`);
    open = [];
    settledAfter = true;
  };
  // Whether the look under way counted, so where it leaves the database is where handling it left it.
  let settledAfter = false;

  // What a look by `instance` can prove, read before it looks: a start reads the ledger's entries
  // too, a pass what the instance remembers.
  const proofFor = async (
    instance: Instance,
    kindOfLook: "start" | "pass",
  ): Promise<string | null> => {
    if (open.length === 0) return null;
    if (countedInPlace(snapshotOf(db))) return "the count the adapter made in place";
    const live = instances[instance];
    if (
      kindOfLook === "pass" &&
      open.some(({ remembered }) => live != null && remembered.has(live))
    ) {
      return `what instance ${instance} remembers`;
    }
    return (await ledgerProves(kindOfLook === "start")) ? "the ledger" : null;
  };

  // A look counts what it proves then, not at a later one. Looks at once, two together or a
  // restore's round, are compared once all are done.
  let together = false;
  const countedAsProved = (): void => {
    if (firsts !== expected) {
      violations.push(`after the look, ${firsts} counted, the model says ${expected}`);
    }
  };
  const looked = (proof: string | null): void => {
    unlooked = null;
    if (proof !== null) proved(proof);
    if (!interleaving && !together) countedAsProved();
  };

  const startInstance = async (instance: Instance): Promise<void> => {
    if (instances[instance] !== null || starting.has(instance)) return;
    starting.add(instance);
    try {
      await startingInstance(instance);
    } finally {
      starting.delete(instance);
    }
  };
  // The instances whose start is under way.
  const starting = new Set<Instance>();

  const startingInstance = async (instance: Instance): Promise<void> => {
    started += 1;
    const prefix = `i${instance}s${started}-`;
    const startedAt = now;
    const proof = await proofFor(instance, "start");
    const clock = createFixedClock(new Date(now));
    let app: BoundaApp<Registry>;
    try {
      app = await createApp<Registry>({
        registry,
        config: configOf(skewOf()),
        env: {},
        ids: createSequentialIdGenerator({ prefix }),
        clock,
        logger: logger(instance),
      });
    } catch (error) {
      if (!(error instanceof ForgetLedgerUnreconciledError)) throw error;
      // A look all the same: the start counted what it found before the ledger, which it could not
      // read, failed it.
      looked(proof);
      return;
    }
    const live: Live = {
      app,
      clock,
      prefix,
      commits: new Set(),
      anchor: startedAt,
      memory: memoryOf(),
    };
    instances[instance] = live;
    looked(proof);
    if (settledAfter) lineage = { ...lineage, handled: headNow() };
    settledAfter = false;
    live.memory = memoryOf();
  };

  const pass = async (instance: Instance): Promise<void> => {
    const live = instances[instance];
    if (live === null || live === undefined) return;
    const passProof = await proofFor(instance, "pass");
    // A pass whose reconciliation reads the ledger through, after a restore it found, on a round,
    // or at last after the start's failed, is a look that reads the entries, as a start's is:
    // those written before the pass, the commits it appends again first among them, against the
    // database as the pass found it.
    const readableBefore = readable();
    const before = snapshotOf(db);
    const coveredBefore = lineage.covered;
    const cursorBefore = landedNow();
    const formerCursorBefore = formerLandedNow();
    const committedBefore = new Set(
      (await ledger.entries())
        .filter(({ committed }) => committed !== false)
        .map(({ eventId }) => eventId),
    );
    await live.app.runUntilIdle();
    const readThrough =
      passProof === null &&
      readableBefore &&
      (await live.app.getLag()).forgetLedger?.reconciled === true &&
      rowOf(db, FORGET_LEDGER_LAST_RUN) >= now &&
      ((await entriesProve(
        readFromCursor(
          (
            await ledger.landed()
          )
            .filter(({ forgottenAt }) => Date.parse(forgottenAt) < now)
            // Committed by this pass's reconciliation, it read the intention.
            .map((entry) =>
              entry.committed === false ||
              committedBefore.has(entry.eventId) ||
              live.commits.has(entry.eventId)
                ? entry
                : { ...entry, committed: false as const },
            ),
          cursorBefore,
        ),
        before,
        coveredBefore,
      )) ||
        (await formerProves(formerCursorBefore, before, coveredBefore, now)));
    looked(passProof ?? (readThrough ? "the entries its reconciliation read" : null));
    // A restore the pass found it handles before its retention runs, and so one the entries its
    // reconciliation read tell, which runs first in the pass.
    if (settledAfter) lineage = { ...lineage, handled: handledBy(now, before) };
    settledAfter = false;
    live.memory = memoryOf();
    await appliedInTime(live);
  };

  // Every committed forgetting that landed by the instance's start, or by a restore it found, is
  // applied by its next pass: the database holds its event, or the person no key it names. Only while the ledger answered and the database took every commit
  // throughout, and the database went back to no copy since, which an instance may not tell.
  let restoredAt = Number.NEGATIVE_INFINITY;
  const appliedInTime = async (live: Live): Promise<void> => {
    const anchor = live.anchor;
    if (interleaving || refusing || refusedAt >= anchor) return;
    if (ledger.mode() !== "up" || ledger.upSince() >= anchor) return;
    if (restoredAt > anchor) return;
    const held = new Set(snapshotOf(db).events.map(({ id }) => id));
    for (const entry of await ledger.committedBy(anchor)) {
      if (held.has(eventOf(entry)) || !(await pending(entry))) continue;
      violations.push(`${entry.eventId}, landed by ${anchor}, is not applied at ${now}`);
    }
    // What was applied again by hand before then, which a copy restored since may lack, as the
    // model knows it apart from what the ledger holds.
    // Of the store the ledger last moved from, which a world that names it reads after the ledger:
    // one moved to since holds only what landed after.
    if (named) {
      // Written by then: one landed at the anchor's moment came after the look, as a strand beside
      // a start.
      for (const entry of await left.committedBy(anchor - 1)) {
        if (held.has(eventOf(entry)) || !(await pending(entry))) continue;
        violations.push(
          `${entry.eventId}, landed in the store left by ${anchor}, is not applied at ${now}`,
        );
      }
    }
    for (const [eventId, { entry, at }] of handApplied) {
      if (at > anchor || ledger.upSince() >= at) continue;
      if (held.has(eventId) || !(await pending(entry))) continue;
      violations.push(`${eventId}, applied again by hand at ${at}, is not applied at ${now}`);
    }
  };

  // What the operator applied again by hand while the ledger answered, by its event: whatever
  // copy the database goes back to, a look applies it again, until the ledger loses the record.
  const handApplied = new Map<string, { readonly entry: ForgetLedgerEntry; readonly at: number }>();
  // Forgets what the ledger held a record of before and holds none of now, as a prune or a move
  // leaves it.
  const recordsLost = async (before: ReadonlySet<string>): Promise<void> => {
    const now = new Set((await ledger.entries()).map(eventOf));
    for (const eventId of before) if (!now.has(eventId)) handApplied.delete(eventId);
  };
  const recordsHeld = async (): Promise<ReadonlySet<string>> =>
    new Set(
      (await ledger.entries()).flatMap((entry) =>
        entry.appliedAgain === undefined ? [] : [entry.appliedAgain.eventId],
      ),
    );

  // Whether a reconciliation would still apply the entry: a redaction while it would seal a value,
  // a forgetting while the person holds a key it names, and, for one the retention made, while the
  // retention would forget them now. A change of restrictions or a disclosure is left alone.
  const pending = async (entry: ForgetLedgerEntry): Promise<boolean> => {
    if (entry.redaction !== undefined) {
      return entry.redaction.events.some((target) => seals(entry.personId, target));
    }
    if (entry.restriction !== undefined || entry.disclosure !== undefined) return false;
    const keys = (
      db
        .prepare(`SELECT "fingerprint" FROM "bounda_personal_keys" WHERE "person" = ?`)
        .all(entry.personId) as { fingerprint: string }[]
    ).map(({ fingerprint }) => fingerprint);
    if (!keys.some((fingerprint) => entry.fingerprints?.includes(fingerprint) ?? true)) {
      return false;
    }
    return entry.reason !== "retention" || (await dueNow(entry.personId));
  };

  const holdingNow = (): readonly string[] => [...snapshotOf(db).holding].sort();

  // When a forgetting stranded in the store left was made: a while ago, and, in a world that names
  // that store, never within an instance's skew of the latest restore counted, so the clock of the
  // instance that counted it tells the same as the model whether it came after.
  const strandedAt = (): number => {
    const at = now - STRANDED_AGO_MS;
    if (!named || Math.abs(at - lineage.covered) > SKEW_MS) return at;
    return lineage.covered - SKEW_MS - 1;
  };

  // While a commit is refused, nothing can be applied, and a reconciliation that failed for it
  // waits out its hold.
  let refusing = false;
  let refusedAt = Number.NEGATIVE_INFINITY;
  const failNextCommit = (): void => {
    refusing = true;
    refusedAt = now;
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS "model_fail_commit" BEFORE INSERT ON main."bounda_events" BEGIN SELECT RAISE(ABORT, 'the commit failed'); END`,
    );
  };
  // What a command meets while another action makes the database refuse every commit.
  const refusedCommit = (error: unknown): void => {
    if (!(error instanceof Error && error.message.includes("the commit failed"))) throw error;
  };
  const commitAgain = (): void => {
    refusing = false;
    db.exec(`DROP TRIGGER IF EXISTS temp."model_fail_commit"`);
  };

  const formerEntries = (): Promise<readonly ForgetLedgerEntry[]> => left.entries();

  // The operator's prune, with no app, at the model's time: of the ledger, and of the store it
  // left, which the database does not follow.
  const prune = async (): Promise<void> => {
    const records = await recordsHeld().catch(() => new Set<string>());
    const storage = await adapter.createStorage();
    try {
      for (const [target, followed] of [
        [ledger.ledger, true],
        [former, false],
      ] as const) {
        const { prune: removes } = target;
        if (removes === undefined) continue;
        await pruneAsApplied({
          ledger: {
            read: target.read.bind(target),
            readMark: target.readMark.bind(target),
            fence: target.fence,
            prune: removes.bind(target),
            readLanded: target.readLanded.bind(target),
          },
          forgotten: async () => false,
          withStorage: (work) => work(storage),
          rules: () => rules,
          keepForMs: 0,
          now: new Date(now),
          followed,
        }).catch(() => {
          // The ledger is down, or takes the prune only later.
        });
      }
    } finally {
      await storage.close();
    }
    await recordsLost(records);
  };

  // Whether the retention would forget the person now, as it decides: the model has no category.
  const dueNow = async (personId: string): Promise<boolean> => {
    const storage = await adapter.createStorage();
    try {
      const due = retentionDueOf({
        categories: rules.categories,
        batchSize: rules.batchSize,
      });
      return await due(storage, personId, new Date(now), null);
    } finally {
      await storage.close();
    }
  };

  // Whether a redaction of the target would make a value of the person unreadable: one its
  // registration holds sealed under a key they hold, in force or kept.
  const seals = (personId: string, target: { readonly id: string; readonly type: string }) => {
    const event = db
      .prepare(`SELECT "payload", "person", "type" FROM "bounda_events" WHERE "id" = ?`)
      .get(target.id) as { payload: string; person: string | null; type: string } | undefined;
    if (event === undefined || event.person !== personId || event.type !== target.type) {
      return false;
    }
    const email: unknown = (JSON.parse(event.payload) as { email?: unknown }).email;
    if (!isSealed(email)) return email !== undefined && email !== null;
    return (
      email.$personal.person === personId &&
      db
        .prepare(`SELECT 1 FROM "bounda_personal_keys" WHERE "person" = ? AND "fingerprint" = ?`)
        .get(personId, email.$personal.key) !== undefined
    );
  };

  // An entry whose event the database lacks that nothing applies: for an intention, the database
  // stands where it was written or further, for a commit, the latest restore counted tells it,
  // written by then; and the person holds no key in force it names, or, for a redaction's,
  // nothing is left for it to seal, or, for a retention's, the retention would not forget them
  // now, as the retention decides.
  const inapplicable = async (entry: ForgetLedgerEntry): Promise<boolean> => {
    const { reached } = entry;
    const current = snapshotOf(db);
    const last = current.events.at(-1)?.position ?? 0;
    if (entry.committed !== false) {
      if (Date.parse(entry.forgottenAt) > current.covered) return false;
    } else if (
      reached !== undefined &&
      (reached.generation > current.generation || reached.position > last)
    ) {
      return false;
    }
    if (entry.redaction !== undefined) {
      return !entry.redaction.events.some((target) => seals(entry.personId, target));
    }
    const keys = (
      db
        .prepare(
          `SELECT "fingerprint" FROM "bounda_personal_keys" WHERE "person" = ? AND "retained_since" IS NULL`,
        )
        .all(entry.personId) as { fingerprint: string }[]
    ).map(({ fingerprint }) => fingerprint);
    if (!keys.some((fingerprint) => entry.fingerprints?.includes(fingerprint) ?? true)) return true;
    return entry.reason === "retention" && !(await dueNow(entry.personId));
  };

  // A prune nothing runs beside: it changes nothing a look reads, and nothing a look that read the
  // store the ledger left would.
  const pruneAlone = async (): Promise<void> => {
    const entries = await ledger.landed();
    const left = await formerEntries();
    const proves = await ledgerProves(true, true);
    const leftProves = await entriesProve(left);
    const unread = new Set(readFromCursor(entries).map(({ eventId }) => eventId));
    const held = new Set(snapshotOf(db).events.map(({ id }) => id));
    await prune();
    const kept = new Set((await ledger.entries()).map(({ eventId }) => eventId));
    for (const entry of entries) {
      if (kept.has(entry.eventId) || held.has(eventOf(entry)) || (await inapplicable(entry))) {
        continue;
      }
      if (unread.has(entry.eventId)) {
        violations.push(`the prune removed ${entry.eventId}, which the database has yet to apply`);
      }
    }
    const keptThere = new Set((await formerEntries()).map(({ eventId }) => eventId));
    for (const entry of left) {
      if (keptThere.has(entry.eventId) || held.has(eventOf(entry)) || (await inapplicable(entry))) {
        continue;
      }
      violations.push(
        `the prune removed ${entry.eventId} from the store the ledger left, which the database lacks`,
      );
    }
    if ((await ledgerProves(true, true)) !== proves) {
      violations.push(`the prune changed what the ledger proves from ${proves}`);
    }
    if ((await entriesProve(await formerEntries())) !== leftProves) {
      violations.push(`the prune changed what the store the ledger left proves from ${leftProves}`);
    }
  };

  // A command looks for a restore once it loaded its aggregate, as a pass does, and handles one it
  // finds before it stores anything. It stores nothing while the ledger cannot be reconciled with
  // one, and is refused.
  const register = async (live: Live, instance: Instance, person: string): Promise<void> => {
    const proof = await proofFor(instance, "pass");
    const stored = await live.app.commands
      .registerCustomer?.({ customerId: person, email: `${person}@example.com` })
      .catch((error: unknown) => {
        if (!(error instanceof RestoreUnreconciledError)) refusedCommit(error);
        return null;
      });
    looked(proof);
    if (settledAfter) {
      const own = new Set(stored?.scheduled === false ? stored.eventIds : []);
      const handling = snapshotOf(db).events.filter(({ id }) => !own.has(id));
      lineage = {
        ...lineage,
        handled: { head: handling.at(-1) ?? null, counts: lineage.counts },
      };
    }
    settledAfter = false;
    live.memory = memoryOf();
    committedBy(live);
  };

  const beside = (action: Beside): Promise<void> =>
    action.kind === "prune" ? prune() : instanceAction(action);

  const instanceAction = async (action: InstanceAction): Promise<void> => {
    const live = instances[action.instance];
    // What an instance writes in between makes a restore after it another going back.
    // A crash writes nothing, nor does a forgetting stranded in another store.
    if (
      (live != null && action.kind !== "crash" && action.kind !== "strand") ||
      action.kind === "start"
    ) {
      unlooked = null;
    }
    switch (action.kind) {
      case "start":
        return startInstance(action.instance);
      case "pass":
        return pass(action.instance);
      case "stop":
        if (live === null || live === undefined) return;
        instances[action.instance] = null;
        // What it remembers goes to the ledger as a mark, which proves a copy behind it.
        await live.app.stop();
        return;
      case "crash":
        instances[action.instance] = null;
        return;
      case "write": {
        if (live === null || live === undefined) return;
        persons += 1;
        return register(live, action.instance, `p${persons}`);
      }
      case "forget":
      case "forgetUncommitted":
      case "forgetRetried": {
        if (live === null || live === undefined) return;
        const holding = holdingNow();
        const person = holding[action.person % Math.max(1, holding.length)];
        if (person === undefined) return;
        if (action.kind !== "forget") failNextCommit();
        try {
          await live.app.forget(person);
        } catch {
          // The commit failed, or the ledger is down; the intention may be there.
        } finally {
          commitAgain();
        }
        if (action.kind === "forgetRetried") {
          await live.app.forget(person).catch(() => {
            // The ledger is down.
          });
        }
        committedBy(live);
        return;
      }
      case "redactUncommitted":
      case "redactRetried": {
        if (live === null || live === undefined) return;
        const holding = holdingNow();
        const person = holding[action.person % Math.max(1, holding.length)];
        if (person === undefined) return;
        const registration = db
          .prepare(
            `SELECT "id", "aggregate_type", "aggregate_id", "type" FROM "bounda_events" WHERE "person" = ? AND "type" = 'CustomerRegistered' ORDER BY "position" LIMIT 1`,
          )
          .get(person) as
          | { id: string; aggregate_type: string; aggregate_id: string; type: string }
          | undefined;
        if (registration === undefined) return;
        const events = [
          {
            id: registration.id,
            aggregateType: registration.aggregate_type,
            aggregateId: registration.aggregate_id,
            type: registration.type,
            fields: ["email"],
          },
        ];
        failNextCommit();
        try {
          await live.app.redact(person, { events } as never);
        } catch {
          // The commit failed, or the ledger is down; the intention may be there.
        } finally {
          commitAgain();
        }
        if (action.kind === "redactRetried") {
          await live.app.redact(person, { events } as never).catch(() => {
            // The ledger is down.
          });
        }
        committedBy(live);
        return;
      }
      case "touch": {
        if (live === null || live === undefined) return;
        const holding = holdingNow();
        const person = holding[action.person % Math.max(1, holding.length)];
        if (person === undefined) return;
        return register(live, action.instance, person);
      }
      case "applyStranded": {
        if (live === null || live === undefined) return;
        const storage = await adapter.createStorage();
        let listed: readonly ForgetLedgerEntry[];
        try {
          listed = await strandedEntries({
            storage,
            rules: () => rules,
            now: new Date(now),
            ledger: former,
            // As `bounda forget-ledger stranded` reads them: what the app reads of a store its
            // configuration names among the former ones is not stranded.
            reads: await (async () => {
              const reads = await reconciledReadsOf({
                ledger: ledger.ledger,
                checkpoints: storage.checkpointStore,
              });
              return named
                ? eitherReads(
                    reads,
                    await reconciledReadsOf({
                      ledger: former,
                      checkpoints: storage.checkpointStore,
                    }),
                  )
                : reads;
            })(),
            limit: Number.POSITIVE_INFINITY,
          });
        } catch {
          // The ledger is down.
          return;
        } finally {
          await storage.close();
        }
        // The app reconciles before it applies anything by hand, a look that reads the entries
        // from its cursor.
        const answered = ledger.mode() === "up";
        const proof =
          (await proofFor(action.instance, "pass")) ??
          (readable() &&
          open.length > 0 &&
          ((await entriesProve(readFromCursor(await ledger.landed()))) || (await formerProves()))
            ? "the entries its reconciliation read before applying by hand"
            : null);
        const applied = await live.app.applyAgain(listed).catch(() => null);
        const at = now;
        const appliedIds = new Set(
          (applied ?? []).flatMap(({ eventId, outcome }) =>
            outcome === "applied" ? [eventId] : [],
          ),
        );
        // It looked for a restore whether or not what followed failed, as a pass does.
        looked(proof);
        // Handling it left the database as the reconciliation did, before anything by hand.
        if (settledAfter) {
          const handling = snapshotOf(db).events.filter(({ id }) => !appliedIds.has(id));
          lineage = {
            ...lineage,
            handled: { head: handling.at(-1) ?? null, counts: lineage.counts },
          };
        }
        settledAfter = false;
        live.memory = memoryOf();
        const held = new Set(snapshotOf(db).events.map(({ id }) => id));
        for (const [index, { eventId, outcome }] of (applied ?? []).entries()) {
          if (outcome === "applied" && !held.has(eventId)) {
            violations.push(`${eventId} was applied again by hand, but the database lacks it`);
          }
          if (outcome === "reconciled") {
            violations.push(`${eventId} was listed though the reconciliation reads it`);
          }
          const entry = listed[index];
          if (outcome === "applied" && entry !== undefined && answered) {
            handApplied.set(eventId, { entry: appliedEntryOf(entry), at });
          }
        }
        committedBy(live, appliedIds);
        return;
      }
      case "strand": {
        if (live === null || live === undefined) return;
        const holding = holdingNow();
        const person = holding[action.person % Math.max(1, holding.length)];
        if (person === undefined) return;
        strands += 1;
        const at = strandedAt();
        await former.append([
          {
            personId: person,
            categories: null,
            eventId: `strand-${strands}`,
            forgottenAt: new Date(at).toISOString(),
            reason: "requested",
          },
        ]);
        // Written by an app the database went back from since: a going back, unless the latest
        // restore counted came after, which a look of a world that names the store proves.
        if (named && at > lineage.covered) {
          open.push({ replaced: snapshotOf(db), copy: snapshotOf(db), remembered: new Set() });
          goingBacks += 1;
        }
        return;
      }
      case "retainUncommitted": {
        // The retention of an instance not running commits nothing, and refuses nothing either.
        if (live === null || live === undefined) return;
        failNextCommit();
        try {
          await pass(action.instance);
        } finally {
          commitAgain();
        }
        return;
      }
    }
  };

  const describeAction = (action: Action): string => JSON.stringify(action);

  const state = (): string => {
    const now = snapshotOf(db);
    return `    gen ${now.generation} restores ${now.restores} last ${now.events.at(-1)?.position ?? 0} mark ${ledger.mark()} counted ${firsts} expected ${expected} open ${open.length}`;
  };

  // Whether the ledger answered every call: then it holds every count, and the database's count
  // is every restore found.
  let answered = true;

  // Every action takes a moment: what each instance raises reads as raised after what came before.
  const elapse = (milliseconds: number): void => {
    now += milliseconds;
    for (const live of instances) live?.clock.advance(milliseconds);
  };

  const run = async (action: Action): Promise<void> => {
    if (action.kind === "ledger" && action.mode !== "up") answered = false;
    elapse(1);
    await step(action);
    trace.push(state());
  };

  const step = async (action: Action): Promise<void> => {
    trace.push(describeAction(action));
    switch (action.kind) {
      case "tick":
        elapse(GENERATION_INTERVAL_MS);
        return;
      case "age":
        elapse(RETENTION_MS);
        return;
      case "move":
      case "moveBare": {
        const records = await recordsHeld();
        left = storeLeft();
        await former.append(await ledger.entries());
        if (action.kind === "moveBare") ledger.dropEntries();
        await recordsLost(records);
        return;
      }
      case "backUp": {
        // Nothing to copy before the first start creates the tables.
        if (tablesOf(db).length === 0) return;
        backed += 1;
        const file = join(copies, `copy-${backed}.db`);
        db.exec(`VACUUM INTO '${file}'`);
        backups.set(action.slot, { rows: rowsOf(db), file, snapshot: snapshotOf(db), lineage });
        return;
      }
      case "backUpThenApply":
        await step({ kind: "backUp", slot: action.slot });
        elapse(1);
        await step({ kind: "applyStranded", instance: action.instance });
        return;
      case "restore":
      case "restoreInPlace": {
        const copy = backups.get(action.slot);
        if (copy === undefined) return;
        const replaced = unlooked?.replaced ?? snapshotOf(db);
        const replacedCounts = unlooked?.counts ?? lineage.counts;
        if (action.kind === "restore") putBack(db, copy.rows);
        else {
          if (open.length > 0 || countedInPlace(snapshotOf(db)) || countedInPlace(copy.snapshot)) {
            inPlaceBeside += 1;
          }
          await adapter.restore?.({ copy: copy.file });
        }
        lineage = copy.lineage;
        restoredAt = now;
        // A restore the adapter counted in place that no instance took is counted by whoever
        // finds it, whatever the copy holds.
        const goes =
          countedInPlace(snapshotOf(db)) ||
          wentBack(replaced, replacedCounts, copy.snapshot, copy.lineage.counts);
        // Restores nothing looked at in between are one going back, from what the first replaced.
        // What a stop in between left in the ledger tells this going back as well.
        const before = unlooked?.episode ?? undefined;
        open = open.filter((episode) => episode !== before);
        let episode: Episode | null = null;
        if (goes) {
          episode = {
            replaced,
            copy: copy.snapshot,
            remembered: new Set(
              instances.filter(
                (live): live is Live => live !== null && remembers(live.memory, copy.snapshot),
              ),
            ),
          };
          open.push(episode);
          if (before === undefined) goingBacks += 1;
        } else if (before !== undefined) goingBacks -= 1;
        unlooked = { replaced, counts: replacedCounts, episode };
        // Every instance running looks, stops or is gone before anything else happens.
        together = true;
        try {
          for (const instance of INSTANCES) {
            const round = action.round[instance];
            if (instances[instance] === null) continue;
            if (round === "pass") await pass(instance);
            else await instanceAction({ kind: round, instance });
          }
        } finally {
          together = false;
        }
        countedAsProved();
        return;
      }
      case "ledger":
        ledger.set(action.mode);
        return;
      case "declare": {
        // The operator, as `bounda restored` from a terminal when no instance runs there.
        const transient = instances[action.instance] === null;
        if (transient) await startInstance(action.instance);
        const live = instances[action.instance];
        if (live == null) return;
        unlooked = null;
        // A declaration reads the database and the marks.
        const stands = standsWhereHandled();
        const provable = await ledgerProves(false);
        try {
          const first = await live.app.restored();
          // A declaration made again where handling the last restore left the database, and a
          // copy taken right then, are the same: it counts nothing, and only the operator knows a
          // copy, and says `again`.
          const counts = provable || !stands;
          if (first.counted !== counts) {
            violations.push(`the declaration counted ${first.counted}, the model says ${counts}`);
          }
          let counted = first.counted;
          if (counts) expected += 1;
          if (!first.counted && open.length > 0) {
            counted = (await live.app.restored({ again: true })).counted;
            if (!counted) violations.push("the declaration made again counted nothing");
            if (!counts) expected += 1;
          }
          if (counted) {
            open = [];
            lineage = { ...lineage, handled: headNow() };
            trace.push("    declared");
          }
          if (counted) live.memory = memoryOf();
        } catch {
          trace.push("    declaration refused");
        }
        if (transient) await instanceAction({ kind: "stop", instance: action.instance });
        return;
      }
      case "release":
        await ledger.release();
        return;
      case "prune":
        return pruneAlone();
      case "together": {
        const { first, second } = action;
        if (
          first.kind !== "prune" &&
          second.kind !== "prune" &&
          first.instance === second.instance
        ) {
          await instanceAction(first);
          await instanceAction(second);
          return;
        }
        // A start reads the database once, and so does a hand application, at the look it makes
        // first: beside another instance's commit, what it read is either, so it goes first, a
        // start before it.
        const readsOnce = (each: Beside): number =>
          each.kind === "start" ? 2 : each.kind === "applyStranded" ? 1 : 0;
        if (readsOnce(first) > 0 || readsOnce(second) > 0) {
          together = true;
          try {
            for (const each of readsOnce(second) >= readsOnce(first)
              ? [second, first]
              : [first, second]) {
              await beside(each);
            }
          } finally {
            together = false;
          }
          countedAsProved();
          return;
        }
        together = true;
        try {
          if (scheduler === undefined) await Promise.all([beside(first), beside(second)]);
          else {
            interleaving = true;
            await scheduler.waitFor(Promise.all([beside(first), beside(second)]));
          }
        } finally {
          interleaving = false;
          together = false;
        }
        countedAsProved();
        return;
      }
      default:
        await instanceAction(action);
    }
  };

  // Everything that can look, looks: each instance running passes and stops, the ledger answers
  // again, and a new instance starts and passes once young entries came of age.
  const settle = async (): Promise<ModelRun> => {
    trace.push("settle");
    ledger.set("up");
    await run({ kind: "release" });
    for (const instance of INSTANCES) await pass(instance);
    trace.push(state());
    for (const instance of INSTANCES) await instanceAction({ kind: "stop", instance });
    trace.push(state());
    now += FORGET_LEDGER_GRACE_MS + 60_000;
    await startInstance(0);
    trace.push(state());
    // As many passes as it counts, each past two generation intervals.
    for (const _ of [1, 2, 3]) {
      elapse(2 * GENERATION_INTERVAL_MS + 1);
      await pass(0);
    }
    await instanceAction({ kind: "stop", instance: 0 });
    trace.push(state());
    return {
      expected,
      counted: firsts,
      stored: rowOf(db, RESTORES_FOUND),
      inPlaceBeside,
      answered,
      violations,
      trace,
    };
  };

  const close = async (): Promise<void> => {
    for (const instance of INSTANCES) {
      await instances[instance]?.app.stop().catch(() => undefined);
      instances[instance] = null;
    }
    rmSync(copies, { recursive: true, force: true });
  };

  // Everything a look could read: the database's events and rows, and the ledger.
  const observe = async (): Promise<string> =>
    JSON.stringify({
      events: snapshotOf(db).events,
      rows: db
        .prepare(`SELECT "subscriber", "position" FROM "bounda_checkpoints" ORDER BY "subscriber"`)
        .all(),
      // Each world draws keys of its own; the same database holds the same.
      entries: (await ledger.entries()).map(({ fingerprints, ...entry }) => ({
        ...entry,
        keys: fingerprints?.length,
      })),
      marks: ledger.marks(),
      left: (await left.entries()).map(({ fingerprints, ...entry }) => ({
        ...entry,
        keys: fingerprints?.length,
      })),
    });

  return {
    run,
    settle,
    close,
    observe,
    truth: () => goingBacks,
    entries: ledger.entries,
    formerEntries,
  };
};

// ---------------------------------------------------------------------------------------------
// The property.

const instance = fc.constantFrom<Instance>(0, 1);
const instanceAction: fc.Arbitrary<InstanceAction> = fc.oneof(
  { weight: 3, arbitrary: instance.map((at) => ({ kind: "start" as const, instance: at })) },
  { weight: 1, arbitrary: instance.map((at) => ({ kind: "stop" as const, instance: at })) },
  { weight: 1, arbitrary: instance.map((at) => ({ kind: "crash" as const, instance: at })) },
  { weight: 4, arbitrary: instance.map((at) => ({ kind: "write" as const, instance: at })) },
  {
    weight: 2,
    arbitrary: fc
      .record({ instance, person: fc.nat(8) })
      .map(({ instance: at, person }) => ({ kind: "forget" as const, instance: at, person })),
  },
  {
    weight: 1,
    arbitrary: fc.record({ instance, person: fc.nat(8) }).map(({ instance: at, person }) => ({
      kind: "forgetUncommitted" as const,
      instance: at,
      person,
    })),
  },
  {
    weight: 2,
    arbitrary: fc.record({ instance, person: fc.nat(8) }).map(({ instance: at, person }) => ({
      kind: "forgetRetried" as const,
      instance: at,
      person,
    })),
  },
  {
    weight: 1,
    arbitrary: fc.record({ instance, person: fc.nat(8) }).map(({ instance: at, person }) => ({
      kind: "redactUncommitted" as const,
      instance: at,
      person,
    })),
  },
  {
    weight: 1,
    arbitrary: fc.record({ instance, person: fc.nat(8) }).map(({ instance: at, person }) => ({
      kind: "redactRetried" as const,
      instance: at,
      person,
    })),
  },
  {
    weight: 1,
    arbitrary: fc
      .record({ instance, person: fc.nat(8) })
      .map(({ instance: at, person }) => ({ kind: "touch" as const, instance: at, person })),
  },
  {
    weight: 1,
    arbitrary: instance.map((at) => ({ kind: "retainUncommitted" as const, instance: at })),
  },
  {
    weight: 1,
    arbitrary: instance.map((at) => ({ kind: "applyStranded" as const, instance: at })),
  },
  {
    weight: 2,
    arbitrary: fc
      .record({ instance, person: fc.nat(8) })
      .map(({ instance: at, person }) => ({ kind: "strand" as const, instance: at, person })),
  },
  { weight: 4, arbitrary: instance.map((at) => ({ kind: "pass" as const, instance: at })) },
);

const round = fc.constantFrom<Round>("pass", "crash", "stop");

const besideAction: fc.Arbitrary<Beside> = fc.oneof(
  { weight: 6, arbitrary: instanceAction },
  { weight: 1, arbitrary: fc.constant({ kind: "prune" as const }) },
);

const actionOf = (): fc.Arbitrary<Action> =>
  fc.oneof(
    { weight: 12, arbitrary: instanceAction },
    { weight: 3, arbitrary: fc.constant({ kind: "tick" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "age" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "move" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "moveBare" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "prune" as const }) },
    {
      weight: 4,
      arbitrary: fc.nat(1).map((slot) => ({ kind: "backUp" as const, slot })),
    },
    {
      weight: 2,
      arbitrary: fc.record({ slot: fc.nat(1), instance }).map(({ slot, instance: at }) => ({
        kind: "backUpThenApply" as const,
        slot,
        instance: at,
      })),
    },
    {
      weight: 4,
      arbitrary: fc
        .record({ slot: fc.nat(1), round: fc.tuple(round, round) })
        .map(({ slot, round: chosen }) => ({ kind: "restore" as const, slot, round: chosen })),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({ slot: fc.nat(1), round: fc.tuple(round, round) })
        .map(({ slot, round: chosen }) => ({
          kind: "restoreInPlace" as const,
          slot,
          round: chosen,
        })),
    },
    {
      weight: 2,
      arbitrary: fc
        .constantFrom<LedgerMode>("up", "down", "dropping", "commitsDown")
        .map((mode) => ({ kind: "ledger" as const, mode })),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "release" as const }) },
    { weight: 2, arbitrary: instance.map((at) => ({ kind: "declare" as const, instance: at })) },
    {
      weight: 4,
      arbitrary: fc
        .tuple(besideAction, besideAction)
        .map(([first, second]) => ({ kind: "together" as const, first, second })),
    },
  );

// The database counts every restore an instance handled first, and every one the adapter counted in
// place apart, though a look handled it with another.
const storedAsCounted = ({ stored, counted, inPlaceBeside, trace }: ModelRun): void => {
  if (inPlaceBeside === 0) expect(stored, trace.join("\n")).toBe(counted);
  else {
    expect(stored, trace.join("\n")).toBeGreaterThanOrEqual(counted);
    expect(stored, trace.join("\n")).toBeLessThanOrEqual(counted + inPlaceBeside);
  }
};

const runModel = async (
  actions: readonly Action[],
  scheduler?: fc.Scheduler,
  skews: readonly number[] = [],
  named = false,
): Promise<ModelRun> => {
  const world = createWorld(scheduler, skews, named);
  try {
    await world.run({ kind: "start", instance: 0 });
    for (const action of actions) await world.run(action);
    return await world.settle();
  } finally {
    await world.close();
  }
};

// Each run draws new traces. A failure prints its seed and its shrunk trace: `BOUNDA_MODEL_SEED`
// runs that seed again, `BOUNDA_MODEL_REPLAY='{"actions":[…],"skews":[…],"named":true}'` the trace
// alone, with `BOUNDA_MODEL_LOG=1` for what the instances logged; pin it in `COUNTEREXAMPLES` once
// fixed. `BOUNDA_MODEL_RUNS` and `BOUNDA_MODEL_LENGTH` search wider: the traces of a run are a
// dozen actions long at most, as fast-check sizes them, and as long as `BOUNDA_MODEL_LENGTH` says
// at most when it is set.
const RUNS = Number(process.env.BOUNDA_MODEL_RUNS ?? 60);
const LENGTH = Number(process.env.BOUNDA_MODEL_LENGTH ?? 24);
const SIZE = process.env.BOUNDA_MODEL_LENGTH === undefined ? {} : { size: "max" as const };

describe("restore counting, against its model", () => {
  it("counts every restore the observations prove, once, and nothing else", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionOf(), { minLength: 1, maxLength: LENGTH, ...SIZE }),
        fc.scheduler(),
        // How far ahead of the model's clock, or behind it, each instance's clock runs, in turn.
        fc.array(fc.integer({ min: -SKEW_MS, max: SKEW_MS }), { maxLength: 8, ...SIZE }),
        // Whether the configuration names the store the ledger last moved from.
        fc.boolean(),
        async (actions, scheduler, skews, named) => {
          const result = await runModel(actions, scheduler, skews, named);
          expect(result.violations, result.trace.join("\n")).toEqual([]);
          expect(result.counted, result.trace.join("\n")).toBe(result.expected);
          if (result.answered) storedAsCounted(result);
        },
      ),
      {
        numRuns: RUNS,
        ...(process.env.BOUNDA_MODEL_SEED === undefined
          ? {}
          : { seed: Number(process.env.BOUNDA_MODEL_SEED) }),
      },
    );
  }, 600_000);
});

// What the property found, each fixed in the runtime, or in the model where it read the runtime
// wrong, and kept here as it was found.
const restore = (slot: number, round: readonly [Round, Round]): Action => ({
  kind: "restore",
  slot,
  round,
});
const by = <Kind extends InstanceAction["kind"]>(
  kind: Kind,
  instance: Instance,
  person = 0,
): InstanceAction =>
  (kind === "forget" ||
  kind === "forgetUncommitted" ||
  kind === "forgetRetried" ||
  kind === "redactUncommitted" ||
  kind === "redactRetried" ||
  kind === "touch" ||
  kind === "strand"
    ? { kind, instance, person }
    : { kind, instance }) as InstanceAction;

const COUNTEREXAMPLES: readonly {
  readonly name: string;
  readonly actions: readonly Action[];
  // How far each instance's clock runs ahead of the model's; none when left out.
  readonly skews?: readonly number[];
  // Whether the configuration names the store the ledger last moved from; not when left out.
  readonly named?: boolean;
  readonly counted: number;
}[] = [
  {
    name: "counts a declaration once on an instance whose command found, unhandled yet, the one another instance declared",
    actions: [{ kind: "declare", instance: 1 }, by("write", 0), { kind: "declare", instance: 0 }],
    counted: 2,
  },
  {
    name: "applies again to a copy a forgetting written in a store the ledger moved to without its entries, by an instance whose clock runs behind where the copy read",
    actions: [
      by("write", 0),
      by("write", 0),
      by("forget", 0, 0),
      by("stop", 0),
      by("start", 0),
      { kind: "backUp", slot: 0 },
      { kind: "moveBare" },
      by("stop", 0),
      by("start", 1),
      by("forget", 1, 0),
      by("stop", 1),
      restore(0, ["stop", "stop"]),
      by("start", 0),
      by("pass", 0),
    ],
    skews: [SKEW_MS, SKEW_MS, 0],
    counted: 1,
  },
  {
    name: "counts a restore at the pass whose reconciliation reads an intention written where the copy had gone further, before the pass's retention takes that position",
    actions: [
      { kind: "together", first: by("write", 0), second: by("forgetRetried", 1, 0) },
      { kind: "together", first: by("start", 1), second: by("start", 0) },
      { kind: "backUp", slot: 1 },
      { kind: "age" },
      { kind: "together", first: by("write", 1), second: by("forgetUncommitted", 1, 0) },
      restore(1, ["pass", "stop"]),
    ],
    counted: 1,
  },
  {
    name: "counts a restore under the running app whose only witness stops before it looks again",
    actions: [
      { kind: "backUp", slot: 0 },
      by("write", 0),
      by("start", 1),
      restore(0, ["stop", "stop"]),
    ],
    counted: 1,
  },
  {
    name: "counts a restore another instance's stop told the ledger of, at the next pass of one that saw nothing",
    actions: [
      by("write", 0),
      by("start", 1),
      by("forgetUncommitted", 0),
      { kind: "backUp", slot: 0 },
      by("forget", 1),
      restore(0, ["pass", "stop"]),
    ],
    counted: 1,
  },
  {
    name: "counts once a restore found while the ledger took nothing, reconciled at a later start, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "ledger", mode: "dropping" },
      by("write", 0),
      { kind: "backUp", slot: 0 },
      by("forget", 0),
      restore(0, ["pass", "pass"]),
    ],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts once a restore one instance counted and another, which saw its newest event go, stops after",
    actions: [
      by("start", 1),
      by("write", 0),
      { kind: "backUp", slot: 1 },
      by("forget", 0),
      by("write", 1),
      restore(1, ["pass", "stop"]),
      { kind: "backUp", slot: 0 },
    ],
    counted: 1,
  },
  {
    name: "counts every restore found, one counted on a copy a later restore took back included",
    actions: [
      { kind: "together", first: by("start", 0), second: by("write", 0) },
      { kind: "backUp", slot: 0 },
      restore(0, ["pass", "pass"]),
      restore(0, ["pass", "pass"]),
      restore(0, ["crash", "pass"]),
    ],
    counted: 2,
  },
  {
    name: "counts a copy behind the mark though another restore was counted since the instance read",
    actions: [
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 0 },
      by("write", 0),
      { kind: "declare", instance: 1 },
      restore(0, ["pass", "pass"]),
    ],
    counted: 3,
  },
  {
    name: "counts a restore that lost a committed forgetting whose person an earlier intention forgot again first, now with what the ledger refused left uncommitted",
    actions: [
      by("write", 0),
      { kind: "backUp", slot: 1 },
      by("forgetUncommitted", 0),
      { kind: "ledger", mode: "dropping" },
      by("forget", 0),
      restore(1, ["crash", "pass"]),
    ],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts at start an intention written past the copy, though nobody is forgotten again, and a declaration after it nothing",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "together", first: by("write", 0), second: by("forgetUncommitted", 0) },
      restore(0, ["crash", "pass"]),
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 0 },
    ],
    counted: 1,
  },
  {
    name: "counts no declaration for a committed redaction a copy lost that an earlier intention, applied again, left nothing to seal of",
    actions: [
      { kind: "together", first: { kind: "prune" }, second: by("write", 0) },
      { kind: "backUp", slot: 1 },
      by("redactRetried", 0),
      restore(1, ["pass", "pass"]),
      { kind: "declare", instance: 0 },
      restore(0, ["pass", "pass"]),
    ],
    counted: 1,
  },
  {
    name: "counts a declaration once the retention forgot anew after a pass handled the restore",
    actions: [
      by("write", 0),
      { kind: "backUp", slot: 1 },
      { kind: "together", first: by("redactRetried", 0), second: by("redactRetried", 0) },
      { kind: "age" },
      restore(1, ["pass", "pass"]),
      { kind: "declare", instance: 0 },
      by("pass", 0),
    ],
    counted: 2,
  },
  {
    name: "proves nothing by a retention's forgetting a copy lost whose person the retention would not forget now",
    actions: [
      by("write", 0),
      { kind: "age" },
      { kind: "backUp", slot: 1 },
      restore(1, ["pass", "pass"]),
      restore(1, ["crash", "pass"]),
      { kind: "declare", instance: 0 },
      by("stop", 0),
    ],
    counted: 1,
  },
  {
    name: "counts once a restore that lost a forgetting whose commit the ledger took only after the restore was counted and reconciled, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "ledger", mode: "dropping" },
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 0 },
      { kind: "forget", instance: 0, person: 0 },
      { kind: "ledger", mode: "commitsDown" },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "pass", instance: 0 },
    ] as Action[],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts once a restore one instance counted while the ledger could not be read, with the number a declaration the copy lacks took, which another instance joins",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "declare", instance: 1 },
      { kind: "write", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "start", instance: 1 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "pass", instance: 0 },
      },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a copy holding the count an instance read, counted earlier than the count it read",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "write", instance: 0 },
      { kind: "declare", instance: 1 },
      { kind: "ledger", mode: "dropping" },
      { kind: "backUp", slot: 1 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "touch", instance: 0, person: 0 },
    ] as Action[],
    counted: 3,
  },
  {
    name: "counts a restore a start finds by the mark a command's look and a stop raised past the copy",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "start", instance: 1 },
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 1 },
      { kind: "write", instance: 1 },
      { kind: "restore", slot: 0, round: ["crash", "stop"] },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "start", instance: 0 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "proves nothing by an event the instance neither read nor committed",
    actions: [
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "start", instance: 1 },
        second: { kind: "forgetRetried", instance: 0, person: 0 },
      },
      { kind: "together", first: { kind: "write", instance: 0 }, second: { kind: "prune" } },
      {
        kind: "together",
        first: { kind: "forgetUncommitted", instance: 1, person: 0 },
        second: { kind: "prune" },
      },
      { kind: "restore", slot: 1, round: ["crash", "pass"] },
      { kind: "write", instance: 0 },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore that lost a retention's forgetting written after the latest restore counted, nothing left to apply of it, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "pass", instance: 1 },
        second: { kind: "forgetUncommitted", instance: 0, person: 0 },
      },
      { kind: "age" },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 1, round: ["crash", "pass"] },
      { kind: "start", instance: 1 },
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "restore", slot: 0, round: ["pass", "crash"] },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
    ] as Action[],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "proves nothing by a forgetting written before the latest restore counted, which the database lacks again",
    actions: [
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "forgetRetried", instance: 0, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "crash", instance: 0 },
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "start", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "crash", instance: 0 },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore a pass finds by the forgetting its reconciliation reads, written after the latest restore counted",
    actions: [
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "redactRetried", instance: 0, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "forget", instance: 0, person: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "tick" },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a restore an instance joined as another's, by an intention written past the copy after that count, which its reconciliation reads before the generation moves",
    actions: [
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 1 },
      { kind: "write", instance: 0 },
      { kind: "redactUncommitted", instance: 0, person: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a restore told by entries that land in the ledger later than a reconciliation by time reads again before its cursor, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "backUp", slot: 0 },
      { kind: "redactRetried", instance: 0, person: 0 },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      { kind: "start", instance: 0 },
      { kind: "age" },
      { kind: "ledger", mode: "up" },
      {
        kind: "together",
        first: { kind: "pass", instance: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "write", instance: 0 },
    ] as Action[],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts once a restore that a mark raised before it was counted, which the ledger took only after, tells again",
    actions: [
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "forget", instance: 0, person: 0 },
      },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "pass", instance: 0 },
        second: { kind: "start", instance: 0 },
      },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      { kind: "start", instance: 1 },
      {
        kind: "together",
        first: { kind: "pass", instance: 0 },
        second: { kind: "start", instance: 0 },
      },
      { kind: "write", instance: 1 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "ledger", mode: "up" },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts no copy by a count the ledger raised before the latest restore the database counted, which a count that took a number already counted left behind",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "declare", instance: 0 },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "declare", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 1, round: ["crash", "pass"] },
      { kind: "start", instance: 0 },
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "stop", instance: 0 },
      },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "pass", instance: 0 },
      },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "forget", instance: 0, person: 0 },
      },
    ] as Action[],
    counted: 3,
  },
  {
    name: "takes as read at a start what the database held when it began, beside another instance's commit",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "start", instance: 1 },
        second: { kind: "redactRetried", instance: 0, person: 0 },
      },
      { kind: "restore", slot: 1, round: ["crash", "pass"] },
      { kind: "forgetUncommitted", instance: 0, person: 0 },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a declaration once a retention forgot anew before a round of reconciliation found the restore by the entries it read",
    actions: [
      { kind: "start", instance: 1 },
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 0 },
      { kind: "forget", instance: 1, person: 0 },
      { kind: "age" },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "ledger", mode: "up" },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore by a forgetting the pass's own commit, appended again, lets its reconciliation read",
    actions: [
      { kind: "ledger", mode: "commitsDown" },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "forget", instance: 0, person: 0 },
      },
      { kind: "ledger", mode: "up" },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "redactUncommitted", instance: 0, person: 0 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a restore by an intention written where the database held more events, though the generation moved since",
    actions: [
      { kind: "together", first: { kind: "start", instance: 1 }, second: { kind: "prune" } },
      { kind: "age" },
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "redactUncommitted", instance: 0, person: 0 },
      },
      { kind: "restore", slot: 0, round: ["crash", "pass"] },
      { kind: "move" },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore of a copy from before a command whose look moved the generation, a redaction's intention written beside it",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "redactUncommitted", instance: 0, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
    ] as Action[],
    counted: 2,
  },
  {
    name: "applies, once the ledger takes it again, a forgetting a prune let go of before a restore lost it",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "forget", instance: 0, person: 0 },
        second: { kind: "redactRetried", instance: 0, person: 0 },
      },
      { kind: "ledger", mode: "up" },
      { kind: "pass", instance: 0 },
      { kind: "prune" },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "prune" },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts once a restore whose stop raised a mark at the very time another instance counted it",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "write", instance: 0 },
      { kind: "together", first: { kind: "start", instance: 1 }, second: { kind: "prune" } },
      { kind: "declare", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 1, round: ["stop", "pass"] },
      { kind: "stop", instance: 1 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a restore a stop told the ledger of after a count made while the ledger could not be read",
    actions: [
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "start", instance: 1 },
      },
      { kind: "ledger", mode: "dropping" },
      { kind: "backUp", slot: 0 },
      { kind: "write", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "backUp", slot: 0 },
      // A command stores nothing until the ledger is reconciled with the restore.
      { kind: "ledger", mode: "up" },
      { kind: "write", instance: 1 },
      { kind: "ledger", mode: "dropping" },
      { kind: "restore", slot: 0, round: ["pass", "stop"] },
      { kind: "crash", instance: 1 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a declaration once the pass that handled the restore committed again a forgetting the ledger took during it",
    actions: [
      { kind: "ledger", mode: "commitsDown" },
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "touch", instance: 0, person: 0 },
      },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "forgetUncommitted", instance: 0, person: 0 },
      },
      { kind: "backUp", slot: 1 },
      { kind: "declare", instance: 0 },
      {
        kind: "together",
        first: { kind: "prune" },
        second: { kind: "redactRetried", instance: 0, person: 0 },
      },
      { kind: "ledger", mode: "up" },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts nothing for a declaration where handling a restore left the database, another instance's retention on the copy before it was found included",
    actions: [
      { kind: "ledger", mode: "down" },
      { kind: "write", instance: 0 },
      { kind: "start", instance: 1 },
      { kind: "backUp", slot: 0 },
      { kind: "age" },
      {
        kind: "together",
        first: { kind: "redactUncommitted", instance: 1, person: 0 },
        second: { kind: "forget", instance: 0, person: 0 },
      },
      { kind: "ledger", mode: "up" },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 0 },
    ] as Action[],
    counted: 1,
  },
  // A forgetting stranded in the store the ledger left, applied again by hand after a copy taken
  // past the time it was made, which the cursor has read past: the record of the application,
  // made then, is what applies it again on the copy restored.
  {
    name: "applies again on a copy taken before it a stranded forgetting applied again by hand, its cursor read past the forgetting's time",
    actions: [
      by("write", 0),
      by("write", 0),
      by("strand", 0, 0),
      { kind: "age" as const },
      by("touch", 0, 0),
      by("touch", 0, 1),
      by("forget", 0, 1),
      by("pass", 0),
      { kind: "backUp" as const, slot: 0 },
      by("applyStranded", 0),
      restore(0, ["pass", "crash"]),
    ],
    counted: 1,
  },
  {
    name: "applies again at the next start, on a copy taken before it, a stranded forgetting applied again by hand",
    actions: [
      by("write", 0),
      by("write", 0),
      by("strand", 0, 0),
      { kind: "age" },
      by("touch", 0, 0),
      by("touch", 0, 1),
      by("forget", 0, 1),
      by("pass", 0),
      { kind: "backUp", slot: 0 },
      by("applyStranded", 0),
      restore(0, ["crash", "crash"]),
      by("start", 1),
      by("pass", 1),
    ],
    counted: 1,
  },
  {
    name: "counts a restore that lost a stranded forgetting applied again by hand, which the record of the application tells though the stream's copy of the forgetting, read first, applies it",
    actions: [
      by("write", 0),
      { kind: "declare", instance: 0 },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      by("strand", 0, 0),
      by("applyStranded", 0),
      restore(0, ["crash", "pass"]),
      { kind: "tick" },
    ],
    counted: 2,
  },
  {
    name: "counts the restore the app's reconciliation finds before a hand application, and the next one a pass finds",
    actions: [
      { kind: "backUpThenApply", slot: 1, instance: 0 },
      { kind: "together", first: { kind: "prune" }, second: { kind: "start", instance: 1 } },
      {
        kind: "together",
        first: { kind: "strand", instance: 0, person: 0 },
        second: { kind: "write", instance: 1 },
      },
      { kind: "forgetUncommitted", instance: 0, person: 0 },
      { kind: "restore", slot: 1, round: ["pass", "stop"] },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
    ] as readonly Action[],
    counted: 2,
  },
  {
    name: "counts a restore a hand application's look found though the ledger was down for its reconciliation, once",
    actions: [
      { kind: "declare", instance: 1 },
      { kind: "backUp", slot: 1 },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      {
        kind: "together",
        first: { kind: "start", instance: 1 },
        second: { kind: "stop", instance: 0 },
      },
      { kind: "ledger", mode: "down" },
      { kind: "backUpThenApply", slot: 0, instance: 1 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
    ] as readonly Action[],
    counted: 2,
  },
  {
    name: "counts a copy a hand application's look found while the ledger dropped its writes, once",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "declare", instance: 1 },
      { kind: "ledger", mode: "dropping" },
      { kind: "applyStranded", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "backUp", slot: 0 },
    ] as readonly Action[],
    counted: 2,
  },
  {
    name: "applies nothing of a hand application's stream copy a copy read past, its record pruned with keepFor of nothing",
    actions: [
      { kind: "together", first: { kind: "prune" }, second: { kind: "write", instance: 0 } },
      { kind: "redactRetried", instance: 0, person: 0 },
      { kind: "together", first: { kind: "start", instance: 1 }, second: { kind: "prune" } },
      { kind: "strand", instance: 0, person: 0 },
      { kind: "backUp", slot: 0 },
      { kind: "applyStranded", instance: 0 },
      {
        kind: "together",
        first: { kind: "forget", instance: 0, person: 0 },
        second: { kind: "prune" },
      },
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "pass", instance: 0 },
      },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
    ] as readonly Action[],
    counted: 1,
  },
  {
    name: "proves nothing by a commit beside a hand application that its look did not read, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "start", instance: 1 },
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "forget", instance: 1, person: 0 },
        second: { kind: "applyStranded", instance: 0 },
      },
      { kind: "restore", slot: 0, round: ["pass", "stop"] },
      { kind: "prune" },
    ] as readonly Action[],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts once a copy the adapter put back in place under the running app, which a pass takes",
    actions: [
      { kind: "backUp", slot: 0 },
      by("write", 0),
      by("start", 1),
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
    ],
    counted: 1,
  },
  {
    name: "handles once two copies the adapter put back in place with no look between, the second over the first's count no instance took",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "restoreInPlace", slot: 1, round: ["crash", "pass"] },
      { kind: "backUp", slot: 0 },
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
    ],
    counted: 1,
  },
  {
    name: "handles once copies put back in place, and by rows between, that leave the counts made in place no copy holds",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "restoreInPlace", slot: 0, round: ["crash", "pass"] },
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
    ],
    counted: 1,
  },
  {
    name: "handles in one start a copy a stop's mark tells and a copy put back in place after it",
    actions: [
      by("write", 0),
      { kind: "backUp", slot: 1 },
      by("pass", 0),
      restore(1, ["stop", "pass"]),
      { kind: "restoreInPlace", slot: 1, round: ["pass", "pass"] },
      by("start", 0),
    ],
    counted: 1,
  },
  {
    name: "handles once a copy put back in place after a copy put back by rows that a crash left unlooked at",
    actions: [
      by("start", 1),
      { kind: "backUp", slot: 1 },
      { kind: "together", first: by("write", 1), second: by("pass", 1) },
      restore(1, ["crash", "stop"]),
      { kind: "restoreInPlace", slot: 1, round: ["pass", "pass"] },
      { kind: "release" },
    ],
    counted: 1,
  },
  {
    name: "counts once a copy one instance counted with fewer restores than another read, the ledger dropping the count it could not read",
    actions: [
      { kind: "backUp", slot: 0 },
      by("start", 1),
      by("write", 0),
      { kind: "declare", instance: 1 },
      by("touch", 0),
      { kind: "declare", instance: 1 },
      { kind: "ledger", mode: "dropping" },
      restore(0, ["pass", "pass"]),
    ],
    counted: 3,
  },
  {
    name: "keeps through a prune with no app a committed redaction landed late, which the reconciliation still reads though timed before what it applied",
    actions: [
      { kind: "ledger", mode: "commitsDown" },
      by("write", 0),
      { kind: "backUp", slot: 1 },
      { kind: "together", first: by("pass", 0), second: by("redactRetried", 0) },
      { kind: "age" },
      { kind: "ledger", mode: "up" },
      by("forget", 0),
      { kind: "restoreInPlace", slot: 1, round: ["pass", "pass"] },
      { kind: "prune" },
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
    ],
    counted: 1,
  },
  {
    name: "counts at the pass that reads it an intention written past where a copy stands, before the retention appends where the copy lost an event",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "declare", instance: 0 },
      by("start", 1),
      restore(1, ["pass", "pass"]),
      { kind: "together", first: { kind: "prune" }, second: by("write", 0) },
      { kind: "backUpThenApply", slot: 1, instance: 1 },
      by("touch", 1),
      { kind: "together", first: by("forgetUncommitted", 0), second: by("strand", 0) },
      { kind: "age" },
      restore(1, ["pass", "stop"]),
      { kind: "tick" },
    ],
    counted: 3,
  },
  // A configuration that names the store the ledger moved from among `formerForgetLedgers`: its
  // reconciliation reads it as it reads the ledger, at a start and at a pass.
  {
    name: "applies at the next start, on a copy taken before it, a forgetting kept only in the store a bare move left, and counts the restore it tells (store named)",
    named: true,
    actions: [
      by("write", 0),
      by("write", 0),
      { kind: "backUp" as const, slot: 0 },
      by("forget", 0, 0),
      { kind: "moveBare" as const },
      by("stop", 0),
      restore(0, ["stop", "stop"]),
      by("start", 1),
      { kind: "tick" as const },
      { kind: "tick" as const },
      { kind: "tick" as const },
      by("pass", 1),
    ],
    counted: 1,
  },
  {
    name: "applies at a pass, under the running instance, a forgetting kept only in the store a bare move left, on a copy taken before it (store named)",
    named: true,
    actions: [
      by("write", 0),
      { kind: "backUp" as const, slot: 0 },
      by("forget", 0, 0),
      { kind: "moveBare" as const },
      { kind: "tick" as const },
      { kind: "tick" as const },
      { kind: "tick" as const },
      restore(0, ["pass", "pass"]),
      { kind: "tick" as const },
      { kind: "tick" as const },
      { kind: "tick" as const },
      by("pass", 0),
    ],
    counted: 1,
  },
  {
    name: "applies, and counts as a going back, a forgetting stranded in the store left after the latest restore counted (store named)",
    named: true,
    actions: [
      by("write", 0),
      by("strand", 0, 0),
      { kind: "tick" as const },
      { kind: "tick" as const },
      { kind: "tick" as const },
      by("pass", 0),
      by("stop", 0),
      by("start", 1),
    ],
    counted: 1,
  },
  {
    name: "counts the going back a hand application's reconciliation finds by a forgetting stranded in the store left, before anything is applied by hand (store named)",
    named: true,
    actions: [
      { kind: "together" as const, first: { kind: "prune" as const }, second: by("write", 0) },
      by("strand", 0, 0),
      {
        kind: "together" as const,
        first: by("applyStranded", 0),
        second: by("forgetRetried", 0, 0),
      },
    ],
    counted: 1,
  },
  {
    name: "keeps through a prune with no app a record of a hand application made after the latest restore counted, which tells the restore of a copy taken before it, though the entry it applied is older",
    actions: [
      { kind: "declare", instance: 0 },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      { kind: "together", first: by("pass", 0), second: by("write", 0) },
      by("strand", 0, 0),
      { kind: "backUpThenApply", slot: 1, instance: 0 },
      restore(0, ["stop", "pass"]),
      { kind: "prune" },
    ],
    counted: 2,
  },
  {
    name: "leaves to a later look a forgetting stranded in the store left beside a start, after it read (store named)",
    named: true,
    actions: [
      by("write", 0),
      { kind: "together", first: by("start", 1), second: by("strand", 0, 0) },
    ],
    counted: 1,
  },
  {
    name: "counts a declaration made after the retention of the pass whose reconciliation told a restore, which handled it before the retention forgot anyone (store named)",
    named: true,
    actions: [
      { kind: "together", first: by("write", 0), second: by("write", 0) },
      { kind: "backUp", slot: 0 },
      by("strand", 0, 0),
      { kind: "age" },
      restore(0, ["pass", "pass"]),
      { kind: "declare", instance: 0 },
    ],
    counted: 2,
  },
  {
    name: "applies a forgetting the ledger took only later into a store it moved to without its entries, once it lands there, not by when it landed in the store left",
    actions: [
      { kind: "together", first: by("start", 0), second: by("write", 0) },
      { kind: "backUp", slot: 0 },
      { kind: "ledger", mode: "dropping" },
      by("forget", 0),
      { kind: "ledger", mode: "up" },
      { kind: "restoreInPlace", slot: 0, round: ["pass", "pass"] },
      { kind: "moveBare" },
      restore(0, ["pass", "pass"]),
      { kind: "move" },
    ],
    counted: 2,
  },
  {
    name: "counts once a restore a start counted before the ledger it could not read failed it, which a later start reconciles",
    actions: [
      { kind: "ledger", mode: "dropping" },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      { kind: "restoreInPlace", slot: 0, round: ["stop", "pass"] },
      { kind: "declare", instance: 0 },
    ],
    counted: 1,
  },
  {
    name: "applies again a forgetting written by an instance whose clock runs behind where the database read",
    actions: [
      by("write", 0),
      by("write", 0),
      by("forget", 0, 0),
      by("stop", 0),
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      by("start", 0),
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      by("pass", 0),
      { kind: "backUp", slot: 0 },
      by("stop", 0),
      by("start", 1),
      by("forget", 1, 0),
      by("stop", 1),
      restore(0, ["stop", "stop"]),
      by("start", 0),
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      by("pass", 0),
    ],
    skews: [SKEW_MS, SKEW_MS, -SKEW_MS],
    counted: 1,
  },
  {
    name: "counts a declaration made once the scrub of a redaction, claimed after the pass handled a restore, wrote past where handling left the database",
    actions: [
      by("write", 0),
      by("redactRetried", 0, 0),
      by("touch", 0, 0),
      // The command moved the generation, which the application by hand moves again only then.
      { kind: "tick" },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      restore(0, ["pass", "pass"]),
      { kind: "declare", instance: 0 },
      by("forget", 0, 0),
    ],
    counted: 2,
  },
  {
    name: "counts at start a restore that lost a forgetting committed a moment before, which a forgetting again would hide",
    actions: [
      { kind: "together", first: by("pass", 0), second: by("write", 0) },
      { kind: "backUp", slot: 1 },
      by("forget", 0),
      restore(1, ["crash", "pass"]),
      by("start", 0),
      by("forget", 0),
    ],
    counted: 1,
  },
  {
    name: "counts a retention's forgetting a copy lost, written since the latest restore counted, though the ledger took it only later, now with what the ledger refused left uncommitted",
    actions: [
      by("write", 0),
      { kind: "ledger", mode: "dropping" },
      { kind: "age" },
      { kind: "backUp", slot: 1 },
      { kind: "together", first: by("pass", 0), second: by("forgetUncommitted", 0) },
      restore(1, ["crash", "pass"]),
      { kind: "together", first: by("pass", 0), second: { kind: "prune" } },
    ],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 0,
  },
  {
    name: "counts once a copy restored back over the copy a crash left unlooked at, whose lost forgetting the first restore counted",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 1 },
      { kind: "forget", instance: 0, person: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 1, round: ["crash", "pass"] },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "backUp", slot: 0 },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore that lost a committed forgetting, once a start that could not read the ledger reads it on a pass",
    actions: [
      { kind: "ledger", mode: "dropping" },
      { kind: "backUp", slot: 0 },
      { kind: "write", instance: 0 },
      { kind: "forget", instance: 0, person: 0 },
      { kind: "release" },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      {
        kind: "together",
        first: { kind: "forget", instance: 0, person: 0 },
        second: { kind: "start", instance: 0 },
      },
      { kind: "age" },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts a restore that lost a forgetting written after the latest restore counted, which no reconciliation had read through yet, now with what the ledger refused left uncommitted",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "ledger", mode: "dropping" },
      { kind: "write", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "backUp", slot: 1 },
      { kind: "write", instance: 0 },
      {
        kind: "together",
        first: { kind: "prune" },
        second: { kind: "forget", instance: 0, person: 0 },
      },
      { kind: "ledger", mode: "down" },
      { kind: "restore", slot: 1, round: ["stop", "pass"] },
      {
        kind: "together",
        first: { kind: "forgetRetried", instance: 0, person: 0 },
        second: { kind: "stop", instance: 0 },
      },
    ] as Action[],
    // A trace from before the ledger refused every write it did not take: what it refuses now
    // never commits, so the copy loses less, and the model and the runtime agree on the count.
    counted: 1,
  },
  {
    name: "tells nothing more by an intention written, before the latest restore counted, where the database had gone further than it stands",
    actions: [
      { kind: "write", instance: 0 },
      { kind: "backUp", slot: 1 },
      { kind: "forget", instance: 0, person: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "forgetRetried", instance: 0, person: 0 },
      { kind: "restore", slot: 1, round: ["stop", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "pass", instance: 0 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts a copy of where handling a declaration left the database, restored after another declaration took the same number",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 1, round: ["stop", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
    ] as Action[],
    counted: 3,
  },
  {
    name: "counts every copy that lacks a restore the database handled, whatever number its count took",
    actions: [
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 1 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "start", instance: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
    ] as Action[],
    counted: 5,
  },
  {
    name: "counts a copy from before a declaration, which holds no restore though the ledger shows one counted",
    actions: [
      { kind: "backUp", slot: 0 },
      { kind: "restore", slot: 0, round: ["crash", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "backUp", slot: 0 },
    ] as Action[],
    counted: 2,
  },
  {
    name: "waits out a reconciliation's hold after the database refused a commit before it applies what the ledger holds",
    actions: [
      {
        kind: "together",
        first: { kind: "write", instance: 0 },
        second: { kind: "pass", instance: 0 },
      },
      { kind: "backUp", slot: 0 },
      { kind: "redactRetried", instance: 0, person: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "age" },
      { kind: "retainUncommitted", instance: 0 },
      { kind: "declare", instance: 0 },
    ] as Action[],
    counted: 1,
  },
  {
    name: "counts nothing for a declaration where handling the last restore left the database, below a mark raised before that restore was counted",
    actions: [
      { kind: "backUp", slot: 1 },
      { kind: "write", instance: 0 },
      { kind: "pass", instance: 0 },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      { kind: "declare", instance: 0 },
      { kind: "age" },
    ] as Action[],
    counted: 2,
  },
  {
    name: "counts the restores a hand application's reconciliation finds, the database handled as it left it, before what was applied by hand",
    actions: [
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      { kind: "declare", instance: 0 },
      { kind: "restore", slot: 0, round: ["pass", "pass"] },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      {
        kind: "together",
        first: { kind: "start", instance: 0 },
        second: { kind: "write", instance: 1 },
      },
      { kind: "applyStranded", instance: 0 },
      { kind: "backUp", slot: 1 },
      {
        kind: "together",
        first: { kind: "pass", instance: 0 },
        second: { kind: "pass", instance: 0 },
      },
      { kind: "restore", slot: 1, round: ["pass", "pass"] },
      {
        kind: "together",
        first: { kind: "pass", instance: 0 },
        second: { kind: "redactUncommitted", instance: 0, person: 0 },
      },
    ] as readonly Action[],
    counted: 3,
  },
  {
    name: "counts once a copy restored before a start, a hand application after it finding nothing more",
    actions: [
      { kind: "backUp", slot: 0 },
      {
        kind: "together",
        first: { kind: "forgetUncommitted", instance: 0, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      {
        kind: "together",
        first: { kind: "forget", instance: 0, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "restore", slot: 0, round: ["stop", "pass"] },
      { kind: "together", first: { kind: "start", instance: 0 }, second: { kind: "prune" } },
      { kind: "backUpThenApply", slot: 0, instance: 0 },
      {
        kind: "together",
        first: { kind: "strand", instance: 1, person: 0 },
        second: { kind: "write", instance: 0 },
      },
      { kind: "backUp", slot: 0 },
    ] as readonly Action[],
    counted: 1,
  },
  {
    name: "counts a declaration made after the retention of the pass a stranded forgetting told a restore at, handled before the retention forgot anyone (store named)",
    named: true,
    actions: [
      { kind: "together", first: by("write", 0), second: by("forget", 1, 0) },
      { kind: "together", first: by("start", 0), second: by("write", 0) },
      { kind: "together", first: by("start", 0), second: by("strand", 0, 0) },
      { kind: "age" },
      by("pass", 0),
      { kind: "declare", instance: 0 },
    ],
    counted: 2,
  },
];

describe("restore counting, the counterexamples its model found", () => {
  for (const { name, actions, skews, named, counted } of COUNTEREXAMPLES) {
    it(name, async () => {
      const result = await runModel(actions, undefined, skews, named);
      const trace = result.trace.join("\n");
      expect(result.violations, trace).toEqual([]);
      expect(result.expected, trace).toBe(counted);
      expect(result.counted, trace).toBe(counted);
      // Every count the ledger took, two with one number among them: the database's is exact.
      storedAsCounted(result);
    });
  }

  // #321's case: a copy taken between an intention and its commit, the ledger down from the commit
  // until the instance is gone, restored; and a commit that failed. Each leaves the same database
  // and the same ledger, and one went back where the other did not: neither is counted.
  it("confirms a copy taken before a commit the ledger never saw is a commit that failed, to every look", async () => {
    // As many actions each, so both take as long.
    const betweens: readonly (readonly Action[])[] = [
      [{ kind: "ledger", mode: "commitsDown" }, by("forget", 0)],
      [{ kind: "ledger", mode: "up" }, by("forgetUncommitted", 0)],
    ];
    const worlds = await Promise.all(
      betweens.map(async (between) => {
        const world = createWorld();
        try {
          for (const action of [
            by("start", 0),
            by("write", 0),
            { kind: "backUp", slot: 0 } as const,
            ...between,
            by("crash", 0),
            { kind: "ledger", mode: "up" } as const,
            restore(0, ["pass", "pass"]),
          ]) {
            await world.run(action);
          }
          const observed = await world.observe();
          const truth = world.truth();
          const { counted, expected } = await world.settle();
          return { observed, truth, counted, expected };
        } finally {
          await world.close();
        }
      }),
    );
    const [restored, failed] = worlds;
    expect(restored?.observed).toBe(failed?.observed);
    expect([restored?.truth, failed?.truth]).toEqual([1, 0]);
    expect(worlds.map(({ counted, expected }) => [counted, expected])).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });
});

describe("pruning the ledger with no app, against the model", () => {
  it("keeps what a copy restored while no instance ran lacks until a start applies it, then removes it", async () => {
    const world = createWorld();
    try {
      const steps: readonly Action[] = [
        by("start", 0),
        by("write", 0),
        { kind: "backUp", slot: 0 },
        by("forget", 0),
        by("stop", 0),
        { kind: "tick" },
        restore(0, ["pass", "pass"]),
        { kind: "prune" },
      ];
      for (const step of steps) await world.run(step);
      expect((await world.entries()).map(({ committed }) => committed)).toEqual([undefined]);
      for (const step of [by("start", 0), by("pass", 0), { kind: "prune" } as const]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([1, 1]);
    } finally {
      await world.close();
    }
  });
});

describe("pruning intentions nothing applies with no app, against the model", () => {
  it("keeps an intention while its person holds a key it names, and removes it once they hold none", async () => {
    const world = createWorld();
    try {
      for (const step of [
        by("start", 0),
        by("write", 0),
        by("forgetUncommitted", 0),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect((await world.entries()).map(({ committed }) => committed)).toEqual([false]);
      for (const step of [
        by("forgetRetried", 0),
        by("stop", 0),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([0, 0]);
    } finally {
      await world.close();
    }
  });

  it("keeps an intention written past a copy restored while no instance ran, whose person the copy never held", async () => {
    const world = createWorld();
    try {
      for (const step of [
        by("start", 0),
        by("write", 0),
        { kind: "backUp", slot: 0 } as const,
        by("write", 0),
        by("forgetUncommitted", 0, 1),
        by("stop", 0),
        restore(0, ["pass", "pass"]),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([
        expect.objectContaining({ personId: "p2", committed: false }),
      ]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([1, 1]);
    } finally {
      await world.close();
    }
  });
});

describe("pruning, with the app's registry, what only the app decides, against the model", () => {
  it("keeps a redaction's intention while it would seal a value, and removes it once redacted", async () => {
    const world = createWorld();
    try {
      for (const step of [
        by("start", 0),
        by("write", 0),
        by("redactUncommitted", 0),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([
        expect.objectContaining({ personId: "p1", committed: false, redaction: expect.anything() }),
      ]);
      for (const step of [
        by("redactRetried", 0),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([0, 0]);
    } finally {
      await world.close();
    }
  });

  it("keeps a retention's intention while the retention would forget its person, and removes it once they are active again", async () => {
    const world = createWorld();
    try {
      for (const step of [
        by("start", 0),
        by("write", 0),
        { kind: "age" } as const,
        by("retainUncommitted", 0),
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([
        expect.objectContaining({ personId: "p1", committed: false, reason: "retention" }),
      ]);
      for (const step of [by("touch", 0), by("pass", 0), { kind: "prune" } as const]) {
        await world.run(step);
      }
      expect(await world.entries()).toEqual([]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([0, 0]);
    } finally {
      await world.close();
    }
  });

  it("keeps in the store the ledger left what a copy restored lacks, until the database holds it", async () => {
    const world = createWorld();
    try {
      for (const step of [
        by("start", 0),
        by("write", 0),
        { kind: "backUp", slot: 0 } as const,
        by("forget", 0),
        { kind: "move" } as const,
        by("stop", 0),
        restore(0, ["pass", "pass"]),
        { kind: "tick" } as const,
        { kind: "prune" } as const,
      ]) {
        await world.run(step);
      }
      expect((await world.formerEntries()).map(({ personId }) => personId)).toEqual(["p1"]);
      for (const step of [by("start", 0), by("pass", 0), { kind: "prune" } as const]) {
        await world.run(step);
      }
      expect(await world.formerEntries()).toEqual([]);
      const { violations, counted, expected } = await world.settle();
      expect(violations).toEqual([]);
      expect([counted, expected]).toEqual([1, 1]);
    } finally {
      await world.close();
    }
  });
});

describe.runIf(process.env.BOUNDA_MODEL_REPLAY !== undefined)("a counterexample replayed", () => {
  it("counts as the model says", async () => {
    const { actions, skews, named } = JSON.parse(process.env.BOUNDA_MODEL_REPLAY ?? "{}") as {
      actions: Action[];
      skews?: number[];
      named?: boolean;
    };
    const result = await runModel(actions, undefined, skews, named);
    expect(result.violations, result.trace.join("\n")).toEqual([]);
    expect(result.counted, result.trace.join("\n")).toBe(result.expected);
    if (result.answered) storedAsCounted(result);
  });
});
