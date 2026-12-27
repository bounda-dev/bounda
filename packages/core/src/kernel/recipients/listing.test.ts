import { beforeEach, describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { Disclosure } from "../../adapter/storage/recipient-store.ts";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import {
  type GdprRecipient,
  PARTIAL_ADEQUACY,
  type RecipientTransfer,
} from "../../modules/recipient.ts";
import { gdpr } from "../laws/gdpr.ts";
import { recipientTransferOf } from "../laws/gdpr-transfer.ts";
import type { Law } from "../laws/law.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { lawSaying } from "../test-support.ts";
import type { ImplementationRecipient, RecipientRuntime, RecipientsRuntime } from "./build.ts";
import { recipientStatuses, recipientsOf, recipientsOfPage } from "./listing.ts";

const categories = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      contact: {
        basis: "consent",
        retention: "730d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  retention: null,
});

const SCC: RecipientTransfer = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

const MAILCHIMP: ImplementationRecipient = {
  implementation: "mailchimp",
  name: "Mailchimp",
  laws: {
    gdpr: {
      kind: "processor",
      transfer: recipientTransferOf("US", "standard-contractual-clauses"),
    },
  },
  country: "US",
};

const BREVO: ImplementationRecipient = {
  implementation: "brevo",
  name: "Brevo",
  laws: { gdpr: { kind: "third-party", transfer: null } },
  country: "FR",
};

const ADVERTISER: ImplementationRecipient = { ...MAILCHIMP, implementation: "ads", name: "Ads" };

const recipient = (overrides: Partial<RecipientRuntime>): RecipientRuntime => ({
  port: "customer.mailer",
  owner: "customer",
  name: "mailer",
  recipient: MAILCHIMP,
  chosen: "mailchimp",
  implementations: new Map([["mailchimp", MAILCHIMP]]),
  formerImplementations: new Map(),
  categories: ["contact"],
  formerly: [],
  handlers: {} as RecipientRuntime["handlers"],
  implementation: async () => undefined,
  ...overrides,
});

const MAILER = recipient({ formerly: ["customer.newsletter"] });
const CRM = recipient({
  port: "customer.crm",
  name: "crm",
  recipient: BREVO,
  chosen: "brevo",
  implementations: new Map([["brevo", BREVO]]),
  categories: ["invoices", "contact"],
});
const ADS = recipient({
  port: "customer.ads",
  name: "ads",
  recipient: ADVERTISER,
  chosen: "ads",
  implementations: new Map([["ads", ADVERTISER]]),
  categories: ["default"],
});

const runtime: RecipientsRuntime = {
  all: [MAILER, CRM, ADS],
  byPort: {
    "customer.mailer": MAILER,
    "customer.newsletter": MAILER,
    "customer.crm": CRM,
    "customer.ads": ADS,
  },
  byOwner: { customer: { mailer: MAILER, crm: CRM, ads: ADS } },
};

const disclosure = ({
  kind = "processor",
  transfer = SCC,
  ...overrides
}: Partial<Disclosure & GdprRecipient>): Disclosure => ({
  person: "c-1",
  port: "customer.mailer",
  implementation: "mailchimp",
  recipient: "Mailchimp",
  laws: { gdpr: { kind, transfer } },
  country: "US",
  category: "contact",
  ...overrides,
});

let storage: Storage;

const key = (person: string, category: string): Promise<unknown> =>
  storage.personalKeys.add(person, category, {
    key: "k",
    fingerprint: `${person}-${category}`,
    kid: null,
  });

beforeEach(async () => {
  storage = await memory().createStorage();
});

