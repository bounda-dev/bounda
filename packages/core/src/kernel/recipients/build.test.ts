import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { RecipientDeclaration } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { buildRecipients } from "./build.ts";

const categories = buildPersonalCategories({
  module: {
    automatedDecisions: {},
    categories: {
      contact: {
        basis: "consent",
        retention: "730d",
        purposes: ["Serve the person"],
        sources: ["data-subject"],
      },
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Serve the person"],
        sources: ["data-subject"],
      },
      newsletter: {
        basis: "consent",
        retention: "1y",
        purposes: ["Tell the person what is new"],
        sources: ["data-subject"],
        retired: true,
      },
    },
  },
  retention: null,
});

const handlers = {
  onPersonalDataForgotten: () => {},
  onProcessingRestricted: () => {},
  onProcessingRestrictionLiftAnnounced: () => {},
  onProcessingRestrictionLifted: () => {},
  onPersonalDataRedacted: () => {},
  onTenantForgotten: () => {},
};

const MAILCHIMP: RecipientDeclaration = {
  name: " Mailchimp ",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
};

const CONTACT = { ...handlers, sendsPersonalData: { categories: ["contact"] } };

const through = (recipient: unknown) => ({ default: {}, recipient });

const registryWith = (
  recipients: Record<string, unknown>,
  ports: object = {
    mailer: { mailchimp: through(MAILCHIMP), memory: through(null) },
    crm: { memory: { default: {} } },
  },
): Registry =>
  ({
    aggregates: {
      customer: {
        events: {},
        commands: {},
        policies: {},
        processes: {},
        ports,
        recipients,
      },
    },
    readModels: {
      customers: {
        view: { fields: () => ({}) },
        projections: {},
        queries: {},
        ports: {
          audience: { ads: through({ name: "Audience", kind: "processor", country: "DE" }) },
        },
        recipients: { audience: CONTACT },
      },
    },
  }) as unknown as Registry;

const CREATED = {
  byAggregate: { customer: { mailer: "mailer port", crm: "crm port" } },
  byReadModel: { customers: { audience: "audience port" } },
  chosen: {
    "customer.mailer": "mailchimp",
    "customer.crm": "memory",
    "customers.audience": "ads",
  },
};

const built = (recipients: Record<string, unknown>, ports?: object, chosen?: object) =>
  buildRecipients({
    registry: registryWith(recipients, ports),
    categories,
    ports: { ...CREATED, chosen: { ...CREATED.chosen, ...chosen } },
  });

const refused = (recipients: Record<string, unknown>, message: string, ports?: object): void => {
  expect(() => built(recipients, ports)).toThrow(new ConfigurationError(message));
};

// What a port whose `sendsPersonalData` is another is refused with.
const refusedSending = (sendsPersonalData: unknown, message: string): void =>
  refused({ mailer: { ...handlers, sendsPersonalData } }, `Port customer.mailer: ${message}`);

// What a port is refused with whose implementation not chosen declares another recipient.
const refusedThrough = (implementation: object, message: string): void =>
  refused({ mailer: CONTACT }, `Port customer.mailer, implementation "brevo": ${message}`, {
    mailer: { mailchimp: through(MAILCHIMP), brevo: implementation },
  });

