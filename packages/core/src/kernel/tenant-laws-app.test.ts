import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import type * as schema from "../config/schema.ts";
import { resolveConfig } from "../config/schema.ts";
import type { Config } from "../config/types.ts";
import { memory } from "../memory/index.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import { lawsOf } from "./laws/declared.ts";
import { personalDataInventory } from "./personal-data/inventory.ts";
import { reconciliationRulesOf } from "./personal-data/ledger-prune.ts";
import type { TenantExportPart } from "./personal-data/tenant-export.ts";
import { askedUnder } from "./test-support.ts";

// No configuration narrows a tenant's laws yet: what one resolves to is narrowed here, so that
// these tests see whatever still read the laws off the declaration.
const tenant = vi.hoisted(() => ({ laws: [] as readonly string[] }));

vi.mock("../config/schema.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof schema>();
  const narrowed: typeof schema.resolveConfig = (config, laws) => {
    const resolved = actual.resolveConfig(config, laws);
    const { personalData } = resolved.runtime;
    return {
      ...resolved,
      runtime: {
        ...resolved.runtime,
        personalData: { ...personalData, laws: tenant.laws as readonly PrivacyLaw[] },
      },
    };
  };
  return { ...actual, resolveConfig: narrowed };
});

const BOTH = ["gdpr", "lgpd"];

// Each law's own clauses, so what one law is told of another's shows.
const CLAUSES = { gdpr: "standard-contractual-clauses", lgpd: "brazilian-standard-clauses" };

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

const registryWith = (invoices: object = INVOICES): Registry =>
  stamped({
    personalData: {
      laws: BOTH,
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
        policies: {},
        processes: {},
        ports: {
          biller: {
            acme: {
              default: { create: () => ({}) },
              recipient: {
                name: "Acme",
                kind: "processor",
                country: "IN",
                safeguard: CLAUSES,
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

const keptAbroad = (): Pick<Config, "runtime"> => ({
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

const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  tenant.laws = BOTH;
  abroad = keptAbroad();
});

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const start = async (laws: readonly string[], adapter: Adapter = memory({ location: "eu" })) => {
  tenant.laws = laws;
  const { app } = await createTestApp({
    registry: registryWith(),
    adapter,
    config: abroad as never,
    ports: { customer: { biller: "acme" } } as never,
  });
  stops.push(() => app.stop());
  const [asked] = laws;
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
      'one or more of "lgpd", the laws the app is under',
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

  it("is told of those laws in the record of processing", () => {
    tenant.laws = ["lgpd"];
    const inventory = personalDataInventory({
      registry: registryWith(),
      config: { storage: memory({ location: "eu" }), ...abroad } as Config,
    });
    expect(lawsTold(inventory)).toEqual(["lgpd"]);
    expect(inventory.recipients).toHaveLength(1);
  });

  it("has its ledger applied by a tool as its app applies it", () => {
    const registry = registryWith();
    const survives = (laws: readonly string[]) => {
      tenant.laws = laws;
      const config = resolveConfig(
        { storage: memory({ location: "eu" }) },
        lawsOf(registry.personalData),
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

  it("has its app refused for what is declared wrongly under another", async () => {
    tenant.laws = ["lgpd"];
    await expect(
      createTestApp({
        registry: registryWith({
          ...INVOICES,
          basis: { gdpr: "credit-protection", lgpd: "contract" },
        }),
      }),
    ).rejects.toThrow('bounda.personal-data.ts: category "invoices", under gdpr,');
  });
});
