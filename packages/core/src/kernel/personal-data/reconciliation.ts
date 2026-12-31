import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerLanding,
  LandedForgetLedgerEntry,
  LedgerOutcome,
  LedgerReached,
} from "../../adapter/storage/forget-ledger.ts";
import { ledgerEntryAheadOf } from "../../adapter/storage/forget-ledger-fields.ts";
import { type Hold, isReleasedBy } from "../../adapter/storage/hold.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import type { HeldPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  type BoundaError,
  CategoryAheadError,
  ForgetLedgerEntryAheadError,
  ForgetLedgerUnavailableError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AccessOutcome } from "../../modules/audit.ts";
import {
  BOUNDA_AGGREGATE,
  type PersonalDataForgottenReason,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
} from "../../modules/bounda-events.ts";
import { isCommandType } from "../../modules/command-lineage.ts";
import { discloseAgain, disclosureHeld, forgottenSince } from "../recipients/again.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import { actedBy, startedBy } from "../shared/causation.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import { RESTORE_COVERED, RESTORE_GENERATION, RESTORES_FOUND } from "../shared/restores.ts";
import { acceptedFieldOf, type Keeping, keepingAgain, keepingOf } from "./accepted-declaration.ts";
import { ledgerPruneRecorder, type RecordAccess } from "./access.ts";
import { isActivity, lastActivity } from "./activity.ts";
import { appliedEntryOf, entryAgain } from "./applied-record.ts";
import { type AppliedTally, appliedTally } from "./applied-tally.ts";
import { walkedStores, walkedThrough } from "./backfill.ts";
import type { PersonalCategories } from "./categories.ts";
import { isNamedSince } from "./copied-fields.ts";
import { mergedEnded, untoldEnded, untoldEntryId } from "./ended-moves.ts";
import { markedIn, placesOf } from "./field-moves.ts";
import {
  type ForgetScope,
  type Forgotten,
  forgetWithin,
  logForgotten,
  STALE_INTENTION,
} from "./forget.ts";
import { holdAfter } from "./hold.ts";
import {
  type ChangeBeforeLift,
  type CoveredByFunction,
  commitsAfterLifts,
  coveredBy,
  type EndsKeptFunction,
  type ForgetIntention,
  type ForgetIntentions,
} from "./intention.ts";
import { clearBy } from "./key-origins.ts";
import {
  FORGET_LEDGER_LANDED,
  FORGET_LEDGER_RESTORED,
  keepRestoreFound,
  type Landing,
  landingOf,
} from "./landing.ts";
import { forgetLedgerCarryAge } from "./ledger-carry.ts";
import { categoriesOfEntry } from "./named-categories.ts";
import {
  askedBefore,
  disclosedBefore,
  entriesOfPerson,
  forgets,
  redactionsBeside,
  sealedBy,
} from "./person-entries.ts";
import type { HeldOrigin, KeptOrigin, PlacedAsOf, ReachesFunction } from "./placing.ts";
import { type BesideDone, type Redactions, redactIntended } from "./redact.ts";
import { redactionSeals } from "./redaction.ts";
import { blockedRowOf } from "./redaction-parts.ts";
import { dropWaitsRows } from "./redaction-waits.ts";
import {
  isWithdrawal,
  tidyRedactionRows,
  withdrawn,
  withdrawnAmong,
} from "./redaction-withdrawal.ts";
import { covers, type HoldsForgettingArgs, holdsForgetting } from "./refusal.ts";
import type { RenamedOriginsFunction } from "./renamed-origins.ts";
import { restrictAgain, restrictionDue } from "./restriction.ts";
import { rowIsCurrent } from "./retention.ts";
import { checkPersonId, transactRetrying } from "./transact.ts";
import { createYetNamed, type YetNamed } from "./yet-named.ts";

/**
 * The checkpoint row that keeps, in milliseconds, the time of the last ledger entry the database
 * has applied, which the status reports: it goes back with a restored copy, to where that copy
 * stood. The reconciliation reads the ledger by landing, never from it.
 */
export const FORGET_LEDGER_CURSOR = "forget-ledger:applied";

export { FORGET_LEDGER_LANDED, FORGET_LEDGER_RESTORED } from "./landing.ts";

export interface LandedReadFromFunction {
  (cursor: number): ForgetLedgerLanding | undefined;
}

// From where a reconciliation of a database whose landed cursor is `cursor` reads a ledger: from
// the first for one that read nothing yet. The cursor's own landing is read
// again, as the young intention it may have stopped at.
export const landedReadFrom: LandedReadFromFunction = (cursor) =>
  cursor === 0 ? undefined : { landed: cursor, eventId: "" };

/**
 * The checkpoint rows that keep the hold of a reconciliation that failed, beside its cursor: when
 * it ends, in milliseconds, and how many reconciliations failed in a row. Every instance waits for
 * it, and a restart backs off from where it was.
 */
export const FORGET_LEDGER_HELD_UNTIL = "forget-ledger:held-until";

export const FORGET_LEDGER_ATTEMPTS = "forget-ledger:attempts";

/**
 * The checkpoint row that keeps, in milliseconds, when an instance last took the periodic
 * reconciliation, or finished one at start: the others leave it until `reconcileEvery` after.
 */
export const FORGET_LEDGER_LAST_RUN = "forget-ledger:last-run";

// How many entries a reconciliation reads at once: a store that lists from its newest entry lists
// again for every page.
export const FORGET_LEDGER_PAGE = 1_000;

/**
 * How old a forget ledger's entry must be before a reconciliation commits it again: a younger one
 * may be the intention of a forgetting still committing. A reconciliation that leaves one is due
 * again once it is that old.
 */
export const FORGET_LEDGER_GRACE_MS: number = 60_000;

/**
 * A forgetting to commit again: a ledger's entry, or a line of `bounda forgotten`, or a bare
 * person's id.
 */
export interface ForgetAgainEntry {
  readonly personId: string;
  /**
   * The `PersonalDataForgotten` the person was forgotten by: a store that holds it has applied the
   * forgetting already. With `forgottenAt` and `reason`, it is committed again under the same id,
   * time and reason.
   */
  readonly eventId?: string;
  readonly forgottenAt?: string;
  readonly reason?: PersonalDataForgottenReason;
  /**
   * The keys the forgetting named: a key the person holds that is not here was given to them
   * after, and is kept. Any key counts when absent.
   */
  readonly fingerprints?: readonly string[];
  /**
   * What moves had ended under those keys before the forgetting, which ends again.
   */
  readonly endedMoves?: readonly EndedMove[];
  /**
   * Where what those keys sealed was before, which the forgetting reaches there too.
   */
  readonly origins?: readonly KeyOrigin[];
  /**
   * The categories the forgetting asked for: `null`, or left out, for the person as a whole; none
   * for one the retention made of what an earlier one retained, which reaches the keys it names.
   * Only those are forgotten again, never the person as a whole.
   */
  readonly categories?: readonly string[] | null;
  /**
   * Who asked for the forgetting, as `as` named them, which the event that commits it again names
   * in its metadata over whoever applies it.
   */
  readonly actor?: string;
  /**
   * Set on a ledger entry that records a change of restrictions rather than a forgetting: such an
   * entry is not forgotten again, and forgets nobody.
   */
  readonly restriction?: unknown;
  /**
   * Set on a ledger entry that records a redaction rather than a forgetting, which is left alone
   * the same way.
   */
  readonly redaction?: unknown;
  /**
   * Set on a ledger entry that records a disclosure to a recipient, which is left alone the same
   * way.
   */
  readonly disclosure?: unknown;
  /**
   * `false` on a ledger entry whose commit the ledger never read.
   */
  readonly committed?: false;
  /**
   * Set on a forgetting a policy or a process asked for: with `committed: false`, it is not
   * forgotten again while a restriction keeps what it asked for.
   */
  readonly waitsForLift?: true;
  /**
   * What the forgetting did, which is done again whatever the declaration says by now: the
   * categories it forgot, and those it left something kept of. Left out, it is judged by the rules
   * the database had accepted by then, and in doubt keeps the data.
   */
  readonly outcome?: LedgerOutcome;
}

/**
 * Whether the retention would forget at `now`, read on the stores given, the person as a whole for
 * `keys` `null`, else every one of those keys: a forgetting the retention made is committed again
 * only when it would have at the time it was made.
 */
export interface RetentionDueFunction {
  (
    stores: Pick<
      StorageTransaction,
      "persons" | "eventStore" | "acceptedDeclaration" | "checkpointStore"
    >,
    personId: string,
    now: Date,
    keys: readonly HeldPersonalKey[] | null,
    // When the forgetting was asked for, by which a field that moved since counts.
    asked?: string,
    // Whether the forgetting is known to have committed.
    done?: boolean,
  ): Promise<boolean>;
}

export interface ForgetAgainArgs {
  readonly storage: Pick<
    Storage,
    | "transact"
    | "eventStore"
    | "personalKeys"
    | "persons"
    | "acceptedDeclaration"
    | "scheduler"
    | "deadLetterStore"
    | "checkpointStore"
  >;
  readonly intentions: ForgetIntentions;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly concurrencyRetries: number;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly batchSize: number;
  readonly entry: ForgetAgainEntry;
  readonly retentionDue: RetentionDueFunction;
  /**
   * Whether the entry is written to the ledger first, as it is when it comes from elsewhere than
   * the ledger.
   */
  readonly record: boolean;
  readonly actor?: string | undefined;
}

export interface ForgetAgainFunction {
  (args: ForgetAgainArgs): Promise<Forgotten | null>;
}

export interface EntryCoverage {
  readonly scope: ForgetScope;
  readonly ends: EndsKeptFunction;
}

export interface CoverageOfFunction {
  (
    entry: Pick<ForgetAgainEntry, "categories" | "reason" | "fingerprints">,
    categories: PersonalCategories,
    keeping: Pick<Keeping, "ends">,
  ): EntryCoverage | null;
}

// What the forgetting an entry records covers, as the app's categories read it, `null` when it
// covers none of them. One the retention made of what an earlier one kept covers the keys it names:
// left to the retention of a copy, they would be judged by where their field waits to go now.
export const coverageOf: CoverageOfFunction = (
  { categories: asked = null, reason, fingerprints },
  categories,
  keeping,
) => {
  if (asked?.length === 0 && reason === "retention" && fingerprints !== undefined) {
    return { scope: { kind: "keys", fingerprints }, ends: keeping.ends(reason) };
  }
  const known = asked?.filter((category) => categories.of(category) !== undefined) ?? null;
  if (known !== null && known.length === 0) return null;
  return {
    scope: known === null ? { kind: "whole" } : { kind: "categories", categories: known },
    ends: keeping.ends(reason),
  };
};

// `coveredBy`, but that a scope that names keys, which is of what an earlier forgetting kept, leaves
// one still in force here: this database never kept it.
const coveredAgain: CoveredByFunction = (scope, held, ends) =>
  coveredBy(scope, held, ends).filter(
    ({ retainedSince }) => scope.kind !== "keys" || retainedSince !== null,
  );

export interface NamedKeysOfFunction {
  (
    coverage: EntryCoverage,
    held: readonly HeldPersonalKey[],
    fingerprints: readonly string[] | undefined,
  ): readonly HeldPersonalKey[];
}

// The keys the person holds that the coverage takes and the entry names, any for an entry that
// names none: one given to the person after the entry was written is not named.
export const namedKeysOf: NamedKeysOfFunction = ({ scope, ends }, held, fingerprints) =>
  coveredAgain(scope, held, ends).filter(
    ({ key }) => fingerprints === undefined || fingerprints.includes(key.fingerprint),
  );

interface EntryHeldHere extends ForgetAgainEntry {
  readonly origins?: readonly HeldOrigin[];
  // Those of its fingerprints that stand here for others it names.
  readonly standing?: readonly string[];
}

interface AsHeldHereFunction {
  (args: {
    readonly stores: DueStores;
    readonly entry: ForgetAgainEntry;
    readonly held: readonly HeldPersonalKey[];
    readonly categories: PersonalCategories;
    readonly batchSize: number;
    readonly yetNamed: YetNamed | undefined;
  }): Promise<EntryHeldHere>;
}

// The entry as this database holds what it names: beside the keys each value was under, the one this
// database took it to for an entry in between, which no entry names. One in force where the other
// database had the value stands for the key it had there, while all it seals is what was taken to it:
// the person gave nothing since the field was first accepted there, nor since they were forgotten,
// which comes first where the ledger was never told when that database accepted it.
const asHeldHere: AsHeldHereFunction = async ({ stores, entry, held, categories, ...reading }) => {
  const { personId, origins, fingerprints, forgottenAt } = entry;
  if (origins === undefined) return entry;
  const declaration = await stores.acceptedDeclaration.get();
  const isNow = isNamedSince(declaration, categories);
  const standing: string[] = [];
  const taken: HeldOrigin[] = [];
  for (const { category, field, from } of origins) {
    for (const key of held) {
      const { fingerprint } = key.key;
      const kept = key.retainedSince;
      if (from.includes(fingerprint)) continue;
      for (const one of key.origins ?? []) {
        const shares = one.from.some((earlier) => earlier !== null && from.includes(earlier));
        if (!shares || (one.field !== field && !isNow(field, one.field))) continue;
        if (kept === null) {
          const accepted = acceptedFieldOf(declaration, one.field);
          const there = (accepted ? placesOf(accepted) : []).find(({ categories: at }) =>
            at.includes(category),
          );
          if (key.category !== category || there === undefined || forgottenAt === undefined)
            continue;
          const [since = forgottenAt] = [there.acceptedAt, forgottenAt].toSorted();
          if (await isWrittenSince(stores, personId, since, reading)) continue;
          standing.push(fingerprint);
          continue;
        }
        const through =
          key.category === category ||
          from.some((other) => other !== null && !one.from.includes(other));
        const since = { category: key.category, kept, through };
        taken.push({ category, field: one.field, from: [fingerprint], since });
      }
    }
  }
  return {
    ...entry,
    origins: [...origins, ...taken],
    ...(fingerprints === undefined
      ? {}
      : { fingerprints: [...new Set([...fingerprints, ...standing])], standing }),
  };
};

