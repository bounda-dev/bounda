import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type {
  ForgetLedger,
  ForgetLedgerMark,
  LedgerReached,
} from "../../adapter/storage/forget-ledger.ts";
import { isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import { fromLedger } from "../personal-data/sources-to-read.ts";
import { eventMark } from "../read-model/stream-marks.ts";
import { createMutex } from "./mutex.ts";

/**
 * The checkpoint row the running instances move one forward, each at most once every
 * `GENERATION_INTERVAL_MS` and only after activity: it only ever grows, so a database that holds
 * less than an instance read from it, or than the forget ledger's mark, went back to an earlier
 * copy.
 */
export const RESTORE_GENERATION = "runtime:generation";

/**
 * The checkpoint row that counts the restores the instances found, moved by the first to find
 * one, so the others, whose own reading may not show it, learn of it too.
 */
export const RESTORES_FOUND = "runtime:restores";

/**
 * The count of a restore an adapter made in place and counted in its own transaction, until the
 * instance that finds it first takes it: what lets an app without a forget ledger, stopped or
 * running, find such a restore, and counts it exactly once.
 */
export const RESTORE_UNCLAIMED = "runtime:restore-unclaimed";

/**
 * The count a declaration of a restore moves the restores to, until the restore is handled: a
 * declaration made again, or the next start, finishes it rather than counting another.
 */
export const RESTORE_DECLARING = "runtime:restore-declaring";

/**
 * When the declaration under way was counted: finished again, it raises its count in the forget
 * ledger at that time, so a ledger that keeps each time a value was raised reads it once.
 */
export const RESTORE_DECLARING_AT = "runtime:restore-declaring-at";

/**
 * The database as the last restore an instance counted left it once handled, as one hash of its
 * count of restores and of its newest event and that event's position, in one row so two instances
 * settling at once leave one or the other: an operator's declaration that finds the database
 * standing exactly there, not behind the forget ledger's mark, counts nothing unless told `again`.
 */
export const RESTORE_HANDLED = "runtime:restore-handled";

/**
 * The forget ledger's mark the generation is raised to, outside the database: what tells a copy
 * restored while the app was stopped.
 */
export const RESTORE_MARK = "restore:generation";

/**
 * The forget ledger's mark the count of restores is raised to: a copy brings back the count it
 * held, and a restore counted after it still counts past every restore found before.
 */
export const RESTORE_COUNT_MARK = "restore:count";

/**
 * The forget ledger's mark raised to the count of restores a recount moved to, at the time it did:
 * what it counted of the values counted more than once before then.
 */
export const RESTORE_RECOUNTED_MARK = "restore:recounted";

/**
 * The time of the latest restore counted: a mark raised before it, and an entry of the ledger
 * written before it, are what that restore, or one before, left behind, and tell no other.
 */
export const RESTORE_COVERED = "runtime:restore-covered";

// Also how often the forget ledger's mark follows it at most, so a mark costs the ledger a write per
// interval at most.
export const GENERATION_INTERVAL_MS = 5_000;

export interface Restored {
  /**
   * Whether this instance found it first: the one that clears what the copy brought back of the
   * holds, which a copy holds once.
   */
  readonly first: boolean;
}

export interface RestoreWatch {
  /**
   * Compares the database with what this instance read from it at start, against the forget
   * ledger's mark: `null` while it holds at least that. Never rejects: a ledger that cannot be
   * read is logged and asked again by `check`.
   */
  start(): Promise<Restored | null>;
  /**
   * Takes the restore this instance counted, found at start or declared, once it is handled: a
   * start or a declaration that fails before leaves it for the next. Moves the generation past
   * what handling it committed, and keeps where the database then stands, which a declaration of
   * the same restore finds. Never rejects.
   */
  settled(): Promise<void>;
  /**
   * Reads the rows and resolves to what this instance learnt: `null` while the database holds at
   * least what it read last. Moves the generation after activity, a write to the stream since the
   * last move or `active`. Never rejects: a store that fails is logged, and the next check reads
   * again.
   */
  check(now: Date, options?: CheckRestoreOptions): Promise<Restored | null>;
  /**
   * A check for whoever hands on what it read, with `onFound` told of what it finds: rejects when
   * the database cannot be checked, as nothing then says which database it read.
   */
  verify(now: Date): Promise<void>;
  /**
   * Records a restore an operator made, or one the forget ledger tells: counted as found, so every
   * running instance learns of it, and this one first. Raises the forget ledger's mark before it
   * counts, so a mark that cannot be raised rejects with nothing counted. Counts a restore once: a
   * declaration that failed past its mark is finished, not counted again, by the next check,
   * declaration or start, and one the ledger tells after another instance counted a
   * restore this one had not read is of that one. An operator's made while the database stands
   * exactly where handling the last restore left it counts nothing, unless `again`: a declaration
   * made again and a copy taken at that moment are the same database.
   */
  declare(options?: DeclareRestoreOptions): Promise<Declared>;
  /**
   * Moves the generation once more when this instance wrote since it last did, whatever the
   * interval, and raises the forget ledger's mark to it: what a stop does, so a copy taken before
   * the stop always holds less. Never rejects.
   */
  flush(): Promise<void>;
  /**
   * How many restores the instances found, as the database counts them.
   */
  found(): Promise<number>;
  /**
   * Where the database stands, for an intention to keep, once the forget ledger's mark is raised
   * to its generation: a restore counted past the mark then counts past the intention too.
   * Rejects when the mark cannot be raised.
   */
  reached(): Promise<LedgerReached>;
  /**
   * An event this instance committed, such as a forgetting: watched from now on when it is newer
   * than the one watched, so a copy taken before it is found even when the generation had not
   * moved yet.
   */
  saw(event: WatchedEvent): void;
}

export interface RestoreStand {
  /**
   * Whether the database holds at least what the forget ledger's marks say it reached, with no
   * restore counted in place or declared still to handle. Writes nothing, so a copy restored stays
   * one until an app that writes handles it. Rejects when the ledger cannot be read.
   */
  stands(): Promise<boolean>;
}

export interface Declared extends Restored {
  /**
   * `false` when the database stood exactly where handling the last restore left it, and nothing
   * was counted.
   */
  readonly counted: boolean;
}

export interface WatchedEvent {
  readonly id: string;
  readonly position: number;
}

export interface DeclareRestoreOptions {
  /**
   * Whether committed entries of the forget ledger the database lost tell the restore, rather
   * than an operator.
   */
  readonly reconciled?: boolean;
  /**
   * Whether an operator's counts a restore though the database stands exactly where handling the
   * last one left it, as a copy taken at that moment does.
   */
  readonly again?: boolean;
  /**
   * A generation the database reached, which the declaration moves the generation past though the
   * mark reads lower.
   */
  readonly past?: number;
}

export interface CheckRestoreOptions {
  /**
   * Whether this instance wrote anything besides events since its last check, such as a key
   * rewrapped or a hold.
   */
  readonly active?: boolean;
}

export interface CreateRestoreWatchArgs {
  readonly checkpoints: Pick<CheckpointStore, "get" | "compareAndSet">;
  readonly events: Pick<EventStore, "lastPosition" | "readAll">;
  /**
   * The forget ledger, outside the database; `null` without one, and a copy restored while the
   * app was stopped is then found only when declared.
   */
  readonly marks: Pick<ForgetLedger, "readMark" | "raiseMark" | "pruneMarks"> | null;
  readonly clock: Pick<Clock, "now">;
  readonly logger: Logger;
  /**
   * Told of a restore as a check finds it, or an operator declares it, before any later check
   * reads the database as already known.
   */
  readonly onFound?: ((found: Restored) => void) | undefined;
  /**
   * Keeps in the database that a restore waits to be handled, before it is counted: once counted,
   * no later start finds it. A rejection leaves it uncounted, for the next check.
   */
  readonly keepFound?: (() => Promise<void>) | undefined;
}

export interface CreateRestoreWatchFunction {
  (args: CreateRestoreWatchArgs): RestoreWatch & RestoreStand;
}

interface Seen {
  readonly generation: number;
  readonly restores: number;
  readonly covered: number;
}

// A declaration whose mark is raised: the database it began on, the row it takes, from what it
// held, where the generation goes, and whether its restore was told already.
interface UnderWay {
  readonly before: Seen;
  readonly from: number;
  readonly target: number;
  readonly generation: number;
  readonly told: boolean;
}

// What a reading of the ledger showed besides the highest generation raised: that value at its
// earliest time, of which that alone is compared, and every count of restores.
interface Shown {
  readonly first: readonly ForgetLedgerMark[];
  readonly counts: readonly ForgetLedgerMark[];
}

const iso = (at: number): string => new Date(at).toISOString();

const timeOf = ({ raisedAt }: ForgetLedgerMark): number => Date.parse(raisedAt);

const highestOf = (points: readonly ForgetLedgerMark[]): number =>
  points.reduce((highest, { value }) => Math.max(highest, value), 0);

// The highest value at the earliest time it was raised: all that is compared of the generation,
// which a value raised again later must not read as raised since.
const firstOfHighest = (points: readonly ForgetLedgerMark[]): readonly ForgetLedgerMark[] => {
  const highest = highestOf(points);
  const at = Math.min(
    ...points.filter(({ value }) => value === highest).map(timeOf),
    Number.POSITIVE_INFINITY,
  );
  return points.length === 0 ? [] : [{ value: highest, raisedAt: iso(at) }];
};

// How long a check waits for a ledger that did not answer the last time.
const MARK_PATIENCE_MS = 250;

class MarksUnread extends Error {}

// How often the generation's mark is pruned at most: each move raises a value.
const MARK_PRUNED_EVERY_MS = 60_000;

// Of the counts raised after `since`, those that do not go past every one raised before them:
// such a count went past less than was counted, a restore more.
const countedAgain = (counts: readonly ForgetLedgerMark[], since: number): number =>
  counts.filter(
    (count) =>
      timeOf(count) > since &&
      counts.some((before) => before.value >= count.value && timeOf(before) < timeOf(count)),
  ).length;

// The values raised from `from` on.
const since = (points: readonly ForgetLedgerMark[], from: number): readonly ForgetLedgerMark[] =>
  points.filter((point) => timeOf(point) >= from);

/**
 * A generation that went back, a count of restores that changed, or the newest event this
 * instance saw gone from its position, means a restore. The first instance to see the generation
 * go back, or its event gone, moves the count past every value an instance can have read, so each
 * other instance finds it changed, whether its own reading shows the restore or not. Events are
 * only ever appended, so the newest one seen stays at its position until a restore takes the
 * stream back past it: that finds a copy taken after the generation's last move, as one taken a
 * moment before a forgetting. Positions are reused after a restore, hence the id. Callers that find
 * a check under way share the one after it: the reading under way may have begun before the restore
 * whose copy they read.
 */
export const createRestoreWatch: CreateRestoreWatchFunction = ({
  checkpoints,
  events,
  marks,
  clock,
  logger,
  onFound,
  keepFound = async () => undefined,
}) => {
  let seen: Seen | null = null;
  let movedAt = Number.NEGATIVE_INFINITY;
  let head: number | null = null;
  let pending = false;
  // Whether the ledger's mark could not be read last, said once until it can be. The generation
  // stays where it is meanwhile: moving it could carry a copy restored while the app was stopped
  // past the mark before it is compared.
  let unmarked = false;
  let witness: WatchedEvent | null = null;
  // One at a time, whatever moves what this instance read: a check that read the rows before a move
  // would compare them with what the move left.
  const turns = createMutex();
  // The check that waits for its turn, for whoever asks meanwhile.
  let waiting: Promise<Restored | null> | null = null;
  // The count of a restore counted in place that `start` found, until the start went through.
  let foundAtStart = 0;
  // The count of the declaration this instance made or finished, until the restore is handled.
  let declaring = 0;
  // The declaration this instance began, until its last read: one that rejects past its mark is
  // finished by the next look, declaration or stop, whichever comes first.
  let underWay: UnderWay | null = null;
  // Whether this instance counted a restore, found or declared, that `settled` has not taken.
  let handling = false;
  // Activity a caller told since the last check began.
  let wasActive = false;
  // The highest generation whose mark could not be raised, raised again on the next check.
  let unraised = 0;
  // The highest count of restores the ledger told or took from this instance, and the highest it
  // could not take, raised again on the next check.
  let countMark = 0;
  let uncounted = 0;
  let uncountedAt = 0;
  // When the highest value the ledger did not take was raised, as it is raised again.
  let unraisedAt = 0;
  // What the last reading of the ledger showed. Whatever compares it holds a mark a reading gave,
  // so one was made.
  let shown: Shown | null = null;
  // When the generation's mark was last pruned, so a raise costs one write.
  let prunedAt = Number.NEGATIVE_INFINITY;
  // The latest recount this instance read or made: a count raised by then is compared no more, so
  // a check reads the recounts only once a count since meets one before it.
  let recountedThrough = Number.NEGATIVE_INFINITY;

  const eventAt = async (position: number): Promise<WatchedEvent | null> => {
    if (position === 0) return null;
    const [event] = await events.readAll({ afterPosition: position - 1, limit: 1 });
    return event === undefined ? null : { id: event.id, position: event.position };
  };

  // The event this instance watches stays where it was, or another took its place.
  const witnessGone = async (): Promise<boolean> => {
    // As it stood when asked: a commit seen meanwhile replaces it.
    const watched = witness;
    return watched !== null && (await eventAt(watched.position))?.id !== watched.id;
  };

  const watchHead = async (last: number): Promise<void> => {
    if (witness?.position === last) return;
    const newest = await eventAt(last);
    // One this instance committed since `last` was read is newer, and stays.
    if (witness === null || witness.position <= last) witness = newest;
  };

  const raiseAt = (name: string, value: number, at: number): Promise<void> =>
    (marks as NonNullable<typeof marks>).raiseMark(name, { value, raisedAt: iso(at) });

  // Lets go of the generation's values raised before `at` but the highest, of which the highest
  // alone is compared, at most once every `MARK_PRUNED_EVERY_MS`. Every count is kept, one a
  // restore, which tells two restores counted with one number apart. A ledger that keeps the
  // highest value alone has nothing to let go.
  const pruneGeneration = async (at: number): Promise<void> => {
    const prune = (marks as NonNullable<typeof marks>).pruneMarks;
    if (prune === undefined) return;
    if (clock.now().getTime() - prunedAt < MARK_PRUNED_EVERY_MS) return;
    try {
      await prune.call(marks, RESTORE_MARK, iso(at));
      prunedAt = clock.now().getTime();
    } catch (error) {
      logger.error("the forget ledger's marks could not be pruned", { error });
    }
  };

  const read = async (): Promise<Seen> => {
    const [generation, restores, covered] = await Promise.all([
      checkpoints.get(RESTORE_GENERATION),
      checkpoints.get(RESTORES_FOUND),
      checkpoints.get(RESTORE_COVERED),
    ]);
    return { generation, restores, covered };
  };

  // A count past what this instance read, or any count made since, as one made while the ledger's
  // count could not be read takes a value already counted, or lower: another instance counted it.
  const countedSince = (stored: Seen, from: Seen): boolean =>
    stored.restores > from.restores || stored.covered > from.covered;

  // The count of restores goes to the ledger too, which a copy does not take back. Raised again,
  // it keeps the time it was counted at: two times for one value are two restores.
  const raiseCount = async (value: number, at = clock.now().getTime()): Promise<void> => {
    if (marks === null) return;
    try {
      await raiseAt(RESTORE_COUNT_MARK, value, at);
      if (value >= uncounted) uncounted = 0;
    } catch (error) {
      if (value > uncounted) uncountedAt = at;
      uncounted = Math.max(uncounted, value);
      logger.error("the forget ledger's count of restores could not be raised", { error });
    }
  };

  // A restore this instance counted, or took, tells every mark raised and every entry written
  // before it: what a look compares with the database starts after it. The instances' clocks agree
  // to within the time a restart takes. What this instance read takes it too: changed under it, it
  // tells another instance's count.
  const cover = async (): Promise<number> => {
    await advance(RESTORE_COVERED, clock.now().getTime());
    const covered = await checkpoints.get(RESTORE_COVERED);
    seen &&= { ...seen, covered };
    return covered;
  };

  // Counts the restore unless another instance did first, past every restore the ledger counted,
  // and moves the generation past `floor`, so the copy's own value never reads as current again.
  const count = async (stored: Seen, past: number, floor: number): Promise<Restored> => {
    await keepFound();
    const counted = Math.max(past, countMark) + 1;
    const first = await checkpoints.compareAndSet(RESTORES_FOUND, stored.restores, counted);
    const restores = first ? counted : await checkpoints.get(RESTORES_FOUND);
    // Raised at the time the count is covered by: once more at another time, it would read as
    // another restore. An instance that joins the count raises it again at that time, once the
    // first covered it, so a first whose raise failed before it stopped leaves it there all the
    // same.
    if (first) await raiseCount(restores, await cover());
    else {
      // Read before the count again: still that count, the time is the one it was covered by.
      const covered = await checkpoints.get(RESTORE_COVERED);
      if (covered > stored.covered && (await checkpoints.get(RESTORES_FOUND)) === restores) {
        await raiseCount(restores, covered);
      }
    }
    const generation = Math.max(stored.generation, floor) + 1;
    const moved = await checkpoints.compareAndSet(
      RESTORE_GENERATION,
      stored.generation,
      generation,
    );
    seen = {
      generation: moved ? generation : await checkpoints.get(RESTORE_GENERATION),
      restores,
      covered: await checkpoints.get(RESTORE_COVERED),
    };
    movedAt = Number.NEGATIVE_INFINITY;
    handling ||= first;
    return { first };
  };

  // Whether this instance takes the restore counted in place, whose count the database holds.
  const take = async (stored: Seen): Promise<boolean> => {
    const unclaimed = await checkpoints.get(RESTORE_UNCLAIMED);
    if (unclaimed === stored.restores) await keepFound();
    // A count moved it since this instance read, so it is never 0 here.
    const taken =
      unclaimed === stored.restores &&
      (await checkpoints.compareAndSet(RESTORE_UNCLAIMED, unclaimed, 0));
    handling ||= taken;
    if (taken) {
      await cover();
      await countedInPlace(stored.restores);
    }
    return taken;
  };

  // A restore counted in place, from the copy's own count, which knew of none of the restores the
  // ledger counted since: moved past them once taken, so a start that fails before leaves the
  // ledger's count as it was for the next.
  const countedInPlace = async (restores: number): Promise<void> => {
    if (countMark < restores) return raiseCount(restores);
    await checkpoints.compareAndSet(RESTORES_FOUND, restores, countMark + 1);
    // Its own move: changed under it, the count would tell another instance's.
    seen &&= { ...seen, restores: await checkpoints.get(RESTORES_FOUND) };
    await raiseHeld(countMark + 1);
  };

  // A count the ledger takes only once the database holds it: one above it would tell a restore
  // nobody made.
  const raiseHeld = async (value: number, at?: number): Promise<void> => {
    if ((await checkpoints.get(RESTORES_FOUND)) >= value) await raiseCount(value, at);
  };

  // Moves the row only up, as other instances move it too.
  const advance = async (row: string, to: number): Promise<void> => {
    for (;;) {
      const at = await checkpoints.get(row);
      if (at >= to || (await checkpoints.compareAndSet(row, at, to))) return;
    }
  };

  const handledMark = async (restores: number, at: number): Promise<number> =>
    eventMark(`${restores}:${at}:${(await eventAt(at))?.id ?? ""}`);

  // Not behind the mark: a database that went back to a copy holds a generation lower than the
  // mark, which only ever follows the generation up.
  // Of those raised since the latest restore it counted: one raised before is what that restore
  // left behind.
  const current = async (stored: Seen): Promise<boolean> =>
    marks === null ||
    stored.generation >=
      highestOf(since(firstOfHighest(await marks.readMark(RESTORE_MARK)), stored.covered));

  // The database exactly where handling the last restore left it: a copy of it taken later holds
  // more, and one taken before holds less or stands behind the mark.
  const standsWhereHandled = async (stored: Seen): Promise<boolean> => {
    const handled = await checkpoints.get(RESTORE_HANDLED);
    const at = await events.lastPosition();
    return handled === (await handledMark(stored.restores, at)) && (await current(stored));
  };

  // Of two instances settling at once, the last to write read the row after the other wrote it,
  // and the database after that.
  const recordHandled = async (): Promise<void> => {
    for (;;) {
      const handled = await checkpoints.get(RESTORE_HANDLED);
      const restores = await checkpoints.get(RESTORES_FOUND);
      const mark = await handledMark(restores, await events.lastPosition());
      if (await checkpoints.compareAndSet(RESTORE_HANDLED, handled, mark)) return;
    }
  };

  // The generation a declaration moves to, past the mark, which it raises first: a mark that
  // cannot be raised fails the declaration before anything counts. A frozen or forgotten tenant's
  // ledger takes no mark, which its next start raises.
  const raiseFirst = async (stored: Seen, past = 0): Promise<number> => {
    const floor = Math.max(stored.generation, seen?.generation ?? 0, past);
    if (marks === null) return floor + 1;
    const [points, counted] = await Promise.all([
      marks.readMark(RESTORE_MARK),
      marks.readMark(RESTORE_COUNT_MARK),
    ]);
    countMark = Math.max(countMark, highestOf(counted));
    unmarked = false;
    // Past every mark: moving further than needed counts nothing.
    const generation = Math.max(floor, highestOf(points)) + 1;
    try {
      await raiseAt(RESTORE_MARK, generation, clock.now().getTime());
    } catch (error) {
      if (!isFenceError(error)) throw error;
    }
    return generation;
  };

  // When the declaration of `target` was counted, kept now when it stopped before it was: raised at
  // two times, its count would read as two restores. `null` once another instance settled it, which
  // raised it: settling clears the row before the time.
  const declaredAt = async (target: number): Promise<number | null> => {
    const kept = await checkpoints.get(RESTORE_DECLARING_AT);
    if (kept > 0) return kept;
    if ((await checkpoints.get(RESTORE_DECLARING)) !== target) return null;
    await checkpoints.compareAndSet(RESTORE_DECLARING_AT, 0, clock.now().getTime());
    return checkpoints.get(RESTORE_DECLARING_AT);
  };

  // `false` when another declaration took the row first.
  const takeRow = async (from: number, target: number): Promise<boolean> => {
    if (!(await checkpoints.compareAndSet(RESTORE_DECLARING, from, target))) return false;
    await checkpoints.compareAndSet(
      RESTORE_DECLARING_AT,
      await checkpoints.get(RESTORE_DECLARING_AT),
      clock.now().getTime(),
    );
    return true;
  };

  // Counts the declaration unless the database counted it already, and moves the generation past
  // the mark. What this instance read changes only after the last read: changed before, one that
  // fails would leave the restore known here and never handled.
  const finish = async (stored: Seen, declaration: UnderWay): Promise<Declared> => {
    underWay = declaration;
    const { before, target, generation, told } = declaration;
    // First, so the row never tells a declaration behind the mark it raised.
    await advance(RESTORE_GENERATION, generation);
    await keepFound();
    await checkpoints.compareAndSet(RESTORES_FOUND, stored.restores, target);
    // Covered once: at another time, the other instances would read another count.
    if (stored.restores < target || stored.covered <= before.covered) await cover();
    const countedAt = await declaredAt(target);
    if (countedAt !== null) await raiseHeld(target, countedAt);
    const reached = await read();
    const last = await events.lastPosition();
    witness = null;
    await watchHead(last);
    seen = reached;
    head = last;
    movedAt = Number.NEGATIVE_INFINITY;
    declaring = target;
    handling = true;
    underWay = null;
    const declared: Declared = { first: true, counted: true };
    if (!told) onFound?.(declared);
    return declared;
  };

  // Finishes the declaration this instance began and that rejected, before anything is compared: a
  // check would read its count as another instance's, and the generation it moved as a database that
  // never went back. `null` without one, or when it is no longer its own to finish: another
  // instance counted the restore, or the database went back again, which a check tells.
  const resume = async (past = 0): Promise<Declared | null> => {
    if (underWay === null) return null;
    const { before, from, target } = underWay;
    const stored = await read();
    const row = await checkpoints.get(RESTORE_DECLARING);
    const own =
      row === target
        ? stored.restores <= target
        : row === from &&
          stored.generation >= before.generation &&
          !countedSince(stored, before) &&
          (await takeRow(from, target));
    if (!own) {
      underWay = null;
      return null;
    }
    const generation =
      past < underWay.generation ? underWay.generation : await raiseFirst(stored, past);
    return finish(stored, { ...underWay, generation });
  };

  // Raised again, a value keeps the time it was first raised at: later, it would read as the
  // database holding less than what was raised before.
  const raise = async (generation: number, at = clock.now().getTime()): Promise<void> => {
    if (marks === null) return;
    try {
      await raiseAt(RESTORE_MARK, generation, at);
      if (generation >= unraised) unraised = 0;
    } catch (error) {
      if (generation > unraised) unraisedAt = at;
      unraised = Math.max(unraised, generation);
      logger.error("the forget ledger's mark could not be raised", { error });
      return;
    }
    // A value raised supersedes every lower one raised before it.
    await pruneGeneration(at);
  };

  // The highest count of restores the ledger shows raised since the latest restore the database
  // counted, a recount's aside: a value it raised to the count the database then held, which a
  // copy taken before holds less of though it lacks no restore.
  const countedSinceCovered = async (stored: Seen): Promise<number> => {
    const counts = since((shown as Shown).counts, stored.covered);
    if (highestOf(counts) <= stored.restores) return highestOf(counts);
    const recounted = await readAgain(RESTORE_RECOUNTED_MARK);
    return highestOf(
      counts.filter(
        (count) =>
          !recounted.some(
            ({ value, raisedAt }) => value === count.value && raisedAt === count.raisedAt,
          ),
      ),
    );
  };

  // Fewer restores than the ledger counted: a copy from before that count. One an adapter counted
  // where it put the copy back, from the copy's own count, is that very restore: counting it so, or
  // taking it, moves the count past the ledger's once.
  const countLost = (stored: Seen, counted: number): boolean => stored.restores < counted;

  // A restore counted while the ledger could not say one counted a moment before took the same
  // value: each value counted again since the last recount is a restore more, which the database's
  // count goes past. A recount counts no restore: the database stands where handling the last one
  // left it.
  const recountTo = async (target: number): Promise<void> => {
    const before = await checkpoints.get(RESTORES_FOUND);
    if (target <= before) return;
    await advance(RESTORES_FOUND, target);
    // Its own move: changed under it, the count would tell another instance's.
    seen &&= { ...seen, restores: await checkpoints.get(RESTORES_FOUND) };
    const last = await events.lastPosition();
    await checkpoints.compareAndSet(
      RESTORE_HANDLED,
      await handledMark(before, last),
      await handledMark(await checkpoints.get(RESTORES_FOUND), last),
    );
  };

  const recount = async (): Promise<void> => {
    const [counted, recounted] = await Promise.all([
      readAgain(RESTORE_COUNT_MARK),
      readAgain(RESTORE_RECOUNTED_MARK),
    ]);
    const since = Math.max(...recounted.map(timeOf), Number.NEGATIVE_INFINITY);
    recountedThrough = Math.max(recountedThrough, since);
    const again = countedAgain(counted, since);
    // A copy taken before the last recount holds the count it corrected, which it moves to again.
    const target = again === 0 ? highestOf(recounted) : highestOf(counted) + again;
    await recountTo(target);
    if (again === 0) return;
    // Told a recount first: a count raised without it would read as a restore a copy lacks.
    const at = clock.now().getTime();
    try {
      await raiseAt(RESTORE_RECOUNTED_MARK, target, at);
    } catch (error) {
      logger.error("the forget ledger's recount of restores could not be raised", { error });
      return;
    }
    recountedThrough = Math.max(recountedThrough, at);
    await raiseCount(target, at);
  };

  // The mark, read before the database: raised only once the database held it, it is never past
  // what a database read after it holds, unless that database went back. `null` without a ledger,
  // or when the ledger cannot answer, which is said once until it can.
  const markNow = async (): Promise<number | null> => {
    if (marks === null) return null;
    try {
      const [points, counts] = await Promise.all([
        marks.readMark(RESTORE_MARK),
        marks.readMark(RESTORE_COUNT_MARK),
      ]);
      countMark = Math.max(countMark, highestOf(counts));
      unmarked = false;
      shown = { first: firstOfHighest(points), counts };
      return highestOf(points);
    } catch (error) {
      if (!unmarked) logger.error("the forget ledger's mark could not be read", { error });
      unmarked = true;
      return null;
    }
  };

  // `markNow` for a check, which callers wait for: once the ledger failed to answer, a check gives
  // it `MARK_PATIENCE_MS` and goes on without it, as with a mark that cannot be read. One that
  // answers later is asked again by the next check, and waited for.
  let asking: Promise<boolean> | null = null;
  const markSoon = async (): Promise<number | null> => {
    if (marks === null || !unmarked) return markNow();
    asking ??= marks.readMark(RESTORE_MARK).then(
      () => true,
      () => false,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), MARK_PATIENCE_MS);
    });
    const answered = await Promise.race([asking, patience]);
    clearTimeout(timer);
    if (answered !== null) asking = null;
    return answered === true ? markNow() : null;
  };

  // Reads the ledger's marks once more to compare them: `null` when it failed meanwhile, which
  // leaves them unread as a failure of the first reading does.
  const readAgain = async (name: string): Promise<readonly ForgetLedgerMark[]> => {
    try {
      return await (marks as NonNullable<typeof marks>).readMark(name);
    } catch (error) {
      throw new MarksUnread("the forget ledger's marks could not be read again", { cause: error });
    }
  };
  const whileMarksRead = async <Result>(compare: () => Promise<Result>): Promise<Result | null> => {
    try {
      return await compare();
    } catch (error) {
      if (!(error instanceof MarksUnread)) throw error;
      logger.error("the forget ledger's mark could not be read", { error: error.cause });
      unmarked = true;
      return null;
    }
  };

  // A mark past the database's generation: the database is a copy from before it, counted past
  // `past` too.
  const compareWithMark = async (
    stored: Seen,
    past: number,
    mark: number,
  ): Promise<Restored | null> => {
    // The counts raised since the latest restore the database counted: one raised before is what
    // that restore, or a count that took a number already counted, left behind.
    if (stored.generation >= mark && !countLost(stored, await countedSinceCovered(stored))) {
      return null;
    }
    const restored = await count(stored, Math.max(stored.restores, past), mark);
    // The count keeps where it left the database as read.
    await raise((seen as Seen).generation);
    return restored;
  };

  // A mark above the database raised by the time of the latest restore it counted, which a count
  // made while the mark could not be read, or before a raise given up for its timeout landed, did
  // not move past: what that restore left behind, which tells no other, a count's own raise never
  // being above it. The generation goes past it, counting nothing, unless the database holds fewer
  // restores than the ledger counted.
  const leftBehind = async (stored: Seen, mark: number): Promise<boolean> => {
    const [highest] = (shown as Shown).first;
    if (
      highest === undefined ||
      highest.value <= stored.generation ||
      timeOf(highest) > stored.covered
    ) {
      return false;
    }
    if (countLost(stored, await countedSinceCovered(stored))) return false;
    await advance(RESTORE_GENERATION, mark + 1);
    await raise(mark + 1);
    return true;
  };

  // Moves the generation past what this instance read, and the mark with it: a copy taken before
  // holds less than both from then on.
  const move = async (from: Seen, at: number): Promise<void> => {
    const next = from.generation + 1;
    seen = from;
    if (await checkpoints.compareAndSet(RESTORE_GENERATION, from.generation, next)) {
      seen = { ...from, generation: next };
      await raise(next);
    }
    movedAt = at;
    pending = false;
  };

  const check = async (now: Date): Promise<Restored | null> => {
    const at = now.getTime();
    const active = wasActive;
    wasActive = false;
    let mark = await markSoon();
    const [stored, last, gone] = await Promise.all([read(), events.lastPosition(), witnessGone()]);
    pending ||= active || (head !== null && last !== head);
    head = last;
    // What the database reached stays what it reached: raised late, the mark still tells a copy
    // from before.
    if (!unmarked && unraised > 0) await raise(unraised, unraisedAt);
    if (!unmarked && uncounted > 0) await raiseCount(uncounted, uncountedAt);
    // Behind the mark, whatever this instance read: a copy from before what an instance, a stop or
    // a count told the ledger of, though another restore was counted since this instance read.
    // What this instance read is compared below with the database as it stood before.
    let left = false;
    if (mark !== null) {
      const read = mark;
      const compared = await whileMarksRead(async () => {
        left = await leftBehind(stored, read);
        const past = Math.max(declaring, seen?.restores ?? 0);
        return { behind: left ? null : await compareWithMark(stored, past, read) };
      });
      if (compared === null) mark = null;
      else if (compared.behind !== null) {
        witness = null;
        await watchHead(last);
        return compared.behind;
      }
    }
    let restored: Restored | null = null;
    let current = stored;
    if (
      seen !== null &&
      (stored.generation < seen.generation ||
        stored.restores !== seen.restores ||
        stored.covered !== seen.covered ||
        gone)
    ) {
      // A count past what this instance read was moved by the instance that found it first.
      if (countedSince(stored, seen)) {
        restored = { first: await take(stored) };
        // As the take left them, or another instance's count lifted past the ledger's.
        current = await read();
      } else {
        // A mark the database is behind was compared above, or, unread, is moved past once it
        // reads, as one raised before this count.
        restored = await count(stored, seen.restores, seen.generation);
        current = seen;
      }
      pending = true;
    }
    // Two counts with one number, or one below an earlier count: an instance counted while the
    // ledger could not say the latest count, a restore more.
    if (
      restored === null &&
      mark !== null &&
      countedAgain((shown as Shown).counts, recountedThrough) > 0
    ) {
      await whileMarksRead(recount);
      current = await read();
      // Another instance counted a restore meanwhile: read as known, nothing would tell of it again.
      if (current.covered > stored.covered) {
        restored = { first: false };
        pending = true;
      }
    }
    // Its own move past a mark left behind, once compared: still at the generation before, a mark
    // raised from what it read would read as the database holding less than it did.
    seen = left
      ? { ...current, generation: Math.max(current.generation, (mark as number) + 1) }
      : current;
    if (restored !== null) witness = null;
    await watchHead(last);
    // A restore another instance counted is reconciled first, from where the database stands: an
    // entry written past it after that count tells another, which a move now would hide.
    const othersCount = restored !== null && !restored.first;
    if (pending && !othersCount && !unmarked && at - movedAt >= GENERATION_INTERVAL_MS) {
      // The move past a mark left behind is this check's move: a copy taken before holds less.
      if (left) {
        movedAt = at;
        pending = false;
      } else {
        // A frozen tenant's database takes no write, and answers what needs none: the move stays due.
        // Logged all the same, which is how this instance learns of the freeze.
        await move(current, at).catch((error: unknown) => {
          if (!isFenceError(error)) throw error;
          logger.error("the database could not be checked for a restore", { error });
        });
      }
    }
    return restored;
  };

  const logged =
    (what: string) =>
    (error: unknown): null => {
      logger.error(what, { error });
      return null;
    };

  const declare = async ({
    reconciled = false,
    again = false,
    past = 0,
  }: DeclareRestoreOptions = {}): Promise<Declared> => {
    const resumed = await resume(past);
    if (resumed !== null) return resumed;
    for (;;) {
      const stored = await read();
      const declared = await checkpoints.get(RESTORE_DECLARING);
      const pending = declared > 0 && declared >= stored.restores;
      if (pending && (await current(stored))) {
        // Counted by this instance and not settled: told already.
        const told = handling && declared === stored.restores && declared === seen?.restores;
        const generation = await raiseFirst(stored, past);
        return finish(stored, {
          before: stored,
          from: declared,
          target: declared,
          generation,
          told,
        });
      }
      // The restore this instance counted and has not settled: the one declared, told already.
      if (handling) return { first: true, counted: true };
      if (reconciled) {
        // Another instance counted a restore since this one read: the one the entries tell.
        if (seen !== null && countedSince(stored, seen)) {
          seen = stored;
          const joined: Declared = { first: false, counted: true };
          onFound?.(joined);
          return joined;
        }
      } else if (!again && (await standsWhereHandled(stored))) {
        return { first: true, counted: false };
      }
      const generation = await raiseFirst(stored, past);
      // Past a declaration a copy brought back, and every restore the ledger counted, too.
      const target = Math.max(stored.restores, declared, seen?.restores ?? 0, countMark) + 1;
      underWay = { before: stored, from: declared, target, generation, told: false };
      // The generation first, so a declaration the row tells is never behind the mark it raised.
      try {
        await advance(RESTORE_GENERATION, generation);
        // Another declaration under way took the row first: this one finishes it.
        if (!(await takeRow(declared, target))) {
          underWay = null;
          continue;
        }
      } catch (error) {
        // Refused by a frozen tenant, it is not made once the tenant thaws, unless its row was taken.
        if (isFenceError(error) && (await checkpoints.get(RESTORE_DECLARING)) !== target) {
          underWay = null;
        }
        throw error;
      }
      return finish(stored, underWay);
    }
  };

  const shared = (now: Date, active: boolean): Promise<Restored | null> => {
    wasActive ||= active;
    waiting ??= turns.run(async () => {
      waiting = null;
      const resumed = await resume();
      if (resumed !== null) return resumed;
      const found = await check(now);
      if (found !== null) onFound?.(found);
      return found;
    });
    return waiting;
  };

  return {
    start: async () => {
      try {
        const mark = await markNow();
        const stored = await read();
        head = await events.lastPosition();
        await watchHead(head);
        seen = stored;
        const declared = await checkpoints.get(RESTORE_DECLARING);
        if (declared > 0 && declared >= stored.restores) {
          // A declaration that did not finish, of a restore counted once whoever finishes it.
          if (marks === null || (mark !== null && stored.generation >= mark)) {
            await finish(stored, {
              before: stored,
              from: declared,
              target: declared,
              generation: await raiseFirst(stored),
              // The start handles what it resolves to.
              told: true,
            });
            return { first: true };
          }
          // A copy taken while one was under way: another restore, counted past it.
          declaring = declared;
        }
        // One counted where it was made moved the generation past the mark; one the mark tells came
        // after, as a copy of a database that held it.
        const unclaimed = await checkpoints.get(RESTORE_UNCLAIMED);
        foundAtStart = unclaimed === stored.restores ? unclaimed : 0;
        handling = foundAtStart > 0;
        if (foundAtStart > 0) await keepFound();

        // A mark that cannot be read is compared on a later check.
        const restored =
          (mark === null || (await leftBehind(stored, mark))
            ? null
            : await compareWithMark(stored, declaring, mark)) ??
          (foundAtStart > 0 ? { first: true } : null);
        // Counted in place before this start: what the reconciliation reads next was written before.
        if (foundAtStart > 0) await cover();
        // A mark only goes up: past a restore it is already higher.
        if (mark !== null) await raise(stored.generation);
        return restored;
      } catch (error) {
        logged("the database could not be compared with the forget ledger's mark")(error);
        // A declaration it could not finish resolves to nothing here: the check that does tells it.
        underWay &&= { ...underWay, told: false };
        // A restore it found or counted before the failure is handled all the same; the mark is
        // compared on a later check.
        return handling ? { first: true } : null;
      }
    },
    settled: () =>
      turns.run(async () => {
        if (!handling) return;
        try {
          if (
            foundAtStart > 0 &&
            (await checkpoints.compareAndSet(RESTORE_UNCLAIMED, foundAtStart, 0))
          ) {
            await cover();
            await countedInPlace(foundAtStart);
          }
          await checkpoints.compareAndSet(RESTORE_DECLARING, declaring, 0);
          await checkpoints.compareAndSet(
            RESTORE_DECLARING_AT,
            await checkpoints.get(RESTORE_DECLARING_AT),
            0,
          );
          // What handling the restore committed, as the forgettings it applied again, is past the
          // copy: one taken before it holds less.
          const last = await events.lastPosition();
          // A restore this instance counted, found, took or declared is one it read the database for.
          if (!unmarked && last !== head) await move(seen as Seen, movedAt);
          head = last;
          await watchHead(last);
          await recordHandled();
        } catch (error) {
          logger.error("the restore handled could not be taken", { error });
        }
        foundAtStart = 0;
        declaring = 0;
        handling = false;
      }),
    check: (now, { active = false } = {}) =>
      shared(now, active).catch(logged("the database could not be checked for a restore")),
    verify: async (now) => {
      await shared(now, false);
    },
    declare: (options = {}) => turns.run(() => declare(options)),
    flush: () =>
      turns.run(async () => {
        try {
          // The next start finishes it from its row, and counts another past a mark moved here.
          if ((await resume()) !== null || seen === null) return;
          const mark = await markNow();
          const [stored, last, gone] = await Promise.all([
            read(),
            events.lastPosition(),
            witnessGone(),
          ]);
          // Gone back since this instance read it, and no look will count it before the stop: the
          // mark goes past what it read, so the next look finds the database behind it. A count past
          // what it read is of that restore, counted by another instance, as a check takes it.
          const counted = countedSince(stored, seen);
          if ((gone || stored.generation < seen.generation) && !counted) {
            await raise(Math.max(seen.generation, stored.generation) + 1);
            return;
          }
          // Nothing more with a mark that cannot be read, nor past one left behind, which that moved
          // past. Behind a mark this instance never compared: moved, it could pass it, and the next
          // look would find nothing.
          if (
            mark === null
              ? marks !== null
              : (await leftBehind(stored, mark)) || stored.generation < mark
          ) {
            return;
          }
          // Another instance counted since this one read: what it read is behind that count, and
          // raised, would read as the database holding more than it does.
          const from = counted ? stored : seen;
          if (pending || (head !== null && last !== head)) {
            await move(from, Number.NEGATIVE_INFINITY);
          } else await raise(from.generation);
        } catch (error) {
          logger.error("the database could not be checked for a restore", { error });
        }
      }),
    found: () => checkpoints.get(RESTORES_FOUND),
    reached: async () => {
      const [generation, position] = await Promise.all([
        checkpoints.get(RESTORE_GENERATION),
        events.lastPosition(),
      ]);
      if (marks !== null) await raiseAt(RESTORE_MARK, generation, clock.now().getTime());
      return { generation, position };
    },
    stands: async () => {
      if (marks === null) return true;
      // Before the database: a mark is raised only once the database holds it.
      const points = firstOfHighest(await fromLedger(() => marks.readMark(RESTORE_MARK)));
      const counts = await fromLedger(() => marks.readMark(RESTORE_COUNT_MARK));
      shown = { first: points, counts };
      const stored = await read();
      if ((await checkpoints.get(RESTORE_UNCLAIMED)) === stored.restores && stored.restores > 0) {
        return false;
      }
      const declared = await checkpoints.get(RESTORE_DECLARING);
      if (declared > 0 && declared >= stored.restores) return false;
      return (
        stored.generation >= highestOf(since(points, stored.covered)) &&
        !countLost(stored, await countedSinceCovered(stored))
      );
    },
    saw: (event) => {
      if (witness === null || event.position > witness.position) {
        witness = { id: event.id, position: event.position };
      }
    },
  };
};
