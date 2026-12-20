import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { createApp } from "../app.ts";
import { lawsOf } from "./declared.ts";
import { gdpr } from "./gdpr.ts";
import { keepsNothing, under } from "./law.test-support.ts";
import { underLaws } from "./law.ts";

const CATEGORIES = { categories: {}, automatedDecisions: {} };

const registryOf = (laws: unknown): Registry =>
  ({
    personalData: laws === undefined ? CATEGORIES : { ...CATEGORIES, laws },
    aggregates: {},
    readModels: {},
  }) as unknown as Registry;

const NONE =
  'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr"';

describe("lawsOf", () => {
  it("is the GDPR alone for an app without a bounda.personal-data.ts", () => {
    expect(lawsOf(undefined).map(({ name }) => name)).toEqual(["gdpr"]);
  });

  it("is what the file declares, each telling what it is asked by its name", () => {
    const laws = lawsOf({ laws: ["gdpr"] } as Pick<PersonalDataModule, "laws">);
    expect(underLaws(laws, ({ record }) => record)).toEqual({ gdpr: "30" });
  });
});

describe("a law Bounda's own tests bring", () => {
  it("is taken by its name, in the order declared, beside those Bounda admits", () => {
    expect(lawsOf(under(CATEGORIES, [keepsNothing, gdpr]))).toEqual([keepsNothing, gdpr]);
    expect(lawsOf(under(CATEGORIES, [gdpr]))).toEqual([gdpr]);
  });

  it("is refused named twice, and where the module does not bring it", () => {
    const twice = {
      ...under(CATEGORIES, [keepsNothing]),
      laws: ["keeps-nothing", "keeps-nothing"],
    };
    expect(() => lawsOf(twice as unknown as PersonalDataModule)).toThrow(
      new ConfigurationError('bounda.personal-data.ts: laws names "keeps-nothing" twice'),
    );
    expect(() =>
      lawsOf({ laws: ["gdpr", "keeps-nothing"] } as unknown as PersonalDataModule),
    ).toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts: laws names "keeps-nothing", which Bounda does not admit; it admits "gdpr"',
      ),
    );
  });

  it("puts an app under it", async () => {
    const app = await createApp({
      registry: {
        personalData: under(CATEGORIES, [gdpr, keepsNothing]),
        aggregates: {},
        readModels: {},
      } as unknown as Registry,
      config: { storage: memory() },
    });
    expect(Object.keys((await app.exportPersonalData("ana")).laws)).toEqual([
      "gdpr",
      "keeps-nothing",
    ]);
    await app.stop();
  });
});

describe("an app's start", () => {
  it.each([
    ["no laws", undefined, NONE],
    ["an empty list", [], NONE],
    ["a name outside a list", "gdpr", NONE],
    [
      "a law Bounda does not admit",
      ["gdpr", "ccpa"],
      'bounda.personal-data.ts: laws names "ccpa", which Bounda does not admit; it admits "gdpr"',
    ],
    [
      "something that is no name",
      [1],
      'bounda.personal-data.ts: laws names 1, which Bounda does not admit; it admits "gdpr"',
    ],
    ["a law named twice", ["gdpr", "gdpr"], 'bounda.personal-data.ts: laws names "gdpr" twice'],
  ])("refuses %s, saying what is admitted", async (_, laws, message) => {
    const refused = new ConfigurationError(message);
    await expect(
      createApp({ registry: registryOf(laws), config: { storage: memory() } }),
    ).rejects.toThrow(refused);
    await expect(createTestApp({ registry: registryOf(laws) })).rejects.toThrow(refused);
  });

  it("takes a file that declares the GDPR", async () => {
    const app = await createApp({
      registry: registryOf(["gdpr"]),
      config: { storage: memory() },
    });
    const exported = await app.exportPersonalData("ana");
    expect(exported.laws.gdpr.rights).toContainEqual({
      right: "access",
      article: "15",
      categories: null,
    });
    // In the order the guide shows them, as its JSON prints them.
    expect(Object.keys(exported).slice(0, 10)).toEqual([
      "version",
      "personId",
      "exportedAt",
      "position",
      "laws",
      "categories",
      "automatedDecisions",
      "restrictions",
      "recipients",
      "stores",
    ]);
    await app.stop();
  });
});
