import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  BOUNDA_AGGREGATE,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import type { ProcessingRestriction, RestrictionGround } from "../../modules/personal-data.ts";
import { addressed } from "../recipients/addressing.ts";
import { startedBy } from "../shared/causation.ts";
import { appendSystemEvent } from "../system-events.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import {
  type Announced,
  callOffLifts,
  change,
  changeOf,
  type Dated,
  groundsOf,
  isLater,
  type LiftKey,
  lifted,
  liftKeysOf,
  liftRestrictionKey,
  liftsPending,
  matchesAny,
  type PendingLifts,
  pendingLifts,
  processingRestrictionsOf,
  type RestrictionArgsBase,
  restricted,
  restrictedBy,
  restrictionPlan,
  sameAs,
  scheduleLifts,
  stateOf,
} from "./restriction.ts";
import { transactRetrying } from "./transact.ts";

type Restricting = ForgetLedgerEntry & { readonly restriction: LedgerRestriction };

// Where the database stands by an entry its reconciliation reads. `written`, of an intention:
// where it was written, or past it, having gone back to no copy since, so it finds the rows it was
// planned on, or others that overtook it. `behind`: a copy from before the entry, where every
// change the ledger holds is committed again, one that changes nothing by now too: a change
// committed after it may be dated before it, and is decided by the changes the stream holds. Left
// out by a hand that applies the entry, which knows neither: a change dated after the entry that
// the stream holds supersedes it then.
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
  // As `stateOf` gives them.
  readonly changes: readonly StoredEvent[];
  readonly rows: readonly StoredRestriction[];
  // Whether the database is a copy from before the entry.
  readonly behind: boolean;
}

// What committing an entry again does to the person's rows, before its event. Nothing here takes
// a restriction away but a lift of what it names: what an entry recorded of the person's other
// restrictions only gives what they lack, since an intention's is what it was planned on, not
// what the person holds.
interface Again {
  // The rows it takes.
  readonly takes: readonly StoredRestriction[];
  // What it restricts, beside what the person holds.
  readonly gives: readonly ProcessingRestriction[];
}

// A change that changes no row: its event alone.
const UNCHANGING: Again = { takes: [], gives: [] };

// An intention another change overtook on the database it was written on, as its own transaction
// would have found it: one committed since, or rows that no longer plan it as it was recorded.
// Nothing commits it.
const OVERTAKEN = "overtaken";

// A restriction so overtaken, with no lift of its ground made or announced since: asked again, as
// its request would have, since what a person is restricted on is not lost to a process that
// stopped. After such a lift it would restrict again what was lifted knowing nothing of it.
interface Anew {
  readonly anew: Pick<ProcessingRestriction, "ground" | "categories">;
}

type Refused = typeof OVERTAKEN | Anew;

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

// What of the restrictions the rows lack.
const lackedOf = (
  rows: readonly StoredRestriction[],
  restrictions: readonly ProcessingRestriction[],
): readonly ProcessingRestriction[] =>
  restrictions.filter(
    ({ ground, categories, since }) => restricted(rows, ground, categories, since) !== null,
  );

// What a restriction dated as the entry gives: what it names that no lift dated after it took,
// since then.
const givenBy = (
  changes: readonly StoredEvent[],
  entry: Dated,
  { ground, categories }: Restricted["payload"],
): ProcessingRestriction => {
  const later = settledAfter(changes, entry);
  return {
    ground,
    categories:
      categories === null
        ? liftedBy(later, ground, null)
          ? []
          : null
        : categories.filter((category) => !liftedBy(later, ground, category)),
    since: entry.forgottenAt,
  };
};

// An intention on the database it was written on, as its own transaction would have found it:
// committed while no change of the person's restrictions committed since, and the rows plan it as
// it was recorded. Nor is it committed before a change dated after it, which committed between its
// plan and the ledger taking it: the dates would not follow the commits. A lift of categories, or
// its announcement, is refused by a person restricted as a whole on any ground, as `unrestrict`
// refuses it: the entry does not say which it was asked of.
const settledAgain = (
  entry: Restricting,
  { rows, changes }: AgainState,
  since: readonly StoredEvent[],
): Again | Refused => {
  const { forgottenAt, restriction } = entry;
  const latest = since.length === 0 && !changes.some((event) => isLater(event, entry));
  if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
    const { ground, categories, restrictions } = restriction.payload;
    const after = restrictedBy(rows, ground, categories, forgottenAt, pendingLifts(changes));
    if (latest && after !== null && sameAs(processingRestrictionsOf(after), restrictions)) {
      return { ...UNCHANGING, gives: [{ ground, categories, since: forgottenAt }] };
    }
    return since.some((event) => {
      const change = changeOf(event);
      return change.type !== PROCESSING_RESTRICTED_EVENT && change.payload.grounds.includes(ground);
    })
      ? OVERTAKEN
      : { anew: { ground, categories } };
  }
  const { grounds, categories } = restriction.payload;
  const takes = rows.filter(matchesAny(grounds, categories));
  const planned =
    latest &&
    sameAs(groundsOf(takes), grounds) &&
    !(categories !== null && rows.some((row) => row.category === null));
  if (restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
    return planned ? UNCHANGING : OVERTAKEN;
  }
  const left = processingRestrictionsOf(rows.filter((row) => !takes.includes(row)));
  return planned && sameAs(left, restriction.payload.restrictions)
    ? { ...UNCHANGING, takes }
    : OVERTAKEN;
};

