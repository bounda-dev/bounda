import type { z } from "zod";
import { type AdapterDefinition, isAdapterDefinition } from "../../adapter/adapter-definition.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import { chosenImplementations } from "../../config/ports.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, ResolvedConfig } from "../../config/types.ts";
import type { DataLocation } from "../../modules/data-location.ts";
import type { WithholdingReason } from "../../modules/gdpr.ts";
import type { Distinct, PrivacyLaw } from "../../modules/law.ts";
import type { AppLawStatements, ToldLaw } from "../../modules/law-statements.ts";
import { capitalize } from "../../modules/naming.ts";
import type {
  AutomatedDecision,
  PersonalDataSource,
  SpecificPurpose,
} from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { CountryCode } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsRecord, fieldBuilder } from "../../modules/view.ts";
import type { AppLaws } from "../../register/index.ts";
import { schemaArgs } from "../aggregate/build-aggregates.ts";
import { lawsOf } from "../laws/declared.ts";
import {
  decisionUnderLaws,
  type Law,
  type PlacedStore,
  saidUnder,
  statedUnder,
} from "../laws/law.ts";
import { storeStatements } from "../laws/store-statements.ts";
import { unkept } from "../laws/together.ts";
import { buildPortReturns, portsByCategory } from "../ports/returns.ts";
import { processStateArgs } from "../process/deadlines.ts";
import { implementationRecipients } from "../recipients/build.ts";
import { tenantIdOf } from "../tenant.ts";
import { buildPersonalCategories, formatRetention } from "./categories.ts";
import {
  classifySchema,
  classifyView,
  type FieldClassification,
  schemaOf,
} from "./classification.ts";
import { lawsAsked } from "./export-laws.ts";
import { ANSWER_FIELDS, TEXT_FIELDS, WITHHELD_FOR_OTHERS } from "./export-stream.ts";
import { checkIsNot } from "./kinds.ts";
import { kindsNamedBy, looksPersonal, type NamedKinds } from "./looks-personal.ts";
import { fieldCategory, personalMarksOf } from "./marks.ts";

/**
 * What holds personal data: an event's payload, a command's, a process's state, or a read
 * model's row.
 */
export type InventoryHolderKind = "event" | "command" | "process-state" | "read-model";

/**
 * Where the runtime keeps a copy of a holder's fields: the stream (`event-store`, a process's
 * lifecycle events included), the aggregate's `snapshots`, the `scheduled-commands` of a command
 * dispatched with `delay` or retried, the `dead-letters` of one that gave up, and the read model's
 * table.
 */
export type InventoryStore =
  "event-store" | "snapshots" | "scheduled-commands" | "dead-letters" | "read-model";

/**
 * How a personal field is kept: `sealed` under the key of its person and category;
 * `sealed-indexed`, a read-model column sealed and found by its blind index; `clear`, a read-model
 * column in the clear, which only the read model's projection of `PersonalDataForgotten` forgets.
 */
export type InventorySealing = "sealed" | "sealed-indexed" | "clear";

export interface InventoryField {
  readonly name: string;
  readonly category: string;
  /**
   * The kinds of data its mark says it does not hold, whatever its name suggests, listed for
   * whoever reviews the record; none for most fields.
   */
  readonly isNot: readonly PersonalDataKind[];
  readonly sealing: InventorySealing;
}

export interface InventoryHolder<Law extends PrivacyLaw = never> {
  readonly kind: InventoryHolderKind;
  /**
   * `<aggregate>.<EventType>` for an event, `<aggregate>.<command>` for a command,
   * `<aggregate>.<process>` for a process's state, the read model's name for a read model.
   */
  readonly name: string;
  /**
   * The field naming whose the data is; `null` when the aggregate's id names them, or the process
   * instance's.
   */
  readonly person: string | null;
  readonly fields: readonly InventoryField[];
  readonly stores: readonly InventoryStore[];
  /**
   * The name of the adapter of the database that keeps them.
   */
  readonly database: string;
  /**
   * Where that database keeps them, as its adapter's `location` declares it; `null` when it
   * declares none.
   */
  readonly location: DataLocation | null;
  /**
   * What each law says of keeping them there: the transfer it is, `null` when it is none.
   */
  readonly laws: AppLawStatements<"store", Law>;
}

