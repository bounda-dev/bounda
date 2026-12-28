import type { Logger } from "../contracts/logger.ts";
import type { AppEnv } from "../register/index.ts";
import type { PersonalDataForgottenReason } from "./bounda-events.ts";
import type { PrivacyLaw } from "./law.ts";
import type { RestrictionBasis, RestrictionGround } from "./personal-data.ts";

/**
 * The most persons one access record names; `personCount` says how many there were in all.
 */
export const MAX_ACCESS_PERSONS = 100;

interface AccessRecord<Outcome extends string = AccessOutcome> {
  /**
   * Who opened the data: the actor of the client (`as`), `null` for a client that names nobody.
   */
  readonly actor: string | null;
  /**
   * Whose personal data was opened, each once, in the order it was read, at most
   * `MAX_ACCESS_PERSONS` of them; none in the record of a change, an erasure, a restriction, a
   * redaction or a notice of one, which never names whom it changed.
   */
  readonly persons: readonly string[];
  /**
   * How many persons in all, more than `persons` holds when it was cut short; in the record of a
   * change, how many persons it changed; 0 in that of a prune, a purge or keys destroyed, whose
   * `detail` counts what it removed.
   */
  readonly personCount: number;
  /**
   * When, on the app's clock.
   */
  readonly at: string;
  readonly outcome: Outcome;
  /**
   * The class of what a call recorded `failed` or `refused` rejected with, or `typeof` what was
   * thrown when it is no error, as a log line names it; `null` for every other outcome. Never its
   * message, which may quote what the call read.
   */
  readonly errorName: string | null;
  /**
   * The `code` of that error when it is one of Bounda's, `null` otherwise.
   */
  readonly errorCode: string | null;
  /**
   * The restricted data the operation opened on a basis named explicitly, `null` when it named
   * none: a query, a dead letter or a subscriber failure read with `includeRestricted`, a command
   * dispatched with `processRestricted`, a policy or process that declares `restricted`.
   */
  readonly restricted: RestrictedAccess | null;
}

/**
 * How an operation that read personal data ended: `ok` when it handed its result out; `failed`
 * when it rejected once it read, with an error that may quote what it read.
 */
export type AccessOutcome = "ok" | "failed";

/**
 * How a call ended: as `AccessOutcome` says, or `refused` when it rejected before it opened or
 * changed anything, so its error quotes nothing it read: an argument that does not validate, a
 * read model whose database is not served, a dead letter already settled, a read of stored letters
 * or failures, still sealed, that failed. A call that changes personal data, such as `forget`, is
 * `failed` when it rejected once it may have changed some: what it did is in the store, and in the
 * forget ledger, which applies the rest.
 */
export type CallOutcome = AccessOutcome | "refused";

/**
 * Where an export stands: `started` before it hands anything out, so one its reader leaves unread,
 * or whose process dies, is recorded all the same; then how it ended, in a second record with the
 * same `exportId`: `ok`, `failed`, or `cancelled` when its reader stopped before the end. A
 * `started` with no end may have handed out anything up to the whole export. An export refused
 * before it read anything has one record, `refused`.
 */
export type ExportOutcome = "started" | CallOutcome | "cancelled";

/**
 * The persons whose restricted data an operation opened, and the basis it named, as article 18(2)
 * asks it be accountable for: each once, at most `MAX_ACCESS_PERSONS` of them, and how many in all.
 */
export interface RestrictedAccess {
  readonly basis: RestrictionBasis;
  readonly persons: readonly string[];
  readonly personCount: number;
}

/**
 * A query of a read model with fields marked `.personal()`. `persons` are those the `person`
 * field names in the rows the query read through its `table` or `client`.
 */
export interface QueryAccess extends AccessRecord<CallOutcome> {
  readonly operation: "query";
  /**
   * `true` when the query took `client.raw`, the driver itself: whose rows it read there is
   * unknown, so `persons` names only those of the rows read through `table` and `client`.
   */
  readonly unattributed: boolean;
  readonly detail: {
    readonly query: string;
    readonly readModel: string;
  };
}

/**
 * `exportPersonalData` or `streamPersonalData`, recorded as it starts and as it ends, with how many
 * records of each kind it handed out by then: at its start, the recipients of its header. `persons`
 * is the person exported, and, with `includeWithheld`, after them everyone else whose data the
 * values it opened in spite of article 15(4) may quote.
 */
