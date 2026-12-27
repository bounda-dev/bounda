import { PARTIAL_ADEQUACY, type PersonalDataInventory } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { secondPrinter, underTwo } from "./fixtures/two-laws.ts";
import { formatInventory, formatInventoryMarkdown } from "./inventory-output.ts";
import { gdprPrinter, type LawPrinters } from "./law-output.ts";

const TEXT_HELD = [
  { field: "errorMessage", reason: "rights-of-others" },
  { field: "errorStack", reason: "rights-of-others" },
] as const;
const ANSWER_HELD = [
  { field: "idempotencyKey", reason: "rights-of-others" },
  { field: "outcome", reason: "rights-of-others" },
] as const;

const inventory: PersonalDataInventory = {
  version: 4,
  laws: {
    gdpr: { article: "30", withheld: [{ reason: "rights-of-others", article: "15(4)" }] },
  },
  categories: [
    {
      retired: false,
      name: "default",
      laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } },
      purposes: [],
      processedFor: [],
      holds: null,
      sources: [],
      ports: [],
      retention: null,
      fields: 1,
    },
    {
      retired: false,
      name: "contact",
      laws: { gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] } },
      purposes: ["Send the newsletter", "Answer | questions"],
      processedFor: ["direct-marketing"],
      holds: ["identifiers"],
      sources: [
        "data-subject",
        "derived",
        { kind: "third-party", name: "A broker" },
        { kind: "public", name: "The register" },
      ],
      ports: ["customer.crm", "customers.lookup"],
      retention: "730d",
      fields: 1,
    },
    {
      retired: false,
      name: "care",
      laws: {
        gdpr: {
          basis: "contract",
          special: { kinds: ["health", "genetic"], condition: "explicit-consent" },
          criminal: null,
          erasureExemptions: [],
        },
      },
      purposes: ["Treat them"],
      processedFor: [],
      holds: ["health", "purchases", "genetic"],
      sources: ["data-subject"],
      ports: [],
      retention: "1y",
      fields: 0,
    },
    {
      retired: false,
      name: "record",
      laws: {
        gdpr: {
          basis: "public-task",
          special: { kinds: ["biometric"], condition: "archiving-research-or-statistics" },
          criminal: { authority: "official-authority" },
          erasureExemptions: [
            { exemption: "public-task", article: "17(3)(b)" },
            { exemption: "archiving-research-or-statistics", article: "17(3)(d)" },
          ],
        },
      },
      purposes: ["Vet them"],
      processedFor: ["statistics", "archiving-in-the-public-interest"],
      holds: ["biometric", "criminal-records"],
      sources: ["data-subject"],
      ports: [],
      retention: "6y",
      fields: 0,
    },
    {
      retired: true,
      name: "points",
      laws: { gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] } },
      purposes: ["Reward earlier orders"],
      processedFor: [],
      holds: [],
      sources: ["data-subject"],
      ports: [],
      retention: "1y",
      fields: 0,
    },
  ],
  automatedDecisions: [
    {
      name: "scoring",
      categories: ["contact", "default"],
      logic: "A score of their answers",
      significance: "Whether they get the newsletter",
      consequences: "No newsletter",
      profiling: true,
      laws: { gdpr: { ground: "explicit-consent" } },
    },
    {
      name: "vetting",
      categories: ["default"],
      logic: "A list the law names",
      significance: "Whether they may sign up",
      consequences: "No account",
      profiling: false,
      laws: { gdpr: { ground: "law" } },
    },
    {
      name: "triage",
      categories: ["contact", "care", "record"],
      logic: "A score of their symptoms",
      significance: "How soon they are seen",
      consequences: "A later appointment",
      profiling: true,
      laws: { gdpr: { ground: "explicit-consent" } },
      measures: "A nurse | reviews it",
    },
  ],
  holders: [
    {
      kind: "process-state",
      laws: { gdpr: { transfer: null } },
      name: "order.lifecycle",
      person: null,
      fields: [{ name: "note", category: "default", isNot: [], sealing: "sealed" }],
      stores: ["event-store"],
      database: "cloudflare",
      location: "eu",
    },
    {
      kind: "command",
      laws: { gdpr: { transfer: null } },
      name: "order.remind",
      person: "customerId",
      fields: [],
      stores: ["scheduled-commands", "dead-letters"],
      database: "cloudflare",
      location: "eu",
    },
    {
      kind: "read-model",
      laws: {
        gdpr: {
          transfer: {
            safeguard: "data-privacy-framework",
            article: "45",
            regime: "US",
            partialAdequacy: PARTIAL_ADEQUACY.US,
          },
        },
      },
      name: "customers",
      person: "customerId",
      fields: [
        { name: "email", category: "contact", isNot: [], sealing: "sealed-indexed" },
        { name: "name", category: "default", isNot: ["health", "health-ids"], sealing: "clear" },
      ],
      stores: ["read-model"],
      database: "postgresql",
      location: "fedramp",
    },
  ],
  recipients: [
    {
      port: "customer.mailer",
      implementation: "mail-co",
      chosen: true,
      name: "Mail | Co",
      laws: {
        gdpr: {
          kind: "processor",
          transfer: {
            safeguard: "data-privacy-framework",
            article: "45",
            regime: "US",
            partialAdequacy: PARTIAL_ADEQUACY.US,
          },
        },
      },
      country: "US",
      categories: ["contact"],
    },
    {
      port: "customer.crm",
      implementation: "crm",
      chosen: true,
      name: "CRM",
      laws: { gdpr: { kind: "joint-controller", transfer: null } },
      country: "DE",
      categories: ["contact", "default"],
    },
    {
      port: "customer.crm",
      implementation: "crm-us",
      chosen: false,
      name: "CRM US",
      laws: { gdpr: { kind: "processor", transfer: null } },
      country: "FR",
      categories: ["contact", "default"],
    },
  ],
  records: [
    {
      name: "personal-keys",
      where: "cloudflare",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
    {
      name: "remembered-answers",
      where: "cloudflare",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: "1d",
      withheld: ANSWER_HELD,
    },
    {
      name: "dead-letters",
      where: "cloudflare",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: "30d",
      withheld: TEXT_HELD,
    },
    {
      name: "subscriber-failures",
      where: "cloudflare",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: "30d",
      withheld: TEXT_HELD,
    },
    {
      name: "master-key",
      where: "key-wrapper",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
    {
      name: "tenant-keys",
      where: "tenant-keys",
      location: "ch",
      laws: {
        gdpr: {
          transfer: { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
        },
      },
      keptFor: null,
      withheld: [],
    },
    {
      name: "tenant-keys",
      where: "former-tenant-keys",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
    {
      name: "forget-ledger",
      where: "forget-ledger",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: "400d",
      withheld: [],
    },
    {
      name: "forget-ledger",
      where: "former-forget-ledgers",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: "400d",
      withheld: [],
    },
    {
      name: "forget-ledger",
      where: "former-forget-ledgers",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
    {
      name: "access-log",
      where: "bounda.audit.ts",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
    {
      name: "host-log",
      where: "bounda.audit.ts",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
  ],
  notPersonal: [{ kind: "event", name: "order.OrderPlaced", field: "sku" }],
  unmarked: [
    { kind: "event", name: "order.OrderPlaced", field: "quantity" },
    { kind: "read-model", name: "customers", field: "total" },
  ],
  security: { masterKey: true, tenantKeys: true, forgetLedger: true },
  findings: [
    {
      kind: "no-basis",
      holder: null,
      field: null,
      message: "2 fields have no basis",
      askedBy: ["gdpr"],
    },
  ],
};

const empty: PersonalDataInventory = {
  version: 4,
  laws: {
    gdpr: { article: "30", withheld: [{ reason: "rights-of-others", article: "15(4)" }] },
  },
  categories: [
    {
      retired: false,
      name: "default",
      laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } },
      purposes: [],
      processedFor: [],
      holds: null,
      sources: [],
      ports: [],
      retention: "2y",
      fields: 0,
    },
  ],
  automatedDecisions: [],
  holders: [],
  recipients: [],
  records: [
    {
      name: "dead-letters",
      where: "memory",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    },
  ],
  notPersonal: [],
  unmarked: [],
  security: { masterKey: false, tenantKeys: false, forgetLedger: false },
  findings: [],
};

describe("formatInventory", () => {
  it("prints every section of the record", () => {
    expect(formatInventory(inventory)).toBe(
      [
        "Personal data inventory (GDPR article 30)",
        "",
        "Categories",
        "  default  no basis declared  kept until forgotten  1 field",
        "    holds: not declared",
        "    for: no purpose declared",
        "    from: no source declared",
        "  contact  consent  forgotten 730d after last activity  1 field",
        "    holds: identifiers",
        "    for: Send the newsletter; Answer | questions",
        "    from: the person, derived by the app, A broker (third party), The register (public source)",
        "    returned by: customer.crm, customers.lookup",
        "    processed for: direct-marketing",
        "  care  contract  forgotten 1y after last activity  0 fields",
        "    holds: health, purchases, genetic",
        "    for: Treat them",
        "    from: the person",
        "    special categories (article 9): health, genetic, on explicit-consent (article 9(2)(a))",
        "  record  public-task  forgotten 6y after last activity  0 fields",
        "    holds: biometric, criminal-records",
        "    for: Vet them",
        "    from: the person",
        "    special categories (article 9): biometric, on archiving-research-or-statistics (article 9(2)(j))",
        "    criminal data: under official-authority (article 10)",
        "    processed for: statistics, archiving-in-the-public-interest",
        "    kept past erasure: public-task (article 17(3)(b)), archiving-research-or-statistics (article 17(3)(d))",
        "  points (retired)  consent  forgotten 1y after last activity  0 fields",
        "    holds: none of the kinds Bounda names",
        "    for: Reward earlier orders",
        "    from: the person",
        "",
        "Automated decisions",
        "  scoring  profiling, on explicit-consent, from contact, default",
        "    logic: A score of their answers",
        "    significance: Whether they get the newsletter",
        "    consequences: No newsletter",
        "  vetting  on law, from default",
        "    logic: A list the law names",
        "    significance: Whether they may sign up",
        "    consequences: No account",
        "  triage  profiling, on explicit-consent, from contact, care, record",
        "    logic: A score of their symptoms",
        "    significance: How soon they are seen",
        "    consequences: A later appointment",
        "    special categories (article 22(4)): care (health, genetic, on explicit-consent (article 9(2)(a))); record (biometric, on archiving-research-or-statistics (article 9(2)(j)))",
        "    measures: A nurse | reviews it",
        "",
        "Personal data",
        "  process state order.lifecycle, of the instance's id",
        "    note  default  sealed under the person's key",
        "    kept in: event store (cloudflare, in eu)",
        "  command order.remind, of the person in customerId",
        "    kept in: scheduled commands, dead letters (cloudflare, in eu)",
        "  read model customers, of the person in customerId",
        "    email  contact  sealed under the person's key, found by a blind index",
        "    name  default, no health nor health-ids  in the clear, forgotten by the read model's projection",
        "    kept in: read-model table (postgresql, in fedramp, transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: verify the provider keeping it is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material)",
        "",
        "Recipients",
        "  customer.mailer.mail-co  Mail | Co, processor in US, transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: verify the recipient is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material: contact",
        "  customer.crm.crm  CRM, joint-controller in DE: contact, default",
        "",
        "Declared by implementations the configuration does not choose",
        "  customer.crm.crm-us  CRM US, processor in FR: contact, default",
        "",
        "Kept by the runtime",
        "  personal-keys  a key per person and category, wrapped under the tenant's key; until the category is forgotten (cloudflare, in eu)",
        "  remembered-answers  the answer of each command dispatched with an idempotency key, sealed under its persons; an export holds its idempotency key and answer back from each person when it is sealed under someone else too (article 15(4)); 1d, or until erased by a forgetting (cloudflare, in eu)",
        "  dead-letters  the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)); retried or discarded letters for 30d, longer while a person they hold data of is restricted and that data still opens, failed ones until resolved; unreadable once their person is forgotten (cloudflare, in eu)",
        "  subscriber-failures  the error text of each subscriber's last failure, sealed under the person its event names and everyone whose data its delivery read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)); until the subscriber's next failure replaces it, or for 30d once the subscriber got past it or the app stopped running it, longer while a person its text is sealed under is restricted and it still opens; unreadable once their person is forgotten (cloudflare, in eu)",
        "  master-key  the master key, which every tenant's key is wrapped under, outside the database; until rotated out, and for as long as a backup of the tenant keys needs it (key-wrapper, in eu)",
        "  tenant-keys  the tenant's key, wrapped under the master key, which every personal key is wrapped under, outside the database; until the tenant is forgotten (tenant-keys, in ch, transferred to CH under adequacy (article 45))",
        "  tenant-keys  the tenant's key, wrapped under the master key, which every personal key is wrapped under, outside the database; a copy, until removed with bounda tenant-key remove-stale or by the tenant's forgetting (former-tenant-keys, in eu)",
        "  forget-ledger  each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database; 400d, or until the tenant is forgotten and every recipient of its data told (forget-ledger)",
        "  forget-ledger  each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database; the entries written before the move, pruned past 400d with bounda forget-ledger prune --all-tenants, until the tenant is forgotten and every recipient of its data told (former-forget-ledgers)",
        "  forget-ledger  each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database; the entries written before the move, until the tenant is forgotten and every recipient of its data told (former-forget-ledgers, in eu)",
        "  access-log  every access to personal data, by ids, handed to bounda.audit.ts; as the app keeps it (bounda.audit.ts)",
        "  host-log  every request refused before the app served it, by tenant, reason and actor id, handed to bounda.audit.ts; as the app keeps it (bounda.audit.ts)",
        "",
        "Keys",
        "  master key: named by the configuration",
        "  tenant key store: apart from the database",
        "  forget ledger: a restored backup forgets again",
        "",
        "Declared not personal",
        "  event order.OrderPlaced: sku",
        "",
        "Not marked",
        "  event order.OrderPlaced: quantity",
        "  read model customers: total",
        "",
        "Findings",
        "  2 fields have no basis",
        "1 finding",
      ].join("\n"),
    );
  });

  it("names each article what an export holds back of a record rests on, once", () => {
    const record = {
      name: "dead-letters",
      where: "memory",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [
        { field: "errorMessage", reason: "rights-of-others" },
        { field: "errorStack", reason: "rights-of-others" },
        { field: "trace", reason: "rights-of-others" },
      ],
    } as const;
    const laws = {
      gdpr: {
        article: "30",
        withheld: [
          { reason: "rights-of-others", article: "15(4)" },
          { reason: "rights-of-others", article: "23(1)(i)" },
        ],
      },
    } as const;
    expect(formatInventory({ ...empty, laws, records: [record] })).toContain(
      "an export holds its error message and stack and trace back from each person when it is sealed under someone else too (article 15(4), 23(1)(i))",
    );
  });

  it("lists the special data a decision decides on in the order of the categories, not of the decision", () => {
    const automatedDecisions = inventory.automatedDecisions.map((decision) =>
      decision.name === "triage"
        ? { ...decision, categories: ["record", "care"] as const }
        : decision,
    );
    expect(formatInventory({ ...inventory, automatedDecisions })).toContain(
      "    special categories (article 22(4)): care (health, genetic, on explicit-consent (article 9(2)(a))); record (biometric, on archiving-research-or-statistics (article 9(2)(j)))",
    );
  });

  it("says when nothing is marked, declared or found", () => {
    expect(formatInventory(empty)).toBe(
      [
        "Personal data inventory (GDPR article 30)",
        "",
        "Categories",
        "  default  no basis declared  forgotten 2y after last activity  0 fields",
        "    holds: not declared",
        "    for: no purpose declared",
        "    from: no source declared",
        "",
        "Automated decisions",
        "  none declared",
        "",
        "Personal data",
        "  none marked",
        "",
        "Recipients",
        "  none declared",
        "",
        "Kept by the runtime",
        "  dead-letters  the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; for good once retried or discarded, unreadable once their person is forgotten (memory)",
        "",
        "Keys",
        "  master key: none named",
        "  tenant key store: none named",
        "  forget ledger: none: a restored backup brings back whom it forgot after the copy",
        "",
        "Complete: every field is classified",
      ].join("\n"),
    );
    // A record no setting bounds, as one from a core before the failures' retention.
    expect(
      formatInventory({
        ...empty,
        records: [
          {
            name: "subscriber-failures",
            where: "memory",
            location: null,
            laws: { gdpr: { transfer: null } },
            keptFor: null,
            withheld: TEXT_HELD,
          },
        ],
      }),
    ).toContain(
      "until the subscriber's next failure replaces it, unreadable once their person is forgotten (memory)",
    );
    // A record bounded by a setting no wording of its own is written for.
    expect(
      formatInventory({
        ...empty,
        records: [
          {
            name: "personal-keys",
            where: "memory",
            location: null,
            laws: { gdpr: { transfer: null } },
            keptFor: "1d",
            withheld: [],
          },
        ],
      }),
    ).toContain("; 1d (memory)");
    // A ledger without keepFor: kept until its tenant is forgotten and told.
    expect(
      formatInventory({
        ...empty,
        records: [
          {
            name: "forget-ledger",
            where: "forget-ledger",
            location: null,
            laws: { gdpr: { transfer: null } },
            keptFor: null,
            withheld: [],
          },
        ],
      }),
    ).toContain(
      "outside the database; until the tenant is forgotten and every recipient of its data told (forget-ledger)",
    );
  });
});

describe("formatInventoryMarkdown", () => {
  it("writes the record as tables, escaping what would break a cell", () => {
    expect(formatInventoryMarkdown(inventory)).toBe(
      [
        "# Record of processing activities",
        "",
        "What the app's code and configuration say for article 30 of the GDPR. The controller, its representative and data protection officer, and the security measures outside the app are the controller's to add.",
        "",
        "## Categories of personal data",
        "",
        "| Category | Holds | Legal basis | Special categories (article 9) | Criminal data (article 10) | Purposes | Processed for | Sources | Returned by ports | Time limit for erasure | Kept past erasure (article 17(3)) | Fields |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| default | not declared | no basis declared | none | none | no purpose declared | none | no source declared | none | kept until forgotten | none | 1 |",
        "| contact | identifiers | consent | none | none | Send the newsletter; Answer \\| questions | direct-marketing | the person, derived by the app, A broker (third party), The register (public source) | `customer.crm`, `customers.lookup` | forgotten 730d after last activity | none | 1 |",
        "| care | health, purchases, genetic | contract | health, genetic, on explicit-consent (article 9(2)(a)) | none | Treat them | none | the person | none | forgotten 1y after last activity | none | 0 |",
        "| record | biometric, criminal-records | public-task | biometric, on archiving-research-or-statistics (article 9(2)(j)) | under official-authority (article 10) | Vet them | statistics, archiving-in-the-public-interest | the person | none | forgotten 6y after last activity | public-task (article 17(3)(b)), archiving-research-or-statistics (article 17(3)(d)) | 0 |",
        "| points (retired) | none of the kinds Bounda names | consent | none | none | Reward earlier orders | none | the person | none | forgotten 1y after last activity | none | 0 |",
        "",
        "## Automated decisions",
        "",
        "| Decision | Categories | Profiling | Ground | Logic | Significance | Consequences | Special categories (article 22(4)) | Measures |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| scoring | contact, default | yes | explicit-consent | A score of their answers | Whether they get the newsletter | No newsletter | none | none declared |",
        "| vetting | default | no | law | A list the law names | Whether they may sign up | No account | none | none declared |",
        "| triage | contact, care, record | yes | explicit-consent | A score of their symptoms | How soon they are seen | A later appointment | care (health, genetic, on explicit-consent (article 9(2)(a))); record (biometric, on archiving-research-or-statistics (article 9(2)(j))) | A nurse \\| reviews it |",
        "",
        "## Where personal data is kept",
        "",
        "| Holder | Field | Category | Whose | How | Kept in |",
        "| --- | --- | --- | --- | --- | --- |",
        "| process state `order.lifecycle` | `note` | default | the instance's id | sealed under the person's key | event store (cloudflare, in eu) |",
        "| command `order.remind` | (names the person only) |  | the person in customerId |  | scheduled commands, dead letters (cloudflare, in eu) |",
        "| read model `customers` | `email` | contact | the person in customerId | sealed under the person's key, found by a blind index | read-model table (postgresql, in fedramp, transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: verify the provider keeping it is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material) |",
        "| read model `customers` | `name` | default, no health nor health-ids | the person in customerId | in the clear, forgotten by the read model's projection | read-model table (postgresql, in fedramp, transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: verify the provider keeping it is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material) |",
        "",
        "## Recipients",
        "",
        "| Port | Implementation | Recipient | Kind | Country | Transfer | Categories |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| `customer.mailer` | `mail-co` | Mail \\| Co | processor | US | transferred to US under data-privacy-framework (article 45), on Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: verify the recipient is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material | contact |",
        "| `customer.crm` | `crm` | CRM | joint-controller | DE | inside the EEA | contact, default |",
        "",
        "Declared by implementations the configuration does not choose:",
        "",
        "| Port | Implementation | Recipient | Kind | Country | Transfer | Categories |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| `customer.crm` | `crm-us` | CRM US | processor | FR | inside the EEA | contact, default |",
        "",
        "## Kept by the runtime",
        "",
        "| Record | Holds | Kept | Where |",
        "| --- | --- | --- | --- |",
        "| personal-keys | a key per person and category, wrapped under the tenant's key | until the category is forgotten | cloudflare, in eu |",
        "| remembered-answers | the answer of each command dispatched with an idempotency key, sealed under its persons; an export holds its idempotency key and answer back from each person when it is sealed under someone else too (article 15(4)) | 1d, or until erased by a forgetting | cloudflare, in eu |",
        "| dead-letters | the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)) | retried or discarded letters for 30d, longer while a person they hold data of is restricted and that data still opens, failed ones until resolved; unreadable once their person is forgotten | cloudflare, in eu |",
        "| subscriber-failures | the error text of each subscriber's last failure, sealed under the person its event names and everyone whose data its delivery read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)) | until the subscriber's next failure replaces it, or for 30d once the subscriber got past it or the app stopped running it, longer while a person its text is sealed under is restricted and it still opens; unreadable once their person is forgotten | cloudflare, in eu |",
        "| master-key | the master key, which every tenant's key is wrapped under, outside the database | until rotated out, and for as long as a backup of the tenant keys needs it | key-wrapper, in eu |",
        "| tenant-keys | the tenant's key, wrapped under the master key, which every personal key is wrapped under, outside the database | until the tenant is forgotten | tenant-keys, in ch, transferred to CH under adequacy (article 45) |",
        "| tenant-keys | the tenant's key, wrapped under the master key, which every personal key is wrapped under, outside the database | a copy, until removed with bounda tenant-key remove-stale or by the tenant's forgetting | former-tenant-keys, in eu |",
        "| forget-ledger | each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database | 400d, or until the tenant is forgotten and every recipient of its data told | forget-ledger |",
        "| forget-ledger | each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database | the entries written before the move, pruned past 400d with bounda forget-ledger prune --all-tenants, until the tenant is forgotten and every recipient of its data told | former-forget-ledgers |",
        "| forget-ledger | each forgetting's person, categories and reason, and each change of restrictions, redaction and disclosure with its ids and names, the recipient's included, outside the database | the entries written before the move, until the tenant is forgotten and every recipient of its data told | former-forget-ledgers, in eu |",
        "| access-log | every access to personal data, by ids, handed to bounda.audit.ts | as the app keeps it | bounda.audit.ts |",
        "| host-log | every request refused before the app served it, by tenant, reason and actor id, handed to bounda.audit.ts | as the app keeps it | bounda.audit.ts |",
        "",
        "## Keys",
        "",
        "- master key: named by the configuration",
        "- tenant key store: apart from the database",
        "- forget ledger: a restored backup forgets again",
        "",
        "## Declared not personal",
        "",
        "| Holder | Field |",
        "| --- | --- |",
        "| event `order.OrderPlaced` | `sku` |",
        "",
        "## Not marked",
        "",
        "Fields that cannot hold text, moments of a process state, and those the findings name.",
        "",
        "| Holder | Field |",
        "| --- | --- |",
        "| event `order.OrderPlaced` | `quantity` |",
        "| read model `customers` | `total` |",
        "",
        "## Findings",
        "",
        "- 2 fields have no basis",
      ].join("\n"),
    );
  });

  it("says when nothing is marked, declared or found", () => {
    expect(formatInventoryMarkdown(empty)).toBe(
      [
        "# Record of processing activities",
        "",
        "What the app's code and configuration say for article 30 of the GDPR. The controller, its representative and data protection officer, and the security measures outside the app are the controller's to add.",
        "",
        "## Categories of personal data",
        "",
        "| Category | Holds | Legal basis | Special categories (article 9) | Criminal data (article 10) | Purposes | Processed for | Sources | Returned by ports | Time limit for erasure | Kept past erasure (article 17(3)) | Fields |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| default | not declared | no basis declared | none | none | no purpose declared | none | no source declared | none | forgotten 2y after last activity | none | 0 |",
        "",
        "## Automated decisions",
        "",
        "The app makes no decision about a person by automated means alone.",
        "",
        "## Where personal data is kept",
        "",
        "No field is marked personal.",
        "",
        "## Recipients",
        "",
        "No implementation chosen declares a recipient.",
        "",
        "## Kept by the runtime",
        "",
        "| Record | Holds | Kept | Where |",
        "| --- | --- | --- | --- |",
        "| dead-letters | the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read | for good once retried or discarded, unreadable once their person is forgotten | memory |",
        "",
        "## Keys",
        "",
        "- master key: none named",
        "- tenant key store: none named",
        "- forget ledger: none: a restored backup brings back whom it forgot after the copy",
        "",
        "## Findings",
        "",
        "None: every field is classified.",
      ].join("\n"),
    );
  });
});

const printers = { gdpr: gdprPrinter, second: secondPrinter } as unknown as LawPrinters;

describe("the record of an app under two laws", () => {
  it("prints one whole record per law, in the order the app declares them", () => {
    expect(formatInventory(underTwo, printers)).toBe(
      [
        "Personal data inventory (GDPR article 30)",
        "",
        "Categories",
        "  care  contract  kept until forgotten  1 field",
        "    holds: health",
        "    for: Treat them",
        "    from: the person",
        "    special categories (article 9): health, on explicit-consent (article 9(2)(a))",
        "    kept past erasure: legal-claims (article 17(3)(e))",
        "  history  legal-obligation  forgotten 6y after last activity  0 fields",
        "    holds: health",
        "    for: Keep their history",
        "    from: derived by the app",
        "    criminal data: under The Records Act (article 10)",
        "",
        "Automated decisions",
        "  triage  on explicit-consent, from care, history",
        "    logic: A score of their symptoms",
        "    significance: How soon they are seen",
        "    consequences: A later appointment",
        "    special categories (article 22(4)): care (health, on explicit-consent (article 9(2)(a)))",
        "",
        "Personal data",
        "  event patient.Admitted, of the person in patientId",
        "    symptoms  care  sealed under the person's key",
        "    kept in: event store (postgresql, in us, transferred to US under standard-contractual-clauses (article 46(2)(c)))",
        "",
        "Recipients",
        "  patient.lab.lab-co  Lab Co, processor in FR: care",
        "  patient.post.post-co  Post Co, processor in US, transferred to US under standard-contractual-clauses (article 46(2)(c)): care",
        "",
        "Kept by the runtime",
        "  dead-letters  the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)); for good once retried or discarded, unreadable once their person is forgotten (postgresql, in us, transferred to US under standard-contractual-clauses (article 46(2)(c)))",
        "",
        "Keys",
        "  master key: named by the configuration",
        "  tenant key store: apart from the database",
        "  forget ledger: a restored backup forgets again",
        "",
        "Findings",
        "  errors are logged",
        "1 finding",
        "",
        "Personal data inventory (Second act section 5)",
        "",
        "Categories",
        "  care  no ground  kept until forgotten  1 field",
        "    holds: health",
        "    for: Treat them",
        "    from: the person",
        "    convictions: convictions, under The Care Act",
        "  history  duty  forgotten 6y after last activity  0 fields",
        "    holds: health",
        "    for: Keep their history",
        "    from: derived by the app",
        "    sensitive data: sensitive: health",
        "    retained: archiving",
        "",
        "Automated decisions",
        "  triage  on the ground contract, from care, history",
        "    logic: A score of their symptoms",
        "    significance: How soon they are seen",
        "    consequences: A later appointment",
        "    decides on sensitive data: history (sensitive: health)",
        "",
        "Personal data",
        "  event patient.Admitted, of the person in patientId",
        "    symptoms  care  sealed under the person's key",
        "    kept in: event store (postgresql, in us)",
        "",
        "Recipients",
        "  patient.lab.lab-co  Lab Co, a third-party in FR, sent abroad under standard-contractual-clauses: care",
        "  patient.post.post-co  Post Co, a processor in US: care",
        "",
        "Kept by the runtime",
        "  dead-letters  the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (section 9, for rights-of-others); for good once retried or discarded, unreadable once their person is forgotten (postgresql, in us)",
        "",
        "Keys",
        "  master key: named by the configuration",
        "  tenant key store: apart from the database",
        "  forget ledger: a restored backup forgets again",
        "",
        "Findings",
        "  care has no ground",
        "  errors are logged",
        "2 findings",
      ].join("\n"),
    );
  });

  it("writes one whole document per law", () => {
    expect(formatInventoryMarkdown(underTwo, printers)).toBe(
      [
        "# Record of processing activities (GDPR article 30)",
        "",
        "What the app's code and configuration say for article 30 of the GDPR. The controller, its representative and data protection officer, and the security measures outside the app are the controller's to add.",
        "",
        "## Categories of personal data",
        "",
        "| Category | Holds | Legal basis | Special categories (article 9) | Criminal data (article 10) | Purposes | Processed for | Sources | Returned by ports | Time limit for erasure | Kept past erasure (article 17(3)) | Fields |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| care | health | contract | health, on explicit-consent (article 9(2)(a)) | none | Treat them | none | the person | none | kept until forgotten | legal-claims (article 17(3)(e)) | 1 |",
        "| history | health | legal-obligation | none | under The Records Act (article 10) | Keep their history | none | derived by the app | none | forgotten 6y after last activity | none | 0 |",
        "",
        "## Automated decisions",
        "",
        "| Decision | Categories | Profiling | Ground | Logic | Significance | Consequences | Special categories (article 22(4)) | Measures |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| triage | care, history | no | explicit-consent | A score of their symptoms | How soon they are seen | A later appointment | care (health, on explicit-consent (article 9(2)(a))) | none declared |",
        "",
        "## Where personal data is kept",
        "",
        "| Holder | Field | Category | Whose | How | Kept in |",
        "| --- | --- | --- | --- | --- | --- |",
        "| event `patient.Admitted` | `symptoms` | care | the person in patientId | sealed under the person's key | event store (postgresql, in us, transferred to US under standard-contractual-clauses (article 46(2)(c))) |",
        "",
        "## Recipients",
        "",
        "| Port | Implementation | Recipient | Kind | Country | Transfer | Categories |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| `patient.lab` | `lab-co` | Lab Co | processor | FR | inside the EEA | care |",
        "| `patient.post` | `post-co` | Post Co | processor | US | transferred to US under standard-contractual-clauses (article 46(2)(c)) | care |",
        "",
        "## Kept by the runtime",
        "",
        "| Record | Holds | Kept | Where |",
        "| --- | --- | --- | --- |",
        "| dead-letters | the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (article 15(4)) | for good once retried or discarded, unreadable once their person is forgotten | postgresql, in us, transferred to US under standard-contractual-clauses (article 46(2)(c)) |",
        "",
        "## Keys",
        "",
        "- master key: named by the configuration",
        "- tenant key store: apart from the database",
        "- forget ledger: a restored backup forgets again",
        "",
        "## Findings",
        "",
        "- errors are logged",
        "",
        "# Register of processing (Second act section 5)",
        "",
        "What the app says for section 5 of the Second act. Its officer adds the rest.",
        "",
        "## Categories of personal data",
        "",
        "| Category | Holds | Ground | Sensitive data | Convictions | Purposes | Processed for | Sources | Returned by ports | Kept for | Retained | Fields |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| care | health | no ground | none | convictions, under The Care Act | Treat them | none | the person | none | kept until forgotten | none | 1 |",
        "| history | health | duty | sensitive: health | none | Keep their history | none | derived by the app | none | forgotten 6y after last activity | archiving | 0 |",
        "",
        "## Automated decisions",
        "",
        "| Decision | Categories | Profiling | Ground | Logic | Significance | Consequences | Decides on sensitive data | Measures |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        "| triage | care, history | no | the ground contract | A score of their symptoms | How soon they are seen | A later appointment | history (sensitive: health) | none declared |",
        "",
        "## Where personal data is kept",
        "",
        "| Holder | Field | Category | Whose | How | Kept in |",
        "| --- | --- | --- | --- | --- | --- |",
        "| event `patient.Admitted` | `symptoms` | care | the person in patientId | sealed under the person's key | event store (postgresql, in us) |",
        "",
        "## Recipients",
        "",
        "| Port | Implementation | Recipient | Kind | Country | Transfer | Categories |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| `patient.lab` | `lab-co` | Lab Co | a third-party | FR | sent abroad under standard-contractual-clauses | care |",
        "| `patient.post` | `post-co` | Post Co | a processor | US | at home | care |",
        "",
        "## Kept by the runtime",
        "",
        "| Record | Holds | Kept | Where |",
        "| --- | --- | --- | --- |",
        "| dead-letters | the payload of each command that gave up, and the error text of failed work, sealed under the persons it names and everyone whose data the work read; an export holds its error message and stack back from each person when it is sealed under someone else too (section 9, for rights-of-others) | for good once retried or discarded, unreadable once their person is forgotten | postgresql, in us |",
        "",
        "## Keys",
        "",
        "- master key: named by the configuration",
        "- tenant key store: apart from the database",
        "- forget ledger: a restored backup forgets again",
        "",
        "## Findings",
        "",
        "- care has no ground",
        "- errors are logged",
      ].join("\n"),
    );
  });

  it("draws the record of the one law it was asked for, whose document needs no law in its heading", () => {
    const { gdpr, second } = underTwo.laws as unknown as Readonly<Record<string, object>>;
    const one = formatInventory({ ...underTwo, laws: { gdpr } as never }, printers);
    expect(one.startsWith("Personal data inventory (GDPR article 30)\n")).toBe(true);
    expect(one).not.toContain("Second act");
    const alone = (laws: object) =>
      formatInventoryMarkdown({ ...underTwo, laws: laws as never }, printers).split("\n")[0];
    expect(alone({ gdpr })).toBe("# Record of processing activities");
    expect(alone({ second })).toBe("# Register of processing");
  });

  it("says every field is classified under a law that asks it alone, and that law's own words under another", () => {
    const unmarked = [{ kind: "event", name: "patient.Admitted", field: "notes" }];
    const unclassified = {
      kind: "unclassified",
      holder: "patient.Admitted",
      field: "notes",
      message: "patient.Admitted: field notes is not classified",
      askedBy: ["gdpr"],
    };
    // The second law does not ask whether a field is classified: its record has no finding, and one
    // field is not.
    const open = {
      ...underTwo,
      unmarked,
      findings: [unclassified],
    } as unknown as PersonalDataInventory;
    const [terminal, , after] = formatInventory(open, printers).split(
      /^(Personal data inventory \(Second act section 5\))$/m,
    );
    expect(terminal).toMatch(
      /\nFindings\n {2}patient\.Admitted: field notes is not classified\n1 finding\n\n$/,
    );
    expect(after).toMatch(/\nNot marked\n {2}event patient\.Admitted: notes\n\nNo finding$/);
    expect(after).not.toContain("classified");
    const [, document] = formatInventoryMarkdown(open, printers).split("# Register of processing");
    expect(document).toMatch(/\n## Findings\n\nNo finding\.$/);
    expect(document).not.toContain("classified.");

    const complete = { ...underTwo, findings: [] } as unknown as PersonalDataInventory;
    expect(formatInventory(complete, printers).split("\n\nPersonal data inventory")[0]).toMatch(
      /\nComplete: every field is classified$/,
    );
    expect(
      formatInventoryMarkdown(complete, printers).split("\n\n# Register of processing")[0],
    ).toMatch(/\n## Findings\n\nNone: every field is classified\.$/);
  });
});

describe("the record of an app under the FADP", () => {
  const category = (
    name: string,
    fadp: { readonly basis: string | null; readonly sensitive: object | null },
  ) => ({
    retired: false,
    name,
    laws: { fadp: { ...fadp, erasureExemptions: [] } },
    purposes: ["Treat them"],
    processedFor: [],
    holds: ["health"],
    sources: ["data-subject"],
    ports: [],
    retention: "1y",
    fields: 1,
  });
  const record = {
    ...empty,
    laws: {
      fadp: { article: "12", withheld: [{ reason: "rights-of-others", article: "26(1)(b)" }] },
    },
    categories: [
      category("care", { basis: null, sensitive: { kinds: ["health"] } }),
      category("contact", { basis: null, sensitive: null }),
    ],
    recipients: [
      {
        port: "patient.insurer",
        implementation: "insurer",
        chosen: true,
        name: "Insurer",
        laws: {
          fadp: {
            kind: "third-party",
            transfer: {
              safeguard: "adequacy",
              article: "16(1)",
              country: "FR",
              regime: "EEA",
              partialAdequacy: null,
            },
          },
        },
        country: "FR",
        categories: ["care", "contact"],
      },
      {
        port: "patient.mailer",
        implementation: "mailer",
        chosen: true,
        name: "Mailer",
        laws: { fadp: { kind: "third-party", transfer: null } },
        country: "CH",
        categories: ["contact"],
      },
    ],
    records: [],
  } as unknown as PersonalDataInventory;

  it("says on the recipient's line which sensitive data it receives with no basis declared", () => {
    const printed = formatInventory(record);
    expect(printed).toContain("Personal data inventory (FADP article 12)");
    expect(printed).toContain("    sensitive personal data (article 5(c)): health\n");
    expect(printed).toContain(
      "  patient.insurer.insurer  Insurer, third-party in FR, transferred to FR under adequacy (article 16(1)): care, contact; sensitive personal data disclosed to a third party with no basis declared (article 30(2)(c)): care\n",
    );
    expect(printed).toContain("  patient.mailer.mailer  Mailer, third-party in CH: contact\n");
  });

  it("has no column for criminal data in the Markdown, which it tells among the sensitive", () => {
    const printed = formatInventoryMarkdown(record);
    const rows = printed.split("\n");
    const heading = rows.findIndex((row) => row.startsWith("| Category |"));
    expect(rows[heading]).toContain(
      "| Justification (article 31) | Sensitive personal data (article 5(c)) | Purposes |",
    );
    const cells = (row: string | undefined) => row?.split(" | ").length;
    expect(cells(rows[heading + 2])).toBe(cells(rows[heading]));
    expect(printed).toContain(
      "| care, contact; sensitive personal data disclosed to a third party with no basis declared (article 30(2)(c)): care |",
    );
    expect(printed).toContain("| CH | inside Switzerland | contact |");
  });
});

describe("the record of an app under the LGPD", () => {
  const category = (
    name: string,
    lgpd: { readonly basis: string | null; readonly sensitive: object | null },
  ) => ({
    retired: false,
    name,
    laws: { lgpd: { ...lgpd, erasureExemptions: [] } },
    purposes: ["Treat them"],
    processedFor: [],
    holds: ["health"],
    sources: ["data-subject"],
    ports: [],
    retention: "1y",
    fields: 1,
  });
  const record = {
    ...empty,
    laws: { lgpd: { article: "37", withheld: [{ reason: "rights-of-others", article: "18" }] } },
    categories: [
      category("care", {
        basis: null,
        sensitive: { kinds: ["health"], condition: "health-care", article: "11(II)(f)" },
      }),
      category("contact", { basis: "contract", sensitive: null }),
    ],
    recipients: [
      {
        port: "patient.mailer",
        implementation: "mailer",
        chosen: true,
        name: "Mailer",
        laws: { lgpd: { kind: "processor", transfer: null } },
        country: "BR",
        categories: ["contact"],
      },
    ],
    records: [],
  } as unknown as PersonalDataInventory;

  it("says what sensitive data is processed on in place of a basis", () => {
    const printed = formatInventory(record);
    expect(printed).toContain("Personal data inventory (LGPD article 37)");
    expect(printed).toContain(
      "    sensitive personal data (article 11): health, on health-care (article 11(II)(f))\n",
    );
    expect(printed).toContain("  patient.mailer.mailer  Mailer, processor in BR: contact\n");
  });

  it("has a row as wide as its heading in the Markdown, with no column for criminal data", () => {
    const printed = formatInventoryMarkdown(record);
    const rows = printed.split("\n");
    const heading = rows.findIndex((row) => row.startsWith("| Category |"));
    expect(rows[heading]).toContain(
      "| Legal basis (article 7) | Sensitive personal data (article 11) | Purposes |",
    );
    const cells = (row: string | undefined) => row?.split(" | ").length;
    expect(cells(rows[heading + 2])).toBe(cells(rows[heading]));
    expect(printed).toContain("| BR | inside Brazil | contact |");
  });
});

describe("the record of an app under the CCPA", () => {
  const recipient = (name: string, kind: string, chosen = true) => ({
    port: `customer.${name}`,
    implementation: name,
    chosen,
    name,
    laws: { ccpa: { kind, transfer: null } },
    country: "US",
    categories: ["contact"],
  });
  const record = (recipients: readonly object[]) =>
    ({
      ...empty,
      laws: { ccpa: { article: "1798.130(a)(5)", withheld: [] } },
      categories: [],
      automatedDecisions: [
        {
          name: "scoring",
          laws: { ccpa: { about: "housing" } },
          categories: ["contact"],
          logic: "A score",
          significance: "A flat",
          consequences: "None",
          profiling: true,
        },
      ],
      recipients,
      records: [],
    }) as unknown as PersonalDataInventory;
  const UNSOLD =
    "The app declares no recipient that personal information is sold to or shared with (section 1798.130(a)(5)(C)(i)). What it does outside Bounda is not in this record.";

  it("lists service providers and contractors apart from third parties, after saying none is a sale", () => {
    const printed = formatInventory(
      record([
        recipient("maps", "third-party"),
        recipient("mailer", "service-provider"),
        recipient("auditor", "contractor"),
        recipient("spare", "third-party", false),
      ]),
    );
    expect(printed).toContain(
      [
        "Recipients",
        `  ${UNSOLD}`,
        "Service providers and contractors",
        "  customer.mailer.mailer  mailer, service-provider in US: contact",
        "  customer.auditor.auditor  auditor, contractor in US: contact",
        "Third parties",
        "  customer.maps.maps  maps, third-party in US: contact",
        "",
        "Declared by implementations the configuration does not choose",
        "  customer.spare.spare  spare, third-party in US: contact",
      ].join("\n"),
    );
    expect(printed).toContain(
      "  scoring  profiling, on housing (11 CCR 7001(ddd)), from contact\n",
    );
  });

  it("does so in the Markdown, and says of each group that has none that it has none", () => {
    const printed = formatInventoryMarkdown(record([recipient("mailer", "service-provider")]));
    expect(printed).toContain(
      [
        "## Recipients",
        "",
        UNSOLD,
        "",
        "### Service providers and contractors",
        "",
        "| Port | Implementation | Recipient | Kind | Country | Transfer | Categories |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| `customer.mailer` | `mailer` | mailer | service-provider | US | no rule in the act | contact |",
        "",
        "### Third parties",
        "",
        "None declared.",
        "",
        "## Kept by the runtime",
      ].join("\n"),
    );
    expect(printed).toContain("| Decision | Categories | Profiling | About |");
  });
});