export interface DueKeysOfArgs {
  readonly entry: ForgetAgainEntry;
  readonly categories: PersonalCategories;
  readonly retentionDue: RetentionDueFunction;
  readonly clock: Pick<Clock, "now">;
  readonly batchSize: number;
  // Left out where no field is marked personal.
  readonly reaches?: ReachesFunction | undefined;
  // Left out, what a field renamed since held in the clear is not told.
  readonly renamed?: RenamedOriginsFunction | undefined;
  readonly yetNamed?: YetNamed | undefined;
  // Of the walk that seals what is in the clear. Left out, nothing tells how far it went.
  readonly marks?: string | undefined;
}

type DueStores = Pick<
  StorageTransaction,
  | "eventStore"
  | "personalKeys"
  | "persons"
  | "acceptedDeclaration"
  | "checkpointStore"
  | "scheduler"
  | "deadLetterStore"
>;

export interface DueKeysOfFunction {
  (args: DueKeysOfArgs): (stores: DueStores) => Promise<readonly HeldPersonalKey[] | null>;
}

// Whether the entry only tells what another left out, whose event the stores hold: none is held
// under its own id, which names that one.
const tellsMore = async (
  stores: Pick<DueStores, "eventStore">,
  { personId, eventId, endedMoves = [] }: ForgetAgainEntry,
): Promise<boolean> => {
  if (eventId === undefined || endedMoves.length === 0) return false;
  const { events } = await stores.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
  });
  return events.some(({ id }) => untoldEntryId(id, endedMoves) === eventId);
};

// Whether the entry is of a forgetting a policy or a process asked for that may never have
// committed.
const waits = ({ waitsForLift, committed }: ForgetAgainEntry): boolean =>
  waitsForLift === true && committed === false;

// Whether the entry is of a retention's end of what an earlier forgetting kept that may never have
// committed.
const mayHaveEnded = ({ categories, reason, committed }: ForgetAgainEntry): boolean =>
  categories?.length === 0 && reason === "retention" && committed === false;

export interface HeldSinceFunction {
  (entry: ForgetAgainEntry): boolean;
}

// Whether a restriction made once the entry was written may hold it, as `restrictedSince` tells.
export const heldSince: HeldSinceFunction = (entry) => waits(entry) || mayHaveEnded(entry);

const heldFromForgetting = (
  { categories = null, reason = "requested" }: ForgetAgainEntry,
  restrictions: HoldsForgettingArgs["restrictions"],
): boolean => holdsForgetting({ restrictions, categories, reason });

export interface RestrictedSinceFunction {
  (
    entry: ForgetAgainEntry,
    // The keys it is due for.
    due: readonly HeldPersonalKey[],
    // The changes of a person's restrictions the ledger holds.
    asked: (personId: string) => Promise<readonly ChangeBeforeLift[]>,
  ): Promise<boolean>;
}

// Whether a restriction the ledger holds, made once the entry was written, keeps what it asked for:
// the run that asked for it was refused or is still to ask again, and a copy restored from before
// the restriction reads the entry first. One lifted since counts too, as the run asks again then.
// A restriction is dated before it commits, by the clock of its own instance, so one dated shortly
// before the entry may have refused the run too. A retention's end of what was kept is held the same
// way, by a restriction of a category it is due for, as its entry names none.
export const restrictedSince: RestrictedSinceFunction = async (entry, due, asked) => {
  const { personId, forgottenAt } = entry;
  if (!heldSince(entry) || forgottenAt === undefined) return false;
  const from = Date.parse(forgottenAt) - FORGET_LEDGER_GRACE_MS;
  const since = (await asked(personId)).flatMap(({ forgottenAt: at, restriction }) =>
    restriction.type === PROCESSING_RESTRICTED_EVENT && Date.parse(at) >= from
      ? (restriction.payload.categories ?? [null]).map((category) => ({
          ground: restriction.payload.ground,
          category,
        }))
      : [],
  );
  return heldFromForgetting(
    mayHaveEnded(entry) ? { ...entry, categories: due.map(({ category }) => category) } : entry,
    since,
  );
};

interface KeptEndedArgs {
  readonly stores: Pick<StorageTransaction, "persons">;
  // As of when the forgetting was asked for.
  readonly keeping: Keeping;
  readonly personId: string;
  readonly keys: readonly HeldPersonalKey[];
  readonly at: number;
}

// Whether the retention would have ended by `at` each of the keys an earlier forgetting kept: past
// their days, or once no exemption kept their category.
const keptEnded = async ({
  stores,
  keeping,
  personId,
  keys,
  at,
}: KeptEndedArgs): Promise<boolean> => {
  const restrictions = await stores.persons.restrictions(personId);
  return keys.every(
    ({ category, lastActiveAt }) =>
      !covers(restrictions, category) &&
      (!keeping.keeps(category, "requested") ||
        (lastActiveAt !== null && keeping.endOf(category, Date.parse(lastActiveAt)) <= at)),
  );
};

const isScheduledSince = (
  type: string,
  { scheduledAt }: Pick<ScheduledCommand, "scheduledAt">,
  asked: string,
): boolean => scheduledAt !== undefined && scheduledAt > asked && isCommandType(type);

// Whether a command that names the person was scheduled after `asked`, waiting still or failed.
const isGivenSince = async (
  { scheduler, deadLetterStore }: Pick<DueStores, "scheduler" | "deadLetterStore">,
  person: string,
  asked: string,
): Promise<boolean> =>
  (await scheduler.listByPerson({ person })).some((entry) =>
    isScheduledSince(entry.command.type, entry, asked),
  ) ||
  (await deadLetterStore.listByPerson({ person })).some((letter) =>
    isScheduledSince(letter.eventType, letter, asked),
  );

interface JudgedAgainArgs
  extends Pick<DueKeysOfArgs, "entry" | "categories" | "retentionDue" | "clock" | "batchSize"> {
  readonly stores: DueStores;
  readonly keeping: Keeping;
  readonly scope: ForgetScope;
}

interface JudgedAgainFunction {
  (args: JudgedAgainArgs): (keys: readonly HeldPersonalKey[]) => Promise<boolean>;
}

// Whether the retention would have forgotten the keys when it was made, by what the stores hold today.
const judgedAgain: JudgedAgainFunction = ({
  stores,
  entry: { personId, eventId, forgottenAt, committed, fingerprints = [], origins = [] },
  categories,
  keeping,
  scope,
  retentionDue,
  clock,
  batchSize,
}) => {
  const asked = eventId === undefined ? undefined : forgottenAt;
  const done = committed !== false;
  // What fell due since is for this database's own sweep to end. A clock ahead of this one may
  // have dated it past now, when what falls due in between is not due yet.
  const now = clock.now();
  const judgedAt = asked === undefined ? now : new Date(Math.min(Date.parse(asked), now.getTime()));
  const named = new Set([...fingerprints, ...origins.flatMap(({ from }) => from)]);
  return async (keys) => {
    if (scope.kind === "keys") {
      return keptEnded({ stores, keeping, personId, keys, at: judgedAt.getTime() });
    }
    const whole = scope.kind === "whole";
    const due = await retentionDue(stores, personId, judgedAt, whole ? null : keys, asked, done);
    if (due || asked === undefined) return due;
    // The activity it counted from may be missing here, in a copy from before it, whose person is
    // still forgotten, or was never active: that it did destroy these keys tells there was some.
    const told = done && keys.every(({ key }) => named.has(key.fingerprint));
    if (whole && !told) return false;
    const { persons, eventStore } = stores;
    const restrictions = await persons.restrictions(personId);
    const judged = whole ? [categories.default.name] : keys.map(({ category }) => category);
    if (whole ? restrictions.length > 0 : judged.some((name) => covers(restrictions, name))) {
      return false;
    }
    // Read from the events, as a copy may not have recorded yet what it holds.
    const last = await lastActivity({ persons, eventStore, person: personId, batchSize });
    if (last === null && !told) return false;
    // A command is no activity, but one scheduled here since may be sealed under a key it names.
    if ((whole || last === null) && (await isGivenSince(stores, personId, asked))) return false;
    const from = last === null ? 0 : Date.parse(last);
    const rules = await keepingOf(stores, categories, asked, done);
    return judged.every((name) => rules.endOf(name, from) <= judgedAt.getTime());
  };
};

// Whether the walk is yet to go through something of the person, which may be in the clear.
const isUnwalked = async (
  { checkpointStore, eventStore }: Pick<DueStores, "checkpointStore" | "eventStore">,
  person: string,
  { marks, batchSize }: Pick<DueKeysOfArgs, "marks" | "batchSize">,
): Promise<boolean> => {
  if (marks === undefined) return true;
  const checkpoints = await checkpointStore.list();
  return (
    !walkedStores(checkpoints, marks) ||
    !(await rowIsCurrent(
      eventStore,
      person,
      walkedThrough(checkpoints, marks),
      batchSize,
      isActivity,
    ))
  );
};

const someStored = async <Stored>(
  scan: (after: string | undefined) => Promise<readonly Stored[]>,
  idOf: (stored: Stored) => string,
  is: (stored: Stored) => boolean,
): Promise<boolean> => {
  let after: string | undefined;
  do {
    const page = await scan(after);
    if (page.some(is)) return true;
    const last = page.at(-1);
    after = last === undefined ? undefined : idOf(last);
  } while (after !== undefined);
  return false;
};

// Whether the app wrote an event, or scheduled a command, that is or may be the person's, after
// `asked`.
const isWrittenSince = async (
  {
    eventStore,
    scheduler,
    deadLetterStore,
  }: Pick<DueStores, "eventStore" | "scheduler" | "deadLetterStore">,
  person: string,
  asked: string,
  { batchSize, yetNamed = createYetNamed(null) }: Pick<DueKeysOfArgs, "batchSize" | "yetNamed">,
): Promise<boolean> => {
  if (await yetNamed.isWrittenSince(eventStore, person, asked, batchSize)) return true;
  const isSince = (
    type: string,
    { persons = [], ...command }: Pick<ScheduledCommand, "scheduledAt" | "persons">,
    isYetTheirs: () => boolean,
  ): boolean =>
    isScheduledSince(type, command, asked) &&
    (persons.length === 0 ? isYetTheirs() : persons.some((named) => named.person === person));
  return (
    (await someStored(
      (after) => scheduler.scan({ after, limit: batchSize }),
      ({ dedupeKey }) => dedupeKey,
      (entry) => isSince(entry.command.type, entry, () => yetNamed.scheduled(entry, person)),
    )) ||
    someStored(
      (after) => deadLetterStore.scan({ after, limit: batchSize }),
      ({ id }) => id,
      (letter) => isSince(letter.eventType, letter, () => yetNamed.letter(letter, person)),
    )
  );
};

interface EndsElsewhere {
  // Where the keys the entry names had what the forgetting ends here too, by the keys this database
  // holds it under.
  readonly origins: readonly HeldOrigin[];
  // The same of what it kept.
  readonly keptFrom: readonly KeptOrigin[];
  // Whether it reached something this database may hold in the clear, which the walk then ends, or
  // goes on keeping, as the forgetting did.
  readonly clear: boolean;
  // The categories of what it kept that this database may hold in the clear, of which the person has
  // no key in force.
  readonly clearKept: readonly string[];
  // Those of what it ended there of no field marked by then, though the person has a key in force of
  // the category now, for what came to it since.
  readonly clearGone: readonly string[];
  // The keys this database made of its own for what an earlier forgetting kept that it holds in the
  // clear, which no entry names, and this one ended.
  readonly standIns: readonly string[];
}

interface EndsElsewhereFunction {
  (
    args: Omit<DueKeysOfArgs, "reaches" | "entry"> & {
      readonly entry: EntryHeldHere;
      readonly stores: DueStores;
    },
  ): Promise<EndsElsewhere>;
}

// The first category the code marked each field in, of those it marked after then.
const firstMarkedSince = (
  declaration: AcceptedDeclaration | null,
  asked: string,
): readonly string[] =>
  Object.values(declaration?.fields ?? {}).flatMap((field) => {
    const [first] = placesOf(field);
    const there = first === undefined ? undefined : markedIn(first);
    return first !== undefined && there !== undefined && first.acceptedAt > asked ? [there] : [];
  });

