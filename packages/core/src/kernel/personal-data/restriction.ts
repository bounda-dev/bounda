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
export const restricted = (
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

export const matchesAny =
  (grounds: readonly RestrictionGround[], categories: readonly string[] | null) =>
  (row: StoredRestriction): boolean =>
    grounds.some((ground) => matches(ground, categories)(row));

export const sameAs = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface RestrictionArgsBase {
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

export type Announced = Extract<
  LedgerRestriction,
  { readonly type: typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT }
>;

export type LiftKey = readonly [ground: RestrictionGround, category: string | null];

export const liftKeysOf = ({ payload: { grounds, categories } }: Announced): readonly LiftKey[] =>
  grounds.flatMap((ground) =>
    (categories ?? [null]).map((category): LiftKey => [ground, category]),
  );

// One entry per category announced, so a later announcement on the ground adds its own rather
// than replacing what the person was told before.
export const scheduleLifts = async (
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
export const callOffLifts = (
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
export const lifted = async (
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

export const changeOf = (event: StoredEvent): LedgerRestriction =>
  ({ type: event.type, payload: event.payload }) as LedgerRestriction;

// The lifts announced on each ground since the last restriction on it, which calls them all off,
// by category, `null` for the whole ground, as `scheduleLifts` keys their entries. One that came
// due or whose category was lifted meanwhile lifts nothing more, which `liftsPending` tells from
// the rows.
export const pendingLifts = (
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

export type PendingLifts = ReadonlyMap<RestrictionGround, ReadonlySet<string | null>>;

// Whether a lift announced on the ground would still lift something of the rows, which hold the
// ground: the whole of it, or a category it still holds.
export const liftsPending = (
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
export const restrictedBy = (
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

export type Dated = Pick<ForgetLedgerEntry, "eventId" | "forgottenAt">;

// In the ledger's order: by time, then by id.
export const isLater = (event: Pick<StoredEvent, "id" | "timestamp">, entry: Dated): boolean =>
  event.timestamp > entry.forgottenAt ||
  (event.timestamp === entry.forgottenAt && byCodeUnit(event.id, entry.eventId) > 0);

const byDate = (a: StoredEvent, b: StoredEvent): number =>
  byCodeUnit(a.timestamp, b.timestamp) || byCodeUnit(a.id, b.id);

// The person's rows, and the changes of their restrictions their stream holds, in the order of
// their dates: the order they committed in, which is not the stream's on a copy that committed
// them again in the order the ledger took them.
export const stateOf = async (
  { persons, eventStore }: RestrictionState,
  personId: string,
): Promise<readonly [readonly StoredRestriction[], readonly StoredEvent[]]> => {
  const rows = await persons.restrictions(personId);
  const { events } = await eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return [rows, events.filter((event) => RESTRICTION_TYPES.has(event.type)).sort(byDate)];
};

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

// A change given up for the one its rows plan now.
const GIVEN_UP = "given-up";

// The change is planned on the rows as they stand, written to the ledger with the id and time its
// event will have, and committed while the rows still plan the same and no other change of the
// person's restrictions committed since; anything else plans it again, under a new intention, as a
// forgetting that finds a key given meanwhile does. The intention given up is refused where the
// transaction that found it so commits, so nothing commits it again though the rows come back to
// what it was planned on, and withdrawn in the ledger, for a copy restored from before that.
export const change = async ({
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
    const head = changes.at(-1);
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
    const changed = await throughFreeze<Changed | typeof GIVEN_UP>({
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
          work: async (transaction): Promise<Changed | typeof GIVEN_UP> => {
            const [held, since] = await stateOf(transaction, personId);
            // Committed meanwhile by a reconciliation that read the intention.
            const done = since.find((event) => event.id === id && event.timestamp === at);
            if (done !== undefined) return { event: done, version: done.version };
            if (planned === null) {
              if (plan(held, at, pendingLifts(since)) !== null) return GIVEN_UP;
              return { event: null, version: await versionOf(transaction, personId) };
            }
            // Refused meanwhile by a reconciliation that found it overtaken.
            if ((await transaction.checkpointStore.get(refusalRowOf(id))) > 0) return GIVEN_UP;
            let now: Planned | null;
            try {
              now = plan(held, at, pendingLifts(since));
            } catch {
              // Rows that refuse it give it up as rows that plan another do: the plan that
              // follows rejects with what they refuse it for.
              now = null;
            }
            if (
              now === null ||
              !sameAs(now.restriction, planned.restriction) ||
              since.at(-1)?.id !== head?.id
            ) {
              await transaction.checkpointStore.set(refusalRowOf(id), Date.parse(at));
              return GIVEN_UP;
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
    if (changed !== GIVEN_UP) return changed;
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
  }
};

export const restrictionPlan =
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

export const groundsOf = (rows: readonly StoredRestriction[]): RestrictionGround[] =>
  [...new Set(rows.map((row) => row.ground))].sort();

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
      grounds: groundsOf(lifting),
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
      const grounds = groundsOf(rows.filter(matches(ground, categories)));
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

// Whether the announcement that scheduled a lift still stands, for every category the entry names:
// no restriction of its ground committed since, which calls it off though a worker had claimed
// the entry before the restriction cancelled it.
const announcedStill = (
  pending: PendingLifts,
  { ground, categories }: Pick<LiftRestrictionPayload, "ground" | "categories">,
): boolean =>
  (categories ?? [null]).every((category) => pending.get(ground)?.has(category) === true);

/**
 * Lifts what an announcement scheduled, once its notice has run: what still matches then, and
 * nothing once a `restrict` on the ground since called the announcement off.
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
  const lift = liftPlan(clock, personId, payload.ground, payload.categories);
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
    plan: (rows, _at, pending) => (announcedStill(pending, payload) ? lift(rows) : null),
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

export interface RestrictionSettledFunction {
  (events: readonly StoredEvent[], entry: Dated): boolean;
}

// Whether the person's events hold the change of restrictions the entry records, or one after it.
export const restrictionSettled: RestrictionSettledFunction = (events, entry) =>
  events.some(
    (event) =>
      RESTRICTION_TYPES.has(event.type) && (event.id === entry.eventId || isLater(event, entry)),
  );
