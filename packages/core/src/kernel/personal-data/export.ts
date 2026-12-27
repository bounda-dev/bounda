import type { DeadLetterKind } from "../../adapter/storage/dead-letter-store.ts";
import type { DispatchOutcome } from "../../adapter/storage/idempotency-store.ts";
import type { ExportAccess } from "../../modules/audit.ts";
import type { DataLocation } from "../../modules/data-location.ts";
import type { WithholdingReason } from "../../modules/gdpr.ts";
import type { Distinct, PrivacyLaw } from "../../modules/law.ts";
import type { AppLawStatements } from "../../modules/law-statements.ts";
import type { ExportedAlone } from "../../modules/per-law.ts";
import type {
  AutomatedDecision,
  PersonalDataSource,
  ProcessingRestriction,
  SpecificPurpose,
} from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { PersonRecipient } from "../../modules/recipient.ts";
import type { AppLaws } from "../../register/index.ts";

/**
 * The marked fields of a stored payload, as a handler reads them: a field forgotten is `null`,
 * one the payload never had is left out.
 */
export type ExportedData = Readonly<Record<string, unknown>>;

/**
 * The category of each field of `data`, by field, which the export's `categories` describes.
 */
export type ExportedCategories = Readonly<Record<string, string>>;

/**
 * What of a record a restriction covers, so the person sees what is only kept (article 15 still
 * hands it out): the fields of `data` by name, of a category restricted, or kept under an erasure
 * exemption, or every one for a person restricted as a whole; and `errorMessage` and
 * `errorStack` for an error's text, which may quote any of their data, while any restriction
 * holds. With `includeWithheld`, also each value it opened that is sealed under someone else
 * whose processing is restricted.
 */
export type ExportedRestricted = readonly string[];

/**
 * A value of a record the export holds back, which reads `null`, unless the export was asked for
 * with `includeWithheld`: the field, and why, once for each reason. `never-disclosed` is a value of
 * a category that holds what a law the export is asked under never discloses, not even to the
 * person, or text that may quote one. Each law's `withheld`, in the export's `laws`, names the
 * article that asks for it.
 */
export interface ExportedWithheld {
  readonly field: string;
  readonly reason: WithholdingReason | "never-disclosed";
}

/**
 * What a reader of `exportPersonalData` or `streamPersonalData` may ask of the export.
 */
export interface PersonalDataExportOptions {
  /**
   * Opens what the export holds back, each value still named in its record's `withheld`: under
   * article 15(4), for the controller to weigh whether handing it over would adversely affect the
   * other person before it does, whom the access log names too; and what a law never discloses, for
   * a review inside the company. Never for an export handed to the person as it is. Defaults to
   * `false`.
   */
  readonly includeWithheld?: boolean;
  /**
   * The laws the export is asked under, among those the app is under: the laws whose rights the
   * person exercises. The export's `laws`, and those of each category, decision, recipient and
   * store, hold what these laws say and no other's. Defaults to the app's law where it is under
   * one; an app under two or more names them in every export, as `PersonalDataExportAsk` takes it.
   */
  readonly laws?: PersonalDataExportLaws;
}

/**
 * The laws an export may be asked under: those the project's `bounda.personal-data.ts` names, at
 * least one and none twice, and alone one whose export another law's would contradict.
 */
export type PersonalDataExportLaws =
  | Distinct<Exclude<AppLaws[number], ExportedAlone<AppLaws[number]>>>
  | Alone<ExportedAlone<AppLaws[number]>>;

type Alone<Law extends PrivacyLaw> = Law extends unknown ? readonly [Law] : never;

/**
 * What `exportPersonalData` and `streamPersonalData` take under two laws or more: the `laws` the
 * export is asked under, which no law of the app is the default for.
 */
export interface PersonalDataExportUnderSeveralLaws<
  Asked extends PersonalDataExportLaws = PersonalDataExportLaws,
> extends PersonalDataExportOptions {
  readonly laws: Asked;
}

