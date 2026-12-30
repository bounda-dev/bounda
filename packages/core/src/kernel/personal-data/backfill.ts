import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type {
  EventStore,
  EventTypeMarksKey,
  StoredEventTypeMarks,
} from "../../adapter/storage/event-store.ts";
import type { Hold } from "../../adapter/storage/hold.ts";
import { isReleasedBy } from "../../adapter/storage/hold.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { ErrorText } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { lineageIdentityOf } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { createLease, LEASE_MS, type Lease } from "../shared/lease.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import { ATTRIBUTES, type TracerFunction, traced } from "../telemetry.ts";
import { acceptedFieldOf, clearAt, takenNames, walkedFields } from "./accepted-declaration.ts";
import type { AtRestSealer } from "./at-rest.ts";
import type { PersonalCategories } from "./categories.ts";
import { endedWalks, latestOf } from "./declaration-ledger.ts";
import type { EndedToldReader } from "./ended-told.ts";
import { COMMAND_FIELDS, eventOwner } from "./field-categories.ts";
import { sinceMarked } from "./field-moves.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import { addHeld, type HeldMoves } from "./held-moves.ts";
import { createPause, holdAfter } from "./hold.ts";
import type { ValuePlacing } from "./placing.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";
import { heldBackPositions } from "./redaction-waits.ts";
import {
  addSealed,
  type ClearPlaces,
  createResealBatches,
  NOTHING_SEALED,
  type ResealBatches,
  type Sealed,
  type UnreadEvent,
} from "./reseal-batches.ts";
import { needsUpcastRewrite } from "./resealing.ts";
import { currentMarkSets } from "./stored-marks.ts";
import type { PersonalKeyWrapping } from "./wrapped-keys.ts";

/**
 * The checkpoint rows of the backfill, named `<prefix><marks>:<row>` after the fingerprint of the
 * marks it seals for: `started`, when the first pass under them ran, in milliseconds; `position`,
 * the global position the walk has sealed through; `stores`, when it last went through the
 * scheduled commands and dead letters; `rewrite`, the position of the first event it left in an
 * older shape, which a walk back to it moves up as it walks, until it reaches the head again;
 * `lease`, until when the instance walking holds the walk, renewed through a hold too, since it
 * tells instances on other marks that these still run; `held-until` and `attempts`, the hold of a
 * walk that failed; `waiting`, the first event, or past the walk's position for a stored command or
 * a dead letter, holding a value a reseal left where it was as its move waits, and `waiting-at`,
 * when the declaration that kept it there was accepted last: the walk comes back to it once the
 * database accepted anything since. Marks that change start them all again.
 */
export const BACKFILL_PREFIX = "personal-data:backfill:";

// How long a walk that reached the head of the stream rests before it reads what came after: an
// instance still writing with older marks, as in a rolling deploy, has its events sealed this
// late.
export const BACKFILL_FOLLOW_INTERVAL_MS = 60_000;

// How long the instance walking holds the walk without renewing it.
export const BACKFILL_LEASE_MS: number = LEASE_MS;

// How long the lease of other marks must have lapsed before their rows are removed: marks some
// instance still runs renew theirs at least every lease.
export const BACKFILL_EXPIRY_MS: number = 10 * BACKFILL_FOLLOW_INTERVAL_MS;

// This instance's tally since it started, for the line it logs when the walk catches up.
const NO_TALLY = {
  events: 0,
  discarded: 0,
  unsealable: 0,
  scheduledCommands: 0,
  deadLetters: 0,
  answers: 0,
};

interface BackfillRow {
  readonly subscriber: string;
  // The fingerprint of the marks the row is of.
  readonly owner: string;
  readonly name: string;
  readonly position: number;
}

export interface PersonalDataBackfillStatus {
  readonly position: number;
  readonly caughtUp: boolean;
}

export interface PersonalDataBackfill {
  /**
   * Seals a batch of the stream past the walk's position, or, once the walk has reached the head
   * for the first time, every scheduled command and dead letter, and resolves to how many events
   * it walked past and records it resealed. Never rejects: a failure is logged and holds the walk,
   * longer after each failure in a row of any instance.
   */
  sweep(now: Date): Promise<number>;
  /**
   * Now until the walk has caught up once, unless a lease or a hold keeps it later; `null` from
   * then on, since what comes after is read on the passes the worker runs anyway.
   */
  nextDueAt(): Promise<Date | null>;
  /**
   * Where the walk stands, as the rows say: the global position it sealed through, and whether
   * it has reached the head of the stream and gone through the scheduled commands and dead
   * letters since it last sealed something written with older marks, with no event left in an
   * older shape to walk back to.
   */
  status(): Promise<PersonalDataBackfillStatus>;
  /**
   * Whether every event up to the position is sealed as these marks say, one whose upcasts throw
   * as far as this code can: no later walk of it does better. When not, the walk rests no longer
   * before its next pass.
   */
  sealedUpTo(position: number): Promise<boolean>;
  /**
   * Gives the lease back when this instance holds it, so another walks at once instead of waiting
   * for it to lapse. Never rejects.
   */
  release(): Promise<void>;
  /**
   * After the database went back to a copy: forgets what this instance knew of the walk, and,
   * when `first`, clears the hold the copy brought back, so the walk starts again at once from
   * where the copy stood. Never rejects.
   */
  restored(first: boolean): Promise<void>;
}

