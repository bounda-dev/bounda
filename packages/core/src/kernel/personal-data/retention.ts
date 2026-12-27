import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { Hold } from "../../adapter/storage/hold.ts";
import { isReleasedBy } from "../../adapter/storage/hold.ts";
import type {
  PersonActivity,
  PersonStore,
  StoredPerson,
} from "../../adapter/storage/person-store.ts";
import type { DueKey, PersonalKeyStore } from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Retention } from "../../contracts/duration.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import type { Subscriber } from "../dispatch/delivery.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { createLease } from "../shared/lease.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import { type Keeping, keepingOf } from "./accepted-declaration.ts";
import type { RecordAccess } from "./access.ts";
import { isActivity } from "./activity.ts";
import {
  formatRetention,
  isDefaultCategory,
  type PersonalCategories,
  type PersonalCategory,
} from "./categories.ts";
import {
  type ForgetScope,
  forgettingDetail,
  forgetWithin,
  logForgotten,
  STALE_INTENTION,
} from "./forget.ts";
import { createPause, holdAfter } from "./hold.ts";
import type { ForgetIntentions } from "./intention.ts";
import { NEVER_DUE, type RetentionDueFunction } from "./reconciliation.ts";
import { covers } from "./refusal.ts";
import { transactRetrying } from "./transact.ts";

export const RETENTION_SUBSCRIBER: "retention" = "retention";

// How many persons, and how many keys of each category, a pass of the worker forgets at most.
export const RETENTION_SWEEP_LIMIT = 50;

/**
 * The checkpoint row of the lease the sweep runs under: one instance forgets at a time.
 */
export const RETENTION_LEASE = "personal-data:retention:lease";

/**
 * Where one retention stands: the app's, of persons as a whole, under the default category, or a
 * declared category's, of its keys. How many are idle past it now, held ones included, and when
 * the next one comes due.
 */
export interface CategoryRetentionStatus {
  readonly category: string;
  /**
   * As `bounda.personal-data.ts` writes it, `"30d"` or `"6y"`: a shorter one than the database
   * accepted destroys nothing before the accepted one does, until `acceptPersonalDataChanges`.
   */
  readonly retention: string;
  readonly due: number;
  readonly nextDueAt: string | null;
}

/**
 * Where the retention stands: each retention set, and how many keys a forgetting kept that no
 * erasure exemption keeps any more, which the sweep destroys at once.
 */
export interface RetentionStatus {
  readonly categories: readonly CategoryRetentionStatus[];
  readonly keptBeyond: number;
}

// Asked only of the runtime's own events, once `isActivity` said no.
const isForget = (event: StoredEvent): boolean => event.type === PERSONAL_DATA_FORGOTTEN_EVENT;

// A forgetting of the person as a whole, as every one recorded before categories was; one of some
// categories leaves the row as it was.
const isWholeForget = (event: StoredEvent): boolean =>
  isForget(event) && (event.payload as PersonalDataForgottenPayload).whole !== false;

// What a `PersonalDataForgotten` says of its person; their last activity stays as it was.
const forgettingOf = (event: StoredEvent & { readonly person: string }): PersonActivity => ({
  person: event.person,
  position: event.position,
  forgottenAt: event.timestamp,
});

// Whether no event past the checkpoint changes what the record says: a forgetting changes a
// person's, and leaves every key it does not destroy as it was.
const rowIsCurrent = async (
  eventStore: EventStore,
  person: string,
  through: number,
  batchSize: number,
  changes: (event: StoredEvent) => boolean = (event) => isActivity(event) || isForget(event),
): Promise<boolean> => {
  for (let after = through; ; ) {
    const events = await eventStore.readByPerson({
      person,
      afterPosition: after,
      limit: batchSize,
    });
    if (events.some(changes)) return false;
    const last = events[batchSize - 1];
    if (last === undefined) return true;
    after = last.position;
  }
};

const isIdle = (row: StoredPerson | null): row is StoredPerson =>
  row !== null && row.restrictedSince === null && row.forgottenAt === null;