// What the retention ended goes only where this database's own would end it: another on the same
// ledger may have made the entry knowing nothing of what the person did here. What it holds in the
// clear is for its own retention, once sealed.
const endsElsewhere: EndsElsewhereFunction = async ({ stores, ...args }) => {
  const { entry, categories } = args;
  const { personId, eventId, reason, forgottenAt, fingerprints = [], origins = [] } = entry;
  const nothing = {
    origins: [],
    keptFrom: [],
    clear: false,
    clearKept: [],
    clearGone: [],
    standIns: [],
  };
  if (eventId === undefined || forgottenAt === undefined) return nothing;
  const keeping = await keepingAgain(stores, categories, entry);
  const coverage = coverageOf(entry, categories, keeping);
  if (coverage === null) return nothing;
  const { scope } = coverage;
  const held = await stores.personalKeys.list(personId);
  const keeps = (category: string): boolean =>
    scope.kind !== "keys" && keeping.keeps(category, reason ?? "requested");
  const declaration = await stores.acceptedDeclaration.get();
  const requested = reason !== "retention";
  // It was done, and found no key: what it asked of was in the clear, or kept by one before it.
  const foundNone = requested && entry.outcome !== undefined && entry.fingerprints?.length === 0;
  const foundKept =
    (entry.outcome?.retained.length ?? 0) > 0 &&
    held.some(({ retainedSince }) => retainedSince !== null);
  // What no field marked by then held was in the clear, whatever was kept before.
  const markedSince = foundNone
    ? firstMarkedSince(declaration, forgottenAt).filter(
        (category) =>
          scope.kind === "whole" ||
          (scope.kind === "categories" && scope.categories.includes(category)),
      )
    : [];
  const beforeMarks =
    markedSince.length > 0 ||
    (foundNone &&
      !foundKept &&
      scope.kind === "whole" &&
      Object.keys(declaration?.fields ?? {}).length > 0);
  const named =
    requested && args.renamed !== undefined && (await isUnwalked(stores, personId, args))
      ? await args.renamed({
          eventStore: stores.eventStore,
          checkpointStore: stores.checkpointStore,
          kept: entry.outcome?.retained ?? null,
          declaration,
          personId,
          origins,
          marked: categories.fields,
          scope: scope.kind === "categories" ? scope.categories : null,
        })
      : origins;
  const told = [...(requested ? clearBy(declaration, named) : [])].filter(
    (category) =>
      scope.kind === "whole" ||
      (scope.kind === "categories" && scope.categories.includes(category)),
  );
  // The walk ends by position all there was in the clear when it applies: what the person did since it
  // was asked for would go with the rest.
  const isClear =
    (beforeMarks || told.length > 0) &&
    (await isUnwalked(stores, personId, args)) &&
    !(await isWrittenSince(stores, personId, forgottenAt, args));
  // What it did keep tells more than the origins do, which an earlier version noted none of, and which
  // a second forgetting, finding no key in force, does not name.
  const inClear = isClear ? [...new Set([...told, ...(entry.outcome?.retained ?? [])])] : [];
  const isDue = judgedAgain({ ...args, stores, keeping, scope });
  const ends: HeldOrigin[] = [];
  const keptFrom: KeptOrigin[] = [];
  for (const { category, field, from, since } of origins) {
    const declared = categories.of(category) !== undefined;
    if (keeps(category)) {
      if (!declared || entry.outcome === undefined) continue;
      for (const key of held) {
        const { fingerprint } = key.key;
        if (!from.includes(fingerprint)) continue;
        const some =
          fingerprints.includes(fingerprint) ||
          (scope.kind === "categories" && !scope.categories.includes(key.category));
        keptFrom.push({ category, field, from: [fingerprint], since, some });
      }
      continue;
    }
    if (!declared && (scope.kind !== "whole" || reason === "retention")) continue;
    for (const key of held) {
      const { fingerprint } = key.key;
      if (!from.includes(fingerprint)) continue;
      // One it names it takes whole, unless it keeps what else that one seals.
      if (fingerprints.includes(fingerprint) && !keeps(key.category)) continue;
      if (scope.kind === "keys" && key.retainedSince === null) continue;
      if (reason === "retention" && !(await isDue([{ ...key, category }]))) continue;
      // A category the code no longer declares is no place to seal in.
      ends.push({
        category: declared ? category : key.category,
        field,
        from: [fingerprint],
        since,
      });
    }
  }
  return {
    origins: ends,
    keptFrom,
    clear: isClear,
    clearKept: inClear.filter(
      (category) =>
        keeps(category) &&
        categories.of(category) !== undefined &&
        !held.some(
          ({ category: there, key, retainedSince }) =>
            there === category && retainedSince === null && fingerprints.includes(key.fingerprint),
        ),
    ),
    clearGone: isClear ? markedSince.filter((category) => !keeps(category)) : [],
    standIns: isClear
      ? coveredAgain(
          scope,
          held.filter(({ retainedSince }) => retainedSince !== null),
          coverage.ends,
        ).map(({ key }) => key.fingerprint)
      : [],
  };
};

// The keys the entry covers and names, as the stores given hold them, `null` when the
// forgetting is not due: it covers no category the app has, the stores hold its event, the person
// holds no such key, or, for one the retention made, the retention would not have forgotten them
// when it was made, by what the stores hold today. None when all it reached is under the key of a
// category its field had left by then, as in a copy from before the move, which the retention judges
// as if that key were of the category it covers, or is what a move had ended or taken on by then.
export const dueKeysOf: DueKeysOfFunction =
  ({
    entry: written,
    categories,
    retentionDue,
    clock,
    batchSize,
    reaches,
    renamed,
    yetNamed,
    marks,
  }) =>
  async (stores) => {
    const held = await stores.personalKeys.list(written.personId);
    const entry = await asHeldHere({
      stores,
      entry: written,
      held,
      categories,
      batchSize,
      yetNamed,
    });
    const { personId, eventId, reason, fingerprints, endedMoves = [] } = entry;
    const asked = eventId === undefined ? undefined : entry.forgottenAt;
    const keeping = await keepingAgain(stores, categories, asked === undefined ? {} : entry);
    const coverage = coverageOf(entry, categories, keeping);
    if (coverage === null) return null;
    if (eventId !== undefined) {
      const applied = await stores.eventStore.readOne({
        aggregateType: BOUNDA_AGGREGATE,
        aggregateId: personId,
        eventId,
      });
      if (applied !== null) return null;
    }
    if (asked !== undefined && reaches !== undefined && (await tellsMore(stores, entry))) {
      return (await reaches(stores, personId, asked, () => false, endedMoves)) ? [] : null;
    }
    if (waits(entry) && heldFromForgetting(entry, await stores.persons.restrictions(personId))) {
      return null;
    }
    const { scope, ends } = coverage;
    const covered = namedKeysOf(coverage, held, fingerprints);
    const isDue = judgedAgain({
      stores,
      entry,
      categories,
      keeping,
      scope,
      retentionDue,
      clock,
      batchSize,
    });
    if (covered.length > 0) {
      return reason !== "retention" || (await isDue(covered)) ? covered : null;
    }
    if (asked === undefined || reaches === undefined) return null;
    const { origins, keptFrom, clear } = await endsElsewhere({
      stores,
      marks,
      renamed,
      yetNamed,
      entry,
      categories,
      retentionDue,
      clock,
      batchSize,
    });
    if (clear) return covered;
    const takes = (key: HeldPersonalKey): boolean => coveredAgain(scope, [key], ends).length > 0;
    const pair = ({ key, category }: HeldPersonalKey): string =>
      JSON.stringify([key.fingerprint, category]);
    // Each key beside the category whose days would have ended what it seals.
    const ended = new Set<string>();
    if (reason === "retention") {
      for (const key of held) {
        for (const { name } of categories.all) {
          const there = { ...key, category: name };
          if (takes(there) && (await isDue([there]))) ended.add(pair(there));
        }
      }
      if (ended.size + endedMoves.length + origins.length === 0) return null;
    }
    const reached = await reaches(
      stores,
      personId,
      asked,
      (key) => takes(key) && (reason !== "retention" || ended.has(pair(key))),
      endedMoves,
      origins,
      keptFrom,
    );
    return reached ? covered : null;
  };

export interface DatabaseStand {
  readonly generation: number;
  readonly position: number;
}

export interface StandOfFunction {
  (storage: Pick<Storage, "checkpointStore" | "eventStore">): Promise<DatabaseStand>;
}

// Where the database stands: its restore generation, which only goes up, and its newest event.
export const standOf: StandOfFunction = async ({ checkpointStore, eventStore }) => ({
  generation: await checkpointStore.get(RESTORE_GENERATION),
  position: await eventStore.lastPosition(),
});

export interface StandsShortOfFunction {
  (stand: DatabaseStand, reached: LedgerReached): boolean;
}

// Whether the database stands short of where an entry says it reached: it went back since. Events
// are only ever appended, so one holding fewer than it held then went back too, however far the
// generation moved since.
export const standsShortOf: StandsShortOfFunction = (stand, reached) =>
  stand.generation < reached.generation || stand.position < reached.position;

export interface EntryAheadErrorFunction {
  (entry: Pick<ForgetAgainEntry, "eventId">): ForgetLedgerEntryAheadError | null;
}

// What an entry that records what only newer code knows waits with, `null` for one this code reads
// whole.
export const entryAheadError: EntryAheadErrorFunction = (entry) => {
  const ahead = ledgerEntryAheadOf(entry);
  return ahead === null
    ? null
    : new ForgetLedgerEntryAheadError({ eventId: entry.eventId ?? null, ...ahead });
};

/**
 * Commits the forgetting again, of the categories the entry asked for, when the store does not
 * hold the event the entry names, the person still holds a key in force it covers and names, and,
 * for one the retention made, the retention would have forgotten them when it was made; deciding
 * all of it again in the transaction that forgets them, so of two instances doing it at once, the one whose append
 * conflicts finds it done on its retry. An entry that reads as applied takes no transaction. A
 * complete entry is committed under its own id, time and reason; any other takes an intention of
 * its own, as a request. A category the app no longer has has no key to forget; one only newer code
 * declares throws `CategoryAheadError`, for that code to forget it again, as an entry that records
 * what only newer code knows throws `ForgetLedgerEntryAheadError`. Resolves `null` when it forgot
 * nobody. `storage` is the store as written: nothing here reads a personal field.
 */