/**
 * What `exportPersonalData` and `streamPersonalData` take after the person's id, by the laws the
 * project's `bounda.personal-data.ts` names: under one, `PersonalDataExportOptions`, or nothing;
 * under two or more, the options with the `laws` the export is asked under.
 */
export type PersonalDataExportAsk = ExportAskUnder<AppLaws>;

type ExportAskUnder<Laws extends readonly PrivacyLaw[]> = Laws extends readonly [PrivacyLaw]
  ? [options?: PersonalDataExportOptions]
  : [options: PersonalDataExportUnderSeveralLaws];

/**
 * The export asked under `Asked`, which holds what those laws say and no other's: one of several
 * types where `Asked` does not say which laws it was, as when it is left out.
 */
export type PersonalDataExportUnder<Asked extends PersonalDataExportLaws = PersonalDataExportLaws> =
  Asked extends unknown ? PersonalDataExport<Asked[number]> : never;

/**
 * A part of the export asked under `Asked`, as `PersonalDataExportUnder` is the whole of it.
 */
export type PersonalDataExportPartUnder<
  Asked extends PersonalDataExportLaws = PersonalDataExportLaws,
> = Asked extends unknown ? PersonalDataExportPart<Asked[number]> : never;

/**
 * `exportPersonalData`, by the laws the project's `bounda.personal-data.ts` names: under two or
 * more, what it resolves to holds the laws the export is asked under, and no other.
 */
export type ExportPersonalData = AppLaws extends readonly [PrivacyLaw]
  ? (personId: string, options?: PersonalDataExportOptions) => Promise<PersonalDataExport>
  : <const Asked extends PersonalDataExportLaws>(
      personId: string,
      options: PersonalDataExportUnderSeveralLaws<Asked>,
    ) => Promise<PersonalDataExportUnder<Asked>>;

/**
 * `streamPersonalData`, by the laws the project's `bounda.personal-data.ts` names, as
 * `ExportPersonalData`.
 */
export type StreamPersonalData = AppLaws extends readonly [PrivacyLaw]
  ? (
      personId: string,
      options?: PersonalDataExportOptions,
    ) => Promise<AsyncIterable<PersonalDataExportPart>>
  : <const Asked extends PersonalDataExportLaws>(
      personId: string,
      options: PersonalDataExportUnderSeveralLaws<Asked>,
    ) => Promise<AsyncIterable<PersonalDataExportPartUnder<Asked>>>;

/**
 * A category of the app as the export tells the person of it, as article 15(1) of the GDPR asks:
 * its `purposes` (a), those among them the GDPR has rules of its own for (`processedFor`), and its
 * `sources` (g), none for the default category; how long it is kept (d): its `retention` after
 * their last activity, `null` when nothing forgets it for inactivity, and, for them, until when;
 * and, in `laws`, what each law the app declares says of it.
 */
export interface ExportedCategory<Law extends PrivacyLaw = AppLaws[number]> {
  /**
   * Whether the app retired it: it collects nothing in it any more, and keeps what it collected
   * before under its retention and exemptions.
   */
  readonly retired: boolean;
  /**
   * The kinds of data it contains, as `bounda.personal-data.ts` declares them; `null` for the
   * default category, of which it says nothing.
   */
  readonly holds: readonly PersonalDataKind[] | null;
  readonly purposes: readonly string[];
  readonly processedFor: readonly SpecificPurpose[];
  readonly sources: readonly PersonalDataSource[];
  readonly retention: string | null;
  /**
   * Whether the runtime holds data of theirs in it: a key of theirs, in force or kept.
   */
  readonly held: boolean;
  /**
   * When the retention forgets what they hold of it unless they are active again before, or a
   * restriction holds it then, which the retention waits on; `null` when it does not, or they hold
   * none.
   */
  readonly keptUntil: string | null;
  /**
   * When what a forgetting kept of it under an erasure exemption goes, unless a restriction holds
   * it then, as `keptUntil`; `null` when it kept nothing.
   */
  readonly restrictedUntil: string | null;
  readonly laws: AppLawStatements<"category", Law>;
}

