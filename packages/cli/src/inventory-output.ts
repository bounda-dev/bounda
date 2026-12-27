import type {
  InventoryAutomatedDecision,
  InventoryCategory,
  InventoryField,
  InventoryHolder,
  InventoryHolderKind,
  InventoryRecipient,
  InventoryRecord,
  InventoryRecordName,
  InventorySealing,
  InventoryStore,
  PersonalDataInventory,
  PersonalDataSource,
  PrivacyLaw,
} from "@bounda-dev/core";
import {
  type CategoryWords,
  LAW_PRINTERS,
  type LawPrinters,
  type LawWords,
  lawsTold,
  lawWordsOf,
} from "./law-output.ts";

export interface FormatInventoryFunction {
  // `printers` are the laws' own, but for a test.
  (inventory: PersonalDataInventory, printers?: LawPrinters): string;
}

// The record as one law's printer writes it: what the law says of each thing it lists, and the
// findings that keep its record from being complete. `alone` when it is the one record printed,
// which then needs nothing to tell it from another.
interface FormatUnderFunction {
  (inventory: PersonalDataInventory, law: PrivacyLaw, printer: LawWords, alone: boolean): string;
}

const KINDS: Readonly<Record<InventoryHolderKind, string>> = {
  event: "event",
  command: "command",
  "process-state": "process state",
  "read-model": "read model",
};

const STORES: Readonly<Record<InventoryStore, string>> = {
  "event-store": "event store",
  snapshots: "snapshots",
  "scheduled-commands": "scheduled commands",
  "dead-letters": "dead letters",
  "read-model": "read-model table",
};

const SEALING: Readonly<Record<InventorySealing, string>> = {
  sealed: "sealed under the person's key",
  "sealed-indexed": "sealed under the person's key, found by a blind index",
  clear: "in the clear, forgotten by the read model's projection",
};

const RECORDS: Readonly<Record<InventoryRecordName, { holds: string; kept: string }>> = {
  "personal-keys": {
    holds: "a key per person and category, wrapped under the tenant's key",
    kept: "until the category is forgotten",
  },
  persons: {
    holds: "each person's id, last activity and restriction",
    kept: "for as long as the database",
  },
  forgettings: {
    holds:
      "the runtime's events about each person (forgotten, restricted, lifted, redacted): ids and categories, never values",
    kept: "for good",
  },
  "remembered-answers": {
    holds:
      "the answer of each command dispatched with an idempotency key, sealed under its persons",
    kept: "until erased by a forgetting",
  },
  "dead-letters": {
    holds:
      "the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read",
    kept: "for good once retried or discarded, unreadable once their person is forgotten",
  },
  "subscriber-failures": {
    holds:
      "the error text of each subscriber's last failure, sealed under the person its event names and everyone whose data its delivery read",
    kept: "until the subscriber's next failure replaces it, unreadable once their person is forgotten",
  },
  disclosures: {
    holds: "which categories of whose data went to each recipient, and when",
    kept: "for as long as the database",
  },
  "master-key": {
    holds: "the master key, which every tenant's key is wrapped under, outside the database",
    kept: "until rotated out, and for as long as a backup of the tenant keys needs it",
  },
  "tenant-keys": {
    holds:
      "the tenant's key, wrapped under the master key, which every personal key is wrapped under, outside the database",
    kept: "until the tenant is forgotten",
  },
  "forget-ledger": {
    holds:
      "each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database",
    kept: "until the tenant is forgotten and every recipient of its data told",
  },
  "access-log": {
    holds: "every access to personal data, by ids, handed to bounda.audit.ts",
    kept: "as the app keeps it",
  },
  "host-log": {
    holds:
      "every request refused before the app served it, by tenant, reason and actor id, handed to bounda.audit.ts",
    kept: "as the app keeps it",
  },
};

const UNMARKED = "Not marked";

// A store a tenant's key was kept in before holds a copy of it until the copy is removed.
const FORMER_TENANT_KEYS = "former-tenant-keys";

// A ledger a tenant's entries were kept in before holds them until pruned or the tenant forgotten.
const FORMER_FORGET_LEDGERS = "former-forget-ledgers";

