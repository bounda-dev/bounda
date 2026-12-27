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
const PASSPORTS = { ...said, holds: ["government-ids"] };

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
                passport: personal(z.string(), inCategory("passports")),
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
              }) => [events.registered?.({ name: "Ada", passport: "X123", taxId: "EIN1" })],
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
  // This project's own types are the GDPR's.
  const exportUnder = async (law: string, includeWithheld = false) =>
    (await app.exportPersonalData("ada", {
      ...askedUnder(law),
      includeWithheld,
    })) as unknown as PersonalDataExport<"ccpa">;
  return { app, adapter, exportUnder };
};

const registered = async (laws: readonly string[], categories: object, adapter?: Adapter) => {
  const started = await start(laws, categories, adapter);
  await started.app.commands.register?.({ customerId: "ada" });
  return started;
};

describe("an app under the CCPA", () => {
  it("tells the person that it has a number the rules forbid showing, and never shows it", async () => {
    const { exportUnder } = await registered(["ccpa"], { passports: PASSPORTS, invoices: said });
    const exported = await exportUnder("ccpa");
    expect(JSON.stringify(exported)).not.toContain("X123");
    expect(exported.events[0]?.data).toEqual({ name: "Ada", passport: null, taxId: "EIN1" });
    expect(exported.events[0]?.withheld).toEqual([
      { field: "passport", reason: "never-disclosed" },
    ]);
    expect(exported.laws.ccpa.withheld).toContainEqual({
      reason: "never-disclosed",
      article: "11 CCR 7024(d)",
    });
    expect(exported.categories.passports?.laws.ccpa).toEqual({
      basis: null,
      enumerated: [
        { letter: "A", name: "Identifiers" },
        {
          letter: "B",
          name: "Personal information described in subdivision (e) of Section 1798.80",
        },
      ],
      sensitive: { kinds: ["government-ids"], points: ["(1)(A)"] },
      erasureExemptions: [],
    });
    expect(JSON.stringify(await exportUnder("ccpa", true))).toContain("X123");
  });

  it("deletes on request but what a law requires kept", async () => {
    const { app, exportUnder } = await registered(["ccpa"], {
      passports: PASSPORTS,
      invoices: { ...said, basis: "legal-obligation" },
    });
    await app.forget("ada");
    await app.runUntilIdle();
    expect((await exportUnder("ccpa", true)).events[0]?.data).toEqual({
      name: null,
      passport: null,
      taxId: "EIN1",
    });
  });

  it("is recorded for its privacy policy, asking for no basis and no location", () => {
    const { laws, findings } = personalDataInventory({
      registry: registryOf(["ccpa"], { passports: PASSPORTS, invoices: said }),
      config: { storage: memory() },
    });
    expect(laws).toMatchObject({ ccpa: { article: "1798.130(a)(5)" } });
    expect(findings.filter(({ kind }) => kind === "no-location")).toEqual([]);
    // The default category, whose data nobody named, is still to be classified.
    expect(findings.map(({ kind }) => kind)).toMatchInlineSnapshot(`
      [
        "looks-undeclared",
        "no-basis",
      ]
    `);
  });
});

describe("an app under the GDPR that comes under the CCPA", () => {
  it("answers the export of each law by that law's rules", async () => {
    const before = await registered(["gdpr"], {
      passports: { ...PASSPORTS, basis: "contract" },
      invoices: { ...said, basis: "legal-obligation" },
    });
    const { app, exportUnder } = await start(
      ["gdpr", "ccpa"],
      {
        passports: { ...PASSPORTS, basis: { gdpr: "contract" } },
        invoices: { ...said, basis: { gdpr: "legal-obligation", ccpa: "legal-obligation" } },
      },
      before.adapter,
    );
    expect((await exportUnder("gdpr")).events[0]?.data).toMatchObject({ passport: "X123" });
    expect(JSON.stringify(await exportUnder("ccpa"))).not.toContain("X123");
    await expect(app.exportPersonalData("ada", askedUnder("gdpr", "ccpa"))).rejects.toThrow("ccpa");
  });

  it("deletes what the GDPR alone spared only once that is accepted, naming the law", async () => {
    const spared = { ...said, basis: "contract", holds: ["health"] };
    const condition = { condition: "public-health" };
    const before = await registered(["gdpr"], {
      passports: { ...PASSPORTS, basis: "contract" },
      invoices: { ...spared, special: condition },
    });
    await before.app.forget("ada");
    await before.app.runUntilIdle();
    const { app, exportUnder } = await start(
      ["gdpr", "ccpa"],
      {
        passports: { ...PASSPORTS, basis: "contract" },
        invoices: { ...spared, special: { gdpr: condition } },
      },
      before.adapter,
    );
    const taxId = async () => (await exportUnder("gdpr")).events[0]?.data?.taxId;
    expect(await app.personalDataChanges()).toMatchObject([
      { category: "invoices", laws: ["ccpa"], erasedBy: ["requested", "objection"] },
    ]);
    await app.runUntilIdle();
    expect(await taxId()).toBe("EIN1");
    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await taxId()).toBeNull();
  });
});
