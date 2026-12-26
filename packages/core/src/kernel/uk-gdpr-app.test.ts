import { describe, expect, it } from "vitest";
import { memory } from "../memory/index.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import type { PersonalDataExport } from "./personal-data/export.ts";
import { askedUnder } from "./test-support.ts";

const DAY = 86_400_000;

const said = { purposes: ["Serve them"], holds: ["identifiers"], sources: ["data-subject"] };

// An invoice Spanish law has kept and the law of the United Kingdom does not, and an alarm on a
// recognised legitimate interest, which the GDPR has no word for.
const categoriesUnder = (laws: readonly PrivacyLaw[]) => ({
  invoices: {
    ...said,
    retention: "6y",
    basis: laws.length === 1 ? "contract" : { gdpr: "legal-obligation", "uk-gdpr": "contract" },
  },
  alarms: {
    ...said,
    retention: "30d",
    basis:
      laws.length === 1
        ? "recognised-emergency"
        : { gdpr: "legitimate-interests", "uk-gdpr": "recognised-emergency" },
  },
});

const start = async (...laws: readonly PrivacyLaw[]) => {
  const inCategory = (category: string) => ({ category: category as never });
  const registry = stamped({
    personalData: { laws, categories: categoriesUnder(laws), automatedDecisions: {} },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          registered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                taxId: personal(z.string(), inCategory("invoices")),
                alarm: personal(z.string(), inCategory("alarms")),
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
              }) => [events.registered?.({ name: "Ada", taxId: "GB1", alarm: "Flat 2" })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
  const { app, clock } = await createTestApp({ registry, adapter: memory() });
  await app.commands.register?.({ customerId: "ada" });
  const held = async () => {
    const [event] = (await app.exportPersonalData("ada", askedUnder(...laws))).events;
    return event?.data;
  };
  return { app, clock, held };
};

describe("an app under the UK GDPR", () => {
  it("keeps nothing past a forgetting that no exemption spares, a recognised legitimate interest included", async () => {
    const { app, held } = await start("uk-gdpr");
    expect(await held()).toEqual({ name: "Ada", taxId: "GB1", alarm: "Flat 2" });
    await app.forget("ada");
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, taxId: null, alarm: null });
    await app.stop();
  });

  it("forgets each category once its retention is past", async () => {
    const { app, clock, held } = await start("uk-gdpr");
    clock.advance(31 * DAY);
    await app.runUntilIdle();
    expect(await held()).toMatchObject({ taxId: "GB1", alarm: null });
    await app.stop();
  });

  it("holds a category on a recognised legitimate interest while an objection is weighed, and no other", async () => {
    const { app } = await start("uk-gdpr");
    await app.restrict("ada", {
      ground: "objection-pending",
      categories: ["alarms" as never],
    });
    await expect(
      app.restrict("ada", { ground: "objection-pending", categories: ["invoices" as never] }),
    ).rejects.toThrow("recognised-emergency");
    await app.stop();
  });

  it("is told in an export under its own words, with both rights to complain", async () => {
    const { app } = await start("uk-gdpr");
    // This project's own types are the GDPR's.
    const { laws, categories } = (await app.exportPersonalData(
      "ada",
      askedUnder("uk-gdpr"),
    )) as unknown as PersonalDataExport<"uk-gdpr">;
    expect(Object.keys(laws)).toEqual(["uk-gdpr"]);
    expect(
      laws["uk-gdpr"].rights.filter(({ right }) => right.startsWith("complaint")),
    ).toHaveLength(2);
    expect(categories.alarms?.laws["uk-gdpr"]).toMatchObject({ basis: "recognised-emergency" });
    await app.stop();
  });
});

describe("an app under the GDPR and the UK GDPR", () => {
  it("keeps past a forgetting what one of them requires kept, and erases the rest", async () => {
    const { app, held } = await start("gdpr", "uk-gdpr");
    await app.forget("ada");
    await app.runUntilIdle();
    expect(await held()).toEqual({ name: null, taxId: "GB1", alarm: null });
    await app.stop();
  });

  it("tells each law's own of the same category, asked under it", async () => {
    const { app } = await start("gdpr", "uk-gdpr");
    const both = await app.exportPersonalData("ada", askedUnder("uk-gdpr", "gdpr"));
    expect(both.categories.invoices?.laws).toEqual({
      gdpr: {
        basis: "legal-obligation",
        special: null,
        criminal: null,
        erasureExemptions: [{ exemption: "legal-obligation", article: "17(3)(b)" }],
      },
      "uk-gdpr": { basis: "contract", special: null, criminal: null, erasureExemptions: [] },
    });
    const uk = await app.exportPersonalData("ada", askedUnder("uk-gdpr"));
    expect(Object.keys(uk.categories.invoices?.laws ?? {})).toEqual(["uk-gdpr"]);
    await app.stop();
  });
});
