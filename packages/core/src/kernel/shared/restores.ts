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
import { eventMark } from "../read-model/stream-marks.ts";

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
 * The forget ledger's mark raised, on a ledger whose reads lag, to the count of restores a recount
 * moved to, at the time it did: what it counted of the values counted more than once before then.
 */
export const RESTORE_RECOUNTED_MARK = "restore:recounted";

/**
 * The time of the latest restore counted: a mark raised before it, on a forget ledger whose reads
 * lag, and an entry of the ledger written before it, which a read may show only after it, are what
 * that restore, or one before, left behind, and tell no other.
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
   * Records a restore an operator made, or one the forget ledger tells: counted as found, so every
   * running instance learns of it, and this one first. Raises the forget ledger's mark before it
   * counts, so a mark that cannot be raised rejects with nothing counted. Counts a restore once: a
   * declaration that failed part way is finished, not counted again, and one the ledger tells
   * after another instance counted a restore this one had not read is of that one. An operator's
   * made while the database stands exactly where handling the last restore left it counts
   * nothing, unless `again`: a declaration made again and a copy taken at that moment are the same
   * database. On a ledger whose reads lag, such a one made before the reads show every mark raised
   * before the start waits until they do, and resolves the restore they tell, as `found`.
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

export interface Declared extends Restored {
  /**
   * `false` when the database stood exactly where handling the last restore left it, and nothing
   * was counted.
   */
  readonly counted: boolean;
  /**
   * The restore a look found as the declaration waited for it, which every caller that shares the
   * look handles as that one.
   */
  readonly found?: Restored;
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
  readonly marks: Pick<
    ForgetLedger,
    "readMark" | "raiseMark" | "pruneMarks" | "visibilityDelayMs"
  > | null;
  readonly clock: Pick<Clock, "now" | "after">;
  readonly logger: Logger;
}

export interface CreateRestoreWatchFunction {
  (args: CreateRestoreWatchArgs): RestoreWatch;
}

interface Seen {
  readonly generation: number;
  readonly restores: number;
  readonly covered: number;
}

const iso = (at: number): string => new Date(at).toISOString();

const timeOf = ({ raisedAt }: ForgetLedgerMark): number => Date.parse(raisedAt);

const highestOf = (points: readonly ForgetLedgerMark[]): number =>
  points.reduce((highest, { value }) => Math.max(highest, value), 0);

// The highest value at the earliest time it was raised: all a ledger whose reads show every write
// compares of the generation, which a value raised again later must not read as raised since.
const firstOfHighest = (points: readonly ForgetLedgerMark[]): readonly ForgetLedgerMark[] => {
  const highest = highestOf(points);
  const at = Math.min(
    ...points.filter(({ value }) => value === highest).map(timeOf),
    Number.POSITIVE_INFINITY,
  );
  return points.length === 0 ? [] : [{ value: highest, raisedAt: iso(at) }];
};

// How often the generation's mark is pruned at most on a ledger whose reads show every write:
// each move raises a value.
const MARK_PRUNED_EVERY_MS = 60_000;

// A value raised before a lower one: the database held it, then less.
const dropped = (points: readonly ForgetLedgerMark[]): boolean => {
  let highest = 0;
  let before = 0;
  let at = Number.NEGATIVE_INFINITY;
  for (const point of [...points].sort((a, b) => timeOf(a) - timeOf(b))) {
    if (timeOf(point) > at) {
      before = highest;
      at = timeOf(point);
    }
    if (point.value < before) return true;
    highest = Math.max(highest, point.value);
  }
  return false;
};

// Of the counts raised after `since`, oldest first, those that do not go past every one raised
// before: one that does went past less than was counted, a restore more.
const countedAgain = (counts: readonly ForgetLedgerMark[], since: number): number => {
  const byTime = [...counts].sort((a, b) => timeOf(a) - timeOf(b));
  return byTime.filter(
    (count, index) =>
      timeOf(count) > since &&
      byTime
        .slice(0, index)
        .some(
          (before) =>
            before.value === count.value ||
            (before.value > count.value && timeOf(before) < timeOf(count)),
        ),
  ).length;
};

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
 * moment before a forgetting. Positions are reused after a restore, hence the id. Concurrent checks
 * share one reading.
 */