describe("recipientsOf", () => {
  it("lists nothing for a person no recipient may hold anything of", async () => {
    expect(
      await recipientsOf({ storage, recipients: runtime, categories, personId: "c-1" }),
    ).toEqual([]);
  });

  it("lists what was disclosed, by recipient as it was then, from its first time to its last, and what may still go", async () => {
    await key("c-1", "contact");
    await key("c-1", "invoices");
    await storage.recipients.disclose(
      [disclosure({ port: "customer.newsletter" }), disclosure({ recipient: "Mandrill" })],
      "2026-02-03T00:00:00.000Z",
    );
    await storage.recipients.disclose([disclosure({})], "2026-02-01T00:00:00.000Z");
    await storage.recipients.disclose(
      [disclosure({ category: "invoices", port: "customer.mailer" })],
      "2026-02-02T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "order.sms",
          implementation: "twilio",
          recipient: "Twilio",
          category: "contact",
        }),
      ],
      "2026-02-04T00:00:00.000Z",
    );
    expect(
      await recipientsOf({ storage, recipients: runtime, categories, personId: "c-1" }),
    ).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        name: "Brevo",
        laws: { gdpr: { kind: "third-party", transfer: null } },
        country: "FR",
        status: "declared",
        categories: [
          { name: "contact", laws: { gdpr: { basis: "consent" } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: null,
        lastDisclosedAt: null,
        declared: true,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        name: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        status: "disclosed",
        categories: [
          { name: "contact", laws: { gdpr: { basis: "consent" } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: "2026-02-01T00:00:00.000Z",
        lastDisclosedAt: "2026-02-03T00:00:00.000Z",
        declared: true,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        name: "Mandrill",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        status: "disclosed",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: "2026-02-03T00:00:00.000Z",
        lastDisclosedAt: "2026-02-03T00:00:00.000Z",
        declared: true,
      },
      {
        port: "order.sms",
        implementation: "twilio",
        name: "Twilio",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        status: "disclosed",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: "2026-02-04T00:00:00.000Z",
        lastDisclosedAt: "2026-02-04T00:00:00.000Z",
        declared: false,
      },
    ]);
  });

  it("lists a presumed recipient for the categories the person holds, not recorded, and none the app no longer declares", async () => {
    await key("c-1", "contact");
    await key("c-1", "invoices");
    await storage.transact(async (transaction) => {
      await transaction.eventStore.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          {
            id: "e-1",
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            payload: {},
            timestamp: "2026-01-01T00:00:00.000Z",
            metadata: testMetadata,
            person: "c-1",
          },
        ],
      });
    });
    await storage.recipients.declare(
      [
        {
          port: "customer.crm",
          implementation: "brevo",
          categories: ["invoices", "contact", "marketing"],
        },
        { port: "order.gone", implementation: "mailchimp", categories: ["contact"] },
      ],
      1,
      "2026-01-02T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "invoices",
        }),
      ],
      "2026-02-01T00:00:00.000Z",
    );
    const listed = await recipientsOf({
      storage,
      recipients: runtime,
      categories,
      personId: "c-1",
    });
    expect(
      listed.map(({ port, status, categories: names }) => [
        port,
        status,
        names.map(({ name }) => name),
      ]),
    ).toEqual([
      ["customer.crm", "disclosed", ["invoices"]],
      ["customer.crm", "presumed", ["contact"]],
      ["customer.mailer", "declared", ["contact"]],
    ]);
    expect(listed[1]).toMatchObject({
      name: "Brevo",
      laws: { gdpr: { kind: "third-party", transfer: null } },
      country: "FR",
      firstDisclosedAt: null,
      lastDisclosedAt: null,
      declared: true,
    });
  });
});