export interface ExportAccess extends AccessRecord<ExportOutcome> {
  readonly operation: "exportPersonalData";
  readonly detail: {
    /**
     * The export's own id, the same in every record of it.
     */
    readonly exportId: string;
    readonly redactions: number;
    readonly events: number;
    readonly scheduledCommands: number;
    readonly deadLetters: number;
    readonly subscriberFailures: number;
    readonly answers: number;
    readonly readModelRows: number;
    readonly recipients: number;
    /**
     * The records with a value held back, as their `withheld` names it, or opened in spite of it
     * with `includeWithheld`.
     */
    readonly withheld: number;
    readonly includeWithheld: boolean;
    /**
     * The laws the export was asked under, by name; none for one refused for its person's id or
     * for its `laws`.
     */
    readonly laws: readonly PrivacyLaw[];
  };
}

/**
 * `exportTenant`, recorded as it starts and as it ends, as `ExportAccess` is, with how many parts
 * of each kind it handed out by then. It hands out the data of every person of the tenant: `persons`
 * are the first of them, in the order the export hands them out, and `personCount` all of them so
 * far, none at its start.
 */
export interface TenantExportAccess extends AccessRecord<ExportOutcome> {
  readonly operation: "exportTenant";
  readonly detail: {
    /**
     * The export's own id, the same in every record of it and in the export's header.
     */
    readonly exportId: string;
    readonly persons: number;
    readonly recipients: number;
    readonly forgottenRecipients: number;
    readonly events: number;
    readonly scheduledCommands: number;
    readonly deadLetters: number;
    readonly subscriberFailures: number;
    readonly answers: number;
    readonly readModelRows: number;
    readonly forgetLedgerEntries: number;
  };
}

/**
 * `deadLetters.list`, with how many letters it read. `persons` are those the letters name, under
 * whose key their error text or payload is sealed.
 */
export interface DeadLettersListAccess extends AccessRecord<CallOutcome> {
  readonly operation: "deadLetters.list";
  readonly detail: {
    readonly letters: number;
  };
}

/**
 * `deadLetters.get`, `retry` or `discard` of one letter, or `captureReproduction` of its failure,
 * whose `persons` are also those of the history it read.
 */
export interface DeadLetterAccess extends AccessRecord<CallOutcome> {
  readonly operation:
    | "deadLetters.get"
    | "deadLetters.retry"
    | "deadLetters.discard"
    | "captureReproduction";
  readonly detail: {
    readonly letter: string;
  };
}

/**
 * `subscriberFailures.list`, with how many failures it read. `persons` are those the failures'
 * events name, under whose key their error text is sealed.
 */
export interface SubscriberFailuresListAccess extends AccessRecord<CallOutcome> {
  readonly operation: "subscriberFailures.list";
  readonly detail: {
    readonly failures: number;
  };
}

/**
 * `subscriberFailures.get` of one subscriber's last failure.
 */
export interface SubscriberFailureAccess extends AccessRecord<CallOutcome> {
  readonly operation: "subscriberFailures.get";
  readonly detail: {
    readonly subscriber: string;
  };
}

/**
 * Work that processed restricted data on a basis named explicitly: a command dispatched with
 * `processRestricted`, or a run of a policy, a process step or a scheduled command whose module
 * declares `restricted`. `persons` names those whose restricted data it opened.
 */
export interface RestrictedProcessingAccess extends AccessRecord {
  readonly operation: "command" | "policy" | "process" | "scheduledCommand";
  readonly restricted: RestrictedAccess;
  readonly detail: {
    /**
     * The command's type, or the policy's or process's key.
     */
    readonly handler: string;
  };
}

/**
 * Work that called a port that sends personal data: `persons` are those whose data of the port's
 * categories the work had read, recorded as disclosed to the recipient of the implementation
 * chosen. There is none of a call through an implementation nothing leaves the app by.
 */
export interface DisclosureAccess extends AccessRecord {
  readonly operation: "disclosure";
  readonly detail: {
    /**
     * The implementation that sent it, `"<aggregate or read model>.<port>.<implementation>"`.
     */
    readonly recipient: string;
    /**
     * The command's type, the policy's or process's key, or the query's name.
     */
    readonly handler: string;
    readonly categories: readonly string[];
  };
}

/**
 * A recipient told of a forgetting, a restriction, a lift or a redaction (article 19), by its
 * handler. Names no one: `personCount` is 1, the person `eventId` is about, 0 for a forgotten
 * tenant. `superseded` is `true` when the handler did not run because a later forgetting of the
 * person as a whole was told to the recipient already.
 */
