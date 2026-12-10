import type { StoredEvent } from "../contracts/event.ts";
import type {
  PersonalCategoryName,
  ProcessingRestriction,
  RestrictionGround,
  RetiredPersonalCategoryName,
} from "./personal-data.ts";
import type { NotifiedRecipient } from "./recipient.ts";

/**
 * The aggregate the runtime's own events belong to, one stream per subject: a read model
 * projects them from `projections/bounda/<event>.ts`, and a policy reacts to them from
 * `policies/bounda/<action>-on-<event>.ts`. No aggregate of the app can take the name.
 */
export const BOUNDA_AGGREGATE: "bounda" = "bounda";

/**
 * Appended by the runtime to the stream of a scheduled command's aggregate once the command is
 * given up. No event of the app can take the name.
 */
export const SCHEDULED_COMMAND_FAILED_EVENT: "ScheduledCommandFailed" = "ScheduledCommandFailed";

/**
 * The schema version of every event the runtime writes itself: those of `bounda`,
 * `ScheduledCommandFailed` and a process's lifecycle, but for the four lifecycle events that carry
 * the process's state, `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and
 * `ProcessTimedOut`, written in the version of the state its `state.upcast.ts` gives. One of them
 * stored in a later version was written by newer code, and reading it rejects with
 * `SchemaAheadError`.
 */
export const RUNTIME_SCHEMA_VERSION: number = 1;

/**
 * Appended to the stream `bounda:<personId>` once the person's key is gone, by `forget(personId)`,
 * a policy or process that forgets them, or the retention: every event's personal field of theirs
 * reads as `null` from then on, and every read model that projects such fields handles it. It
 * names the stored commands that held the person's data and went with the key, since no other
 * event records them. With a forget ledger, the reconciliation may append it again, with the same
 * id, time and reason, to a store that lost it.
 */
export const PERSONAL_DATA_FORGOTTEN_EVENT: "PersonalDataForgotten" = "PersonalDataForgotten";

/**
 * A command scheduled with `delay` that `forget` cancelled before it ran.
 */
export interface CancelledCommand {
  readonly commandId: string;
  readonly type: string;
}

/**
 * The dead letter of a scheduled command that `forget` removed, whatever its status.
 */
export interface RemovedDeadLetter {
  readonly id: string;
  readonly commandType: string;
}

/**
 * Why a person was forgotten: `requested` by `forget`, from a client or a policy or process, or
 * by `bounda forget --from` for a bare id, `objection`, by `forget` with `objection`, after an
 * objection the app upheld (article 21), or `retention`, past `runtime.personalData.retention`, or
 * a category's own, without activity. A forgetting committed again from
 * `runtime.personalData.forgetLedger`, after a restore or a commit that never happened, keeps the
 * reason it was asked with.
 */
export type PersonalDataForgottenReason = "requested" | "objection" | "retention";

/**
 * Every reason a person is forgotten for.
 */
export const PERSONAL_DATA_FORGOTTEN_REASONS: readonly PersonalDataForgottenReason[] = [
  "requested",
  "objection",
  "retention",
];