export interface InventoryCategory<Law extends PrivacyLaw = never> {
  readonly name: string;
  /**
   * Whether `bounda.personal-data.ts` retired it: no field is marked in it any more, and what was
   * marked in it before is kept under its retention and exemptions.
   */
  readonly retired: boolean;
  /**
   * The kinds of data it contains, as `bounda.personal-data.ts` declares them; `null` for the
   * default category, of which it says nothing.
   */
  readonly holds: readonly PersonalDataKind[] | null;
  /**
   * None for the default category.
   */
  readonly purposes: readonly string[];
  /**
   * The purposes the GDPR has rules of its own for; none when it declares none.
   */
  readonly processedFor: readonly SpecificPurpose[];
  readonly sources: readonly PersonalDataSource[];
  /**
   * The ports whose calls return data of it, by `<aggregate or read model>.<port>`, as their
   * `returnsPersonalData` says: where it comes from besides what the app is given.
   */
  readonly ports: readonly string[];
  /**
   * How long after the person's last activity the category is forgotten, as configuration writes
   * it; `null` when nothing forgets it for inactivity.
   */
  readonly retention: string | null;
  /**
   * How many personal fields are in it.
   */
  readonly fields: number;
  /**
   * What each law says of it: under the GDPR its basis, its special and criminal data, and what
   * keeps it past a forgetting.
   */
  readonly laws: AppLawStatements<"category", Law>;
}

export interface InventoryAutomatedDecision<Law extends PrivacyLaw = never>
  extends Omit<AutomatedDecision<string>, "ground"> {
  readonly name: string;
  readonly laws: AppLawStatements<"decision", Law>;
}

export interface InventoryRecipient<Law extends PrivacyLaw = never> {
  /**
   * `<aggregate or read model>.<port>`.
   */
  readonly port: string;
  /**
   * The implementation of the port it receives the data through, by its file name.
   */
  readonly implementation: string;
  /**
   * Whether the configuration chooses that implementation: one it does not choose receives nothing
   * now, and may hold what it received while it was chosen, which `recipientsOf` and the exports
   * tell.
   */
  readonly chosen: boolean;
  readonly name: string;
  readonly country: CountryCode;
  /**
   * What each law says of it: who it is to the controller, and the transfer sending it data is.
   */
  readonly laws: AppLawStatements<"recipient", Law>;
  readonly categories: readonly string[];
}

/**
 * What the runtime keeps about persons besides the fields of the holders: their keys
 * (`personal-keys`), their activity and restriction (`persons`), the runtime's events about them
 * (`forgettings`), the answers remembered for idempotent commands (`remembered-answers`), the error
 * text of failed work (`dead-letters`) and of each subscriber's last failure
 * (`subscriber-failures`), what went to each recipient (`disclosures`), the master key that
 * wraps every tenant's key (`master-key`), the tenant's key that every personal key is wrapped
 * under, kept apart (`tenant-keys`), the forgettings recorded
 * outside the database (`forget-ledger`), the accesses handed to `bounda.audit.ts` (`access-log`)
 * and the requests refused before the app served them, handed there too (`host-log`).
 */
export type InventoryRecordName =
  | "personal-keys"
  | "persons"
  | "forgettings"
  | "remembered-answers"
  | "dead-letters"
  | "subscriber-failures"
  | "disclosures"
  | "master-key"
  | "tenant-keys"
  | "forget-ledger"
  | "access-log"
  | "host-log";

export interface InventoryRecord<Law extends PrivacyLaw = never> {
  readonly name: InventoryRecordName;
  /**
   * The name of the adapter of the database that keeps it, `"key-wrapper"` for the master key,
   * `"tenant-keys"` for the tenant key store, `"former-tenant-keys"` for each of
   * `formerTenantKeys`, `"forget-ledger"` for the ledger, `"former-forget-ledgers"` for each of
   * `formerForgetLedgers` and `"bounda.audit.ts"` for the access log and the host log.
   */
  readonly where: string;
  /**
   * Where it is kept, as the `location` of its adapter or store declares it; `null` when it
   * declares none, and for the access log and the host log, which the app keeps where it chooses.
   */
  readonly location: DataLocation | null;
  /**
   * What each law says of keeping it there: the transfer it is, `null` when it is none.
   */
  readonly laws: AppLawStatements<"store", Law>;
  /**
   * How long an entry is kept, as configuration writes it, when a setting bounds it; `null`
   * otherwise.
   */
  readonly keptFor: string | null;
  /**
   * Each field a person's export holds back of an entry sealed under someone else too, when the
   * entry holds it, as the entry's `withheld` names it there; none for a record whose entries it
   * never holds back.
   */
  readonly withheld: readonly {
    readonly field: string;
    readonly reason: WithholdingReason;
  }[];
}