/**
 * A store the app keeps under another legal regime than `storage`'s, as article 15(2) asks the
 * person be told of: `read-model`, the rows of the read model `readModel`, which holds
 * personal data; `master-key`, the key every tenant's key is wrapped under; `tenant-keys`, the
 * tenant's key, which every key of the person is wrapped under; `forget-ledger`, the record of
 * whom the app forgot or disclosed data of, by id.
 */
export interface ExportedStore<Law extends PrivacyLaw = AppLaws[number]> {
  readonly store: "read-model" | "master-key" | "tenant-keys" | "forget-ledger";
  /**
   * `null` unless `store` is `read-model`.
   */
  readonly readModel: string | null;
  readonly location: DataLocation;
  /**
   * What each law the app declares says of keeping it there: the transfer it is, `null` under a
   * law it is none for.
   */
  readonly laws: AppLawStatements<"store", Law>;
}

/**
 * An automated decision `bounda.personal-data.ts` declares on a category of theirs, as article
 * 15(1)(h) asks: the logic involved, its significance and the envisaged consequences for them, and,
 * on special categories of data, the measures that safeguard them (article 22(4)). Its ground is in
 * `laws`, by the law that asks for one.
 */
export interface ExportedAutomatedDecision<Law extends PrivacyLaw = AppLaws[number]>
  extends Omit<AutomatedDecision<string>, "ground"> {
  readonly name: string;
  readonly laws: AppLawStatements<"decision", Law>;
}

/**
 * An event that names the person, with the personal fields it holds of them and nothing else of
 * its payload: for a process's lifecycle event, those of the state it carries.
 */
export interface ExportedEvent {
  readonly id: string;
  readonly type: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly version: number;
  readonly position: number;
  readonly timestamp: string;
  readonly data: ExportedData;
  readonly categories: ExportedCategories;
  readonly restricted: ExportedRestricted;
  /**
   * The fields of `data` a redaction sealed for good: they read `null`, and their old value is
   * nowhere to hand out.
   */
  readonly redacted: readonly string[];
  /**
   * The fields of `data` held back as `never-disclosed`, by the category each was sealed in or the
   * one it is in today. Present only in an export asked under a law that never discloses some kinds
   * of data, none of which Bounda admits yet.
   */
  readonly withheld?: readonly ExportedWithheld[];
}

/**
 * A redaction of the person's data (article 16): when it was made, by its `PersonalDataRedacted`,
 * and the events and fields it sealed for good, never a value.
 */
export interface ExportedRedaction {
  readonly eventId: string;
  readonly at: string;
  readonly events: readonly { readonly id: string; readonly fields: readonly string[] }[];
}

/**
 * A command waiting to run that holds personal fields of the person.
 */
export interface ExportedScheduledCommand {
  readonly commandId: string;
  readonly type: string;
  readonly executeAt: string;
  /**
   * When it was scheduled; absent for one stored before Bounda recorded it.
   */
  readonly scheduledAt?: string;
  readonly data: ExportedData;
  readonly categories: ExportedCategories;
  readonly restricted: ExportedRestricted;
  /**
   * The fields of `data` held back as `never-disclosed`, by the category each was sealed in or the
   * one it is in today. Present only in an export asked under a law that never discloses some kinds
   * of data, none of which Bounda admits yet.
   */
  readonly withheld?: readonly ExportedWithheld[];
}

/**
 * A handler run that gave up and names the person: the work was about them or read their data, so
 * the error's text is sealed under their keys, or it is a scheduled command whose payload holds
 * personal fields of theirs. `data` holds that payload's marked fields, empty for a policy or
 * process letter.
 */