describe("recipientsOfPage", () => {
  const append = async (
    aggregateType: string,
    aggregateId: string,
    type: string,
    payload: unknown,
    person: string | null,
  ) => {
    const { version } = await storage.eventStore.load({ aggregateType, aggregateId });
    await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: version,
      events: [
        {
          id: `${aggregateId}-${type}-${version + 1}`,
          aggregateType,
          aggregateId,
          version: version + 1,
          type,
          payload,
          timestamp: "2026-01-01T00:00:00.000Z",
          metadata: testMetadata,
          person,
        },
      ],
    });
  };

  // Counts each read of the event store the page makes.
  const counting = (eventStore: EventStore) => {
    const reads = new Map<string, number>();
    const counted = new Proxy(eventStore, {
      get: (target, name, receiver) => {
        const value = Reflect.get(target, name, receiver) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          reads.set(String(name), (reads.get(String(name)) ?? 0) + 1);
          return (value as (...given: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { counted, reads };
  };

  it("lists each person as recipientsOf does, in two reads of the event store however many persons the page holds", async () => {
    const persons = Array.from(
      { length: 120 },
      (_, index) => `c-${String(index).padStart(3, "0")}`,
    );
    for (const person of persons) {
      await key(person, "contact");
      await key(person, "invoices");
      await append("customer", person, "CustomerRegistered", {}, person);
    }
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "brevo", categories: ["invoices", "contact"] }],
      100,
      "2026-01-02T00:00:00.000Z",
    );
    // A person whose data came after the declaration, and one a forgetting told to forget a part.
    await append("customer", "c-late", "CustomerRegistered", {}, "c-late");
    await key("c-late", "contact");
    await append(
      BOUNDA_AGGREGATE,
      "c-001",
      PERSONAL_DATA_FORGOTTEN_EVENT,
      {
        personId: "c-001",
        categories: ["invoices"],
        expired: [],
        retained: [],
        recipients: [
          {
            port: "customer.crm",
            implementation: "brevo",
            categories: ["invoices"],
            retained: [],
            presumed: true,
          },
        ],
      },
      "c-001",
    );
    const page = [...persons, "c-late", "c-none"];
    const { counted, reads } = counting(storage.eventStore);
    const listed = await recipientsOfPage({
      storage: { ...storage, eventStore: counted },
      recipients: runtime,
      categories,
      persons: page,
      keys: await storage.personalKeys.listMany(page),
    });
    expect(Object.fromEntries(reads)).toEqual({ firstPositions: 1, loadMany: 1 });
    for (const person of page) {
      expect(listed.get(person)).toEqual(
        await recipientsOf({ storage, recipients: runtime, categories, personId: person }),
      );
    }
    const statuses = (person: string) =>
      listed
        .get(person)
        ?.map(({ port, status, categories: names }) => [
          port,
          status,
          names.map(({ name }) => name),
        ]);
    expect(statuses("c-000")).toEqual([
      ["customer.crm", "presumed", ["contact", "invoices"]],
      ["customer.mailer", "declared", ["contact"]],
    ]);
    expect(statuses("c-001")).toEqual([
      ["customer.crm", "presumed", ["contact"]],
      ["customer.crm", "declared", ["invoices"]],
      ["customer.mailer", "declared", ["contact"]],
    ]);
    expect(statuses("c-late")).toEqual([
      ["customer.crm", "declared", ["contact"]],
      ["customer.mailer", "declared", ["contact"]],
    ]);
    expect(listed.get("c-none")).toEqual([]);
  });

  it("reads no event for a page when no recipient was declared late", async () => {
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "brevo", categories: ["contact"] }],
      0,
      "2026-01-02T00:00:00.000Z",
    );
    await key("c-1", "contact");
    await append("customer", "c-1", "CustomerRegistered", {}, "c-1");
    const { counted, reads } = counting(storage.eventStore);
    await recipientsOfPage({
      storage: { ...storage, eventStore: counted },
      recipients: runtime,
      categories,
      persons: ["c-1"],
      keys: await storage.personalKeys.listMany(["c-1"]),
    });
    expect(reads.size).toBe(0);
  });

  it("loads no stream when no person of the page came before a recipient declared late", async () => {
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "brevo", categories: ["contact"] }],
      1,
      "2026-01-02T00:00:00.000Z",
    );
    await append("customer", "c-0", "CustomerRegistered", {}, null);
    await append("customer", "c-1", "CustomerRegistered", {}, "c-1");
    await key("c-1", "contact");
    const { counted, reads } = counting(storage.eventStore);
    await recipientsOfPage({
      storage: { ...storage, eventStore: counted },
      recipients: runtime,
      categories,
      persons: ["c-1", "c-2"],
      keys: await storage.personalKeys.listMany(["c-1", "c-2"]),
    });
    expect(Object.fromEntries(reads)).toEqual({ firstPositions: 1 });
  });
});

