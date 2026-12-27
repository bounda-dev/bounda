import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import type { PersonalDataExport } from "./personal-data/export.ts";
import { personalDataInventory } from "./personal-data/inventory.ts";
import { askedUnder } from "./test-support.ts";

const said = {
  retention: "6y",
  purposes: ["Serve them"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};

const HEALTH = { ...said, holds: ["health"] };
const CONTRACT = { ...said, basis: "contract" };

const registryOf = (laws: readonly string[], categories: object): Registry => {
  const inCategory = (category: string) => ({ category: category as never });
  return stamped({
    personalData: { laws, categories, automatedDecisions: {} },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          registered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                complaint: personal(z.string(), inCategory("complaints")),
                taxId: personal(z.string(), inCategory("invoices")),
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
              }) => [events.registered?.({ name: "Ada", complaint: "Late", taxId: "BR1" })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const start = async (laws: readonly string[], categories: object, adapter: Adapter = memory()) => {
  const { app } = await createTestApp({ registry: registryOf(laws, categories), adapter });
  stops.push(() => app.stop());
  const held = async () => {
    const [event] = (await app.exportPersonalData("ada", askedUnder(...laws))).events;
    return event?.data;
  };
  return { app, adapter, held };
};

const registered = async (laws: readonly string[], categories: object, adapter?: Adapter) => {
  const started = await start(laws, categories, adapter);
  await started.app.commands.register?.({ customerId: "ada" });
  return started;
};

describe("an app under the LGPD", () => {
  it("erases on request what no basis nor condition keeps", async () => {
    const { app, held } = await registered(["lgpd"], {
      complaints: { ...HEALTH, special: { condition: "legal-claims" } },
      invoices: CONTRACT,
    });
    await app.forget("ada");
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: "Late", taxId: null });
  });

  it("is told in an export and a record under its own words", async () => {
    const categories = {
      complaints: { ...HEALTH, special: { condition: "health-care" } },
      invoices: CONTRACT,
    };
    const { app } = await registered(["lgpd"], categories);
    // This project's own types are the GDPR's.
    const exported = (await app.exportPersonalData(
      "ada",
      askedUnder("lgpd"),
    )) as unknown as PersonalDataExport<"lgpd">;
    expect(exported.laws.lgpd.withheld).toEqual([{ reason: "rights-of-others", article: "18" }]);
    expect(exported.laws.lgpd.rights).toContainEqual({
      right: "electronic-copy",
      article: "19, §3",
      categories: ["default", "invoices"],
    });
    expect(exported.categories.complaints?.laws.lgpd).toEqual({
      basis: null,
      sensitive: { kinds: ["health"], condition: "health-care", article: "11(II)(f)" },
      erasureExemptions: [],
    });
    const { laws, findings } = personalDataInventory({
      registry: registryOf(["lgpd"], categories),
      config: { storage: memory() },
    });
    expect(laws).toMatchObject({ lgpd: { article: "37" } });
    expect(findings.filter(({ kind }) => kind === "no-basis")).toMatchObject([
      { holder: "customer.Registered", field: "name", askedBy: ["lgpd"] },
    ]);
    expect(findings.find(({ kind }) => kind === "no-location")?.message).toContain(
      "a transfer out of Brazil (article 33)",
    );
  });

  it("holds unlawful processing blocked, and no declared category for an objection", async () => {
    const { app } = await registered(["lgpd"], { complaints: CONTRACT, invoices: CONTRACT });
    await app.restrict("ada", { ground: "unlawful-processing" });
    await expect(
      app.restrict("ada", { ground: "objection-pending", categories: ["invoices" as never] }),
    ).rejects.toThrow("no law the app is under weighs an objection");
  });
});

describe("an app under the GDPR that comes under the LGPD", () => {
  const PUBLIC_HEALTH = { ...HEALTH, basis: "contract", special: { condition: "public-health" } };

  it("destroys what the LGPD does not let it keep only once that is accepted, naming the law", async () => {
    const before = await registered(["gdpr"], {
      complaints: PUBLIC_HEALTH,
      invoices: { ...said, basis: "legal-obligation" },
    });
    await before.app.forget("ada");
    await before.app.runUntilIdle();
    const { app, held } = await start(
      ["gdpr", "lgpd"],
      {
        complaints: {
          ...PUBLIC_HEALTH,
          special: { gdpr: { condition: "public-health" }, lgpd: { condition: "health-care" } },
        },
        invoices: { ...said, basis: { gdpr: "legal-obligation", lgpd: "contract" } },
      },
      before.adapter,
    );
    expect(await app.personalDataChanges()).toMatchObject([
      { category: "complaints", laws: ["lgpd"], erasedBy: ["requested", "objection"] },
    ]);
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: "Late", taxId: "BR1" });
    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: null, taxId: "BR1" });
  });
});