export interface ExportedDeadLetter {
  readonly id: string;
  readonly kind: DeadLetterKind;
  /**
   * The policy or process name, or the scheduled command's type.
   */
  readonly handler: string;
  /**
   * The error's message, opened, when it is sealed under the person; `null` once anyone it is
   * sealed under is forgotten, or when it is withheld.
   */
  readonly errorMessage?: string | null;
  /**
   * The error's stack, as `errorMessage` is, when it has one.
   */
  readonly errorStack?: string | null;
  readonly data: ExportedData;
  readonly categories: ExportedCategories;
  readonly restricted: ExportedRestricted;
  /**
   * `errorMessage` and `errorStack` when the work read data of someone else too, so the text is
   * sealed under them as well and may quote it. Under a law that never discloses some kinds of
   * data, also those two when the person has any, which the text may quote, and each such field of
   * `data`.
   */
  readonly withheld: readonly ExportedWithheld[];
}

/**
 * A dispatch remembered under an idempotency key whose answer names the person, sealed under
 * their keys: what it answered, opened. It is remembered until `expiresAt`.
 */
export interface ExportedAnswer {
  /**
   * `null` when it is withheld.
   */
  readonly idempotencyKey: string | null;
  readonly expiresAt: string;
  /**
   * `null` when it is withheld.
   */
  readonly outcome: DispatchOutcome | null;
  /**
   * `["outcome"]` while any restriction of the person holds: the answer may quote any of their
   * data; and as `ExportedRestricted` says with `includeWithheld`.
   */
  readonly restricted: ExportedRestricted;
  /**
   * `idempotencyKey` and `outcome` when the answer is sealed under someone else too, a rejection
   * decided on a state that held their data or a command that touches them, which it may quote; and
   * when the person has data a law the export is asked under never discloses.
   */
  readonly withheld: readonly ExportedWithheld[];
}

/**
 * The last failure of a subscriber on an event that names the person, or whose delivery read their
 * data, whose error text is sealed under their keys: opened, `null` once anyone it is sealed under
 * is forgotten, or when it is withheld.
 */
export interface ExportedSubscriberFailure {
  readonly subscriber: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly errorMessage: string | null;
  readonly errorStack?: string | null;
  readonly restricted: ExportedRestricted;
  /**
   * `errorMessage` and `errorStack` when the delivery read data of someone else too, as
   * `ExportedDeadLetter` holds them back.
   */
  readonly withheld: readonly ExportedWithheld[];
}

/**
 * A row of a read model whose field marked `.person()` names the person: its primary key, which
 * tells it apart, and its fields marked `.personal()`, a field the row does not have left out. A
 * key marked `.personal()` reads as its field in `data` does.
 */
export interface ExportedRow {
  readonly key: unknown;
  readonly data: ExportedData;
  readonly categories: ExportedCategories;
  readonly restricted: ExportedRestricted;
  /**
   * The fields of `data` held back as `never-disclosed`, by the category each was sealed in or the
   * one it is in today. Present only in an export asked under a law that never discloses some kinds
   * of data, none of which Bounda admits yet.
   */
  readonly withheld?: readonly ExportedWithheld[];
}

/**
 * The version of the format a person's export is written in, as its `version` says.
 */
export const PERSONAL_DATA_EXPORT_VERSION: 4 = 4;

/**
 * What `exportPersonalData` answers: every record the runtime holds that names the person, with
 * the fields marked `personal` of theirs opened, and the rows of every read model with a field
 * marked `.person()` that name them. Fields left unmarked are not personal data to Bounda and stay
 * out, as do the rows of read models without such a field and whatever left the store. `Law` is the
 * laws it was asked under, whose words alone it holds: every law of the app's where left out.
 */