export const createRestoreWatch: CreateRestoreWatchFunction = ({
  checkpoints,
  events,
  marks,
  clock,
  logger,
}) => {
  let seen: Seen | null = null;
  let movedAt = Number.NEGATIVE_INFINITY;
  let head: number | null = null;
  let pending = false;
  // While the ledger's mark could not be read, the generation stays where it is: moving it could
  // carry a copy restored while the app was stopped past the mark before it is compared.
  let unmarked = marks !== null;
  let witness: WatchedEvent | null = null;
  let checking: Promise<Restored | null> | null = null;
  // The count of a restore counted in place that `start` found, until the start went through.
  let foundAtStart = 0;
  // The count of the declaration this instance made or finished, until the restore is handled.
  let declaring = 0;
  // Whether this instance counted a restore, found or declared, that `settled` has not taken.
  let handling = false;
  // Activity of a caller that joined a check under way, for the next one.
  let joinedActive = false;
  // The highest generation whose mark could not be raised, raised again on the next check.
  let unraised = 0;
  // The highest count of restores the ledger told or took from this instance, and the highest it
  // could not take, raised again on the next check.
  let countMark = 0;
  let uncounted = 0;
  let uncountedAt = 0;
  // The counts this instance raised before its judgment, which its reads may not show then.
  let ownCounts: ForgetLedgerMark[] = [];
  // Whether a mark that could not be read was said, until it can be again.
  let unreadableSaid = false;
  // On a ledger whose reads lag, a mark raised before this instance started may show only that
  // long after it. The start raises the generation it read, at its time: once the reads show every
  // mark raised before, a value raised before a lower one tells a restore however far the
  // generation moved since, and until then only the marks raised since are compared.
  const delayMs = marks?.visibilityDelayMs ?? 0;
  const lagging = delayMs > 0;
  let startedAt: number | null = null;
  let judged = !lagging;
  // The generation the start read, until the ledger takes it: the generation stays where it is
  // meanwhile, so a look compares the database as the start found it.
  let reading: Seen | null = null;
  // When the highest value the ledger did not take was raised, as it is raised again.
  let unraisedAt = 0;
  // The marks the last read showed, and the counts of restores.
  let shown: readonly ForgetLedgerMark[] = [];
  let shownCounts: readonly ForgetLedgerMark[] = [];
  // Before when the start compared every mark raised with the database, which its reading, once
  // the ledger takes it, holds at least: what is pruned then.
  let comparedBefore: number | null = null;
  // When each mark was last pruned: at most once a delay, so a raise costs one write.
  const prunedAt = new Map<string, number>();
  // On a ledger whose reads show every write, the latest recount this instance read or made: a
  // count raised by then is compared no more, so a check reads the recounts only once a count
  // since meets one before it.
  let recountedThrough = Number.NEGATIVE_INFINITY;

  const eventAt = async (position: number): Promise<WatchedEvent | null> => {
    if (position === 0) return null;
    const [event] = await events.readAll({ afterPosition: position - 1, limit: 1 });
    return event === undefined ? null : { id: event.id, position: event.position };
  };

  // The event this instance watches stays where it was, or another took its place.
  const witnessGone = async (): Promise<boolean> => {
    if (witness === null) return false;
    return (await eventAt(witness.position))?.id !== witness.id;
  };

  const watchHead = async (last: number): Promise<void> => {
    if (witness?.position === last) return;
    witness = await eventAt(last);
  };

  const raiseAt = (name: string, value: number, at: number): Promise<void> =>
    (marks as NonNullable<typeof marks>).raiseMark(name, { value, raisedAt: iso(at) });

  // Lets go of what no later look compares; a ledger that keeps the highest value alone has
  // nothing to let go.
  const pruneBefore = async (names: readonly string[], at: number): Promise<void> => {
    const prune = (marks as NonNullable<typeof marks>).pruneMarks;
    if (prune === undefined) return;
    try {
      for (const name of names) {
        await prune.call(marks, name, iso(at));
        prunedAt.set(name, clock.now().getTime());
      }
    } catch (error) {
      logger.error("the forget ledger's marks could not be pruned", { error });
    }
  };

  // Once judged, at most once a delay: what a read lists stays within the values raised in the
  // last few delays, however often they are raised. A ledger whose reads show every write keeps
  // every count, one a restore, which tells two restores counted with one number apart, and lets
  // the generation's values go, of which it compares the highest alone.
  const pruneDue = async (name: string, at: number): Promise<void> => {
    if (!judged || (!lagging && name !== RESTORE_MARK)) return;
    const every = lagging ? delayMs : MARK_PRUNED_EVERY_MS;
    if (clock.now().getTime() - (prunedAt.get(name) ?? Number.NEGATIVE_INFINITY) < every) return;
    await pruneBefore([name], lagging ? at - delayMs : at);
  };

  // Until the marks raised before this instance started are judged, a ledger whose reads lag
  // compares only the ones raised since with the database.
  const compared = (points: readonly ForgetLedgerMark[]): readonly ForgetLedgerMark[] =>
    judged ? points : since(points, startedAt as number);
  const comparable = (points: readonly ForgetLedgerMark[]): number => highestOf(compared(points));
  // What is compared of the generation's mark.
  const kept = (points: readonly ForgetLedgerMark[]): readonly ForgetLedgerMark[] =>
    lagging ? points : firstOfHighest(points);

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
    if (!judged && !ownCounts.some((own) => own.value === value && timeOf(own) === at)) {
      ownCounts.push({ value, raisedAt: iso(at) });
    }
    try {
      await raiseAt(RESTORE_COUNT_MARK, value, at);
      if (value >= uncounted) uncounted = 0;
    } catch (error) {
      if (value > uncounted) uncountedAt = at;
      uncounted = Math.max(uncounted, value);
      logger.error("the forget ledger's count of restores could not be raised", { error });
      return;
    }
    await pruneDue(RESTORE_COUNT_MARK, at);
  };

  // A restore this instance counted, or took, tells every mark raised and every entry written
  // before it: what a look compares with the database starts after it. The instances' clocks agree
  // to within the time a restart takes. What this instance read takes it too: changed under it, it
  // tells another instance's count.
  const cover = async (): Promise<number> => {
    await advance(RESTORE_COVERED, clock.now().getTime());
    const covered = await checkpoints.get(RESTORE_COVERED);
    if (seen !== null) seen = { ...seen, covered };
    return covered;
  };

  // Counts the restore unless another instance did first, past every restore the ledger counted,
  // and moves the generation past `floor`, so the copy's own value never reads as current again.
  const count = async (stored: Seen, past: number, floor: number): Promise<Restored> => {
    const counted = Math.max(past, countMark) + 1;
    const first = await checkpoints.compareAndSet(RESTORES_FOUND, stored.restores, counted);
    const restores = first ? counted : await checkpoints.get(RESTORES_FOUND);
    // Raised at the time the count is covered by: once more at another time, it would read as
    // another restore. On a ledger whose reads show every write, an instance that joins the count
    // raises it again at that time, once the first covered it, so a first whose raise failed
    // before it stopped leaves it there all the same.
    if (first) await raiseCount(restores, await cover());
    else if (!lagging) {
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
    if (seen !== null) seen = { ...seen, restores: await checkpoints.get(RESTORES_FOUND) };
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
      highestOf(since(compared(kept(await marks.readMark(RESTORE_MARK))), stored.covered));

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
    // Past every mark, judged or not: moving further than needed counts nothing.
    const generation = Math.max(floor, highestOf(points)) + 1;
    try {
      await raiseAt(RESTORE_MARK, generation, clock.now().getTime());
    } catch (error) {
      if (!isFenceError(error)) throw error;
    }
    return generation;
  };

  // Counts the declaration of `target` unless the database counted it already, and moves the
  // generation past the mark.
  const finish = async (stored: Seen, target: number, raised?: number): Promise<Declared> => {
    const generation = raised ?? (await raiseFirst(stored));
    await checkpoints.compareAndSet(RESTORES_FOUND, stored.restores, target);
    await cover();
    const countedAt = await checkpoints.get(RESTORE_DECLARING_AT);
    await raiseHeld(target, countedAt > 0 ? countedAt : undefined);
    await advance(RESTORE_GENERATION, generation);
    seen = await read();
    movedAt = Number.NEGATIVE_INFINITY;
    witness = null;
    head = await events.lastPosition();
    await watchHead(head);
    declaring = target;
    handling = true;
    return { first: true, counted: true };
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
    // Once judged, a value raised supersedes every lower one raised before it; of those older than
    // a read may lag, the highest stays, which a start reads at once.
    await pruneDue(RESTORE_MARK, at);
  };

  const raiseReading = async (): Promise<void> => {
    try {
      await raiseAt(RESTORE_MARK, (reading as Seen).generation, startedAt as number);
      reading = null;
    } catch (error) {
      logger.error("the forget ledger's mark could not be raised", { error });
      return;
    }
    // Every value raised a delay before the start showed to it, and told no restore, or one it
    // counted: none is above the reading, which a value raised after it lower than one of them is
    // below too. However short-lived each instance, the marks stay within the last delays.
    if (comparedBefore !== null) await pruneBefore([RESTORE_MARK], comparedBefore);
    comparedBefore = null;
  };

  // Of the marks raised since the latest restore counted, what tells a restore nobody counted: a
  // value above the generation the database holds, or one raised before a lower one. Resolves the
  // highest, which the count moves the generation past.
  const unexplained = async (stored: Seen): Promise<number | null> => {
    const raised = since(shown, stored.covered);
    if (highestOf(raised) > stored.generation || dropped(raised)) return highestOf(raised);
    return countLost(stored, await countedSinceCovered(stored)) ? highestOf(raised) : null;
  };

  // The highest count of restores the ledger shows raised since the latest restore the database
  // counted, a recount's aside: a value it raised to the count the database then held, which a
  // copy taken before holds less of though it lacks no restore.
  const countedSinceCovered = async (stored: Seen): Promise<number> => {
    const counts = since(shownCounts, stored.covered);
    if (highestOf(counts) <= stored.restores) return highestOf(counts);
    const recounted = await (marks as NonNullable<typeof marks>).readMark(RESTORE_RECOUNTED_MARK);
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

  // Counts what the marks tell, past every restore this instance knows of, and raises the
  // generation the count moved to.
  const countTold = async (stored: Seen, evidence: number): Promise<Restored> => {
    const past = Math.max(stored.restores, (seen as Seen).restores, declaring);
    const restored = await count(stored, past, evidence);
    await raise((seen as Seen).generation);
    return restored;
  };

  // Counted as found at start, from what the reads show already.
  const atOnce = async (stored: Seen): Promise<Restored | null> => {
    const evidence = await unexplained(stored);
    return evidence === null ? null : countTold(stored, evidence);
  };

  // Once the reads show every mark raised before this instance started, they are compared with the
  // database, the start's reading among them; then the generation goes past every one, counting
  // nothing more.
  const judge = async (stored: Seen): Promise<Restored | null> => {
    const evidence = await unexplained(stored);
    if (evidence !== null) return countTold(stored, evidence);
    const highest = highestOf(shown);
    if (stored.generation < highest) {
      await advance(RESTORE_GENERATION, highest + 1);
      await raise(highest + 1);
    }
    judged = true;
    await recount();
    ownCounts = [];
    await pruneBefore(
      [RESTORE_MARK, RESTORE_COUNT_MARK, RESTORE_RECOUNTED_MARK],
      startedAt as number,
    );
    return null;
  };

  // A restore counted while the reads did not show one counted a moment before took the same
  // value: each value counted again since the last recount is a restore more, which the database's
  // count goes past. Every count raised before it shows by now, or is this instance's own.
  // A recount counts no restore: the database stands where handling the last one left it.
  const recountTo = async (target: number): Promise<void> => {
    const before = await checkpoints.get(RESTORES_FOUND);
    if (target <= before) return;
    await advance(RESTORES_FOUND, target);
    // Its own move: changed under it, the count would tell another instance's.
    if (seen !== null) seen = { ...seen, restores: await checkpoints.get(RESTORES_FOUND) };
    const last = await events.lastPosition();
    await checkpoints.compareAndSet(
      RESTORE_HANDLED,
      await handledMark(before, last),
      await handledMark(await checkpoints.get(RESTORES_FOUND), last),
    );
  };

  const recount = async (): Promise<void> => {
    const ledger = marks as NonNullable<typeof marks>;
    const [counted, recounted] = await Promise.all([
      ledger.readMark(RESTORE_COUNT_MARK),
      ledger.readMark(RESTORE_RECOUNTED_MARK),
    ]);
    const counts = [
      ...counted,
      ...ownCounts.filter(
        (own) =>
          !counted.some(({ value, raisedAt }) => value === own.value && raisedAt === own.raisedAt),
      ),
    ].sort((a, b) => timeOf(a) - timeOf(b));
    const since = Math.max(...recounted.map(timeOf), Number.NEGATIVE_INFINITY);
    recountedThrough = Math.max(recountedThrough, since);
    const again = countedAgain(counts, since);
    // A copy taken before the last recount holds the count it corrected, which it moves to again.
    const target = again === 0 ? highestOf(recounted) : highestOf(counts) + again;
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
      const [points, counted] = await Promise.all([
        marks.readMark(RESTORE_MARK),
        marks.readMark(RESTORE_COUNT_MARK),
      ]);
      countMark = Math.max(countMark, highestOf(counted));
      unmarked = false;
      unreadableSaid = false;
      shown = kept(points);
      shownCounts = counted;
      return comparable(points);
    } catch (error) {
      if (!unreadableSaid) logger.error("the forget ledger's mark could not be read", { error });
      unreadableSaid = true;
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
    // Elsewhere than on a ledger whose reads lag, where `unexplained` compares them, the counts
    // raised since the latest restore the database counted: one raised before is what that
    // restore, or a count that took a number already counted, left behind.
    if (
      stored.generation >= mark &&
      (lagging || !countLost(stored, await countedSinceCovered(stored)))
    ) {
      return null;
    }
    const restored = await count(stored, Math.max(stored.restores, past), mark);
    await raise(seen?.generation ?? mark);
    return restored;
  };

  // A mark above the database raised by the time of the latest restore it counted, which a count
  // made while the mark could not be read, or before a raise given up for its timeout landed, did
  // not move past: what that restore left behind, which tells no other, a count's own raise never
  // being above it. The generation goes past it, counting nothing, unless the database holds fewer
  // restores than the ledger counted.
  const leftBehind = async (stored: Seen, mark: number): Promise<boolean> => {
    const above = compared(shown).filter(({ value }) => value > stored.generation);
    if (above.length === 0 || above.some((point) => timeOf(point) > stored.covered)) return false;
    if (!lagging && countLost(stored, await countedSinceCovered(stored))) return false;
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

  const check = async (now: Date, active: boolean): Promise<Restored | null> => {
    const at = now.getTime();
    const joined = joinedActive;
    joinedActive = false;
    const mark = await markNow();
    const [initial, last, gone] = await Promise.all([read(), events.lastPosition(), witnessGone()]);
    let stored = initial;
    pending ||= active || joined || (head !== null && last !== head);
    head = last;
    // What the database reached stays what it reached: raised late, the mark still tells a copy
    // from before.
    if (unraised > 0) await raise(unraised, unraisedAt);
    if (reading !== null) await raiseReading();
    if (uncounted > 0) await raiseCount(uncounted, uncountedAt);
    // Every mark raised before this instance started shows by now.
    if (!judged && mark !== null && at >= (startedAt as number) + delayMs) {
      const found = await judge(stored);
      if (found !== null) {
        witness = null;
        await watchHead(last);
        return found;
      }
      // As the judgment left it, moved past every mark raised before and counting what it learnt.
      stored = await read();
    } else if (judged && lagging && mark !== null) {
      // A value raised before a lower one since: the database went back and the look that read it
      // counted nothing.
      const evidence = await unexplained(stored);
      if (evidence !== null) {
        const restored = await countTold(stored, evidence);
        witness = null;
        await watchHead(last);
        return restored;
      }
    }
    // Behind the mark, whatever this instance read: a copy from before what an instance, a stop or
    // a count told the ledger of, though another restore was counted since this instance read.
    // What this instance read is compared below with the database as it stood before.
    const left = mark !== null && (await leftBehind(stored, mark));
    if (mark !== null && !left) {
      const behind = await compareWithMark(stored, Math.max(declaring, seen?.restores ?? 0), mark);
      if (behind !== null) {
        witness = null;
        await watchHead(last);
        return behind;
      }
    }
    // On a ledger whose reads lag, fewer restores than it read, counted at the time it read: the
    // same count, before a recount corrected it, which a copy taken before that brings back.
    if (
      lagging &&
      seen !== null &&
      stored.covered > 0 &&
      stored.covered === seen.covered &&
      stored.restores < seen.restores
    ) {
      await recountTo(seen.restores);
      stored = { ...stored, restores: await checkpoints.get(RESTORES_FOUND) };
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
    // Two counts with one number, or one below an earlier count, on a ledger whose reads show every
    // write: an instance counted while the ledger could not say the latest count, a restore more.
    if (
      !lagging &&
      restored === null &&
      mark !== null &&
      countedAgain(shownCounts, recountedThrough) > 0
    ) {
      await recount();
      current = await read();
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
    if (
      pending &&
      !othersCount &&
      !unmarked &&
      reading === null &&
      at - movedAt >= GENERATION_INTERVAL_MS
    ) {
      // The move past a mark left behind is this check's move: a copy taken before holds less.
      if (left) {
        movedAt = at;
        pending = false;
      } else await move(current, at);
    }
    return restored;
  };

  const logged =
    (what: string) =>
    (error: unknown): null => {
      logger.error(what, { error });
      return null;
    };

  const shared = (now: Date, active: boolean): Promise<Restored | null> => {
    if (checking !== null) {
      joinedActive ||= active;
      return checking;
    }
    checking = check(now, active)
      .catch(logged("the database could not be checked for a restore"))
      .finally(() => {
        checking = null;
      });
    return checking;
  };

  // On a ledger whose reads lag, a mark raised before this instance started may tell a copy of the
  // very moment the last restore was handled from a declaration made again, and show only a delay
  // after the start: waits until it does, and looks. Resolves the restore the marks tell, or `null`
  // once every mark is judged; rejects when the look could not judge them, counting nothing.
  const judgedLate = async (): Promise<Restored | null> => {
    const left = (startedAt ?? Number.NEGATIVE_INFINITY) + delayMs - clock.now().getTime();
    if (left > 0) await new Promise<void>((resolve) => clock.after(left, resolve));
    const told = await shared(clock.now(), false);
    if (told === null && !judged) {
      // The ledger's own error, when it is what the look could not read.
      await (marks as NonNullable<typeof marks>).readMark(RESTORE_MARK);
      throw new Error("the database could not be compared with the forget ledger's marks");
    }
    return told;
  };

  return {
    start: async () => {
      try {
        startedAt = clock.now().getTime();
        const mark = await markNow();
        const stored = await read();
        head = await events.lastPosition();
        await watchHead(head);
        seen = stored;
        const declared = await checkpoints.get(RESTORE_DECLARING);
        if (declared > 0 && declared >= stored.restores) {
          // A declaration that did not finish, of a restore counted once whoever finishes it.
          if (marks === null || (mark !== null && stored.generation >= mark)) {
            await finish(stored, declared);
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

        // A mark that cannot be read is compared on a later check.
        const restored =
          (mark === null
            ? null
            : lagging
              ? await atOnce(stored)
              : (await leftBehind(stored, mark))
                ? null
                : await compareWithMark(stored, declaring, mark)) ??
          (foundAtStart > 0 ? { first: true } : null);
        // Counted in place before this start: what the reconciliation reads next was written before.
        if (foundAtStart > 0) await cover();
        // A mark only goes up: past a restore it is already higher. On a ledger whose reads lag,
        // what the start read is raised at its time, whatever the start counted.
        if (lagging) {
          reading = stored;
          if (mark !== null) comparedBefore = startedAt - delayMs;
          await raiseReading();
        } else if (mark !== null) await raise(stored.generation);
        return restored;
      } catch (error) {
        logged("the database could not be compared with the forget ledger's mark")(error);
        // A restore it found or counted before the failure is handled all the same; the mark is
        // compared on a later check.
        return handling ? { first: true } : null;
      }
    },
    settled: async () => {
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
        if (seen !== null && !unmarked && reading === null && last !== head) {
          await move(seen, movedAt);
        }
        head = last;
        await watchHead(last);
        await recordHandled();
      } catch (error) {
        logger.error("the restore handled could not be taken", { error });
      }
      foundAtStart = 0;
      declaring = 0;
      handling = false;
    },
    check: (now, { active = false } = {}) => shared(now, active),
    declare: async ({ reconciled = false, again = false, past = 0 } = {}) => {
      for (;;) {
        const stored = await read();
        const declared = await checkpoints.get(RESTORE_DECLARING);
        const pending = declared > 0 && declared >= stored.restores;
        if (pending && (await current(stored))) {
          return finish(stored, declared, await raiseFirst(stored, past));
        }
        // The restore this instance counted and has not settled: the one declared.
        if (handling) return { first: true, counted: true };
        if (reconciled) {
          // Another instance counted a restore since this one read: the one the entries tell.
          if (seen !== null && countedSince(stored, seen)) {
            seen = stored;
            return { first: false, counted: true };
          }
        } else if (!again && (await standsWhereHandled(stored))) {
          if (judged) return { first: true, counted: false };
          const found = await judgedLate();
          if (found !== null) return { first: found.first, counted: true, found };
          continue;
        }
        const generation = await raiseFirst(stored, past);
        // Past a declaration a copy brought back, and every restore the ledger counted, too.
        const target = Math.max(stored.restores, declared, seen?.restores ?? 0, countMark) + 1;
        // The generation first, so a declaration the row tells is never behind the mark it raised.
        await advance(RESTORE_GENERATION, generation);
        // Another declaration under way took the row first: this one finishes it.
        if (!(await checkpoints.compareAndSet(RESTORE_DECLARING, declared, target))) continue;
        await checkpoints.compareAndSet(
          RESTORE_DECLARING_AT,
          await checkpoints.get(RESTORE_DECLARING_AT),
          clock.now().getTime(),
        );
        return finish(stored, target, generation);
      }
    },
    flush: async () => {
      if (seen === null) return;
      try {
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
        if (mark === null && marks !== null) return;
        if (mark !== null && (await leftBehind(stored, mark))) return;
        // Behind a mark this instance never compared: moved, it could pass it, and the next look
        // would find nothing.
        if (mark !== null && stored.generation < mark) return;
        // Not moved before the ledger took what the start read: the next look compares it.
        // Another instance counted since this one read: what it read is behind that count, and
        // raised, would read as the database holding more than it does.
        const from = counted ? stored : seen;
        if (reading === null && (pending || (head !== null && last !== head))) {
          await move(from, Number.NEGATIVE_INFINITY);
        } else await raise(from.generation);
      } catch (error) {
        logger.error("the database could not be checked for a restore", { error });
      }
    },
    found: () => checkpoints.get(RESTORES_FOUND),
    reached: async () => {
      const [generation, position] = await Promise.all([
        checkpoints.get(RESTORE_GENERATION),
        events.lastPosition(),
      ]);
      if (marks !== null) await raiseAt(RESTORE_MARK, generation, clock.now().getTime());
      return { generation, position };
    },
    saw: (event) => {
      if (witness === null || event.position > witness.position) {
        witness = { id: event.id, position: event.position };
      }
    },
  };
};
