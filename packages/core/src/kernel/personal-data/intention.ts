import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerPosition,
  LedgerDisclosure,
  LedgerOutcome,
  LedgerReached,
  LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
import { ledgerEntryAheadOf } from "../../adapter/storage/forget-ledger-fields.ts";
import type { KeyOrigin } from "../../adapter/storage/key-origins.ts";
import type {
  HeldPersonalKey,
  PersonalKeyStore,
} from "../../adapter/storage/personal-key-store.ts";
import { isFenceError } from "../../adapter/storage/tenant-fence.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  ForgetLedgerEntryAheadError,
  ForgetLedgerUnavailableError,
} from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  type PersonalDataForgottenReason,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
} from "../../modules/bounda-events.ts";
import { actedBy } from "../shared/causation.ts";
import { disclosureEntryId } from "../shared/idempotency-key.ts";
import { appliedEntryOf, readCommitted } from "./applied-record.ts";
import { endedUnder } from "./ended-moves.ts";
import type { ForgetScope } from "./forget.ts";
import type { BoundedForgetLedger } from "./forget-ledger.ts";
import { originsUnder } from "./key-origins.ts";
import { categoriesOfEntry } from "./named-categories.ts";
import type { ValuePlacing } from "./placing.ts";

// A disclosure as the ledger keeps it, with its transfer as it was first recorded, and whose data.
export interface PersonLedgerDisclosure extends LedgerDisclosure {
  readonly person: string;
}

/**
 * The forgetting about to commit, as its `PersonalDataForgotten` will carry it.
 */
export interface ForgetIntention {
  readonly eventId: string;
  readonly forgottenAt: string;
  readonly reason: PersonalDataForgottenReason;
  /**
   * The keys the intention covers, which the forgetting may destroy or retain: one in force the
   * person holds in its scope that is not here was given to them after the intention was written.
   * `undefined` without a ledger, and for an entry that does not record them, which any key
   * matches.
   */
  readonly fingerprints?: readonly string[] | undefined;
  /**
   * What moves had ended under those keys, as the entry names it.
   */
  readonly endedMoves?: readonly EndedMove[] | undefined;
  /**
   * Where what those keys sealed was before, as the entry names it.
   */
  readonly origins?: readonly KeyOrigin[] | undefined;
  /**
   * What the entry it is applied again from says was asked for, and was done.
   */
  readonly categories?: readonly string[] | null | undefined;
  readonly committed?: false | undefined;
  readonly outcome?: LedgerOutcome | undefined;
}

// A restriction as it was asked, under the id and time its event has once it commits.
export interface AskedRestriction extends ForgetLedgerEntry {
  readonly restriction: Extract<LedgerRestriction, { type: typeof PROCESSING_RESTRICTED_EVENT }>;
}

// A change of a person's restrictions a lift commits before it plans: a restriction, or a lift
// announced the ledger read committed.
export interface ChangeBeforeLift extends ForgetLedgerEntry {
  readonly restriction: Extract<
    LedgerRestriction,
    {
      type: typeof PROCESSING_RESTRICTED_EVENT | typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT;
    }
  >;
}

// How many entries `asked` reads of the ledger at once.
export const ASKED_PAGE = 1_000;

export interface IntendArgs {
  readonly personId: string;
  readonly reason: PersonalDataForgottenReason;
  readonly scope: ForgetScope;
  readonly ends?: EndsKeptFunction;
  /**
   * Where the keys the person holds now are read, outside any transaction.
   */
  readonly keys: Pick<PersonalKeyStore, "list" | "predecessors">;
  // Who asked for it, whom the entry names for the event that commits it again.
  readonly actor?: string | undefined;
  /**
   * The entry says it `waitsForLift`.
   */
  readonly waitsForLift?: boolean | undefined;
}