export interface RetentionDueArgs {
  readonly categories: PersonalCategories;
  readonly batchSize: number;
}

export interface RetentionDueOfFunction {
  (args: RetentionDueArgs): RetentionDueFunction;
}

const isPast = (
  keeping: Keeping,
  category: string,
  lastActiveAt: string | null,
  now: Date,
): boolean =>
  lastActiveAt !== null && keeping.endOf(category, Date.parse(lastActiveAt)) <= now.getTime();

/**
 * Whether the retention would forget at `now` the person as a whole, past the app's retention, or
 * each of the keys given, past its category's, as a sweep decides it in the transaction that
 * forgets them.
 */
export const retentionDueOf: RetentionDueOfFunction =
  ({ categories, batchSize }) =>
  async (stores, personId, now, keys, asked) => {
    const keeping = await keepingOf(stores, categories, asked);
    const isDue = async (): Promise<boolean> => {
      if (keys === null) {
        const row = await stores.persons.get(personId);
        return isIdle(row) && isPast(keeping, categories.default.name, row.lastActiveAt, now);
      }
      const restrictions = await stores.persons.restrictions(personId);
      return keys.every(
        ({ category, lastActiveAt }) =>
          !covers(restrictions, category) && isPast(keeping, category, lastActiveAt, now),
      );
    };
    if (!(await isDue())) return false;
    // One a forgetting kept follows no activity since.
    if (keys?.every(({ retainedSince }) => retainedSince !== null)) return true;
    // How far the retention subscriber's records reach, read on the stores given as the rest is: in
    // a transaction, a read of its database made outside it would wait for the transaction.
    const through = await stores.checkpointStore.get(RETENTION_SUBSCRIBER);
    return rowIsCurrent(
      stores.eventStore,
      personId,
      through,
      batchSize,
      keys === null ? undefined : isActivity,
    );
  };

export interface AppRetentionDueFunction {
  (args: RetentionDueArgs): RetentionDueFunction;
}

// What a forgetting the retention made is committed again under: never due for an app that forgets
// nobody for inactivity.
export const appRetentionDue: AppRetentionDueFunction = (args) =>
  retains(args.categories) ? retentionDueOf(args) : NEVER_DUE;

export interface CreateRetentionSubscriberArgs {
  readonly persons: PersonStore;
  readonly keys: Pick<PersonalKeyStore, "touch">;
}

export interface CreateRetentionSubscriberFunction {
  (args: CreateRetentionSubscriberArgs): Subscriber;
}

/**
 * Follows the global stream from its first event and records, per person an event names, their
 * last activity, an event of the app's aggregates, on their row and on each of their keys in
 * force, and their last forgetting as a whole, which activity after it clears; the runtime's
 * other events on `bounda:<personId>` change nothing. One write per person and batch, which the
 * stores ignore for a batch they recorded already, so a batch delivered twice, or from the start
 * again, leaves the same rows.
 */
export const createRetentionSubscriber: CreateRetentionSubscriberFunction = ({
  persons,
  keys,
}) => ({
  name: RETENTION_SUBSCRIBER,
  kind: "retention",
  // What `rowIsCurrent` looks for past the checkpoint, so a checkpoint at rest never holds back
  // the retention of a person.
  handles: (event) => event.person !== null && (isActivity(event) || isForget(event)),
  process: async (events) => {
    const recorded = new Map<string, PersonActivity>();
    for (const event of events) {
      const { person } = event;
      if (person === null) continue;
      const known = recorded.get(person);
      if (isActivity(event)) {
        recorded.set(person, {
          person,
          position: event.position,
          lastActiveAt: event.timestamp,
          forgottenAt: null,
        });
      } else if (isWholeForget(event)) {
        recorded.set(person, { ...known, ...forgettingOf({ ...event, person }) });
      }
    }
    for (const activity of recorded.values()) {
      await persons.record(activity);
      if (activity.lastActiveAt !== undefined) {
        await keys.touch(activity.person, activity.lastActiveAt);
      }
    }
    return events.length;
  },
});