export interface PersonalDataExport<Law extends PrivacyLaw = AppLaws[number]> {
  /**
   * The version of the format the export is written in, which a reader checks before it reads
   * anything else: one that changes what a section holds, or adds one, is a new one. An export
   * without it was written before Bounda numbered the format.
   */
  readonly version: typeof PERSONAL_DATA_EXPORT_VERSION;
  readonly personId: string;
  /**
   * When the export was taken, on the app's clock.
   */
  readonly exportedAt: string;
  /**
   * The head of the stream when the export began: `events` holds those up to it.
   */
  readonly position: number;
  /**
   * What each law the app declares says of the export as a whole, by the law's name: the person's
   * rights, and the article behind each value a record's `withheld` names. What a law says of a
   * category, a decision, a recipient or a store is in that one's own `laws`.
   */
  readonly laws: AppLawStatements<"export", Law>;
  /**
   * Every category of the app, the default one included, by name.
   */
  readonly categories: Readonly<Record<string, ExportedCategory<Law>>>;
  /**
   * The automated decisions the app declares on a category they hold data of.
   */
  readonly automatedDecisions: readonly ExportedAutomatedDecision<Law>[];
  /**
   * The restrictions the person asked for and has not had lifted, by ground; a lift announced is
   * in `events`, as `ProcessingRestrictionLiftAnnounced` with when it comes.
   */
  readonly restrictions: readonly ProcessingRestriction[];
  /**
   * The recipients of their data, or the categories of recipients, as article 15(1)(c) asks: each
   * port's recipient that was disclosed data of theirs, may hold it, or may receive it, with the
   * categories concerned, its country and, by law, its kind and the transfer sending it data is.
   * Each event of `bounda:<personId>` names in `recipients` whom it told.
   */
  readonly recipients: readonly PersonRecipient<Law>[];
  /**
   * The stores the app keeps under another legal regime than `storage`'s, as article 15(2) asks,
   * with the transfer each is by law; none when every store is kept under `storage`'s.
   */
  readonly stores: readonly ExportedStore<Law>[];
  /**
   * The redactions of the person's data, in the order they were made; each event they reached says
   * which of its fields in `redacted`.
   */
  readonly redactions: readonly ExportedRedaction[];
  readonly events: readonly ExportedEvent[];
  readonly scheduledCommands: readonly ExportedScheduledCommand[];
  readonly deadLetters: readonly ExportedDeadLetter[];
  readonly subscriberFailures: readonly ExportedSubscriberFailure[];
  /**
   * What the commands dispatched with an idempotency key that concern the person answered, while
   * the runtime remembers it.
   */
  readonly answers: readonly ExportedAnswer[];
  /**
   * By read model, every one with a field marked `.person()`, rows or none.
   */
  readonly readModels: Readonly<Record<string, readonly ExportedRow[]>>;
}

/**
 * What a streamed export hands out before any record: everything of `PersonalDataExport` but its
 * records, and the read models whose rows follow, in the order they come.
 */
export interface PersonalDataExportHeader<Law extends PrivacyLaw = AppLaws[number]>
  extends Pick<
    PersonalDataExport<Law>,
    | "version"
    | "personId"
    | "exportedAt"
    | "position"
    | "laws"
    | "categories"
    | "automatedDecisions"
    | "restrictions"
    | "recipients"
    | "stores"
  > {
  readonly readModels: readonly string[];
}

/**
 * One piece of a streamed export: the header first, then each record, in the order and the
 * sections of `PersonalDataExport`: redactions, events, scheduled commands, dead letters,
 * subscriber failures, answers, and the rows of each read model, the header's `readModels` in turn.
 */
export type PersonalDataExportPart<Law extends PrivacyLaw = AppLaws[number]> =
  | { readonly kind: "header"; readonly header: PersonalDataExportHeader<Law> }
  | { readonly kind: "redaction"; readonly redaction: ExportedRedaction }
  | { readonly kind: "event"; readonly event: ExportedEvent }
  | { readonly kind: "scheduledCommand"; readonly scheduledCommand: ExportedScheduledCommand }
  | { readonly kind: "deadLetter"; readonly deadLetter: ExportedDeadLetter }
  | { readonly kind: "subscriberFailure"; readonly subscriberFailure: ExportedSubscriberFailure }
  | { readonly kind: "answer"; readonly answer: ExportedAnswer }
  | { readonly kind: "row"; readonly readModel: string; readonly row: ExportedRow };

export type PersonalDataExportRecord = Exclude<PersonalDataExportPart, { readonly kind: "header" }>;

