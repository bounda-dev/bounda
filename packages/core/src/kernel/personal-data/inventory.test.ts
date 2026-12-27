import { describe, expect, it } from "vitest";
import type { Config } from "../../config/types.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import { PARTIAL_ADEQUACY } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { gdpr } from "../laws/gdpr.ts";
import { lawSaying, under } from "../test-support.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { personalDataInventory } from "./inventory.ts";
import type { KeyWrapperDefinition } from "./key-wrapper.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore, type TenantKeySource } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const handlers = {
  onPersonalDataForgotten: () => {},
  onProcessingRestricted: () => {},
  onProcessingRestrictionLiftAnnounced: () => {},
  onProcessingRestrictionLifted: () => {},
  onPersonalDataRedacted: () => {},
  onTenantForgotten: () => {},
};

const noop = () => [];

// The decision as a transfer resting on it is told of.
const { safeguard: _, ...US_DECISION } = PARTIAL_ADEQUACY.US;

const registry = {
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      contact: {
        basis: "consent",
        retention: "730d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
        processedFor: ["direct-marketing"],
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
  aggregates: {
    customer: {
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.email(), { category: "contact" }),
              plan: z.enum(["free", "pro"]),
            }),
          begin: () => ({}),
        },
        customerNoted: {
          payload: ({ z }: EventPayloadArgs) => z.object({ summary: z.string(), age: z.number() }),
          evolve: ({ state }: { state: unknown }) => state,
        },
        customerTagged: {
          payload: ({ z }: EventPayloadArgs) => z.string(),
          evolve: ({ state }: { state: unknown }) => state,
        },
        planChanged: {
          evolve: ({ state }: { state: unknown }) => state,
        },
      },
      commands: {
        remindCustomer: {
          module: {
            payload: ({ z, personal, person, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: person(z.string()),
                email: personal(z.email()),
                template: notPersonal(z.string()),
              }),
            handler: noop,
          },
        },
      },
      policies: {},
      processes: {
        onboarding: {
          module: {
            config: () => ({ startedBy: [] }),
            state: ({ z, personal, person, deadline }: ProcessStateArgs) =>
              z.object({
                customerId: person(z.string()).nullable().default(null),
                billingAddress: personal(z.string(), { category: "invoices" })
                  .nullable()
                  .default(null),
                reminder: deadline(),
              }),
          },
          handlers: {},
        },
      },
      ports: {
        mailer: {
          brevo: {
            default: {},
            recipient: { name: "Brevo", kind: "processor", country: "FR" },
          },
          mailchimp: {
            default: {},
            recipient: {
              name: " Mailchimp ",
              kind: "processor",
              country: "US",
              safeguard: "standard-contractual-clauses",
            },
          },
          memory: { default: {}, recipient: null },
        },
        crm: { memory: { default: {} } },
        archive: { memory: { default: {} } },
        ledger: { memory: { default: {} } },
      },
      returns: {
        crm: {
          returnsPersonalData: {
            find: { persons: () => null, categories: ["invoices", "contact"] },
            ping: false,
          },
        },
        archive: {
          returnsPersonalData: {
            first: { persons: () => null, categories: ["contact"] },
            second: { persons: () => null, categories: ["contact"] },
          },
        },
        ledger: { returnsPersonalData: false },
      },
      recipients: {
        mailer: {
          ...handlers,
          sendsPersonalData: { categories: ["contact"] },
        },
      },
    },
  },
  readModels: {
    customers: {
      ports: { lookup: { memory: { default: {} } } },
      returns: {
        lookup: { returnsPersonalData: { persons: () => null, categories: ["contact"] } },
      },
      view: {
        fields: ({ f }: FieldsArgs) => ({
          id: f.string().primaryKey().notPersonal(),
          customerId: f.string().person(),
          email: f.string().personal({ category: "contact" }).index(),
          name: f.string().personal({ clear: true }),
          description: f.string(),
          total: f.number(),
        }),
      },
      projections: {},
      queries: {},
    },
    totals: {
      view: {
        fields: ({ f }: FieldsArgs) => ({ day: f.string().primaryKey().notPersonal() }),
        holdsPersonalData: false,
      },
      projections: {},
      queries: {},
    },
  },
  audit: { onPersonalDataAccess: () => {}, onHostRejection: () => {} },
} as unknown as Registry;

const config: Config = {
  ports: { customer: { mailer: "mailchimp" } },
  storage: memory(),
  readModels: { totals: memory() },
  runtime: {
    personalData: { retention: "2y" },
    deadLetters: { retention: "30d" },
    overrides: { customer: { snapshot: { every: 50 } } },
  },
};

// What a person's export holds back of an entry sealed under someone else too.
const TEXT_HELD = [
  { field: "errorMessage", reason: "rights-of-others" },
  { field: "errorStack", reason: "rights-of-others" },
];
const ANSWER_HELD = [
  { field: "idempotencyKey", reason: "rights-of-others" },
  { field: "outcome", reason: "rights-of-others" },
];

