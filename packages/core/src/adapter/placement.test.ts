import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { gdpr } from "../kernel/laws/gdpr.ts";
import type { Law } from "../kernel/laws/law.ts";
import { saidOfStore } from "../kernel/laws/store-safeguard.ts";
import { lawSaying } from "../kernel/test-support.ts";
import { type DataLocation, regimeOf } from "../modules/data-location.ts";
import { judgePlacement } from "./placement.ts";

const WORDS: readonly unknown[] = ["treaty", "standard-contractual-clauses"];
const keeps = (storage: DataLocation, location: DataLocation): boolean =>
  regimeOf(location) !== regimeOf(storage) && regimeOf(location) !== "US";

// A law Bounda does not admit, beside the GDPR: it takes the United States for adequate as a
// whole, and anywhere else outside the storage's regime one of two safeguards, one the GDPR's too.
const second: Law = lawSaying("second", {
  keepsUnderSafeguard: keeps,
  storeSafeguard: ({ path, safeguard }) => {
    if (safeguard === undefined || WORDS.includes(safeguard)) return;
    throw new ConfigurationError(
      `${path} declares the safeguard ${JSON.stringify(safeguard)}, which second does not have`,
    );
  },
  placement: ({ path, storage, location, safeguard }) => {
    if (keeps(storage, location) === (safeguard !== undefined)) return;
    throw new ConfigurationError(`${path}: second takes otherwise in ${location}`);
  },
});

const both = [gdpr, second];
const PATH = "readModels.search";
const fix = (where: DataLocation): string => `give its sqlite() location: "${where}"`;

const judged = (
  holder: object,
  laws: readonly Law[] = both,
  where: DataLocation = "eu",
  active: readonly Law[] = laws,
) => {
  try {
    judgePlacement({ path: PATH, holder, where, fix, laws, active });
    return null;
  } catch (error) {
    if (error instanceof ConfigurationError) return error.message;
    throw error;
  }
};