const keptFor = (record: InventoryRecord): string => {
  if (record.where === FORMER_TENANT_KEYS) {
    return "a copy, until removed with bounda tenant-key remove-stale or by the tenant's forgetting";
  }
  if (record.where === FORMER_FORGET_LEDGERS) {
    return `the entries written before the move, ${record.keptFor === null ? "" : `pruned past ${record.keptFor} with bounda forget-ledger prune --all-tenants, `}until the tenant is forgotten and every recipient of its data told`;
  }
  if (record.keptFor === null) return RECORDS[record.name].kept;
  switch (record.name) {
    case "dead-letters":
      return `retried or discarded letters for ${record.keptFor}, longer while a person they hold data of is restricted and that data still opens, failed ones until resolved; unreadable once their person is forgotten`;
    case "subscriber-failures":
      return `until the subscriber's next failure replaces it, or for ${record.keptFor} once the subscriber got past it or the app stopped running it, longer while a person its text is sealed under is restricted and it still opens; unreadable once their person is forgotten`;
    case "remembered-answers":
      return `${record.keptFor}, or until erased by a forgetting`;
    case "forget-ledger":
      return `${record.keptFor}, or until the tenant is forgotten and every recipient of its data told`;
    default:
      return record.keptFor;
  }
};

const WITHHELD: Readonly<Record<string, string>> = {
  errorMessage: "error message",
  errorStack: "stack",
  idempotencyKey: "idempotency key",
  outcome: "answer",
};

// What the record holds, with what an export holds back of it, as its `withheld` says, and what
// the law rests each reason on.
const holdsOf = (
  record: InventoryRecord,
  rests: (reasons: readonly string[]) => string,
): string => {
  const { holds } = RECORDS[record.name];
  if (record.withheld.length === 0) return holds;
  const fields = record.withheld.map(({ field }) => WITHHELD[field] ?? field).join(" and ");
  return `${holds}; an export holds its ${fields} back from each person when it is sealed under someone else too (${rests(record.withheld.map(({ reason }) => reason))})`;
};