export interface InventoryNotPersonal {
  readonly kind: InventoryHolderKind;
  readonly name: string;
  readonly field: string;
}

/**
 * A field that carries no mark: one that cannot hold text, which needs none, a moment of a process
 * state, or one the findings name.
 */
export interface InventoryUnmarked {
  readonly kind: InventoryHolderKind;
  readonly name: string;
  readonly field: string;
}

/**
 * Why the record is not complete: `unclassified`, a field that can hold text and is marked
 * neither personal nor not; `looks-personal`, an unmarked field whose name says personal data;
 * `looks-undeclared`, a personal field whose name says a kind of data its category's `holds` does
 * not name, nor its own mark rules out with `isNot`; `unmarkable`, text a mark cannot reach (a
 * payload that is not an object, or an object that keeps keys it does not declare); `no-basis`, a
 * personal field in the default category, which declares no legal basis nor purpose; `error-text`, logs that
 * carry the text of errors, which may quote personal data; `no-location`, a store of personal data,
 * or the key wrapper, that declares no `location`, so the record cannot say whether it is a
 * transfer out of the European Economic Area (article 30(1)(e)); `void-exemption`, a category that
 * claims an `erasureExemption` under one of the tenant's laws while another of them erases it: a
 * law of the app's the tenant is not under is what keeps it for others.
 */
export type InventoryFindingKind =
  | "unclassified"
  | "looks-personal"
  | "looks-undeclared"
  | "unmarkable"
  | "no-basis"
  | "error-text"
  | "no-location"
  | "void-exemption";

export interface InventoryFinding<Law extends PrivacyLaw = never> {
  readonly kind: InventoryFindingKind;
  /**
   * The holder, as `InventoryHolder.name` names it, `null` for the app as a whole.
   */
  readonly holder: string | null;
  readonly field: string | null;
  readonly message: string;
  /**
   * The laws whose record it keeps from being complete.
   */
  readonly askedBy: readonly ToldLaw<Law>[];
}

type Found = Omit<InventoryFinding, "askedBy">;

/**
 * The version of the format a `PersonalDataInventory` is written in, as its `version` says.
 */
export const PERSONAL_DATA_INVENTORY_VERSION: 4 = 4;

/**
 * The record of processing activities of article 30 of the GDPR, as far as the app's code and
 * configuration say it: what is personal, whose, in which category, on which basis, for how long,
 * where it is kept and how, and who receives it, with what keeps the record from being complete.
 * `Law` is the laws it was drawn for. Left out, those of the app's its tenant is under: under two
 * laws or more, what one says may be missing.
 */
export interface PersonalDataInventory<Law extends PrivacyLaw = never> {
  /**
   * The version of the format the inventory is written in, which a reader checks before it reads
   * anything else: one that changes what a list holds, or adds one, is a new one. An inventory
   * without it was written before Bounda numbered the format. Version 2 adds `unmarked` and each
   * record's `withheld`, and reports each personal field without a basis on its own.
   */
  readonly version: typeof PERSONAL_DATA_INVENTORY_VERSION;
  /**
   * What each law the record is drawn for says of it as a whole, by the law's name: the article
   * that asks for it, and the one behind each reason an export holds a value back for. What a law
   * says of a category, a decision, a holder, a recipient or a record is in that one's own `laws`.
   */
  readonly laws: AppLawStatements<"record", Law>;
  readonly categories: readonly InventoryCategory<Law>[];
  /**
   * The decisions `bounda.personal-data.ts` says the app makes about a person by automated means
   * alone, by name.
   */
  readonly automatedDecisions: readonly InventoryAutomatedDecision<Law>[];
  readonly holders: readonly InventoryHolder<Law>[];
  readonly recipients: readonly InventoryRecipient<Law>[];
  readonly records: readonly InventoryRecord<Law>[];
  /**
   * Fields marked `notPersonal`: decided, and listed for whoever reviews the record.
   */
  readonly notPersonal: readonly InventoryNotPersonal[];
  /**
   * Every other field: with the person and the personal fields of `holders` and `notPersonal`,
   * the record lists each field of every event, command, process state and read model once.
   */
  readonly unmarked: readonly InventoryUnmarked[];
  /**
   * Whether keys are wrapped under a master key the configuration names, and a tenant key store
   * kept apart; `false` for a storage that brings its own, as `memory()` does.
   */
  readonly security: {
    readonly masterKey: boolean;
    readonly tenantKeys: boolean;
    readonly forgetLedger: boolean;
  };
  /**
   * Empty when the record is complete.
   */
  readonly findings: readonly InventoryFinding<Law>[];
}

