import {
  PERSONAL_DATA_FORGOTTEN_REASONS,
  type PersonalDataForgottenReason,
  type PROCESSING_RESTRICTED_EVENT,
  type PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  type PROCESSING_RESTRICTION_LIFTED_EVENT,
  type ProcessingRestrictedPayload,
  type ProcessingRestrictionLiftAnnouncedPayload,
  type ProcessingRestrictionLiftedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";
import type { RecipientLaws } from "../../modules/recipient.ts";
import { codePointOrder } from "../sql/order.ts";
import type { EndedMove } from "./ended-moves.ts";
import type { KeyOrigin } from "./key-origins.ts";
import { storedRecipientLawsOf } from "./recipient-laws.ts";
import type { TenantFenceStore } from "./tenant-fence.ts";

/**
 * A change of a person's restrictions as the ledger keeps it: the event that records it, with its
 * payload, which holds ids, grounds, category names and times, and every restriction the person
 * has after it, so a restore that lost it applies it again as it stands.
 */
export type LedgerRestriction =
  | {
      readonly type: typeof PROCESSING_RESTRICTED_EVENT;
      readonly payload: ProcessingRestrictedPayload;
    }
  | {
      readonly type: typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT;
      readonly payload: ProcessingRestrictionLiftAnnouncedPayload;
    }
  | {
      readonly type: typeof PROCESSING_RESTRICTION_LIFTED_EVENT;
      readonly payload: ProcessingRestrictionLiftedPayload;
    };

/**
 * A redaction as the ledger keeps it: the events and fields it was asked for, ids and names
 * alone, so a restore that lost it seals those fields again.
 */
export interface LedgerRedaction {
  readonly events: readonly RedactedEvent[];
}

/**
 * A disclosure as the ledger keeps it: the port, its implementation and recipient's identity then, and the category
 * of what it received, ids and names alone, so a restore that lost it still tells the recipient.
 */
export interface LedgerDisclosure {
  readonly port: string;
  readonly implementation: string;
  readonly recipient: string;
  readonly country: string;
  /**
   * What each law the app declared said of the recipient when the disclosure was first recorded,
   * as `PersonRecipient.laws` had it then: kept as it was, since the regime of a country, the
   * article of a safeguard and a partial adequacy decision are those of that day.
   */
  readonly laws: RecipientLaws;
  readonly category: string;
}

/**
 * Where the database stood when an intention was written: the position of its newest event and its
 * restore generation, which only goes up, and which every restore counted moves past what the
 * database reached before.
 */
export interface LedgerReached {
  readonly position: number;
  readonly generation: number;
}

/**
 * One forgetting as the ledger keeps it: whom, which `PersonalDataForgotten` says so, when, why,
 * which of their categories it was asked for, and which keys it covers. Ids, names, a time and
 * fingerprints, nothing else: the ledger is a suppression list, the one thing about a forgotten
 * person that has to outlive their data. The runtime writes it before the forgetting commits, so
 * an entry may name an event no store holds.
 */
export interface ForgetLedgerEntry {
  readonly personId: string;
  /**
   * The categories the forgetting was asked for, `null` for the person as a whole: forgetting
   * them again forgets those again, as the request did.
   */
  readonly categories: readonly string[] | null;
  /**
   * The id of the `PersonalDataForgotten` event, which no other copy of the store gives to another
   * event, unlike its position.
   */
  readonly eventId: string;
  /**
   * The event's timestamp, as `Date.prototype.toISOString` writes it.
   */
  readonly forgottenAt: string;
  readonly reason: PersonalDataForgottenReason;
  /**
   * The fingerprints of the keys in force the forgetting covered when it was asked: the
   * reconciliation commits it again only while the person holds one of them, since any other key
   * was given to them after. Absent from an entry written by a Bounda that did not record them, which any key
   * matches.
   */
  readonly fingerprints?: readonly string[];
  /**
   * Present on an entry that records a change of the person's restrictions rather than a
   * forgetting, whose `eventId` and `forgottenAt` are that event's, `reason` `requested` and
   * `categories` `null`: a restriction has to outlive a restore as a forgetting does. On an
   * intention it is the change as it was asked, and once the entry is committed, as its event
   * says it.
   */
  readonly restriction?: LedgerRestriction;
  /**
   * Who asked for the forgetting, redaction or change of restrictions the entry records, as `as`
   * named them, which the event that commits it again names in its metadata: present on one asked
   * or committed by an actor, absent on any other entry.
   */
  readonly actor?: string;
  /**
   * Present on an entry that records a redaction rather than a forgetting, whose `eventId` and
   * `forgottenAt` are its `PersonalDataRedacted`'s, `reason` `requested` and `categories` `null`:
   * a value made unreadable has to stay so after a restore as a forgotten one does. One that names
   * no event withdraws the intention whose `eventId` its own ends `:refused` after, a millisecond
   * after its `forgottenAt`: the runtime writes it once the redaction's transaction committed its
   * refusal, before the refusal is told, so no reconciliation applies that intention after a
   * restore either.
   */
  readonly redaction?: LedgerRedaction;
  /**
   * Present on an entry that records a disclosure to a recipient rather than a forgetting, whose
   * `eventId` is derived from the person, the port, the implementation, the recipient's name and country, its
   * laws and the category, `forgottenAt` is when it was first recorded, `reason` `requested` and `categories` `null`: whom a recipient
   * holds data of has to outlive a restore, so it is told when they are forgotten.
   */
  readonly disclosure?: LedgerDisclosure;
  /**
   * `false` on an intention the runtime wrote before its commit, until the stream copies the
   * commit, which leaves it out: a committed entry the database lacks was undone by a restore,
   * an intention may never have committed. Absent, the entry is committed, as every entry written
   * before Bounda told them apart. A disclosure's entry stays `false`: the stream copies none.
   */
  readonly committed?: false;
  /**
   * Where the database stood when the runtime wrote the entry as an intention, which a ledger keeps
   * with it: what tells a restore of a copy taken before the intention though its commit never
   * reached the ledger. A ledger may drop it once the entry is committed. Absent from an entry the
   * stream wrote, and from one written before Bounda recorded it.
   */
  readonly reached?: LedgerReached;
  /**
   * Present on an entry that stands for another under a later time: one applied again by hand, as
   * `bounda forget-ledger apply` and `bounda forget --from` apply them, or one carried while it
   * waits to apply, which the reconciliation copies once as old as `forgetLedgerCarryAge` says so a
   * store that erases entries on its own does not lose it. That entry's `eventId` and `forgottenAt`, under
   * which the database holds or is to hold what it records, while this entry's own are a new id and
   * when it was made. Every other field is that entry's, and a carried one stays an intention,
   * naming in `committed` whether the ledger read that entry committed. It is read as that entry,
   * by the reconciliation of a copy taken before then too, and pruned `keepFor` after its own time.
   */
  readonly appliedAgain?: ForgetLedgerAppliedAgain;
  /**
   * Present on a forgetting of keys under which values had already ended before it: when a field
   * moves to another category, a value of it past its days by then is destroyed rather than moved.
   * It names each of those moves and what held the values it ended, and a database restored from
   * before it ends the same ones, whatever their field's category since. An entry without it is
   * applied to what its keys seal where their fields were at `forgottenAt`, and to nothing else.
   */
  readonly endedMoves?: readonly EndedMove[];
  /**
   * Present on a forgetting of keys that sealed values another key had sealed before, or none: when
   * a field moves to another category, its values are sealed under a key of that one. A database
   * restored from before the move holds them where they were, and does to them there what the
   * forgetting did. An entry without it reaches them only where the declaration tells they went.
   */
  readonly origins?: readonly KeyOrigin[];
  /**
   * `true` on a forgetting a policy or a process asked for on no basis that opens a restriction. It
   * is read on an intention alone: the reconciliation does not commit it while a restriction the
   * person asked for keeps what it would forget, nor once the ledger holds such a restriction made
   * after it, since the run that asked for it waits for the lift and asks again. A commit is
   * forgotten again whatever restricts the person.
   */
  readonly waitsForLift?: true;
  /**
   * What the forgetting did, as its event says, which a restored copy does again whatever the
   * declaration says by then. Absent from an intention, whose commit brings it, and from an entry
   * of a Bounda that did not record it, which is judged by the rules the database had accepted.
   */
  readonly outcome?: LedgerOutcome;
}

/**
 * The categories a forgetting forgot, and those of which something is still kept after it, under
 * an exemption. One in both was forgotten but for what an earlier forgetting had kept of it.
 */
export interface LedgerOutcome {
  readonly forgotten: readonly string[];
  readonly retained: readonly string[];
}

/**
 * The entry another stands for, as that one names it in `appliedAgain`.
 */
export interface ForgetLedgerAppliedAgain extends ForgetLedgerPosition {
  /**
   * `true` when the ledger read that entry committed, which the entry standing for it, an
   * intention until its own commit, does not say: what is applied again of it is decided as for
   * that entry, while whether it tells a restore is still the standing entry's own. Absent, it is
   * decided by the standing entry's `committed`, as for an entry written before Bounda kept it.
   */
  readonly committed?: true;
}

/**
 * Where an entry sits in the ledger, which orders entries by `forgottenAt`, then by `eventId`,
 * both compared by code point.
 */
export interface ForgetLedgerPosition {
  readonly forgottenAt: string;
  readonly eventId: string;
}

/**
 * A value raised under one of the ledger's marks, and when: `raisedAt` as
 * `Date.prototype.toISOString` writes it, the clock of the instance that raised it.
 */
export interface ForgetLedgerMark {
  readonly value: number;
  readonly raisedAt: string;
  /**
   * For a mark of how far a walk of personal data went, a digest of every value it ended as past
   * its days, `0` when it ended none; left out of any other mark, and where nothing tells. A value
   * raised again at the same time with another digest, or without one, keeps none from then on, nor
   * `endedOwn`.
   */
  readonly ended?: number;
  /**
   * Set when some of those values were of the field the mark is of.
   */
  readonly endedOwn?: true;
}

export interface ReadForgetLedgerArgs {
  /**
   * Read the entries past this position; from the first when omitted.
   */
  readonly after?: ForgetLedgerPosition;
  /**
   * Read only the entries whose `personId` is this, in the same order past `after`; every
   * person's when omitted. The runtime keeps only that person's of what the read hands out, so a
   * ledger that ignores it is still correct, but is read whole where a part would do.
   */
  readonly personId?: string;
  readonly limit: number;
}

/**
 * How many `landed` units a millisecond holds: a ledger gives each write a value no lower than the
 * time it lands at in milliseconds times this.
 */
export const LANDED_PER_MS = 1_000;

/**
 * An entry as `readLanded` hands it out, with where it landed.
 */
export interface LandedForgetLedgerEntry extends ForgetLedgerEntry {
  /**
   * Where the ledger took the write that left the entry as it reads now, the last `append` that
   * added it or turned it committed: past every value given to a write the ledger took before
   * and past the `landedAfter` it was appended with, and at least the time it was written in
   * milliseconds times `LANDED_PER_MS`.
   */
  readonly landed: number;
}

/**
 * Where an entry sits in the order `readLanded` hands them out: by `landed`, then by `eventId`,
 * compared by code point.
 */
export interface ForgetLedgerLanding {
  readonly landed: number;
  readonly eventId: string;
}

export interface ByLandingFunction {
  (a: ForgetLedgerLanding, b: ForgetLedgerLanding): number;
}

/**
 * Compares two landings in the order `readLanded` hands entries out, for `Array.prototype.sort`.
 */
export const byLanding: ByLandingFunction = (a, b) =>
  a.landed - b.landed || codePointOrder(a.eventId, b.eventId);

export interface ReadLandedForgetLedgerArgs {
  /**
   * Read the entries past this landing; from the first when omitted.
   */
  readonly after?: ForgetLedgerLanding;
  readonly limit: number;
}

export interface AppendForgetLedgerOptions {
  /**
   * A landing every write this call takes lands past, whatever the clock of whoever writes says:
   * the highest landing the database has read, which the runtime passes, so a write is never read
   * as one landed before what the database read already, though the store is new or the writer's
   * clock runs behind.
   */
  readonly landedAfter?: number;
}

export interface PruneForgetLedgerArgs {
  /**
   * Remove the entries whose `forgottenAt` is earlier than this, as `Date.prototype.toISOString`
   * writes it.
   */
  readonly before: string;
}

/**
 * The record of every person forgotten, and of every change of a person's restrictions, kept
 * outside the database, so restoring a copy of the database taken before someone was forgotten or
 * restricted forgets or restricts them again. The runtime appends each
 * forgetting to it before the forgetting commits, and again from the stream once it has, and
 * reads it when the app starts and every `reconcileEvery` while it runs. One ledger holds one
 * store: a ledger built for a tenant sees only that tenant's entries.
 *
 * A ledger must be strongly consistent: every write it accepted, entry, mark or fence, shows to
 * the next read that starts after the write resolved, whichever instance, process or handle reads.
 * The reconciliation reads past a cursor and never looks back below it, so an entry a read shows
 * late would never be applied again after a restore. A store whose reads may lag its writes, as an
 * eventually consistent key-value store, cannot keep one.
 */
export interface ForgetLedger {
  /**
   * Adds the entries, one per `eventId`, each with every field it has: an event names one person
   * at one time, so appending the same entries again leaves the ledger as it was. An entry
   * appended committed, in this call or before, reads committed from then on, whatever is appended
   * after, and an intention turned committed so takes the `restriction` of the entry that turned
   * it, when that names one: a restriction commits naming every lift announced it called off,
   * which its intention could not know of one announced since. It takes the `outcome` of that entry
   * too. Nothing else of an entry appended
   * again changes. The ledger lands every write this call takes past `options.landedAfter`.
   */
  append(entries: readonly ForgetLedgerEntry[], options?: AppendForgetLedgerOptions): Promise<void>;
  /**
   * Up to `limit` entries past `after`, in the ledger's order, each with the fields it was appended
   * with and no other: a field Bounda does not know reads as one newer code wrote, and the runtime
   * leaves its entry for that code.
   */
  read(args: ReadForgetLedgerArgs): Promise<readonly ForgetLedgerEntry[]>;
  /**
   * Up to `limit` entries past `after`, in the order the ledger took them, each as `read` hands it
   * out, with `landed`:
   * what the runtime reads the ledger by, so a write that lands late, however old its
   * `forgottenAt`, is read all the same. A read past a landing shows every write the ledger took
   * after a read that handed out that landing. Required: a ledger read by `forgottenAt` alone
   * would never show again a write that lands after a reconciliation read past its time, and one
   * without it fails the start with `ConfigurationError`.
   */
  readLanded(args: ReadLandedForgetLedgerArgs): Promise<readonly LandedForgetLedgerEntry[]>;
  /**
   * Removed: a ledger whose reads lag its writes is no forget ledger, since an entry shown later
   * than any bound it declares is never read again. A ledger that sets it fails the start with
   * `ConfigurationError`.
   *
   * @deprecated A forget ledger must show every write to the next read.
   */
  readonly visibilityDelayMs?: never;
  /**
   * Removes the entries older than `before`, and resolves to how many it removed, which the access
   * log records: what the runtime calls with every periodic reconciliation when `keepFor` is set,
   * and `pruneTenantForgetLedger` with no app running. A store that expires entries on its own
   * leaves it out and expires each entry `keepForMs` after its `forgottenAt` instead, never one
   * before an entry of an earlier `forgottenAt`, so the withdrawal of a refused redaction outlives
   * its intention.
   */
  prune?(args: PruneForgetLedgerArgs): Promise<number>;
  /**
   * Every tenant whose entries the ledger's store holds, this ledger's own and others', in
   * code-point order: what `pruneTenantForgetLedger` reads to reach every tenant of a store that
   * holds several. A store that cannot list them leaves it out.
   */
  tenants?(): Promise<readonly string[]>;
  /**
   * What tells the store the ledger keeps its entries in, compared with `===`: ledgers with one
   * `storeId` share a store, whichever tenant each was opened for, and
   * `bounda forget-ledger prune --all-tenants` visits each store once by it. An adapter's ledger
   * gives one. A ledger of your own that a configuration defines anew for every tenant gives one too,
   * such as the name of its database, never a secret, and so does one whose definition opens
   * another store depending on the tenant; without it, each definition is a store of its own,
   * whichever tenant it is opened for. As text, it also tells a copy of the store, named by
   * another, apart from the store it was copied from.
   */
  readonly storeId?: unknown;
  /**
   * A ledger over this one's store for another tenant, whose entries it keeps apart as this one
   * keeps its own: what reaches a tenant's entries in a store its configuration does not open for
   * it, as one a definition opens per tenant holds after the tenant moved. A ledger that a
   * definition opens in another store depending on the tenant gives it, beside `storeId`; one
   * whose definition opens the same store whichever tenant it is called for, as an adapter's, has
   * no need of it.
   */
  forTenant?(tenant: string): ForgetLedger | Promise<ForgetLedger>;
  /**
   * The values raised under `name` for this ledger's store, highest first, each value's earliest
   * time first, and none for a mark never raised. What the runtime keeps of the database outside
   * it: a copy restored while the app was stopped holds less than the ledger says the database
   * reached. A ledger keeps every value with each time it was raised, until `pruneMarks` lets them
   * go: what tells two restores counted with one number apart. A ledger of your own without `pruneMarks` may keep the highest value alone, with the time it was
   * first raised, and then counts one restore fewer after two instances count with one number.
   */
  readMark(name: string): Promise<readonly ForgetLedgerMark[]>;
  /**
   * Adds `mark.value`, raised at `mark.raisedAt`, to the values of the mark `name`, whose highest
   * never goes down: a value raised again at another time is kept again, with that time, and at
   * the same time once.
   */
  raiseMark(name: string, mark: ForgetLedgerMark): Promise<void>;
  /**
   * Removes the values of the mark `name` raised before `before`, but the highest of them at its
   * earliest time: what the runtime calls once it has compared them with the database. A ledger
   * that keeps the highest value alone leaves it out.
   */
  pruneMarks?(name: string, before: string): Promise<void>;
  /**
   * Removes the entries and marks of this ledger's store, other stores' left as they were, and
   * resolves `true` once it removed every one it found, `false` when it removed part only, to be
   * called again, as a store that deletes one key a call does within what one call may do: what
   * the runtime calls once its tenant is forgotten and every recipient of the tenant's data told,
   * when nothing can need them any longer. It leaves the fence as it is, so nothing is appended
   * afterwards. A call that fails is made again.
   */
  clear(): Promise<boolean>;
  /**
   * The fence of this ledger's store, as `TenantFenceStore` describes it: `append` and `raiseMark`
   * reject with its error, writing nothing, once it is raised, whatever instance calls them, and
   * one under way when it is raised ends before `set` resolves. `read`, `readMark`, `pruneMarks`, `prune` and
   * `clear` go on. A ledger several instances write must check it in the same atomic step as the
   * write; one only the tenant's own writer writes may check it in that writer.
   */
  readonly fence: TenantFenceStore;
  /**
   * Releases what the ledger holds open; called when the app stops.
   */
  close?(): Promise<void>;
}

export interface CreateForgetLedgerArgs {
  /**
   * The tenant the app serves, whose entries the ledger keeps apart from other tenants':
   * `DEFAULT_TENANT` for an app that names none.
   */
  readonly tenant: string;
  /**
   * How long the app keeps each entry after its `forgottenAt`, from `keepFor`; `undefined` keeps
   * entries until `clear`. Only a ledger without `prune` uses it, to expire its entries itself.
   */
  readonly keepForMs?: number | undefined;
}

export interface ForgottenReasonOfFunction {
  (stored: unknown): PersonalDataForgottenReason;
}

/**
 * The reason a ledger of your own stored, read back: one Bounda knows, or `requested` for anything
 * else, as for an entry written before the reason was stored.
 */
export const forgottenReasonOf: ForgottenReasonOfFunction = (stored) =>
  PERSONAL_DATA_FORGOTTEN_REASONS.includes(stored as PersonalDataForgottenReason)
    ? (stored as PersonalDataForgottenReason)
    : "requested";

export interface ByForgetLedgerOrderFunction {
  (a: ForgetLedgerPosition, b: ForgetLedgerPosition): number;
}

/**
 * Compares two positions in a ledger's order, for `Array.prototype.sort`: what a ledger of your
 * own sorts by.
 */
export const byForgetLedgerOrder: ByForgetLedgerOrderFunction = (a, b) =>
  codePointOrder(a.forgottenAt, b.forgottenAt) || codePointOrder(a.eventId, b.eventId);

export interface LedgerAppliedAgainOfFunction {
  (stored: unknown): ForgetLedgerAppliedAgain | null;
}

/**
 * The entry another stands for, as a ledger stored it in `appliedAgain`, read back: its id and
 * time, with `committed` when it is `true`, `null` for anything else, which a ledger must not read
 * as an entry that stands for none.
 */
export const ledgerAppliedAgainOf: LedgerAppliedAgainOfFunction = (stored) => {
  if (typeof stored !== "object" || stored === null) return null;
  const eventId: unknown = Reflect.get(stored, "eventId");
  const forgottenAt: unknown = Reflect.get(stored, "forgottenAt");
  if (typeof eventId !== "string" || typeof forgottenAt !== "string") return null;
  return Reflect.get(stored, "committed") === true
    ? { eventId, forgottenAt, committed: true }
    : { eventId, forgottenAt };
};

export interface LedgerDisclosureOfFunction {
  (stored: unknown): LedgerDisclosure | null;
}

const isText = (value: unknown): value is string => typeof value === "string";

/**
 * A disclosure a ledger stored, read back: one as `LedgerDisclosure` has it, its laws as they were
 * kept. `null` for anything else, which a ledger must not
 * read as an entry without a disclosure: that would be a forgetting of the person as a whole. One
 * without its `implementation` was written before disclosures kept it: remove the entry.
 */
export const ledgerDisclosureOf: LedgerDisclosureOfFunction = (stored) => {
  if (typeof stored !== "object" || stored === null) return null;
  const [port, implementation, recipient, country, category]: unknown[] = [
    "port",
    "implementation",
    "recipient",
    "country",
    "category",
  ].map((field) => Reflect.get(stored, field));
  if (
    !(
      isText(port) &&
      isText(implementation) &&
      isText(recipient) &&
      isText(country) &&
      isText(category)
    )
  ) {
    return null;
  }
  const laws = storedRecipientLawsOf(Reflect.get(stored, "laws"));
  return laws === null ? null : { port, implementation, recipient, country, laws, category };
};
