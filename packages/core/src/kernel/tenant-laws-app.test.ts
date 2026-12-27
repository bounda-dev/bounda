import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { resolveConfig } from "../config/schema.ts";
import type { Config } from "../config/types.ts";
import { memory } from "../memory/index.ts";
import type { FadpCategory, FadpExport } from "../modules/fadp.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import type { FieldsArgs } from "../modules/view.ts";
import { createTestApp, standInFor } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import { lawsOf } from "./laws/declared.ts";
import { personalDataInventory } from "./personal-data/inventory.ts";
import { reconciliationRulesOf } from "./personal-data/ledger-prune.ts";
import type { TenantExportPart } from "./personal-data/tenant-export.ts";
import { askedUnder } from "./test-support.ts";

const BOTH = ["gdpr", "lgpd"];

// Each law's own clauses, so what one law is told of another's shows.
const CLAUSES = { gdpr: "standard-contractual-clauses", lgpd: "brazilian-standard-clauses" };
const SWISS = { fadp: "recognised-standard-clauses" };

const INVOICES = {
  retention: "6y",
  purposes: ["Bill them"],
  holds: ["identifiers"],
  sources: ["data-subject"],
  basis: { gdpr: "legal-obligation", lgpd: "contract" },
};

const HANDLERS = {
  onPersonalDataForgotten: () => {},
  onProcessingRestricted: () => {},
  onProcessingRestrictionLiftAnnounced: () => {},
  onProcessingRestrictionLifted: () => {},
  onPersonalDataRedacted: () => {},
  onTenantForgotten: () => {},
};

const registryWith = (invoices: object = INVOICES, laws: readonly string[] = BOTH): Registry =>
  stamped({
    personalData: {
      laws,
      categories: { invoices },
      automatedDecisions: {
        scoring: {
          categories: ["invoices"],
          ground: { gdpr: "contract" },
          logic: "Adds up what they owe",
          significance: "Sets their credit",
          consequences: "They may have to pay first",
          profiling: false,
        },
      },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          registered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                taxId: personal(z.string(), { category: "invoices" as never }),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          register: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({
                events,
              }: {
                readonly events: Record<string, (said: object) => unknown>;
              }) => [events.registered?.({ name: "Ada", taxId: "X1" })],
            },
          },
        },
        policies: {
          billOnRegistered: {
            module: {
              handler: async ({
                event,
                biller,
              }: {
                readonly event: { readonly payload: { readonly taxId: string } };
                readonly biller: { readonly bill: (taxId: string) => Promise<void> };
              }) => biller.bill(event.payload.taxId),
            },
          },
        },
        processes: {},
        ports: {
          biller: {
            acme: {
              default: { create: () => ({}) },
              recipient: {
                name: "Acme",
                kind: "processor",
                country: "IN",
                safeguard: laws.includes("fadp") ? { ...CLAUSES, ...SWISS } : CLAUSES,
              },
            },
          },
        },
        recipients: {
          biller: { ...HANDLERS, sendsPersonalData: { categories: ["invoices"] } },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);

const BILLING = {
  customer: { biller: standInFor("acme", { bill: async () => {} }) },
} as never;

// What a project's types would take as its laws, which this repository's, under one, do not.
const lawsOption = (laws: unknown) => ({ laws: laws as never });

const keptAbroad = () => ({
  runtime: {
    personalData: {
      forgetLedger: {
        store: memory({
          location: "in",
          safeguard: CLAUSES as never,
        }),
      },
    },
  },
});

// One ledger for the apps of a test, as the tenant's starts share it.
let abroad = keptAbroad();

const under = (laws: unknown) => ({
  runtime: { personalData: { ...abroad.runtime.personalData, ...lawsOption(laws) } },
});

const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  abroad = keptAbroad();
});

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const start = async (
  laws: readonly string[] | undefined,
  adapter: Adapter = memory({ location: "eu" }),
) => {
  const { app } = await createTestApp({
    registry: registryWith(),
    adapter,
    config: under(laws) as never,
    ports: BILLING,
  });
  stops.push(() => app.stop());
  const [asked] = laws ?? BOTH;
  const held = async () =>
    (await app.exportPersonalData("ada", askedUnder(asked as string))).events[0]?.data;
  return { app, adapter, held };
};

const forgotten = async (laws: readonly string[]) => {
  const started = await start(laws);
  await started.app.commands.register?.({ customerId: "ada" });
  await started.app.forget("ada");
  await started.app.runUntilIdle();
  return started;
};

// The names every `laws` of a value tells something under, each list once.
const lawsTold = (value: unknown): readonly string[] => {
  const told = new Set<string>();
  JSON.stringify(value, (key, inner) => {
    if (key === "laws") told.add(Object.keys(inner).join(" "));
    return inner;
  });
  return [...told];
};