export interface CreatePersonalDataBackfillArgs {
  /**
   * The store as written: the walk reads and reseals what the store holds, and never an event
   * newer code wrote.
   */
  readonly storage: Pick<
    GuardedStorage,
    | "transact"
    | "checkpointStore"
    | "eventStore"
    | "personalKeys"
    | "scheduler"
    | "deadLetterStore"
    | "idempotencyStore"
    | "acceptedDeclaration"
  >;
  /**
   * The events as handlers read them, opened and upcast: what a process routes an event by.
   */
  readonly reading: Pick<EventStore, "readOne" | "load">;
  /**
   * What answers that name nobody are sealed under and keys are filed by.
   */
  readonly atRest: AtRestSealer | null;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName" | "all">;
  readonly wrapping: PersonalKeyWrapping;
  /**
   * The fingerprint of what it walks for, as `walkFingerprint` names it.
   */
  readonly marks: string;
  /**
   * The walk's lease for `marks`, as `createBackfillLease` makes it, which the start took first.
   */
  readonly lease: Lease;
  /**
   * The fingerprint of the marks alone, as `marksFingerprint` names them: what a remembered
   * answer sealed under them names.
   */
  readonly answerMarks: string;
  readonly batchSize: number;
  /**
   * Whether a retention is configured: a person an event names only once it is resealed has
   * their activity recorded, so the retention knows them.
   */
  readonly recordsActivity: boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
  // Resolves whether a reconciliation that ran after `after` read the ledger through and left no
  // redaction for being young, reconciling unless one did. The walk writes no event in its current
  // shape until one has since this instance started, and since it first found gone an instance on
  // other marks it saw running: a redaction such an instance recorded just before it stopped,
  // naming an event's fields in an older shape, is written so by the redaction itself, sealed, and
  // one this code has yet to read is not written past. Without it, the walk leaves only the events
  // `heldBackPositions` names.
  readonly settle?: (after: number) => Promise<boolean>;
  // Told once a transaction sealed values for good, which the read models that projected them in
  // the clear are rebuilt for: this instance's reads of them wait for it at once.
  readonly sealedForGood?: () => void;
  readonly categories?: PersonalCategories;
  // By which a value past its days where it was ends with them rather than moving; none does without.
  readonly retentionDue?: RetentionDueFunction;
  // What the ledger tells of what the moves this database took in from it ended, read before a walk
  // judges any value of theirs; left out without a ledger.
  readonly endedTold?: EndedToldReader | undefined;
  readonly placing?: Pick<ValuePlacing, "bring"> | undefined;
  // Tells the forget ledger how far the walks that ended went, resolving to whether it tells it
  // now; left out without a ledger.
  readonly walkEnded?: ((declaration: AcceptedDeclaration) => Promise<boolean>) | undefined;
}

export interface CreatePersonalDataBackfillFunction {
  (args: CreatePersonalDataBackfillArgs): PersonalDataBackfill;
}

const backfillRowsOf = (
  listed: readonly { readonly subscriber: string; readonly position: number }[],
): readonly BackfillRow[] =>
  listed.flatMap(({ subscriber, position }) => {
    if (!subscriber.startsWith(BACKFILL_PREFIX)) return [];
    const named = subscriber.slice(BACKFILL_PREFIX.length);
    const colon = named.lastIndexOf(":");
    return [{ subscriber, owner: named.slice(0, colon), name: named.slice(colon + 1), position }];
  });

const runsOther =
  (marks: string | null, at: number) =>
  ({ owner, name, position }: BackfillRow): boolean =>
    owner !== marks && name === "lease" && position + BACKFILL_FOLLOW_INTERVAL_MS > at;

export interface OthersRunningArgs {
  readonly checkpoints: readonly { readonly subscriber: string; readonly position: number }[];
  // The fingerprint of this code's walk, as `walkFingerprint` names it; `null` for code that marks
  // nothing, which has none.
  readonly marks: string | null;
  readonly at: number;
}

export interface OthersRunningFunction {
  (args: OthersRunningArgs): boolean;
}

// Whether an instance on other marks renewed its walk's lease within a follow interval, as the
// checkpoints tell it at `at`: one still running, as in a rolling deploy, which may not read the
// shape an event is rewritten in, nor know a type this code does, or this one a type it does.
export const othersRunningIn: OthersRunningFunction = ({ checkpoints, marks, at }) =>
  backfillRowsOf(checkpoints).some(runsOther(marks, at));

// Whether a walk of other marks started since these did, or at the same moment, which their names
// then order, so only one of them walks again. The row of these marks holds `started` itself, so
// it is never later.
const walkedSince = (marks: string, started: number, listed: readonly BackfillRow[]): boolean =>
  listed.some(
    ({ owner, name, position }) =>
      name === "started" && (position > started || (position === started && owner > marks)),
  );

export interface WalkedThroughFunction {
  (
    checkpoints: readonly { readonly subscriber: string; readonly position: number }[],
    marks: string,
  ): number;
}

// The position through which the walk for `marks` left every value where they say, `0` when those
// of other marks walked since: before anything it left as it was, to come back to.
export const walkedThrough: WalkedThroughFunction = (checkpoints, marks) => {
  const listed = backfillRowsOf(checkpoints);
  const rows = rowsOf(marks);
  const at = (row: string): number =>
    listed.find(({ subscriber }) => subscriber === row)?.position ?? 0;
  if (walkedSince(marks, at(rows.started), listed)) return 0;
  const left = [at(rows.rewrite), at(rows.waiting)].filter((position) => position > 0);
  return Math.min(at(rows.position), ...left.map((position) => position - 1));
};

export interface WalkedStoresFunction {
  (
    checkpoints: readonly { readonly subscriber: string; readonly position: number }[],
    marks: string,
  ): boolean;
}

// Whether the stores of commands and dead letters are as `marks` say, as `walkedThrough` tells it
// of the events.
export const walkedStores: WalkedStoresFunction = (checkpoints, marks) => {
  const listed = backfillRowsOf(checkpoints);
  const rows = rowsOf(marks);
  const at = (row: string): number =>
    listed.find(({ subscriber }) => subscriber === row)?.position ?? 0;
  return (
    at(rows.stores) > 0 && at(rows.waiting) === 0 && !walkedSince(marks, at(rows.started), listed)
  );
};

export interface SealedUpToArgs {
  readonly checkpointStore: Pick<CheckpointStore, "list">;
  readonly eventStore: Pick<EventStore, "lastPosition">;
  readonly marks: string;
  readonly position: number;
  readonly at: number;
  // The first event this code can do no more for, as the row of those left in an older shape.
  readonly leftForGood?: number;
}

export interface SealedUpToFunction {
  (args: SealedUpToArgs): Promise<boolean>;
}

// Whether the walk for `marks` sealed every event up to the position, or up to the last one, where
// the stream went back since the position was noted. Not before it was once at the head with no
// instance on other marks beside, while an event waits in an older shape, nor once a walk of other
// marks went over it.
export const sealedUpTo: SealedUpToFunction = async ({
  checkpointStore,
  eventStore,
  marks,
  position,
  at,
  leftForGood = 0,
}) => {
  const listed = backfillRowsOf(await checkpointStore.list());
  const rows = rowsOf(marks);
  const held = (row: string): number =>
    listed.find(({ subscriber }) => subscriber === row)?.position ?? 0;
  const older = held(rows.rewrite);
  if (older !== 0 && older !== leftForGood) return false;
  if (walkedSince(marks, held(rows.started), listed)) return false;
  const through = held(rows.position);
  // The stores of commands and letters may keep the walk from being through, which no event waits for.
  if (held(rows.stores) === 0 && listed.some(runsOther(marks, at))) return false;
  if (held(rows.stores) !== 0 && through >= position) return true;
  return through >= (await eventStore.lastPosition());
};