// A restriction gives what no lift dated after it took and, while no restriction or lift dated
// after it is held, what it recorded of the person's other restrictions. It is due while the
// person lacks any of that, or a lift is announced of its ground, which it calls off.
const restrictedAgain = (
  entry: Restricting,
  { payload }: Restricted,
  { changes, rows }: AgainState,
): Again | null => {
  const gives = lackedOf(rows, [
    givenBy(changes, entry, payload),
    ...(settledAfter(changes, entry).length === 0 ? payload.restrictions : []),
  ]);
  return gives.length > 0 || liftsPending(pendingLifts(changes), rows, payload.ground)
    ? { ...UNCHANGING, gives }
    : null;
};

// A lift takes what it names, and gives what each restriction dated after it gives, so what it
// took that was restricted again since comes back, and, while no restriction or lift dated after
// it is held, what it recorded of the person's other restrictions.
const liftedAgain = (
  entry: Restricting,
  { payload: { grounds, categories, restrictions } }: Lifted,
  { changes, rows }: AgainState,
): Again | null => {
  const later = settledAfter(changes, entry);
  const since = later.flatMap((event) => {
    const change = changeOf(event);
    return change.type === PROCESSING_RESTRICTED_EVENT
      ? [givenBy(changes, { eventId: event.id, forgottenAt: event.timestamp }, change.payload)]
      : [];
  });
  const takes = rows.filter(matchesAny(grounds, categories));
  const gives = lackedOf(
    rows.filter((row) => !takes.includes(row)),
    later.length === 0 ? restrictions : since,
  );
  return takes.length > 0 || gives.length > 0 ? { takes, gives } : null;
};

// An announcement changes no row: an intention is due while the person holds something it would
// lift, one the ledger read committing whatever they hold.
const announcedAgain = (
  entry: Restricting,
  { payload: { grounds, categories } }: Announced,
  { rows }: AgainState,
): Again | null =>
  entry.committed === false && !rows.some(matchesAny(grounds, categories)) ? null : UNCHANGING;

// Written by no intention of this runtime, which says where the database stood.
const unplaced = (entry: Restricting): boolean =>
  entry.committed === false && entry.reached === undefined;