const whose = (holder: InventoryHolder): string => {
  if (holder.person !== null) return `the person in ${holder.person}`;
  return holder.kind === "process-state" ? "the instance's id" : "the aggregate's id";
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

// A retired category marks nothing any more, while what was marked in it is kept as it says.
const categoryNameOf = ({ name, retired }: InventoryCategory): string =>
  retired ? `${name} (retired)` : name;

const retentionOf = (retention: string | null): string =>
  retention === null ? "kept until forgotten" : `forgotten ${retention} after last activity`;

const sourceOf = (source: PersonalDataSource): string => {
  if (source === "data-subject") return "the person";
  if (source === "derived") return "derived by the app";
  return `${source.name} (${source.kind === "public" ? "public source" : "third party"})`;
};

const heldBy = ({ holds }: InventoryCategory): string => {
  if (holds === null) return "not declared";
  return holds.length === 0 ? "none of the kinds Bounda names" : holds.join(", ");
};

// A field's category, with what its name suggests and it was found not to hold.
const categoryOf = ({ category, isNot }: InventoryField): string =>
  isNot.length === 0 ? category : `${category}, no ${isNot.join(" nor ")}`;

const purposesOf = ({ purposes }: InventoryCategory): string =>
  purposes.length === 0 ? "no purpose declared" : purposes.join("; ");

const sourcesOf = ({ sources }: InventoryCategory): string =>
  sources.length === 0 ? "no source declared" : sources.map(sourceOf).join(", ");

// The database, the jurisdiction it keeps its data in when it declares one, and the transfer
// when that is out of storage's.
const placed = (database: string, location: string | null, transfer: string | null): string =>
  `${location === null ? database : `${database}, in ${location}`}${transfer === null ? "" : `, ${transfer}`}`;

const processedForOf = ({ processedFor }: InventoryCategory): string =>
  processedFor.length === 0 ? "none" : processedFor.join(", ");

interface ToldCategory {
  readonly category: InventoryCategory;
  readonly words: CategoryWords;
}

// What of the categories a decision decides on holds the special data a law restricts deciding on,
// each category with what the law says it holds, in the order the record lists the categories.
const specialDecidedOn = (
  decision: InventoryAutomatedDecision,
  told: readonly ToldCategory[],
): string =>
  told
    .flatMap(({ category: { name }, words: { special } }) =>
      special === null || !decision.categories.includes(name) ? [] : [`${name} (${special})`],
    )
    .join("; ");

const security = (inventory: PersonalDataInventory): readonly string[] => [
  `master key: ${inventory.security.masterKey ? "named by the configuration" : "none named"}`,
  `tenant key store: ${inventory.security.tenantKeys ? "apart from the database" : "none named"}`,
  `forget ledger: ${inventory.security.forgetLedger ? "a restored backup forgets again" : "none: a restored backup brings back whom it forgot after the copy"}`,
];

const NOT_CHOSEN = "Declared by implementations the configuration does not choose";

// Those who receive data now, and those who would under another configuration.
const byChoice = (
  recipients: readonly InventoryRecipient[],
): readonly [received: readonly InventoryRecipient[], notChosen: readonly InventoryRecipient[]] => [
  recipients.filter(({ chosen }) => chosen),
  recipients.filter(({ chosen }) => !chosen),
];

interface RecipientGroup {
  // `null` where the law lists all its recipients at once.
  readonly heading: string | null;
  readonly recipients: readonly InventoryRecipient[];
}

const grouped = (
  recipients: readonly InventoryRecipient[],
  printer: LawWords,
): readonly RecipientGroup[] =>
  printer.recipients === null
    ? [{ heading: null, recipients }]
    : printer.recipients.groups.map(({ heading, kinds }) => ({
        heading,
        recipients: recipients.filter(({ laws }) =>
          kinds.some((kind) => kind === printer.recipient(laws).kind),
        ),
      }));

// Each category with what a law says of it.
const categoriesUnder = (
  { categories }: PersonalDataInventory,
  printer: LawWords,
): readonly ToldCategory[] =>
  categories.map((category) => ({ category, words: printer.category(category.laws) }));

// What a law adds of a recipient by the categories it may receive.
const receivedBy = (
  { categories }: PersonalDataInventory,
  recipient: InventoryRecipient,
  printer: LawWords,
): string | null =>
  printer.receiving(
    recipient.laws,
    categories.filter(({ name }) => recipient.categories.some((received) => received === name)),
  );

const findingsOf = ({ findings }: PersonalDataInventory, law: PrivacyLaw) =>
  findings.filter(({ askedBy }) => askedBy.some((name) => name === law));

const formatUnder: FormatUnderFunction = (inventory, law, printer) => {
  const { headings } = printer;
  const said = categoriesUnder(inventory, printer);
  const recipientLine = (recipient: InventoryRecipient): string => {
    const { kind, transfer } = printer.recipient(recipient.laws);
    const note = receivedBy(inventory, recipient, printer);
    return `  ${recipient.port}.${recipient.implementation}  ${recipient.name}, ${kind} in ${recipient.country}${transfer === null ? "" : `, ${transfer}`}: ${recipient.categories.join(", ")}${note === null ? "" : `; ${note}`}`;
  };
  const lines: string[] = [
    `Personal data inventory (${printer.record(inventory.laws).title})`,
    "",
    "Categories",
  ];
  for (const { category, words } of said) {
    const { basis, special, criminal, exemptions } = words;
    lines.push(
      `  ${categoryNameOf(category)}  ${basis}  ${retentionOf(category.retention)}  ${plural(category.fields, "field")}`,
      `    holds: ${heldBy(category)}`,
      `    for: ${purposesOf(category)}`,
      `    from: ${sourcesOf(category)}`,
    );
    if (category.ports.length > 0) {
      lines.push(`    returned by: ${category.ports.join(", ")}`);
    }
    if (special !== null) lines.push(`    ${headings.special.line}: ${special}`);
    if (headings.criminal !== null && criminal !== null) {
      lines.push(`    ${headings.criminal.line}: ${criminal}`);
    }
    if (category.processedFor.length > 0) {
      lines.push(`    processed for: ${processedForOf(category)}`);
    }
    if (exemptions !== null) lines.push(`    ${headings.exemptions.line}: ${exemptions}`);
  }
  lines.push("", "Automated decisions");
  if (inventory.automatedDecisions.length === 0) lines.push("  none declared");
  for (const decision of inventory.automatedDecisions) {
    const special = specialDecidedOn(decision, said);
    lines.push(
      `  ${decision.name}  ${decision.profiling ? "profiling, " : ""}on ${printer.decision(decision.laws)}, from ${decision.categories.join(", ")}`,
      `    logic: ${decision.logic}`,
      `    significance: ${decision.significance}`,
      `    consequences: ${decision.consequences}`,
      ...(special === "" ? [] : [`    ${headings.decidedOn.line}: ${special}`]),
      ...(decision.measures === undefined ? [] : [`    measures: ${decision.measures}`]),
    );
  }
  lines.push("", "Personal data");
  if (inventory.holders.length === 0) lines.push("  none marked");
  for (const holder of inventory.holders) {
    lines.push(`  ${KINDS[holder.kind]} ${holder.name}, of ${whose(holder)}`);
    for (const field of holder.fields) {
      lines.push(`    ${field.name}  ${categoryOf(field)}  ${SEALING[field.sealing]}`);
    }
    lines.push(
      `    kept in: ${holder.stores.map((store) => STORES[store]).join(", ")} (${placed(holder.database, holder.location, printer.store(holder.laws))})`,
    );
  }
  lines.push("", "Recipients");
  const [received, notChosen] = byChoice(inventory.recipients);
  if (printer.recipients !== null) lines.push(`  ${printer.recipients.statement}`);
  for (const { heading, recipients } of grouped(received, printer)) {
    if (heading !== null) lines.push(heading);
    if (recipients.length === 0) lines.push("  none declared");
    lines.push(...recipients.map(recipientLine));
  }
  if (notChosen.length > 0) lines.push("", NOT_CHOSEN, ...notChosen.map(recipientLine));
  lines.push("", "Kept by the runtime");
  for (const record of inventory.records) {
    lines.push(
      `  ${record.name}  ${holdsOf(record, (reasons) => printer.withheld(inventory.laws, reasons))}; ${keptFor(record)} (${placed(record.where, record.location, printer.store(record.laws))})`,
    );
  }
  lines.push("", "Keys", ...security(inventory).map((text) => `  ${text}`));
  if (inventory.notPersonal.length > 0) {
    lines.push("", "Declared not personal");
    for (const field of inventory.notPersonal) {
      lines.push(`  ${KINDS[field.kind]} ${field.name}: ${field.field}`);
    }
  }
  if (inventory.unmarked.length > 0) {
    lines.push("", UNMARKED);
    for (const field of inventory.unmarked) {
      lines.push(`  ${KINDS[field.kind]} ${field.name}: ${field.field}`);
    }
  }
  lines.push("");
  const findings = findingsOf(inventory, law);
  if (findings.length === 0) {
    lines.push(printer.complete.line);
  } else {
    lines.push("Findings");
    for (const finding of findings) lines.push(`  ${finding.message}`);
    lines.push(plural(findings.length, "finding"));
  }
  return lines.join("\n");
};

// One record per law the inventory was drawn for, each whole, in the order the app declares them.
const underEach = (
  inventory: PersonalDataInventory,
  printers: LawPrinters,
  format: FormatUnderFunction,
): string => {
  const laws = lawsTold(inventory.laws);
  const one = <Law extends PrivacyLaw>(law: Law): string =>
    format(inventory, law, lawWordsOf(law, printers[law]), laws.length === 1);
  return laws.map(one).join("\n\n");
};

/**
 * The record as `bounda personal-data inventory` prints it in a terminal.
 */
export const formatInventory: FormatInventoryFunction = (inventory, printers = LAW_PRINTERS) =>
  underEach(inventory, printers, formatUnder);

const cell = (text: string): string => text.replaceAll("|", "\\|");

const row = (cells: readonly string[]): string => `| ${cells.map(cell).join(" | ")} |`;

const table = (head: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  row(head),
  row(head.map(() => "---")),
  ...rows.map(row),
];

const formatMarkdownUnder: FormatUnderFunction = (inventory, law, printer, alone) => {
  const { headings, columns } = printer;
  const { title, heading, opening } = printer.record(inventory.laws);
  const said = categoriesUnder(inventory, printer);
  const recipientTable = (recipients: readonly InventoryRecipient[]): string[] =>
    table(
      ["Port", "Implementation", "Recipient", "Kind", "Country", "Transfer", "Categories"],
      recipients.map((recipient) => {
        const { kind, transfer } = printer.recipient(recipient.laws);
        const note = receivedBy(inventory, recipient, printer);
        const received = recipient.categories.join(", ");
        return [
          `\`${recipient.port}\``,
          `\`${recipient.implementation}\``,
          recipient.name,
          kind,
          recipient.country,
          transfer ?? printer.noTransfer,
          note === null ? received : `${received}; ${note}`,
        ];
      }),
    );
  const lines: string[] = [
    // Two records in one document are told apart at their headings.
    alone ? `# ${heading}` : `# ${heading} (${title})`,
    "",
    opening,
    "",
    "## Categories of personal data",
    "",
    ...table(
      [
        "Category",
        "Holds",
        columns.basis,
        headings.special.column,
        ...(headings.criminal === null ? [] : [headings.criminal.column]),
        "Purposes",
        "Processed for",
        "Sources",
        "Returned by ports",
        columns.retention,
        headings.exemptions.column,
        "Fields",
      ],
      said.map(({ category, words }) => [
        categoryNameOf(category),
        heldBy(category),
        words.basis,
        words.special ?? "none",
        ...(headings.criminal === null ? [] : [words.criminal ?? "none"]),
        purposesOf(category),
        processedForOf(category),
        sourcesOf(category),
        category.ports.length === 0
          ? "none"
          : category.ports.map((port) => `\`${port}\``).join(", "),
        retentionOf(category.retention),
        words.exemptions ?? "none",
        String(category.fields),
      ]),
    ),
    "",
    "## Automated decisions",
    "",
    ...(inventory.automatedDecisions.length === 0
      ? ["The app makes no decision about a person by automated means alone."]
      : table(
          [
            "Decision",
            "Categories",
            "Profiling",
            columns.decision,
            "Logic",
            "Significance",
            "Consequences",
            headings.decidedOn.column,
            "Measures",
          ],
          inventory.automatedDecisions.map((decision) => [
            decision.name,
            decision.categories.join(", "),
            decision.profiling ? "yes" : "no",
            printer.decision(decision.laws),
            decision.logic,
            decision.significance,
            decision.consequences,
            specialDecidedOn(decision, said) || "none",
            decision.measures ?? "none declared",
          ]),
        )),
    "",
    "## Where personal data is kept",
    "",
  ];
  if (inventory.holders.length === 0) {
    lines.push("No field is marked personal.");
  } else {
    lines.push(
      ...table(
        ["Holder", "Field", "Category", "Whose", "How", "Kept in"],
        inventory.holders.flatMap((holder) =>
          (holder.fields.length === 0 ? [null] : holder.fields).map((field) => [
            `${KINDS[holder.kind]} \`${holder.name}\``,
            field === null ? "(names the person only)" : `\`${field.name}\``,
            field === null ? "" : categoryOf(field),
            whose(holder),
            field === null ? "" : SEALING[field.sealing],
            `${holder.stores.map((store) => STORES[store]).join(", ")} (${placed(holder.database, holder.location, printer.store(holder.laws))})`,
          ]),
        ),
      ),
    );
  }
  lines.push("", "## Recipients", "");
  const [received, notChosen] = byChoice(inventory.recipients);
  if (printer.recipients !== null) lines.push(printer.recipients.statement, "");
  lines.push(
    ...grouped(received, printer).flatMap(({ heading, recipients }, index) => [
      ...(index === 0 ? [] : [""]),
      ...(heading === null ? [] : [`### ${heading}`, ""]),
      ...(recipients.length === 0
        ? [heading === null ? "No implementation chosen declares a recipient." : "None declared."]
        : recipientTable(recipients)),
    ]),
  );
  if (notChosen.length > 0) lines.push("", `${NOT_CHOSEN}:`, "", ...recipientTable(notChosen));
  lines.push(
    "",
    "## Kept by the runtime",
    "",
    ...table(
      ["Record", "Holds", "Kept", "Where"],
      inventory.records.map((record) => [
        record.name,
        holdsOf(record, (reasons) => printer.withheld(inventory.laws, reasons)),
        keptFor(record),
        placed(record.where, record.location, printer.store(record.laws)),
      ]),
    ),
    "",
    "## Keys",
    "",
    ...security(inventory).map((text) => `- ${text}`),
  );
  if (inventory.notPersonal.length > 0) {
    lines.push(
      "",
      "## Declared not personal",
      "",
      ...table(
        ["Holder", "Field"],
        inventory.notPersonal.map((field) => [
          `${KINDS[field.kind]} \`${field.name}\``,
          `\`${field.field}\``,
        ]),
      ),
    );
  }
  if (inventory.unmarked.length > 0) {
    lines.push(
      "",
      `## ${UNMARKED}`,
      "",
      "Fields that cannot hold text, moments of a process state, and those the findings name.",
      "",
      ...table(
        ["Holder", "Field"],
        inventory.unmarked.map((field) => [
          `${KINDS[field.kind]} \`${field.name}\``,
          `\`${field.field}\``,
        ]),
      ),
    );
  }
  lines.push("", "## Findings", "");
  const findings = findingsOf(inventory, law);
  if (findings.length === 0) {
    lines.push(printer.complete.sentence);
  } else {
    lines.push(...findings.map((finding) => `- ${finding.message}`));
  }
  return lines.join("\n");
};

/**
 * The record as a Markdown document, for whoever keeps the record of processing activities.
 */
export const formatInventoryMarkdown: FormatInventoryFunction = (
  inventory,
  printers = LAW_PRINTERS,
) => underEach(inventory, printers, formatMarkdownUnder);