describe("a store's safeguard under several laws", () => {
  it.each([
    ["one per law", "in", { gdpr: "certification", second: "treaty" }],
    ["the one law's that takes one there, under its name", "us", { gdpr: "certification" }],
    ["none where no law takes one", "de", undefined],
  ])("takes %s", (_, location, safeguard) => {
    expect(judged({ location, ...(safeguard === undefined ? {} : { safeguard }) })).toBeNull();
  });

  it.each([
    [
      "none where laws take one, naming them",
      { location: "in" },
      `${PATH} keeps its data in "in" without a safeguard, storage keeps the app's in "eu", and gdpr and second take one for a store kept in "in": give each the safeguard keeping it there rests on, or keep it where the storage is and give its sqlite() location: "eu"`,
    ],
    [
      "none where one law takes one",
      { location: "us" },
      `${PATH} keeps its data in "us" without a safeguard, storage keeps the app's in "eu", and gdpr takes one for a store kept in "us": give it the safeguard keeping it there rests on, or keep it where the storage is and give its sqlite() location: "eu"`,
    ],
    [
      "one where no law takes one",
      { location: "de", safeguard: { gdpr: "certification", second: "treaty" } },
      `${PATH} keeps its data in "de" under a safeguard, storage keeps the app's in "eu", and no law the app is under takes one for a store kept in "de": remove its safeguard`,
    ],
    [
      "one for a law that takes none there",
      { location: "us", safeguard: { gdpr: "certification", second: "treaty" } },
      `${PATH} gives its safeguard for second, which takes none for a store kept in "us": leave second out`,
    ],
    [
      "a law left unanswered",
      { location: "in", safeguard: { gdpr: "certification" } },
      `${PATH} gives its safeguard under gdpr and leaves second unanswered: add second`,
    ],
    [
      "a law the app is not under",
      { location: "in", safeguard: { gdpr: "certification", second: "treaty", third: "treaty" } },
      `${PATH} gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"`,
    ],
    [
      "a law the app is not under alone, as beside one it is under",
      { location: "in", safeguard: { third: "treaty" } },
      `${PATH} gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"`,
    ],
    [
      "a word every law that takes one admits, alone: each law's is its own",
      { location: "in", safeguard: "standard-contractual-clauses" },
      `${PATH} gives its safeguard "standard-contractual-clauses" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    ],
    [
      "a word one law alone has, alone",
      { location: "in", safeguard: "certification" },
      `${PATH} gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    ],
    [
      "one alone where one law takes one, naming that law",
      { location: "us", safeguard: "data-privacy-framework" },
      `${PATH} gives its safeguard "data-privacy-framework" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }`,
    ],
    [
      "otherwise beside a law",
      { location: "in", safeguard: { gdpr: "certification", otherwise: "treaty" } },
      `${PATH} gives otherwise "treaty" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    ],
    [
      "otherwise beside no law",
      { location: "in", safeguard: { otherwise: "certification" } },
      `${PATH} gives otherwise "certification" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    ],
    [
      "otherwise beside no law that holds nothing",
      { location: "in", safeguard: { otherwise: undefined } },
      `${PATH} gives otherwise for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }`,
    ],
    [
      "otherwise beside no law where one law takes one, naming that law",
      { location: "us", safeguard: { otherwise: "data-privacy-framework" } },
      `${PATH} gives otherwise "data-privacy-framework" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }`,
    ],
    [
      "one that names no law",
      { location: "in", safeguard: {} },
      `${PATH} gives its safeguard per law and names no law: give one under gdpr and second`,
    ],
    [
      "one that names no law where one law takes one",
      { location: "us", safeguard: {} },
      `${PATH} gives its safeguard per law and names no law: give one under gdpr`,
    ],
    [
      "a word a law does not have under its name, in that law's words and under its name",
      { location: "in", safeguard: { gdpr: "derogation", second: "treaty" } },
      `${PATH}, under gdpr, rests keeping its data abroad on "derogation", which article 49 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of "data-privacy-framework" (article 45), "pipeda" (article 45), "appi" (article 45), "pipa" (article 45), "standard-contractual-clauses" (article 46(2)(c)), "binding-corporate-rules" (article 47), "code-of-conduct" (article 46(2)(e)), "certification" (article 46(2)(f))`,
    ],
    [
      "one per law without a location, as any safeguard without one",
      { safeguard: { gdpr: "certification", second: "treaty" } },
      `${PATH} declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it`,
    ],
  ])("refuses %s", (_, holder, refusal) => {
    expect(judged(holder)).toBe(refusal);
  });

  it("asks a law for a safeguard by where the storage is, and not where it takes the place for adequate", () => {
    // In the storage's own regime no law takes one, whatever the regime.
    expect(judged({ location: "us" }, both, "us")).toBeNull();
    expect(judged({ location: "in" }, both, "in")).toBeNull();
    // Switzerland is adequate under the GDPR, and second takes one there.
    expect(judged({ location: "ch" })).toBe(
      `${PATH} keeps its data in "ch" without a safeguard, storage keeps the app's in "eu", and second takes one for a store kept in "ch": give it the safeguard keeping it there rests on, or keep it where the storage is and give its sqlite() location: "eu"`,
    );
    expect(judged({ location: "ch", safeguard: { second: "treaty" } })).toBeNull();
  });

  it("gives a law that takes none there no safeguard to judge", () => {
    // The word is the GDPR's alone, and second, which takes none in the United States, is not
    // asked: nothing of second's refuses it.
    expect(judged({ location: "us", safeguard: { gdpr: "data-privacy-framework" } })).toBeNull();
    expect(judged({ location: "us", safeguard: "data-privacy-framework" }, [second])).toBe(
      `${PATH} declares the safeguard "data-privacy-framework", which second does not have`,
    );
  });
});