export const forgetAgain: ForgetAgainFunction = async ({
  storage,
  intentions,
  ids,
  clock,
  concurrencyRetries,
  categories,
  recipients,
  batchSize,
  entry,
  retentionDue,
  record,
  actor,
}) => {
  const {
    personId,
    eventId,
    forgottenAt,
    reason,
    fingerprints,
    endedMoves,
    origins,
    categories: asked = null,
  } = entry;
  checkPersonId(personId, "forgetting again");
  const newer = entryAheadError(entry);
  if (newer !== null) throw newer;
  if (
    entry.restriction !== undefined ||
    entry.redaction !== undefined ||
    entry.disclosure !== undefined
  ) {
    return null;
  }
  // Newer code forgot a category this code does not know yet: only that code can forget it again.
  const ahead = asked?.find((category) => categories.ahead(category));
  if (ahead !== undefined) throw new CategoryAheadError(ahead);
  const asScope = coverageOf(entry, categories, await keepingOf(storage, categories))?.scope;
  if (asScope === undefined) return null;
  const placing = intentions.placing();
  const dueKeys = dueKeysOf({
    entry,
    categories,
    retentionDue,
    clock,
    batchSize,
    reaches: placing?.reaches,
    renamed: placing?.renamed,
    yetNamed: placing?.yetNamed,
    marks: placing?.marks,
  });
  // A category's retention destroys the keys it found due, whatever their category's basis.
  const byKeys = reason === "retention" && asScope.kind !== "whole";
  const scopeOf = (covered: readonly HeldPersonalKey[]): ForgetScope =>
    byKeys ? { kind: "keys", fingerprints: covered.map(({ key }) => key.fingerprint) } : asScope;
  const due = await dueKeys(storage);
  if (due === null || (await restrictedSince(entry, due, intentions.asked))) return null;
  // Who asked for it, over who commits it again.
  const by = entry.actor ?? actor;
  const complete = eventId !== undefined && forgottenAt !== undefined && reason !== undefined;
  if (complete && record) {
    const recorded = {
      personId,
      categories: asked,
      eventId,
      forgottenAt,
      reason,
      ...(endedMoves === undefined ? {} : { endedMoves }),
      ...(origins === undefined ? {} : { origins }),
      ...actedBy(by),
      ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
      ...(entry.waitsForLift === undefined ? {} : { waitsForLift: entry.waitsForLift }),
    };
    await intentions.record(fingerprints === undefined ? recorded : { ...recorded, fingerprints });
  }
  const correlationId = ids.next();
  if (complete) await placing?.unwrap(personId, origins);
  // Read before the transaction, which holds every other write while it goes through the events.
  if (complete && reason !== "retention") {
    await placing?.renamed({
      eventStore: storage.eventStore,
      checkpointStore: storage.checkpointStore,
      kept: entry.outcome?.retained ?? null,
      declaration: await storage.acceptedDeclaration.get(),
      personId,
      origins: origins ?? [],
      marked: categories.fields,
      scope: null,
    });
  }
  // What moves ended under the keys of a complete entry since it was written. It goes in an entry of
  // its own, under the same keys, before they go: a copy applies that one after this. A ledger that
  // takes none, as a frozen tenant's, holds back no forgetting it already has: the copy keeps those.
  let told = endedMoves;
  const untoldIn = async ({
    personalKeys,
  }: Pick<Storage, "personalKeys">): Promise<readonly EndedMove[]> =>
    complete && fingerprints !== undefined
      ? untoldEnded(
          (await personalKeys.list(personId)).filter(({ key }) =>
            fingerprints.includes(key.fingerprint),
          ),
          told,
        )
      : [];
  const tell = async (): Promise<void> => {
    const untold = await untoldIn(storage);
    if (eventId === undefined || forgottenAt === undefined || reason === undefined) return;
    if (untold.length === 0) return;
    try {
      await intentions.record({
        personId,
        categories: asked,
        eventId: untoldEntryId(eventId, untold),
        forgottenAt,
        reason,
        ...(fingerprints === undefined ? {} : { fingerprints }),
        endedMoves: untold,
        ...actedBy(by),
        ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
        ...(entry.waitsForLift === undefined ? {} : { waitsForLift: entry.waitsForLift }),
      });
    } catch (error) {
      if (!(error instanceof ForgetLedgerUnavailableError) && !isFenceError(error)) throw error;
    }
    told = mergedEnded([...(told ?? []), ...untold]);
  };
  const dueWithoutEnded = dueKeysOf({
    entry: { ...entry, endedMoves: [], origins: [] },
    categories,
    retentionDue,
    clock,
    batchSize,
    reaches: placing?.reaches,
    renamed: placing?.renamed,
    yetNamed: placing?.yetNamed,
    marks: placing?.marks,
  });
  // A complete entry is due only while the person holds a key it names, so it is stale only for what
  // a move ended under one since; an intention of its own takes another that names a key given
  // meanwhile, as `forget` does.
  for (;;) {
    const intention: ForgetIntention = complete
      ? {
          eventId,
          forgottenAt,
          reason,
          fingerprints,
          endedMoves,
          origins,
          categories: asked,
          committed: entry.committed,
          outcome: entry.outcome,
        }
      : await intentions.intend({
          personId,
          reason: reason ?? "requested",
          scope: scopeOf(due),
          ends: (await keepingOf(storage, categories)).ends(reason),
          keys: storage.personalKeys,
          actor: by,
        });
    let placed: PlacedAsOf | undefined;
    let standIns: readonly string[] = [];
    let clearGone: readonly string[] = [];
    const outcome = await transactRetrying({
      storage,
      concurrencyRetries,
      work: async (transaction) => {
        placed = undefined;
        standIns = [];
        clearGone = [];
        const covered = await dueKeys(transaction);
        if (covered === null) return null;
        if ((await untoldIn(transaction)).length > 0) return STALE_INTENTION;
        let scope = scopeOf(covered);
        let named = fingerprints;
        if (complete) {
          const keysHere = await transaction.personalKeys.list(personId);
          const categoryOfKey = new Map(
            keysHere.map(({ key, category }) => [key.fingerprint, category]),
          );
          const here = await asHeldHere({
            stores: transaction,
            entry,
            held: keysHere,
            categories,
            batchSize,
            yetNamed: placing?.yetNamed,
          });
          named = here.fingerprints;
          const then = await keepingAgain(transaction, categories, entry);
          const elsewhere = await endsElsewhere({
            stores: transaction,
            marks: placing?.marks,
            renamed: placing?.renamed,
            yetNamed: placing?.yetNamed,
            entry: here,
            categories,
            retentionDue,
            clock,
            batchSize,
          });
          standIns = elsewhere.standIns;
          clearGone = elsewhere.clearGone;
          placed = await placing?.asOf(transaction, {
            personId,
            asked: forgottenAt,
            fingerprints: here.fingerprints,
            endedMoves,
            origins: elsewhere.origins,
            keptFrom: elsewhere.keptFrom,
            clearKept: elsewhere.clearKept,
            clearOnly: elsewhere.clearGone.length > 0,
            requested: reason !== "retention",
            objected: reason === "objection",
            standing: here.standing,
            // The retention would have forgotten nothing else of theirs then.
            endedAlone:
              byKeys &&
              covered.length === 0 &&
              (endedMoves !== undefined || elsewhere.origins.length > 0) &&
              ((await tellsMore(transaction, entry)) ||
                (await dueWithoutEnded(transaction)) === null),
            covers: (key) => coveredAgain(asScope, [key]).length > 0,
            // One that names keys reached what was still under them, in their category.
            reached: (key) =>
              coveredAgain(asScope, [key], then.ends(reason)).length > 0 &&
              (asScope.kind !== "keys" || categoryOfKey.get(key.key.fingerprint) === key.category),
            kept: (category) =>
              !byKeys && asScope.kind !== "keys" && then.keeps(category, reason ?? "requested"),
          });
          const { keys = [] } = placed ?? {};
          if (byKeys && keys.length > 0) {
            const held = await transaction.personalKeys.list(personId);
            scope = scopeOf([
              ...covered,
              ...coveredAgain(asScope, held).filter(({ key }) => keys.includes(key.fingerprint)),
            ]);
          }
        }
        return forgetWithin({
          transaction,
          ids,
          clock,
          personId,
          intention:
            named === undefined || placed === undefined
              ? intention
              : {
                  ...intention,
                  fingerprints: [...new Set([...named, ...placed.keys, ...standIns])],
                },
          context: startedBy(correlationId, by),
          categories,
          recipients,
          scope,
          batchSize,
          checked: complete,
          own: placed?.own,
          ended: placed?.ended,
          kept: placed?.kept,
          parted: [...(placed?.parted ?? []), ...clearGone],
          sealing: placed?.sealing,
          movedOn: placed?.movedOn,
        });
      },
    });
    placed?.committed();
    if (outcome !== STALE_INTENTION) return outcome === null || "held" in outcome ? null : outcome;
    await tell();
  }
};

export type AppliedEntryKind = "forgetting" | "restriction" | "redaction" | "disclosure";

export interface ApplyEntryAgainArgs {
  readonly storage: ForgetAgainArgs["storage"] & Pick<Storage, "recipients">;
  readonly intentions: ForgetIntentions;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly batchSize: number;
  readonly retentionDue: RetentionDueFunction;
  // What a redaction is committed again with; without it, a redaction's entry applies nothing.
  readonly redactions: Redactions | undefined;
  // Where the entry was read, which holds the withdrawal of a redaction refused when it was asked;
  // `null` for an entry read nowhere.
  readonly ledger: Pick<ForgetLedger, "read"> | null;
  readonly entry: ForgetLedgerEntry;
  // Whether the entry is written to the ledger first, once it is found due, as it is when it comes
  // from elsewhere than the ledger.
  readonly record: boolean;
  readonly actor?: string | undefined;
  // For a redaction, those of its person still to apply that name an event it names too. It leaves
  // those events in the shape they are stored in, and where it cannot, they commit with it.
  readonly beside?: readonly ForgetLedgerEntry[];
  // The ids of the events that redactions left for later name, which stay as they are stored.
  readonly heldBack?: ReadonlySet<string>;
  // Run before those beside it commit with it, which is ahead of their turn.
  readonly beforeBeside?: () => Promise<void>;
  // Told what each of those did, but one left to its own turn.
  readonly besideDone?: (entry: ForgetLedgerEntry, did: BesideDone) => void;
}

// What `drain` rejects with for a redaction that waits for the previous code, as
// `WaitingRedaction` tells.
const waitingRedaction = (eventId: string): ValidationError =>
  new ValidationError(
    `The forget ledger holds a redaction, ${eventId}, that waits to apply to an event stored in an older shape, while an instance of the previous code runs or until the backfill writes the event in its current shape: the tenant is not frozen without it, so freeze it again once the deploy has finished`,
    [{ path: [], message: "Expected no redaction waiting to apply" }],
  );

const eventsNamed = ({ redaction }: ForgetLedgerEntry): readonly string[] =>
  redaction?.events.map(({ id }) => id) ?? [];

// Whether all it waits for is to write an event in its current shape.
const waitsToRewrite = (outcome: Awaited<ReturnType<typeof redactIntended>>): boolean =>
  outcome !== null && "waiting" in outcome && outcome.ahead === null && outcome.blocked === null;

const REDACTED_AGAIN = "redaction committed again from the forget ledger";

const BLOCKED_REDACTION =
  "a redaction the forget ledger holds names a target this code can never apply, as the error says, and applies every other one; it is read again on every reconciliation, and the prune keeps it while that target's event holds the person's data";

// A redaction left to apply later, and what `drain` rejects with for it.
export interface WaitingEntry {
  readonly waits: BoundaError;
}

// A redaction this code can never apply whole, logged: it applied nothing, or every target but
// those, and the entry is kept for code that can.
export type UnappliedRedaction = "blocked";

export interface ApplyEntryAgainFunction {
  (args: ApplyEntryAgainArgs): Promise<AppliedEntryKind | WaitingEntry | UnappliedRedaction | null>;
}

// Applies the entry again when the database lacks it and it is due, as each kind decides it in the
// transaction that applies it, logs what it applied, and resolves to its kind; `null` when it
// applied nothing, `WaitingEntry` for a redaction that applies nothing until it can apply whole,
// or until newer code applies it, as `WaitingRedaction` tells, and `UnappliedRedaction` for one
// this code can never apply whole; it throws `ForgetLedgerEntryAheadError` for an entry that records
// what only newer code knows. What the reconciliation applies and what is applied again by hand.
export const applyEntryAgain: ApplyEntryAgainFunction = async ({
  storage,
  intentions,
  ids,
  clock,
  logger,
  concurrencyRetries,
  categories,
  recipients,
  batchSize,
  retentionDue,
  redactions,
  ledger,
  entry,
  record,
  actor,
  beside = [],
  heldBack = new Set(),
  beforeBeside,
  besideDone,
}) => {
  const { personId, eventId, forgottenAt } = entry;
  const newer = entryAheadError(entry);
  if (newer !== null) throw newer;
  if (entry.redaction !== undefined) {
    if (redactions === undefined || isWithdrawal(entry)) return null;
    const targets = entry.redaction.events;
    // Nothing of it applies: it holds the backfill off none of its events, as an earlier
    // application that waited left it doing.
    const inapplicable = async (): Promise<null> => {
      await dropWaitsRows({
        checkpoints: redactions.storage.checkpointStore,
        intention: { eventId, forgottenAt },
        targets,
      });
      return null;
    };
    if (ledger !== null && (await withdrawn(ledger, entry))) return inapplicable();
    const seals = (one: ForgetLedgerEntry): Promise<boolean> =>
      redactionSeals({
        eventStore: redactions.storage.eventStore,
        keys: redactions.storage.personalKeys,
        aggregates: redactions.aggregates,
        processes: redactions.processes,
        personId,
        targets: one.redaction?.events ?? [],
        redaction: one.eventId,
      });
    if (record && !(await seals(entry))) return inapplicable();
    // Who asked for it, over who commits it again.
    const contextOf = (one: ForgetLedgerEntry) => startedBy(ids.next(), one.actor ?? actor);
    const intended = {
      redactions,
      personId,
      targets,
      identity: { id: eventId, timestamp: forgottenAt },
      context: contextOf(entry),
      strict: false,
    };
    let redacted = await redactIntended({
      ...intended,
      record,
      heldBack: new Set([...heldBack, ...beside.flatMap(eventsNamed)]),
    });
    if (beside.length > 0 && waitsToRewrite(redacted)) {
      await beforeBeside?.();
      const besides = new Map<string, ForgetLedgerEntry>();
      for (const one of beside) {
        if (!record || (await seals(one))) besides.set(one.eventId, one);
        else besideDone?.(one, "nothing");
      }
      redacted = await redactIntended({
        ...intended,
        record: false,
        recordBeside: record,
        heldBack,
        beside: [...besides.values()].map((one) => ({
          targets: one.redaction?.events ?? [],
          identity: { id: one.eventId, timestamp: one.forgottenAt },
          context: contextOf(one),
        })),
        besideDone: (id, did) => {
          const one = besides.get(id);
          if (one === undefined) return;
          if (did === "applied") logger.info(REDACTED_AGAIN, { personId, eventId: id });
          besideDone?.(one, did);
        },
      });
    }
    if (redacted === null || "held" in redacted) return null;
    if ("waiting" in redacted) {
      if (redacted.ahead !== null) return { waits: redacted.ahead };
      if (redacted.blocked === null) return { waits: waitingRedaction(eventId) };
      logger.warn(BLOCKED_REDACTION, { personId, eventId, error: redacted.blocked });
      return "blocked";
    }
    logger.info(REDACTED_AGAIN, { personId, eventId });
    if (redacted.blocked === null) return "redaction";
    logger.warn(BLOCKED_REDACTION, { personId, eventId, error: redacted.blocked });
    return "blocked";
  }
  if (entry.disclosure !== undefined) {
    const addressOf = currentAddress(recipients);
    const disclosure = addressOf(entry.disclosure);
    if (record) {
      const [{ events }, held] = await Promise.all([
        storage.eventStore.load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: personId }),
        storage.recipients.disclosures(personId),
      ]);
      if (
        forgottenSince(events, { forgottenAt, disclosure }) ||
        disclosureHeld(held, entry.disclosure, addressOf)
      ) {
        return null;
      }
      await intentions.disclose([{ person: personId, ...disclosure }], forgottenAt);
    }
    if (
      !(await discloseAgain({
        storage,
        concurrencyRetries,
        entry: { ...entry, disclosure: entry.disclosure },
        addressOf,
      }))
    ) {
      return null;
    }
    logger.info("disclosure recorded again from the forget ledger", {
      personId,
      port: disclosure.port,
      ...actedBy(actor),
    });
    return "disclosure";
  }
  if (entry.restriction !== undefined) {
    const restricting = { ...entry, restriction: entry.restriction };
    if (record) {
      if (!(await restrictionDue(storage, restricting))) return null;
      // Where the database stands now, not where it stood when the entry was first written, and
      // whom its event is to name.
      const { reached: _, ...recorded } = entry;
      await intentions.record({ ...recorded, ...actedBy(entry.actor ?? actor) });
    }
    const restricted = await restrictAgain({
      storage,
      ids,
      clock,
      concurrencyRetries,
      entry: restricting,
      actor,
      addressOf: currentAddress(recipients),
    });
    if (restricted === null) return null;
    logger.info("restriction committed again from the forget ledger", {
      personId,
      eventId,
      eventType: restricted.type,
      ...actedBy(actor),
    });
    return "restriction";
  }
  const again = await forgetAgain({
    storage,
    intentions,
    ids,
    clock,
    concurrencyRetries,
    categories,
    recipients,
    batchSize,
    entry,
    retentionDue,
    record,
    actor,
  }).catch((error: unknown) => {
    // Newer code wrote another entry of the person, which may keep them restricted: this one waits
    // for that code, and the entries after it do not. An end given by hand is in no ledger yet to be
    // read again from, so whoever gave it hears of it.
    const left = waits(entry) || (!record && mayHaveEnded(entry));
    if (left && error instanceof ForgetLedgerEntryAheadError) return { waits: error };
    throw error;
  });
  if (again === null || "waits" in again) return again;
  logForgotten(logger, again);
  return "forgetting";
};