export interface RetentionSweep {
  /**
   * Forgets, with `reason: "retention"`, up to `RETENTION_SWEEP_LIMIT` persons idle past the app's
   * retention at `now` and not held, as a whole, as many keys of each declared category idle past
   * that category's retention, and as many keys a forgetting kept that no erasure exemption keeps
   * any more, and resolves to how many forgettings it made. Never rejects:
   * a person or a key it could not forget is logged and held, longer after each failure.
   */
  sweep(now: Date): Promise<number>;
  /**
   * When the next person or key the retention may forget becomes due, a held one not before its
   * hold ends; `null` when there is none.
   */
  nextDueAt(): Promise<Date | null>;
  status(): Promise<RetentionStatus>;
  /**
   * Gives the lease back when this instance holds it. Never rejects.
   */
  release(): Promise<void>;
  /**
   * After the database went back to a copy: forgets what this instance knew of the sweep, and,
   * when `first`, clears the holds of the persons the copy brought back. Never rejects.
   */
  restored(first: boolean): Promise<void>;
}

export interface CreateRetentionSweepArgs {
  readonly storage: Storage;
  readonly intentions: ForgetIntentions;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly batchSize: number;
  /**
   * Called with each person a forgetting covered, once it is committed.
   */
  readonly forgotten?: (personId: string) => void;
  /**
   * Where each forgetting is recorded; nowhere without it, as in a test of the sweep alone.
   */
  readonly recordAccess?: RecordAccess;
  /**
   * Rejects while what the database accepted of the declaration may be out of date: the sweep
   * then waits.
   */
  readonly declarationCurrent?: () => Promise<void>;
}

export interface CreateRetentionSweepFunction {
  (args: CreateRetentionSweepArgs): RetentionSweep;
}

type Outcome = "forgotten" | "skipped" | "undone";

// What `listIdle` and `listRetained` say of what they list, which their types leave open.
type IdlePerson = StoredPerson & { readonly lastActiveAt: string };
type RetainedKey = DueKey & { readonly retainedSince: string };

// Where a forgetting is checked: on the store before its intention, and again in its transaction.
type CheckedStores = Pick<
  StorageTransaction,
  "persons" | "personalKeys" | "eventStore" | "acceptedDeclaration"
>;

interface Swept {
  readonly forgotten: number;
  readonly kept: boolean;
  // Another instance took the lease: the pass ends.
  readonly lost: boolean;
}

// What a list of things to forget is read through: persons idle past the app's retention, or the
// keys of one category idle past its own.
interface Sweepable<Due> {
  // The latest last activity due at `at`; every one is when omitted, and none ever when `null`.
  activeBefore(at: number): Date | undefined | null;
  // When one listed comes due.
  deadlineOf(due: Due): number;
  list(args: {
    readonly activeBefore?: Date | undefined;
    readonly releasedBy?: Date | undefined;
    readonly limit: number;
  }): Promise<readonly Due[]>;
  // How many `list` lists with `activeBefore`, whatever their holds.
  count(activeBefore: Date | undefined): Promise<number>;
  nextHoldEnd(after: Date): Promise<Date | null>;
  holdOf(due: Due): Hold | null;
  // Resolves `undone` for one whose record is behind, left for a later pass, and `skipped` for
  // one restricted, or forgotten by another instance, since the list was read.
  forget(due: Due, through: number): Promise<Outcome>;
  hold(due: Due, hold: Hold): Promise<void>;
  // For the log.
  describe(due: Due): Readonly<Record<string, unknown>>;
}

interface Runner {
  sweep(now: Date, through: () => Promise<number>): Promise<Swept>;
  nextDue(now: Date): Promise<number>;
  // For a retention of the app or a category; the keys kept beyond an erasure exemption have none.
  readonly status?: (now: Date) => Promise<CategoryRetentionStatus>;
}

