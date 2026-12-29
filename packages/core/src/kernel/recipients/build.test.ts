import { describe, expect, it } from "vitest";
import type { RecipientAddress } from "../../adapter/storage/recipient-store.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { RecipientDeclaration } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import { gdpr } from "../laws/gdpr.ts";
import type { Law } from "../laws/law.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { lawSaying } from "../test-support.ts";
import {
  buildRecipients,
  currentAddress,
  declaredPorts,
  implementationRecipients,
  portsWithLost,
  recipientRenames,
} from "./build.ts";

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
      newsletter: {
        basis: "consent",
        retention: "1y",
        purposes: ["Tell the person what is new"],
        holds: ["identifiers"],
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
  implementation: async ({ port, implementation }: RecipientAddress) =>
    `${implementation} of ${port}`,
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

  it("holds each port that sends personal data by its key, by owner and by former key, with the recipient of the implementation chosen, its name trimmed", async () => {
    const recipients = built({ mailer: RENAMED });
    const mailer = recipients.byPort["customer.mailer"];
    expect(mailer).toMatchObject({
      port: "customer.mailer",
      owner: "customer",
      name: "mailer",
      recipient: {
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
      },
      categories: ["contact"],
      formerly: ["customer.newsletter"],
    });
    expect(mailer?.chosen).toBe("mailchimp");
    expect([...(mailer?.implementations.keys() ?? [])]).toEqual(["mailchimp", "memory"]);
    expect(mailer?.implementations.get("memory")).toBeNull();
    expect(await mailer?.implementation("memory")).toBe("memory of customer.mailer");
    expect(recipients.byPort["customers.audience"]).toMatchObject({
      recipient: { implementation: "ads", name: "Audience", laws: { gdpr: { transfer: null } } },
      formerly: [],
    });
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
        chosen: chosen ?? null,
        recipient: null,
        categories: ["contact"],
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

  it("refuses a field a recipient does not have, and says the categories are the port's", () => {
    refusedThrough(
      through({ name: "Brevo", kind: "processor", country: "FR", categories: ["contact"] }),
      "recipient.categories is the port's: say it in its sendsPersonalData, and remove it here",
    );
    refusedThrough(
      through({ name: "Brevo", kind: "processor", country: "FR", city: "Paris" }),
      'recipient has no field "city": it takes "name", "kind", "country", "safeguard", "formerly"',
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
    refusedThrough(
      through({ ...MAILCHIMP, country: 840, kind: "partner" }),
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

  it("holds what each former name of an implementation is now, and where an address is after the port's renames and its own", () => {
    const recipients = built(
      { mailer: RENAMED },
      {
        mailer: {
          "mailchimp-us": through({ ...MAILCHIMP, formerly: ["mailchimp", "mandrill"] }),
          memory: through(null),
        },
      },
      { "customer.mailer": "mailchimp-us" },
    );
    const addressOf = currentAddress(recipients);
    const now = { port: "customer.mailer", implementation: "mailchimp-us" };
    for (const port of ["customer.mailer", "customer.newsletter"]) {
      for (const implementation of ["mailchimp", "mandrill", "mailchimp-us"]) {
        expect(addressOf({ port, implementation })).toEqual(now);
      }
      expect(addressOf({ port, implementation: "brevo" })).toEqual({
        port: "customer.mailer",
        implementation: "brevo",
      });
    }
    const unknown = { port: "order.mailer", implementation: "mailchimp" };
    expect(addressOf(unknown)).toBe(unknown);
    expect(recipientRenames(recipients)).toEqual([
      { from: { port: "customer.newsletter" }, to: { port: "customer.mailer" } },
      { from: { port: "customer.mailer", implementation: "mailchimp" }, to: now },
      { from: { port: "customer.mailer", implementation: "mandrill" }, to: now },
    ]);
    expect(declaredPorts(recipients)).toEqual([
      { ...now, categories: ["contact"] },
      { port: "customers.audience", implementation: "ads", categories: ["contact"] },
    ]);
  });

  it("declares a port with no implementation when nothing leaves the app through the one chosen", () => {
    expect(
      declaredPorts(built({ mailer: CONTACT }, undefined, { "customer.mailer": "memory" })),
    ).toContainEqual({ port: "customer.mailer", implementation: null, categories: ["contact"] });
  });

  it("refuses former names of an implementation that are no list of file names, one the port has, or one that two name", () => {
    for (const formerly of [[7], ["mailchimp", "Mail_Chimp"], ["customer.mailer"], "mandrill"]) {
      refusedThrough(
        through({ ...MAILCHIMP, formerly }),
        'recipient.formerly must list file names such as "mailchimp", the implementation\'s before a rename',
      );
    }
    for (const former of ["mailchimp", "brevo"]) {
      refusedThrough(
        through({ ...MAILCHIMP, formerly: [former] }),
        `recipient.formerly names ${former}, which is an implementation of the port`,
      );
    }
    const former = through({ ...MAILCHIMP, formerly: ["mandrill"] });
    refused(
      { mailer: CONTACT },
      'Port customer.mailer, implementation "mailchimp": recipient.formerly names mandrill, which is formerly brevo too',
      { mailer: { brevo: former, mailchimp: former } },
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
        ports: { chosen: {}, implementation: async () => undefined },
      }),
    ).toThrow("Port customer.ghost: it sends personal data and has no implementation");
  });
});

describe("implementationRecipients", () => {
  // A law of another territory and other words, which tells what it is given: Great Britain and
  // what it takes for adequate take no safeguard, and any other country one of its own.
  const second = lawSaying("second", {
    takesSafeguard: (country) => !["GB", "FR", "US"].includes(country),
    recipient: ({ kind, country, safeguard, fail }) => {
      if (kind !== "service-provider" && kind !== "third-party") {
        fail(`second has no kind ${JSON.stringify(kind)}`);
      }
      if (safeguard !== undefined && safeguard !== "treaty") {
        fail(`second takes no ${JSON.stringify(safeguard)} in ${country}`);
      }
      return { kind, transfer: safeguard ?? null } as never;
    },
  });
  const AT = 'Port customer.mailer, implementation "acme"';

  const read = (recipient: object, laws: readonly Law[] = [gdpr, second]) =>
    implementationRecipients({
      port: "customer.mailer",
      implementations: { acme: through({ name: "Acme", ...recipient }) },
      laws,
    }).get("acme")?.laws;

  const refusal = (recipient: object, laws?: readonly Law[]): string | null => {
    try {
      read(recipient, laws);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      return (error as Error).message;
    }
    return null;
  };

  const SCC = {
    safeguard: "standard-contractual-clauses",
    article: "46(2)(c)",
    regime: "IN",
    partialAdequacy: null,
  };

  it("gives one law what is given alone, and each of two the kind and the safeguard under its name", () => {
    expect(read({ kind: "third-party", country: "IN", safeguard: "treaty" }, [second])).toEqual({
      second: { kind: "third-party", transfer: "treaty" },
    });
    expect(
      read({
        kind: { gdpr: "processor", second: "service-provider" },
        country: "IN",
        safeguard: { gdpr: "standard-contractual-clauses", second: "treaty" },
      }),
    ).toEqual({
      gdpr: { kind: "processor", transfer: SCC },
      second: { kind: "service-provider", transfer: "treaty" },
    });
    expect(
      read({
        kind: { second: "service-provider", otherwise: "joint-controller" },
        country: "FR",
      }),
    ).toEqual({
      gdpr: { kind: "joint-controller", transfer: null },
      second: { kind: "service-provider", transfer: null },
    });
  });

  it("asks for its own kind a law that reads one under its name alone", () => {
    const named = lawSaying("named", {
      ownName: ["kind"],
      takesSafeguard: () => false,
      recipient: ({ kind }) => ({ kind, transfer: null }) as never,
    });
    const laws = [gdpr, named];
    const own = { named: "third-party", otherwise: "processor" };
    expect(read({ kind: own, country: "FR" }, laws)).toEqual({
      gdpr: { kind: "processor", transfer: null },
      named: { kind: "third-party", transfer: null },
    });
    expect(refusal({ kind: "third-party", country: "FR" }, laws)).toBe(
      `${AT}: recipient gives its kind "third-party" alone, while named reads one under its own name only: give one per law, { gdpr: …, named: … } or { named: …, otherwise: … }`,
    );
  });

  it("gives a safeguard to the laws that take one in the country alone, the others unnamed", () => {
    expect(
      read({
        kind: "third-party",
        country: "US",
        safeguard: { gdpr: "standard-contractual-clauses" },
      }),
    ).toEqual({
      gdpr: { kind: "third-party", transfer: { ...SCC, regime: "US" } },
      second: { kind: "third-party", transfer: null },
    });
    expect(read({ kind: "third-party", country: "CH", safeguard: { second: "treaty" } })).toEqual({
      gdpr: {
        kind: "third-party",
        transfer: { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
      },
      second: { kind: "third-party", transfer: "treaty" },
    });
    expect(read({ kind: "third-party", country: "FR" })).toEqual({
      gdpr: { kind: "third-party", transfer: null },
      second: { kind: "third-party", transfer: null },
    });
  });

  it("refuses a safeguard given for a law that takes none in the country, or where no law does", () => {
    expect(
      refusal({
        kind: "third-party",
        country: "US",
        safeguard: { gdpr: "data-privacy-framework", second: "treaty" },
      }),
    ).toBe(
      `${AT}: recipient gives its safeguard for second, which takes none in US: leave second out`,
    );
    for (const safeguard of ["treaty", { gdpr: "certification" }, null]) {
      expect(refusal({ kind: "third-party", country: "FR", safeguard })).toBe(
        `${AT}: no law the app is under takes a safeguard in FR, so recipient takes none: remove it`,
      );
    }
  });

  it("refuses none given where a law takes one, naming the laws that do", () => {
    expect(refusal({ kind: "third-party", country: "IN" })).toBe(
      `${AT}: recipient gives no safeguard, and gdpr and second take one in IN: give each the safeguard the transfer rests on`,
    );
    expect(refusal({ kind: "third-party", country: "US" })).toBe(
      `${AT}: recipient gives no safeguard, and gdpr takes one in US: give it the safeguard the transfer rests on`,
    );
    expect(refusal({ kind: "third-party", country: "CH" })).toBe(
      `${AT}: recipient gives no safeguard, and second takes one in CH: give it the safeguard the transfer rests on`,
    );
  });

  it("refuses to leave a law unanswered, in its kind or in the safeguard it takes", () => {
    expect(refusal({ kind: { gdpr: "processor" }, country: "FR" })).toBe(
      `${AT}: recipient gives its kind under gdpr and leaves second unanswered: add second, or otherwise for the laws not named`,
    );
    expect(
      refusal({ kind: "third-party", country: "IN", safeguard: { gdpr: "certification" } }),
    ).toBe(
      `${AT}: recipient gives its safeguard under gdpr and leaves second unanswered: add second`,
    );
  });

  it("refuses a safeguard given alone or under otherwise, naming the laws that take one", () => {
    const RULE =
      "which rests on a rule or a contract of one law and answers for no other: give one per law,";
    const giving = (country: string, safeguard: unknown) =>
      refusal({ kind: "third-party", country, safeguard });
    expect(giving("IN", "standard-contractual-clauses")).toBe(
      `${AT}: recipient gives its safeguard "standard-contractual-clauses" alone, ${RULE} { gdpr: …, second: … }`,
    );
    expect(giving("US", "data-privacy-framework")).toBe(
      `${AT}: recipient gives its safeguard "data-privacy-framework" alone, ${RULE} { gdpr: … }`,
    );
    expect(giving("IN", { gdpr: "certification", otherwise: "treaty" })).toBe(
      `${AT}: recipient gives otherwise "treaty" for its safeguard, ${RULE} { gdpr: …, second: … }`,
    );
  });

  it("leaves a word to the law it is given to, which refuses it in its own words", () => {
    expect(refusal({ kind: "processor", country: "FR" })).toBe(
      `${AT}: second has no kind "processor"`,
    );
    expect(
      refusal({ kind: "third-party", country: "CH", safeguard: { second: "certification" } }),
    ).toBe(`${AT}: second takes no "certification" in CH`);
    expect(
      refusal({
        kind: "third-party",
        country: "IN",
        safeguard: { gdpr: "treaty", second: "treaty" },
      }),
    ).toBe(
      `${AT}: recipient.country IN is outside the European Economic Area and no adequacy decision of the European Commission covers it, and recipient.safeguard is "treaty": declare the safeguard the transfer rests on, one of "standard-contractual-clauses", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"`,
    );
  });

  it("refuses a kind or a safeguard given per law while the app is under one law", () => {
    const underOne = (field: string) =>
      `${AT}: recipient gives its ${field} per law, and the app is under one: give the value alone`;
    expect(refusal({ kind: { gdpr: "processor" }, country: "FR" }, [gdpr])).toBe(underOne("kind"));
    expect(
      refusal({ kind: "processor", country: "IN", safeguard: { gdpr: "certification" } }, [gdpr]),
    ).toBe(underOne("safeguard"));
    expect(
      refusal({ kind: "processor", country: "FR", safeguard: { otherwise: "certification" } }, [
        gdpr,
      ]),
    ).toBe(underOne("safeguard"));
  });

  it("leaves what a country asks of a safeguard to the law, under one", () => {
    expect(refusal({ kind: "processor", country: "FR", safeguard: "certification" }, [gdpr])).toBe(
      `${AT}: recipient.country FR is in the European Economic Area, so it takes no safeguard: remove it`,
    );
    expect(refusal({ kind: "processor", country: "IN" }, [gdpr])).toBe(
      `${AT}: recipient.country IN is outside the European Economic Area and no adequacy decision of the European Commission covers it: declare the safeguard the transfer rests on, one of "standard-contractual-clauses", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"`,
    );
  });
});

describe("portsWithLost", () => {
  const known = (port: string, implementation: string | null, over: object = {}) => ({
    port,
    implementation,
    categories: ["contact"],
    presumed: false,
    ...over,
  });
  const row = (port: string, implementation: string | null, over: object = {}) => ({
    port,
    implementation,
    categories: ["contact"],
    presumedThrough: 0,
    caughtUpThrough: 0,
    declaredAt: "t",
    ...over,
  });
  const mailer = { port: "customer.mailer", categories: ["contact"] };
  const audience = { port: "customers.audience", implementation: "ads", categories: ["contact"] };
  // What an app whose mailer is `chosen` declares on a database that holds `declared`.
  const withLost = (
    list: readonly ReturnType<typeof known>[],
    declared: readonly ReturnType<typeof row>[] = [],
    chosen = "mailchimp",
  ) =>
    portsWithLost({
      recipients: built({ mailer: CONTACT }, undefined, { "customer.mailer": chosen }),
      known: list,
      declared,
      categories,
    });

  it("declares what the app does when nothing was lost", () => {
    const own = declaredPorts(built({ mailer: CONTACT }));
    expect(withLost([])).toEqual({ ports: own, left: [] });
    expect(
      withLost(
        [known("customer.mailer", "mailchimp", { presumed: true })],
        [row("customer.mailer", "mailchimp")],
      ),
    ).toEqual({ ports: own, left: [] });
  });

  it("declares the chosen one as it stood, with every category it was declared with that the app has", () => {
    const mailchimp = known("customer.mailer", "mailchimp", {
      categories: ["gone", "invoices"],
      presumed: true,
    });
    const taken = {
      ...mailer,
      implementation: "mailchimp",
      categories: ["invoices", "contact"],
      presumed: true,
    };
    expect(withLost([mailchimp]).ports).toEqual([audience, taken]);
    // Held, but from before it was declared with the other.
    expect(withLost([mailchimp], [row("customer.mailer", "mailchimp")]).ports).toEqual([
      audience,
      taken,
    ]);
  });

  it("says the chosen one is not the first beside another, lost or held", () => {
    const later = { ...mailer, implementation: "mailchimp", presumed: false };
    expect(withLost([known("customer.mailer", null)]).ports).toEqual([
      later,
      audience,
      { ...mailer, implementation: null, presumed: false },
    ]);
    expect(withLost([], [row("customer.mailer", "brevo")]).ports).toEqual([later, audience]);
  });

  it("leaves out that nothing leaves through the one chosen beside those known", () => {
    expect(
      withLost([known("customer.mailer", "mailchimp", { presumed: true })], [], "memory").ports,
    ).toEqual([audience, { ...mailer, implementation: "mailchimp", presumed: true }]);
  });

  it("declares one whose file the app has not, so its dead letters say whom it could not tell", () => {
    const presumed = { presumed: true };
    expect(
      withLost([
        known("customer.mailer", "sendgrid", presumed),
        known("customer.mailer", "postmark", { presumed: true }),
      ]),
    ).toEqual({
      ports: [
        { ...mailer, implementation: "mailchimp", presumed: false },
        audience,
        { ...mailer, implementation: "sendgrid", presumed: true },
        { ...mailer, implementation: "postmark", presumed: true },
      ],
      left: [],
    });
  });

  it("leaves whole in the ledger a port the app has not", () => {
    const { ports, left } = withLost([
      known("customer.gone", "mailchimp", { presumed: true }),
      known("customer.gone", "brevo"),
      known("customer.sms", "twilio", { presumed: true }),
      known("customer.fax", "brevo"),
    ]);
    expect(ports.map(({ port }) => port)).toEqual(["customer.mailer", "customers.audience"]);
    expect(left).toEqual(["customer.gone", "customer.sms"]);
  });

  it("takes for held one still to be joined with the one it was renamed to", () => {
    const recipients = built({
      mailer: {
        ...handlers,
        sendsPersonalData: { categories: ["contact"], formerly: ["customer.sender"] },
      },
    });
    expect(
      portsWithLost({
        recipients,
        known: [
          known("customer.mailer", "mailchimp", {
            categories: ["contact", "invoices"],
            presumed: true,
          }),
        ],
        declared: [
          row("customer.mailer", "mailchimp", { presumedThrough: 4 }),
          row("customer.sender", "mailchimp", { categories: ["invoices"], presumedThrough: 2 }),
        ],
        categories,
      }),
    ).toEqual({ ports: declaredPorts(recipients), left: [] });
  });
});