export interface WalkBegunFunction {
  (
    checkpoints: Pick<CheckpointStore, "get" | "list" | "compareAndSet" | "remove">,
    marks: string,
    at: number,
  ): Promise<boolean>;
}

// Notes that values are sealed as `marks` say, at `at` first, so the walk of any others, as of a
// deploy gone back to, begins again. Once marks walked since these were, what they sealed follows
// them, as a field moved to another category, so these walk again from the first event: `true`.
export const walkBegun: WalkBegunFunction = async (checkpoints, marks, at) => {
  const rows = rowsOf(marks);
  const started = await checkpoints.get(rows.started);
  const again =
    started !== 0 && walkedSince(marks, started, backfillRowsOf(await checkpoints.list()));
  if (again) {
    for (const row of [
      rows.position,
      rows.stores,
      rows.rewrite,
      rows.started,
      rows.waiting,
      rows.waitingAt,
      rows.whole,
    ]) {
      await checkpoints.remove(row);
    }
  }
  await checkpoints.compareAndSet(rows.started, 0, at);
  return again;
};

export interface WalkAgainFunction {
  (
    checkpoints: Pick<CheckpointStore, "get" | "set" | "remove">,
    marks: string,
    position: number,
  ): Promise<void>;
}

// Takes the walk for `marks` back before `position`, whose event holds a value they do not say.
export const walkAgain: WalkAgainFunction = async (checkpoints, marks, position) => {
  const rows = rowsOf(marks);
  if ((await checkpoints.get(rows.position)) >= position) {
    await checkpoints.set(rows.position, position - 1);
  }
  await checkpoints.remove(rows.stores);
};

const rowsOf = (marks: string) => {
  const row = (name: string): string => `${BACKFILL_PREFIX}${marks}:${name}`;
  return {
    started: row("started"),
    position: row("position"),
    stores: row("stores"),
    rewrite: row("rewrite"),
    lease: row("lease"),
    heldUntil: row("held-until"),
    attempts: row("attempts"),
    waiting: row("waiting"),
    waitingAt: row("waiting-at"),
    whole: row("whole"),
  };
};