describe("recipientsOf, merged and ordered", () => {
  it("merges a recipient's rows from the first time to the last, names a category gone without a basis, and orders by port, status and name", async () => {
    await key("c-1", "contact");
    await key("c-1", "invoices");
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.newsletter",
          implementation: "mailchimp",
          recipient: "Alpha",
          category: "marketing",
        }),
      ],
      "2026-02-07T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "contact",
        }),
      ],
      "2026-02-05T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "contact",
        }),
      ],
      "2026-02-06T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "invoices",
        }),
      ],
      "2026-02-01T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "invoices",
        }),
      ],
      "2026-02-03T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.mailer",
          implementation: "mailchimp",
          recipient: "Mandrill",
          category: "contact",
        }),
      ],
      "2026-02-02T00:00:00.000Z",
    );
    const listed = await recipientsOf({
      storage,
      recipients: runtime,
      categories,
      personId: "c-1",
    });
    expect(
      listed.map(({ port, name, status, firstDisclosedAt, lastDisclosedAt, categories: names }) => [
        port,
        name,
        status,
        firstDisclosedAt,
        lastDisclosedAt,
        names,
      ]),
    ).toEqual([
      [
        "customer.crm",
        "Brevo",
        "disclosed",
        "2026-02-01T00:00:00.000Z",
        "2026-02-06T00:00:00.000Z",
        [
          { name: "contact", laws: { gdpr: { basis: "consent" } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
      ],
      [
        "customer.mailer",
        "Alpha",
        "disclosed",
        "2026-02-07T00:00:00.000Z",
        "2026-02-07T00:00:00.000Z",
        [{ name: "marketing", laws: { gdpr: { basis: null } } }],
      ],
      [
        "customer.mailer",
        "Mandrill",
        "disclosed",
        "2026-02-02T00:00:00.000Z",
        "2026-02-02T00:00:00.000Z",
        [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
      ],
    ]);
  });

  it("lists a recipient once under each identity and transfer its disclosures were recorded with, the earliest first", async () => {
    await key("c-1", "contact");
    await key("c-1", "invoices");
    const crm = { port: "customer.crm", implementation: "brevo", recipient: "Brevo" };
    const adequacy = {
      safeguard: "data-privacy-framework",
      article: "45",
      regime: "US",
      partialAdequacy: null,
    } as const;
    const canada = { ...SCC, regime: "CA" } as const;
    await storage.recipients.disclose(
      [
        disclosure({ ...crm, category: "contact", transfer: adequacy }),
        disclosure({ ...crm, category: "invoices", country: "CA", transfer: canada }),
      ],
      "2026-02-03T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [disclosure({ ...crm, category: "contact" })],
      "2026-02-05T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [disclosure({ ...crm, category: "invoices" })],
      "2026-02-01T00:00:00.000Z",
    );
    expect(
      (await recipientsOf({ storage, recipients: runtime, categories, personId: "c-1" }))
        .filter(({ port, status }) => port === "customer.crm" && status === "disclosed")
        .map(({ country, laws, firstDisclosedAt, lastDisclosedAt, categories: names }) => [
          country,
          laws.gdpr?.transfer,
          firstDisclosedAt,
          lastDisclosedAt,
          names.map(({ name }) => name),
        ]),
    ).toEqual([
      ["US", SCC, "2026-02-01T00:00:00.000Z", "2026-02-05T00:00:00.000Z", ["contact", "invoices"]],
      ["CA", canada, "2026-02-03T00:00:00.000Z", "2026-02-03T00:00:00.000Z", ["invoices"]],
      ["US", adequacy, "2026-02-03T00:00:00.000Z", "2026-02-03T00:00:00.000Z", ["contact"]],
    ]);
  });

  it("lists under the laws asked alone, two disclosures that differ in what another law says being one recipient", async () => {
    const second = lawSaying("second", {});
    await key("c-1", "contact");
    const told = (kind: string): Disclosure =>
      ({
        ...disclosure({}),
        laws: { gdpr: { kind: "processor", transfer: SCC }, second: { kind, transfer: null } },
      }) as Disclosure;
    await storage.recipients.disclose([told("service-provider")], "2026-02-01T00:00:00.000Z");
    await storage.recipients.disclose([told("third-party")], "2026-02-05T00:00:00.000Z");
    const listed = async (laws: readonly Law[]) =>
      (
        await recipientsOf({
          storage,
          recipients: { ...runtime, all: [MAILER] },
          categories,
          personId: "c-1",
          laws,
        })
      ).map(({ status, laws, firstDisclosedAt, lastDisclosedAt, categories: names }) => [
        status,
        laws,
        firstDisclosedAt,
        lastDisclosedAt,
        names.map((category) => Object.keys(category.laws)),
      ]);
    const scc = { kind: "processor", transfer: SCC };
    expect(await listed([gdpr, second])).toEqual([
      [
        "disclosed",
        { gdpr: scc, second: { kind: "service-provider", transfer: null } },
        "2026-02-01T00:00:00.000Z",
        "2026-02-01T00:00:00.000Z",
        [["gdpr", "second"]],
      ],
      [
        "disclosed",
        { gdpr: scc, second: { kind: "third-party", transfer: null } },
        "2026-02-05T00:00:00.000Z",
        "2026-02-05T00:00:00.000Z",
        [["gdpr", "second"]],
      ],
    ]);
    expect(await listed([gdpr])).toEqual([
      [
        "disclosed",
        { gdpr: scc },
        "2026-02-01T00:00:00.000Z",
        "2026-02-05T00:00:00.000Z",
        [["gdpr"]],
      ],
    ]);
    // A law the disclosure was not recorded with has nothing to say of it.
    expect((await listed([second])).map(([, laws]) => laws)).toEqual([
      { second: { kind: "service-provider", transfer: null } },
      { second: { kind: "third-party", transfer: null } },
    ]);
  });

  it("lists one that may still receive under the laws asked alone", async () => {
    const second = lawSaying("second", {});
    await key("c-1", "contact");
    const mailchimp = {
      ...MAILCHIMP,
      laws: { ...MAILCHIMP.laws, second: { kind: "service-provider", transfer: null } },
    } as ImplementationRecipient;
    const mailer = recipient({
      recipient: mailchimp,
      implementations: new Map([["mailchimp", mailchimp]]),
    });
    const listed = await recipientsOf({
      storage,
      recipients: { all: [mailer], byPort: { "customer.mailer": mailer }, byOwner: {} },
      categories,
      personId: "c-1",
      laws: [second],
    });
    expect(listed.map(({ status, laws }) => [status, laws])).toEqual([
      ["declared", { second: { kind: "service-provider", transfer: null } }],
    ]);
  });

  it("lists a disclosure made after a later adequacy decision beside the earlier one to the same recipient, whichever field of the transfer the decision changed alone", async () => {
    await key("c-1", "contact");
    const adequacy = {
      safeguard: "data-privacy-framework",
      article: "45",
      regime: "US",
      partialAdequacy: PARTIAL_ADEQUACY.US,
    } as const;
    const before = [
      { ...adequacy, partialAdequacy: null },
      { ...adequacy, regime: "EEA" },
    ] as const;
    const crm = {
      port: "customer.crm",
      implementation: "brevo",
      recipient: "Brevo",
      kind: "third-party",
    } as const;
    for (const [index, transfer] of before.entries()) {
      await storage.recipients.disclose(
        [disclosure({ ...crm, transfer })],
        `2026-02-0${index + 1}T00:00:00.000Z`,
      );
    }
    await storage.recipients.disclose(
      [disclosure({ ...crm, transfer: adequacy })],
      "2026-02-03T00:00:00.000Z",
    );
    await storage.recipients.disclose(
      [disclosure({ ...crm, transfer: adequacy })],
      "2026-02-05T00:00:00.000Z",
    );
    expect(
      (await recipientsOf({ storage, recipients: runtime, categories, personId: "c-1" }))
        .filter(({ port, status }) => port === "customer.crm" && status === "disclosed")
        .map(({ laws, firstDisclosedAt, lastDisclosedAt }) => [
          laws.gdpr?.transfer,
          firstDisclosedAt,
          lastDisclosedAt,
        ]),
    ).toEqual([
      [before[0], "2026-02-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"],
      [before[1], "2026-02-02T00:00:00.000Z", "2026-02-02T00:00:00.000Z"],
      [adequacy, "2026-02-03T00:00:00.000Z", "2026-02-05T00:00:00.000Z"],
    ]);
  });

  it("orders a port's statuses disclosed, presumed, declared", async () => {
    await key("c-1", "contact");
    await key("c-1", "invoices");
    await storage.transact(async (transaction) => {
      await transaction.eventStore.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          {
            id: "e-1",
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            payload: {},
            timestamp: "2026-01-01T00:00:00.000Z",
            metadata: testMetadata,
            person: "c-1",
          },
        ],
      });
    });
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "brevo", categories: ["contact"] }],
      1,
      "t",
    );
    await storage.recipients.disclose(
      [
        disclosure({
          port: "customer.crm",
          implementation: "brevo",
          recipient: "Brevo",
          category: "marketing",
        }),
      ],
      "2026-02-01T00:00:00.000Z",
    );
    expect(
      (await recipientsOf({ storage, recipients: runtime, categories, personId: "c-1" }))
        .filter(({ port }) => port === "customer.crm")
        .map(({ status }) => status),
    ).toEqual(["disclosed", "presumed", "declared"]);
  });
});