export interface RecipientNoticeAccess extends AccessRecord {
  readonly operation: "recipientNotice";
  readonly detail: {
    /**
     * The implementation it is told through, `"<aggregate or read model>.<port>.<implementation>"`.
     */
    readonly recipient: string;
    readonly event: string;
    readonly eventId: string;
    readonly categories: readonly string[];
    readonly superseded: boolean;
  };
}

/**
 * `recipientsOf`, with how many recipients it listed; `null` when it failed.
 */
export interface RecipientsOfAccess extends AccessRecord<CallOutcome> {
  readonly operation: "recipientsOf";
  readonly detail: { readonly recipients: number } | null;
}

/**
 * A forgetting of a person: a call of `forget`, on a client or by a run of a policy or process,
 * and each forgetting the retention commits, `actor` `null`. Names no one: `personCount` is 1 once
 * it forgot, and `eventId` is the `PersonalDataForgotten` the store holds, which names the person
 * for as long as the store keeps it. `detail` is `null` for a call refused or failed.
 */
export interface ForgetAccess extends AccessRecord<CallOutcome> {
  readonly operation: "forget";
  readonly detail: {
    readonly eventId: string;
    readonly reason: PersonalDataForgottenReason;
    readonly whole: boolean;
    readonly categories: readonly string[];
    readonly retained: readonly string[];
    readonly expired: readonly string[];
    readonly cancelledCommands: number;
    readonly removedDeadLetters: number;
    /**
     * How many recipients are to be told of it (article 19).
     */
    readonly recipients: number;
    /**
     * The policy's or process's key when one of its runs called `forget`, `null` otherwise.
     */
    readonly handler: string | null;
  } | null;
}

/**
 * A call of `restrict`. `eventId` is the `ProcessingRestricted` it appended, `null` when it added
 * nothing; `categories` `null` for the person as a whole. `detail` is `null` for a call refused or
 * failed.
 */
export interface RestrictAccess extends AccessRecord<CallOutcome> {
  readonly operation: "restrict";
  readonly detail: {
    readonly eventId: string | null;
    readonly ground: RestrictionGround;
    readonly categories: readonly string[] | null;
  } | null;
}

/**
 * A call of `unrestrict`, and the lift the runtime makes once the notice it announced has run
 * out, as the actor who announced it. `event` is what it appended, the lift or its announcement,
 * `null` when there was nothing to lift; `ground` `null` for every ground, `categories` for every
 * category. `detail` is `null` for a call refused or failed.
 */
export interface UnrestrictAccess extends AccessRecord<CallOutcome> {
  readonly operation: "unrestrict";
  readonly detail: {
    readonly event: "ProcessingRestrictionLifted" | "ProcessingRestrictionLiftAnnounced" | null;
    readonly eventId: string | null;
    readonly ground: RestrictionGround | null;
    readonly categories: readonly string[] | null;
  } | null;
}

/**
 * A call of `redact`. `eventId` is the `PersonalDataRedacted` it appended, `null` when nothing was
 * left to redact, with how many events and fields it redacted. `detail` is `null` for a call
 * refused or failed.
 */
export interface RedactAccess extends AccessRecord<CallOutcome> {
  readonly operation: "redact";
  readonly detail: {
    readonly eventId: string | null;
    readonly events: number;
    readonly fields: number;
    readonly categories: readonly string[];
    readonly cancelledCommands: number;
    readonly removedDeadLetters: number;
    readonly recipients: number;
  } | null;
}

/**
 * A call of `forgetTenant`. `eventId` is the `TenantForgotten` it appended, or the one an earlier
 * call did; `keyCopies` how many copies of the tenant's key it removed, left, and how many
 * tenants it could not reach looking for them. `detail` is `null` for a call refused or failed.
 *
 * A call that destroyed the tenant's key and recorded nothing, as one whose process died before
 * it did, is recorded by the first instance of the tenant's app that settles the forgetting once
 * the call no longer holds it, as it starts or in its background work, as that call's actor, `takenOver` `true`, with the copies that
 * instance removed: whichever processes die and however many instances settle it, a forgetting is
 * recorded once, but for a process that dies after the hook took the record and before the tenant
 * key store says so, or a tenant key store that does not answer then, whose record is taken again,
 * with the same `eventId`.
 */
export interface ForgetTenantAccess extends AccessRecord<CallOutcome> {
  readonly operation: "forgetTenant";
  readonly detail: {
    readonly eventId: string;
    readonly takenOver: boolean;
    readonly keyCopies: {
      readonly removed: number;
      readonly refused: number;
      readonly unreached: number;
    };
  } | null;
}