/**
 * The laws the record of processing may be drawn for: those the project's
 * `bounda.personal-data.ts` names, at least one and none twice.
 */
export type PersonalDataInventoryLaws = Distinct<AppLaws[number]>;

export interface PersonalDataInventoryArgs<
  Asked extends PersonalDataInventoryLaws | undefined = PersonalDataInventoryLaws | undefined,
> {
  readonly registry: Registry;
  readonly config: Config;
  /**
   * The tenant whose record it is, for a configuration whose `runtime.personalData.laws` is a
   * function of the tenant. Without it, the record of the app as a whole, under every law
   * `bounda.personal-data.ts` declares or, where the configuration gives a list, under those.
   */
  readonly tenant?: string | undefined;
  /**
   * The laws to draw the record for, among those the tenant is under, each once: the record's
   * `laws`, and those of each thing it lists, hold what these laws say and no other's, in the order
   * the app declares them. Defaults to every law the tenant is under.
   */
  readonly laws?: Asked | undefined;
}

/**
 * The record drawn for `Asked`, which holds what those laws say and no other's: every law of the
 * app's for `undefined`, and one of several types where `Asked` does not say which laws it was.
 */
export type PersonalDataInventoryUnder<Asked extends PersonalDataInventoryLaws | undefined> =
  Asked extends PersonalDataInventoryLaws
    ? PersonalDataInventory<Asked[number]>
    : PersonalDataInventory;

/**
 * `personalDataInventory`, by the laws the project's `bounda.personal-data.ts` names: under two or
 * more, what it answers holds the laws the record is drawn for, and no other.
 */
export type PersonalDataInventoryFunction = AppLaws extends readonly [PrivacyLaw]
  ? (args: PersonalDataInventoryArgs) => PersonalDataInventory
  : <const Asked extends PersonalDataInventoryLaws | undefined = undefined>(
      args: PersonalDataInventoryArgs<Asked>,
    ) => PersonalDataInventoryUnder<Asked>;

const msText = (ms: number | null): string | null =>
  ms === null ? null : formatRetention({ months: 0, ms });

interface Collected {
  readonly holders: InventoryHolder[];
  readonly notPersonal: InventoryNotPersonal[];
  readonly unmarked: InventoryUnmarked[];
  readonly findings: Found[];
}

interface MarkedField {
  readonly name: string;
  readonly mark: NonNullable<FieldClassification>["mark"] | null;
  readonly holdsText: boolean;
}

const review = (
  collected: Collected,
  kind: InventoryHolderKind,
  holder: string,
  fields: readonly MarkedField[],
): void => {
  for (const field of fields) {
    if (field.mark === "not-personal") {
      collected.notPersonal.push({ kind, name: holder, field: field.name });
    }
    if (field.mark === "instant" || field.mark === null) {
      collected.unmarked.push({ kind, name: holder, field: field.name });
    }
    if (field.mark !== null) continue;
    const word = looksPersonal(field.name);
    if (word !== null) {
      collected.findings.push({
        kind: "looks-personal",
        holder,
        field: field.name,
        message: `${holder}: field "${field.name}" is named like personal data ("${word}") and is not marked; mark it personal or notPersonal`,
      });
    } else if (field.holdsText) {
      collected.findings.push({
        kind: "unclassified",
        holder,
        field: field.name,
        message: `${holder}: field "${field.name}" can hold text and is not marked; mark it personal or notPersonal`,
      });
    }
  }
};

interface KeptIn {
  readonly database: string;
  readonly location: DataLocation | null;
  readonly laws: AppLawStatements<"store">;
}

// The laws a record is drawn under. What the app declares is read under all of them, as its start
// reads it, since a value may be given per law; the record tells what those asked say.
interface RecordLaws {
  readonly declared: readonly Law[];
  readonly asked: readonly Law[];
}

const storeUnder = (
  { declared, asked }: RecordLaws,
  storage: PlacedStore,
  store: PlacedStore,
): KeptIn["laws"] => saidUnder(storeStatements({ laws: declared, storage, store }), asked);

interface KeptInFunction {
  (config: ResolvedConfig, laws: RecordLaws, definition: AdapterDefinition): KeptIn;
}

const keptIn: KeptInFunction = ({ storage }, laws, definition) => ({
  database: definition.name,
  location: definition.location ?? null,
  laws: storeUnder(laws, storage, definition),
});