/**
 * The records lag behind the stream by what the subscriber has not recorded yet, so a person, or
 * a key in force, is forgotten only when no event past its checkpoint names them as active or
 * forgotten already, read in the transaction that forgets them, with their restriction: a person
 * active a moment ago is not forgotten for an activity the record does not show yet, and of two
 * instances sweeping one person, the one whose append conflicts reads the other's forgetting on
 * its retry and stops. A key kept past a forgetting follows no activity, so it needs no such
 * check. `storage` is the store as written: the sweep reads no personal field.
 */
export const createRetentionSweep: CreateRetentionSweepFunction = ({
  storage,
  intentions,
  categories,
  recipients,
  ids,
  clock,
  logger,
  concurrencyRetries,
  batchSize,
  forgotten: onForgotten,
  recordAccess,
  declarationCurrent,
}) => {
  // Resolves `undone` for one whose record is behind, or who was given a key since the intention,
  // left for a later pass, and `skipped` for one restricted, or forgotten by another instance,
  // since the list was read. Both are decided once before the intention, so one plainly left
  // leaves none, and again in the transaction; an intention it then leaves is committed again
  // only if the retention would still forget it.
  const forgetting = async (
    personId: string,
    scope: ForgetScope,
    check: (stores: CheckedStores) => Promise<"go" | Exclude<Outcome, "forgotten">>,
    whole: boolean,
  ): Promise<Outcome> => {
    const before = await check(storage);
    if (before !== "go") return before;
    const intention = await intentions.intend({
      personId,
      reason: "retention",
      scope,
      keys: storage.personalKeys,
    });
    const correlationId = ids.next();
    const outcome = await transactRetrying({
      storage,
      concurrencyRetries,
      work: async (transaction) => {
        const checked = await check(transaction);
        if (checked !== "go") return checked;
        const outcome = await forgetWithin({
          transaction,
          ids,
          clock,
          personId,
          intention,
          context: { correlationId, causationId: correlationId, depth: 0 },
          categories,
          recipients,
          scope,
          batchSize,
        });
        if (outcome === STALE_INTENTION) return "undone";
        if ("held" in outcome) return "skipped";
        // Recorded here as the subscriber will record it, so the row leaves the idle list, its
        // hold with it, before any pass can take the person again; the subscriber's record of
        // the same event then changes nothing.
        if (whole) {
          await transaction.persons.record(forgettingOf({ ...outcome.event, person: personId }));
        }
        return outcome;
      },
    });
    if (typeof outcome === "string") return outcome;
    logForgotten(logger, outcome);
    onForgotten?.(personId);
    // Work of the runtime: a record the hook fails to take is logged, and the sweep goes on.
    await recordAccess?.({
      operation: "forget",
      detail: forgettingDetail(outcome.event, null),
      actor: undefined,
      persons: [],
      personCount: 1,
      outcome: "ok",
      error: undefined,
    }).catch(() => undefined);
    return "forgotten";
  };

  const activeBeforeIn = (keeping: Keeping, category: string, at: number): Date | null => {
    const start = keeping.startOf(category, at);
    return start === null ? null : new Date(start);
  };
  // Read again in the transaction, as code that keeps it for longer may have started since.
  const stillPast = async (
    stores: CheckedStores,
    category: string,
    lastActiveAt: string,
  ): Promise<boolean> =>
    isPast(await keepingOf(stores, categories), category, lastActiveAt, clock.now());

  const persons = (keeping: Keeping, category: string): Sweepable<IdlePerson> => ({
    activeBefore: (at) => activeBeforeIn(keeping, category, at),
    deadlineOf: ({ lastActiveAt }) => keeping.endOf(category, Date.parse(lastActiveAt)),
    list: (args) => storage.persons.listIdle(args) as Promise<readonly IdlePerson[]>,
    count: (activeBefore) => storage.persons.countIdle({ activeBefore }),
    nextHoldEnd: (after) => storage.persons.nextHoldEnd(after),
    holdOf: (person) => person.hold,
    forget: (person, through) =>
      forgetting(
        person.person,
        { kind: "whole" },
        async (transaction) => {
          if (
            !isIdle(await transaction.persons.get(person.person)) ||
            !(await stillPast(transaction, category, person.lastActiveAt))
          ) {
            return "skipped";
          }
          return (await rowIsCurrent(transaction.eventStore, person.person, through, batchSize))
            ? "go"
            : "undone";
        },
        true,
      ),
    hold: (person, hold) => storage.persons.hold(person.person, person.lastActiveAt, hold),
    describe: (person) => ({ personId: person.person }),
  });

  const keysOf = (keeping: Keeping, category: string) =>
    ({
      activeBefore: (at) => activeBeforeIn(keeping, category, at),
      deadlineOf: ({ lastActiveAt }) => keeping.endOf(category, Date.parse(lastActiveAt)),
      list: (args) => storage.personalKeys.listDue({ ...args, category }),
      count: (activeBefore) => storage.personalKeys.countDue({ category, activeBefore }),
      nextHoldEnd: (after) => storage.personalKeys.nextDueHoldEnd({ category, after }),
      holdOf: (due) => due.hold,
      forget: (due, through) =>
        forgetting(
          due.person,
          { kind: "keys", fingerprints: [due.fingerprint] },
          async (transaction) => {
            const [restrictions, key] = await Promise.all([
              transaction.persons.restrictions(due.person),
              transaction.personalKeys.find(due.person, due.fingerprint),
            ]);
            if (
              covers(restrictions, due.category) ||
              key?.lastActiveAt !== due.lastActiveAt ||
              !(await stillPast(transaction, category, due.lastActiveAt))
            ) {
              return "skipped";
            }
            if (key.retainedSince !== null) return "go";
            return (await rowIsCurrent(transaction.eventStore, due.person, through, batchSize))
              ? "go"
              : "undone";
          },
          false,
        ),
      hold: (due, hold) =>
        storage.personalKeys.holdDue(due.person, due.fingerprint, due.lastActiveAt, hold),
      describe: (due) => ({ personId: due.person, category: due.category }),
    }) satisfies Sweepable<DueKey>;

  // What a forgetting kept that no erasure exemption keeps any more, as a category whose changed
  // declaration was accepted or that the app no longer declares, goes at once; a category only
  // newer code declares, recorded since the start, waits for that code.
  const keptBeyond = (keeping: Keeping): Sweepable<RetainedKey> => {
    const spared = async (): Promise<readonly string[]> => [
      ...keeping.outliving,
      ...(await storage.personalKeys.recordedCategories()).filter((name) => categories.ahead(name)),
    ];
    return {
      activeBefore: () => undefined,
      deadlineOf: ({ retainedSince }) => Date.parse(retainedSince),
      list: async ({ releasedBy, limit }) =>
        storage.personalKeys.listRetained({ except: await spared(), releasedBy, limit }) as Promise<
          readonly RetainedKey[]
        >,
      count: async () => storage.personalKeys.countRetained({ except: await spared() }),
      nextHoldEnd: async (after) =>
        storage.personalKeys.nextRetainedHoldEnd({ except: await spared(), after }),
      holdOf: (due) => due.hold,
      forget: (due) =>
        forgetting(
          due.person,
          { kind: "keys", fingerprints: [due.fingerprint] },
          async (transaction) => {
            const [restrictions, key] = await Promise.all([
              transaction.persons.restrictions(due.person),
              transaction.personalKeys.find(due.person, due.fingerprint),
            ]);
            return covers(restrictions, due.category) ||
              key === null ||
              key.retainedSince === null ||
              (await keepingOf(transaction, categories)).keeps(key.category, "requested") ||
              categories.ahead(key.category)
              ? "skipped"
              : "go";
          },
          false,
        ),
      hold: (due, hold) =>
        storage.personalKeys.holdDue(due.person, due.fingerprint, due.lastActiveAt, hold),
      describe: (due) => ({ personId: due.person, category: due.category }),
    };
  };

  // When the store itself fails a pass, so no record can keep the wait, the sweep stops in this
  // instance for a while.
  const pause = createPause();
  const lease = createLease({
    checkpoints: storage.checkpointStore,
    row: RETENTION_LEASE,
    clock,
    logger,
  });

  // One left undone waits on its own record, so one whose forget keeps failing never holds the
  // others back, every instance skips it, and a host that wakes for `nextDueAt` never wakes for it
  // again at once.
  const hold = async <Due>(
    sweepable: Sweepable<Due>,
    due: Due,
    at: number,
    failed: boolean,
  ): Promise<boolean> => {
    try {
      await sweepable.hold(due, holdAfter({ held: sweepable.holdOf(due), at, failed }));
      return true;
    } catch (error) {
      logger.error("personal data past the retention could not be held", {
        ...sweepable.describe(due),
        error,
      });
      return false;
    }
  };

  // Resolves whether the store kept up: one it could not hold pauses the sweep.
  const attempt = async <Due>(
    sweepable: Sweepable<Due>,
    due: Due,
    at: number,
    through: number,
  ): Promise<{ readonly forgotten: boolean; readonly kept: boolean }> => {
    try {
      const outcome = await sweepable.forget(due, through);
      switch (outcome) {
        case "forgotten":
        case "skipped":
          return { forgotten: outcome === "forgotten", kept: true };
        case "undone":
          return { forgotten: false, kept: await hold(sweepable, due, at, false) };
      }
    } catch (error) {
      // Newer code forgets it, or keeps it: no attempt is spent waiting for that code.
      if (metNewerCode(error)) {
        logger.warn(
          "personal data past the retention waits for code that knows what newer code wrote",
          {
            ...sweepable.describe(due),
            error,
          },
        );
        return { forgotten: false, kept: await hold(sweepable, due, at, false) };
      }
      logger.error("personal data past the retention could not be forgotten", {
        ...sweepable.describe(due),
        error,
      });
      return { forgotten: false, kept: await hold(sweepable, due, at, true) };
    }
  };

  const sweepOne = async <Due>(
    sweepable: Sweepable<Due>,
    now: Date,
    through: () => Promise<number>,
  ): Promise<Swept> => {
    const at = now.getTime();
    const activeBefore = sweepable.activeBefore(at);
    if (activeBefore === null) return { forgotten: 0, kept: true, lost: false };
    const due = await sweepable.list({
      activeBefore,
      releasedBy: now,
      limit: RETENTION_SWEEP_LIMIT,
    });
    let forgotten = 0;
    let kept = true;
    for (const one of due) {
      // A lease that lapsed while this instance stalled was taken by another, which goes on.
      if (!(await lease.take(clock.now().getTime()))) return { forgotten, kept, lost: true };
      const outcome = await attempt(sweepable, one, at, await through());
      if (outcome.forgotten) forgotten += 1;
      kept &&= outcome.kept;
    }
    return { forgotten, kept, lost: false };
  };

  const runnerOf = <Due>(
    sweepable: Sweepable<Due>,
    category?: PersonalCategory & { readonly retention: Retention },
  ): Runner => ({
    sweep: (now, through) => sweepOne(sweepable, now, through),
    nextDue: (now) => nextDueOf(sweepable, now),
    ...(category === undefined
      ? {}
      : {
          status: async (now: Date) => {
            const activeBefore = sweepable.activeBefore(now.getTime());
            const [due, [first]] =
              activeBefore === null
                ? [0, []]
                : await Promise.all([sweepable.count(activeBefore), sweepable.list({ limit: 1 })]);
            return {
              category: category.name,
              retention: formatRetention(category.retention),
              due,
              nextDueAt:
                first === undefined ? null : new Date(sweepable.deadlineOf(first)).toISOString(),
            };
          },
        }),
  });

  // The default category's retention is the app's, which forgets persons as a whole. Read anew for
  // each pass, as another instance may accept a declaration, or start on one that keeps more.
  const runnersNow = async (): Promise<readonly Runner[]> => {
    const keeping = await keepingOf(storage, categories);
    return [
      ...categories.all.flatMap((category) => {
        const { name, retention } = category;
        if (retention === null) return [];
        return isDefaultCategory(category)
          ? [runnerOf(persons(keeping, name), { ...category, retention })]
          : [runnerOf(keysOf(keeping, name), { ...category, retention })];
      }),
      runnerOf(keptBeyond(keeping)),
    ];
  };

  const sweep = async (now: Date): Promise<number> => {
    const at = now.getTime();
    // While another instance holds the lease, its row is one read, the records a batch.
    if (at < lease.heldElsewhereUntil() && !(await lease.take(at))) return 0;
    let checkpoint: Promise<number> | undefined;
    const through = (): Promise<number> => {
      checkpoint ??= storage.checkpointStore.get(RETENTION_SUBSCRIBER);
      return checkpoint;
    };
    let forgotten = 0;
    let kept = true;
    for (const runner of await runnersNow()) {
      const swept = await runner.sweep(now, through);
      forgotten += swept.forgotten;
      kept &&= swept.kept;
      if (swept.lost) break;
    }
    pause.settle(now.getTime(), kept);
    return forgotten;
  };

  // Nothing comes due before the least recently active one's deadline, so while that one is not
  // held it alone answers. A held one comes due when both its deadline and its hold have passed;
  // the hold's end is named alone, so in the rare case of a retention lengthened since, a host
  // wakes once too early, finds the hold over, and from then on reads the deadline of those free.
  const nextDueOf = async <Due>(sweepable: Sweepable<Due>, now: Date): Promise<number> => {
    if (sweepable.activeBefore(now.getTime()) === null) return Number.POSITIVE_INFINITY;
    const deadlineOf = (due: Due | undefined): number =>
      due === undefined ? Number.POSITIVE_INFINITY : sweepable.deadlineOf(due);
    const [first] = await sweepable.list({ limit: 1 });
    if (first === undefined || isReleasedBy(sweepable.holdOf(first), now)) {
      return deadlineOf(first);
    }
    const [[free], heldUntil] = await Promise.all([
      sweepable.list({ releasedBy: now, limit: 1 }),
      sweepable.nextHoldEnd(now),
    ]);
    return Math.min(deadlineOf(free), heldUntil?.getTime() ?? Number.POSITIVE_INFINITY);
  };

  return {
    sweep: async (now) => {
      const at = now.getTime();
      if (pause.isPaused(at)) return 0;
      try {
        await declarationCurrent?.();
        return await sweep(now);
      } catch (error) {
        pause.pause(at);
        logger.error("personal data past the retention could not be listed", { error });
        return 0;
      }
    },
    nextDueAt: async () => {
      const now = clock.now();
      const runners = await runnersNow();
      const next = Math.min(...(await Promise.all(runners.map((runner) => runner.nextDue(now)))));
      return next === Number.POSITIVE_INFINITY
        ? null
        : new Date(pause.notBefore(Math.max(next, lease.heldElsewhereUntil())));
    },
    status: async () => {
      const now = clock.now();
      const [runners, keeping] = await Promise.all([runnersNow(), keepingOf(storage, categories)]);
      const [statuses, beyond] = await Promise.all([
        Promise.all(runners.flatMap(({ status }) => (status === undefined ? [] : [status(now)]))),
        keptBeyond(keeping).count(undefined),
      ]);
      return { categories: statuses, keptBeyond: beyond };
    },
    release: lease.release,
    restored: async (first) => {
      pause.resume();
      lease.reset();
      if (!first) return;
      await Promise.all([
        storage.persons.releaseHolds(),
        storage.personalKeys.releaseDueHolds(),
      ]).catch((error: unknown) => {
        logger.error("the holds of personal data past the retention could not be cleared", {
          error,
        });
      });
    },
  };
};

export interface RetainsFunction {
  (categories: PersonalCategories): boolean;
}

/**
 * Whether anything is forgotten for inactivity: the app's retention is set, or a category is
 * declared, since every declared category has a retention.
 */
export const retains: RetainsFunction = (categories) =>
  categories.all.some(({ retention }) => retention !== null);