/**
 * A call of `forgetAgain`, with how many entries it was given and how many persons it forgot by
 * the time it settled, which `personCount` says too.
 */
export interface ForgetAgainAccess extends AccessRecord<CallOutcome> {
  readonly operation: "forgetAgain";
  readonly detail: {
    readonly entries: number;
    readonly forgotten: number;
  };
}

/**
 * What a forget ledger's entries applied again did, by kind, as `AppliedAgain` tells each.
 */
export interface AppliedAgainCounts {
  readonly forgettings: number;
  readonly restrictions: number;
  readonly redactions: number;
  readonly disclosures: number;
}

/**
 * A call of `applyAgain`, with how many entries it was given and what it did of them by the time
 * it settled: applied, by kind, `held`, `reconciled` and `inapplicable`. `personCount` is how many
 * persons it applied an entry of.
 */
export interface ApplyAgainAccess extends AccessRecord<CallOutcome> {
  readonly operation: "applyAgain";
  readonly detail: AppliedAgainCounts & {
    readonly entries: number;
    readonly held: number;
    readonly reconciled: number;
    readonly inapplicable: number;
  };
}

/**
 * A reconciliation of the forget ledger that applied entries again, by kind, `actor` `null`:
 * `intended` of them were intentions whose commit had never happened. `ok` once it read the ledger
 * through, `failed` when it stopped after applying some; one that applied nothing is not recorded.
 * `personCount` is how many persons it applied an entry of.
 */
export interface ReconciliationAccess extends AccessRecord {
  readonly operation: "reconciliation";
  readonly detail: AppliedAgainCounts & {
    readonly intended: number;
  };
}

/**
 * A copy of a tenant's record in a tenant key store its configuration does not name, judged by
 * `removeStaleTenantKeys`, or by the tenant's own app's `removeKeyCopies`, `actor` `null`: removed,
 * `ok`, or left, `refused` when it changed nothing and `failed` when its move or removal itself
 * failed, or it was moved and left; given to the hook with the copy's tenant. `namedBy` is a tenant
 * whose configuration names the store that holds the copy, among its former stores when `former`,
 * and `moved` whether the copy, the tenant's only record, was moved into the store its
 * configuration names first, all three `null` in the record, to the starting tenant, of a call that
 * rejected before it judged any copy. `named` says what the store the tenant's configuration names
 * held then, `anew` for a copy of the tenant's forgetting removed `despiteForgetting` though that
 * store holds a live record of it, `lost` how many versions of its key and keys of its files went
 * with the copy that it neither holds nor retired, and `retired` how many it had retired; `null`
 * unless `ok`, and for a copy moved that another writer removed before this call did. A forgetting
 * of the tenant counts its copies in its own record instead.
 */
export interface TenantKeyCopyAccess extends AccessRecord<CallOutcome> {
  readonly operation: "removeStaleTenantKeys" | "removeKeyCopies";
  readonly detail: {
    readonly namedBy: string | null;
    readonly former: boolean | null;
    readonly despiteLostKeys: boolean;
    readonly despiteForgetting: boolean;
    readonly moved: boolean | null;
    readonly named: "forgotten" | "anew" | "holds" | "differs" | null;
    readonly lost: { readonly versions: number; readonly files: number } | null;
    readonly retired: { readonly versions: number; readonly files: number } | null;
  };
}

/**
 * A prune of a tenant's forget ledger past `keepFor`: a call of `pruneTenantForgetLedger`, which
 * `bounda forget-ledger prune` runs, as whoever it names; the prune of the app's periodic
 * reconciliation, and that of the keeper of `@bounda-dev/cloudflare` on its alarm, `actor` `null`,
 * each recorded only when it removed an entry, one record a store, each former store the app
 * reads included. `entries` is how many it removed, `before` the time no entry left is older than,
 * `named` whether the store is the one the configuration names, and `former` whether it names it
 * among `formerForgetLedgers`. `detail` is `null` for a call refused or failed.
 */
export interface ForgetLedgerPruneAccess extends AccessRecord<CallOutcome> {
  readonly operation: "pruneForgetLedger";
  readonly detail: {
    readonly before: string;
    readonly entries: number;
    readonly named: boolean;
    readonly former: boolean;
  } | null;
}

