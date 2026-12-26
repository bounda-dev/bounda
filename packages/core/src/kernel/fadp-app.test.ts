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

const NOTHING_SAID = { complaints: said, invoices: said };
const COMPLAINT = {
  ...said,
  basis: "contract",
  holds: ["beliefs"],
  special: { condition: "legal-claims" },
};
// What Spanish law has kept, which is no obligation of Swiss law's.
const INVOICE = { ...said, basis: { gdpr: "legal-obligation" } };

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
              }) => [events.registered?.({ name: "Ada", complaint: "Late", taxId: "CH1" })],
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

describe("an app under the FADP", () => {
  it("starts with no basis said of any category, and erases what nothing keeps", async () => {
    const { app, held } = await registered(["fadp"], {
      complaints: { ...said, erasureExemption: "legal-claims" },
      invoices: said,
    });
    await app.forget("ada");
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: "Late", taxId: null });
  });

  it("holds the default category alone while an objection is weighed, and says why no other", async () => {
    const { app } = await registered(["fadp"], NOTHING_SAID);
    await app.restrict("ada", { ground: "objection-pending", categories: ["default"] });
    await expect(
      app.restrict("ada", { ground: "objection-pending", categories: ["invoices" as never] }),
    ).rejects.toThrow(
      "restrict holds objection-pending only for default, since no law the app is under weighs an objection for a category it declares; invoices is not",
    );
    await expect(app.restrict("ada", { ground: "objection-pending" } as never)).rejects.toThrow(
      "complaints, invoices are not: name default",
    );
    await app.restrict("ada", { ground: "accuracy-contested" });
  });

  it("is told in an export under its own words", async () => {
    const { app } = await registered(["fadp"], NOTHING_SAID);
    // This project's own types are the GDPR's.
    const { laws, categories } = (await app.exportPersonalData(
      "ada",
      askedUnder("fadp"),
    )) as unknown as PersonalDataExport<"fadp">;
    expect(Object.keys(laws)).toEqual(["fadp"]);
    expect(laws.fadp.withheld).toEqual([{ reason: "rights-of-others", article: "26(1)(b)" }]);
    expect(laws.fadp.rights.map(({ right }) => right)).toContain("prohibition-of-disclosure");
    expect(categories.invoices?.laws.fadp).toEqual({
      basis: null,
      sensitive: null,
      erasureExemptions: [],
    });
  });

  it("has an incomplete record while a field is in the default category, which says no purpose", () => {
    const { findings } = personalDataInventory({
      registry: registryOf(["fadp"], NOTHING_SAID),
      config: { storage: memory({ location: "ch" }) },
    });
    expect(findings.filter(({ kind }) => kind === "no-basis")).toMatchObject([
      { holder: "customer.Registered", field: "name", askedBy: ["fadp"] },
    ]);
  });
});

describe("an app under the GDPR that comes under the FADP", () => {
  const GDPR = {
    complaints: COMPLAINT,
    invoices: { ...said, basis: "legal-obligation" },
  };
  const BOTH = { complaints: COMPLAINT, invoices: INVOICE };

  it("destroys what the FADP does not let it keep only once that is accepted, naming the law", async () => {
    const before = await registered(["gdpr"], GDPR);
    await before.app.forget("ada");
    await before.app.runUntilIdle();
    expect(await before.held()).toEqual({ name: null, complaint: "Late", taxId: "CH1" });

    const { app, held } = await start(["gdpr", "fadp"], BOTH, before.adapter);
    const waiting = { category: "complaints", laws: ["fadp"], retention: null };
    expect(await app.personalDataChanges()).toMatchObject([
      { ...waiting, erasedBy: ["requested", "objection"] },
    ]);
    expect((await app.previewPersonalDataChanges()).changes).toMatchObject([
      { ...waiting, persons: 1 },
    ]);
    await app.runUntilIdle();
    expect(await held()).toMatchObject({ complaint: "Late", taxId: "CH1" });

    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: null, taxId: "CH1" });
  });

  it("goes on keeping it, with nothing to accept, once the FADP claims it too", async () => {
    const before = await registered(["gdpr"], GDPR);
    await before.app.forget("ada");
    await before.app.runUntilIdle();
    const claimed = { ...COMPLAINT, erasureExemption: { fadp: "legal-claims" } };
    const { app, held } = await start(
      ["gdpr", "fadp"],
      { ...BOTH, complaints: claimed },
      before.adapter,
    );
    expect(await app.personalDataChanges()).toEqual([]);
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, complaint: "Late", taxId: "CH1" });
  });
});