describe("recipientStatuses", () => {
  it("lists every recipient declared or remembered, with its persons, whether it catches up, and its failed notices under any key", async () => {
    await storage.recipients.disclose(
      [
        disclosure({}),
        disclosure({ person: "c-2" }),
        disclosure({ port: "order.sms", implementation: "twilio", recipient: "Twilio" }),
        disclosure({ port: "customer.newsletter", person: "c-3" }),
      ],
      "2026-02-01T00:00:00.000Z",
    );
    await storage.recipients.declare(
      [
        { port: "customer.crm", implementation: "brevo", categories: ["contact"] },
        { port: "customer.ads", implementation: "ads", categories: ["default"] },
      ],
      4,
      "2026-02-01T00:00:00.000Z",
    );
    await storage.recipients.caughtUp({ port: "customer.ads", implementation: "ads" }, 4);
    await storage.recipients.declare(
      [{ port: "order.gone", implementation: "mailchimp", categories: ["contact"] }],
      0,
      "2026-02-01T00:00:00.000Z",
    );
    const letter = (id: string, handler: string, status?: "discarded") =>
      storage.transact(async (transaction) => {
        await transaction.deadLetterStore.add({
          id,
          kind: "recipient",
          handler,
          eventId: id,
          eventType: "PersonalDataForgotten",
          aggregateType: "bounda",
          aggregateId: "c-1",
          person: "c-1",
          errorType: "terminal",
          errorName: "Error",
          errorMessage: "down",
          attempts: 1,
          firstFailedAt: "2026-02-01T00:00:00.000Z",
          lastFailedAt: "2026-02-01T00:00:00.000Z",
        });
        if (status !== undefined) {
          await transaction.deadLetterStore.updateStatus(
            id,
            status,
            new Date("2026-02-02T00:00:00.000Z"),
          );
        }
      });
    await letter("l-1", "customer.mailer.mailchimp");
    await letter("l-2", "customer.newsletter.mailchimp");
    await letter("l-3", "customer.mailer.mailchimp", "discarded");
    await letter("l-4", "order.sms.twilio");
    expect(
      await recipientStatuses({ storage, recipients: runtime, laws: categories.laws }),
    ).toEqual([
      {
        port: "customer.ads",
        implementation: "ads",
        declared: {
          chosen: true,
          recipient: {
            name: "Ads",
            laws: {
              gdpr: {
                kind: "processor",
                transfer: {
                  safeguard: "standard-contractual-clauses",
                  article: "46(2)(c)",
                  regime: "US",
                  partialAdequacy: null,
                },
              },
            },
            country: "US",
          },
          categories: ["default"],
        },
        persons: 0,
        catchingUp: false,
        failedNotices: 0,
      },
      {
        port: "customer.crm",
        implementation: "brevo",
        declared: {
          chosen: true,
          recipient: {
            name: "Brevo",
            laws: { gdpr: { kind: "third-party", transfer: null } },
            country: "FR",
          },
          categories: ["invoices", "contact"],
        },
        persons: 0,
        catchingUp: true,
        failedNotices: 0,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        declared: {
          chosen: true,
          recipient: {
            name: "Mailchimp",
            laws: {
              gdpr: {
                kind: "processor",
                transfer: {
                  safeguard: "standard-contractual-clauses",
                  article: "46(2)(c)",
                  regime: "US",
                  partialAdequacy: null,
                },
              },
            },
            country: "US",
          },
          categories: ["contact"],
        },
        persons: 2,
        catchingUp: false,
        failedNotices: 2,
      },
      {
        port: "customer.newsletter",
        implementation: "mailchimp",
        declared: null,
        persons: 1,
        catchingUp: false,
        failedNotices: 1,
      },
      {
        port: "order.gone",
        implementation: "mailchimp",
        declared: null,
        persons: 0,
        catchingUp: false,
        failedNotices: 0,
      },
      {
        port: "order.sms",
        implementation: "twilio",
        declared: null,
        persons: 1,
        catchingUp: false,
        failedNotices: 1,
      },
    ]);
  });
});