/**
 * Entries of a forget ledger that erases them on its own, a ledger of your own without `prune`,
 * given the expiration `keepFor` sets: recorded as the store takes them, since it erases each then
 * with no code running to record it. One record per append the app makes, `actor` `null`, for the
 * entries it wrote, an intention and its committed copy each. `entries` is how many were given an
 * expiration, the first of them to go at `expiresFrom` and the last at `expiresUntil`, `null` with
 * none, as the app asks it. `failed` when the write rejected once it may have landed, as one given
 * up for the ledger's timeout goes on behind, with what it was writing; `detail` is `null` for a
 * call refused.
 */
export interface ForgetLedgerExpiryAccess extends AccessRecord<CallOutcome> {
  readonly operation: "expireForgetLedger";
  readonly detail: {
    readonly entries: number;
    readonly expiresFrom: string | null;
    readonly expiresUntil: string | null;
  } | null;
}

/**
 * A pass of the retention of dead letters that removed any: the resolved letters past
 * `runtime.deadLetters.retention`, and the held ones no restriction keeps any longer, `actor`
 * `null`.
 */
export interface DeadLettersPurgeAccess extends AccessRecord {
  readonly operation: "purgeDeadLetters";
  readonly detail: {
    readonly letters: number;
  };
}

/**
 * A pass of the retention of subscriber failures that removed any, `actor` `null`.
 */
export interface SubscriberFailuresPurgeAccess extends AccessRecord {
  readonly operation: "purgeSubscriberFailures";
  readonly detail: {
    readonly failures: number;
  };
}

/**
 * A call of `retireTenantKeys`: how many versions of the tenant's key it destroyed, and keys of
 * its database files, with what was wrapped or encrypted under them. `detail` is `null` for a call
 * refused or failed.
 */
export interface RetireTenantKeysAccess extends AccessRecord<CallOutcome> {
  readonly operation: "retireTenantKeys";
  readonly detail: {
    readonly versions: number;
    readonly files: number;
  } | null;
}

/**
 * A call of `acceptPersonalDataChanges`: the categories whose declaration it accepted, which keep
 * less than before, so their data is destroyed as declared from then on. `detail` is `null` for a
 * call refused or failed.
 */
export interface AcceptPersonalDataChangesAccess extends AccessRecord<CallOutcome> {
  readonly operation: "acceptPersonalDataChanges";
  readonly detail: {
    readonly categories: readonly string[];
  } | null;
}

/**
 * Keys a reseal destroyed, `actor` `null`: the persons' keys it replaced, once everything sealed
 * under them is sealed again, and then the database's previous key, once the last answer filed
 * under it expired. One record each.
 */
export interface ResealAccess extends AccessRecord {
  readonly operation: "reseal";
  readonly detail: {
    readonly personKeys: number;
    readonly databaseKeys: number;
  };
}

/**
 * A forgotten tenant's entries and marks cleared from one forget ledger's store by the runtime,
 * `actor` `null`, once every recipient was told: the store its configuration names, `namedBy` the
 * tenant itself; one it names among `formerForgetLedgers`, `former`; or one another tenant's
 * configuration, `namedBy`, names, which holds entries of the tenant from before its ledger moved.
 * `ok` once the store holds nothing of the tenant, `failed` when the clear failed, which is tried
 * again. `detail` is `null` for a clear that failed.
 */
export interface ForgetLedgerClearAccess extends AccessRecord {
  readonly operation: "clearForgetLedger";
  readonly detail: {
    readonly namedBy: string;
    readonly former: boolean;
  } | null;
}

/**
 * One record of the access log: an operation that handed out or changed personal data, who called
 * it and whose data it read.
 */
export type PersonalDataAccess =
  | QueryAccess
  | DisclosureAccess
  | RecipientNoticeAccess
  | RecipientsOfAccess
  | RestrictedProcessingAccess
  | ExportAccess
  | TenantExportAccess
  | DeadLettersListAccess
  | DeadLetterAccess
  | SubscriberFailuresListAccess
  | SubscriberFailureAccess
  | ForgetAccess
  | RestrictAccess
  | UnrestrictAccess
  | RedactAccess
  | ForgetTenantAccess
  | ForgetAgainAccess
  | ApplyAgainAccess
  | ReconciliationAccess
  | TenantKeyCopyAccess
  | ForgetLedgerPruneAccess
  | ForgetLedgerExpiryAccess
  | DeadLettersPurgeAccess
  | SubscriberFailuresPurgeAccess
  | RetireTenantKeysAccess
  | AcceptPersonalDataChangesAccess
  | ResealAccess
  | ForgetLedgerClearAccess;