const reviewSchema = (
  collected: Collected,
  kind: Exclude<InventoryHolderKind, "read-model">,
  holder: string,
  schema: z.ZodType,
  stores: readonly InventoryStore[],
  kept: KeptIn,
): void => {
  const classified = classifySchema(schema);
  review(
    collected,
    kind,
    holder,
    classified.fields.map((field) => ({ ...field, mark: field.classification?.mark ?? null })),
  );
  if (classified.unmarkableText) {
    collected.findings.push({
      kind: "unmarkable",
      holder,
      field: null,
      message: `${holder}: can hold text no mark reaches; make it an object that keeps only the keys it declares, and mark its fields`,
    });
  }
  // What the runtime seals, read as it reads it: two persons, or an `isNot` of a kind
  // Bounda does not know, are refused here as at boot.
  const marks = personalMarksOf({ schema, path: holder });
  if (marks === null) return;
  const ruledOut = new Map(
    classified.fields.map(({ name, classification }) => [
      name,
      classification?.mark === "personal" ? classification.isNot : [],
    ]),
  );
  collected.holders.push({
    kind,
    name: holder,
    person: marks.person,
    fields: marks.fields.map((field) => ({
      name: field,
      category: fieldCategory(marks, field),
      isNot: ruledOut.get(field) ?? [],
      sealing: "sealed",
    })),
    stores,
    ...kept,
  });
};

// The first word of a personal field's name that says kinds of data neither its category holds nor
// its mark rules out, with those kinds.
const undeclaredKinds = (
  { name, isNot }: Pick<InventoryField, "name" | "isNot">,
  holds: readonly PersonalDataKind[] | null,
): NamedKinds | undefined =>
  kindsNamedBy(name)
    .map(({ word, kinds }) => ({ word, kinds: kinds.filter((kind) => !isNot.includes(kind)) }))
    .find(({ kinds }) => kinds.length > 0 && !kinds.some((kind) => holds?.includes(kind)));

const sealingOf = (field: FieldsRecord[string]): InventorySealing =>
  field.clear ? "clear" : field.isIndexed || field.isUnique ? "sealed-indexed" : "sealed";

const collect = (registry: Registry, config: ResolvedConfig, laws: RecordLaws): Collected => {
  const collected: Collected = { holders: [], notPersonal: [], unmarked: [], findings: [] };
  const storage = keptIn(config, laws, config.storage);
  for (const [aggregate, entry] of Object.entries(registry.aggregates)) {
    const snapshots = config.forAggregate(aggregate).snapshot !== null;
    for (const [key, module] of Object.entries(entry.events)) {
      const schema = schemaOf(module.payload, schemaArgs);
      if (schema === null) continue;
      reviewSchema(
        collected,
        "event",
        `${aggregate}.${capitalize(key)}`,
        schema,
        snapshots ? ["event-store", "snapshots"] : ["event-store"],
        storage,
      );
    }
    for (const [key, command] of Object.entries(entry.commands)) {
      const schema = schemaOf(command.module.payload, schemaArgs);
      if (schema === null) continue;
      reviewSchema(
        collected,
        "command",
        `${aggregate}.${key}`,
        schema,
        ["scheduled-commands", "dead-letters"],
        storage,
      );
    }
    for (const [key, process] of Object.entries(entry.processes)) {
      const schema = schemaOf(process.module.state, processStateArgs);
      if (schema === null) continue;
      reviewSchema(
        collected,
        "process-state",
        `${aggregate}.${key}`,
        schema,
        ["event-store"],
        storage,
      );
    }
  }
  for (const [name, entry] of Object.entries(registry.readModels)) {
    const fields = entry.view.fields({ f: fieldBuilder });
    review(collected, "read-model", name, classifyView(fields));
    const person = Object.entries(fields).find(([, field]) => field.mark === "person")?.[0];
    const personal = Object.entries(fields).filter(([, field]) => field.mark === "personal");
    if (person === undefined && personal.length === 0) continue;
    for (const [field, { isNot }] of personal) {
      checkIsNot({ named: isNot, at: `Read model "${name}", field "${field}"` });
    }
    collected.holders.push({
      kind: "read-model",
      name,
      person: person ?? null,
      fields: personal.map(([field, definition]) => ({
        name: field,
        category: definition.category ?? DEFAULT_PERSONAL_CATEGORY,
        isNot: definition.isNot,
        sealing: sealingOf(definition),
      })),
      stores: ["read-model"],
      ...(config.readModels[name] === undefined
        ? storage
        : keptIn(config, laws, config.readModels[name])),
    });
  }
  return collected;
};

