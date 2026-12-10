import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { type LooseDurationInput, parseDuration } from "../../contracts/duration.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { RestrictAccess, UnrestrictAccess } from "../../modules/audit.ts";
import {
  BOUNDA_AGGREGATE,
  type LiftedRestriction,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  type ProcessingRestrictedPayload,
} from "../../modules/bounda-events.ts";
import {
  type ProcessingRestriction,
  RESTRICTION_GROUNDS,
  type RestrictionGround,
  type RestrictOptions,
  type UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { RETRY_RESTRICTED_COMMAND, retryRestrictedKey } from "../command/pipeline.ts";
import { addressed } from "../recipients/addressing.ts";
import { actedBy, causedBy, startedBy } from "../shared/causation.ts";
import { appendSystemEvent } from "../system-events.ts";
import type { ChangeReport } from "./access.ts";
import {
  type CategoryNames,
  checkCategoryNames,
  type PersonalCategories,
  type PersonalCategory,
  pendsObjection,
  type StoredCategoryName,
} from "./categories.ts";
import type { ForgetIntentions } from "./intention.ts";
import { type RestrictionCell, restrictionCells } from "./restriction-cells.ts";
import {
  type AnnouncedLift,
  liftsAnnounced,
  names,
  scheduledLifts,
} from "./restriction-changes.ts";
import { checkPersonId, throughFreeze, transactRetrying } from "./transact.ts";

const LIFT_RESTRICTION_PREFIX = "lift-restriction:";

/**
 * The scheduler command type of the runtime's entry that lifts an announced restriction once its
 * notice has run. Not a user command: the worker runs it itself.
 */
export const LIFT_RESTRICTION_COMMAND: "bounda.LiftRestriction" = "bounda.LiftRestriction";

export interface LiftRestrictionKeyFunction {
  (personId: string, ground: RestrictionGround, category: string | null): string;
}

/**
 * The scheduler's dedupe key of that entry, one per person, ground and category, `null` for the
 * whole ground: of the lifts announced of one, the last to come due holds it, announcing another
 * adds one, and restricting again on the ground cancels them.
 */
export const liftRestrictionKey: LiftRestrictionKeyFunction = (personId, ground, category) =>
  `${LIFT_RESTRICTION_PREFIX}${JSON.stringify([personId, ground, category])}`;

/**
 * The payload of that entry.
 */
export interface LiftRestrictionPayload {
  readonly personId: string;
  readonly ground: RestrictionGround;
  readonly categories: readonly string[] | null;
  /**
   * The id of the event that announced it: the entry lifts what that announcement named.
   */
  readonly announcement: string;
}

export interface ProcessingRestrictionsOfFunction {
  (rows: readonly RestrictionCell[]): readonly ProcessingRestriction[];
}

/**
 * A person's restriction rows as the events and the export say them: one per ground, with the
 * categories it covers, `null` for the person as a whole, since its oldest row, as
 * `restrictionCells` reads them.
 */
export const processingRestrictionsOf: ProcessingRestrictionsOfFunction = (rows) => {
  const byGround = new Map<RestrictionGround, RestrictionCell[]>();
  for (const row of restrictionCells(rows))
    byGround.set(row.ground, [...(byGround.get(row.ground) ?? []), row]);
  return RESTRICTION_GROUNDS.flatMap((ground) => {
    const of = byGround.get(ground);
    if (of === undefined) return [];
    const since = of.map((row) => row.since).sort()[0] as string;
    const categories = of.some((row) => row.category === null)
      ? null
      : (of.map((row) => row.category as StoredCategoryName).sort() as StoredCategoryName[]);
    return [{ ground, categories, since }];
  });
};

// What the store's `restrict` leaves, as `restrictionCells` reads it, `null` when it would change
// nothing: the rows an intention is written for before the transaction reads them again.
const restricted = (
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
  since: string,
): readonly RestrictionCell[] | null => {
  const on = rows.filter((row) => row.ground === ground);
  if (on.some((row) => row.category === null)) return null;
  if (categories === null) {
    return [...rows.filter((row) => row.ground !== ground), { ground, category: null, since }];
  }
  const added = categories
    .filter((category) => !on.some((row) => row.category === category))
    .map((category) => ({ ground, category, since }));
  return added.length === 0 ? null : [...rows, ...added];
};

const matches =
  (ground: RestrictionGround | undefined, categories: readonly string[] | null) =>
  (row: RestrictionCell): boolean =>
    (ground === undefined || row.ground === ground) &&
    (categories === null || categories.some((category) => category === row.category));

const matchesAny =
  (grounds: readonly RestrictionGround[], categories: readonly string[] | null) =>
  (row: RestrictionCell): boolean =>
    grounds.some((ground) => matches(ground, categories)(row));

const sameAs = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface RestrictionArgsBase {
  readonly storage: Pick<Storage, "transact" | "persons" | "eventStore">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly personId: string;
  readonly actor?: string | undefined;
  /**
   * The categories the app has, which `categories` must name.
   */
  readonly categories: CategoryNames;
  /**
   * Where each change is recorded before it commits, as a forgetting is.
   */
  readonly intentions: Pick<ForgetIntentions, "record">;
  // The key a port goes by now, of any it had: the recipients told are addressed by it.
  readonly portOf: (port: string) => string;
}

export interface RestrictProcessingArgs extends RestrictionArgsBase {
  readonly categories: Pick<PersonalCategories, "of" | "declared">;
  readonly options: RestrictOptions;
  readonly report?: ChangeReport<NonNullable<RestrictAccess["detail"]>>;
}

export interface RestrictProcessingFunction {
  (args: RestrictProcessingArgs): Promise<StoredDispatch>;
}

export interface UnrestrictProcessingArgs extends RestrictionArgsBase {
  readonly options: UnrestrictOptions;
  readonly report?: ChangeReport<NonNullable<UnrestrictAccess["detail"]>>;
}

export interface UnrestrictProcessingFunction {
  (args: UnrestrictProcessingArgs): Promise<StoredDispatch>;
}

export interface LiftAnnouncedArgs extends Omit<RestrictionArgsBase, "categories" | "actor"> {
  readonly payload: LiftRestrictionPayload;
  /**
   * The context the lift was scheduled with: whoever announced it lifts it.
   */
  readonly context: CausationContext;
  readonly report?: ChangeReport<NonNullable<UnrestrictAccess["detail"]>>;
}

export interface LiftAnnouncedFunction {
  (args: LiftAnnouncedArgs): Promise<StoredDispatch>;
}

const checkGround = (ground: unknown, subject: string): RestrictionGround => {
  if (!RESTRICTION_GROUNDS.includes(ground as RestrictionGround)) {
    throw new ValidationError(`${subject} needs a ground of article 18(1)`, [
      {
        path: ["ground"],
        message: `Expected one of ${RESTRICTION_GROUNDS.map((name) => JSON.stringify(name)).join(", ")}`,
      },
    ]);
  }
  return ground as RestrictionGround;
};

// Positive: a lift announced for now would tell the person once it is done.
const noticeMs = (notice: unknown): number | "given" => {
  if (notice === "given") return notice;
  try {
    const ms = parseDuration(notice as LooseDurationInput);
    if (ms > 0) return ms;
  } catch {
    // Not a duration at all: refused as one that is not positive.
  }
  throw new ValidationError('unrestrict needs a notice: a positive duration, or "given"', [
    {
      path: ["notice"],
      message: 'Expected a positive duration, or "given" for a person told already',
    },
  ]);
};

const versionOf = async (transaction: StorageTransaction, personId: string): Promise<number> =>
  (
    await transaction.eventStore.load({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      fromVersion: Number.MAX_SAFE_INTEGER,
    })
  ).version;

interface Changed {
  readonly event: StoredEvent | null;
  readonly version: number;
}

// What the access log records of a lift or its announcement: ids, ground and categories alone.
const unrestrictionDetail = (
  event: StoredEvent | null,
  ground: RestrictionGround | null,
  categories: readonly string[] | null,
): NonNullable<UnrestrictAccess["detail"]> => ({
  event:
    event === null
      ? null
      : (event.type as
          | typeof PROCESSING_RESTRICTION_LIFTED_EVENT
          | typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT),
  eventId: event?.id ?? null,
  ground,
  categories,
});

// A change that does nothing still answers with the stream's version, as a command without
// events does, so a caller waits on nothing.
const answer = (personId: string, { event, version }: Changed): StoredDispatch => ({
  scheduled: false,
  aggregateType: BOUNDA_AGGREGATE,
  aggregateId: personId,
  version,
  eventIds: event === null ? [] : [event.id],
  eventTypes: event === null ? [] : [event.type],
  position: event?.position ?? 0,
});

const scheduleRetry = (
  transaction: StorageTransaction,
  personId: string,
  event: StoredEvent,
): Promise<void> =>
  transaction.scheduler.schedule({
    dedupeKey: retryRestrictedKey(personId),
    command: {
      type: RETRY_RESTRICTED_COMMAND,
      aggregateId: personId,
      payload: { personId },
    },
    executeAt: new Date(event.timestamp),
    scheduledAt: new Date(event.timestamp),
    context: { ...causedBy(event), depth: 0 },
  });

type Announced = Extract<
  LedgerRestriction,
  { readonly type: typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT }
>;

const scheduleLift = (
  transaction: StorageTransaction,
  personId: string,
  announcement: StoredEvent,
  { ground, category, liftsAt }: Pick<AnnouncedLift, "ground" | "category" | "liftsAt">,
): Promise<void> => {
  const payload: LiftRestrictionPayload = {
    personId,
    ground,
    categories: category === null ? null : [category],
    announcement: announcement.id,
  };
  return transaction.scheduler.schedule({
    dedupeKey: liftRestrictionKey(personId, ground, category),
    command: { type: LIFT_RESTRICTION_COMMAND, aggregateId: personId, payload },
    executeAt: new Date(liftsAt),
    scheduledAt: new Date(announcement.timestamp),
    context: { ...causedBy(announcement), depth: 0 },
  });
};

// One entry per category announced, so a later announcement on the ground adds its own rather
// than replacing what the person was told before.
const scheduleLifts = async (
  transaction: StorageTransaction,
  event: StoredEvent,
  { payload: { personId, grounds, categories, liftsAt } }: Announced,
): Promise<void> => {
  for (const ground of grounds) {
    for (const category of categories ?? [null]) {
      await scheduleLift(transaction, personId, event, { ground, category, liftsAt });
    }
  }
};

// Leaves the scheduler the lifts announced that stand once `event` is among the person's changes
// and its rows are written: of the entries that stood before it, those that no longer do are
// cancelled, and one is scheduled for each its announcement did not hold already.
const rescheduleLifts = async (
  transaction: StorageTransaction,
  personId: string,
  { rows, events }: Standing,
  event: StoredEvent,
): Promise<void> => {
  const all = [...events, event];
  const keyOf = ({ ground, category }: AnnouncedLift): string =>
    liftRestrictionKey(personId, ground, category);
  const before = scheduledLifts(liftsAnnounced(events, rows));
  const after = scheduledLifts(
    liftsAnnounced(all, await transaction.persons.restrictions(personId)),
  );
  for (const lift of before) {
    if (!after.some((each) => keyOf(each) === keyOf(lift))) {
      await transaction.scheduler.cancel(keyOf(lift));
    }
  }
  for (const lift of after) {
    if (
      before.some((each) => keyOf(each) === keyOf(lift) && each.announcement === lift.announcement)
    ) {
      continue;
    }
    const announcement = all.find(({ id }) => id === lift.announcement) as StoredEvent;
    await scheduleLift(transaction, personId, announcement, lift);
  }
};

// Cancels the lifts announced on the ground, of it as a whole and of each category named: an
// entry of a category none of these reaches finds nothing to lift when it comes due.
const cancelLifts = async (
  transaction: StorageTransaction,
  personId: string,
  ground: RestrictionGround,
  categories: readonly (string | null)[],
): Promise<void> => {
  for (const category of new Set([null, ...categories])) {
    await transaction.scheduler.cancel(liftRestrictionKey(personId, ground, category));
  }
};

const categoriesOn = (
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
): readonly (string | null)[] =>
  rows.filter((row) => row.ground === ground).map((row) => row.category);

// What a restriction on the ground calls off: the lifts announced of it as a whole, of the
// categories it held and of those the restriction names.
const callOffLifts = (
  transaction: StorageTransaction,
  personId: string,
  ground: RestrictionGround,
  held: readonly RestrictionCell[],
  named: readonly string[] | null,
): Promise<void> => {
  const on = categoriesOn(held, ground);
  return cancelLifts(transaction, personId, ground, named === null ? on : [...on, ...named]);
};

// A lift cancels the lifts announced of what it lifted, and has the dead letters the restriction
// caused retried.
const lifted = async (
  transaction: StorageTransaction,
  event: StoredEvent,
  {
    personId,
    grounds,
  }: { readonly personId: string; readonly grounds: readonly RestrictionGround[] },
  before: readonly RestrictionCell[],
): Promise<void> => {
  const after = restrictionCells(await transaction.persons.restrictions(personId));
  for (const ground of grounds) {
    const left = categoriesOn(after, ground);
    const gone = categoriesOn(before, ground).filter((category) => !left.includes(category));
    if (left.length === 0) await cancelLifts(transaction, personId, ground, gone);
    else {
      for (const category of gone) {
        await transaction.scheduler.cancel(liftRestrictionKey(personId, ground, category));
      }
    }
  }
  await scheduleRetry(transaction, personId, event);
};

interface Planned {
  readonly restriction: LedgerRestriction;
  /**
   * Writes the change's rows in the transaction, after its event.
   */
  readonly apply: (transaction: StorageTransaction, event: StoredEvent) => Promise<void>;
}

// What a change is planned on: the person's rows, each with the change that made it, and the
// events of their stream, which say the lifts announced of them.
interface Standing {
  readonly rows: readonly StoredRestriction[];
  readonly events: readonly StoredEvent[];
}

interface ChangeArgs {
  readonly storage: RestrictionArgsBase["storage"];
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly concurrencyRetries: number;
  readonly intentions: RestrictionArgsBase["intentions"];
  readonly portOf: RestrictionArgsBase["portOf"];
  readonly personId: string;
  readonly context: CausationContext;
  readonly changing: (() => void) | undefined;
  /**
   * What the change does to what it reads, at the intention's time; `null` when it does nothing.
   */
  readonly plan: (standing: Standing, at: string) => Planned | null;
}

// The lifts announced on each ground since the last restriction on it, which calls them all off,
// by category, `null` for the whole ground, as `scheduleLifts` keys their entries. One that came
// due or whose category was lifted meanwhile lifts nothing more, which `liftsPending` tells from
// the rows.
const pendingLifts = (events: readonly StoredEvent[]): PendingLifts => {
  const pending = new Map<RestrictionGround, Set<string | null>>();
  for (const event of events) {
    const restriction = { type: event.type, payload: event.payload } as LedgerRestriction;
    switch (restriction.type) {
      case PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT:
        for (const ground of restriction.payload.grounds) {
          const lifts = pending.get(ground) ?? new Set();
          for (const category of restriction.payload.categories ?? [null]) lifts.add(category);
          pending.set(ground, lifts);
        }
        break;
      case PROCESSING_RESTRICTED_EVENT:
        pending.delete(restriction.payload.ground);
        break;
    }
  }
  return pending;
};

type PendingLifts = ReadonlyMap<RestrictionGround, ReadonlySet<string | null>>;

// Whether a lift announced on the ground would still lift something of the rows, which hold the
// ground: the whole of it, or a category it still holds.
const liftsPending = (
  pending: PendingLifts,
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
): boolean => {
  const lifts = pending.get(ground);
  return (
    lifts !== undefined &&
    [...lifts].some(
      (category) =>
        category === null || rows.some((row) => row.ground === ground && row.category === category),
    )
  );
};

// The rows a restriction on the ground leaves, `null` when it does nothing: one that adds nothing
// still stands while a lift of its ground is announced, since it is what calls that lift off.
const restrictedBy = (
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
  at: string,
  pending: PendingLifts,
): readonly RestrictionCell[] | null =>
  restricted(rows, ground, categories, at) ?? (liftsPending(pending, rows, ground) ? rows : null);

interface RestrictionState {
  readonly persons: Pick<Storage["persons"], "restrictions">;
  readonly eventStore: Pick<Storage["eventStore"], "load">;
}

const stateOf = async (
  { persons, eventStore }: RestrictionState,
  personId: string,
): Promise<Standing> => {
  const rows = await persons.restrictions(personId);
  const { events } = await eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return { rows, events };
};

// The change is planned on the rows as they stand, written to the ledger with the id and time its
// event will have, and committed as its transaction plans it, while that is still the same; rows
// changed meanwhile plan it again, under a new intention, as a forgetting that finds a key given
// meanwhile does. Its event names what it found: the rows a lift takes, the lifts a restriction
// calls off, so neither reaches a change it did not read. An
// intention left behind stays in the ledger: nothing commits it again once it would change nothing,
// which `restrictionDue` asks.
const change = async ({
  storage,
  ids,
  clock,
  concurrencyRetries,
  intentions,
  portOf,
  personId,
  context,
  changing,
  plan,
}: ChangeArgs): Promise<Changed> => {
  for (;;) {
    const id = ids.next();
    const at = clock.now().toISOString();
    const planned = plan(await stateOf(storage, personId), at);
    if (planned !== null) {
      changing?.();
      await intentions.record({
        personId,
        categories: null,
        eventId: id,
        forgottenAt: at,
        reason: "requested",
        restriction: planned.restriction,
      });
    }
    const changed = await throughFreeze<Changed | null>({
      // What a freeze committed of the intention, as `restrictAgain` does.
      committed: async () => {
        const event = await storage.eventStore.readOne({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: personId,
          eventId: id,
        });
        return event === null ? null : { event, version: event.version };
      },
      work: () =>
        transactRetrying({
          storage,
          concurrencyRetries,
          work: async (transaction): Promise<Changed | null> => {
            const standing = await stateOf(transaction, personId);
            const now = plan(standing, at);
            if (now === null && planned === null) {
              return { event: null, version: await versionOf(transaction, personId) };
            }
            if (now === null || planned === null || !sameAs(now.restriction, planned.restriction)) {
              return null;
            }
            const event = await appendSystemEvent({
              eventStore: transaction.eventStore,
              categories: transaction.personalKeys,
              ids,
              clock,
              aggregateType: BOUNDA_AGGREGATE,
              aggregateId: personId,
              type: now.restriction.type,
              payload: await addressed(transaction, now.restriction, portOf),
              person: personId,
              context,
              identity: { id, timestamp: at },
            });
            await now.apply(transaction, event);
            await rescheduleLifts(transaction, personId, standing, event);
            return { event, version: event.version };
          },
        }),
    });
    if (changed !== null) return changed;
  }
};

/**
 * Restricts the processing of the person's data on a ground, of some categories or of the person
 * as a whole: records it and appends `ProcessingRestricted` to their stream, in one transaction,
 * and cancels the lifts announced on that ground, which the event names, written first to the
 * forget ledger when there is one. A restriction that adds nothing and calls nothing off appends
 * nothing.
 */
export const restrictProcessing: RestrictProcessingFunction = async ({
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  personId,
  actor,
  categories: known,
  intentions,
  portOf,
  options,
  report,
}) => {
  checkPersonId(personId, "restrict");
  const ground = checkGround(options?.ground, "restrict");
  const categories =
    options.categories === undefined
      ? null
      : checkCategoryNames({ categories: known, asked: options.categories, operation: "restrict" });
  // Every name is the app's: `checkCategoryNames` refused any other.
  if (ground === "objection-pending") {
    const unweighed = (categories ?? known.declared.map(({ name }) => name)).filter(
      (category) => !pendsObjection(known.of(category) as PersonalCategory),
    );
    if (unweighed.length > 0) {
      throw new ValidationError(
        `restrict holds objection-pending only for what an objection under article 21(1) reaches and is weighed for, on public-task or legitimate-interests and not for direct-marketing (article 18(1)(d)); ${unweighed.join(", ")} ${unweighed.length === 1 ? "is" : "are"} not${categories === null ? ": name the categories the objection reaches" : ""}`,
        [
          {
            path: ["categories"],
            message:
              "Expected categories on public-task or legitimate-interests, not for direct-marketing, or default",
          },
        ],
      );
    }
  }
  const changed = await change({
    storage,
    ids,
    clock,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: ({ rows, events }, at) => {
      const cells = restrictionCells(rows);
      const after = restricted(cells, ground, categories, at);
      const callsOff = [
        ...new Set(
          liftsAnnounced(events, rows)
            .filter((lift) => lift.ground === ground)
            .map(({ announcement }) => announcement),
        ),
      ].sort();
      if (after === null && callsOff.length === 0) return null;
      return {
        restriction: {
          type: PROCESSING_RESTRICTED_EVENT,
          payload: {
            personId,
            ground,
            categories: categories as readonly StoredCategoryName[] | null,
            callsOff,
            restrictions: processingRestrictionsOf(after ?? cells),
          },
        },
        apply: async (transaction, event) => {
          await transaction.persons.restrict(personId, {
            ground,
            categories,
            since: new Date(at),
            by: event.id,
          });
        },
      };
    },
  });
  report?.changed({ eventId: changed.event?.id ?? null, ground, categories });
  logger.info("processing restricted", {
    personId,
    ground,
    changed: changed.event !== null,
    ...actedBy(actor),
  });
  return answer(personId, changed);
};

const namedBy = (rows: readonly StoredRestriction[]): readonly LiftedRestriction[] =>
  rows.map(({ by, ground, category }) => ({ by, ground, category })) as LiftedRestriction[];

const groundsOf = (rows: readonly StoredRestriction[]): readonly RestrictionGround[] =>
  [...new Set(rows.map((row) => row.ground))].sort();

// The lift, at once, of those of the person's rows it is given, which its event names.
const liftOf = (
  personId: string,
  rows: readonly StoredRestriction[],
  lifting: readonly StoredRestriction[],
  categories: readonly string[] | null,
): Planned | null => {
  if (lifting.length === 0) return null;
  const lifts = namedBy(lifting);
  return {
    restriction: {
      type: PROCESSING_RESTRICTION_LIFTED_EVENT,
      payload: {
        personId,
        grounds: groundsOf(lifting),
        categories: categories as readonly StoredCategoryName[] | null,
        lifts,
        restrictions: processingRestrictionsOf(rows.filter((row) => !lifting.includes(row))),
      },
    },
    apply: async (transaction, event) => {
      await transaction.persons.unrestrict(personId, lifts);
      await scheduleRetry(transaction, personId, event);
    },
  };
};

/**
 * Lifts the person's restrictions that match, which its event names: at once with
 * `notice: "given"`, appending `ProcessingRestrictionLifted` and scheduling the retry of the dead
 * letters they caused; with a duration, appending `ProcessingRestrictionLiftAnnounced` and
 * scheduling, per ground, the lift that long after. Rejects with `ValidationError` categories of a
 * restriction of the person as a whole. Nothing to lift appends nothing.
 */
export const unrestrictProcessing: UnrestrictProcessingFunction = async ({
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  personId,
  actor,
  categories: known,
  intentions,
  portOf,
  options,
  report,
}) => {
  checkPersonId(personId, "unrestrict");
  const notice = noticeMs(options?.notice);
  const ground =
    options.ground === undefined ? undefined : checkGround(options.ground, "unrestrict");
  const categories =
    options.categories === undefined
      ? null
      : checkCategoryNames({
          categories: known,
          asked: options.categories,
          operation: "unrestrict",
        });
  const changed = await change({
    storage,
    ids,
    clock,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: ({ rows }, at) => {
      const on = rows.filter((row) => ground === undefined || row.ground === ground);
      const whole = on.find((row) => row.category === null);
      if (categories !== null && whole !== undefined) {
        throw new ValidationError(
          `unrestrict names categories of a person restricted as a whole on "${whole.ground}"; lift that restriction as a whole`,
          [{ path: ["categories"], message: "Expected no categories for this ground" }],
        );
      }
      const lifting = on.filter(
        (row) => categories === null || categories.some((category) => category === row.category),
      );
      if (notice === "given") return liftOf(personId, rows, lifting, categories);
      if (lifting.length === 0) return null;
      return {
        restriction: {
          type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
          payload: {
            personId,
            grounds: groundsOf(lifting),
            categories: categories as readonly StoredCategoryName[] | null,
            liftsAt: new Date(Date.parse(at) + notice).toISOString(),
            lifts: namedBy(lifting),
          },
        },
        // Its entries are the scheduler's alone, which `rescheduleLifts` leaves.
        apply: async () => undefined,
      };
    },
  });
  report?.changed(unrestrictionDetail(changed.event, ground ?? null, categories));
  logger.info(
    notice === "given" ? "processing restriction lifted" : "processing restriction lift announced",
    { personId, changed: changed.event !== null, ...actedBy(actor) },
  );
  return answer(personId, changed);
};

/**
 * Lifts what an announcement scheduled, once its notice has run: the rows it named that are still
 * held, and nothing once a `restrict` on the ground called it off or a later announcement took
 * its entry, though the entry was claimed before.
 */
export const liftAnnounced: LiftAnnouncedFunction = async ({
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  intentions,
  portOf,
  personId,
  payload,
  context,
  report,
}) => {
  const changed = await change({
    storage,
    ids,
    clock,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context,
    changing: report?.changing,
    plan: ({ rows, events }) => {
      const [category = null] = payload.categories ?? [];
      const due = scheduledLifts(liftsAnnounced(events, rows)).find(
        (lift) =>
          lift.announcement === payload.announcement &&
          lift.ground === payload.ground &&
          lift.category === category,
      );
      return due === undefined
        ? null
        : liftOf(personId, rows, rows.filter(names(due.lifts)), payload.categories);
    },
  });
  report?.changed(unrestrictionDetail(changed.event, payload.ground, payload.categories));
  logger.info("processing restriction lifted", {
    personId,
    ground: payload.ground,
    changed: changed.event !== null,
    ...actedBy(context.actor),
  });
  return answer(personId, changed);
};

export interface RestrictAgainArgs {
  readonly storage: Pick<Storage, "transact">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly concurrencyRetries: number;
  readonly entry: ForgetLedgerEntry & { readonly restriction: LedgerRestriction };
  // Who commits it again, by hand; `undefined` for the reconciliation.
  readonly actor?: string | undefined;
  readonly portOf: RestrictionArgsBase["portOf"];
}

export interface RestrictAgainFunction {
  (args: RestrictAgainArgs): Promise<StoredEvent | null>;
}

const RESTRICTION_TYPES: ReadonlySet<string> = new Set([
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
]);

// In the ledger's order: by time, then by id.
const isLater = (
  event: StoredEvent,
  entry: Pick<ForgetLedgerEntry, "eventId" | "forgottenAt">,
): boolean =>
  event.timestamp > entry.forgottenAt ||
  (event.timestamp === entry.forgottenAt && event.id > entry.eventId);

export interface RestrictionSettledFunction {
  (
    events: readonly StoredEvent[],
    entry: Pick<ForgetLedgerEntry, "eventId" | "forgottenAt">,
  ): boolean;
}

// Whether the person's events hold the change of restrictions the entry records, or one after it:
// either way nothing commits the entry again while they do.
export const restrictionSettled: RestrictionSettledFunction = (events, entry) =>
  events.some(
    (event) =>
      RESTRICTION_TYPES.has(event.type) && (event.id === entry.eventId || isLater(event, entry)),
  );

export interface RestrictionDueFunction {
  (
    stores: Pick<StorageTransaction, "eventStore" | "persons">,
    entry: ForgetLedgerEntry & { readonly restriction: LedgerRestriction },
  ): Promise<boolean>;
}

// Whether the change an intention recorded would still change the rows: a restriction adds to
// them or calls off a lift announced, a lift or its announcement finds something to lift. One that
// would not was left behind by a change that overtook it, which no event's time tells: that change
// may be dated before the intention, its clock read first and its transaction committed after the
// intention was planned. Nothing else it recorded is compared with the rows: a restore of a copy
// from before it applies it again on the rows the entries before it left, not those it was
// planned on.
const stillChanges = (
  {
    forgottenAt,
    restriction,
  }: Pick<ForgetLedgerEntry, "forgottenAt"> & {
    readonly restriction: LedgerRestriction;
  },
  rows: readonly RestrictionCell[],
  pending: PendingLifts,
): boolean => {
  if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
    const { ground, categories } = restriction.payload;
    return restrictedBy(rows, ground, categories, forgottenAt, pending) !== null;
  }
  const { grounds, categories } = restriction.payload;
  return rows.some(matchesAny(grounds, categories));
};

