import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import {
  byCodeUnit,
  type ForgetLedgerEntry,
  type LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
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
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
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
import { refusalRowOf } from "./redaction-withdrawal.ts";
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
 * whole ground: announcing the same lift again replaces it, announcing another adds one, and
 * restricting again on the ground cancels them.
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
}

export interface ProcessingRestrictionsOfFunction {
  (rows: readonly StoredRestriction[]): readonly ProcessingRestriction[];
}

/**
 * A person's restriction rows as the events and the export say them: one per ground, with the
 * categories it covers, `null` for the person as a whole, since its oldest row.
 */
export const processingRestrictionsOf: ProcessingRestrictionsOfFunction = (rows) => {
  const byGround = new Map<RestrictionGround, StoredRestriction[]>();
  for (const row of rows) byGround.set(row.ground, [...(byGround.get(row.ground) ?? []), row]);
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

// What the store's `restrict` leaves, `null` when it would change nothing: the rows an intention
// is written for before the transaction reads them again.
const restricted = (
  rows: readonly StoredRestriction[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
  since: string,
): readonly StoredRestriction[] | null => {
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
  (row: StoredRestriction): boolean =>
    (ground === undefined || row.ground === ground) &&
    (categories === null || categories.some((category) => category === row.category));

const matchesAny =
  (grounds: readonly RestrictionGround[], categories: readonly string[] | null) =>
  (row: StoredRestriction): boolean =>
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
  readonly intentions: Pick<ForgetIntentions, "record" | "withdraw">;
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

// Due at once: the event is dated past the person's latest change, which may be past the clock.
const scheduleRetry = (
  transaction: StorageTransaction,
  personId: string,
  event: StoredEvent,
  now: Date,
): Promise<void> => {
  const at = new Date(Math.min(Date.parse(event.timestamp), now.getTime()));
  return transaction.scheduler.schedule({
    dedupeKey: retryRestrictedKey(personId),
    command: {
      type: RETRY_RESTRICTED_COMMAND,
      aggregateId: personId,
      payload: { personId },
    },
    executeAt: at,
    scheduledAt: at,
    context: { ...causedBy(event), depth: 0 },
  });
};

type Announced = Extract<
  LedgerRestriction,
  { readonly type: typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT }
>;

type LiftKey = readonly [ground: RestrictionGround, category: string | null];

const liftKeysOf = ({ payload: { grounds, categories } }: Announced): readonly LiftKey[] =>
  grounds.flatMap((ground) =>
    (categories ?? [null]).map((category): LiftKey => [ground, category]),
  );

// One entry per category announced, so a later announcement on the ground adds its own rather
// than replacing what the person was told before.
const scheduleLifts = async (
  transaction: StorageTransaction,
  event: StoredEvent,
  { payload: { personId, liftsAt } }: Announced,
  keys: readonly LiftKey[],
): Promise<void> => {
  for (const [ground, category] of keys) {
    const scheduled: LiftRestrictionPayload = {
      personId,
      ground,
      categories: category === null ? null : [category],
    };
    await transaction.scheduler.schedule({
      dedupeKey: liftRestrictionKey(personId, ground, category),
      command: { type: LIFT_RESTRICTION_COMMAND, aggregateId: personId, payload: scheduled },
      executeAt: new Date(liftsAt),
      scheduledAt: new Date(event.timestamp),
      context: { ...causedBy(event), depth: 0 },
    });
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
  rows: readonly StoredRestriction[],
  ground: RestrictionGround,
): readonly (string | null)[] =>
  rows.filter((row) => row.ground === ground).map((row) => row.category);

// What a restriction on the ground calls off: the lifts announced of it as a whole, of the
// categories it held and of those the restriction names.
const callOffLifts = (
  transaction: StorageTransaction,
  personId: string,
  ground: RestrictionGround,
  held: readonly StoredRestriction[],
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
  before: readonly StoredRestriction[],
  now: Date,
): Promise<void> => {
  const after = await transaction.persons.restrictions(personId);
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
  await scheduleRetry(transaction, personId, event, now);
};

interface Planned {
  readonly restriction: LedgerRestriction;
  /**
   * Writes the change in the transaction, after its event.
   */
  readonly apply: (transaction: StorageTransaction, event: StoredEvent) => Promise<void>;
}

interface ChangeArgs {
  readonly storage: RestrictionArgsBase["storage"];
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly intentions: RestrictionArgsBase["intentions"];
  readonly portOf: RestrictionArgsBase["portOf"];
  readonly personId: string;
  readonly context: CausationContext;
  readonly changing: (() => void) | undefined;
  /**
   * What the change does to the rows read, at the intention's time; `null` when it does nothing.
   */
  readonly plan: (
    rows: readonly StoredRestriction[],
    at: string,
    pending: PendingLifts,
  ) => Planned | null;
}

const RESTRICTION_TYPES: ReadonlySet<string> = new Set([
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
]);

const changeOf = (event: StoredEvent): LedgerRestriction =>
  ({ type: event.type, payload: event.payload }) as LedgerRestriction;

// The lifts announced on each ground since the last restriction on it, which calls them all off,
// by category, `null` for the whole ground, as `scheduleLifts` keys their entries. One that came
// due or whose category was lifted meanwhile lifts nothing more, which `liftsPending` tells from
// the rows.
const pendingLifts = (
  events: readonly StoredEvent[],
): Map<RestrictionGround, Set<string | null>> => {
  const pending = new Map<RestrictionGround, Set<string | null>>();
  for (const event of events) {
    const restriction = changeOf(event);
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
  rows: readonly StoredRestriction[],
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
  rows: readonly StoredRestriction[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
  at: string,
  pending: PendingLifts,
): readonly StoredRestriction[] | null =>
  restricted(rows, ground, categories, at) ?? (liftsPending(pending, rows, ground) ? rows : null);

interface RestrictionState {
  readonly persons: Pick<Storage["persons"], "restrictions">;
  readonly eventStore: Pick<Storage["eventStore"], "load">;
}

// The person's rows, and the changes of their restrictions their stream holds.
const stateOf = async (
  { persons, eventStore }: RestrictionState,
  personId: string,
): Promise<readonly [readonly StoredRestriction[], readonly StoredEvent[]]> => {
  const rows = await persons.restrictions(personId);
  const { events } = await eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return [rows, events.filter((event) => RESTRICTION_TYPES.has(event.type))];
};

type Dated = Pick<ForgetLedgerEntry, "eventId" | "forgottenAt">;

// In the ledger's order: by time, then by id.
const isLater = (event: Pick<StoredEvent, "id" | "timestamp">, entry: Dated): boolean =>
  event.timestamp > entry.forgottenAt ||
  (event.timestamp === entry.forgottenAt && byCodeUnit(event.id, entry.eventId) > 0);

const byDate = (a: StoredEvent, b: StoredEvent): number =>
  byCodeUnit(a.timestamp, b.timestamp) || byCodeUnit(a.id, b.id);

// The latest change of the person's restrictions, in the ledger's order.
const latestOf = (changes: readonly StoredEvent[]): StoredEvent | undefined =>
  [...changes].sort(byDate).at(-1);

// The time a change is dated: the clock's, or the moment past the person's latest change when the
// clock is not past it, so the changes are dated in the order they commit whichever instance's
// clock reads each, and the ledger's order is theirs.
const datedPast = (head: StoredEvent | undefined, id: string, now: Date): string => {
  const at = now.toISOString();
  return head === undefined ||
    isLater({ id, timestamp: at }, { eventId: head.id, forgottenAt: head.timestamp })
    ? at
    : new Date(Date.parse(head.timestamp) + 1).toISOString();
};

// A change given up for the one its rows plan now, or refused by them.
interface GivenUp {
  readonly refused: ValidationError | null;
}

// The change is planned on the rows as they stand, written to the ledger with the id and time its
// event will have, and committed while the rows still plan the same and no other change of the
// person's restrictions committed since; anything else plans it again, under a new intention, as a
// forgetting that finds a key given meanwhile does. The intention given up is refused where the
// transaction that found it so commits, so nothing commits it again though the rows come back to
// what it was planned on, and withdrawn in the ledger, for a copy restored from before that.
const change = async ({
  storage,
  ids,
  clock,
  logger,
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
    const [rows, changes] = await stateOf(storage, personId);
    const head = latestOf(changes);
    const at = datedPast(head, id, clock.now());
    const planned = plan(rows, at, pendingLifts(changes));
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
    const changed = await throughFreeze<Changed | GivenUp>({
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
          work: async (transaction): Promise<Changed | GivenUp> => {
            const [held, since] = await stateOf(transaction, personId);
            // Committed meanwhile by a reconciliation that read the intention.
            const done = since.find((event) => event.id === id && event.timestamp === at);
            if (done !== undefined) return { event: done, version: done.version };
            const givenUp = async (refused: ValidationError | null): Promise<GivenUp> => {
              await transaction.checkpointStore.set(refusalRowOf(id), Date.parse(at));
              return { refused };
            };
            if (planned === null) {
              if (plan(held, at, pendingLifts(since)) !== null) return { refused: null };
              return { event: null, version: await versionOf(transaction, personId) };
            }
            if ((await transaction.checkpointStore.get(refusalRowOf(id))) > 0) {
              return { refused: null };
            }
            let now: Planned | null;
            try {
              now = plan(held, at, pendingLifts(since));
            } catch (error) {
              if (!(error instanceof ValidationError)) throw error;
              return givenUp(error);
            }
            if (
              now === null ||
              !sameAs(now.restriction, planned.restriction) ||
              latestOf(since)?.id !== head?.id
            ) {
              return givenUp(null);
            }
            const event = await appendSystemEvent({
              eventStore: transaction.eventStore,
              categories: transaction.personalKeys,
              ids,
              clock,
              aggregateType: BOUNDA_AGGREGATE,
              aggregateId: personId,
              type: planned.restriction.type,
              payload: await addressed(transaction, planned.restriction, portOf),
              person: personId,
              context,
              identity: { id, timestamp: at },
            });
            await planned.apply(transaction, event);
            return { event, version: event.version };
          },
        }),
    });
    if (!("refused" in changed)) return changed;
    if (planned !== null) {
      // The database refuses it already; the ledger's withdrawal is for a copy from before that,
      // and the reconciliation that reads the intention offers it again.
      await intentions
        .withdraw({ personId, eventId: id, forgottenAt: at })
        .catch((error) =>
          logger.warn(
            "a change of restrictions was given up but the forget ledger did not take the withdrawal of its intention",
            { personId, eventId: id, error },
          ),
        );
    }
    if (changed.refused !== null) throw changed.refused;
  }
};

const restrictionPlan =
  (
    personId: string,
    ground: RestrictionGround,
    categories: readonly string[] | null,
  ): ChangeArgs["plan"] =>
  (rows, at, pending) => {
    const after = restrictedBy(rows, ground, categories, at, pending);
    if (after === null) return null;
    return {
      restriction: {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId,
          ground,
          categories: categories as readonly StoredCategoryName[] | null,
          restrictions: processingRestrictionsOf(after),
        },
      },
      apply: async (transaction) => {
        await transaction.persons.restrict(personId, { ground, categories, since: new Date(at) });
        await callOffLifts(transaction, personId, ground, rows, categories);
      },
    };
  };

/**
 * Restricts the processing of the person's data on a ground, of some categories or of the person
 * as a whole: records it and appends `ProcessingRestricted` to their stream, in one transaction,
 * and cancels a lift announced on that ground, written first to the forget ledger when there is
 * one. A restriction that adds nothing appends nothing.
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
    logger,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: restrictionPlan(personId, ground, categories),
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

// The lift of what matches, at once.
const liftPlan =
  (
    clock: Clock,
    personId: string,
    ground: RestrictionGround | undefined,
    categories: readonly string[] | null,
  ) =>
  (rows: readonly StoredRestriction[]): Planned | null => {
    const match = matches(ground, categories);
    const lifting = rows.filter(match);
    if (lifting.length === 0) return null;
    const payload = {
      personId,
      grounds: [...new Set(lifting.map((row) => row.ground))].sort(),
      categories: categories as readonly StoredCategoryName[] | null,
      restrictions: processingRestrictionsOf(rows.filter((row) => !match(row))),
    };
    return {
      restriction: { type: PROCESSING_RESTRICTION_LIFTED_EVENT, payload },
      apply: async (transaction, event) => {
        await transaction.persons.unrestrict(personId, { ground, categories });
        await lifted(transaction, event, payload, rows, clock.now());
      },
    };
  };

/**
 * Lifts the person's restrictions that match: at once with `notice: "given"`, appending
 * `ProcessingRestrictionLifted` and scheduling the retry of the dead letters they caused; with a
 * duration, appending `ProcessingRestrictionLiftAnnounced` and scheduling, per ground, the lift
 * that long after. Rejects with `ValidationError` categories of a restriction of the person as a
 * whole. Nothing to lift appends nothing.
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
  const lift = liftPlan(clock, personId, ground, categories);
  const changed = await change({
    storage,
    ids,
    clock,
    logger,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: (rows, at) => {
      const whole = rows.find(
        (row) => (ground === undefined || row.ground === ground) && row.category === null,
      );
      if (categories !== null && whole !== undefined) {
        throw new ValidationError(
          `unrestrict names categories of a person restricted as a whole on "${whole.ground}"; lift that restriction as a whole`,
          [{ path: ["categories"], message: "Expected no categories for this ground" }],
        );
      }
      if (notice === "given") return lift(rows);
      const grounds = [
        ...new Set(rows.filter(matches(ground, categories)).map((row) => row.ground)),
      ].sort();
      if (grounds.length === 0) return null;
      const restriction: Announced = {
        type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
        payload: {
          personId,
          grounds,
          categories: categories as readonly StoredCategoryName[] | null,
          liftsAt: new Date(Date.parse(at) + notice).toISOString(),
        },
      };
      return {
        restriction,
        apply: (transaction, event) =>
          scheduleLifts(transaction, event, restriction, liftKeysOf(restriction)),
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
 * Lifts what an announcement scheduled, once its notice has run: what still matches then, which a
 * `restrict` on the ground since would have cancelled.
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
    logger,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context,
    changing: report?.changing,
    plan: liftPlan(clock, personId, payload.ground, payload.categories),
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

type Restricting = ForgetLedgerEntry & { readonly restriction: LedgerRestriction };

// Where the database stands by an entry its reconciliation reads. `written`: where the entry was
// written, or past it, having gone back to no copy since, so an intention finds the rows it was
// planned on, or others that overtook it. `behind`: a copy from before it, where every change the
// ledger holds is committed again, one that changes nothing by now too: a change committed after
// it may be dated before it, and is decided by the changes the stream holds. Left out by a hand
// that applies the entry, which knows neither.
export type Stands = "written" | "behind";

export interface RestrictAgainArgs {
  readonly storage: RestrictionArgsBase["storage"];
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly intentions: RestrictionArgsBase["intentions"];
  readonly entry: Restricting;
  readonly stands?: Stands;
  // Who commits it again, by hand; `undefined` for the reconciliation.
  readonly actor?: string | undefined;
  readonly portOf: RestrictionArgsBase["portOf"];
}

export interface RestrictAgainFunction {
  (args: RestrictAgainArgs): Promise<StoredEvent | null>;
}

export interface RestrictionSettledFunction {
  (events: readonly StoredEvent[], entry: Dated): boolean;
}

// Whether the person's events hold the change of restrictions the entry records, or one after it.
export const restrictionSettled: RestrictionSettledFunction = (events, entry) =>
  events.some(
    (event) =>
      RESTRICTION_TYPES.has(event.type) && (event.id === entry.eventId || isLater(event, entry)),
  );

// Whether the change an intention recorded would still change the rows: a restriction adds to
// them or calls off a lift announced, a lift or its announcement finds something to lift.
const stillChanges = (
  { forgottenAt, restriction }: Pick<Restricting, "forgottenAt" | "restriction">,
  rows: readonly StoredRestriction[],
  pending: PendingLifts,
): boolean => {
  if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
    const { ground, categories } = restriction.payload;
    return restrictedBy(rows, ground, categories, forgottenAt, pending) !== null;
  }
  const { grounds, categories } = restriction.payload;
  return rows.some(matchesAny(grounds, categories));
};

interface AgainState {
  // The changes of the person's restrictions their stream holds.
  readonly changes: readonly StoredEvent[];
  readonly rows: readonly StoredRestriction[];
  // Those committed since the entry was written, on the database it was written on; `null` on any
  // other, which cannot tell them.
  readonly since: readonly StoredEvent[] | null;
  // Whether the database is a copy from before the entry.
  readonly behind: boolean;
}

// What committing an entry again does. Nothing here takes a restriction away but a lift of what it
// names: what an entry recorded of the person's other restrictions only adds what they lack, since
// an intention's is what it was planned on, not what the person holds.
type Again =
  // The rows as the entry recorded them: an intention that says nothing of where it was written.
  | { readonly kind: "recorded" }
  | {
      readonly kind: "restrict";
      // The categories it adds, `null` for the whole ground, `undefined` for none.
      readonly adds: readonly string[] | null | undefined;
      // Whether no restriction or lift dated after it is held: what it recorded of the person's
      // other restrictions is then added to what they lack.
      readonly latest: boolean;
      readonly lifts: Lifts;
    }
  | {
      readonly kind: "lift";
      // The rows it takes.
      readonly lifting: readonly StoredRestriction[];
      // What the latest change held says it left of the grounds those rows are of, added to what
      // they lack once the rows are gone.
      readonly left: readonly ProcessingRestriction[];
      readonly latest: boolean;
      readonly lifts: Lifts;
    }
  | { readonly kind: "announce"; readonly lifts: Lifts };

// What becomes of the lifts announced. `planned`: as the change's own transaction leaves them, on
// the rows it was planned on. `replayed`: as every change the stream holds leaves them, in the
// order of their dates, since a copy commits them again in the order the ledger took them.
type Lifts = "planned" | "replayed";

// An intention another change overtook on the database it was written on, as its own transaction
// would have found it: one committed since, or rows that no longer plan it as it was recorded.
// Nothing commits it.
const OVERTAKEN = "overtaken";

// A restriction so overtaken, with no lift of its ground made or announced since: asked again, as
// its request would have, since what a person is restricted on is not lost to a process that
// stopped. After such a lift it would restrict again what was lifted knowing nothing of it.
const ANEW = "anew";

type Refused = typeof OVERTAKEN | typeof ANEW;

// The lifts announced before the entry that no change dated after it called off or announced
// again: those a restriction dated as the entry calls off.
const pendingAt = (changes: readonly StoredEvent[], entry: Dated): PendingLifts => {
  const pending = pendingLifts(changes.filter((event) => !isLater(event, entry)));
  for (const event of changes.filter((event) => isLater(event, entry))) {
    const restriction = changeOf(event);
    if (restriction.type === PROCESSING_RESTRICTED_EVENT)
      pending.delete(restriction.payload.ground);
    if (restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
      for (const [ground, category] of liftKeysOf(restriction))
        pending.get(ground)?.delete(category);
    }
  }
  return pending;
};

// Whether a lift among the changes lifted the category of the ground, `null` for the whole of it.
const liftedBy = (
  changes: readonly StoredEvent[],
  ground: RestrictionGround,
  category: string | null,
): boolean =>
  changes.some((event) => {
    const restriction = changeOf(event);
    return (
      restriction.type === PROCESSING_RESTRICTION_LIFTED_EVENT &&
      restriction.payload.grounds.includes(ground) &&
      (restriction.payload.categories === null ||
        restriction.payload.categories.some((lifted) => lifted === category))
    );
  });

const sinceOf = (
  restrictions: readonly ProcessingRestriction[],
  ground: RestrictionGround,
): string | undefined => restrictions.find((held) => held.ground === ground)?.since;

type Restricted = Extract<LedgerRestriction, { readonly type: typeof PROCESSING_RESTRICTED_EVENT }>;
type Lifted = Extract<
  LedgerRestriction,
  { readonly type: typeof PROCESSING_RESTRICTION_LIFTED_EVENT }
>;

// The restrictions and lifts dated after the entry: each says what the person held once it
// committed, which an announcement does not.
const settledAfter = (changes: readonly StoredEvent[], entry: Dated): readonly StoredEvent[] =>
  changes.filter(
    (event) => isLater(event, entry) && event.type !== PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  );

// A restriction adds what no lift dated after it lifted, and calls off the lifts announced before
// it. One the ledger read committed is due while no restriction or lift dated after it is held,
// which says what it left, and the person's restrictions are not those it recorded; on a copy it
// adds what it names beside such a later change too, which may be an intention planned knowing
// nothing of it. An intention on the database it was written on is committed while nothing
// overtook it; on a copy from before it, beside whatever was restricted since, and always when
// the copy holds no such later change: its event is what tells a change dated before it,
// committed again after it, that it was overtaken.
const restrictedAgain = (
  entry: Restricting,
  { payload: { ground, categories, restrictions } }: Restricted,
  { changes, rows, since, behind }: AgainState,
): Again | Refused | null => {
  const intended = entry.committed === false;
  if (intended && since !== null) {
    const at = entry.forgottenAt;
    const after = restrictedBy(rows, ground, categories, at, pendingLifts(changes));
    if (
      since.length === 0 &&
      after !== null &&
      sameAs(processingRestrictionsOf(after), restrictions)
    ) {
      const adds = restricted(rows, ground, categories, at) === null ? undefined : categories;
      return { kind: "restrict", adds, latest: false, lifts: "planned" };
    }
    return since.some((event) => {
      const change = changeOf(event);
      return change.type !== PROCESSING_RESTRICTED_EVENT && change.payload.grounds.includes(ground);
    })
      ? OVERTAKEN
      : ANEW;
  }
  const later = settledAfter(changes, entry);
  const latest = later.length === 0;
  if (!intended && !latest && !behind) return null;
  const kept =
    categories === null
      ? liftedBy(later, ground, null)
        ? undefined
        : null
      : categories.filter((category) => !liftedBy(later, ground, category));
  const adds =
    kept !== undefined &&
    kept?.length !== 0 &&
    restricted(rows, ground, kept, entry.forgottenAt) !== null
      ? kept
      : undefined;
  const pending = pendingAt(changes, entry);
  const due =
    liftsPending(pending, rows, ground) ||
    adds !== undefined ||
    (latest && (intended || !sameAs(processingRestrictionsOf(rows), restrictions)));
  return due ? { kind: "restrict", adds, latest, lifts: "replayed" } : null;
};

// Whether the rows refuse a lift of categories, as `unrestrict` does: the entry does not say which
// ground the lift was asked of, so a person restricted as a whole on any refuses it.
const refusesCategories = (
  rows: readonly StoredRestriction[],
  categories: readonly string[] | null,
): boolean => categories !== null && rows.some((row) => row.category === null);

const groundsOf = (rows: readonly StoredRestriction[]): readonly RestrictionGround[] =>
  [...new Set(rows.map((row) => row.ground))].sort();

// Whether a restriction of the ground and categories holds the row.
const holds = (
  { ground, categories }: Pick<ProcessingRestriction, "ground" | "categories">,
  row: StoredRestriction,
): boolean =>
  ground === row.ground &&
  (categories === null || categories.some((category) => category === row.category));

// A lift takes what it names, but what a restriction dated after it names, and what the latest
// restriction or lift held says it left: that was restricted again since, by a change the store
// may not hold. An intention on the database it was written on is committed while nothing overtook
// it; on a copy from before it that holds no later restriction or lift, always, as a restriction
// is.
const liftedAgain = (
  entry: Restricting,
  { payload: { grounds, categories, restrictions } }: Lifted,
  { changes, rows, since }: AgainState,
): Again | Refused | null => {
  if (entry.committed === false && since !== null) {
    const lifting = rows.filter(matchesAny(grounds, categories));
    return since.length === 0 &&
      sameAs(groundsOf(lifting), grounds) &&
      sameAs(
        processingRestrictionsOf(rows.filter((row) => !lifting.includes(row))),
        restrictions,
      ) &&
      !refusesCategories(rows, categories)
      ? { kind: "lift", lifting, left: [], latest: false, lifts: "planned" }
      : OVERTAKEN;
  }
  const later = settledAfter(changes, entry).map(changeOf) as readonly (Restricted | Lifted)[];
  const left = later.at(-1)?.payload.restrictions ?? [];
  const lifting = rows
    .filter(matchesAny(grounds, categories))
    .filter(
      (row) =>
        !left.some((held) => holds(held, row)) &&
        !later.some(
          (since) => since.type === PROCESSING_RESTRICTED_EVENT && holds(since.payload, row),
        ),
    );
  const latest = later.length === 0;
  const due = latest
    ? entry.committed === false || !sameAs(processingRestrictionsOf(rows), restrictions)
    : lifting.length > 0;
  if (!due) return null;
  const lifted = groundsOf(lifting);
  return {
    kind: "lift",
    lifting,
    left: left.filter(({ ground }) => lifted.includes(ground)),
    latest,
    lifts: "replayed",
  };
};

// An announcement schedules the lifts no change dated after it called off, made or announced
// again, whether or not the person holds what it names yet: on a copy, the restriction it was
// announced of may be committed again after it. An intention on the database it was written on is
// committed while nothing overtook it.
const announcedAgain = (
  entry: Restricting,
  restriction: Announced,
  { changes, rows, since }: AgainState,
): Again | Refused | null => {
  const { grounds, categories } = restriction.payload;
  const matching = rows.filter(matchesAny(grounds, categories));
  if (entry.committed === false && since !== null) {
    return since.length === 0 &&
      sameAs(groundsOf(matching), grounds) &&
      !refusesCategories(rows, categories)
      ? { kind: "announce", lifts: "planned" }
      : OVERTAKEN;
  }
  const later = changes.filter((event) => isLater(event, entry));
  const keys = liftKeysOf(restriction).filter(
    ([ground, category]) =>
      !liftedBy(later, ground, category) &&
      !later.some((event) => {
        const since = changeOf(event);
        return since.type === PROCESSING_RESTRICTED_EVENT
          ? since.payload.ground === ground
          : since.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT &&
              liftKeysOf(since).some((key) => key[0] === ground && key[1] === category);
      }),
  );
  return keys.length === 0 ? null : { kind: "announce", lifts: "replayed" };
};

// Written by no intention of this runtime, which says where the database stood.
const unplaced = (entry: Restricting): boolean =>
  entry.committed === false && entry.reached === undefined;

// What committing again an entry the store does not hold does, `null` when it would change
// nothing.
const planAgain = (entry: Restricting, state: AgainState): Again | Refused | null => {
  const { changes, rows } = state;
  const { restriction } = entry;
  // Committed as it was before intentions said where the database stood, while no later change is
  // held and it would still change the rows.
  if (unplaced(entry)) {
    if (changes.some((event) => isLater(event, entry))) return null;
    if (!stillChanges(entry, rows, pendingLifts(changes))) return null;
    return restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT
      ? { kind: "announce", lifts: "planned" }
      : { kind: "recorded" };
  }
  switch (restriction.type) {
    case PROCESSING_RESTRICTED_EVENT:
      return restrictedAgain(entry, restriction, state);
    case PROCESSING_RESTRICTION_LIFTED_EVENT:
      return liftedAgain(entry, restriction, state);
    default:
      return announcedAgain(entry, restriction, state);
  }
};

type AgainStores = Pick<StorageTransaction, "eventStore" | "persons" | "checkpointStore">;

// What committing again a change that changes nothing by now does: its event alone, and the lifts
// announced as the changes held leave them with it.
const unchanging = ({ type }: LedgerRestriction): Again => {
  switch (type) {
    case PROCESSING_RESTRICTED_EVENT:
      return { kind: "restrict", adds: undefined, latest: false, lifts: "replayed" };
    case PROCESSING_RESTRICTION_LIFTED_EVENT:
      return { kind: "lift", lifting: [], left: [], latest: false, lifts: "replayed" };
    default:
      return { kind: "announce", lifts: "replayed" };
  }
};

const againOn = async (
  stores: AgainStores,
  entry: Restricting,
  stands: Stands | undefined,
): Promise<Again | Refused | null> => {
  // Refused by the change that gave it up, or by a reconciliation that found it overtaken.
  if (
    entry.committed === false &&
    (await stores.checkpointStore.get(refusalRowOf(entry.eventId))) > 0
  ) {
    return null;
  }
  const [rows, changes] = await stateOf(stores, entry.personId);
  if (changes.some((event) => event.id === entry.eventId)) return null;
  const { reached } = entry;
  const since =
    stands === "written" && reached !== undefined
      ? changes.filter((event) => event.position > reached.position)
      : null;
  const behind = stands === "behind";
  const again = planAgain(entry, { rows, changes: [...changes].sort(byDate), since, behind });
  return again === null && behind && !unplaced(entry) ? unchanging(entry.restriction) : again;
};

export interface RestrictionDueFunction {
  (stores: AgainStores, entry: Restricting): Promise<boolean>;
}

// Whether committing the entry again changes anything, read on the stores given, of which nothing
// says where they stand by it.
export const restrictionDue: RestrictionDueFunction = async (stores, entry) =>
  (await againOn(stores, entry, undefined)) !== null;

// The lifts announced that the changes leave pending, in the order of their dates. A restriction
// calls off those of its ground; a lift takes those of what it names, and of the whole ground it
// left nothing of.
const replayLifts = async (
  transaction: StorageTransaction,
  personId: string,
  changes: readonly StoredEvent[],
): Promise<void> => {
  const announced = new Set<string>();
  const pending = new Map<string, readonly [StoredEvent, Announced, LiftKey]>();
  const drop = (takes: (key: LiftKey) => boolean): void => {
    for (const [id, [, , key]] of pending) if (takes(key)) pending.delete(id);
  };
  for (const event of changes) {
    const restriction = changeOf(event);
    switch (restriction.type) {
      case PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT:
        for (const key of liftKeysOf(restriction)) {
          const id = liftRestrictionKey(personId, ...key);
          announced.add(id);
          pending.set(id, [event, restriction, key]);
        }
        break;
      case PROCESSING_RESTRICTED_EVENT:
        drop(([ground]) => ground === restriction.payload.ground);
        break;
      default: {
        const { grounds, categories, restrictions } = restriction.payload;
        drop(
          ([ground, category]) =>
            grounds.includes(ground) &&
            (categories === null ||
              sinceOf(restrictions, ground) === undefined ||
              categories.some((lifted) => lifted === category)),
        );
      }
    }
  }
  // Whatever the change just committed did to them: one dated after it may have announced them.
  for (const id of announced) if (!pending.has(id)) await transaction.scheduler.cancel(id);
  for (const [event, restriction, key] of pending.values()) {
    await scheduleLifts(transaction, event, restriction, [key]);
  }
};

// The rows the changes leave, in the order of their dates, each since the restriction that added
// it: those of the changes the stream holds, which may lack older ones.
const rowsLeftBy = (changes: readonly StoredEvent[]): readonly StoredRestriction[] => {
  let rows: readonly StoredRestriction[] = [];
  for (const event of changes) {
    const restriction = changeOf(event);
    if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
      const { ground, categories } = restriction.payload;
      rows = restricted(rows, ground, categories, event.timestamp) ?? rows;
    } else if (restriction.type === PROCESSING_RESTRICTION_LIFTED_EVENT) {
      const { grounds, categories } = restriction.payload;
      rows = rows.filter((row) => !matchesAny(grounds, categories)(row));
    }
  }
  return rows;
};

// Since when the person holds each row, which a change committed again out of the order of the
// dates could not tell: since the restriction that added it, when the stream holds it, and on each
// ground no earlier than the latest restriction or lift says the ground is held since, with one
// row since then.
const replaySince = async (
  transaction: StorageTransaction,
  personId: string,
  rows: readonly StoredRestriction[],
  changes: readonly StoredEvent[],
): Promise<void> => {
  const added = rowsLeftBy(changes);
  const latest = changes.findLast(
    (event) => event.type !== PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  );
  const left =
    latest === undefined ? [] : (changeOf(latest) as Restricted | Lifted).payload.restrictions;
  for (const ground of groundsOf(rows)) {
    const on = rows
      .filter((row) => row.ground === ground)
      .map((row) => ({
        row,
        since:
          added.find((known) => known.ground === ground && known.category === row.category)
            ?.since ?? row.since,
      }));
    const held = sinceOf(left, ground);
    const dated = on.map(({ row, since }) => ({
      row,
      since: held !== undefined && since < held ? held : since,
    }));
    const oldest = dated.map(({ since }) => since).sort()[0];
    for (const { row, since } of dated) {
      const at = held !== undefined && since === oldest ? held : since;
      if (at === row.since) continue;
      const categories = row.category === null ? null : [row.category];
      await transaction.persons.unrestrict(personId, { ground, categories });
      await transaction.persons.restrict(personId, { ground, categories, since: new Date(at) });
    }
  }
};

// What a change committed again on a copy leaves once its event is in the stream, decided by every
// change the stream holds, in the order of their dates, since the ledger hands them out in the
// order it took them.
const replay = async (transaction: StorageTransaction, personId: string): Promise<void> => {
  const [rows, unordered] = await stateOf(transaction, personId);
  const changes = [...unordered].sort(byDate);
  await replayLifts(transaction, personId, changes);
  await replaySince(transaction, personId, rows, changes);
};

/**
 * Commits again a change of restrictions the ledger holds and the store does not, with its id and
 * time, and resolves to the event it appended, decided in the transaction that commits it. A
 * restriction adds what it names, beside what the person holds; a lift takes what it names; an
 * announcement schedules its lifts. An intention whose commit never happened is committed the same
 * way, since it is what was asked. Resolves `null` for one not due. An intention another change
 * overtook on the database it was written on is refused there instead: a lift or its announcement
 * is left to whoever asked, and resolves `null`; a restriction is asked again under a new
 * intention, unless a lift of its ground was made or announced since, and resolves to the event
 * that appended, if any.
 */
export const restrictAgain: RestrictAgainFunction = async ({
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  intentions,
  entry,
  stands,
  actor,
  portOf,
}) => {
  const { personId, eventId, forgottenAt, restriction } = entry;
  const refuse = (transaction: StorageTransaction): Promise<void> =>
    transaction.checkpointStore.set(refusalRowOf(eventId), Date.parse(forgottenAt));
  const committed = await transactRetrying({
    storage,
    concurrencyRetries,
    work: async (transaction): Promise<StoredEvent | typeof ANEW | null> => {
      const again = await againOn(transaction, entry, stands);
      if (again === null || again === ANEW) return again;
      if (again === OVERTAKEN) {
        await refuse(transaction);
        return null;
      }
      const before = await transaction.persons.restrictions(personId);
      // What a change recorded of the person's restrictions, beside what they hold: what they
      // lack of it.
      const add = async (recorded: readonly ProcessingRestriction[]): Promise<void> => {
        for (const held of recorded) {
          await transaction.persons.restrict(personId, { ...held, since: new Date(held.since) });
        }
      };
      if (
        again.kind === "recorded" &&
        restriction.type !== PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT
      ) {
        await transaction.persons.unrestrict(personId, { categories: null });
        await add(restriction.payload.restrictions);
      }
      if (again.kind === "restrict" && restriction.type === PROCESSING_RESTRICTED_EVENT) {
        const { ground, restrictions } = restriction.payload;
        if (again.adds !== undefined) {
          await transaction.persons.restrict(personId, {
            ground,
            categories: again.adds,
            since: new Date(forgottenAt),
          });
        }
        await add(again.latest ? restrictions : []);
      }
      if (again.kind === "lift" && restriction.type === PROCESSING_RESTRICTION_LIFTED_EVENT) {
        const { restrictions } = restriction.payload;
        for (const ground of groundsOf(again.lifting)) {
          const on = again.lifting.filter((row) => row.ground === ground);
          await transaction.persons.unrestrict(personId, {
            ground,
            categories: on.some((row) => row.category === null)
              ? null
              : on.map((row) => row.category as string),
          });
        }
        await add([...(again.latest ? restrictions : []), ...again.left]);
      }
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
        await scheduleLifts(transaction, event, restriction, liftKeysOf(restriction));
      } else if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
        const { ground, categories } = restriction.payload;
        await callOffLifts(transaction, personId, ground, before, categories);
      } else {
        await lifted(transaction, event, restriction.payload, before, clock.now());
      }
      if (again.kind !== "recorded" && again.lifts === "replayed") {
        await replay(transaction, personId);
      }
      return event;
    },
  });
  if (committed !== ANEW) return committed;
  if (restriction.type !== PROCESSING_RESTRICTED_EVENT) return null;
  // Refused only once asked again: a process that stops in between asks again, which adds nothing
  // to what it already restricted.
  const { ground, categories } = restriction.payload;
  const { event } = await change({
    storage,
    ids,
    clock,
    logger,
    concurrencyRetries,
    intentions,
    portOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: undefined,
    plan: restrictionPlan(personId, ground, categories),
  });
  await transactRetrying({ storage, concurrencyRetries, work: refuse });
  return event;
};