// Through every implementation that declares a recipient, chosen or not: data may have gone through
// one no longer chosen, and the configuration may choose another where the app runs.
const recipientsOf = (
  registry: Registry,
  config: ResolvedConfig,
  { declared, asked }: RecordLaws,
): InventoryRecipient[] =>
  [
    ...Object.entries(registry.aggregates).map(
      ([name, entry]) => [{ kind: "aggregate", name }, entry] as const,
    ),
    ...Object.entries(registry.readModels).map(
      ([name, entry]) => [{ kind: "read model", name }, entry] as const,
    ),
  ].flatMap(([owner, { ports = {}, recipients = {} }]) => {
    if (Object.keys(recipients).length === 0) return [];
    const chosen = chosenImplementations({
      owner,
      implementations: ports,
      config: config.ports[owner.name],
    });
    return Object.entries(recipients).flatMap(([name, { sendsPersonalData }]) => {
      const port = `${owner.name}.${name}`;
      // A record drawn without the app still names no transfer the app would refuse.
      const received = implementationRecipients({
        port,
        implementations: ports[name] ?? {},
        laws: declared,
      });
      return [...received.values()].flatMap((recipient) =>
        recipient === null
          ? []
          : [
              {
                port,
                ...recipient,
                laws: saidUnder(recipient.laws, asked),
                chosen: recipient.implementation === chosen[name],
                categories: [...sendsPersonalData.categories],
              },
            ],
      );
    });
  });

// Each former store once, and none that is the store in force: the same definition or adapter
// named again is the same store.
const formersOf = <T>(inForce: T | null, formers: readonly T[]): readonly T[] =>
  formers.filter((former, index) => former !== inForce && formers.indexOf(former) === index);

const heldBack = (fields: readonly string[]): InventoryRecord["withheld"] =>
  fields.map((field) => ({ field, ...WITHHELD_FOR_OTHERS }));

const recordsOf = (
  registry: Registry,
  config: ResolvedConfig,
  laws: RecordLaws,
  recipients: readonly InventoryRecipient[],
): InventoryRecord[] => {
  const { database: where, ...placed } = keptIn(config, laws, config.storage);
  const placedIn = (store: PlacedStore) => ({
    location: store.location ?? null,
    laws: storeUnder(laws, config.storage, store),
  });
  const storage = { where, ...placed };
  const {
    keyWrapper,
    tenantKeys,
    formerTenantKeys,
    forgetLedger: ledger,
    formerForgetLedgers,
  } = config.runtime.personalData;
  return [
    { name: "personal-keys", ...storage, keptFor: null, withheld: [] },
    { name: "persons", ...storage, keptFor: null, withheld: [] },
    { name: "forgettings", ...storage, keptFor: null, withheld: [] },
    {
      name: "remembered-answers",
      ...storage,
      keptFor: msText(config.runtime.commands.idempotencyKeyLifetimeMs),
      withheld: heldBack(ANSWER_FIELDS),
    },
    {
      name: "dead-letters",
      ...storage,
      keptFor: msText(config.runtime.deadLetters.retentionMs),
      withheld: heldBack(TEXT_FIELDS),
    },
    {
      name: "subscriber-failures",
      ...storage,
      keptFor: msText(config.runtime.subscriberFailures.retentionMs),
      withheld: heldBack(TEXT_FIELDS),
    },
    ...(recipients.length === 0
      ? []
      : [{ name: "disclosures" as const, ...storage, keptFor: null, withheld: [] }]),
    ...(keyWrapper === null
      ? []
      : [
          {
            name: "master-key" as const,
            where: "key-wrapper",
            ...placedIn(keyWrapper),
            keptFor: null,
            withheld: [],
          },
        ]),
    ...(tenantKeys === null
      ? []
      : [
          {
            name: "tenant-keys" as const,
            where: "tenant-keys",
            ...placedIn(tenantKeys),
            keptFor: null,
            withheld: [],
          },
        ]),
    // A copy of a tenant's key stays in a former store until it is removed.
    ...formersOf(tenantKeys, formerTenantKeys).map((former) => ({
      name: "tenant-keys" as const,
      where: "former-tenant-keys",
      ...placedIn(former),
      keptFor: null,
      withheld: [],
    })),
    ...(ledger === null
      ? []
      : [
          {
            name: "forget-ledger" as const,
            where: "forget-ledger",
            ...placedIn(ledger.store),
            keptFor: msText(ledger.keepForMs),
            withheld: [],
          },
        ]),
    // A tenant's entries stay in a former ledger until pruned or its tenant forgotten. The ledger in
    // force is never among them: `resolveConfig` refuses it.
    ...formersOf(null, formerForgetLedgers).map((former) => ({
      name: "forget-ledger" as const,
      where: "former-forget-ledgers",
      ...placedIn(former),
      keptFor: ledger === null ? null : msText(ledger.keepForMs),
      withheld: [],
    })),
    ...(registry.audit === undefined
      ? []
      : [
          {
            name: "access-log" as const,
            where: "bounda.audit.ts",
            ...placedIn({}),
            keptFor: null,
            withheld: [],
          },
          {
            name: "host-log" as const,
            where: "bounda.audit.ts",
            ...placedIn({}),
            keptFor: null,
            withheld: [],
          },
        ]),
  ];
};

