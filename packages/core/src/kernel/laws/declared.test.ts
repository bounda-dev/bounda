import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { createApp } from "../app.ts";
import { askedUnder, keepsNothing, under } from "../test-support.ts";
import { lawsOf, privacyLawsOf } from "./declared.ts";
import { gdpr } from "./gdpr.ts";
import { underLaws } from "./law.ts";

const CATEGORIES = { categories: {}, automatedDecisions: {} };

const registryOf = (laws: unknown): Registry =>
  ({
    personalData: laws === undefined ? CATEGORIES : { ...CATEGORIES, laws },
    aggregates: {},
    readModels: {},
  }) as unknown as Registry;

const NONE =
  'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"';

describe("lawsOf", () => {
  it("is the GDPR alone for an app without a bounda.personal-data.ts", () => {
    expect(lawsOf(undefined).map(({ name }) => name)).toEqual(["gdpr"]);
  });

  it("is what the file declares, each telling what it is asked by its name", () => {
    const laws = lawsOf({ laws: ["gdpr"] } as Pick<PersonalDataModule, "laws">);
    expect(underLaws(laws, ({ record }) => record.article)).toEqual({ gdpr: "30" });
  });
});

describe("privacyLawsOf", () => {
  it("is the GDPR alone without a registry or laws, and for a registry without a declaration", () => {
    expect(privacyLawsOf()).toEqual(["gdpr"]);
    expect(privacyLawsOf({})).toEqual(["gdpr"]);
    const undeclared = { aggregates: {}, readModels: {} } as Registry;
    expect(privacyLawsOf({ registry: undeclared, laws: undefined })).toEqual(["gdpr"]);
    // Whatever laws are named beside it: the registry says.
    expect(
      privacyLawsOf({ registry: undeclared, laws: ["pipeda"] as unknown as ["gdpr"] }),
    ).toEqual(["gdpr"]);
  });

  it("is what the registry declares, whatever laws are named beside it, and those named without one", () => {
    expect(privacyLawsOf({ registry: registryOf(["gdpr"]) })).toEqual(["gdpr"]);
    expect(privacyLawsOf({ laws: ["gdpr"] })).toEqual(["gdpr"]);
    expect(
      privacyLawsOf({ registry: registryOf(["gdpr"]), laws: ["pipeda"] as unknown as ["gdpr"] }),
    ).toEqual(["gdpr"]);
    expect(
      privacyLawsOf({ registry: { personalData: under(CATEGORIES, [keepsNothing, gdpr]) } }),
    ).toEqual(["keeps-nothing", "gdpr"]);
  });

  it.each([
    ["exports no laws", undefined, NONE],
    ["names none", [], NONE],
    ["exports what is no list", "gdpr", NONE],
    [
      "names a law Bounda does not admit",
      ["gdpr", "pipeda"],
      'bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
    ["names a law twice", ["gdpr", "gdpr"], 'bounda.personal-data.ts: laws names "gdpr" twice'],
  ])(
    "refuses a registry whose declaration %s, as the start does, whatever laws are named beside it",
    (_, laws, message) => {
      const refused = new ConfigurationError(message);
      expect(() => privacyLawsOf({ registry: registryOf(laws) })).toThrow(refused);
      expect(() => privacyLawsOf({ registry: registryOf(laws), laws: ["gdpr"] })).toThrow(refused);
    },
  );

  it.each([
    [
      "none",
      [],
      'laws must be a list of the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa", not []',
    ],
    [
      "what is no list",
      "gdpr",
      'laws must be a list of the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa", not "gdpr"',
    ],
    [
      "a law Bounda does not admit",
      ["nope"],
      'laws names "nope", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
    ["a law twice", ["gdpr", "gdpr"], 'laws names "gdpr" twice'],
  ])("refuses laws that name %s", (_, laws, message) => {
    expect(() => privacyLawsOf({ laws: laws as unknown as ["gdpr"] })).toThrow(
      new ConfigurationError(message),
    );
  });
});

describe("a law Bounda's own tests bring", () => {
  it("is taken by its name, in the order declared, beside those Bounda admits", () => {
    expect(lawsOf(under(CATEGORIES, [keepsNothing, gdpr]))).toEqual([keepsNothing, gdpr]);
    expect(lawsOf(under(CATEGORIES, [gdpr]))).toEqual([gdpr]);
  });

  it("is refused named twice", () => {
    expect(() => lawsOf(under(CATEGORIES, [keepsNothing, keepsNothing]))).toThrow(
      new ConfigurationError('bounda.personal-data.ts: laws names "keeps-nothing" twice'),
    );
  });

  it("is refused where the module does not bring it: named alone, in a copy, or by a module answering for any key", () => {
    const refused = new ConfigurationError(
      'bounda.personal-data.ts: laws names "keeps-nothing", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    );
    const brought = under(CATEGORIES, [gdpr, keepsNothing]);
    const answering = new Proxy(brought, {
      get: (module, key) =>
        typeof key === "symbol" ? { "keeps-nothing": keepsNothing } : Reflect.get(module, key),
      has: () => true,
    });
    expect(() =>
      lawsOf({ laws: ["gdpr", "keeps-nothing"] } as unknown as PersonalDataModule),
    ).toThrow(refused);
    expect(() => lawsOf({ ...brought })).toThrow(refused);
    expect(() => lawsOf(answering)).toThrow(refused);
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
    const asked = askedUnder("gdpr", "keeps-nothing");
    expect(Object.keys((await app.exportPersonalData("ana", asked)).laws)).toEqual([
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
      ["gdpr", "pipeda"],
      'bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
    ],
    [
      "something that is no name",
      [1],
      'bounda.personal-data.ts: laws names 1, which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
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