export interface CreateBackfillLeaseArgs {
  readonly storage: Pick<GuardedStorage, "transact" | "checkpointStore">;
  /**
   * The fingerprint of what it walks for, as `walkFingerprint` names it.
   */
  readonly marks: string;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateBackfillLeaseFunction {
  (args: CreateBackfillLeaseArgs): Lease;
}

// Taken and renewed in a transaction, so one at a time with the one in which a walk that read no
// lease of other marks running records its sets sealed: once this one was taken or renewed, that
// walk records nothing. A start takes it before it reads the marks the store recorded.
export const createBackfillLease: CreateBackfillLeaseFunction = ({
  storage,
  marks,
  clock,
  logger,
}) => {
  const { checkpointStore } = storage;
  return createLease({
    checkpoints: {
      get: (row) => checkpointStore.get(row),
      compareAndSet: (row, expected, position) =>
        storage.transact((transaction) =>
          transaction.checkpointStore.compareAndSet(row, expected, position),
        ),
    },
    row: rowsOf(marks).lease,
    clock,
    logger,
  });
};

/**
 * Walks the global stream from its first event and seals in place what each event holds in the
 * clear of a field its schema marks now, under the key of the person the marks name, who becomes
 * the event's `person`; then does the same for the payloads of scheduled commands and dead
 * letters, and for the error text of letters whose work names someone now. What a person forgot
 * before it was written is sealed under a key no store keeps, as their forgetting would have left
 * it. The walk keeps its position per set of marks, so marks that change walk again from the
 * start, and marks that do not never walk twice; past the head it keeps reading what comes after,
 * every `BACKFILL_FOLLOW_INTERVAL_MS`, and goes through the stores again after resealing any of
 * it. One instance walks at a time, under a lease; a failure holds the walk for every instance,
 * longer after each in a row. What a batch holds of one person is resealed in one transaction,
 * which a store runs one at a time with any `forget`, so their forgetting either came before, and
 * it seals what they had then under a discarded key, or after, and removes the key it sealed with.
 */
export const createPersonalDataBackfill: CreatePersonalDataBackfillFunction = ({
  storage,
  reading,
  atRest,
  aggregates,
  processes,
  wrapping,
  marks,
  lease,
  answerMarks,
  batchSize,
  recordsActivity,
  clock,
  logger,
  errorText,
  tracer,
  settle,
  sealedForGood,
  categories,
  retentionDue,
  placing,
  walkEnded,
  endedTold,
}) => {
  const { checkpointStore } = storage;
  const rows = rowsOf(marks);
  const pause = createPause();
  // Whether `settle` resolved since this instance started, last saw an instance on other marks
  // running, or found the database gone back, which the reconciliation itself forgets its runs at.
  let settled = false;
  // When it first found no instance on other marks running since it last saw one: such an instance
  // may record a redaction until then, which a reconciliation that ran before it misses.
  let settleAfter = Number.NEGATIVE_INFINITY;
  let othersSeen = false;
  let restUntil = Number.NEGATIVE_INFINITY;
  // The end of the hold this instance last met: it passes before then only to renew the lease.
  let holdEnd = Number.NEGATIVE_INFINITY;
  let caughtUp = false;
  let tally = NO_TALLY;
  // Whether what the walk noted to come back to this instance noted since it last walked back, as
  // events its upcasts throw on or a waiting redaction holds back (`heldNotes`): the walk comes back
  // to the first only once code that may read it runs, on another instance or this one restarted,
  // and to the second once released, not on every pass. Any other note, or another instance holding
  // the lease since, which may have noted some, clears it.
  let notedOwn = false;
  const heldNotes = new Set<number>();
  // The first event left in an older shape once the walk was back at the head having walked again
  // from it, `0` when one may still be walked again to more effect.
  let leftForGood = 0;
  // The furthest position something waits for the walk to seal, and whether no pass ran since.
  let soughtFor = Number.NEGATIVE_INFINITY;
  let sought = false;
  // Where this instance last left the walk.
  let walkedHere = 0;
  // The walk back this instance is on, until it reaches the head again: the note as this instance
  // last wrote or read it, the first event it left since it went back, `0` for none, and the
  // position it last moved the walk to. A note or a position found otherwise means another instance
  // walked or noted meanwhile.
  let walkBack: {
    readonly noted: number;
    readonly left: number;
    readonly through: number;
  } | null = null;
  const warnedUnread = new Set<string>();
  // What this process last found the ledger told of the walks that ended, kept by no row: one that
  // starts asks the ledger, which may be another than the last one did.
  let told = endedWalks(null);
  let refused = false;
  const instance = crypto.randomUUID();
  let unheard = false;

  const reseal: ResealBatches = createResealBatches({
    storage,
    reading,
    aggregates,
    processes,
    wrapping,
    atRest,
    marks: answerMarks,
    logger,
    recordsActivity,
    ...(sealedForGood === undefined ? {} : { sealedForGood }),
    ...(categories === undefined ? {} : { categories }),
    ...(retentionDue === undefined ? {} : { due: retentionDue }),
    told: endedTold,
    instance,
  });

  // Pages by offset, renewing the lease before each page and stopping, `null`, once another
  // instance holds it. Resealing moves no row in the order, but a row removed meanwhile, a
  // command run or a letter purged, moves those after it back past the offset: the pages are
  // read again until a reading reseals nothing, so a row skipped once is met the next time.
  const take = async (at: number): Promise<boolean> => {
    const taken = await lease.take(at);
    if (!(taken && lease.continued())) notedOwn = false;
    return taken;
  };

  const sealPages = async <Row>(
    list: (page: { readonly limit: number; readonly offset: number }) => Promise<readonly Row[]>,
    sealPage: (rows: readonly Row[]) => Promise<Sealed>,
  ): Promise<Sealed | null> => {
    let sealed = NOTHING_SEALED;
    for (;;) {
      let reading = NOTHING_SEALED;
      for (let offset = 0; ; offset += batchSize) {
        if (!(await take(clock.now().getTime()))) return null;
        const page = await list({ limit: batchSize, offset });
        reading = addSealed(reading, await sealPage(page));
        if (page.length < batchSize) break;
      }
      sealed = addSealed(sealed, { ...reading, unsealable: 0 });
      if (reading.resealed === 0) return { ...sealed, unsealable: reading.unsealable };
    }
  };

  // No row reads as a hold that ended long ago, after no failure.
  const storedHold = async (): Promise<Hold> => {
    const [until, attempts] = await Promise.all([
      checkpointStore.get(rows.heldUntil),
      checkpointStore.get(rows.attempts),
    ]);
    return { until: new Date(until).toISOString(), attempts };
  };

  // A held walk passes every follow interval all the same, to renew the lease: one that lapsed
  // that long tells instances on other marks that these no longer run.
  const restUntilEndOf = (at: number, until: number): void => {
    holdEnd = until;
    restUntil = Math.min(until, at + BACKFILL_FOLLOW_INTERVAL_MS);
  };

  // A hold still running was set by another instance failing in the same round: this failure
  // waits for it rather than counting once more.
  const hold = async (at: number): Promise<void> => {
    const held = await storedHold();
    if (!isReleasedBy(held, new Date(at))) {
      restUntilEndOf(at, Date.parse(held.until));
      return;
    }
    const next = holdAfter({ held, at, failed: true });
    const until = Date.parse(next.until);
    restUntilEndOf(at, until);
    await checkpointStore.set(rows.attempts, next.attempts);
    await checkpointStore.set(rows.heldUntil, until);
  };

  const releaseHold = async (): Promise<void> => {
    if ((await checkpointStore.get(rows.attempts)) === 0) return;
    await checkpointStore.remove(rows.attempts);
    await checkpointStore.remove(rows.heldUntil);
  };

  // The backfill's rows of every set of marks, and the positions waiting redactions hold it off,
  // read once a pass.
  const listRows = async (): Promise<{
    readonly listed: readonly BackfillRow[];
    readonly heldBack: ReadonlySet<number>;
  }> => {
    const all = await checkpointStore.list();
    return { listed: backfillRowsOf(all), heldBack: heldBackPositions(all) };
  };

  const othersLeases = (listed: readonly BackfillRow[]): string =>
    JSON.stringify(
      listed
        .filter(({ owner, name }) => owner !== marks && name === "lease")
        .map(({ owner, position }) => [owner, position])
        .sort(),
    );

  // The rows of other marks whose lease lapsed long ago: no instance runs those marks any more.
  const staleRows = (at: number, listed: readonly BackfillRow[]): readonly string[] => {
    const leases = new Map(
      listed.filter(({ name }) => name === "lease").map(({ owner, position }) => [owner, position]),
    );
    return listed
      .filter(({ owner }) => owner !== marks && at - (leases.get(owner) ?? 0) >= BACKFILL_EXPIRY_MS)
      .map(({ subscriber }) => subscriber);
  };

  // Only those still stale as the transaction reads them, which runs one at a time with those that
  // take a lease: a start may have taken theirs since `listed` was read.
  const removeStale = async (at: number, listed: readonly BackfillRow[]): Promise<void> => {
    if (staleRows(at, listed).length === 0) return;
    await storage.transact(async (transaction) => {
      const now = backfillRowsOf(await transaction.checkpointStore.list());
      for (const row of staleRows(at, now)) await transaction.checkpointStore.remove(row);
    });
  };

  // An instance on other marks renewed its lease within a follow interval: one still running, as
  // in a rolling deploy, which may not know the shape an event is rewritten in, and stores
  // commands, letters and answers as its marks say.
  const othersRunning = (at: number, listed: readonly BackfillRow[]): boolean =>
    listed.some(runsOther(marks, at));

  // When the first pass under these marks ran, or a forgetting first put values where they say.
  const startedAt = async (at: number): Promise<number> => {
    if (await walkBegun(checkpointStore, marks, at)) caughtUp = false;
    return checkpointStore.get(rows.started);
  };

  const report = (): void => {
    logger.info("personal data written before its marks is sealed", { marks, ...tally });
    tally = NO_TALLY;
  };

  const warnOf = (sealed: Sealed, from: number, through: number): void => {
    if (sealed.unsealable > 0) {
      logger.warn("personal data written before its marks names no person and stays in the clear", {
        events: sealed.unsealable,
        eventTypes: [...sealed.unsealableTypes],
        afterPosition: from,
        throughPosition: through,
      });
    }
    if (sealed.discarded > 0) {
      logger.warn(
        "personal data of persons forgotten before it was marked is sealed for good; the read models that project it are rebuilt",
        {
          events: sealed.discarded,
          eventTypes: [...sealed.discardedTypes],
          afterPosition: from,
          throughPosition: through,
        },
      );
    }
  };

  // Moves the note only while it still says `noted`, removing it for `0`: in a transaction, so one
  // at a time with every other move of it.
  const renote = (noted: number, next: number): Promise<boolean> =>
    storage.transact(async ({ checkpointStore: within }) => {
      if (!(await within.compareAndSet(rows.rewrite, noted, next))) return false;
      if (next === 0) await within.remove(rows.rewrite);
      return true;
    });

  // Notes an event to walk again from, keeping one noted before it.
  const note = async (at: number): Promise<void> => {
    if (walkBack !== null) {
      walkBack = { ...walkBack, left: walkBack.left === 0 ? at : Math.min(walkBack.left, at) };
    }
    for (;;) {
      const noted = await checkpointStore.get(rows.rewrite);
      if (await renote(noted, noted === 0 ? at : Math.min(noted, at))) return;
    }
  };

  // Another instance walked or noted over the walk back, as one that lost the walk does late: the
  // note it finds stays, what this walk left is noted beside it, and the next pass walks back again.
  const abandon = async (): Promise<void> => {
    if (walkBack === null) return;
    if (walkBack.left !== 0) await note(walkBack.left);
    walkBack = null;
    notedOwn = false;
  };

  // Once the walk back moved the walk to `through`, the note moves up to the first event it left,
  // or past `through` while it left none, so one cut short goes back no further.
  const walkedTo = async (through: number): Promise<void> => {
    if (walkBack === null) return;
    walkBack = { ...walkBack, through };
    const next = walkBack.left === 0 ? through + 1 : walkBack.left;
    if (await renote(walkBack.noted, next)) walkBack = { ...walkBack, noted: next };
    else await abandon();
  };

  // Back at the head, the note gives way to the first event the walk back left, or goes.
  const walkedBack = async (): Promise<void> => {
    if (walkBack === null) return;
    if (await renote(walkBack.noted, walkBack.left)) walkBack = null;
    else await abandon();
  };

  // Notes what a reseal left where it was, as its move waits, `through` the walk's position: every
  // row in one transaction, the earliest of each kept.
  const noteHeld = async (held: HeldMoves | null, through: number): Promise<void> => {
    if (held === null) return;
    const noting = (at: number): number => (Number.isFinite(at) ? at : through + 1);
    const position = noting(held.position);
    const whole = held.whole === undefined ? 0 : noting(held.whole);
    await storage.transact(async ({ checkpointStore: within }) => {
      const [noted, at] = await Promise.all([within.get(rows.waiting), within.get(rows.waitingAt)]);
      await within.set(rows.waiting, noted === 0 ? position : Math.min(noted, position));
      await within.set(rows.waitingAt, noted === 0 ? held.at : Math.min(at, held.at));
      if (whole === 0) return;
      const before = await within.get(rows.whole);
      await within.set(rows.whole, before === 0 ? whole : Math.min(before, whole));
    });
  };

  // Whether the database accepted anything since the walk left values where they were, which it has
  // yet to go back for.
  const acceptedSince = async (
    { checkpointStore: stored }: Pick<GuardedStorage, "checkpointStore">,
    declaration: AcceptedDeclaration | null,
  ): Promise<boolean> =>
    (await stored.get(rows.waiting)) !== 0 &&
    latestOf(declaration) > (await stored.get(rows.waitingAt));

  // Tells the declaration how far the values of the fields that moved were brought, between which
  // events left in an older shape they may not have been, `left` those of the batch, and, with
  // none left so, whether that is all: nothing once a move it left values for was accepted, nor
  // once another took the walk from `stands`, as a forgetting applied again that put values back
  // where their field was.
  const noteWalked = async (
    stands: number,
    {
      through,
      left,
      ended,
    }: Readonly<{
      through: number;
      left: readonly StoredEvent[];
      ended: boolean;
    }>,
  ): Promise<boolean> => {
    if (categories === undefined) return false;
    const skipped = new Map<string, { first: number; last: number; version: number }>();
    for (const event of left) {
      const owner = eventOwner({ aggregates, processes }, event);
      if (owner === null) continue;
      const before = skipped.get(owner);
      skipped.set(owner, {
        first: before?.first ?? event.position,
        last: event.position,
        version: Math.max(before?.version ?? 0, event.metadata.schemaVersion),
      });
    }
    const walked = async (
      stores: Pick<GuardedStorage, "acceptedDeclaration" | "checkpointStore">,
    ): Promise<AcceptedDeclaration | null> => {
      const { acceptedDeclaration, checkpointStore: stored } = stores;
      const declaration = await acceptedDeclaration.get();
      if ((await stored.get(rows.position)) !== stands) return null;
      if (await acceptedSince(stores, declaration)) return null;
      const waiting = [await stored.get(rows.rewrite), await stored.get(rows.whole)].filter(
        (position) => position > 0,
      );
      return walkedFields({
        declaration,
        categories,
        from: stands,
        through,
        waiting: waiting.length === 0 ? 0 : Math.min(...waiting),
        skipped,
        ended: ended && waiting.length === 0,
        instance,
      });
    };
    if ((await walked(storage)) === null) return false;
    return storage.transact(async (transaction) => {
      const declaration = await walked(transaction);
      if (declaration !== null) await transaction.acceptedDeclaration.put(declaration);
      return declaration !== null;
    });
  };

  // Tells the ledger how far the walks that ended went, after the database noted it, which stands
  // whatever the ledger does: one that was down, or a process that stopped between the two, is
  // told on a later pass. So is one that took a change of the declaration meanwhile, from an
  // instance that had yet to read of the walk's end: what was told covers when it last changed.
  // `seen` is the declaration as the pass read it, read anew unless it still says what was told.
  const tellEnded = async (seen: AcceptedDeclaration | null, noted: boolean): Promise<void> => {
    if (walkEnded === undefined || (!noted && endedWalks(seen) === told)) return;
    const declaration = await storage.acceptedDeclaration.get();
    const ended = endedWalks(declaration);
    if (declaration === null || ended === told) return;
    try {
      if (!(await walkEnded(declaration))) return;
    } catch (error) {
      if (!refused) {
        logger.error(
          "the forget ledger did not take how far the walk of personal data went: until it does, a copy restored from before that walk judges its values where it holds them",
          { error },
        );
      }
      refused = true;
      return;
    }
    told = ended;
    refused = false;
  };

  // Once the database accepted anything since it left values where they were, the walk goes back
  // to the first and goes through the stores again: an operator may have accepted their move.
  const comeBack = async (
    reached: number,
    declaration: AcceptedDeclaration | null,
  ): Promise<number | "moved"> => {
    const waiting = await checkpointStore.get(rows.waiting);
    if (waiting === 0 || !(await acceptedSince(storage, declaration))) return reached;
    const back = Math.min(reached, waiting - 1);
    if (!(await checkpointStore.compareAndSet(rows.position, reached, back))) return "moved";
    await storage.transact(async ({ checkpointStore: within }) => {
      for (const row of [rows.waiting, rows.waitingAt, rows.whole, rows.stores]) {
        await within.remove(row);
      }
    });
    caughtUp = false;
    return back;
  };

  const warnUnread = ({ event, error }: UnreadEvent): void => {
    if (warnedUnread.has(event.id)) return;
    warnedUnread.add(event.id);
    logger.warn(
      "an event stored in an older shape stays as stored, as the error says; what only its current shape marks stays in the clear until code that reads it runs",
      { eventId: event.id, eventType: `${event.aggregateType}.${event.type}`, error },
    );
  };

  // In a database restored, where the one it was taken from had brought the values in the clear of
  // such fields, `null` when nothing is yet to be taken anywhere.
  const bringing = (declaration: AcceptedDeclaration | null, ids = ""): ClearPlaces | null => {
    if (!categories) return null;
    const fields = new Map(
      [...categories.fields.keys()].flatMap((id) => {
        const field = id.startsWith(ids) ? acceptedFieldOf(declaration, id) : undefined;
        return field?.brought === undefined
          ? []
          : [[id, { field, formers: takenNames(declaration, categories, id) }] as const];
      }),
    );
    if (fields.size === 0) return null;
    return (id, { written, position, asWritten, olderNames }, asked) => {
      const known = fields.get(id);
      // It has it from no other name, whatever places it took over: those are there still.
      const { formers = [] } = known ?? {};
      const isBeside = (names: readonly string[]): boolean =>
        names.some((name) => olderNames.includes(name));
      const itself = asWritten || (formers.length > 0 && formers.every(isBeside));
      const field = itself && known !== undefined ? sinceMarked(known.field) : known?.field;
      const there = field === undefined ? undefined : clearAt(field, written, position, asked);
      if (asked !== undefined) return there;
      const waits = field?.categories.slice(0, -1) ?? [];
      return there !== undefined && waits.includes(there) ? there : undefined;
    };
  };

  // Resolves to how many events it walked past, `moved` when another instance moved the position
  // first. An event left in an older shape, since `rewrite` is off, a waiting redaction holds it
  // back or its upcasts throw on it, is noted to walk again from, and sealed as stored. An event
  // newer code wrote is never rewritten, nor one whose upcasts met what newer code wrote: the walk
  // stops before it and rejects, so it never catches up past it.
  const walk = async (
    position: number,
    rewrite: boolean,
    heldBack: ReadonlySet<number>,
    fresh: AggregatesRuntime,
    bring: ClearPlaces | null,
  ): Promise<number | "moved"> => {
    const read = () =>
      storage.eventStore.readReadable({ afterPosition: position, limit: batchSize });
    let { events, unreadable } = await read();
    const end = events.at(-1)?.position;
    let brought = NOTHING_SEALED;
    if (end !== undefined && bring !== null) {
      brought = {
        ...(await reseal.events(events, false, fresh.storedMarks, bring)),
        // The batch tells them again.
        unsealable: 0,
        unsealableTypes: new Set(),
      };
      await placing?.bring(new Set(events.flatMap(({ person }) => person ?? [])), {
        after: position,
        through: end,
        rewrites: (each) => rewrite && !heldBack.has(each),
      });
      ({ events, unreadable } = await read());
    }
    const last = events.at(-1)?.position;
    walkedHere = position;
    if (last === undefined) {
      if (unreadable !== undefined) throw unreadable.error;
      return 0;
    }
    const kept = rewrite ? events.filter((event) => heldBack.has(event.position)) : events;
    const left = kept.find((event) => needsUpcastRewrite({ event, aggregates }));
    if (left !== undefined) {
      await note(left.position);
      if (rewrite) heldNotes.add(left.position);
      else notedOwn = false;
    }
    const rewritten = rewrite ? events.filter((event) => !heldBack.has(event.position)) : [];
    const sealed = await traced({
      tracer,
      errorText,
      name: "bounda.backfill",
      attributes: {
        [ATTRIBUTES.afterPosition]: position,
        [ATTRIBUTES.eventCount]: events.length,
      },
      run: async () => {
        const current = await reseal.events(rewritten, true, fresh.storedMarks);
        const asStored = current.unread
          .filter(({ error }) => !metNewerCode(error))
          .map(({ event }) => event);
        return addSealed(
          addSealed(brought, current),
          await reseal.events([...kept, ...asStored], false, fresh.storedMarks),
        );
      },
    });
    const unread = [...sealed.unread].sort((a, b) => a.event.position - b.event.position);
    const newer = unread.find(({ error }) => metNewerCode(error));
    const asStored = unread.filter(({ error }) => !metNewerCode(error));
    for (const each of asStored) warnUnread(each);
    const first = asStored[0]?.event.position;
    if (first !== undefined) await note(first);
    // An event another wrote again since this pass read it is read again from here next pass.
    if (sealed.left > 0) return "moved";
    const through =
      newer === undefined
        ? last
        : (events.findLast((event) => event.position < newer.event.position)?.position ?? position);
    // Noted before the position moves past it: a crash between the two leaves a note, never a
    // value no walk comes back to.
    await noteHeld(sealed.held, through);
    const older = new Set([
      ...(sealed.held?.wholes ?? []),
      ...kept
        .filter((event) => needsUpcastRewrite({ event, aggregates }))
        .map((event) => event.position),
      ...asStored.map(({ event }) => event.position),
    ]);
    const leaving = events.filter((event) => older.has(event.position));
    await noteWalked(position, { through, left: leaving, ended: false });
    if (!(await checkpointStore.compareAndSet(rows.position, position, through))) return "moved";
    walkedHere = through;
    await walkedTo(through);
    warnOf(sealed, position, through);
    tally = {
      ...tally,
      events: tally.events + sealed.resealed,
      discarded: tally.discarded + sealed.discarded,
      unsealable: tally.unsealable + sealed.unsealable,
    };
    if (sealed.resealed > 0) {
      logger.debug("personal data written before its marks sealed", {
        events: sealed.resealed,
        afterPosition: position,
        throughPosition: through,
      });
      // An event in the clear past the stores' pass was written with older marks, which may have
      // stored commands and letters in the clear too.
      await checkpointStore.remove(rows.stores);
    }
    if (newer !== undefined) throw newer.error;
    if (unreadable !== undefined) throw unreadable.error;
    return events.length;
  };

  // `null` when another instance took the walk meanwhile. While an instance on other marks runs,
  // what it stores is not as these marks say: the stores are gone through again on each pass.
  const sealStores = async (
    at: number,
    started: number,
    others: boolean,
    fresh: AggregatesRuntime,
    bring: ClearPlaces | null,
  ): Promise<number | null> => {
    const brought = async <Row extends Pick<ScheduledCommand, "persons">>(
      stored: "scheduledCommands" | "deadLetters",
      list: () => Promise<readonly Row[]>,
      seal: (rows: readonly Row[], clear: ClearPlaces) => Promise<Sealed>,
    ): Promise<readonly Row[]> => {
      const listed = await list();
      if (bring === null || listed.length === 0) return listed;
      const { resealed, discarded } = await seal(listed, bring);
      tally = {
        ...tally,
        discarded: tally.discarded + discarded,
        [stored]: tally[stored] + resealed,
      };
      const persons = listed.flatMap(({ persons: named = [] }) =>
        named.map(({ person }) => person),
      );
      await placing?.bring(new Set(persons), null);
      return list();
    };
    const commands = await sealPages(
      (page) =>
        brought(
          "scheduledCommands",
          () => storage.scheduler.list(page),
          (entries, clear) => reseal.commands(entries, started, false, clear),
        ),
      (entries) => reseal.commands(entries, started, !others),
    );
    if (commands === null) return null;
    const letters = await sealPages(
      (page) =>
        brought(
          "deadLetters",
          () => storage.deadLetterStore.list(page),
          (read, clear) => reseal.letters(read, started, fresh.storedMarks, false, clear),
        ),
      (page) => reseal.letters(page, started, fresh.storedMarks, !others),
    );
    if (letters === null) return null;
    const answers = await sealPages(
      (page) => storage.idempotencyStore.list({ now: clock.now(), ...page }),
      (records) => reseal.answers(records, clock.now()),
    );
    if (answers === null) return null;
    await noteHeld(addHeld(commands.held, letters.held), await checkpointStore.get(rows.position));
    tally = {
      ...tally,
      discarded: tally.discarded + commands.discarded + letters.discarded,
      unsealable: tally.unsealable + commands.unsealable + letters.unsealable,
      scheduledCommands: tally.scheduledCommands + commands.resealed,
      deadLetters: tally.deadLetters + letters.resealed,
      answers: tally.answers + answers.resealed,
    };
    if (commands.unsealable + letters.unsealable > 0) {
      logger.warn("commands stored before their marks name no person and stay in the clear", {
        scheduledCommands: commands.unsealable,
        deadLetters: letters.unsealable,
        commandTypes: [...new Set([...commands.unsealableTypes, ...letters.unsealableTypes])],
      });
    }
    if (!others) await checkpointStore.set(rows.stores, at);
    return commands.resealed + letters.resealed + answers.resealed;
  };

  // What comes after the head once it caught up is written sealed, but by an instance on older
  // marks, which takes the stores back to not caught up.
  const status = async (): Promise<PersonalDataBackfillStatus> => {
    const [position, stores, rewrite] = await Promise.all([
      checkpointStore.get(rows.position),
      checkpointStore.get(rows.stores),
      checkpointStore.get(rows.rewrite),
    ]);
    return { position, caughtUp: stores > 0 && rewrite === 0 };
  };

  // Caught up with no instance on other marks running, every value of each type is sealed as its
  // set says, through the walk's position: the type's set a retired type's values left in the
  // clear later are sealed as, so this records it on each set some other walk recorded since. Only
  // while no lease of other marks was taken or renewed since `listed` read none running: the
  // transaction runs one at a time with those that take one. A type's sets are those of every name
  // of its lineage, and the one sealed last is the one `StoredMarks.authority` names. The store
  // clears a name's other sets only: a former name's set recorded after this one and sealed as far
  // stays the authority, and this one is recorded again to no effect until the walk seals further.
  const recordSealed = async (listed: readonly BackfillRow[]): Promise<void> => {
    const lineageOf = ({ aggregateType, type }: EventTypeMarksKey): string =>
      JSON.stringify([aggregateType, lineageIdentityOf({ aggregates, aggregateType, type })]);
    const last = new Map<string, StoredEventTypeMarks>();
    for (const held of await storage.eventStore.marksOf()) {
      if (held.sealedThrough === null) continue;
      const before = last.get(lineageOf(held))?.sealedThrough ?? Number.NEGATIVE_INFINITY;
      if (held.sealedThrough >= before) last.set(lineageOf(held), held);
    }
    const sealedLast = (set: EventTypeMarksKey): boolean => {
      const held = last.get(lineageOf(set));
      return held !== undefined && held.type === set.type && held.fingerprint === set.fingerprint;
    };
    const sets = currentMarkSets(aggregates, processes).filter((set) => !sealedLast(set));
    if (sets.length === 0) return;
    const through = await checkpointStore.get(rows.position);
    await storage.transact(async (transaction) => {
      const now = backfillRowsOf(await transaction.checkpointStore.list());
      if (othersLeases(now) !== othersLeases(listed)) return;
      await transaction.eventStore.recordSealed({ sets, through });
    });
  };

  // Once no instance on other marks runs, the walk goes back to the first event it left in an
  // older shape, unless a waiting redaction still holds it back, or this instance noted all it left
  // and released none of it since (`notedOwn`); rewriting it takes the stores back to not caught
  // up, as any event resealed does. The note stays until the walk back reaches the head, moving up
  // as it walks, so the walk is never caught up before then, whichever instance reads it, nor once
  // one stopped midway.
  const rewind = async (
    position: number,
    heldBack: ReadonlySet<number>,
  ): Promise<number | "moved"> => {
    const from = await checkpointStore.get(rows.rewrite);
    if (from === 0) {
      notedOwn = true;
      heldNotes.clear();
      return position;
    }
    if (heldBack.has(from)) return position;
    if (notedOwn && [...heldNotes].every((at) => heldBack.has(at))) return position;
    const back = Math.min(position, from - 1);
    if (!(await checkpointStore.compareAndSet(rows.position, position, back))) return "moved";
    walkBack = { noted: from, left: 0, through: back };
    notedOwn = true;
    heldNotes.clear();
    return back;
  };

  // Whether what the ledger tells of what the moves taken in from it ended is known: a value it
  // would tell went on is not to be ended for the ledger being down.
  const heardOf = async (
    declaration: AcceptedDeclaration | null,
    again: boolean,
  ): Promise<boolean> => {
    try {
      await endedTold?.read(declaration, again);
      unheard = false;
      return true;
    } catch (error) {
      if (!unheard) {
        logger.error(
          "the forget ledger did not tell what the moves of personal data taken in from it ended: their values wait where they are until it does",
          { error },
        );
      }
      unheard = true;
      return false;
    }
  };

  const pass = async (now: Date): Promise<number> => {
    const at = now.getTime();
    const heldUntil = await checkpointStore.get(rows.heldUntil);
    if (heldUntil > at) {
      restUntilEndOf(at, heldUntil);
      await take(at);
      return 0;
    }
    holdEnd = Number.NEGATIVE_INFINITY;
    leftForGood = 0;
    if (!(await take(at))) return 0;
    sought = false;
    // What a retired type's values are sealed as follows the set a walk last sealed every value
    // under alone, which may have changed since the start: marks that no longer settle it hold.
    const fresh = await withFreshMarks({ eventStore: storage.eventStore, aggregates });
    let { listed, heldBack } = await listRows();
    const started = await startedAt(at);
    const others = othersRunning(at, listed);
    const settling = !others && !settled;
    if (others) {
      settled = false;
      othersSeen = true;
    } else if (!settled) {
      if (othersSeen) {
        othersSeen = false;
        settleAfter = at;
      }
      // Whatever this instance saw: one stopped just before it started left no lease to see.
      if (settle !== undefined) {
        if (!(await settle(settleAfter))) {
          restUntil = at + BACKFILL_FOLLOW_INTERVAL_MS;
          return 0;
        }
        ({ listed, heldBack } = await listRows());
      }
      settled = true;
    }
    const walkedThrough = await checkpointStore.get(rows.position);
    if (walkBack !== null && walkBack.through !== walkedThrough) await abandon();
    const declaration = await storage.acceptedDeclaration.get();
    if (!(await heardOf(declaration, settling))) {
      settled = false;
      restUntil = at + BACKFILL_FOLLOW_INTERVAL_MS;
      return 0;
    }
    const reached = await comeBack(walkedThrough, declaration);
    if (reached === "moved") return 0;
    const position = others ? reached : await rewind(reached, heldBack);
    if (position === "moved") return 0;
    const walked = await walk(position, !others, heldBack, fresh, bringing(declaration));
    if (walked === "moved") return 0;
    if (walked >= batchSize) return walked;
    await walkedBack();
    let stored = 0;
    if ((await checkpointStore.get(rows.stores)) === 0) {
      const sealed = await sealStores(
        at,
        started,
        others,
        fresh,
        bringing(declaration, COMMAND_FIELDS),
      );
      if (sealed === null) return walked;
      stored = sealed;
      if (!others) report();
    }
    const older = await checkpointStore.get(rows.rewrite);
    caughtUp = !others && older === 0;
    if (!others && notedOwn && heldNotes.size === 0) leftForGood = older;
    // Not while a value waits where it was: these marks do not say where every value is.
    if (caughtUp && (await checkpointStore.get(rows.waiting)) === 0) await recordSealed(listed);
    if (caughtUp) {
      const noted = await noteWalked(walkedHere, { through: walkedHere, left: [], ended: true });
      await tellEnded(declaration, noted);
    }
    restUntil = at + BACKFILL_FOLLOW_INTERVAL_MS;
    await releaseHold();
    await removeStale(at, listed);
    return walked + stored;
  };

  return {
    sweep: async (now) => {
      const at = now.getTime();
      if (pause.isPaused(at) || at < restUntil) return 0;
      try {
        const done = await pass(now);
        pause.resume();
        return done;
      } catch (error) {
        if (error instanceof SchemaAheadError) {
          logger.warn("personal data backfill waits at an event newer code wrote", { error });
        } else {
          logger.error("personal data written before its marks could not be sealed", { error });
        }
        await hold(at).catch((holdError: unknown) => {
          pause.pause(at);
          logger.error("personal data backfill could not be held", { error: holdError });
        });
        return 0;
      }
    },
    // A walk that caught up once, here, on another instance or before a restart, wakes nothing:
    // what comes after is written sealed, but by an instance on older marks, which the passes
    // the worker runs anyway follow.
    nextDueAt: async () => {
      if (!sought) {
        if (caughtUp) return null;
        caughtUp = (await status()).caughtUp;
        if (caughtUp) return null;
      }
      return new Date(
        pause.notBefore(
          Math.max(clock.now().getTime(), restUntil, holdEnd, lease.heldElsewhereUntil()),
        ),
      );
    },
    status,
    sealedUpTo: async (position) => {
      const at = clock.now().getTime();
      const { eventStore } = storage;
      if (await sealedUpTo({ checkpointStore, eventStore, marks, position, at, leftForGood })) {
        return true;
      }
      if (position > soughtFor) {
        soughtFor = position;
        sought = true;
        restUntil = Number.NEGATIVE_INFINITY;
      }
      return false;
    },
    release: lease.release,
    restored: async (first) => {
      caughtUp = false;
      settled = false;
      notedOwn = false;
      leftForGood = 0;
      soughtFor = Number.NEGATIVE_INFINITY;
      restUntil = Number.NEGATIVE_INFINITY;
      holdEnd = Number.NEGATIVE_INFINITY;
      pause.resume();
      lease.reset();
      if (!first) return;
      await releaseHold().catch((error: unknown) => {
        logger.error("personal data backfill's hold could not be cleared", { error });
      });
    },
  };
};