describe("a store's safeguard for a tenant under some of the app's laws", () => {
  const under = (active: readonly Law[], holder: object) => judged(holder, both, "eu", active);

  it.each([
    ["none, where only a law the tenant is not under takes one", [second], { location: "us" }],
    ["the tenant's alone", [second], { location: "in", safeguard: { second: "treaty" } }],
    [
      "one per law, the other's left unused",
      [second],
      { location: "in", safeguard: { gdpr: "certification", second: "treaty" } },
    ],
    [
      "another law's where the tenant's takes none",
      [second],
      { location: "us", safeguard: { gdpr: "certification" } },
    ],
  ])("takes %s", (_, active, holder) => {
    expect(under(active, holder)).toBeNull();
  });

  it("judges the place under the tenant's laws alone", () => {
    const refusing = lawSaying("second", {
      keepsUnderSafeguard: () => false,
      storeSafeguard: () => undefined,
      placement: ({ path }) => {
        throw new ConfigurationError(`${path} is refused`);
      },
    });
    const laws = [gdpr, refusing];
    expect(judged({ location: "de" }, laws, "eu", [gdpr])).toBeNull();
    expect(judged({ location: "de" }, laws)).toBe(`${PATH}, under second, is refused`);
  });

  it.each([
    [
      "none where the tenant's law takes one, naming it alone",
      [gdpr],
      { location: "in" },
      `${PATH} keeps its data in "in" without a safeguard, storage keeps the app's in "eu", and gdpr takes one for a store kept in "in": give it the safeguard keeping it there rests on, or keep it where the storage is and give its sqlite() location: "eu"`,
    ],
    [
      "another law's where the tenant's takes one",
      [gdpr],
      { location: "in", safeguard: { second: "treaty" } },
      `${PATH} gives its safeguard under second and leaves gdpr unanswered: add gdpr`,
    ],
    [
      "one alone, though one law of the tenant's reads it",
      [gdpr],
      { location: "in", safeguard: "certification" },
      `${PATH} gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }`,
    ],
    [
      "one alone where only another law takes one",
      [second],
      { location: "us", safeguard: "certification" },
      `${PATH} gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }`,
    ],
    [
      "a word another law does not have, under its name",
      [second],
      { location: "in", safeguard: { gdpr: "trust", second: "treaty" } },
      `${PATH}, under gdpr, declares the safeguard "trust", which is none of `,
    ],
  ])("refuses %s", (_, active, holder, refusal) => {
    expect(under(active, holder)?.slice(0, refusal.length)).toBe(refusal);
  });
});

describe("where the GDPR takes a safeguard for a store", () => {
  it.each([
    ["outside the storage's regime, where no decision covers the country", "eu", "in", true],
    ["where a decision covers some recipients of the country alone", "eu", "us", true],
    ["in a storage's regime that is no adequate one", "us", "us", false],
    ["in the storage's regime, by another location of it", "us", "fedramp", false],
    ["where a decision covers the whole country", "eu", "ch", false],
    ["in the European Economic Area, from outside it", "us", "de", false],
    ["out of a storage kept nowhere adequate, to nowhere adequate", "in", "cn", true],
  ] as const)("is %s: from %s to %s, %s", (_, storage, location, takes) => {
    expect(gdpr.keepsUnderSafeguard(storage, location)).toBe(takes);
  });
});

describe("a store's safeguard per law under one law", () => {
  it.each([[{ gdpr: "certification" }], [{ otherwise: "certification" }]])(
    "refuses %j under one law, wherever the store is kept",
    (safeguard) => {
      const refusal = `${PATH} gives its safeguard per law, and the app is under one: give the value alone`;
      expect(judged({ location: "in", safeguard }, [gdpr])).toBe(refusal);
      expect(judged({ safeguard }, [gdpr])).toBe(refusal);
    },
  );

  it("judges the word before the place under one law, as it did", () => {
    expect(judged({ safeguard: "derogation" }, [gdpr])).toMatch(/rests keeping its data abroad/);
  });
});