// What committing again an entry the store does not hold does, `null` when it would change
// nothing. `since` holds the changes committed since an intention was written, on the database it
// was written on; `null` on any other, which cannot tell them.
const planAgain = (
  entry: Restricting,
  state: AgainState,
  since: readonly StoredEvent[] | null,
): Again | Refused | null => {
  const { changes, rows, behind } = state;
  const { restriction } = entry;
  const superseded = changes.some((event) => isLater(event, entry));
  // Committed as it was before intentions said where the database stood: while no later change is
  // held and it would still change the rows, which are left as it recorded them.
  if (unplaced(entry)) {
    if (superseded || !stillChanges(entry, rows, pendingLifts(changes))) return null;
    return restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT
      ? UNCHANGING
      : { takes: rows, gives: restriction.payload.restrictions };
  }
  if (since !== null) return settledAgain(entry, state, since);
  if (superseded && !behind) return null;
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

// An entry read on the database it was written on, which says where that stood: decided there as
// its own transaction would have, which does nothing else.
const settles = (
  entry: Restricting,
  stands: Stands | undefined,
): entry is Restricting & Required<Pick<Restricting, "reached">> =>
  stands === "written" && entry.reached !== undefined;

const againOn = async (
  stores: AgainStores,
  entry: Restricting,
  stands: Stands | undefined,
): Promise<Again | Refused | null> => {
  // Refused by the change that gave it up, or by a reconciliation that found it overtaken.
  if ((await stores.checkpointStore.get(refusalRowOf(entry.eventId))) > 0) return null;
  const [rows, held] = await stateOf(stores, entry.personId);
  if (held.some((event) => event.id === entry.eventId)) return null;
  const since = settles(entry, stands)
    ? held.filter((event) => event.position > entry.reached.position)
    : null;
  const behind = stands === "behind";
  const again = planAgain(entry, { rows, changes: held, behind }, since);
  // On a copy every change is committed again, one that changes nothing by now too.
  return again === null && behind && !unplaced(entry) ? UNCHANGING : again;
};

export interface RestrictionDueFunction {
  (stores: AgainStores, entry: Restricting): Promise<boolean>;
}

// Whether committing the entry again changes anything, read on the stores given, of which nothing
// says where they stand by it.
export const restrictionDue: RestrictionDueFunction = async (stores, entry) =>
  (await againOn(stores, entry, undefined)) !== null;

// The row alone, as the store takes it or gives it.
const cellOf = ({
  ground,
  category,
}: StoredRestriction): Pick<ProcessingRestriction, "ground"> & {
  readonly categories: readonly string[] | null;
} => ({ ground, categories: category === null ? null : [category] });

// What a change committed again leaves of the lifts announced, and since when each row is held,
// once its event is in the stream: decided by every change the stream holds, in the order of their
// dates, since the ledger hands them out to a copy in the order it took them. A restriction calls
// off the lifts announced of its ground; a lift takes those of what it names, and of a ground it
// leaves nothing of. A row is held since the restriction that added it, when the stream holds it.
const replay = async (transaction: StorageTransaction, personId: string): Promise<void> => {
  const [rows, changes] = await stateOf(transaction, personId);
  let left: readonly StoredRestriction[] = [];
  const announced = new Set<string>();
  const pending = new Map<string, readonly [StoredEvent, Announced, LiftKey]>();
  const drop = (takes: (key: LiftKey) => boolean): void => {
    for (const [id, [, , key]] of pending) if (takes(key)) pending.delete(id);
  };
  for (const event of changes) {
    const restriction = changeOf(event);
    if (restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
      for (const key of liftKeysOf(restriction)) {
        const id = liftRestrictionKey(personId, ...key);
        announced.add(id);
        pending.set(id, [event, restriction, key]);
      }
    } else if (restriction.type === PROCESSING_RESTRICTED_EVENT) {
      const { ground, categories } = restriction.payload;
      left = restricted(left, ground, categories, event.timestamp) ?? left;
      drop(([of]) => of === ground);
    } else {
      const { grounds, categories } = restriction.payload;
      const kept = left.filter((row) => !matchesAny(grounds, categories)(row));
      left = kept;
      drop(
        ([ground, category]) =>
          liftedBy([event], ground, category) || !kept.some((row) => row.ground === ground),
      );
    }
  }
  // Whatever the change just committed did to them: one dated after it may have announced them.
  for (const id of announced) await transaction.scheduler.cancel(id);
  for (const [event, restriction, key] of pending.values()) {
    await scheduleLifts(transaction, event, restriction, [key]);
  }
  for (const row of rows) {
    const since = left.find(
      (known) => known.ground === row.ground && known.category === row.category,
    )?.since;
    if (since === undefined || since === row.since) continue;
    await transaction.persons.unrestrict(personId, cellOf(row));
    await transaction.persons.restrict(personId, { ...cellOf(row), since: new Date(since) });
  }
};

/**
 * Commits again a change of restrictions the ledger holds and the store does not, with its id and
 * time, and resolves to the event it appended, decided in the transaction that commits it. A
 * restriction adds what it names, beside what the person holds; a lift takes what it names; an
 * announcement schedules its lifts. The event of a restriction or a lift says what the person
 * holds once it is done, whatever the entry recorded. An intention whose commit never happened is
 * committed the same way, since it is what was asked. Resolves `null` for one not due. An
 * intention another change overtook on the database it was written on is refused there instead: a
 * lift or its announcement is left to whoever asked, and resolves `null`; a restriction is asked
 * again under a new intention, unless a lift of its ground was made or announced since, and
 * resolves to the event that appended, if any.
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
    work: async (transaction): Promise<StoredEvent | Anew | null> => {
      const again = await againOn(transaction, entry, stands);
      if (again === null) return null;
      if (again === OVERTAKEN) {
        await refuse(transaction);
        return null;
      }
      if ("anew" in again) return again;
      const before = await transaction.persons.restrictions(personId);
      for (const row of again.takes) await transaction.persons.unrestrict(personId, cellOf(row));
      for (const given of again.gives) {
        await transaction.persons.restrict(personId, { ...given, since: new Date(given.since) });
      }
      // The read side keeps what the last restriction or lift its stream holds says, and what an
      // entry recorded is what the person held where it was planned.
      const left = processingRestrictionsOf(await transaction.persons.restrictions(personId));
      const done: LedgerRestriction =
        restriction.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT
          ? restriction
          : ({
              ...restriction,
              payload: { ...restriction.payload, restrictions: left },
            } as LedgerRestriction);
      const event = await appendSystemEvent({
        eventStore: transaction.eventStore,
        categories: transaction.personalKeys,
        ids,
        clock,
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        type: restriction.type,
        payload: await addressed(transaction, done, portOf),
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
      // An intention that does not say where the database stood leaves the rows as it recorded
      // them, since when too.
      if (!settles(entry, stands) && !unplaced(entry)) await replay(transaction, personId);
      return event;
    },
  });
  if (committed === null || !("anew" in committed)) return committed;
  // Refused only once asked again: a process that stops in between asks again, which adds nothing
  // to what it already restricted.
  const { ground, categories } = committed.anew;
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