export interface ReconciliationFailed {
  readonly failed: unknown;
}

/**
 * Where the reconciliation stands, as the database's rows say, beside whether this instance's
 * last one read the ledger through.
 */
export interface ForgetLedgerReconciliationStatus {
  readonly reconciled: boolean;
  /**
   * The time of the last ledger entry the database has applied, `null` before the first.
   */
  readonly appliedThrough: string | null;
  /**
   * When an instance last took the periodic reconciliation, or finished one at start.
   */
  readonly lastRunAt: string | null;
  /**
   * The hold after reconciliations that failed in a row, `null` without one.
   */
  readonly held: { readonly until: string; readonly attempts: number } | null;
  /**
   * How many entries the last reconciliation this instance ran left to apply later, though not
   * for being young, and read again on every one after, the prune keeping them: a redaction that
   * waits for every instance of the previous code to stop, which then applies it as it writes the
   * event in its current shape, one that names an event's fields in a schema version only newer
   * code reads, an entry naming a category this code neither declares nor retires, which newer
   * code wrote, and one recording a field or a change of restrictions only newer code knows.
   * `null` before its first, as on a frozen tenant, where none runs: another instance may count
   * otherwise.
   */
  readonly waiting: number | null;
  /**
   * How many redactions the same reconciliation read that this code can never apply whole, each
   * logged as a warning, though it applied every other target of it: a target whose fields it
   * names in a schema version older than the one its event is stored in; of a type this code has
   * no module for, in another version than its event's, where no marks tie a field to the person;
   * whose fields give fields of the current shape this code cannot tell; or a field it names, of an
   * event stored in an older shape whose type marks nothing now, so nothing writes it in its current
   * shape, that comes from stored fields its upcasters cannot read as `null`, or that give another
   * field too. Read again on every reconciliation, the prune keeping it while such a target's event
   * holds the person's data. `null` as `waiting`.
   */
  readonly blocked: number | null;
}

export interface ForgetLedgerReconciliation {
  /**
   * Reads the ledger past the database's cursor and each former store past its own, and commits
   * again what `forgetAgain` finds due,
   * leaving entries younger than `FORGET_LEDGER_GRACE_MS` to a reconciliation due once they are
   * not; then moves the cursor. Resolves to how many persons it forgot, or to why it could not read
   * the ledger through; never rejects: a failure is logged and the worker tries again later.
   */
  reconcile(now: Date): Promise<number | ReconciliationFailed>;
  /**
   * Reconciles when a reconciliation is due: after a failure, unless another instance's failure
   * holds it longer; once an entry it left for being young is not; or `reconcileEvery` after the last one any instance took, which this one then takes, and prunes
   * the ledger after it. Resolves to how many persons it forgot.
   */
  sweep(now: Date): Promise<number>;
  /**
   * When the next reconciliation after a failure, or for an entry left for being young, is due; `null` when none is. The periodic one is left out: a host that only wakes
   * for it would never sleep.
   */
  nextDueAt(): Date | null;
  /**
   * Whether the last reconciliation read the ledger through: `false` until the first one has,
   * and after one that failed.
   */
  reconciled(): boolean;
  // Whether the database went back to a copy that no reconciliation has read the ledger through for.
  behindRestore(): boolean;
  // Told as soon as a restore is found, before it is handled: a run that began before counts for
  // nothing, and the next reads the ledger from the start.
  outdated(): void;
  status(): Promise<ForgetLedgerReconciliationStatus>;
  /**
   * After the database went back to a copy: due at once, since the copy may hold persons
   * forgotten after it was taken, and without the grace for young entries, which the copy cannot
   * be committing; when `first`, clears the hold the copy brought back. Never rejects.
   */
  restored(first: boolean): Promise<void>;
  // Commits again at once whatever the ledger holds that the database does not, young entries
  // included, and resolves to how many persons it forgot: what freezing the tenant runs once its
  // ledger takes no entry more, so the database holds every intention it recorded. Rejects when
  // the ledger cannot be read through, and, once it has committed the rest, when an entry waits:
  // a redaction that cannot apply whole yet, or one that names a category this code does not have
  // or records what only newer code knows.
  drain(now: Date): Promise<number>;
  // How many committed entries written after the latest restore counted the reconciliations
  // applied again, the database having lost them, and reads of such entries lost or written where
  // the database had gone further than it now stands, until `declared` takes them: a restore
  // nothing else found.
  undone(): number;
  // The highest generation an entry `undone` counts was written at: the restore declared for them
  // moves the generation past it, though the mark reads lower, or they would tell it again.
  past(): number;
  // Takes `count` of what `undone` counted as declared.
  declared(count: number): void;
}

export interface ForgetLedgerSettling extends ForgetLedgerReconciliation {
  // Resolves whether a run after `after` read the ledger through and left no redaction for being
  // young, reconciling unless the last run that read it through did: what the backfill waits for
  // before it writes any event in its current shape. Such an intention may be one an instance of
  // other code recorded before it stopped, naming an event's fields in the shape that code wrote it
  // in, which no upcaster reads back once the event is written in its current one.
  settle(now: Date, after: number): Promise<boolean>;
}

// A store the tenant's entries were kept in before, which its configuration names among
// `formerForgetLedgers`: read as the ledger in force is, from the row the database keeps of where
// it read that store.
export interface FormerLedger {
  readonly ledger: ForgetLedger;
  readonly landing: Landing;
}

export interface FormerLedgersOpened {
  readonly ledgers: readonly FormerLedger[];
  // Why a former store could not be opened: the reconciliation reads the others, then fails.
  readonly failure: { readonly error: unknown } | null;
}

export interface CreateForgetLedgerReconciliationArgs {
  // `null` for a configuration that names former stores alone, no ledger in force.
  readonly ledger: ForgetLedger | null;
  // Where the database reads the ledger's store from, as `landingLedger` tells it for the ledger
  // the app appends to; one of the reconciliation's own when omitted.
  readonly landing?: Landing;
  // The former stores, each opened once and the same every call after, read beside the ledger
  // in force; none when omitted.
  readonly formers?: () => Promise<FormerLedgersOpened>;
  // Prunes a former store past `keepFor` as the database has applied it, resolving where it
  // stopped and how many entries it removed: what the periodic reconciliation runs on each that
  // prunes, after the ledger in force. Former stores are left as they are without it.
  readonly pruneFormer?: (
    ledger: ForgetLedger & Required<Pick<ForgetLedger, "prune">>,
    now: Date,
    keepForMs: number,
  ) => Promise<{ readonly before: string; readonly entries: number }>;
  readonly intentions: ForgetIntentions;
  readonly retentionDue: RetentionDueFunction;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly batchSize: number;
  /**
   * The store as written.
   */
  readonly storage: ApplyEntryAgainArgs["storage"] & Pick<Storage, "checkpointStore">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly concurrencyRetries: number;
  readonly reconcileEveryMs: number;
  /**
   * `null` keeps every entry.
   */
  readonly keepForMs: number | null;
  /**
   * Defaults to `FORGET_LEDGER_PAGE`.
   */
  readonly pageSize?: number;
  /**
   * Called with each person forgotten again, once their forgetting is committed.
   */
  readonly forgotten?: (personId: string) => void;
  /**
   * Where each reconciliation that applied entries is recorded; nowhere without it, as in a test of
   * the reconciliation alone.
   */
  readonly recordAccess?: RecordAccess;
  /**
   * What a redaction the ledger holds is committed again with; its entries are skipped without.
   */
  readonly redactions?: Redactions | undefined;
  /**
   * Rejects while what the database accepted of the declaration may be out of date, which a
   * forgetting applied again goes by.
   */
  readonly declarationCurrent?: () => Promise<void>;
}

// What no row reads as, and what a store that cannot say counts as: a hold that ended long ago,
// after no failure.
const NO_HOLD: Hold = { until: new Date(0).toISOString(), attempts: 0 };

// The earlier of two ISO times, which sort as text.
const earliest = (a: string, b: string): string => [a, b].sort()[0] ?? a;

export interface CreateForgetLedgerReconciliationFunction {
  (args: CreateForgetLedgerReconciliationArgs): ForgetLedgerSettling;
}

/**
 * After a normal start the ledger holds little past the cursor; after a restore, the cursor went
 * back with the copy, and the read returns the forgettings made since, which the copy does not
 * hold. The cursor only moves forward, so two instances reconciling at once never move it back. A
 * failure holds the next reconciliation beside the cursor, longer after each failure in a row of
 * any instance, and the first that succeeds clears it; a start reconciles whatever the hold says.
 * The periodic reconciliation is shared the same way: the instance that finds it due takes it by
 * moving `FORGET_LEDGER_LAST_RUN`, which a restore also takes back, so the first instance due
 * after a restore made while the app runs reconciles.
 */