/**
 * What `onPersonalDataAccess` receives: the record, and the host's environment and store name as a
 * port implementation's `create` receives them.
 */
export interface OnPersonalDataAccessArgs {
  readonly access: PersonalDataAccess;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly logger: Logger;
}

/**
 * Where the access log goes, exported from `bounda.audit.ts`: a log pipeline, a SIEM, a table of
 * another database. Called once per call of an operation that reads personal data in the clear,
 * however it ends: after it read and before it settles, whether it hands its result out or
 * rejects, or as it is refused before it reads; for an export also before it hands anything out.
 * Called too once per call that changes it, `forget`, `restrict`, `unrestrict`, `redact`,
 * `forgetTenant`, `forgetAgain`, `applyAgain`, `removeStaleTenantKeys`, `removeKeyCopies`,
 * `retireTenantKeys`, `acceptPersonalDataChanges`, `pruneTenantForgetLedger`, after it changed it
 * or as it is refused, and once per change the runtime makes on its own, as each
 * `clearForgetLedger`. Never sampled. The operation waits for it and rejects with what it throws, handing nothing out, since data handed out
 * unrecorded defeats the log. A change is done by then: the record it fails to take goes to the
 * app's logger at `error` instead, and work of the runtime goes on. Without `bounda.audit.ts`, each
 * record goes to the app's logger at `info`.
 */
export interface OnPersonalDataAccess {
  (args: OnPersonalDataAccessArgs): void | Promise<void>;
}

/**
 * Why a host refused a request before the app served it, or the app refused it for its tenant:
 *
 * - `no-route`: the path names no route the host serves.
 * - `method-not-allowed`: the route takes another method.
 * - `payload-too-large`: the body is larger than the host takes.
 * - `invalid-json`: the body is not JSON.
 * - `tenant-unresolved`: the host's tenant function threw, or named no store.
 * - `actor-unresolved`: the host's actor function threw, as one does that refuses a request
 *   without a session or redirects it to sign in.
 * - `actor-invalid`: `as` refused what the actor function named.
 * - `unknown-command`, `unknown-query`: no command or query of that name.
 * - `tenant-forgotten`: the tenant was forgotten.
 * - `tenant-frozen`: the tenant is frozen, and the call writes.
 */
export type HostRejectionReason =
  | "no-route"
  | "method-not-allowed"
  | "payload-too-large"
  | "invalid-json"
  | "tenant-unresolved"
  | "actor-unresolved"
  | "actor-invalid"
  | "unknown-command"
  | "unknown-query"
  | "tenant-forgotten"
  | "tenant-frozen";

/**
 * One record of the host log: a request refused before the app served it. Ids and names alone,
 * never the request's path, body or headers, nor the error's message.
 */
export interface HostRejection {
  /**
   * When, on the clock of whoever refused it.
   */
  readonly at: string;
  /**
   * The store the request was for, `null` when it was refused before its tenant was known.
   */
  readonly tenant: string | null;
  readonly reason: HostRejectionReason;
  /**
   * What the request asked for: the route's pattern in React Router, `commands/<name>` or
   * `queries/<name>` for the Worker, `commands.<name>` or `queries.<name>` for a command or query,
   * or the client's operation, such as `exportPersonalData`; `null` for a path that names no route.
   */
  readonly target: string | null;
  /**
   * Who made it, as the access log names them: the actor `as` acts as, `null` for nobody, and for
   * a request refused before its actor was known or whose actor was refused.
   */
  readonly actor: string | null;
}

/**
 * What `onHostRejection` receives: the record, and the host's environment and logger.
 */
export interface OnHostRejectionArgs {
  readonly rejection: HostRejection;
  readonly env: AppEnv;
  readonly logger: Logger;
}

/**
 * Where the host log goes, exported from `bounda.audit.ts` beside `onPersonalDataAccess`. Called
 * once per request refused before the app served it, and the refusal waits for it: when it throws,
 * the request fails with that error instead. Never sampled. Without `bounda.audit.ts`, each record
 * goes to the host's logger at `info`.
 */
export interface OnHostRejection {
  (args: OnHostRejectionArgs): void | Promise<void>;
}

/**
 * The shape of `bounda.audit.ts`, which the generated registry checks it against.
 */
export interface AuditModule {
  readonly onPersonalDataAccess: OnPersonalDataAccess;
  readonly onHostRejection: OnHostRejection;
}