interface Placed {
  readonly path: string;
  readonly declared: object;
  readonly through: string;
}

const optionsOf = (adapter: AdapterDefinition): string => `the options of its ${adapter.name}()`;

const declaredThrough = (declared: object, define: string): string =>
  isAdapterDefinition(declared) ? optionsOf(declared) : `${define}(create, { location })`;

// Each store of personal data that declares no location; under a storage that declares one,
// `resolveConfig` has refused the configuration already.
const unlocated = (
  config: ResolvedConfig,
  laws: readonly Law[],
  holders: readonly InventoryHolder[],
  recipients: readonly InventoryRecipient[],
): Found[] => {
  // Nothing personal, nothing to place: a disclosure alone still names its person in storage.
  if (holders.length === 0 && recipients.length === 0) return [];
  const { storage, readModels } = config;
  const { keyWrapper, tenantKeys, formerTenantKeys, forgetLedger, formerForgetLedgers } =
    config.runtime.personalData;
  const stores: Placed[] = [
    { path: "storage", declared: storage, through: optionsOf(storage) },
    ...holders.flatMap((holder) => {
      const definition = holder.kind === "read-model" ? readModels[holder.name] : undefined;
      return definition === undefined || definition === storage
        ? []
        : [
            {
              path: `readModels.${holder.name}`,
              declared: definition,
              through: optionsOf(definition),
            },
          ];
    }),
    ...(keyWrapper === null
      ? []
      : [
          {
            path: "runtime.personalData.keyWrapper",
            declared: keyWrapper,
            through: "masterKey({ from, location }) or defineKeyWrapper(create, { location })",
          },
        ]),
    ...(tenantKeys === null
      ? []
      : [
          {
            path: "runtime.personalData.tenantKeys",
            declared: tenantKeys,
            through: declaredThrough(tenantKeys, "defineTenantKeyStore"),
          },
        ]),
    ...formersOf(tenantKeys, formerTenantKeys).map((former) => ({
      path: `runtime.personalData.formerTenantKeys[${formerTenantKeys.indexOf(former)}]`,
      declared: former,
      through: declaredThrough(former, "defineTenantKeyStore"),
    })),
    ...(forgetLedger === null
      ? []
      : [
          {
            path: "runtime.personalData.forgetLedger.store",
            declared: forgetLedger.store,
            through: declaredThrough(forgetLedger.store, "defineForgetLedger"),
          },
        ]),
    ...formersOf(null, formerForgetLedgers).map((former) => ({
      path: `runtime.personalData.formerForgetLedgers[${formerForgetLedgers.indexOf(former)}]`,
      declared: former,
      through: declaredThrough(former, "defineForgetLedger"),
    })),
  ];
  const transferredFrom = laws.flatMap(({ transferred }) => transferred ?? []).join(" or ");
  return stores
    .filter(({ declared }) => Reflect.get(declared, "location") === undefined)
    .map(({ path, through }) => ({
      kind: "no-location",
      holder: null,
      field: null,
      message: `${path} declares no location, so the record cannot say where it is kept, nor whether keeping it there is a transfer out of ${transferredFrom}; declare one through ${through}`,
    }));
};

/**
 * The record of processing activities (article 30) the app's registry and configuration hold: what
 * personal data is kept where, by whom it is received and on what each transfer rests, and what the
 * runtime keeps about persons. Throws `ConfigurationError` where the app would refuse to start: a
 * store kept where it may not be, a recipient whose transfer
 * nothing it declares allows, or a port with no implementation chosen. Throws `ValidationError` for
 * `laws` that are not laws the tenant is under, each once.
 */
