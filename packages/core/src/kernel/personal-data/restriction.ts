import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { type LooseDurationInput, parseDuration } from "../../contracts/duration.ts";
import { CategoryAheadError, ValidationError } from "../../contracts/errors.ts";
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
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { actedBy, causedBy, startedBy } from "../shared/causation.ts";
import { appendSystemEvent } from "../system-events.ts";
import type { ChangeReport } from "./access.ts";
import {
  type CategoryNames,
  checkCategoryNames,
  type PersonalCategories,
  type PersonalCategory,
  type StoredCategoryName,
} from "./categories.ts";
import type { AskedRestriction, ChangeBeforeLift, ForgetIntentions } from "./intention.ts";
import { categoriesOfEntry } from "./named-categories.ts";
import { type RestrictionCell, restrictionCells } from "./restriction-cells.ts";
import {
  type AnnouncedLift,
  liftsAnnounced,
  namedUnmade,
  names,
  restrictionsAfter,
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

// Whether the person's restrictions cover one of the ground and categories already.
const covers = (
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
): boolean => {
  const on = rows.filter((row) => row.ground === ground);
  return (
    on.some((row) => row.category === null) ||
    (categories?.every((category) => on.some((row) => row.category === category)) ?? false)
  );
};

// What an event says of the person's restrictions once one of the ground and categories adds its
// rows to theirs, which it does whether or not they covered it.
const restrictedWith = (
  rows: readonly RestrictionCell[],
  ground: RestrictionGround,
  categories: readonly string[] | null,
  since: string,
): readonly ProcessingRestriction[] =>
  processingRestrictionsOf([
    ...rows,
    ...(categories ?? [null]).map((category) => ({ ground, category, since })),
  ]);

interface RestrictionArgsBase {
  readonly storage: Pick<Storage, "transact" | "persons" | "eventStore">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly personId: string;
  readonly actor?: string | undefined;
  /**
   * The categories the app has, which `categories` must name, as must a change a lift commits
   * first.
   */
  readonly categories: CategoryNames;
  // The key a port goes by now, of any it had: the recipients told are addressed by it.
  readonly addressOf: CurrentAddressFunction;
}

interface Lifting {
  /**
   * Where the person's restrictions and the lifts announced of them are read of the ledger's
   * stores, of which a lift commits those the database lacks before it plans.
   */
  readonly intentions: Pick<ForgetIntentions, "asked">;
}

export interface RestrictProcessingArgs extends RestrictionArgsBase {
  readonly categories: Pick<PersonalCategories, "of" | "declared" | "laws">;
  /**
   * Where the restriction is recorded before it commits, as a forgetting is.
   */
  readonly intentions: Pick<ForgetIntentions, "record">;
  readonly options: RestrictOptions;
  readonly report?: ChangeReport<NonNullable<RestrictAccess["detail"]>>;
}

export interface RestrictProcessingFunction {
  (args: RestrictProcessingArgs): Promise<StoredDispatch>;
}

export interface UnrestrictProcessingArgs extends RestrictionArgsBase, Lifting {
  readonly options: UnrestrictOptions;
  readonly report?: ChangeReport<NonNullable<UnrestrictAccess["detail"]>>;
}

export interface UnrestrictProcessingFunction {
  (args: UnrestrictProcessingArgs): Promise<StoredDispatch>;
}

export interface LiftAnnouncedArgs extends Omit<RestrictionArgsBase, "actor">, Lifting {
  readonly payload: LiftRestrictionPayload;
  /**
   * The context the lift was scheduled with: whoever announced it lifts it.
   */
  readonly context: CausationContext;
  readonly report?: ChangeReport<NonNullable<UnrestrictAccess["detail"]>>;
  // The key of the scheduler's entry whose claim runs the lift. The lift leaves that entry for the
  // run to complete under its claim: cancelled here, the run would find its claim lost though no
  // other worker took it.
  readonly held?: string | undefined;
}

// The entry whose claim runs a lift. The changes the run commits leave it only while it still
// carries the run's announcement: one another announcement scheduled under the key since is not
// the run's to complete.
export interface HeldLift {
  readonly dedupeKey: string;
  readonly announcement: string;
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

// The lifts announced that stand on the grounds: of each as a whole and of every category of it,
// which is what a restriction of the ground calls off, or of the grounds and categories named
// alone, which is what an announcement of them takes the place of.
const standingOn = (
  { rows, events }: Standing,
  grounds: readonly RestrictionGround[],
  categories: readonly (string | null)[] | null,
): readonly AnnouncedLift[] =>
  liftsAnnounced(events, rows).filter(
    (lift) =>
      grounds.includes(lift.ground) && (categories === null || categories.includes(lift.category)),
  );

const announcementsOf = (lifts: readonly AnnouncedLift[]): readonly string[] =>
  [...new Set(lifts.map(({ announcement }) => announcement))].sort();

// Leaves the scheduler the lifts announced that stand once `event` is among the person's changes
// and its rows are written: of the entries that stood before it, those that no longer do are
// cancelled, but `held`, and one is scheduled for each its announcement did not hold already.
const rescheduleLifts = async (
  transaction: StorageTransaction,
  personId: string,
  { rows, events }: Standing,
  event: StoredEvent,
  held?: HeldLift,
): Promise<void> => {
  const all = [...events, event];
  const keyOf = ({ ground, category }: AnnouncedLift): string =>
    liftRestrictionKey(personId, ground, category);
  const before = scheduledLifts(liftsAnnounced(events, rows));
  const after = scheduledLifts(
    liftsAnnounced(all, await transaction.persons.restrictions(personId)),
  );
  const leaves = async (key: string): Promise<boolean> => {
    if (held?.dedupeKey !== key) return false;
    const entry = await transaction.scheduler.get(key);
    return (
      (entry?.command.payload as LiftRestrictionPayload | undefined)?.announcement ===
      held.announcement
    );
  };
  for (const lift of before) {
    if (!after.some((each) => keyOf(each) === keyOf(lift)) && !(await leaves(keyOf(lift)))) {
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

type RestrictedChange = AskedRestriction["restriction"];

interface Planned {
  readonly restriction: Exclude<LedgerRestriction, RestrictedChange>;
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

interface ConfirmArgs {
  readonly transaction: StorageTransaction;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly addressOf: RestrictionArgsBase["addressOf"];
  readonly asked: Pick<AskedRestriction, "personId" | "eventId" | "forgottenAt" | "restriction">;
  readonly standing: Standing;
  readonly context: CausationContext;
  readonly held?: HeldLift | undefined;
}

// Commits a restriction as it was asked, under the id and time its intention gave it, whatever
// committed since: it adds its own rows, which no change that committed meanwhile made, and calls
// off, with the lifts it found announced, those that stand on its ground now, so the events say
// what the scheduler is left with. In doubt, the person stays restricted.
const confirm = async ({
  transaction,
  ids,
  clock,
  addressOf,
  asked: { personId, eventId, forgottenAt, restriction },
  standing,
  context,
  held,
}: ConfirmArgs): Promise<StoredEvent> => {
  const { ground, categories, callsOff } = restriction.payload;
  // On a copy, a lift announced may be held before the restriction whose row it names, and stands
  // over that row once that one is committed again: this one calls it off too, as it did when it
  // committed after both. One that names a row of this restriction was announced after it
  // committed, so this one never called it off: it stands, whatever else it names.
  const standingNow = liftsAnnounced(standing.events, [
    ...standing.rows,
    ...namedUnmade(standing.events),
  ]).filter((lift) => lift.ground === ground);
  const after = new Set(
    standingNow
      .filter(({ lifts }) => lifts.some(({ by }) => by === eventId))
      .map(({ announcement }) => announcement),
  );
  const found = announcementsOf(standingNow.filter(({ announcement }) => !after.has(announcement)));
  // A lift held that names a row of it took the row after this committed, though a copy reads
  // the lift first: the row is not made again.
  const made = restrictionsAfter([
    ...standing.events,
    { id: eventId, timestamp: forgottenAt, ...restriction },
  ]).rows.filter((row) => row.by === eventId);
  const confirmed: RestrictedChange = {
    type: PROCESSING_RESTRICTED_EVENT,
    payload: {
      personId,
      ground,
      categories,
      callsOff: [...new Set([...callsOff, ...found])].sort(),
      restrictions: processingRestrictionsOf([...standing.rows, ...made]),
    },
  };
  const event = await appendSystemEvent({
    eventStore: transaction.eventStore,
    categories: transaction.personalKeys,
    ids,
    clock,
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    type: confirmed.type,
    payload: await addressed(transaction, confirmed, addressOf),
    person: personId,
    context,
    identity: { id: eventId, timestamp: forgottenAt },
  });
  if (made.length > 0) {
    await transaction.persons.restrict(personId, {
      ground,
      categories: categories && made.map(({ category }) => category as string),
      since: new Date(forgottenAt),
      by: event.id,
    });
  }
  await rescheduleLifts(transaction, personId, standing, event, held);
  return event;
};

// Whether a restriction another change committed for it, a lift that found it asked, still holds
// every row it made, with no lift announced of any: that lift took it otherwise, or is to.
const standsAsAsked = ({ rows, events }: Standing, { id, payload }: StoredEvent): boolean => {
  const { categories } = payload as RestrictedChange["payload"];
  return (
    rows.filter((row) => row.by === id).length === new Set(categories ?? [null]).size &&
    !liftsAnnounced(events, rows).some(({ lifts }) => lifts.some((row) => row.by === id))
  );
};

// What a restriction answers once its event is held, another change having committed it: the
// event while it stands as asked, and `"again"` once a lift took it or is to, so it is asked again.
const answeredBy = (standing: Standing, id: string): Changed | "again" | null => {
  const held = standing.events.find((event) => event.id === id);
  if (held === undefined) return null;
  return standsAsAsked(standing, held) ? { event: held, version: held.version } : "again";
};

interface ChangeArgs {
  readonly storage: RestrictionArgsBase["storage"];
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly concurrencyRetries: number;
  readonly addressOf: RestrictionArgsBase["addressOf"];
  readonly personId: string;
  readonly context: CausationContext;
  readonly changing: (() => void) | undefined;
}

interface RestrictArgs extends ChangeArgs {
  readonly intentions: RestrictProcessingArgs["intentions"];
  /**
   * What it asks of what it reads, dated `at`; `null` when the person's restrictions cover it
   * and no lift is announced of its ground.
   */
  readonly plan: (standing: Standing, at: string) => RestrictedChange | null;
}

// A restriction is written to the ledger with the id and time its event will have, and commits as
// it was asked, whatever committed meanwhile: nothing gives it up, so no intention is left behind
// for a reconciliation to tell from one whose process stopped. One a lift committed for it and
// took, or announced the lift of, while it was on its way is asked again: adding wins. One that
// would add nothing writes no intention, and is asked again if that changed by its transaction.
const restrict = async ({
  storage,
  ids,
  clock,
  concurrencyRetries,
  intentions,
  addressOf,
  personId,
  context,
  changing,
  plan,
}: RestrictArgs): Promise<Changed> => {
  for (;;) {
    const id = ids.next();
    const at = clock.now().toISOString();
    const restriction = plan(await stateOf(storage, personId), at);
    if (restriction !== null) {
      changing?.();
      await intentions.record({
        personId,
        categories: null,
        eventId: id,
        forgottenAt: at,
        reason: "requested",
        restriction,
        ...actedBy(context.actor),
      });
    }
    const changed = await throughFreeze<Changed | "again">({
      // What a freeze committed of the intention, as `restrictAgain` does. One a lift took before
      // the freeze is asked again all the same: the freeze refuses it, and the ledger holds it.
      committed: async () => answeredBy(await stateOf(storage, personId), id),
      work: () =>
        transactRetrying({
          storage,
          concurrencyRetries,
          work: async (transaction): Promise<Changed | "again"> => {
            const standing = await stateOf(transaction, personId);
            if (restriction === null) {
              return plan(standing, at) === null
                ? { event: null, version: await versionOf(transaction, personId) }
                : "again";
            }
            const answered = answeredBy(standing, id);
            if (answered !== null) return answered;
            const event = await confirm({
              transaction,
              ids,
              clock,
              addressOf,
              asked: { personId, eventId: id, forgottenAt: at, restriction },
              standing,
              context,
            });
            return { event, version: event.version };
          },
        }),
    });
    if (changed !== "again") return changed;
  }
};

interface LiftArgs extends ChangeArgs, Lifting {
  readonly logger: Logger;
  readonly categories: CategoryNames;
  /**
   * What the lift, or its announcement, does to what its transaction reads, dated `at`; `null`
   * when it finds nothing to lift.
   */
  readonly plan: (standing: Standing, at: string) => Planned | null;
  readonly held?: HeldLift | undefined;
}

// A lift, and its announcement, writes no intention: it is planned in the transaction that commits
// it, and the ledger reads it committed. One whose commit never happened is not made again, after
// a stop or on a restored copy: in doubt, the person stays restricted. It first commits what the
// ledger holds that the database lacks, the restrictions asked or read committed and the lifts
// announced read committed, which count from then: it lifts the restrictions with the rest, and
// one come due on a restored copy finds the restriction that called it off or the announcement
// that put it off, though no reconciliation read them yet. What the reconciliation leaves for newer
// code it waits for too, committing none of them.
const lift = async ({
  storage,
  ids,
  clock,
  concurrencyRetries,
  logger,
  categories,
  intentions,
  addressOf,
  personId,
  context,
  changing,
  plan,
  held,
}: LiftArgs): Promise<Changed> => {
  const due: ChangeBeforeLift[] = [];
  for (const entry of await intentions.asked(personId)) {
    if (await restrictionDue(storage, entry)) due.push(entry);
  }
  const ahead = due
    .flatMap(categoriesOfEntry)
    .find((category) => categories.of(category) === undefined);
  if (ahead !== undefined) throw new CategoryAheadError(ahead);
  for (const entry of due) {
    changing?.();
    const first = await restrictAgain({
      storage,
      ids,
      clock,
      concurrencyRetries,
      entry,
      addressOf,
      held,
    });
    if (first !== null) {
      logger.info(
        entry.restriction.type === PROCESSING_RESTRICTED_EVENT
          ? "restriction asked committed before a lift"
          : "lift announced committed before a lift",
        { personId, eventId: first.id },
      );
    }
  }
  // Its id and time once it read them: on one clock, it comes after the restrictions it lifts.
  const id = ids.next();
  const at = clock.now().toISOString();
  return transactRetrying({
    storage,
    concurrencyRetries,
    work: async (transaction): Promise<Changed> => {
      const standing = await stateOf(transaction, personId);
      const planned = plan(standing, at);
      if (planned === null) return { event: null, version: await versionOf(transaction, personId) };
      changing?.();
      const event = await appendSystemEvent({
        eventStore: transaction.eventStore,
        categories: transaction.personalKeys,
        ids,
        clock,
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        type: planned.restriction.type,
        payload: await addressed(transaction, planned.restriction, addressOf),
        person: personId,
        context,
        identity: { id, timestamp: at },
      });
      await planned.apply(transaction, event);
      await rescheduleLifts(transaction, personId, standing, event, held);
      return { event, version: event.version };
    },
  });
};

/**
 * Restricts the processing of the person's data on a ground, of some categories or of the person
 * as a whole: written first to the forget ledger when there is one, it records the restriction
 * and appends `ProcessingRestricted` to their stream, in one transaction, as it was asked whatever
 * committed meanwhile, and cancels the lifts announced on that ground, which the event names. A
 * restriction that adds nothing and calls nothing off appends nothing.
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
  addressOf,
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
      (category) => !(known.of(category) as PersonalCategory).pendsObjection,
    );
    if (unweighed.length > 0) {
      const bases = [...new Set(known.laws.flatMap((law) => law.weighed))];
      const are = `${unweighed.join(", ")} ${unweighed.length === 1 ? "is" : "are"} not`;
      if (bases.length === 0) {
        throw new ValidationError(
          `restrict holds objection-pending only for default, since no law the app is under weighs an objection for a category it declares; ${are}${categories === null ? ": name default" : ""}`,
          [{ path: ["categories"], message: "Expected default alone" }],
        );
      }
      const weighed = `${bases.slice(0, -1).join(", ")} or ${bases.at(-1)}`;
      throw new ValidationError(
        `restrict holds objection-pending only for what an objection under article 21(1) reaches and is weighed for, on ${weighed} and not for direct-marketing (article 18(1)(d)); ${are}${categories === null ? ": name the categories the objection reaches" : ""}`,
        [
          {
            path: ["categories"],
            message: `Expected categories on ${weighed}, not for direct-marketing, or default`,
          },
        ],
      );
    }
  }
  const changed = await restrict({
    storage,
    ids,
    clock,
    concurrencyRetries,
    intentions,
    addressOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: ({ rows, events }, at) => {
      const callsOff = announcementsOf(standingOn({ rows, events }, [ground], null));
      if (covers(rows, ground, categories) && callsOff.length === 0) return null;
      return {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId,
          ground,
          categories: categories as readonly StoredCategoryName[] | null,
          callsOff,
          restrictions: restrictedWith(rows, ground, categories, at),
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
 * scheduling, per ground, the lift that long after, in place of those announced of the same
 * before. It writes nothing to the forget ledger before it commits, and first commits the
 * restrictions of the person the ledger holds, asked or read committed, and the lifts announced
 * it read committed, that the database lacks. Rejects with `ValidationError` categories of a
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
  addressOf,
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
  const changed = await lift({
    storage,
    ids,
    clock,
    logger,
    concurrencyRetries,
    categories: known,
    intentions,
    addressOf,
    personId,
    context: startedBy(ids.next(), actor),
    changing: report?.changing,
    plan: ({ rows, events }, at) => {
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
      const grounds = groundsOf(lifting);
      return {
        restriction: {
          type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
          payload: {
            personId,
            grounds,
            categories: categories as readonly StoredCategoryName[] | null,
            liftsAt: new Date(Date.parse(at) + notice).toISOString(),
            lifts: namedBy(lifting),
            replaces: announcementsOf(standingOn({ rows, events }, grounds, categories ?? [null])),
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
 * held, with those of an announcement of the same ground and category that never saw it, and
 * nothing once a `restrict` on the ground called it off or another announcement took its place,
 * though the entry was claimed before. As `unrestrictProcessing`, it first commits what the
 * ledger holds that the database lacks, of which a restriction of its ground calls it off and an
 * announcement of its ground takes its place.
 */
export const liftAnnounced: LiftAnnouncedFunction = async ({
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  categories,
  intentions,
  addressOf,
  personId,
  payload,
  context,
  report,
  held,
}) => {
  const changed = await lift({
    storage,
    ids,
    clock,
    logger,
    concurrencyRetries,
    categories,
    intentions,
    addressOf,
    personId,
    context,
    changing: report?.changing,
    held: held === undefined ? undefined : { dedupeKey: held, announcement: payload.announcement },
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
  // Who commits it again, by hand; `undefined` for the reconciliation. The event names the
  // entry's own actor over it: it commits the change that actor asked for, under its id and time.
  readonly actor?: string | undefined;
  readonly addressOf: RestrictionArgsBase["addressOf"];
  // Set by a lift for the changes it commits before it plans.
  readonly held?: HeldLift | undefined;
}

export interface RestrictAgainFunction {
  (args: RestrictAgainArgs): Promise<StoredEvent | null>;
}

export interface CommitsAgainFunction {
  (entry: Pick<RestrictAgainArgs["entry"], "committed" | "restriction">): boolean;
}

// Whether a database that lacks the entry's change commits it again: a restriction, asked whether
// or not its commit ever happened, and a lift or an announcement the ledger read committed. One of
// those the ledger never read committed may never have happened: in doubt, the person stays
// restricted.
export const commitsAgain: CommitsAgainFunction = ({ committed, restriction }) =>
  restriction.type === PROCESSING_RESTRICTED_EVENT || committed !== false;

export interface RestrictionDueFunction {
  (
    stores: Pick<StorageTransaction, "eventStore">,
    entry: RestrictAgainArgs["entry"],
  ): Promise<boolean>;
}

// Whether committing the entry again changes anything, read on the stores given: the person's
// events lack its change, which `commitsAgain` says a database commits again. No order of the
// ledger's and no clock decides it.
export const restrictionDue: RestrictionDueFunction = async ({ eventStore }, entry) =>
  commitsAgain(entry) &&
  (await eventStore.readOne({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: entry.personId,
    eventId: entry.eventId,
  })) === null;

// The entry's change with the lists changes name now, which one written before lacks: it names
// nothing it calls off or replaces, and an announcement nothing it lifts, as their events read; a
// lift took every row that matched, so it names those of its grounds and categories made by its
// time.
const namedChange = (
  { forgottenAt, restriction }: RestrictAgainArgs["entry"],
  rows: readonly StoredRestriction[],
): LedgerRestriction => {
  if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
    const { callsOff = [] } = restriction.payload;
    return { type: restriction.type, payload: { ...restriction.payload, callsOff } };
  }
  if (restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
    const { lifts = [], replaces = [] } = restriction.payload;
    return { type: restriction.type, payload: { ...restriction.payload, lifts, replaces } };
  }
  const { grounds, categories } = restriction.payload;
  const {
    lifts = namedBy(
      rows.filter(
        (row) =>
          grounds.includes(row.ground) &&
          (categories === null || categories.some((category) => category === row.category)) &&
          Date.parse(row.since) <= Date.parse(forgottenAt),
      ),
    ),
  } = restriction.payload;
  return { type: restriction.type, payload: { ...restriction.payload, lifts } };
};

/**
 * Commits again a change of restrictions the ledger holds and the store does not, with its id and
 * time, and resolves to the event it appended, `null` for one not due, as `restrictionDue` says,
 * decided in the transaction that commits it. Whatever order the changes are committed again in,
 * the person's rows and the lifts the scheduler holds are what the changes of their stream say: a
 * restriction commits as it was asked, calling off, beside what it found when asked, the lifts it
 * finds standing on its ground that do not name it, and a lift takes the rows it names that are
 * held. What an event says the person is left restricted on is told anew, by the rows it is
 * committed on.
 */
export const restrictAgain: RestrictAgainFunction = ({
  storage,
  ids,
  clock,
  concurrencyRetries,
  entry,
  actor,
  addressOf,
  held,
}) => {
  const { personId, eventId, forgottenAt } = entry;
  return transactRetrying({
    storage,
    concurrencyRetries,
    work: async (transaction) => {
      const standing = await stateOf(transaction, personId);
      if (!commitsAgain(entry) || standing.events.some(({ id }) => id === eventId)) return null;
      const context = startedBy(ids.next(), entry.actor ?? actor);
      const restriction = namedChange(entry, standing.rows);
      if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
        const asked = { personId, eventId, forgottenAt, restriction };
        return confirm({ transaction, ids, clock, addressOf, asked, standing, context, held });
      }
      // Only the rows it names: one a restriction made since, though read before it, stays.
      const lifted =
        restriction.type === PROCESSING_RESTRICTION_LIFTED_EVENT
          ? standing.rows.filter(names(restriction.payload.lifts))
          : [];
      const again: Exclude<LedgerRestriction, RestrictedChange> =
        restriction.type === PROCESSING_RESTRICTION_LIFTED_EVENT
          ? {
              type: restriction.type,
              payload: {
                ...restriction.payload,
                restrictions: processingRestrictionsOf(
                  standing.rows.filter((row) => !lifted.includes(row)),
                ),
              },
            }
          : restriction;
      const event = await appendSystemEvent({
        eventStore: transaction.eventStore,
        categories: transaction.personalKeys,
        ids,
        clock,
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        type: again.type,
        payload: await addressed(transaction, again, addressOf),
        person: personId,
        context,
        identity: { id: eventId, timestamp: forgottenAt },
      });
      if (again.type === PROCESSING_RESTRICTION_LIFTED_EVENT) {
        await transaction.persons.unrestrict(personId, lifted);
        await scheduleRetry(transaction, personId, event);
      }
      await rescheduleLifts(transaction, personId, standing, event, held);
      return event;
    },
  });
};