export interface ForgetIntentions {
  /**
   * The intention of forgetting what `scope` covers of the person now, naming the keys it covers,
   * recorded in the ledger before it resolves.
   */
  intend(args: IntendArgs): Promise<ForgetIntention>;
  /**
   * Records an entry in the ledger, as an intention until the stream copies its commit. A ledger
   * that does not take it rejects with `ForgetLedgerUnavailableError`, and one whose fence refuses
   * it with the fence's error.
   */
  record(entry: ForgetLedgerEntry): Promise<void>;
  /**
   * What a lift commits, of what the database lacks, before it plans: the person's restrictions
   * the ledger in force and the former stores hold, asked or read committed, and the lifts
   * announced they read committed, each once, in the order `turnOf` gives. None without a store. A
   * store that cannot be opened or read rejects with `ForgetLedgerUnavailableError`, and one whose
   * fence refuses the read with its error. One that holds an entry of the person recording what
   * only newer code knows rejects with `ForgetLedgerEntryAheadError`, since this code cannot tell
   * what it keeps restricted.
   */
  asked(personId: string): Promise<readonly ChangeBeforeLift[]>;
  /**
   * Records each disclosure in the ledger, under an id derived from what tells it apart, so
   * recording it again changes nothing. A ledger that does not take them rejects with
   * `ForgetLedgerUnavailableError`, before the port is called.
   */
  disclose(disclosures: readonly PersonLedgerDisclosure[], at: string): Promise<void>;
  /**
   * What `intend` puts the person's values in place with, for a forgetting applied again, which
   * takes no intention; `undefined` for an app that marks nothing.
   */
  placing(): ValuePlacing | undefined;
}

export interface CoveredByFunction {
  (
    scope: ForgetScope,
    held: readonly HeldPersonalKey[],
    ends?: EndsKeptFunction,
  ): readonly HeldPersonalKey[];
}

/**
 * Whether the forgetting ends what an earlier one kept of the category, as an objection does.
 */
export interface EndsKeptFunction {
  (category: string): boolean;
}

/**
 * The keys a forgetting of `scope` covers among those the person holds: every one in force for the
 * person as a whole, those in force of the categories named, or the keys named by fingerprint,
 * whatever they are, and, of the categories `ends` names, those an earlier forgetting kept.
 */
export const coveredBy: CoveredByFunction = (scope, held, ends) =>
  scope.kind === "keys"
    ? held.filter(({ key }) => scope.fingerprints.includes(key.fingerprint))
    : held.filter(
        ({ category, retainedSince }) =>
          (retainedSince === null || ends?.(category) === true) &&
          (scope.kind === "whole" || scope.categories.includes(category)),
      );

// A lift announced only when the ledger read it committed: one it never read may never have
// happened.
const commitsBeforeLift = (entry: ForgetLedgerEntry): entry is ChangeBeforeLift =>
  entry.restriction?.type === PROCESSING_RESTRICTED_EVENT ||
  (entry.restriction?.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT &&
    entry.committed !== false);

export interface CommitsAfterLiftsFunction {
  (read: ForgetLedgerEntry): boolean;
}

// Whether the entry, as read, records a restriction that commits again after the lifts announced
// the database lacks. A restriction calls off the lifts announced it finds standing: one the ledger
// read committed, as `readCommitted` says, names those it called off, and commits before them so
// it calls off no other. One asked alone, or known by an entry standing for it that does not say,
// commits after them: its commit may have called off any of them.
export const commitsAfterLifts: CommitsAfterLiftsFunction = (read) =>
  read.restriction?.type === PROCESSING_RESTRICTED_EVENT && !readCommitted(read);

// When a lift commits the change the entry read records among those it commits first.
const turnOf = (read: ForgetLedgerEntry): number => {
  if (read.restriction?.type !== PROCESSING_RESTRICTED_EVENT) return 1;
  return commitsAfterLifts(read) ? 2 : 0;
};

// A change a lift commits first, and the entry it was read from.
interface Reading {
  readonly change: ChangeBeforeLift;
  readonly read: ForgetLedgerEntry;
}