// Whether committing the entry again changes anything, read on the stores given: no change of the
// person's restrictions from it on is held, and it would still change the rows, for an intention
// the ledger never saw committed, or, for a restriction or a lift a restore undid, the rows are not
// already what it left.
export const restrictionDue: RestrictionDueFunction = async (stores, entry) => {
  const { personId, restriction } = entry;
  const { events } = await stores.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  if (restrictionSettled(events, entry)) return false;
  const rows = restrictionCells(await stores.persons.restrictions(personId));
  if (entry.committed === false) return stillChanges(entry, rows, pendingLifts(events));
  // An announcement says no restrictions, having changed none: it is due until a later change is
  // held.
  const { restrictions } = restriction.payload as Partial<ProcessingRestrictedPayload>;
  return !sameAs(processingRestrictionsOf(rows), restrictions);
};

/**
 * Commits again a change of restrictions the ledger holds and the store does not, with its id and
 * time, and resolves to the event it appended: due as `restrictionDue` says, decided in the
 * transaction that commits it. An intention whose commit never happened is committed the same
 * way, since it is what was asked, while it would still change the person's restrictions.
 * Resolves `null` for one not due.
 */
export const restrictAgain: RestrictAgainFunction = ({
  storage,
  ids,
  clock,
  concurrencyRetries,
  entry,
  actor,
  portOf,
}) => {
  const { personId, eventId, forgottenAt, restriction } = entry;
  return transactRetrying({
    storage,
    concurrencyRetries,
    work: async (transaction) => {
      if (!(await restrictionDue(transaction, entry))) return null;
      const event = await appendSystemEvent({
        eventStore: transaction.eventStore,
        categories: transaction.personalKeys,
        ids,
        clock,
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        type: restriction.type,
        payload: await addressed(transaction, restriction, portOf),
        person: personId,
        context: startedBy(ids.next(), actor),
        identity: { id: eventId, timestamp: forgottenAt },
      });
      if (restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
        await scheduleLifts(transaction, event, restriction);
        return event;
      }
      const held = await transaction.persons.restrictions(personId);
      const before = restrictionCells(held);
      await transaction.persons.unrestrict(personId, held);
      for (const { ground, categories, since } of restriction.payload.restrictions) {
        for (const category of categories ?? [null]) {
          // A row the store held keeps the change that made it, which a lift announced names.
          const row = held.find((each) => each.ground === ground && each.category === category);
          await transaction.persons.restrict(personId, {
            ground,
            categories: category === null ? null : [category],
            since: new Date(since),
            by: row?.by ?? event.id,
          });
        }
      }
      if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
        const { ground, categories } = restriction.payload;
        await callOffLifts(transaction, personId, ground, before, categories);
      } else {
        await lifted(transaction, event, restriction.payload, before);
      }
      return event;
    },
  });
};