export interface PersonalDataForgottenPayload {
  readonly personId: string;
  readonly reason: PersonalDataForgottenReason;
  /**
   * Whether the person was forgotten as a whole, by `forget(person)`, the app's retention or a
   * restore of either, with no key left in force; `false` when only some categories were, by
   * `forget(person, { categories })` or a category's retention, or when a forgetting committed
   * again kept a key given to the person after it.
   */
  readonly whole: boolean;
  /**
   * The categories forgotten: their fields read as `null` from then on. As a whole, every
   * category but those `retained`.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * The categories kept under an erasure exemption instead, restricted until their retention ends,
   * when another `PersonalDataForgotten` names them in `expired`.
   */
  readonly retained: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * The categories kept at an earlier forgetting whose retention ended: what was kept of them is
   * forgotten now.
   */
  readonly expired: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * The fingerprints of the keys the forgetting covered, destroyed or retained, none when it
   * covered none: a key in force the person holds whose fingerprint is not here was given to them
   * after. Absent from a forgetting recorded before Bounda 0.4.0.
   */
  readonly fingerprints?: readonly string[];
  readonly cancelledCommands: readonly CancelledCommand[];
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * the person, or may have been, in a category the change touches, as the store recorded it when
   * the event committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type PersonalDataForgottenEvent = StoredEvent<
  typeof PERSONAL_DATA_FORGOTTEN_EVENT,
  PersonalDataForgottenPayload
>;

/**
 * Appended by `restrict(personId, { ground })` to the stream `bounda:<personId>`, once the
 * restriction is recorded: from then on nothing processes the data it covers but storage, unless
 * on a basis of article 18(2) named explicitly. A command that would read or write it is refused
 * with `ProcessingRestrictedError`, a reaction that would waits as a dead letter, a query leaves
 * the rows out. Handling it is optional: a read model may show the person as restricted, a policy
 * may tell those the data went to (article 19).
 */
export const PROCESSING_RESTRICTED_EVENT: "ProcessingRestricted" = "ProcessingRestricted";

/**
 * Appended by `unrestrict(personId, { notice })` with a duration, to the stream
 * `bounda:<personId>`, when the lift is announced: article 18(3) asks that the person be told
 * before it, so a policy reacting to it tells them. The restrictions it names hold until
 * `liftsAt`, when the runtime lifts them and no other, unless a `restrict` on the same ground or
 * another announcement of them comes first.
 */
export const PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT: "ProcessingRestrictionLiftAnnounced" =
  "ProcessingRestrictionLiftAnnounced";

/**
 * Appended to the stream `bounda:<personId>` once a restriction is lifted, at once by
 * `unrestrict(personId, { notice: "given" })` or when an announced lift comes due: the dead
 * letters the restriction caused are retried by the runtime, in the background.
 */
export const PROCESSING_RESTRICTION_LIFTED_EVENT: "ProcessingRestrictionLifted" =
  "ProcessingRestrictionLifted";

/**
 * A restriction as a lift names it: its ground, its category, `null` for the person as a whole,
 * and `by`, the id of the `ProcessingRestricted` event that made it.
 */
export interface LiftedRestriction {
  readonly by: string;
  readonly ground: RestrictionGround;
  readonly category: PersonalCategoryName | RetiredPersonalCategoryName | null;
}

export interface ProcessingRestrictedPayload {
  readonly personId: string;
  readonly ground: RestrictionGround;
  /**
   * The categories restricted, `null` for the person as a whole.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
  /**
   * The ids of the `ProcessingRestrictionLiftAnnounced` events whose lifts of this ground it
   * calls off: those standing when it committed, none when no lift was announced.
   */
  readonly callsOff: readonly string[];
  /**
   * Every restriction the person has once this one is recorded, as `app.restrictions` reads them.
   */
  readonly restrictions: readonly ProcessingRestriction[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * the person, or may have been, in a category the change touches, as the store recorded it when
   * the event committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type ProcessingRestrictedEvent = StoredEvent<
  typeof PROCESSING_RESTRICTED_EVENT,
  ProcessingRestrictedPayload
>;

export interface ProcessingRestrictionLiftAnnouncedPayload {
  readonly personId: string;
  /**
   * The grounds whose restrictions the lift covers.
   */
  readonly grounds: readonly RestrictionGround[];
  /**
   * The categories lifted, `null` for every category the grounds cover.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
  /**
   * When the restriction is lifted, as an ISO timestamp.
   */
  readonly liftsAt: string;
  /**
   * The restrictions the lift covers, as the announcement found them: once due it lifts those
   * still held, and none made since.
   */
  readonly lifts: readonly LiftedRestriction[];
  /**
   * The ids of the announcements it takes the place of: those that stood, when it was appended,
   * over a ground and category it announces. What they were to lift there lifts at this one's
   * `liftsAt`.
   */
  readonly replaces: readonly string[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * the person, or may have been, in a category the change touches, as the store recorded it when
   * the event committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type ProcessingRestrictionLiftAnnouncedEvent = StoredEvent<
  typeof PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  ProcessingRestrictionLiftAnnouncedPayload
>;

export interface ProcessingRestrictionLiftedPayload {
  readonly personId: string;
  /**
   * The grounds whose restrictions were lifted, wholly or in part.
   */
  readonly grounds: readonly RestrictionGround[];
  /**
   * The categories lifted, `null` for every category the grounds covered.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
  /**
   * The restrictions it lifted, each named by the change that made it.
   */
  readonly lifts: readonly LiftedRestriction[];
  /**
   * Every restriction the person still has, none once their processing is no longer restricted.
   */
  readonly restrictions: readonly ProcessingRestriction[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * the person, or may have been, in a category the change touches, as the store recorded it when
   * the event committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type ProcessingRestrictionLiftedEvent = StoredEvent<
  typeof PROCESSING_RESTRICTION_LIFTED_EVENT,
  ProcessingRestrictionLiftedPayload
>;

/**
 * Appended by `redact(personId, { events })` to the stream `bounda:<personId>` once the fields it
 * names read as `null` for good, in every event and every copy the runtime keeps: a value the
 * person said was wrong (article 16) stops being read anywhere. It names the events and fields,
 * never a value. The read models that hold the person's personal fields write `null` over each
 * copy of an old value as they project it; a policy may tell those the data went to (article 19).
 */
export const PERSONAL_DATA_REDACTED_EVENT: "PersonalDataRedacted" = "PersonalDataRedacted";

/**
 * An event whose fields a redaction sealed for good, and those fields, by name.
 */
export interface RedactedEvent {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The event's type under its current name wherever the runtime hands it out. The store and the
   * forget ledger keep the name the event is stored under, which `app.events` and a ledger's own
   * read show, so code from before a rename reads them too.
   */
  readonly type: string;
  /**
   * Named in the shape `schemaVersion` names. Wherever the runtime hands them out, to a policy, a
   * projection, a recipient or an export, they are named in the shape the code reads where it can
   * tell them, as `current` names them or as the upcasters carry them there, with every field the
   * type marks that they make of them, else as the newer of the two namings, `current` or these,
   * that the code reads, with its `schemaVersion`; as recorded where it reads neither or has no
   * module for the type. The store and the forget ledger keep them as recorded.
   */
  readonly fields: readonly string[];
  /**
   * The schema version of the event's type, or of the state a process's lifecycle event carries,
   * whose shape names `fields`, as the runtime records it: code that reads the type only up to an
   * earlier version leaves the redaction for newer code, and code that reads it further reads each
   * field through the upcasters from that version on.
   * Absent where the runtime did not record it, as on one recorded before Bounda kept it: its
   * fields are read in whichever shape of the event holds them.
   */
  readonly schemaVersion?: number;
  /**
   * The same fields named in the current shape of the code that recorded them, beside `fields`
   * named in the older shape the event was stored in, which code from before the change reads.
   * Code that reads the type further reads these once the event is stored at `schemaVersion` here
   * or past it, as once the backfill wrote it in that shape. Absent where `fields` already names
   * them so and where that code could not tell them. What the runtime hands out leaves it out
   * wherever it names `fields` in a shape the code reads, and keeps it where the code reads
   * neither naming or has no module for the type.
   */
  readonly current?: {
    readonly schemaVersion: number;
    readonly fields: readonly string[];
  };
}

export interface PersonalDataRedactedPayload {
  readonly personId: string;
  /**
   * The events and fields redacted: those that held a value of the person a key they hold still
   * opened, which is every one asked for but those already redacted or forgotten.
   */
  readonly events: readonly RedactedEvent[];
  /**
   * The categories of the values redacted.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * The scheduled commands whose payload held a value redacted: they would act on it, so they are
   * cancelled, as `forget` cancels them.
   */
  readonly cancelledCommands: readonly CancelledCommand[];
  /**
   * The dead letters of scheduled commands whose payload held a value redacted, removed.
   */
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * the person, or may have been, in a category the change touches, as the store recorded it when
   * the event committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type PersonalDataRedactedEvent = StoredEvent<
  typeof PERSONAL_DATA_REDACTED_EVENT,
  PersonalDataRedactedPayload
>;

/**
 * Appended to the stream `bounda:<tenant>` by `forgetTenant` once the tenant's key is destroyed,
 * and again, with the same id and time, by a start that finds the tenant forgotten and the event
 * missing, as from a database restored from a copy. Every personal value of the tenant reads as
 * nothing from then on, in every copy, and the app serves nothing: no read model, policy or
 * process handles it. Only the recipients it names are told, through their `onTenantForgotten`.
 */
export const TENANT_FORGOTTEN_EVENT: "TenantForgotten" = "TenantForgotten";

export interface TenantForgottenPayload {
  readonly tenant: string;
  /**
   * The categories the tenant's persons held keys of when it was forgotten, every one gone.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * The recipients to tell of it (article 19): every port whose recipient was disclosed data of
   * any of the tenant's persons, or may have been, as the store recorded it when the event
   * committed; absent when there is none to tell.
   */
  readonly recipients?: readonly NotifiedRecipient[];
}

export type TenantForgottenEvent = StoredEvent<
  typeof TENANT_FORGOTTEN_EVENT,
  TenantForgottenPayload
>;

/**
 * The runtime's events, by the key a module's file name gives them.
 */
export const BOUNDA_EVENTS: Readonly<Record<string, string>> = {
  personalDataForgotten: PERSONAL_DATA_FORGOTTEN_EVENT,
  personalDataRedacted: PERSONAL_DATA_REDACTED_EVENT,
  processingRestricted: PROCESSING_RESTRICTED_EVENT,
  processingRestrictionLiftAnnounced: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  processingRestrictionLifted: PROCESSING_RESTRICTION_LIFTED_EVENT,
};