// Which of two entries naming one change holds it: one read committed, which holds it as its commit
// made it, wherever the other is; then the entry itself over one standing for it, since it says
// whether its commit was read, and what that named, which one standing for it says only when it
// names it read committed.
const holdsOver = (read: ForgetLedgerEntry, known: ForgetLedgerEntry): boolean =>
  readCommitted(read) === readCommitted(known)
    ? read.appliedAgain === undefined && known.appliedAgain !== undefined
    : readCommitted(read);

// Reads into `asked` the changes of the person the store holds, and resolves the first entry of the
// person recording what only newer code knows, `null` without one.
const readPerson = async (
  store: Pick<ForgetLedger, "read">,
  personId: string,
  asked: Map<string, Reading>,
): Promise<ForgetLedgerEntryAheadError | null> => {
  for (let after: ForgetLedgerPosition | undefined; ; ) {
    const page = await store.read({
      ...(after === undefined ? {} : { after }),
      personId,
      limit: ASKED_PAGE,
    });
    for (const read of page) {
      after = { forgottenAt: read.forgottenAt, eventId: read.eventId };
      // A copy carried of one, or the record of one applied by hand, stands for it.
      const entry = appliedEntryOf(read);
      if (entry.personId !== personId) continue;
      const ahead = ledgerEntryAheadOf(read);
      if (ahead !== null) {
        return new ForgetLedgerEntryAheadError({ eventId: read.eventId, ...ahead });
      }
      if (!commitsBeforeLift(entry)) continue;
      const known = asked.get(entry.eventId);
      if (known === undefined || holdsOver(read, known.read)) {
        asked.set(entry.eventId, { change: entry, read });
      }
    }
    if (page.length < ASKED_PAGE) return null;
  }
};

export interface AskedInFunction {
  (
    store: Pick<ForgetLedger, "read">,
    personId: string,
  ): Promise<readonly ChangeBeforeLift[] | ForgetLedgerEntryAheadError>;
}

// What `ForgetIntentions.asked` gives of one store, in no order, or the error it rejects with for
// an entry only newer code knows.
export const askedIn: AskedInFunction = async (store, personId) => {
  const asked = new Map<string, Reading>();
  const newer = await readPerson(store, personId, asked);
  return newer ?? [...asked.values()].map(({ change }) => change);
};

// What the ledger keeps a forgetting asked for: the categories of the keys in force it names by
// fingerprint, so a retention's comes back as the categories it ended, and none for the keys an
// earlier forgetting retained, which is applied again to the keys it names.
const askedFor = (
  scope: ForgetScope,
  covered: readonly HeldPersonalKey[],
): readonly string[] | null => {
  if (scope.kind === "whole") return null;
  if (scope.kind === "categories") return scope.categories;
  return [
    ...new Set(
      covered.filter(({ retainedSince }) => retainedSince === null).map(({ category }) => category),
    ),
  ];
};

export interface CreateForgetIntentionsArgs {
  /**
   * `null` without a ledger: nothing is recorded, and no key is read for it.
   */
  readonly ledger: BoundedForgetLedger | null;
  /**
   * Where the categories an entry names are recorded before the ledger takes it, so a start of
   * code that dropped one refuses before the entry commits it.
   */
  readonly categories: Pick<PersonalKeyStore, "recordCategories">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  /**
   * Where the database stands, read before each intention is written, which the intention keeps;
   * one that rejects leaves it out.
   */
  readonly reached?: () => Promise<LedgerReached>;
  /**
   * Run before each intention of a forgetting: rejects, and so does the forgetting, while what the
   * database accepted of the declaration may be out of date.
   */
  readonly declarationCurrent?: () => Promise<void>;
  readonly placing?: () => ValuePlacing | undefined;
  // The former stores as the reconciliation opens them, which `asked` reads after the ledger in
  // force; none when omitted.
  readonly formers?: () => Promise<{
    readonly ledgers: readonly { readonly ledger: Pick<ForgetLedger, "read"> }[];
    readonly failure: { readonly error: unknown } | null;
  }>;
}

export interface CreateForgetIntentionsFunction {
  (args: CreateForgetIntentionsArgs): ForgetIntentions;
}