export const personalDataInventory: PersonalDataInventoryFunction = ({
  registry,
  config,
  tenant,
  laws: asked,
}) => {
  const resolved = resolveConfig(
    config,
    lawsOf(registry.personalData),
    tenant === undefined ? null : tenantIdOf(tenant),
  );
  const categories = buildPersonalCategories({
    module: registry.personalData,
    retention: resolved.runtime.personalData.retention,
    laws: resolved.runtime.personalData.laws,
  });
  const laws =
    asked === undefined
      ? categories.laws
      : lawsAsked({
          declared: categories.laws,
          asked,
          needs: "personalDataInventory needs the laws the record is drawn for",
        });
  const reading: RecordLaws = { declared: categories.declaredLaws, asked: laws };
  const collected = collect(registry, resolved, reading);
  const counts = new Map<string, number>();
  for (const holder of collected.holders) {
    for (const field of holder.fields) {
      counts.set(field.category, (counts.get(field.category) ?? 0) + 1);
    }
  }
  const findings: Found[] = [...collected.findings];
  for (const holder of collected.holders) {
    for (const field of holder.fields) {
      const undeclared = undeclaredKinds(field, categories.of(field.category)?.holds ?? null);
      if (undeclared === undefined) continue;
      findings.push({
        kind: "looks-undeclared",
        holder: holder.name,
        field: field.name,
        message: `${holder.name}: field "${field.name}" is named like ${undeclared.kinds.join(" or ")} ("${undeclared.word}"), which its category, "${field.category}", does not say it holds; name it in the holds of a category in bounda.personal-data.ts and give the field that category, or mark the field with isNot: [${undeclared.kinds.map((kind) => `"${kind}"`).join(", ")}] when it holds nothing of the kind`,
      });
    }
  }
  for (const holder of collected.holders) {
    for (const field of holder.fields) {
      if (field.category !== DEFAULT_PERSONAL_CATEGORY) continue;
      findings.push({
        kind: "no-basis",
        holder: holder.name,
        field: field.name,
        message: `${holder.name}: field "${field.name}" is in the default category, which declares no legal basis, purpose or source; declare categories in bounda.personal-data.ts and give the field one`,
      });
    }
  }
  if (resolved.runtime.telemetry.errorText === "include") {
    findings.push({
      kind: "error-text",
      holder: null,
      field: null,
      message:
        'runtime.telemetry.errorText is "include": logs and spans carry the text of errors, which may quote personal data no forgetting reaches',
    });
  }
  for (const category of categories.declared) {
    const voided = unkept(categories.laws, category);
    if (voided === null) continue;
    const [claiming, erasing] = [voided.claiming, voided.erasing].map((laws) =>
      laws.map(({ name }) => name).join(" and "),
    );
    findings.push({
      kind: "void-exemption",
      holder: null,
      field: null,
      message: `bounda.personal-data.ts: category "${category.name}" claims an erasureExemption under ${claiming}, and it keeps nothing here: ${erasing} ${voided.erasing.length === 1 ? "does" : "do"} not keep the category, and the tenant is under no law that requires it kept, so a forgetting erases it; declare what keeps it under ${erasing} if something does`,
    });
  }
  const recipients = recipientsOf(registry, resolved, reading);
  findings.push(...unlocated(resolved, laws, collected.holders, recipients));
  const returning = portsByCategory(buildPortReturns({ registry, categories }));
  return {
    version: PERSONAL_DATA_INVENTORY_VERSION,
    laws: statedUnder<"record">(laws, ({ record }) => record),
    categories: categories.all.map((category) => ({
      name: category.name,
      retired: category.retired,
      holds: category.holds,
      purposes: category.purposes,
      processedFor: category.processedFor,
      sources: category.sources,
      ports: returning.get(category.name) ?? [],
      retention: category.retention === null ? null : formatRetention(category.retention),
      fields: counts.get(category.name) ?? 0,
      laws: statedUnder<"category">(laws, (each) => each.category(category)),
    })),
    automatedDecisions: categories.decisions.map((decision) => decisionUnderLaws(laws, decision)),
    holders: collected.holders,
    recipients,
    records: recordsOf(registry, resolved, reading, recipients),
    notPersonal: collected.notPersonal,
    unmarked: collected.unmarked,
    security: {
      masterKey: resolved.runtime.personalData.keyWrapper !== null,
      tenantKeys: resolved.runtime.personalData.tenantKeys !== null,
      forgetLedger: resolved.runtime.personalData.forgetLedger !== null,
    },
    findings: findings.flatMap((finding) => {
      const askedBy = laws.filter((each) => each.findings.includes(finding.kind));
      return askedBy.length === 0
        ? []
        : [{ ...finding, askedBy: askedBy.map(({ name }) => name as AppLaws[number]) }];
    }),
  };
};