describe("a tenant under some of the laws its app declares", () => {
  it.each([
    [["lgpd"], null],
    [["gdpr"], "X1"],
    [BOTH, "X1"],
  ])("keeps past a forgetting what those laws keep: %j", async (laws, taxId) => {
    const { held } = await forgotten(laws);
    expect(await held()).toEqual({ name: null, taxId });
  });

  it("is told in an export of those laws alone, and refused one under another", async () => {
    const { app } = await start(["lgpd"]);
    await app.commands.register?.({ customerId: "ada" });
    const exported = await app.exportPersonalData("ada");
    expect(lawsTold(exported)).toEqual(["lgpd"]);
    expect(exported.recipients).toHaveLength(1);
    expect(exported.stores).toHaveLength(1);
    expect(exported.automatedDecisions).toHaveLength(1);
    await expect(app.exportPersonalData("ada", askedUnder("gdpr"))).rejects.toThrow(
      'one or more of "lgpd", each once',
    );
    expect(lawsTold(await app.recipientsOf("ada"))).toEqual(["lgpd"]);
  });

  it("is told of those laws alone in the export of the whole tenant", async () => {
    const { app } = await start(["lgpd"]);
    await app.commands.register?.({ customerId: "ada" });
    await app.freezeTenant("default");
    const parts: TenantExportPart[] = [];
    for await (const part of await app.exportTenant("default")) parts.push(part);
    expect(parts.filter(({ kind }) => kind === "recipient")).not.toEqual([]);
    expect(lawsTold(parts)).toEqual(["lgpd"]);
  });

  it("answers which laws it is under, in the order the app declares them, as an export takes them", async () => {
    for (const [laws, answered] of [
      [["lgpd"], ["lgpd"]],
      [["lgpd", "gdpr"], BOTH],
      [undefined, BOTH],
    ]) {
      const { app } = await start(laws as never);
      expect(await app.getLaws()).toEqual(answered);
      expect(await app.as("dpo").getLaws()).toEqual(answered);
      await app.commands.register?.({ customerId: "ada" });
      const exported = await app.exportPersonalData("ada", { laws: await app.getLaws() });
      expect(Object.keys(exported.laws)).toEqual(answered);
    }
  });

  it("is told of a disclosure made before it was moved to another law what that law said of it then", async () => {
    const adapter = memory({ location: "eu" });
    const before = await start(["gdpr"], adapter);
    await before.app.commands.register?.({ customerId: "ada" });
    await before.app.runUntilIdle();
    const listed = await before.app.recipientsOf("ada");
    expect(listed).toMatchObject([{ status: "disclosed" }]);
    expect(lawsTold(listed)).toEqual(["gdpr"]);
    await before.app.stop();

    const { app } = await start(["lgpd"], adapter);
    expect(await app.recipientsOf("ada")).toMatchObject([
      {
        name: "Acme",
        status: "disclosed",
        laws: { lgpd: { transfer: { safeguard: CLAUSES.lgpd } } },
      },
    ]);
    await app.freezeTenant("default");
    const parts: TenantExportPart[] = [];
    for await (const part of await app.exportTenant("default")) parts.push(part);
    expect(
      parts.filter((part) => part.kind === "forgetLedgerEntry" && part.entry.disclosure),
    ).toHaveLength(1);
    expect(lawsTold(parts)).toEqual(["lgpd"]);
  });

  it("is told of those laws in the record of processing", () => {
    const inventory = personalDataInventory({
      registry: registryWith(),
      config: { storage: memory({ location: "eu" }), ...under(["lgpd"]) } as Config,
    });
    expect(lawsTold(inventory)).toEqual(["lgpd"]);
    expect(inventory.recipients).toHaveLength(1);
  });

  it("has its ledger applied by a tool as its app applies it", () => {
    const registry = registryWith();
    const survives = (laws: readonly string[]) => {
      const config = resolveConfig(
        { storage: memory({ location: "eu" }), ...under(laws) },
        lawsOf(registry.personalData),
        "acme",
      );
      return reconciliationRulesOf({ registry, config, recorded: [] }).categories.of("invoices")
        ?.survives.request;
    };
    expect([survives(["gdpr"]), survives(["lgpd"])]).toEqual([true, false]);
  });

  it("loses what a law it left kept only once that is accepted", async () => {
    const before = await forgotten(BOTH);
    const left = await start(["lgpd"], before.adapter);
    expect(await left.app.personalDataChanges()).toMatchObject([{ category: "invoices" }]);
    await left.app.runUntilIdle();
    expect(await left.held()).toEqual({ name: null, taxId: "X1" });
    const back = await start(BOTH, before.adapter);
    expect(await back.app.personalDataChanges()).toEqual([]);
    const again = await start(["lgpd"], before.adapter);
    await again.app.acceptPersonalDataChanges();
    await again.app.runUntilIdle();
    expect(await again.held()).toEqual({ name: null, taxId: null });
  });

  it("is told of no exemption that keeps nothing under them, and warned of it in its record", async () => {
    // What the GDPR requires kept, the app keeps, and fadp claims as much; Brazil's law does not.
    const registry = registryWith(
      {
        ...INVOICES,
        basis: { gdpr: "legal-obligation", otherwise: "contract" },
        erasureExemption: { fadp: "legal-claims" },
      },
      ["gdpr", "lgpd", "fadp"],
    );
    const told = async (laws: readonly string[]) => {
      const { app } = await createTestApp({
        registry,
        adapter: memory({ location: "eu" }),
        config: { runtime: { personalData: lawsOption(laws) } } as never,
        ports: BILLING,
      });
      stops.push(() => app.stop());
      await app.commands.register?.({ customerId: "ada" });
      const exported = await app.exportPersonalData("ada", askedUnder("fadp"));
      const inventory = personalDataInventory({
        registry,
        config: {
          storage: memory({ location: "eu" }),
          runtime: { personalData: lawsOption(laws) },
        },
      });
      const exemptions = (category: { readonly laws: object } | undefined) =>
        (category?.laws as { readonly fadp: FadpCategory } | undefined)?.fadp.erasureExemptions;
      const { fadp } = exported.laws as unknown as { readonly fadp: FadpExport };
      return {
        exported: exemptions(exported.categories.invoices),
        erasable: fadp.rights.find(({ right }) => right === "erasure")?.categories,
        recorded: exemptions(inventory.categories.find(({ name }) => name === "invoices")),
        found: inventory.findings.filter(({ kind }) => kind === "void-exemption"),
      };
    };
    expect(await told(["gdpr", "lgpd", "fadp"])).toMatchObject({
      exported: [{ exemption: "legal-claims" }],
      erasable: ["default"],
      recorded: [{ exemption: "legal-claims" }],
      found: [],
    });
    expect(await told(["lgpd", "fadp"])).toEqual({
      exported: [],
      erasable: ["default", "invoices"],
      recorded: [],
      found: [
        {
          kind: "void-exemption",
          holder: null,
          field: null,
          message:
            'bounda.personal-data.ts: category "invoices" claims an erasureExemption under fadp, and it keeps nothing here: lgpd does not keep the category, and the tenant is under no law that requires it kept, so a forgetting erases it; declare what keeps it under lgpd if something does',
          askedBy: ["lgpd", "fadp"],
        },
      ],
    });
  });

  it("is told of those laws alone in the app's status", async () => {
    const { app } = await start(["lgpd"]);
    expect(lawsTold((await app.status()).recipients)).toEqual(["lgpd"]);
  });

  it("may share a store with a tenant of other laws, each judging it by its own", async () => {
    const laws = ({ tenant }: { readonly tenant: string }) =>
      ({ "acme-es": ["gdpr"], "acme-br": ["lgpd"] })[tenant];
    // Kept where the GDPR alone was given what it rests on.
    const store = memory({ location: "in", safeguard: { gdpr: CLAUSES.gdpr } as never });
    const startFor = async (tenant: string) => {
      const { app } = await createTestApp({
        registry: registryWith(),
        adapter: memory({ location: "eu" }),
        tenant,
        config: {
          runtime: { personalData: { ...lawsOption(laws), forgetLedger: { store } } },
        } as never,
        ports: BILLING,
      });
      stops.push(() => app.stop());
      return app;
    };
    const app = await startFor("acme-es");
    await app.commands.register?.({ customerId: "ada" });
    expect(lawsTold(await app.exportPersonalData("ada"))).toEqual(["gdpr"]);
    await expect(startFor("acme-br")).rejects.toThrow(
      /^runtime\.personalData\.forgetLedger\.store gives its safeguard under gdpr and leaves lgpd unanswered/,
    );
    await expect(startFor("another")).rejects.toThrow(/leaves lgpd unanswered/);
  });

  it("rebuilds a read model on a store another law of the app would refuse", async () => {
    const registry = stamped({
      ...registryWith(),
      readModels: {
        bills: {
          view: { fields: ({ f }: FieldsArgs) => ({ id: f.string().notPersonal().primaryKey() }) },
          projections: {},
          queries: {},
        },
      },
    } as unknown as Registry);
    const { app } = await createTestApp({
      registry,
      adapter: memory({ location: "eu" }),
      tenant: "acme-es",
      config: {
        readModels: {
          bills: memory({ location: "in", safeguard: { gdpr: CLAUSES.gdpr } as never }),
        },
        runtime: {
          personalData: lawsOption(({ tenant }: { readonly tenant: string }) =>
            tenant === "acme-es" ? ["gdpr"] : undefined,
          ),
        },
      } as never,
      ports: BILLING,
    });
    stops.push(() => app.stop());
    expect(await app.rebuildReadModel("bills")).toMatchObject({ done: true });
  });

  it("has its app refused for what is declared wrongly under another", async () => {
    await expect(
      createTestApp({
        config: { runtime: { personalData: lawsOption(["lgpd"]) } } as never,
        registry: registryWith({
          ...INVOICES,
          basis: { gdpr: "credit-protection", lgpd: "contract" },
        }),
      }),
    ).rejects.toThrow('bounda.personal-data.ts: category "invoices", under gdpr,');
  });
});