/**
 * Every forgetting writes its intention first, so the ledger holds it whether or not the commit
 * happens: an intention whose commit does not happen is committed by the next reconciliation,
 * since forgetting is what was asked.
 */
export const createForgetIntentions: CreateForgetIntentionsFunction = ({
  ledger,
  categories,
  ids,
  clock,
  logger,
  reached,
  declarationCurrent,
  placing = () => undefined,
  formers,
}) => {
  const append = async (entries: () => Promise<readonly ForgetLedgerEntry[]>): Promise<void> => {
    if (ledger === null) return;
    const appended = await entries();
    await categories.recordCategories(appended.flatMap(categoriesOfEntry));
    try {
      await ledger.append(appended);
    } catch (error) {
      // The tenant takes no write: what the ledger refused, the database refuses too.
      if (isFenceError(error)) throw error;
      throw new ForgetLedgerUnavailableError(error);
    }
  };
  // Without where the database stood, the entry tells no restore its commit missed, and misleads
  // none: the append that follows meets the same ledger, and fails as a ledger that is down does.
  const stood = async (): Promise<{ readonly reached?: LedgerReached }> => {
    if (reached === undefined) return {};
    try {
      return { reached: await reached() };
    } catch (error) {
      logger.warn("where the database stood could not be kept with the intention", { error });
      return {};
    }
  };
  const record = (entry: ForgetLedgerEntry): Promise<void> =>
    append(async () => [{ ...entry, committed: false, ...(await stood()) }]);
  return {
    intend: async ({ personId, reason, scope, ends, keys, actor, waitsForLift }) => {
      await declarationCurrent?.();
      await placing()?.now(
        personId,
        (key) => coveredBy(scope, [key], ends).length > 0,
        scope.kind === "keys" ? undefined : reason,
      );
      const eventId = ids.next();
      const forgottenAt = clock.now().toISOString();
      if (ledger === null) return { eventId, forgottenAt, reason };
      const covered = coveredBy(scope, await keys.list(personId), ends);
      const held = covered.map(({ key }) => key.fingerprint);
      // With the keys a reseal replaced by them, which a copy restored from before it holds.
      const fingerprints = [...held, ...(await keys.predecessors(personId, held))];
      const endedMoves = endedUnder(covered);
      const origins = originsUnder(covered);
      await record({
        personId,
        categories: askedFor(scope, covered),
        eventId,
        forgottenAt,
        reason,
        fingerprints,
        ...(endedMoves.length === 0 ? {} : { endedMoves }),
        ...(origins.length === 0 ? {} : { origins }),
        ...actedBy(actor),
        ...(waitsForLift === true ? { waitsForLift } : {}),
      });
      return { eventId, forgottenAt, reason, fingerprints, endedMoves, origins };
    },
    record,
    placing,
    asked: async (personId) => {
      const asked = new Map<string, Reading>();
      let newer: ForgetLedgerEntryAheadError | null = null;
      // Every store the reconciliation reads: a lift announced in one left unread would stand over
      // a restriction committed without it, which calls it off.
      try {
        if (ledger !== null) newer = await readPerson(ledger, personId, asked);
        if (newer === null && formers !== undefined) {
          const opened = await formers();
          if (opened.failure !== null) throw opened.failure.error;
          for (const former of opened.ledgers) {
            newer = await readPerson(former.ledger, personId, asked);
            if (newer !== null) break;
          }
        }
      } catch (error) {
        if (isFenceError(error)) throw error;
        throw new ForgetLedgerUnavailableError(error);
      }
      if (newer !== null) throw newer;
      return [...asked.values()]
        .map(({ change, read }) => ({ change, turn: turnOf(read) }))
        .sort((a, b) => a.turn - b.turn)
        .map(({ change }) => change);
    },
    disclose: (disclosures, at) =>
      append(async () =>
        disclosures.map(({ person, ...disclosure }) => ({
          personId: person,
          categories: null,
          eventId: disclosureEntryId({ person, ...disclosure }),
          forgottenAt: at,
          reason: "requested",
          disclosure,
          committed: false,
        })),
      ),
  };
};