// Built in each test, which a mutation tool's run of that test sees.
describe("personalDataInventory", () => {
  it("names the version of its format first, so a reader learns it before anything else", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.version).toBe(4);
    expect(Object.keys(inventory)[0]).toBe("version");
  });

  it("says what each law the app is under asks, and what those it is drawn for do, refusing what is not its laws each once", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.laws).toEqual({
      gdpr: { article: "30", withheld: [{ reason: "rights-of-others", article: "15(4)" }] },
    });
    expect(personalDataInventory({ registry, config, laws: ["gdpr"] })).toEqual(inventory);
    const expected = 'one or more of "gdpr", the laws the app is under, each once';
    for (const laws of [["pipeda"], [], ["gdpr", "gdpr"], "gdpr"]) {
      expect(() => personalDataInventory({ registry, config, laws: laws as never })).toThrow(
        new ValidationError(
          `personalDataInventory needs the laws the record is drawn for: ${expected}`,
          [{ path: ["laws"], message: `Expected ${expected}` }],
        ),
      );
    }
  });

  it("is under the GDPR without a bounda.personal-data.ts", () => {
    const { personalData: _, ...bare } = registry;
    const unmarked = { ...bare, aggregates: {}, readModels: {} } as unknown as Registry;
    expect(
      personalDataInventory({ registry: unmarked, config: { storage: memory() } }).laws,
    ).toEqual({ gdpr: expect.objectContaining({ article: "30" }) });
  });

  it("lists every category with its basis, purposes, sources, the ports that return its data, retention, exemptions from erasure and how many fields it holds", () => {
    const inventory = personalDataInventory({ registry, config });
    const said = {
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    expect(inventory.categories).toEqual([
      {
        name: "default",
        laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } },
        purposes: [],
        processedFor: [],
        retired: false,
        holds: null,
        sources: [],
        ports: [],
        retention: "2y",
        fields: 2,
      },
      {
        name: "contact",
        ...said,
        processedFor: ["direct-marketing"],
        retired: false,
        laws: {
          gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] },
        },
        ports: ["customer.archive", "customer.crm", "customers.lookup"],
        retention: "730d",
        fields: 2,
      },
      {
        name: "invoices",
        ...said,
        processedFor: [],
        retired: false,
        laws: {
          gdpr: {
            basis: "legal-obligation",
            special: null,
            criminal: null,
            erasureExemptions: [{ exemption: "legal-obligation", article: "17(3)(b)" }],
          },
        },
        ports: ["customer.crm"],
        retention: "6y",
        fields: 1,
      },
    ]);
    expect(inventory.automatedDecisions).toEqual([]);
  });

  it("lists a retired category with its whole declaration, saying it is retired, holding no field", () => {
    const inventory = personalDataInventory({
      registry: {
        ...registry,
        personalData: {
          ...registry.personalData,
          categories: {
            ...registry.personalData?.categories,
            leads: {
              basis: "consent",
              retention: "90d",
              purposes: ["Reach people who asked to be called"],
              holds: ["identifiers"],
              sources: [{ kind: "third-party", name: "A broker" }],
              retired: true,
            },
          },
        },
      } as Registry,
      config,
    });
    expect(inventory.categories.at(-1)).toEqual({
      name: "leads",
      laws: { gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] } },
      purposes: ["Reach people who asked to be called"],
      processedFor: [],
      retired: true,
      holds: ["identifiers"],
      sources: [{ kind: "third-party", name: "A broker" }],
      ports: [],
      retention: "90d",
      fields: 0,
    });
  });

  it("lists the decisions the app makes about a person by automated means alone", () => {
    const scoring = {
      categories: ["contact"],
      logic: "A score of their answers",
      significance: "Whether they are offered the newsletter",
      consequences: "No newsletter",
      profiling: true,
      ground: "explicit-consent",
    } as const;
    const inventory = personalDataInventory({
      registry: {
        ...registry,
        personalData: { ...registry.personalData, automatedDecisions: { scoring } },
      } as Registry,
      config,
    });
    const { ground: _, ...decided } = scoring;
    expect(inventory.automatedDecisions).toEqual([
      { name: "scoring", ...decided, laws: { gdpr: { ground: "explicit-consent" } } },
    ]);
  });

  it("lists what holds personal data, whose, where and how it is kept", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.holders).toEqual([
      {
        kind: "event",
        laws: { gdpr: { transfer: null } },
        name: "customer.CustomerRegistered",
        person: null,
        fields: [{ name: "email", category: "contact", isNot: [], sealing: "sealed" }],
        stores: ["event-store", "snapshots"],
        database: "memory",
        location: null,
      },
      {
        kind: "command",
        laws: { gdpr: { transfer: null } },
        name: "customer.remindCustomer",
        person: "customerId",
        fields: [{ name: "email", category: "default", isNot: [], sealing: "sealed" }],
        stores: ["scheduled-commands", "dead-letters"],
        database: "memory",
        location: null,
      },
      {
        kind: "process-state",
        laws: { gdpr: { transfer: null } },
        name: "customer.onboarding",
        person: "customerId",
        fields: [{ name: "billingAddress", category: "invoices", isNot: [], sealing: "sealed" }],
        stores: ["event-store"],
        database: "memory",
        location: null,
      },
      {
        kind: "read-model",
        laws: { gdpr: { transfer: null } },
        name: "customers",
        person: "customerId",
        fields: [
          { name: "email", category: "contact", isNot: [], sealing: "sealed-indexed" },
          { name: "name", category: "default", isNot: [], sealing: "clear" },
        ],
        stores: ["read-model"],
        database: "memory",
        location: null,
      },
    ]);
  });

  it("lists the recipient of every implementation, saying which the configuration chooses and none of one nothing leaves the app through, and the records the runtime keeps with how long", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.recipients).toEqual([
      {
        port: "customer.mailer",
        implementation: "brevo",
        chosen: false,
        name: "Brevo",
        laws: { gdpr: { kind: "processor", transfer: null } },
        country: "FR",
        categories: ["contact"],
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        chosen: true,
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
        categories: ["contact"],
      },
    ]);
    expect(inventory.records).toEqual([
      {
        name: "personal-keys",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: null,
        withheld: [],
      },
      {
        name: "persons",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: null,
        withheld: [],
      },
      {
        name: "forgettings",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: null,
        withheld: [],
      },
      {
        name: "remembered-answers",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: "1d",
        withheld: ANSWER_HELD,
      },
      {
        name: "dead-letters",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: "30d",
        withheld: TEXT_HELD,
      },
      {
        name: "subscriber-failures",
        where: "memory",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: "30d",
        withheld: TEXT_HELD,
      },
      {
        name: "disclosures",
        where: "memory",
        location: null,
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
    ]);
    expect(inventory.security).toEqual({
      masterKey: false,
      tenantKeys: false,
      forgetLedger: false,
    });
  });

  it("tells where a database keeps what it holds as its location declares it", () => {
    const pinned = memory({ location: "eu" });
    const inventory = personalDataInventory({
      registry,
      config: {
        ...config,
        storage: pinned,
        readModels: { customers: pinned, totals: memory({ location: "eu" }) },
      },
    });
    expect(
      inventory.holders.map(({ name, database, location }) => [name, database, location]),
    ).toEqual([
      ["customer.CustomerRegistered", "memory", "eu"],
      ["customer.remindCustomer", "memory", "eu"],
      ["customer.onboarding", "memory", "eu"],
      ["customers", "memory", "eu"],
    ]);
    expect(inventory.records.map(({ name, location }) => [name, location])).toEqual([
      ["personal-keys", "eu"],
      ["persons", "eu"],
      ["forgettings", "eu"],
      ["remembered-answers", "eu"],
      ["dead-letters", "eu"],
      ["subscriber-failures", "eu"],
      ["disclosures", "eu"],
      ["access-log", null],
      ["host-log", null],
    ]);
    expect(inventory.findings.filter(({ kind }) => kind === "no-location")).toEqual([]);
    // Under a storage that declares none, each store says its own.
    const apart = personalDataInventory({
      registry,
      config: { ...config, readModels: { customers: memory({ location: "us" }) } },
    });
    expect(apart.holders.find(({ name }) => name === "customers")?.location).toBe("us");
    expect(apart.holders.find(({ name }) => name === "customer.onboarding")?.location).toBeNull();
  });

  it("tells each law of a store kept abroad with the safeguard the store gives that law", () => {
    // A law that reads as the GDPR does, under a name of its own.
    const second = lawSaying("second", {});
    const each = { gdpr: "certification", second: "standard-contractual-clauses" } as never;
    const options = { location: "in", safeguard: each } as const;
    const inventory = personalDataInventory({
      registry: {
        ...registry,
        // Its recipient abroad gives one safeguard alone, which two laws do not take.
        aggregates: {
          customer: {
            ...registry.aggregates.customer,
            ports: {
              ...registry.aggregates.customer?.ports,
              mailer: { mailchimp: { default: {}, recipient: null } },
            },
          },
        } as never,
        personalData: under(registry.personalData as never, [gdpr, second]),
      },
      config: {
        ...config,
        storage: memory({ location: "eu" }),
        readModels: { customers: memory(options) },
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", ...options }),
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, options),
            forgetLedger: {
              store: defineForgetLedger(() => createMemoryForgetLedgers().ledgerOf("t"), options),
            },
          },
        },
      },
    });
    const told = ({ name, laws }: { readonly name: string; readonly laws: object }) => [
      name,
      Object.entries(laws).map(([law, { transfer }]) => [
        law,
        transfer?.safeguard,
        transfer?.article,
      ]),
    ];
    const abroad = [
      ["gdpr", "certification", "46(2)(f)"],
      ["second", "standard-contractual-clauses", "46(2)(c)"],
    ];
    expect(inventory.holders.filter(({ location }) => location === "in").map(told)).toEqual([
      ["customers", abroad],
    ]);
    expect(inventory.records.filter(({ location }) => location === "in").map(told)).toEqual([
      ["master-key", abroad],
      ["tenant-keys", abroad],
      ["forget-ledger", abroad],
    ]);
  });

  it("draws the record of one law of several from what the app declares under all of them: that law's part of the whole record", () => {
    // A law that reads as the GDPR does, under a name of its own, and asks for one finding less.
    const second = lawSaying("second", {
      findings: gdpr.findings.filter((kind) => kind !== "no-basis"),
    });
    const each = { gdpr: "certification", second: "standard-contractual-clauses" } as never;
    const options = { location: "in", safeguard: each } as const;
    const { customer } = registry.aggregates;
    const personal = registry.personalData as unknown as {
      readonly categories: Readonly<Record<string, object>>;
    };
    const declared = {
      ...personal,
      categories: {
        ...personal.categories,
        contact: { ...personal.categories.contact, basis: { gdpr: "consent", second: "contract" } },
      },
      automatedDecisions: {
        scoring: {
          categories: ["contact"],
          logic: "A score of their answers",
          significance: "Whether they may pay later",
          consequences: "Paying upfront",
          profiling: true,
          ground: { gdpr: "explicit-consent", second: "contract" },
        },
      },
    };
    const drawn = (laws?: readonly string[]) =>
      personalDataInventory({
        registry: {
          ...registry,
          personalData: under(declared as never, [gdpr, second]),
          aggregates: {
            customer: {
              ...customer,
              ports: {
                ...customer?.ports,
                mailer: {
                  mailchimp: {
                    default: {},
                    recipient: {
                      name: "Mailchimp",
                      kind: { gdpr: "processor", second: "joint-controller" },
                      country: "US",
                      safeguard: { gdpr: "standard-contractual-clauses", second: "certification" },
                    },
                  },
                },
              },
            },
          },
        } as unknown as Registry,
        config: {
          ...config,
          storage: memory({ location: "eu" }),
          readModels: { customers: memory(options) },
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", ...options }),
              formerTenantKeys: [defineTenantKeyStore(createMemoryTenantKeyStore, options)],
            },
          },
        },
        laws: laws as never,
      });
    const whole = drawn();
    // What a law says of each thing the record tells, by the thing's name.
    const said = (things: readonly { readonly laws: object }[], law: string) =>
      things.map(({ laws }) => (laws as Readonly<Record<string, unknown>>)[law]);
    expect(said(whole.recipients, "gdpr")).toMatchObject([
      { kind: "processor", transfer: { safeguard: "standard-contractual-clauses" } },
    ]);
    expect(said(whole.recipients, "second")).toMatchObject([
      { kind: "joint-controller", transfer: { safeguard: "certification" } },
    ]);
    const abroad = whole.records.filter(({ location }) => location === "in");
    expect(abroad.map(({ name }) => name)).toEqual(["master-key", "tenant-keys"]);
    expect(
      said([...whole.holders.filter(({ location }) => location === "in"), ...abroad], "gdpr"),
    ).toMatchObject(
      Array(3).fill({ transfer: { safeguard: "certification", article: "46(2)(f)" } }),
    );
    expect(said(abroad, "second")).toMatchObject(
      Array(2).fill({ transfer: { safeguard: "standard-contractual-clauses" } }),
    );
    const contact = whole.categories.filter(({ name }) => name === "contact");
    expect(said(contact, "gdpr")).toMatchObject([{ basis: "consent" }]);
    expect(said(contact, "second")).toMatchObject([{ basis: "contract" }]);
    expect(said(whole.automatedDecisions, "gdpr")).toMatchObject([{ ground: "explicit-consent" }]);
    expect(said(whole.automatedDecisions, "second")).toMatchObject([{ ground: "contract" }]);
    expect(new Set(whole.findings.map(({ askedBy }) => askedBy.join(" ")))).toEqual(
      new Set(["gdpr", "gdpr second"]),
    );

    const partOf = (value: unknown, law: string): unknown => {
      if (Array.isArray(value)) return value.map((held) => partOf(held, law));
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, held]) => [
          key,
          key === "laws" ? { [law]: held[law] } : partOf(held, law),
        ]),
      );
    };
    // Whatever order they are asked in, the record tells them in the order the app declares them.
    const reversed = drawn(["second", "gdpr"]);
    expect(reversed).toEqual(whole);
    expect(Object.keys(reversed.laws)).toEqual(["gdpr", "second"]);
    expect(reversed.findings.map(({ askedBy }) => askedBy)).toEqual(
      whole.findings.map(({ askedBy }) => askedBy),
    );
    expect(() => drawn(["gdpr", "third"])).toThrow(
      'personalDataInventory needs the laws the record is drawn for: one or more of "gdpr", "second", the laws the app is under, each once',
    );
    for (const law of ["gdpr", "second"]) {
      expect(drawn([law])).toEqual({
        ...(partOf(whole, law) as typeof whole),
        findings: whole.findings
          .filter(({ askedBy }) => askedBy.includes(law as never))
          .map((finding) => ({ ...finding, askedBy: [law] })),
      });
    }
  });

  it("names the transfer of every store kept out of the storage's location, with its safeguard, regime and partial decision", () => {
    const inventory = personalDataInventory({
      registry,
      config: {
        ...config,
        storage: memory({ location: "eu" }),
        readModels: { customers: memory({ location: "ch" }) },
        runtime: {
          personalData: {
            keyWrapper: masterKey({
              from: "BOUNDA_MASTER_KEY",
              location: "us",
              safeguard: "standard-contractual-clauses",
            }),
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, { location: "ch" }),
            forgetLedger: {
              store: defineForgetLedger(() => createMemoryForgetLedgers().ledgerOf("t"), {
                location: "fedramp",
                safeguard: "data-privacy-framework",
              }),
            },
          },
        },
      },
    });
    expect(
      inventory.holders.map(({ name, location, laws }) => [name, location, laws.gdpr.transfer]),
    ).toEqual([
      ["customer.CustomerRegistered", "eu", null],
      ["customer.remindCustomer", "eu", null],
      ["customer.onboarding", "eu", null],
      [
        "customers",
        "ch",
        { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
      ],
    ]);
    expect(
      inventory.records.map(({ name, location, laws }) => [name, location, laws.gdpr.transfer]),
    ).toEqual([
      ["personal-keys", "eu", null],
      ["persons", "eu", null],
      ["forgettings", "eu", null],
      ["remembered-answers", "eu", null],
      ["dead-letters", "eu", null],
      ["subscriber-failures", "eu", null],
      ["disclosures", "eu", null],
      [
        "master-key",
        "us",
        {
          safeguard: "standard-contractual-clauses",
          article: "46(2)(c)",
          regime: "US",
          partialAdequacy: null,
        },
      ],
      [
        "tenant-keys",
        "ch",
        { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
      ],
      [
        "forget-ledger",
        "fedramp",
        {
          safeguard: "data-privacy-framework",
          article: "45",
          regime: "US",
          partialAdequacy: US_DECISION,
        },
      ],
      ["access-log", null, null],
      ["host-log", null, null],
    ]);
    expect(inventory.findings.filter(({ kind }) => kind === "no-location")).toEqual([]);
  });

  it("refuses a recipient whose transfer the app would refuse, naming no decision it does not rest on", () => {
    const declaring = (recipient: object): Registry => {
      const customer = registry.aggregates.customer as unknown as {
        readonly ports: Readonly<Record<string, object>>;
      };
      return {
        ...registry,
        aggregates: {
          ...registry.aggregates,
          customer: {
            ...registry.aggregates.customer,
            ports: {
              ...customer.ports,
              mailer: { ...customer.ports.mailer, mailchimp: { default: {}, recipient } },
            },
          },
        },
      } as unknown as Registry;
    };
    const mailchimp = {
      name: "Mailchimp",
      kind: "processor",
      country: "US",
    };
    expect(() => personalDataInventory({ registry: declaring(mailchimp), config })).toThrow(
      new ConfigurationError(
        'Port customer.mailer, implementation "mailchimp": recipient.country US has an adequacy decision, Commission Implementing Decision (EU) 2023/1795, for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: once you verified the recipient is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material, declare safeguard: "data-privacy-framework", or the one the transfer rests on otherwise: one of "standard-contractual-clauses", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"',
      ),
    );
    const certified = personalDataInventory({
      registry: declaring({ ...mailchimp, safeguard: "data-privacy-framework" }),
      config,
    });
    expect(
      certified.recipients.find(({ name }) => name === "Mailchimp")?.laws.gdpr.transfer,
    ).toEqual({
      safeguard: "data-privacy-framework",
      article: "45",
      regime: "US",
      partialAdequacy: US_DECISION,
    });
  });

  it("refuses a store kept elsewhere than a storage that declares a location, as the app does", () => {
    expect(() =>
      personalDataInventory({
        registry,
        config: {
          ...config,
          storage: memory({ location: "eu" }),
          readModels: { customers: memory() },
        },
      }),
    ).toThrow(
      'readModels.customers declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so give its memory() location: "eu"',
    );
  });

  it("refuses a configuration its adapters refuse, as the app does at start", () => {
    const refusing = {
      ...memory(),
      check: () => {
        throw new ConfigurationError("The read model customers is kept in another jurisdiction");
      },
    };
    expect(() =>
      personalDataInventory({
        registry,
        config: { ...config, readModels: { customers: refusing } },
      }),
    ).toThrow("The read model customers is kept in another jurisdiction");
  });

  it("lists the fields declared not personal", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.notPersonal).toEqual([
      { kind: "command", name: "customer.remindCustomer", field: "template" },
      { kind: "read-model", name: "customers", field: "id" },
      { kind: "read-model", name: "totals", field: "day" },
    ]);
  });

  it("lists every field without a mark: those that hold no text, a process's moments and those the findings name", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.unmarked).toEqual([
      { kind: "event", name: "customer.CustomerRegistered", field: "plan" },
      { kind: "event", name: "customer.CustomerNoted", field: "summary" },
      { kind: "event", name: "customer.CustomerNoted", field: "age" },
      { kind: "process-state", name: "customer.onboarding", field: "reminder" },
      { kind: "read-model", name: "customers", field: "description" },
      { kind: "read-model", name: "customers", field: "total" },
    ]);
  });

  it("lists each field of every holder once, as personal, the person, not personal or not marked", () => {
    const inventory = personalDataInventory({ registry, config });
    const listed = [
      ...inventory.holders.flatMap(({ name, person, fields }) => [
        ...(person === null ? [] : [`${name}.${person}`]),
        ...fields.map((field) => `${name}.${field.name}`),
      ]),
      ...inventory.notPersonal.map(({ name, field }) => `${name}.${field}`),
      ...inventory.unmarked.map(({ name, field }) => `${name}.${field}`),
    ].sort();
    expect(listed).toEqual(
      [
        "customer.CustomerRegistered.email",
        "customer.CustomerRegistered.plan",
        "customer.CustomerNoted.summary",
        "customer.CustomerNoted.age",
        "customer.remindCustomer.customerId",
        "customer.remindCustomer.email",
        "customer.remindCustomer.template",
        "customer.onboarding.customerId",
        "customer.onboarding.billingAddress",
        "customer.onboarding.reminder",
        "customers.id",
        "customers.customerId",
        "customers.email",
        "customers.name",
        "customers.description",
        "customers.total",
        "totals.day",
      ].sort(),
    );
  });

  it("reports what keeps the record from being complete", () => {
    const inventory = personalDataInventory({ registry, config });
    expect(inventory.findings.map(({ kind, holder, field }) => ({ kind, holder, field }))).toEqual([
      { kind: "unclassified", holder: "customer.CustomerNoted", field: "summary" },
      { kind: "looks-personal", holder: "customer.CustomerNoted", field: "age" },
      { kind: "unmarkable", holder: "customer.CustomerTagged", field: null },
      { kind: "unclassified", holder: "customers", field: "description" },
      { kind: "no-basis", holder: "customer.remindCustomer", field: "email" },
      { kind: "no-basis", holder: "customers", field: "name" },
      { kind: "no-location", holder: null, field: null },
    ]);
    expect(inventory.findings[4]?.message).toBe(
      'customer.remindCustomer: field "email" is in the default category, which declares no legal basis, purpose or source; declare categories in bounda.personal-data.ts and give the field one',
    );
    expect(inventory.findings[6]?.message).toBe(
      "storage declares no location, so the record cannot say where it is kept, nor whether keeping it there is a transfer out of the European Economic Area (article 30(1)(e)); declare one through the options of its memory()",
    );
    expect(inventory.findings[0]?.message).toBe(
      'customer.CustomerNoted: field "summary" can hold text and is not marked; mark it personal or notPersonal',
    );
    expect(inventory.findings[2]?.message).toBe(
      "customer.CustomerTagged: can hold text no mark reaches; make it an object that keeps only the keys it declares, and mark its fields",
    );
    expect(inventory.findings[1]?.message).toBe(
      'customer.CustomerNoted: field "age" is named like personal data ("age") and is not marked; mark it personal or notPersonal',
    );
  });

  const said = { retention: "1y", purposes: ["Treat them"], sources: ["data-subject"] };
  const care = {
    basis: "contract",
    ...said,
    holds: ["health"],
    special: { condition: "explicit-consent" },
  };
  const record = {
    basis: "legal-obligation",
    ...said,
    holds: ["criminal-records"],
    criminal: { authority: "law" },
  };
  const contact = { basis: "contract", ...said, holds: ["identifiers"] };

  interface PatientArgs {
    readonly payload: (args: EventPayloadArgs) => unknown;
    readonly fields?: (args: FieldsArgs) => unknown;
    readonly automatedDecisions?: object;
  }

  const ofPatient = ({ payload, fields, automatedDecisions = {} }: PatientArgs) =>
    personalDataInventory({
      registry: {
        personalData: {
          laws: ["gdpr"],
          automatedDecisions,
          categories: { care, record, contact },
        },
        aggregates: {
          patient: {
            events: { patientAdmitted: { payload, begin: () => ({}) } },
            commands: {},
            policies: {},
            processes: {},
          },
        },
        readModels:
          fields === undefined
            ? {}
            : { patients: { view: { fields }, projections: {}, queries: {} } },
      } as unknown as Registry,
      config: { storage: memory(), runtime: { telemetry: { errorText: "omit" } } },
    });

  const undeclaredOf = (inventory: ReturnType<typeof ofPatient>) =>
    inventory.findings.filter(({ kind }) => kind === "looks-undeclared");

  it("lists what each category holds, with the special categories of data and the criminal data the GDPR sees in it", () => {
    const triage = {
      categories: ["care"],
      logic: "A score of their symptoms",
      significance: "How soon they are seen",
      consequences: "A later appointment",
      profiling: true,
      ground: "explicit-consent",
      measures: "A nurse reviews it",
    };
    const inventory = ofPatient({
      payload: ({ z }) => z.object({}),
      automatedDecisions: { triage },
    });
    expect(
      inventory.categories.map(({ name, holds, laws: { gdpr } }) => [
        name,
        holds,
        gdpr.special,
        gdpr.criminal,
      ]),
    ).toEqual([
      ["default", null, null, null],
      ["care", ["health"], { kinds: ["health"], condition: "explicit-consent" }, null],
      ["record", ["criminal-records"], null, { authority: "law" }],
      ["contact", ["identifiers"], null, null],
    ]);
    const { ground, ...decided } = triage;
    expect(inventory.automatedDecisions).toEqual([
      { name: "triage", ...decided, laws: { gdpr: { ground } } },
    ]);
  });

  it("reports a personal field named like a kind of data its category does not say it holds", () => {
    const inventory = ofPatient({
      payload: ({ z, personal }) =>
        z.object({
          healthNote: personal(z.string(), { category: "care" }),
          medicalRecordId: personal(z.string(), { category: "care" }),
          allergies: personal(z.string(), { category: "contact" }),
          religion: personal(z.string(), { category: "care" }),
          criminalRecord: personal(z.string(), { category: "record" }),
          priorConviction: personal(z.string(), { category: "record" }),
          conviction: personal(z.string(), { category: "care" }),
          healthOffence: personal(z.string(), { category: "care" }),
          passportNumber: personal(z.string(), { category: "contact" }),
          sexLife: personal(z.string()),
          email: personal(z.string(), { category: "contact" }),
          // A category the file does not declare, as only a project that skipped the type check
          // can have.
          diagnosis: personal(z.string(), { category: "undeclared" as "record" }),
        }),
      fields: ({ f }) => ({
        id: f.string().primaryKey().person(),
        medicalNotes: f.string().personal({ clear: true }),
      }),
    });
    const naming = (kinds: string, isNot: string, word: string, category: string) =>
      `is named like ${kinds} ("${word}"), which its category, "${category}", does not say it holds; name it in the holds of a category in bounda.personal-data.ts and give the field that category, or mark the field with isNot: [${isNot}] when it holds nothing of the kind`;
    const health = ["health or health-ids", '"health", "health-ids"'] as const;
    expect(undeclaredOf(inventory).map(({ message }) => message)).toEqual([
      `patient.PatientAdmitted: field "allergies" ${naming(...health, "allergies", "contact")}`,
      `patient.PatientAdmitted: field "religion" ${naming("beliefs", '"beliefs"', "religion", "care")}`,
      `patient.PatientAdmitted: field "conviction" ${naming("beliefs or criminal-records", '"beliefs", "criminal-records"', "conviction", "care")}`,
      `patient.PatientAdmitted: field "healthOffence" ${naming("criminal-records", '"criminal-records"', "offence", "care")}`,
      `patient.PatientAdmitted: field "passportNumber" ${naming("government-ids", '"government-ids"', "passport", "contact")}`,
      `patient.PatientAdmitted: field "sexLife" ${naming("sexuality", '"sexuality"', "sexlife", "default")}`,
      `patient.PatientAdmitted: field "diagnosis" ${naming(...health, "diagnosis", "undeclared")}`,
      `patients: field "medicalNotes" ${naming(...health, "medical", "default")}`,
    ]);
    expect(undeclaredOf(inventory)[0]).toMatchObject({
      holder: "patient.PatientAdmitted",
      field: "allergies",
      askedBy: ["gdpr"],
    });
  });

  it("takes a field's isNot as the answer to what its name suggests, kind by kind, and lists it", () => {
    const inventory = ofPatient({
      payload: ({ z, personal }) =>
        z.object({
          passportColor: personal(z.string(), { category: "contact", isNot: ["government-ids"] }),
          healthClub: personal(z.string(), {
            category: "contact",
            isNot: ["health", "health-ids"],
          }),
          conviction: personal(z.string(), { category: "contact", isNot: ["criminal-records"] }),
          healthOffence: personal(z.string(), {
            category: "contact",
            isNot: ["health", "health-ids"],
          }),
          allergies: personal(z.string(), { category: "contact", isNot: ["genetic"] }),
        }),
      fields: ({ f }) => ({
        id: f.string().primaryKey().person(),
        gpsModel: f
          .string()
          .personal({ category: "contact", isNot: ["location", "approximate-location"] }),
        nationality: f.string().personal({ category: "contact" }),
      }),
    });
    expect(
      undeclaredOf(inventory).map(({ field, message }) => [
        field,
        message.slice(message.indexOf("is named"), message.indexOf(", which")),
      ]),
    ).toEqual([
      ["conviction", 'is named like beliefs ("conviction")'],
      ["healthOffence", 'is named like criminal-records ("offence")'],
      ["allergies", 'is named like health or health-ids ("allergies")'],
      ["nationality", 'is named like citizenship-or-immigration ("nationality")'],
    ]);
    expect(
      inventory.holders.flatMap(({ fields }) => fields.map(({ name, isNot }) => [name, isNot])),
    ).toEqual([
      ["passportColor", ["government-ids"]],
      ["healthClub", ["health", "health-ids"]],
      ["conviction", ["criminal-records"]],
      ["healthOffence", ["health", "health-ids"]],
      ["allergies", ["genetic"]],
      ["gpsModel", ["location", "approximate-location"]],
      ["nationality", []],
    ]);
  });

  it("finds nothing to report in an app that classifies every field", () => {
    const clean = personalDataInventory({
      registry: {
        aggregates: {
          order: {
            events: {
              orderPlaced: {
                payload: ({ z, notPersonal }: EventPayloadArgs) =>
                  z.object({ sku: notPersonal(z.string()), quantity: z.int() }),
                begin: () => ({}),
              },
            },
            commands: {},
            policies: {},
            processes: {},
          },
        },
        readModels: {},
      } as unknown as Registry,
      config: { storage: memory(), runtime: { telemetry: { errorText: "omit" } } },
    });
    expect(clean.findings).toEqual([]);
    expect(clean.holders).toEqual([]);
    expect(clean.records.map(({ name }) => name)).toEqual([
      "personal-keys",
      "persons",
      "forgettings",
      "remembered-answers",
      "dead-letters",
      "subscriber-failures",
    ]);
  });

  it("reports logs that carry the text of errors", () => {
    const { findings } = personalDataInventory({
      registry: { aggregates: {}, readModels: {} } as unknown as Registry,
      config: { storage: memory(), runtime: { telemetry: { errorText: "include" } } },
    });
    expect(findings).toEqual([
      {
        kind: "error-text",
        holder: null,
        field: null,
        message:
          'runtime.telemetry.errorText is "include": logs and spans carry the text of errors, which may quote personal data no forgetting reaches',
        askedBy: ["gdpr"],
      },
    ]);
  });

  it("keeps an event of an aggregate without snapshots in the event store alone, and tells the ledger's time", () => {
    const { holders, records, findings, security } = personalDataInventory({
      registry: {
        aggregates: {
          member: {
            events: {
              joined: {
                payload: ({ z, personal }: EventPayloadArgs) =>
                  z.object({ name: personal(z.string()) }),
                begin: () => ({}),
              },
              left: {
                payload: ({ z, person }: EventPayloadArgs) =>
                  z.object({ referrerId: person(z.string()) }),
                evolve: ({ state }: { state: unknown }) => state,
              },
            },
            commands: { leave: { module: { handler: noop } } },
            policies: {},
            processes: {
              offboarding: { module: { config: () => ({ startedBy: [] }) }, handlers: {} },
            },
          },
        },
        readModels: {
          members: {
            view: {
              fields: ({ f }: FieldsArgs) => ({
                memberId: f.string().primaryKey().person(),
                name: f.string().personal(),
              }),
            },
            projections: {},
            queries: {},
          },
          visits: {
            view: {
              fields: ({ f }: FieldsArgs) => ({ memberId: f.string().primaryKey().person() }),
            },
            projections: {},
            queries: {},
          },
          notes: {
            view: {
              fields: ({ f }: FieldsArgs) => ({
                id: f.string().primaryKey().notPersonal(),
                text: f.string().personal(),
              }),
            },
            projections: {},
            queries: {},
          },
        },
      } as unknown as Registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: memory(),
            forgetLedger: { store: memory(), keepFor: "400d" },
          },
        },
      },
    });
    expect(holders).toEqual([
      {
        kind: "event",
        laws: { gdpr: { transfer: null } },
        name: "member.Joined",
        person: null,
        fields: [{ name: "name", category: "default", isNot: [], sealing: "sealed" }],
        stores: ["event-store"],
        database: "memory",
        location: null,
      },
      {
        kind: "event",
        laws: { gdpr: { transfer: null } },
        name: "member.Left",
        person: "referrerId",
        fields: [],
        stores: ["event-store"],
        database: "memory",
        location: null,
      },
      {
        kind: "read-model",
        laws: { gdpr: { transfer: null } },
        name: "members",
        person: "memberId",
        fields: [{ name: "name", category: "default", isNot: [], sealing: "sealed" }],
        stores: ["read-model"],
        database: "memory",
        location: null,
      },
      {
        kind: "read-model",
        laws: { gdpr: { transfer: null } },
        name: "visits",
        person: "memberId",
        fields: [],
        stores: ["read-model"],
        database: "memory",
        location: null,
      },
      {
        kind: "read-model",
        laws: { gdpr: { transfer: null } },
        name: "notes",
        person: null,
        fields: [{ name: "text", category: "default", isNot: [], sealing: "sealed" }],
        stores: ["read-model"],
        database: "memory",
        location: null,
      },
    ]);
    expect(records).toContainEqual({
      name: "forget-ledger",
      where: "forget-ledger",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: "400d",
      withheld: [],
    });
    // Bounded by default, as data protection by default asks (article 25(2)).
    expect(records).toContainEqual({
      name: "dead-letters",
      where: "memory",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: "30d",
      withheld: TEXT_HELD,
    });
    expect(records).toContainEqual({
      name: "master-key",
      where: "key-wrapper",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
    expect(records).toContainEqual({
      name: "tenant-keys",
      where: "tenant-keys",
      location: null,
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
    expect(security).toEqual({ masterKey: true, tenantKeys: true, forgetLedger: true });
    const unplaced = (path: string) =>
      `${path} declares no location, so the record cannot say where it is kept, nor whether keeping it there is a transfer out of the European Economic Area (article 30(1)(e)); declare one through the options of its memory()`;
    expect(findings.map(({ message }) => message)).toEqual([
      ...[
        ["member.Joined", "name"],
        ["members", "name"],
        ["notes", "text"],
      ].map(
        ([holder, field]) =>
          `${holder}: field "${field}" is in the default category, which declares no legal basis, purpose or source; declare categories in bounda.personal-data.ts and give the field one`,
      ),
      unplaced("storage"),
      `${unplaced("runtime.personalData.keyWrapper").slice(0, -"the options of its memory()".length)}masterKey({ from, location }) or defineKeyWrapper(create, { location })`,
      unplaced("runtime.personalData.tenantKeys"),
      unplaced("runtime.personalData.forgetLedger.store"),
    ]);
  });

  it("states where the master key is kept, as its key wrapper declares it", () => {
    const recordOf = (keyWrapper: KeyWrapperDefinition) =>
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory(), runtime: { personalData: { keyWrapper } } },
      }).records.find(({ name }) => name === "master-key");
    expect(recordOf(masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }))).toEqual({
      name: "master-key",
      where: "key-wrapper",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
    expect(recordOf(masterKey({ from: "BOUNDA_MASTER_KEY" }))?.location).toBeNull();
    expect(
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory() },
      }).records.find(({ name }) => name === "master-key"),
    ).toBeUndefined();
  });

  it("states where the tenant key store keeps the keys, as it declares it", () => {
    const recordOf = (tenantKeys: TenantKeySource) =>
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory(), runtime: { personalData: { tenantKeys } } },
      }).records.find(({ name }) => name === "tenant-keys");
    const keys = () => createMemoryTenantKeyStore();
    expect(recordOf(defineTenantKeyStore(keys, { location: "eu" }))).toEqual({
      name: "tenant-keys",
      where: "tenant-keys",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
    expect(recordOf(defineTenantKeyStore(keys))?.location).toBeNull();
    expect(recordOf(memory({ location: "us" }))?.location).toBe("us");
  });

  it("lists every store a tenant's key was kept in before, where it declares it is, and finds those that declare nothing", () => {
    const keys = () => createMemoryTenantKeyStore();
    const inventory = personalDataInventory({
      registry: { aggregates: {}, readModels: {} },
      config: {
        storage: memory({ location: "eu" }),
        runtime: {
          personalData: {
            tenantKeys: defineTenantKeyStore(keys, { location: "eu" }),
            formerTenantKeys: [
              defineTenantKeyStore(keys, { location: "eu" }),
              defineTenantKeyStore(keys),
            ],
          },
        },
      },
    });
    expect(inventory.records.filter(({ name }) => name === "tenant-keys")).toEqual([
      {
        name: "tenant-keys",
        where: "tenant-keys",
        location: "eu",
        laws: { gdpr: { transfer: null } },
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
        name: "tenant-keys",
        where: "former-tenant-keys",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: null,
        withheld: [],
      },
    ]);
  });

  it("lists a former store once, and none that is the store in force named again", () => {
    const keys = () => createMemoryTenantKeyStore();
    const inForce = defineTenantKeyStore(keys);
    const former = defineTenantKeyStore(keys);
    const inventory = personalDataInventory({
      registry: { aggregates: {}, readModels: {} },
      config: {
        storage: memory(),
        runtime: {
          personalData: { tenantKeys: inForce, formerTenantKeys: [inForce, former, former] },
        },
      },
    });
    expect(
      inventory.records.filter(({ name }) => name === "tenant-keys").map(({ where }) => where),
    ).toEqual(["tenant-keys", "former-tenant-keys"]);
  });

  it("lists every ledger a tenant's entries were kept in before, once, kept as long as the ledger in force keeps them", () => {
    const ledgerOf = () => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const inForce = defineForgetLedger(ledgerOf);
    const placed = defineForgetLedger(ledgerOf, { location: "eu" });
    const unplaced = defineForgetLedger(ledgerOf);
    const ledgers = (personalData: Config["runtime"] & object) =>
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory(), runtime: personalData },
      }).records.filter(({ name }) => name === "forget-ledger");
    expect(
      ledgers({
        personalData: {
          forgetLedger: { store: inForce, keepFor: "35d" },
          formerForgetLedgers: [placed, unplaced, placed],
        },
      }),
    ).toEqual([
      {
        name: "forget-ledger",
        where: "forget-ledger",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: "35d",
        withheld: [],
      },
      {
        name: "forget-ledger",
        where: "former-forget-ledgers",
        location: "eu",
        laws: { gdpr: { transfer: null } },
        keptFor: "35d",
        withheld: [],
      },
      {
        name: "forget-ledger",
        where: "former-forget-ledgers",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: "35d",
        withheld: [],
      },
    ]);
    // Without a ledger in force, nothing prunes a former one: kept until the tenant is forgotten.
    expect(ledgers({ personalData: { formerForgetLedgers: [unplaced] } })).toEqual([
      {
        name: "forget-ledger",
        where: "former-forget-ledgers",
        location: null,
        laws: { gdpr: { transfer: null } },
        keptFor: null,
        withheld: [],
      },
    ]);
  });

  it("reports each store of personal data that declares no location, by what declares it", () => {
    const ledgerInForce = defineForgetLedger(() =>
      createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT),
    );
    const ledgerFormer = defineForgetLedger(() =>
      createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT),
    );
    const members = {
      aggregates: {},
      readModels: {
        members: {
          view: {
            fields: ({ f }: FieldsArgs) => ({ memberId: f.string().primaryKey().person() }),
          },
          projections: {},
          queries: {},
        },
        visits: {
          view: { fields: ({ f }: FieldsArgs) => ({ id: f.string().primaryKey().notPersonal() }) },
          projections: {},
          queries: {},
        },
      },
    } as unknown as Registry;
    const unplaced = (config: Config) =>
      personalDataInventory({ registry: members, config })
        .findings.filter(({ kind }) => kind === "no-location")
        .map(({ message }) => message.slice(message.lastIndexOf("; ") + 2));
    expect(
      unplaced({
        storage: memory({ location: "us" }),
        readModels: { members: memory({ location: "us" }), visits: memory({ location: "us" }) },
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "us" }),
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, { location: "us" }),
            forgetLedger: {
              store: defineForgetLedger(
                () => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT),
                {
                  location: "us",
                },
              ),
            },
          },
        },
      }),
    ).toEqual([]);
    expect(
      personalDataInventory({ registry: members, config: { storage: memory() } }).findings.map(
        ({ message }) => message.slice(0, message.indexOf(" declares")),
      ),
    ).toEqual(["storage"]);
    // A read model that holds no personal data says nothing about persons, wherever it is.
    expect(
      personalDataInventory({
        registry: members,
        config: {
          storage: memory(),
          readModels: { members: memory(), visits: memory() },
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore),
              formerTenantKeys: [
                defineTenantKeyStore(createMemoryTenantKeyStore, { location: "eu" }),
                memory(),
              ],
              forgetLedger: {
                store: defineForgetLedger(() =>
                  createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT),
                ),
              },
              formerForgetLedgers: [
                defineForgetLedger(() => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT), {
                  location: "eu",
                }),
                defineForgetLedger(() => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT)),
              ],
            },
          },
        },
      }).findings.map(({ message }) => message.slice(0, message.indexOf(" declares"))),
    ).toEqual([
      "storage",
      "readModels.members",
      "runtime.personalData.keyWrapper",
      "runtime.personalData.tenantKeys",
      "runtime.personalData.formerTenantKeys[1]",
      "runtime.personalData.forgetLedger.store",
      "runtime.personalData.formerForgetLedgers[1]",
    ]);
    expect(
      unplaced({
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore),
            formerTenantKeys: [defineTenantKeyStore(createMemoryTenantKeyStore)],
            forgetLedger: { store: ledgerInForce },
            // Named twice, reported once.
            formerForgetLedgers: [ledgerFormer, ledgerFormer],
          },
        },
      }),
    ).toEqual([
      "declare one through the options of its memory()",
      "declare one through masterKey({ from, location }) or defineKeyWrapper(create, { location })",
      "declare one through defineTenantKeyStore(create, { location })",
      "declare one through defineTenantKeyStore(create, { location })",
      "declare one through defineForgetLedger(create, { location })",
      "declare one through defineForgetLedger(create, { location })",
    ]);
    // One database under two names is one place to declare.
    const shared = memory();
    expect(
      personalDataInventory({
        registry: members,
        config: { storage: shared, readModels: { members: shared } },
      }).findings.map(({ message }) => message.slice(0, message.indexOf(" declares"))),
    ).toEqual(["storage"]);
    // Only a read model is kept on a database of readModels, whatever else shares its name.
    expect(
      personalDataInventory({
        registry,
        config: { ...config, readModels: { "customer.CustomerRegistered": memory() } },
      })
        .findings.filter(({ kind }) => kind === "no-location")
        .map(({ message }) => message.slice(0, message.indexOf(" declares"))),
    ).toEqual(["storage"]);
    // A disclosure names its person in storage, though no field of the app is personal.
    expect(
      personalDataInventory({
        registry: {
          aggregates: {
            customer: {
              events: {},
              commands: {},
              policies: {},
              processes: {},
              ports: {
                mailer: {
                  post: {
                    default: {},
                    recipient: { name: "Mailer", kind: "processor", country: "DE" },
                  },
                },
              },
              recipients: {
                mailer: {
                  ...handlers,
                  sendsPersonalData: { categories: [] },
                },
              },
            },
          },
          readModels: {},
        } as unknown as Registry,
        config: { storage: memory() },
      }).findings.map(({ message }) => message.slice(0, message.indexOf(" declares"))),
    ).toEqual(["storage"]);
    // Nothing personal, nothing to place.
    expect(
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory() },
      }).findings,
    ).toEqual([]);
  });

  it("states where the forget ledger keeps its entries, as its store declares it", () => {
    const recordOf = (store: ForgetLedgerSource) =>
      personalDataInventory({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: memory(), runtime: { personalData: { forgetLedger: { store } } } },
      }).records.find(({ name }) => name === "forget-ledger");
    const ledger = () => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    expect(recordOf(defineForgetLedger(ledger, { location: "eu" }))).toEqual({
      name: "forget-ledger",
      where: "forget-ledger",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
    expect(recordOf(defineForgetLedger(ledger))?.location).toBeNull();
    expect(recordOf(memory({ location: "us" }))?.location).toBe("us");
  });

  it("reports each personal field without a basis on its own, naming its holder and field", () => {
    const { findings } = personalDataInventory({
      registry: {
        aggregates: {},
        readModels: {
          members: {
            view: {
              fields: ({ f }: FieldsArgs) => ({
                memberId: f.string().primaryKey().person(),
                name: f.string().personal(),
                nickname: f.string().personal({ clear: true }),
              }),
            },
            projections: {},
            queries: {},
          },
        },
      } as unknown as Registry,
      config: { storage: memory({ location: "eu" }) },
    });
    expect(findings).toEqual([
      {
        kind: "no-basis",
        holder: "members",
        field: "name",
        message:
          'members: field "name" is in the default category, which declares no legal basis, purpose or source; declare categories in bounda.personal-data.ts and give the field one',
        askedBy: ["gdpr"],
      },
      {
        kind: "no-basis",
        holder: "members",
        field: "nickname",
        message:
          'members: field "nickname" is in the default category, which declares no legal basis, purpose or source; declare categories in bounda.personal-data.ts and give the field one',
        askedBy: ["gdpr"],
      },
    ]);
  });

  it("refuses a payload that names two persons, as the app does", () => {
    expect(() =>
      personalDataInventory({
        registry: {
          aggregates: {
            order: {
              events: {
                orderShared: {
                  payload: ({ z, person }: EventPayloadArgs) =>
                    z.object({ from: person(z.string()), to: person(z.string()) }),
                  begin: () => ({}),
                },
              },
              commands: {},
              policies: {},
              processes: {},
            },
          },
          readModels: {},
        } as unknown as Registry,
        config: { storage: memory() },
      }),
    ).toThrow(
      'order.OrderShared: marks "from" and "to" with person; a payload names at most one person',
    );
  });
});