export const createForgetLedgerReconciliation: CreateForgetLedgerReconciliationFunction = ({
  ledger,
  landing: given,
  formers,
  pruneFormer,
  intentions,
  retentionDue,
  storage,
  ids,
  clock,
  logger,
  concurrencyRetries,
  categories,
  recipients,
  batchSize,
  reconcileEveryMs,
  keepForMs,
  pageSize = FORGET_LEDGER_PAGE,
  forgotten: onForgotten,
  redactions,
  recordAccess,
  declarationCurrent,
}) => {
  const { checkpointStore } = storage;
  // The ledger in force, and where the database reads its store from.
  const named =
    ledger === null
      ? null
      : {
          ledger,
          landing: given ?? landingOf({ ledger, clock, raises: () => true }),
        };
  let done = false;
  // A restore was found since the last reconciliation that read the ledger through.
  let restoredSince = false;
  // Whether a run after a restore, on a frozen tenant, left the rows of the ledger's stores as the
  // copy brought them: the next reads the ledger from the start too.
  let rowsStale = false;
  // Whether this instance has yet to look among the entries read before for what its code marks and no
  // walk went through: what one found no mark for then may be marked now.
  let marksUnread = true;
  // Whether it left for later one of those, which no row keeps the place of.
  let leftBefore = false;
  // How many writes of those rows a frozen tenant refused: runs may overlap, and each compares it.
  let rowsRefused = 0;
  // How many restores it was told of: a run that began before the last one tells nothing of it.
  let restores = 0;
  // When the last run that read the ledger through ran, unless it left a redaction for being young
  // or an entry waiting, which a run once what it waits for ends applies.
  let settledAt: number | null = null;
  let undone = 0;
  // The highest generation of the entries that told what `undone` counts, which the restore
  // declared moves past.
  let past = 0;
  // The entries that told a restore with nothing of theirs to apply again. The ledger is read from
  // the start after each restore, and one written by a clock that runs ahead reads as later than the
  // restore it told: it tells it once.
  const toldBack = new Set<string>();
  // Of those, the ones whose restore is not declared yet.
  const undeclared = new Set<string>();
  let dueAt: number | null = null;
  // When this instance next looks whether the periodic reconciliation is due.
  let periodicAt: number = clock.now().getTime() + reconcileEveryMs;
  // The last hold this instance set, for when the store cannot say.
  let local: Hold | null = null;
  // When this instance started, and where its first reconciliation found the database: an entry
  // written before then is compared with it too, as the instance's own writes since, made while a
  // reconciliation that failed read nothing, may take the positions back that a copy lost.
  const startedAt = clock.now().getTime();
  let startStand: DatabaseStand | null = null;
  // The time of the oldest entry of the ledger in force the last pass read through left to apply
  // later: the prune keeps it and every later one, as the stopped app's prune keeps what the
  // database has yet to apply.
  let keptFrom: string | null = null;
  let left: Pick<ForgetLedgerReconciliationStatus, "waiting" | "blocked"> = {
    waiting: null,
    blocked: null,
  };

  const pageOf = (
    store: ForgetLedger,
    after: ForgetLedgerLanding | undefined,
  ): Promise<readonly LandedForgetLedgerEntry[]> =>
    store.readLanded({ ...(after === undefined ? {} : { after }), limit: pageSize });

  // Where the read goes on from after the page: past it when it came full, `null` once one comes
  // short, as a store gives at most a page.
  const nextAfter = (page: readonly LandedForgetLedgerEntry[]): ForgetLedgerLanding | null => {
    const last = page[pageSize - 1];
    return last === undefined ? null : { landed: last.landed, eventId: last.eventId };
  };

  // Whether a copy restored holds in the clear what the code marks now, which entries it read before
  // may reach.
  const holdsUnsealed = async (): Promise<boolean> => {
    const marks = intentions.placing()?.marks;
    if (marks === undefined || (await checkpointStore.get(RESTORES_FOUND)) === 0) return false;
    return !walkedStores(await checkpointStore.list(), marks);
  };

  const advance = async (row: string, to: number): Promise<void> => {
    for (;;) {
      const at = await checkpointStore.get(row);
      if (at >= to || (await checkpointStore.compareAndSet(row, at, to))) return;
    }
  };

  // Commits again what the entry records when the database lacks it and it is due, as each kind
  // says, and resolves what it committed, `null` for nothing.
  const appliedAgain = async (
    entry: ForgetLedgerEntry,
    ledger: ForgetLedger,
    beside: Partial<
      Pick<
        ApplyEntryAgainArgs,
        "beside" | "heldBack" | "beforeBeside" | "besideDone" | "redactions"
      >
    > = {},
  ): Promise<AppliedEntryKind | WaitingEntry | UnappliedRedaction | null> => {
    const kind = await applyEntryAgain({
      storage,
      intentions,
      ids,
      clock,
      logger,
      concurrencyRetries,
      categories,
      recipients,
      batchSize,
      retentionDue,
      redactions,
      ledger,
      entry: appliedEntryOf(entry),
      record: false,
      ...beside,
    });
    if (kind === "forgetting") onForgotten?.(entry.personId);
    return kind;
  };

  // An entry written by the time the latest restore was counted, `covered`, is what that restore
  // lost, or one before, however late a read shows it: it tells no other.
  const since = (entry: ForgetLedgerEntry, covered: number): boolean =>
    Date.parse(entry.forgottenAt) > covered;

  // A committed entry whose event the database lacks, though nothing is left to commit again,
  // written since the latest restore counted: an earlier forgetting of the person, applied again,
  // may have left nothing for it. A record of a hand application is written when it was applied,
  // and its event is that of the entry it applied.
  const lost = async (entry: ForgetLedgerEntry, covered: number): Promise<boolean> => {
    if (entry.committed === false || !since(entry, covered)) return false;
    const held = await storage.eventStore.readOne({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: entry.personId,
      eventId: appliedEntryOf(entry).eventId,
    });
    return held === null;
  };

  // Whether the database holds what the entry records: applying it again would only find it so.
  const heldNow = async (entry: ForgetLedgerEntry): Promise<boolean> => {
    const { personId, eventId, disclosure } = appliedEntryOf(entry);
    if (disclosure !== undefined) {
      return disclosureHeld(
        await storage.recipients.disclosures(personId),
        disclosure,
        currentAddress(recipients),
      );
    }
    const held = await storage.eventStore.readOne({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      eventId,
    });
    return held !== null;
  };

  // A store that erases an entry on its own `keepFor` after its time, as a keeper does whatever the
  // app's prune keeps, would lose one left to apply later: once the latest entry standing for it is
  // as old as `forgetLedgerCarryAge` says, a copy under a later time takes its place, an intention
  // read as the entry it names, committed as that one was, which tells no restore.
  const carryAgeMs =
    keepForMs === null ? null : forgetLedgerCarryAge({ keepForMs, reconcileEveryMs });
  const due = (latest: readonly ForgetLedgerEntry[], at: number): ForgetLedgerEntry[] =>
    carryAgeMs === null
      ? []
      : latest.filter(({ forgottenAt }) => at - Date.parse(forgottenAt) >= carryAgeMs);
  const carry = async (entries: readonly ForgetLedgerEntry[], at: number): Promise<void> => {
    for (const entry of entries) {
      await intentions.record(
        entryAgain(entry, { eventId: ids.next(), forgottenAt: new Date(at).toISOString() }),
      );
    }
  };

  interface PassResult {
    readonly forgotten: number;
    readonly intended: number;
    readonly young: number | null;
    // Whether a redaction is among the entries it left for being young.
    readonly youngRedaction: boolean;
    // Why the first entry left for another reason than its age waits, `null` when none does.
    readonly waits: BoundaError | null;
    readonly kept: string | null;
    // Whether it left one landed before where the database read its store.
    readonly leftBefore: boolean;
    // How many it left, as the status counts them.
    readonly waiting: number;
    readonly blocked: number;
  }

  // Resolves how many it forgot, and when the youngest entry it left comes of age; the next read
  // takes that entry again: by landing, the cursor stays where the first one left landed, and by
  // time, the grace is shorter than the stretch read again.
  const run = async (at: number, graced = !restoredSince): Promise<PassResult> => {
    await declarationCurrent?.();
    const tally = appliedTally();
    let result: Awaited<ReturnType<typeof pass>>;
    try {
      result = await pass(at, graced, tally);
    } catch (error) {
      await recordPass(tally, "failed", error);
      throw error;
    }
    keptFrom = result.kept;
    left = { waiting: result.waiting, blocked: result.blocked };
    await recordPass(tally, "ok", undefined);
    return result;
  };

  // Work of the runtime: a record the hook fails to take is logged, and the reconciliation goes on.
  const recordPass = async (
    tally: AppliedTally,
    outcome: AccessOutcome,
    error: unknown,
  ): Promise<void> => {
    if (recordAccess === undefined || tally.persons.size === 0) return;
    await recordAccess({
      operation: "reconciliation",
      detail: { ...tally.counts, intended: tally.intended },
      actor: undefined,
      persons: [],
      personCount: tally.persons.size,
      outcome,
      error,
    }).catch(() => undefined);
  };

  // A store the pass reads: the ledger in force, which alone moves the database's time cursor and
  // highest landing, or a former one.
  interface PassStore {
    readonly ledger: ForgetLedger;
    // The row of where the database read the store, `null` to read it from the first and keep
    // nothing of where, while the store refuses a mark.
    readonly row: string | null;
    readonly inForce: boolean;
  }

  const pass = async (at: number, graced: boolean, tally: AppliedTally): Promise<PassResult> => {
    const row = named === null ? null : await named.landing.row();
    const covered = await checkpointStore.get(RESTORE_COVERED);
    startStand ??= await standOf(storage);
    const started = startStand;
    // Where the database read each row when the pass began: a former store that shares the row of
    // one read before it, a copy of it, reads from there too, and leaves the row to that one.
    const rowsRead = new Map<string, number>();
    let forgotten = 0;
    // Of those, the intentions whose commit the ledger never saw, which may never have happened.
    let intended = 0;
    let youngest: number | null = null;
    let youngRedaction = false;
    let waits: BoundaError | null = null;
    let kept: string | null = null;
    // By the entry each applies, so a copy carried or a record of a hand application and the entry
    // it names count once.
    const waiting = new Set<string>();
    const blocked = new Set<string>();
    const unapplied = new Set<string>();
    // Of each entry left, and of each young one, the latest entry read that stands for it: a copy
    // carried a moment ago is young.
    const standing = new Map<string, ForgetLedgerEntry>();
    const stand = (entry: ForgetLedgerEntry): void => {
      const { eventId } = appliedEntryOf(entry);
      const known = standing.get(eventId);
      if (known === undefined || Date.parse(entry.forgottenAt) > Date.parse(known.forgottenAt)) {
        standing.set(eventId, entry);
      }
    };
    // The persons of the lifts announced it left, young or to apply later: a restriction committed
    // before such a lift would not call it off.
    const liftsLeft = new Set<string>();
    const leftLift = (entry: ForgetLedgerEntry): void => {
      if (entry.restriction?.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT) {
        liftsLeft.add(entry.personId);
      }
    };
    // The events that redactions this pass left young or waiting name.
    const namedByLeft = new Set<string>();
    const leftNaming = (entry: ForgetLedgerEntry): void => {
      for (const id of eventsNamed(entry)) namedByLeft.add(id);
    };
    const leaveFor = (entry: ForgetLedgerEntry, reason: Set<string>): void => {
      if (reason === waiting) leftNaming(entry);
      reason.add(appliedEntryOf(entry).eventId);
      stand(entry);
      leftLift(entry);
    };
    const toCarry = (): ForgetLedgerEntry[] =>
      [...standing]
        .filter(
          ([eventId]) => waiting.has(eventId) || blocked.has(eventId) || unapplied.has(eventId),
        )
        .map(([, entry]) => entry);
    // Each store whose read stopped on a failure, from the page it failed on: read on from there
    // before the carry, applying nothing, for the latest entry standing for each one left, so a copy
    // carried a moment ago past it keeps every round that fails there from carrying another.
    const stopped = new Map<
      ForgetLedger,
      { readonly at: ForgetLedgerLanding | undefined; readonly inForce: boolean }
    >();
    const noteStanding = async (
      store: ForgetLedger,
      at: ForgetLedgerLanding | undefined,
    ): Promise<void> => {
      let after = at;
      for (;;) {
        const page = await pageOf(store, after);
        for (const entry of page) stand(entry);
        const next = nextAfter(page);
        if (next === null) return;
        after = next;
      }
    };
    // Whether applying the entry again could commit anything: neither a withdrawal, nor a refused
    // redaction's intention, nor what the database holds.
    const applicable = async (entry: ForgetLedgerEntry, store: ForgetLedger): Promise<boolean> =>
      !isWithdrawal(entry) && !(await withdrawn(store, entry)) && !(await heldNow(entry));
    // The restrictions that commit after the lifts announced, as `commitsAfterLifts` says, committed
    // once every store is read through and what it read is committed: each calls off the lifts
    // announced it finds standing, and one announced before it that a store holds further on would
    // stand on a restored copy otherwise.
    const asked: { readonly entry: ForgetLedgerEntry; readonly store: ForgetLedger }[] = [];
    // Why the pass fails, once every store is read: the first error.
    let failure: { readonly error: unknown } | null = null;
    // Whether an entry of a page read through was written where the database had gone further than
    // it now stands, and the highest generation of those.
    let wentBack = false;
    let reachedPast = 0;
    // Of each event committed again in this run, whether an entry told the restore that lost it:
    // a later one written since the latest restore counted, a record of a hand application read
    // after the stream's copy of what it applied, still tells it, though nothing is left to apply.
    // One run reads every store, so an entry a copy of a store holds too is told once.
    const told = new Map<string, boolean>();
    // Those the database had read before this pass read again for what the code marks now: they tell
    // of no restore that was not told then.
    const again = leftBefore || (marksUnread && (await holdsUnsealed()));
    const readBefore = new Set<string>();
    let leftEarlier = false;
    const tells = (entry: ForgetLedgerEntry): boolean =>
      entry.committed !== false && since(entry, covered) && !readBefore.has(entry.eventId);
    const applied = (entry: ForgetLedgerEntry): void => {
      forgotten += 1;
      if (entry.committed === false) intended += 1;
      else if (tells(entry)) undone += 1;
      // Committed again once in a run: the database holds it for every later entry naming it.
      told.set(appliedEntryOf(entry).eventId, tells(entry));
    };
    const toldLate = (entry: ForgetLedgerEntry): void => {
      const { eventId } = appliedEntryOf(entry);
      if (told.get(eventId) !== false || !tells(entry)) return;
      told.set(eventId, true);
      undone += 1;
    };

    // A committed entry's event committed before the entry was written: only an intention may be of a
    // forgetting still committing.
    const isYoung = ({ committed, forgottenAt }: ForgetLedgerEntry): boolean =>
      graced && committed === false && Date.parse(forgottenAt) + FORGET_LEDGER_GRACE_MS > at;

    // The stores of this pass yet to be read through, and whether the one in force stopped it.
    const open = new Map<ForgetLedger, PassStore>();
    let stoppedInForce = false;
    // Each entry of the person those stores hold, beside its store. A former one that cannot be asked
    // while another is read fails the pass, and is asked no more in it.
    const heldByStores = async (
      personId: string,
      reading: ForgetLedger,
    ): Promise<ReadonlyMap<ForgetLedgerEntry, ForgetLedger>> => {
      const entries = new Map<ForgetLedgerEntry, ForgetLedger>();
      for (const [store, { inForce }] of [...open]) {
        try {
          for (const entry of await entriesOfPerson(store, personId)) entries.set(entry, store);
        } catch (error) {
          if (inForce) {
            stoppedInForce = true;
            // Read whole before a carry: its own read stopped wherever its turn left it.
            stopped.set(store, { at: undefined, inForce });
          }
          if (inForce || store === reading) throw error;
          open.delete(store);
          failure ??= { error };
        }
      }
      return entries;
    };
    const readsWhole = (entry: ForgetLedgerEntry): boolean =>
      entryAheadError(entry) === null &&
      categoriesOfEntry(entry).every((name) => categories.of(name) !== undefined);
    const wholeNow = async (entry: ForgetLedgerEntry): Promise<boolean> =>
      (await heldNow(entry)) &&
      (await checkpointStore.get(blockedRowOf(appliedEntryOf(entry).eventId))) === 0;
    // Commits the entry again, a redaction with regard to the others of its person that name the same
    // events: the first to write one in its current shape would leave them naming one it no longer has.
    const appliedWhole = async (
      entry: ForgetLedgerEntry,
      store: ForgetLedger,
      reading = store,
    ): ReturnType<typeof appliedAgain> => {
      if (entry.redaction === undefined || isWithdrawal(entry) || (await wholeNow(entry))) {
        return appliedAgain(entry, store);
      }
      const entries = [...(await heldByStores(entry.personId, reading)).keys()];
      const refused = withdrawnAmong(entries);
      const beside: ForgetLedgerEntry[] = [];
      const done: ForgetLedgerEntry[] = [];
      const heldBack = new Set(namedByLeft);
      for (const one of redactionsBeside(entries, entry)) {
        if (await wholeNow(one)) done.push(one);
        else if (isWithdrawal(one) || refused(one)) continue;
        else if (isYoung(one) || !readsWhole(one)) {
          for (const id of eventsNamed(one)) heldBack.add(id);
        } else beside.push(one);
      }
      // Asked again of what another had sealed, it would read as naming fields its events no longer
      // have once they are written in their current shape.
      if (sealedBy(entry, done)) {
        const { eventId, forgottenAt } = appliedEntryOf(entry);
        await dropWaitsRows({
          checkpoints: checkpointStore,
          intention: { eventId, forgottenAt },
          targets: entry.redaction.events,
        });
        return null;
      }
      return appliedAgain(entry, store, {
        // One a store that failed holds may name its events as they are stored yet.
        ...(failure !== null && redactions !== undefined
          ? { redactions: { ...redactions, rewrites: async () => false } }
          : {}),
        beside,
        heldBack,
        // Committed ahead of their turn, they tell whoever was given the values before each.
        beforeBeside: async () => {
          for (const one of await disclosedBefore(entries, beside, heldNow)) {
            if (isYoung(one) || !readsWhole(one)) continue;
            if ((await appliedAgain(one, store)) === "disclosure") tally.add(one, "disclosure");
          }
        },
        besideDone: (one, did) => {
          if (did !== "applied") return;
          tally.add(one, "redaction");
          applied(one);
        },
      });
    };
    // An entry read before was read by code that knew every category it names: of one this code does
    // not know, dropped since, nothing is left to forget.
    const knownOf = (entry: ForgetLedgerEntry): ForgetLedgerEntry => {
      const known = entry.categories?.filter((name) => categories.of(name) !== undefined);
      return known === undefined || known.length === 0 ? entry : { ...entry, categories: known };
    };
    // The forgettings read that the database lacks and nothing of them was due.
    const notDue = new Set<string>();
    // Commits the forgetting again, and first those the person asked for before it whose commit
    // reached a store after it, which the pass is yet to read: this one keeps what a law keeps of
    // the values it finds, and they would no longer reach those. With the redactions asked for
    // before it, which find nothing to redact after a forgetting. An intention is committed as the
    // store that read it commit tells it, the only one that says what it did.
    const forgottenInTurn = async (
      entry: ForgetLedgerEntry,
      store: ForgetLedger,
    ): Promise<{
      readonly entry: ForgetLedgerEntry;
      readonly kind: Awaited<ReturnType<typeof appliedAgain>>;
    }> => {
      const held = await heldByStores(entry.personId, store);
      const { eventId } = appliedEntryOf(entry);
      const own =
        entry.committed === false
          ? ([...held.keys()].find(
              (one) =>
                forgets(one) &&
                one.committed !== false &&
                appliedEntryOf(one).eventId === eventId &&
                readsWhole(one),
            ) ?? entry)
          : entry;
      for (const asked of askedBefore([...held.keys()], own)) {
        const earlier = readBefore.has(asked.eventId) ? knownOf(asked) : asked;
        if (!readsWhole(earlier) || notDue.has(appliedEntryOf(earlier).eventId)) continue;
        if (await heldNow(earlier)) continue;
        let kind: Awaited<ReturnType<typeof appliedAgain>>;
        try {
          kind = await appliedWhole(earlier, held.get(asked) ?? store, store);
        } catch (error) {
          // It waits where it landed, and holds back nothing that landed before it.
          if (!metNewerCode(error)) throw error;
          continue;
        }
        if (kind !== "forgetting" && kind !== "redaction") continue;
        tally.add(earlier, kind);
        applied(earlier);
      }
      const kind = await appliedAgain(own, held.get(own) ?? store);
      if (kind === null) notDue.add(eventId);
      return { entry: own, kind };
    };

    // Once an entry of the ledger in force met newer code, what landed after it in any store waits
    // behind it. One of a former store holds back that store alone.
    let metInForce = false;
    // Reads the store through, giving where each entry landed before it is applied.
    const read = async function* ({
      ledger: store,
      row: own,
      inForce,
    }: PassStore): AsyncGenerator<number, void> {
      // Once an entry met newer code, the round fails, and each entry of the store read after it
      // that the database lacks is only carried, as one this code cannot apply is: the round never
      // reads its events.
      let met = false;
      let from = 0;
      let row: string | null = null;
      if (own !== null) {
        const before = rowsRead.get(own);
        // A run under way as the database went back moved the copy's row past what it applied to the
        // database before: after a restore the row says nothing.
        const whole = before === undefined && (restoredSince || rowsStale);
        if (whole) await unlessFrozen(() => checkpointStore.remove(own));
        from = before ?? (whole ? 0 : await checkpointStore.get(own));
        rowsRead.set(own, from);
        row = before === undefined ? own : null;
      }
      // The row stays where it is meanwhile: a pass that stops leaves the next one to read as this.
      const earlier = again ? from : 0;
      if (again) from = 0;
      // Read by landing, so a write that lands late is read however old its time.
      let after = landedReadFrom(from);
      // Where the first young entry left landed: the row stays there, so the next read takes it
      // again.
      let leftAt: number | null = null;
      const holdRow = (entry: LandedForgetLedgerEntry): void => {
        if (entry.landed < earlier) leftEarlier = true;
        else leftAt ??= entry.landed;
      };
      const leave = (entry: LandedForgetLedgerEntry): void => {
        holdRow(entry);
        if (inForce) kept = earliest(entry.forgottenAt, kept ?? entry.forgottenAt);
      };
      try {
        // Known before anything is applied, as an entry may be committed ahead of its turn.
        for (let at: ForgetLedgerLanding | null | undefined; earlier > 0 && at !== null; ) {
          const page = await pageOf(store, at);
          const read = page.filter(({ landed }) => landed < earlier);
          for (const { eventId } of read) readBefore.add(eventId);
          at = read.length < page.length ? null : nextAfter(page);
        }
        for (;;) {
          const page = await pageOf(store, after);
          // Kept once the page is read through: a page that fails is read again, and tells it then.
          let pageWentBack = false;
          let pageReachedPast = 0;
          const pageTold = new Set<string>();
          const unread = page.filter(({ eventId }) => !readBefore.has(eventId));
          const ahead = await behind(unread, covered, started, pageTold);
          if (ahead !== null) {
            pageWentBack = true;
            pageReachedPast = ahead;
          }
          for (const entry of page) {
            yield entry.landed;
            const time = Date.parse(entry.forgottenAt);
            // Carried, it would land as one never read and wait for a category this code dropped.
            const leaveWhole = (reason: Set<string>): void => {
              const dropped = categoriesOfEntry(entry).some(
                (name) => categories.of(name) === undefined,
              );
              if (entry.landed >= earlier || !dropped) leaveFor(entry, reason);
            };
            if (isYoung(entry)) {
              youngest = Math.max(youngest ?? time, time);
              youngRedaction ||= entry.redaction !== undefined;
              leftNaming(entry);
              leave(entry);
              stand(entry);
              leftLift(entry);
              continue;
            }
            if (met || metInForce) {
              if (await applicable(entry, store)) leaveWhole(unapplied);
              continue;
            }
            // Read as another kind, it would forget the person as a whole: it is left where the row
            // stays, for code that knows it.
            const newer = entryAheadError(entry);
            if (newer !== null) {
              leave(entry);
              leaveWhole(waiting);
              waits ??= newer;
              continue;
            }
            // Applying it would record a category this code cannot tell from one it dropped: it is
            // left where the row stays, for the start to refuse, or for code that declares it.
            const applying = entry.landed < earlier ? knownOf(entry) : entry;
            const unknown = categoriesOfEntry(applying).find(
              (name) => categories.of(name) === undefined,
            );
            // Whatever it names was dropped since it was read.
            if (unknown !== undefined && entry.landed < earlier) continue;
            if (unknown !== undefined && !(await heldNow(entry))) {
              leave(entry);
              leaveWhole(waiting);
              waits ??= new CategoryAheadError(unknown);
              continue;
            }
            if (commitsAfterLifts(entry) && !(await heldNow(entry))) {
              // The row stays where it landed, for a read after a pass that stopped before the end.
              holdRow(entry);
              asked.push({ entry, store });
              continue;
            }
            let kind: Awaited<ReturnType<typeof appliedAgain>>;
            let commits: ForgetLedgerEntry = applying;
            try {
              if (forgets(entry) && !(await heldNow(entry))) {
                ({ entry: commits, kind } = await forgottenInTurn(applying, store));
              } else kind = await appliedWhole(applying, store);
            } catch (error) {
              if (!metNewerCode(error)) throw error;
              met = true;
              metInForce ||= inForce;
              failure ??= { error };
              if (await applicable(entry, store)) leaveWhole(unapplied);
              continue;
            }
            // Left where the row stays, as a young one is, so a later read applies it. One this code
            // can never apply whole holds no freeze, which nothing it waits for would end.
            if (kind !== null && typeof kind === "object") {
              leave(entry);
              leaveWhole(waiting);
              waits ??= kind.waits;
              continue;
            }
            if (kind === "blocked") {
              leave(entry);
              leaveWhole(blocked);
              continue;
            }
            if (kind !== null) tally.add(commits, kind);
            if (kind !== null && kind !== "disclosure") applied(commits);
            else {
              // An entry told late was committed again in this run: `lost` finds it held.
              toldLate(entry);
              if (
                !readBefore.has(entry.eventId) &&
                !toldBack.has(entry.eventId) &&
                (await lost(entry, covered))
              ) {
                pageTold.add(entry.eventId);
                pageWentBack = true;
                pageReachedPast = Math.max(pageReachedPast, entry.reached?.generation ?? 0);
              }
            }
          }
          const last = page.at(-1);
          // A round that met newer code reads every entry again from there.
          if (last !== undefined && !met && !metInForce) {
            if (inForce) {
              const latest = Math.max(...page.map(({ forgottenAt }) => Date.parse(forgottenAt)));
              if (Number.isFinite(latest)) await advance(FORGET_LEDGER_CURSOR, latest);
            }
            if (inForce) await advance(FORGET_LEDGER_LANDED, last.landed);
            if (row !== null) await advance(row, leftAt ?? last.landed);
          }
          if (pageWentBack && !met && !metInForce) {
            wentBack = true;
            reachedPast = Math.max(reachedPast, pageReachedPast);
            for (const eventId of pageTold) {
              toldBack.add(eventId);
              undeclared.add(eventId);
            }
          }
          const next = nextAfter(page);
          if (next === null) return;
          after = next;
        }
      } catch (error) {
        stopped.set(store, { at: after, inForce });
        throw error;
      }
    };

    // Reads the stores together, each entry in the turn it landed in whichever took it, as what a
    // person asked before the ledger moved, or moved back, comes before what they asked after. A
    // former one that fails is left for the others, and fails the pass once they are read; the one
    // in force ends it there, as what landed after where it stopped would run ahead of the rest.
    const readAll = async (stores: readonly PassStore[]): Promise<void> => {
      let reading: {
        readonly store: PassStore;
        readonly entries: AsyncGenerator<number, void>;
        landed: number;
      }[] = stores.map((store) => ({ store, entries: read(store), landed: 0 }));
      for (const store of stores) open.set(store.ledger, store);
      const goOn = async (one: (typeof reading)[number]): Promise<void> => {
        try {
          const next = await one.entries.next();
          if (next.done !== true) {
            one.landed = next.value;
            return;
          }
        } catch (error) {
          if (one.store.inForce || stoppedInForce) throw error;
          failure ??= { error };
        }
        reading = reading.filter((other) => other !== one);
        open.delete(one.store.ledger);
      };
      for (const one of reading) await goOn(one);
      while (reading.length > 0) {
        await goOn(reading.reduce((first, one) => (one.landed < first.landed ? one : first)));
      }
    };

    // What the pages read through tell of a restore is kept though a later one fails: the rows moved
    // past them.
    try {
      const opened = (await formers?.()) ?? { ledgers: [], failure: null };
      failure ??= opened.failure;
      // The ledger in force first, which takes the row a copy of it shares.
      const stores: PassStore[] =
        named === null ? [] : [{ ledger: named.ledger, row, inForce: true }];
      for (const former of opened.ledgers) {
        try {
          stores.push({ ledger: former.ledger, row: await former.landing.row(), inForce: false });
        } catch (error) {
          failure ??= { error };
        }
      }
      await readAll(stores);
    } catch (error) {
      failure ??= { error };
    } finally {
      if (wentBack) {
        undone += 1;
        past = Math.max(past, reachedPast);
      }
    }
    // A pass in which anything failed may have left uncommitted a lift one of them called off, which
    // would stand: it leaves them to the next, carried meanwhile, as it leaves those of a person
    // whose lift announced it left.
    for (const { entry, store } of asked) {
      if (failure === null && !liftsLeft.has(entry.personId)) {
        try {
          const kind = await appliedAgain(entry, store);
          // Committed since it was read, by another entry naming it: a record still tells the
          // restore that lost it.
          if (kind === "restriction") {
            tally.add(entry, kind);
            applied(entry);
          } else toldLate(entry);
          continue;
        } catch (error) {
          failure = { error };
        }
      }
      leaveFor(entry, unapplied);
    }
    // Carried whatever failed, from what was read: the rounds that fail until code that applies an
    // entry runs, or until a store answers, never read it again for long enough to carry it. Nothing
    // is carried while the ledger in force cannot be read on where its read stopped, as a copy
    // carried there a moment ago may be young. A former store holds only copies carried while it
    // was in force: one it hides costs a copy more at most.
    let standsKnown = true;
    if (due(toCarry(), at).length > 0) {
      for (const [store, { at: from, inForce }] of stopped) {
        try {
          await noteStanding(store, from);
        } catch {
          if (inForce) standsKnown = false;
        }
      }
    }
    try {
      if (standsKnown) await carry(due(toCarry(), at), at);
    } catch (error) {
      if (failure === null) throw error;
      logger.error("forget ledger's entries left to apply later could not be carried", { error });
    }
    if (failure !== null) throw failure.error;
    return {
      forgotten,
      intended,
      young: youngest === null ? null : youngest + FORGET_LEDGER_GRACE_MS,
      youngRedaction,
      waits,
      kept,
      leftBefore: leftEarlier,
      waiting: waiting.size,
      blocked: blocked.size,
    };
  };

  // Read after the page, so on a database that never went back each entry was written where the
  // database stood at most: the highest generation of the entries written since the latest restore
  // counted further than the database stands.
  const behind = async (
    page: readonly ForgetLedgerEntry[],
    covered: number,
    started: DatabaseStand,
    telling: Set<string>,
  ): Promise<number | null> => {
    const told = page.filter(
      (entry): entry is ForgetLedgerEntry & { readonly reached: LedgerReached } =>
        entry.reached !== undefined && since(entry, covered) && !toldBack.has(entry.eventId),
    );
    if (told.length === 0) return null;
    const stand = await standOf(storage);
    const ahead = told.filter(
      ({ reached, forgottenAt }) =>
        standsShortOf(stand, reached) ||
        (Date.parse(forgottenAt) < startedAt && standsShortOf(started, reached)),
    );
    for (const { eventId } of ahead) telling.add(eventId);
    return ahead.length === 0 ? null : Math.max(...ahead.map(({ reached }) => reached.generation));
  };

  // No row reads as a hold that ended long ago, after no failure.
  const storedHold = async (): Promise<Hold> => {
    const [until, attempts] = await Promise.all([
      checkpointStore.get(FORGET_LEDGER_HELD_UNTIL),
      checkpointStore.get(FORGET_LEDGER_ATTEMPTS),
    ]);
    return { until: new Date(until).toISOString(), attempts };
  };

  // A hold still running was set by another instance failing in the same round: this failure
  // waits for it rather than counting once more. The attempts are written first and cleared
  // first, so a hold half written counts one failure more than there was, and one half cleared
  // leaves only its end, which the next failure outlasts or waits for.
  const hold = async (at: number, failed: boolean): Promise<void> => {
    const held = await storedHold().catch(() => local ?? NO_HOLD);
    if (!isReleasedBy(held, new Date(at))) {
      local = held;
      dueAt = Date.parse(held.until);
      return;
    }
    local = holdAfter({ held, at, failed });
    dueAt = Date.parse(local.until);
    await checkpointStore.set(FORGET_LEDGER_ATTEMPTS, local.attempts);
    await checkpointStore.set(FORGET_LEDGER_HELD_UNTIL, dueAt);
  };

  const release = async (): Promise<void> => {
    local = null;
    const { until, attempts } = await storedHold();
    if (Date.parse(until) === 0 && attempts === 0) return;
    await checkpointStore.remove(FORGET_LEDGER_ATTEMPTS);
    await checkpointStore.remove(FORGET_LEDGER_HELD_UNTIL);
  };

  // A frozen tenant's database takes no write of where the ledger is read from. One that holds all
  // the ledger tells needs none, and answers; the rows are left stale until it thaws.
  const unlessFrozen = async (write: () => Promise<unknown>): Promise<void> => {
    try {
      await write();
    } catch (error) {
      if (!isFenceError(error)) throw error;
      rowsRefused += 1;
    }
  };

  const reconciled = async (now: Date): Promise<PassResult | ReconciliationFailed> => {
    const at = now.getTime();
    const told = restores;
    const refusedBefore = rowsRefused;
    let result: PassResult;
    // What says a restore waits, as this run read it: another found meanwhile moves it.
    let kept = 0;
    try {
      if (restoredSince) {
        kept = await checkpointStore.get(FORGET_LEDGER_RESTORED);
        if (kept === 0) {
          await unlessFrozen(async () => {
            kept = await keepRestoreFound(checkpointStore, clock);
          });
        }
      }
      result = await run(at);
    } catch (error) {
      done = false;
      // What newer code wrote waits for that code, spending no attempt.
      const ahead = metNewerCode(error);
      if (ahead) {
        logger.warn(
          "forget ledger's reconciliation waits for code that knows what newer code wrote; persons a restored backup brought back are not forgotten yet",
          { error },
        );
      } else {
        logger.error(
          "forget ledger could not be reconciled; persons a restored backup brought back are not forgotten yet",
          { error },
        );
      }
      await hold(at, !ahead).catch((holdError: unknown) =>
        logger.error("forget ledger's reconciliation could not be held", { error: holdError }),
      );
      return { failed: error };
    }
    if (result.forgotten > 0) {
      logger.warn("committed again forgettings the database did not hold", {
        forgotten: result.forgotten,
        intentions: result.intended,
      });
    }
    // It read the database before it went back: the reconciliation due since is still to come.
    if (told !== restores) return result;
    done = true;
    if (restoredSince) {
      // None was kept where a frozen tenant's database refused it.
      const taken =
        kept === 0
          ? Promise.resolve(true)
          : checkpointStore.compareAndSet(FORGET_LEDGER_RESTORED, kept, 0);
      await taken.catch((error: unknown) =>
        logger.error("the restore reconciled could not be taken; the next start reconciles again", {
          error,
        }),
      );
      // Another was found meanwhile.
      if (told !== restores) {
        done = false;
        return result;
      }
    }
    restoredSince = false;
    rowsStale = rowsRefused !== refusedBefore;
    marksUnread = false;
    leftBefore = result.leftBefore;
    settledAt = result.youngRedaction || result.waiting > 0 ? null : at;
    dueAt = result.young;
    periodicAt = at + reconcileEveryMs;
    await release().catch((error: unknown) =>
      logger.error("forget ledger's reconciliation hold could not be cleared", { error }),
    );
    await advance(FORGET_LEDGER_LAST_RUN, at).catch((error: unknown) =>
      logger.error("forget ledger's last reconciliation could not be kept", { error }),
    );
    return result;
  };

  const reconcile = async (now: Date): Promise<number | ReconciliationFailed> => {
    const result = await reconciled(now);
    return "failed" in result ? result : result.forgotten;
  };

  // Recorded once it removed an entry; a prune that rejects may have removed some, as one given up
  // on goes on behind.
  const recordPrune = ledgerPruneRecorder(recordAccess);
  const prune = async (at: number): Promise<void> => {
    if (keepForMs === null) return;
    const cutoff = new Date(at - keepForMs).toISOString();
    const before = earliest(cutoff, keptFrom ?? cutoff);
    if (ledger?.prune !== undefined) {
      try {
        const entries = await ledger.prune({ before });
        await recordPrune({ outcome: "ok", error: undefined, before, entries });
      } catch (error) {
        logger.error("forget ledger could not be pruned", { error });
        await recordPrune({ outcome: "failed", error, before, entries: 0 });
      }
    }
    if (formers === undefined || pruneFormer === undefined) return;
    // Those this reconciliation just read through; one that cannot be opened is pruned once it is.
    for (const former of (await formers()).ledgers) {
      const { prune: removes } = former.ledger;
      if (removes === undefined) continue;
      try {
        const pruned = await pruneFormer(
          { ...former.ledger, prune: removes },
          new Date(at),
          keepForMs,
        );
        await recordPrune({ outcome: "ok", error: undefined, ...pruned, former: true });
      } catch (error) {
        logger.error("former forget ledger could not be pruned", { error });
        await recordPrune({ outcome: "failed", error, before: cutoff, entries: 0 });
      }
    }
  };

  // Resolves whether this instance takes the periodic reconciliation: none took it within
  // `reconcileEvery`, no failure holds it, and this one moved the row first. A store that cannot
  // say lets it run, as the reconciliation will find out.
  const takePeriodic = async (at: number): Promise<boolean> => {
    let last: number;
    let until: number;
    try {
      [last, until] = await Promise.all([
        checkpointStore.get(FORGET_LEDGER_LAST_RUN),
        checkpointStore.get(FORGET_LEDGER_HELD_UNTIL),
      ]);
    } catch {
      return true;
    }
    // A run more than a round ahead was written by a clock that runs ahead: left as it is, it would
    // hold every instance's rounds off until that clock's time comes.
    const next = last > at + reconcileEveryMs ? at : Math.max(last + reconcileEveryMs, until);
    if (next > at) {
      periodicAt = next;
      return false;
    }
    const taken = await checkpointStore
      .compareAndSet(FORGET_LEDGER_LAST_RUN, last, at)
      .catch(() => true);
    // A run taken sets it again once it succeeds; one that fails is retried by its hold.
    periodicAt = at + reconcileEveryMs;
    return taken;
  };

  const outdated = (): void => {
    done = false;
    restoredSince = true;
    restores += 1;
    settledAt = null;
  };

  const forgottenBy = (result: number | ReconciliationFailed): number =>
    typeof result === "number" ? result : 0;

  return {
    reconcile,
    settle: async (now, after) => {
      if (settledAt !== null && settledAt > after) return true;
      const result = await reconciled(now);
      return !("failed" in result) && !result.youngRedaction;
    },
    sweep: async (now) => {
      const at = now.getTime();
      if (dueAt !== null && at >= dueAt) {
        // A retry after a failure: another instance's may hold it longer.
        if (local !== null) {
          // A store that cannot say lets this instance's own hold, which has ended, decide.
          const held = await storedHold().catch(() => NO_HOLD);
          const until = Date.parse(held.until);
          if (until > at) {
            dueAt = until;
            return 0;
          }
        }
        return forgottenBy(await reconcile(now));
      }
      if (at < periodicAt || !(await takePeriodic(at))) return 0;
      const result = await reconcile(now);
      if (typeof result === "number") {
        await prune(at);
        // After the prune, or a ledger's own expiry, the rows of redactions whose intention is gone.
        await tidyRedactionRows({ checkpoints: checkpointStore, inForce: ledger, formers, logger });
      }
      return forgottenBy(result);
    },
    nextDueAt: () => (dueAt === null ? null : new Date(dueAt)),
    reconciled: () => done,
    behindRestore: () => restoredSince,
    status: async () => {
      const [cursor, lastRun, held] = await Promise.all([
        checkpointStore.get(FORGET_LEDGER_CURSOR),
        checkpointStore.get(FORGET_LEDGER_LAST_RUN),
        storedHold(),
      ]);
      const timeOf = (at: number): string | null => (at === 0 ? null : new Date(at).toISOString());
      return {
        reconciled: done,
        appliedThrough: timeOf(cursor),
        lastRunAt: timeOf(lastRun),
        held: held.attempts === 0 && Date.parse(held.until) === 0 ? null : held,
        ...left,
      };
    },
    drain: async (now) => {
      const { forgotten, waits } = await run(now.getTime(), false);
      if (waits !== null) throw waits;
      return forgotten;
    },
    undone: () => undone,
    past: () => past,
    declared: (count) => {
      undone = Math.max(0, undone - count);
      if (undone === 0) {
        past = 0;
        undeclared.clear();
      }
      // The run that told it had begun before the database went back, perhaps: what it found held
      // then may be back.
      outdated();
      dueAt = clock.now().getTime();
    },
    outdated,
    restored: async (first) => {
      outdated();
      undone = 0;
      past = 0;
      // Told of another restore than the one found, perhaps: they tell it again if they still do.
      for (const eventId of undeclared) toldBack.delete(eventId);
      undeclared.clear();
      dueAt = clock.now().getTime();
      // A hold the copy brought back is not waited for: what it held was failing before the copy.
      local = null;
      if (!first) return;
      await release().catch((error: unknown) =>
        logger.error("forget ledger's reconciliation hold could not be cleared", { error }),
      );
    },
  };
};
