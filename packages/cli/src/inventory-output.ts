import {
  type CriminalOffenceData,
  type GdprSpecialCategories,
  type InventoryAutomatedDecision,
  type InventoryCategory,
  type InventoryField,
  type InventoryHolder,
  type InventoryHolderKind,
  type InventoryRecipient,
  type InventoryRecord,
  type InventoryRecordName,
  type InventorySealing,
  type InventoryStore,
  type PersonalDataInventory,
  type PersonalDataSource,
  SPECIAL_CATEGORY_CONDITIONS,
  type StoreTransfer,
} from "@bounda-dev/core";
import { formatTransfer } from "./transfer-output.ts";

export interface FormatInventoryFunction {
  (inventory: PersonalDataInventory): string;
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

// What the record holds, with what an export holds back of it, as its `withheld` says, and the
// article that asks for each reason.
const holdsOf = (record: InventoryRecord, { laws }: PersonalDataInventory): string => {
  const { holds } = RECORDS[record.name];
  if (record.withheld.length === 0) return holds;
  const fields = record.withheld.map(({ field }) => WITHHELD[field] ?? field).join(" and ");
  const articles = laws.gdpr.withheld
    .filter(({ reason }) => record.withheld.some((held) => held.reason === reason))
    .map(({ article }) => article)
    .join(", ");
  return `${holds}; an export holds its ${fields} back from each person when it is sealed under someone else too (article ${articles})`;
};

const whose = (holder: InventoryHolder): string => {
  if (holder.person !== null) return `the person in ${holder.person}`;
  return holder.kind === "process-state" ? "the instance's id" : "the aggregate's id";
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const basisOf = (basis: string | null): string => basis ?? "no basis declared";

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

const decisionOf = (decision: InventoryAutomatedDecision): string =>
  `${decision.profiling ? "profiling, " : ""}on ${decision.laws.gdpr.ground}, from ${decision.categories.join(", ")}`;

// The database, the jurisdiction it keeps its data in when it declares one, and the transfer
// when that is out of storage's.
const placed = (
  database: string,
  location: string | null,
  transfer: StoreTransfer | null,
): string =>
  `${location === null ? database : `${database}, in ${location}`}${transfer === null ? "" : `, ${formatTransfer(transfer, "provider")}`}`;

// A condition with its point of article 9(2), from (a) to (j) in the order the article gives them.
const conditionOf = ({ condition }: GdprSpecialCategories): string =>
  `${condition} (article 9(2)(${String.fromCharCode(97 + SPECIAL_CATEGORY_CONDITIONS.indexOf(condition))}))`;

const specialOf = (special: GdprSpecialCategories): string =>
  `${special.kinds.join(", ")}, on ${conditionOf(special)}`;

const criminalOf = ({ authority }: CriminalOffenceData): string =>
  `under ${authority} (article 10)`;

const processedForOf = ({ processedFor }: InventoryCategory): string =>
  processedFor.length === 0 ? "none" : processedFor.join(", ");

const exemptionsOf = ({ laws }: InventoryCategory): string =>
  laws.gdpr.erasureExemptions.length === 0
    ? "none"
    : laws.gdpr.erasureExemptions
        .map(({ exemption, article }) => `${exemption} (article ${article})`)
        .join(", ");

// What of the categories a decision decides on holds special categories of data, which article
// 22(4) restricts.
const specialDecidedOn = (
  decision: InventoryAutomatedDecision,
  inventory: PersonalDataInventory,
): string =>
  inventory.categories
    .flatMap(({ name, laws }) =>
      laws.gdpr.special === null || !decision.categories.includes(name)
        ? []
        : [`${name} (${specialOf(laws.gdpr.special)})`],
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

const recipientLine = (recipient: InventoryRecipient): string => {
  const { kind, transfer } = recipient.laws.gdpr;
  return `  ${recipient.port}.${recipient.implementation}  ${recipient.name}, ${kind} in ${recipient.country}${transfer === null ? "" : `, ${formatTransfer(transfer, "recipient")}`}: ${recipient.categories.join(", ")}`;
};

/**
 * The record as `bounda personal-data inventory` prints it in a terminal.
 */
export const formatInventory: FormatInventoryFunction = (inventory) => {
  const lines: string[] = ["Personal data inventory (GDPR article 30)", "", "Categories"];
  for (const category of inventory.categories) {
    const { basis, special, criminal, erasureExemptions } = category.laws.gdpr;
    lines.push(
      `  ${categoryNameOf(category)}  ${basisOf(basis)}  ${retentionOf(category.retention)}  ${plural(category.fields, "field")}`,
      `    holds: ${heldBy(category)}`,
      `    for: ${purposesOf(category)}`,
      `    from: ${sourcesOf(category)}`,
    );
    if (category.ports.length > 0) {
      lines.push(`    returned by: ${category.ports.join(", ")}`);
    }
    if (special !== null) {
      lines.push(`    special categories (article 9): ${specialOf(special)}`);
    }
    if (criminal !== null) {
      lines.push(`    criminal data: ${criminalOf(criminal)}`);
    }
    if (category.processedFor.length > 0) {
      lines.push(`    processed for: ${processedForOf(category)}`);
    }
    if (erasureExemptions.length > 0) {
      lines.push(`    kept past erasure: ${exemptionsOf(category)}`);
    }
  }
  lines.push("", "Automated decisions");
  if (inventory.automatedDecisions.length === 0) lines.push("  none declared");
  for (const decision of inventory.automatedDecisions) {
    const special = specialDecidedOn(decision, inventory);
    lines.push(
      `  ${decision.name}  ${decisionOf(decision)}`,
      `    logic: ${decision.logic}`,
      `    significance: ${decision.significance}`,
      `    consequences: ${decision.consequences}`,
      ...(special === "" ? [] : [`    special categories (article 22(4)): ${special}`]),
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
      `    kept in: ${holder.stores.map((store) => STORES[store]).join(", ")} (${placed(holder.database, holder.location, holder.laws.gdpr.transfer)})`,
    );
  }
  lines.push("", "Recipients");
  const [received, notChosen] = byChoice(inventory.recipients);
  if (received.length === 0) lines.push("  none declared");
  lines.push(...received.map(recipientLine));
  if (notChosen.length > 0) lines.push("", NOT_CHOSEN, ...notChosen.map(recipientLine));
  lines.push("", "Kept by the runtime");
  for (const record of inventory.records) {
    lines.push(
      `  ${record.name}  ${holdsOf(record, inventory)}; ${keptFor(record)} (${placed(record.where, record.location, record.laws.gdpr.transfer)})`,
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
  if (inventory.findings.length === 0) {
    lines.push("Complete: every field is classified");
  } else {
    lines.push("Findings");
    for (const finding of inventory.findings) lines.push(`  ${finding.message}`);
    lines.push(plural(inventory.findings.length, "finding"));
  }
  return lines.join("\n");
};

const cell = (text: string): string => text.replaceAll("|", "\\|");

const row = (cells: readonly string[]): string => `| ${cells.map(cell).join(" | ")} |`;

const table = (head: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  row(head),
  row(head.map(() => "---")),
  ...rows.map(row),
];

const recipientTable = (recipients: readonly InventoryRecipient[]): string[] =>
  table(
    ["Port", "Implementation", "Recipient", "Kind", "Country", "Transfer", "Categories"],
    recipients.map((recipient) => [
      `\`${recipient.port}\``,
      `\`${recipient.implementation}\``,
      recipient.name,
      recipient.laws.gdpr.kind,
      recipient.country,
      recipient.laws.gdpr.transfer === null
        ? "inside the EEA"
        : formatTransfer(recipient.laws.gdpr.transfer, "recipient"),
      recipient.categories.join(", "),
    ]),
  );

/**
 * The record as a Markdown document, for whoever keeps the record of processing activities.
 */
export const formatInventoryMarkdown: FormatInventoryFunction = (inventory) => {
  const lines: string[] = [
    "# Record of processing activities",
    "",
    "What the app's code and configuration say for article 30 of the GDPR. The controller, its representative and data protection officer, and the security measures outside the app are the controller's to add.",
    "",
    "## Categories of personal data",
    "",
    ...table(
      [
        "Category",
        "Holds",
        "Legal basis",
        "Special categories (article 9)",
        "Criminal data (article 10)",
        "Purposes",
        "Processed for",
        "Sources",
        "Returned by ports",
        "Time limit for erasure",
        "Kept past erasure (article 17(3))",
        "Fields",
      ],
      inventory.categories.map((category) => [
        categoryNameOf(category),
        heldBy(category),
        basisOf(category.laws.gdpr.basis),
        category.laws.gdpr.special === null ? "none" : specialOf(category.laws.gdpr.special),
        category.laws.gdpr.criminal === null ? "none" : criminalOf(category.laws.gdpr.criminal),
        purposesOf(category),
        processedForOf(category),
        sourcesOf(category),
        category.ports.length === 0
          ? "none"
          : category.ports.map((port) => `\`${port}\``).join(", "),
        retentionOf(category.retention),
        exemptionsOf(category),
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
            "Ground",
            "Logic",
            "Significance",
            "Consequences",
            "Special categories (article 22(4))",
            "Measures",
          ],
          inventory.automatedDecisions.map((decision) => [
            decision.name,
            decision.categories.join(", "),
            decision.profiling ? "yes" : "no",
            decision.laws.gdpr.ground,
            decision.logic,
            decision.significance,
            decision.consequences,
            specialDecidedOn(decision, inventory) || "none",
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
            `${holder.stores.map((store) => STORES[store]).join(", ")} (${placed(holder.database, holder.location, holder.laws.gdpr.transfer)})`,
          ]),
        ),
      ),
    );
  }
  lines.push("", "## Recipients", "");
  const [received, notChosen] = byChoice(inventory.recipients);
  lines.push(
    ...(received.length === 0
      ? ["No implementation chosen declares a recipient."]
      : recipientTable(received)),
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
        holdsOf(record, inventory),
        keptFor(record),
        placed(record.where, record.location, record.laws.gdpr.transfer),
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
  if (inventory.findings.length === 0) {
    lines.push("None: every field is classified.");
  } else {
    lines.push(...inventory.findings.map((finding) => `- ${finding.message}`));
  }
  return lines.join("\n");
};