/**
 * How many records of each kind an export handed out.
 */
export type ExportedCounts = Omit<ExportAccess["detail"], "exportId" | "includeWithheld" | "laws">;

export interface CountPartFunction {
  (counts: ExportedCounts, part: PersonalDataExportPart): ExportedCounts;
}

export const NO_EXPORTED_RECORDS: ExportedCounts = {
  redactions: 0,
  events: 0,
  scheduledCommands: 0,
  deadLetters: 0,
  subscriberFailures: 0,
  answers: 0,
  readModelRows: 0,
  recipients: 0,
  withheld: 0,
};

// A record that held a value back counts in `withheld` too.
const withheld = (counts: ExportedCounts, held: readonly unknown[] = []): number =>
  counts.withheld + (held.length > 0 ? 1 : 0);

export const countPart: CountPartFunction = (counts, part) => {
  switch (part.kind) {
    case "header":
      return { ...counts, recipients: part.header.recipients.length };
    case "redaction":
      return { ...counts, redactions: counts.redactions + 1 };
    case "event":
      return {
        ...counts,
        events: counts.events + 1,
        withheld: withheld(counts, part.event.withheld),
      };
    case "scheduledCommand":
      return {
        ...counts,
        scheduledCommands: counts.scheduledCommands + 1,
        withheld: withheld(counts, part.scheduledCommand.withheld),
      };
    case "deadLetter":
      return {
        ...counts,
        deadLetters: counts.deadLetters + 1,
        withheld: withheld(counts, part.deadLetter.withheld),
      };
    case "subscriberFailure":
      return {
        ...counts,
        subscriberFailures: counts.subscriberFailures + 1,
        withheld: withheld(counts, part.subscriberFailure.withheld),
      };
    case "answer":
      return {
        ...counts,
        answers: counts.answers + 1,
        withheld: withheld(counts, part.answer.withheld),
      };
    case "row":
      return {
        ...counts,
        readModelRows: counts.readModelRows + 1,
        withheld: withheld(counts, part.row.withheld),
      };
  }
};

export interface CollectPersonalDataExportFunction {
  (parts: AsyncIterable<PersonalDataExportPart>): Promise<PersonalDataExport>;
}

export const collectPersonalDataExport: CollectPersonalDataExportFunction = async (parts) => {
  let header: PersonalDataExportHeader | undefined;
  const redactions: ExportedRedaction[] = [];
  const events: ExportedEvent[] = [];
  const scheduledCommands: ExportedScheduledCommand[] = [];
  const deadLetters: ExportedDeadLetter[] = [];
  const subscriberFailures: ExportedSubscriberFailure[] = [];
  const answers: ExportedAnswer[] = [];
  const rows = new Map<string, ExportedRow[]>();
  for await (const part of parts) {
    switch (part.kind) {
      case "header":
        if (header !== undefined) throw new Error("A personal data export has a second header");
        header = part.header;
        for (const name of part.header.readModels) rows.set(name, []);
        break;
      case "redaction":
        redactions.push(part.redaction);
        break;
      case "event":
        events.push(part.event);
        break;
      case "scheduledCommand":
        scheduledCommands.push(part.scheduledCommand);
        break;
      case "deadLetter":
        deadLetters.push(part.deadLetter);
        break;
      case "subscriberFailure":
        subscriberFailures.push(part.subscriberFailure);
        break;
      case "answer":
        answers.push(part.answer);
        break;
      case "row": {
        const of = rows.get(part.readModel);
        if (of === undefined) {
          throw new Error(
            `A personal data export has a row of ${part.readModel}, which its header does not name`,
          );
        }
        of.push(part.row);
        break;
      }
    }
  }
  if (header === undefined) throw new Error("A personal data export ended before its header");
  const { readModels: _names, ...rest } = header;
  return {
    ...rest,
    redactions,
    events,
    scheduledCommands,
    deadLetters,
    subscriberFailures,
    answers,
    readModels: Object.fromEntries(rows),
  };
};