describe("buildRecipients", () => {
  const RENAMED = {
    ...handlers,
    sendsPersonalData: { categories: ["contact"], formerly: ["customer.newsletter"] },
  };

  it("holds each port that sends personal data by its key, by owner and by former key, with the recipient of the implementation chosen, its name trimmed", () => {
    const recipients = built({ mailer: RENAMED });
    const mailer = recipients.byPort["customer.mailer"];
    expect(mailer).toMatchObject({
      port: "customer.mailer",
      owner: "customer",
      name: "mailer",
      recipient: {
        implementation: "mailchimp",
        name: "Mailchimp",
        kind: "processor",
        country: "US",
        transfer: {
          safeguard: "standard-contractual-clauses",
          article: "46(2)(c)",
          regime: "US",
          partialAdequacy: null,
        },
      },
      implementations: new Set(["mailchimp", "memory"]),
      categories: ["contact"],
      formerly: ["customer.newsletter"],
    });
    expect(mailer?.implementation()).toBe("mailer port");
    expect(recipients.byPort["customers.audience"]).toMatchObject({
      recipient: { implementation: "ads", name: "Audience", transfer: null },
      formerly: [],
    });
    expect(recipients.byPort["customers.audience"]?.implementation()).toBe("audience port");
    expect(recipients.byPort["customer.newsletter"]).toBe(mailer);
    expect(recipients.byOwner.customer?.mailer).toBe(mailer);
    expect(recipients.all.map(({ port }) => port)).toEqual([
      "customer.mailer",
      "customers.audience",
    ]);
    expect(Object.keys(mailer?.handlers ?? {})).toEqual(Object.keys(handlers));
  });

  it("holds a recipient of a renamed aggregate's port by the key it had under each former name too", () => {
    const registry = registryWith({ mailer: RENAMED });
    const customer = registry.aggregates.customer as Registry["aggregates"][string];
    const recipients = buildRecipients({
      registry: {
        ...registry,
        aggregates: {
          customer: {
            ...customer,
            state: { aggregateId: "customerId", formerly: ["client", "patron"] },
          },
        },
      },
      categories,
      ports: CREATED,
    });
    const mailer = recipients.byPort["customer.mailer"];
    expect(mailer?.formerly).toEqual(["customer.newsletter", "client.mailer", "patron.mailer"]);
    expect(recipients.byPort["client.mailer"]).toBe(mailer);
    expect(recipients.byPort["patron.mailer"]).toBe(mailer);
  });

  it("holds no recipient of a port through whose implementation nothing leaves the app, nor of one given none", () => {
    for (const chosen of ["memory", undefined]) {
      const { byPort } = built({ mailer: CONTACT }, undefined, { "customer.mailer": chosen });
      expect(byPort["customer.mailer"]).toMatchObject({
        recipient: null,
        categories: ["contact"],
        implementations: new Set(["mailchimp", "memory"]),
      });
    }
  });

  it("refuses a declaration that is no object, or is an array", () => {
    for (const declared of ["Mailchimp", null, [MAILCHIMP]]) {
      refusedSending(declared, "sendsPersonalData must be an object: { categories }");
    }
    for (const recipient of ["Brevo", [MAILCHIMP]]) {
      refusedThrough(
        through(recipient),
        "recipient must be an object, { name, kind, country }, or null",
      );
    }
  });

  it("refuses a field a recipient does not have, and says which are the port's", () => {
    refusedThrough(
      through({ name: "Brevo", kind: "processor", country: "FR", categories: ["contact"] }),
      "recipient.categories is the port's: say it in its sendsPersonalData, and remove it here",
    );
    refusedThrough(
      through({ name: "Brevo", kind: "processor", country: "FR", formerly: ["customer.crm"] }),
      "recipient.formerly is the port's: say it in its sendsPersonalData, and remove it here",
    );
    refusedThrough(
      through({ name: "Brevo", kind: "processor", country: "FR", city: "Paris" }),
      'recipient has no field "city": it takes "name", "kind", "country", "safeguard", "adequacyScope"',
    );
  });

  it("refuses an implementation, chosen or not, that does not say who receives what its port sends", () => {
    refusedThrough(
      { default: {} },
      "the port sends personal data, so it exports recipient: who receives it, or null when nothing leaves the app through it",
    );
  });

  it("refuses an implementation that names a recipient, or none, of a port that sends no personal data", () => {
    for (const recipient of [MAILCHIMP, null]) {
      refused(
        {},
        'Port customer.crm, implementation "brevo": it exports recipient, and the port sends no personal data: export sendsPersonalData from the port, or remove it',
        { crm: { memory: { default: {} }, brevo: through(recipient) } },
      );
    }
  });

  it("refuses a name, a kind, a country or a category that is none", () => {
    refusedThrough(
      through({ ...MAILCHIMP, name: 7 }),
      "recipient.name must name who receives the data",
    );
    refusedThrough(
      through({ ...MAILCHIMP, kind: "partner" }),
      'recipient.kind "partner" is none of "processor", "joint-controller", "third-party"',
    );
    refusedThrough(
      through({ ...MAILCHIMP, country: 840 }),
      "recipient.country 840 is not an ISO 3166-1 alpha-2 code",
    );
    refusedSending(
      { categories: [7] },
      "sendsPersonalData.categories names 7, which the app does not have",
    );
    refusedSending(
      { categories: ["contact", "newsletter"] },
      'sendsPersonalData.categories names "newsletter", which bounda.personal-data.ts retired: the port sends no data of a retired category',
    );
    refusedSending(
      { categories: "contact" },
      "sendsPersonalData.categories must list the categories of personal data the port sends",
    );
  });

  it("refuses a former key that is no string, malformed, any of several, or not a list", () => {
    for (const formerly of [[7], ["customer.mailer", "Customer.Mail"], "customer.mail"]) {
      refusedSending(
        { categories: ["contact"], formerly },
        'sendsPersonalData.formerly must list keys such as "customer.mailer", the port\'s before a rename',
      );
    }
  });

  it("refuses a former key that is a port of the app, sending personal data or not, or that two ports name", () => {
    for (const former of ["customer.crm", "customers.audience"]) {
      refusedSending(
        { categories: ["contact"], formerly: [former] },
        `sendsPersonalData.formerly names ${former}, which is a port of the app`,
      );
    }
    const former = {
      ...handlers,
      sendsPersonalData: { categories: ["contact"], formerly: ["customer.old"] },
    };
    refused(
      { mailer: former, crm: former },
      "Port customer.crm: sendsPersonalData.formerly names customer.old, which is formerly customer.mailer too",
      { mailer: { mailchimp: through(MAILCHIMP) }, crm: { memory: through(null) } },
    );
  });

  it("refuses a port that sends personal data and the owner does not have, with or without any port", () => {
    refused(
      { ghost: CONTACT },
      "Port customer.ghost: it sends personal data and has no implementation in infrastructure/ghost/",
    );
    expect(() =>
      buildRecipients({
        registry: {
          aggregates: {
            customer: {
              events: {},
              commands: {},
              policies: {},
              processes: {},
              recipients: { ghost: CONTACT },
            },
          },
          readModels: {},
        } as unknown as Registry,
        categories,
        ports: { byAggregate: {}, byReadModel: {}, chosen: {} },
      }),
    ).toThrow("Port customer.ghost: it sends personal data and has no implementation");
  });
});