describe("saidOfStore", () => {
  const given = (
    store: object,
    laws: readonly Law[] = both,
    storage: object = { location: "eu" },
  ) => saidOfStore({ laws, storage, store }, (_, { safeguard }) => safeguard ?? null);

  it("tells each law of the store with the safeguard the store gives it", () => {
    expect(
      given({ location: "in", safeguard: { gdpr: "certification", second: "treaty" } }),
    ).toEqual({ gdpr: "certification", second: "treaty" });
    expect(given({ location: "us", safeguard: { gdpr: "data-privacy-framework" } })).toEqual({
      gdpr: "data-privacy-framework",
      second: null,
    });
    expect(given({ location: "de" })).toEqual({ gdpr: null, second: null });
  });

  it.each([
    ["both are placed", { location: "in" }, { location: "eu" }],
    ["the storage is not", { location: "in" }, {}],
    ["the store is not", {}, { location: "eu" }],
  ])("tells no law of several of a safeguard that names none, where %s", (_, store, storage) => {
    // A word both laws have: nothing says whose clauses were signed.
    const word = "standard-contractual-clauses";
    expect(given({ ...store, safeguard: word }, both, storage)).toEqual({
      gdpr: null,
      second: null,
    });
    expect(
      given({ ...store, safeguard: { gdpr: "certification", otherwise: word } }, both, storage),
    ).toEqual({ gdpr: "certification", second: null });
  });

  it("refuses nothing, since nothing judges a former store: it is told as it is declared", () => {
    expect(given({ location: "in" })).toEqual({ gdpr: null, second: null });
    expect(
      given({ location: "us", safeguard: { gdpr: "certification", second: "treaty" } }),
    ).toEqual({ gdpr: "certification", second: null });
    expect(given({ location: "in", safeguard: { gdpr: "certification" } })).toEqual({
      gdpr: "certification",
      second: null,
    });
  });

  it.each([
    ["the one under its name", { gdpr: "certification", second: "treaty" }, "certification"],
    ["its own before otherwise", { gdpr: "certification", otherwise: "treaty" }, "certification"],
    ["the one of otherwise", { second: "treaty", otherwise: "certification" }, "certification"],
    ["none where it gives the law none", { second: "treaty" }, null],
  ])("tells one law, of a store that gives one per law, %s", (_, safeguard, said) => {
    for (const store of [{ location: "in", safeguard }, { safeguard }]) {
      expect(given(store, [gdpr])).toEqual({ gdpr: said });
    }
  });

  it("gives one law the word the store declares, wherever it is", () => {
    expect(given({ location: "in", safeguard: "certification" }, [gdpr])).toEqual({
      gdpr: "certification",
    });
    expect(given({ location: "de", safeguard: "certification" }, [gdpr])).toEqual({
      gdpr: "certification",
    });
    expect(given({ safeguard: "certification" }, [gdpr])).toEqual({ gdpr: "certification" });
  });

  const EACH = { gdpr: "certification", second: "treaty" };

  it.each([
    ["the store declares no location", { safeguard: EACH }, { location: "eu" }],
    ["the storage declares none", { location: "in", safeguard: EACH }, {}],
    ["neither declares one", { safeguard: EACH }, {}],
  ])("gives a law its own, never the other laws', where %s", (_, store, storage) => {
    expect(given(store, both, storage)).toEqual(EACH);
    const { safeguard: __, ...placed } = store;
    // A law the store names nothing for is given none.
    expect(given({ ...placed, safeguard: { gdpr: "certification" } }, both, storage)).toEqual({
      gdpr: "certification",
      second: null,
    });
    expect(given({ ...placed, safeguard: { third: "treaty" } }, both, storage)).toEqual({
      gdpr: null,
      second: null,
    });
  });
});
