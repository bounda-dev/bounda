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

const judged = (holder: object, laws: readonly Law[] = both, where: DataLocation = "eu") => {
  try {
    judgePlacement({ path: PATH, holder, where, fix, laws });
    return null;
  } catch (error) {
    if (error instanceof ConfigurationError) return error.message;
    throw error;
  }
};

describe("a store's safeguard under several laws", () => {
  it.each([
    ["a word every law that takes one admits, alone", "in", "standard-contractual-clauses"],
    ["one per law", "in", { gdpr: "certification", second: "treaty" }],
    ["one under a law's name and otherwise", "in", { gdpr: "certification", otherwise: "treaty" }],
    ["the one law's that takes one there, alone", "us", "data-privacy-framework"],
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
      `${PATH} gives its safeguard under gdpr and leaves second unanswered: add second, or otherwise for the laws not named`,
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
      "otherwise beside no law where a law that takes one does not admit it, naming that law",
      { location: "in", safeguard: { otherwise: "certification" } },
      `${PATH} gives otherwise for its safeguard and names no law, and second does not admit "certification" for a store kept in "in": give it its own beside it, { second: …, otherwise: "certification" }`,
    ],
    [
      "otherwise beside no law where no law that takes one admits it, naming them",
      { location: "in", safeguard: { otherwise: "nope" } },
      `${PATH} gives otherwise for its safeguard and names no law, and gdpr and second do not admit "nope" for a store kept in "in": give each its own, { gdpr: …, second: … }`,
    ],
    [
      "otherwise beside no law that holds nothing, as a word no law admits",
      { location: "in", safeguard: { otherwise: undefined } },
      `${PATH} gives otherwise for its safeguard and names no law, and gdpr and second do not admit undefined for a store kept in "in": give each its own, { gdpr: …, second: … }`,
    ],
    [
      "otherwise beside no law where every law that takes one admits it",
      { location: "in", safeguard: { otherwise: "standard-contractual-clauses" } },
      `${PATH} gives otherwise for its safeguard and names no law: give the value alone`,
    ],
    [
      "otherwise beside no law where one law takes one",
      { location: "us", safeguard: { otherwise: "data-privacy-framework" } },
      `${PATH} gives otherwise for its safeguard and names no law: give the value alone`,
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
      "a word alone that a law which takes one does not have, in that law's words and under its name",
      { location: "in", safeguard: "certification" },
      `${PATH}, under second, declares the safeguard "certification", which second does not have`,
    ],
    [
      "a word a law does not have under its name, in that law's words and under its name",
      { location: "in", safeguard: { gdpr: "derogation", second: "treaty" } },
      `${PATH}, under gdpr, rests keeping its data abroad on a derogation, which article 49 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of "data-privacy-framework" (article 45), "pipeda" (article 45), "appi" (article 45), "pipa" (article 45), "standard-contractual-clauses" (article 46(2)(c)), "binding-corporate-rules" (article 47), "code-of-conduct" (article 46(2)(e)), "certification" (article 46(2)(f))`,
    ],
    [
      "one per law without a location, as any safeguard without one",
      { safeguard: { gdpr: "certification", second: "treaty" } },
      `${PATH} declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it`,
    ],
  ])("refuses %s", (_, holder, refusal) => {
    expect(judged(holder)).toBe(refusal);
  });

  it.each([
    ["as declared", both],
    ["the other way round", [second, gdpr]],
  ])("takes what each of those sentences tells to write, the laws %s", (_, laws) => {
    const starts = (holder: object) => judged(holder, laws);
    // Otherwise alone, by which law lacks its word: the law named, and otherwise kept as it is.
    expect(starts({ location: "in", safeguard: { otherwise: "certification" } })).toMatch(
      /give it its own beside it, \{ second: …, otherwise: "certification" \}$/,
    );
    expect(
      starts({ location: "in", safeguard: { second: "treaty", otherwise: "certification" } }),
    ).toBeNull();
    expect(starts({ location: "in", safeguard: { otherwise: "treaty" } })).toMatch(
      /give it its own beside it, \{ gdpr: …, otherwise: "treaty" \}$/,
    );
    expect(
      starts({ location: "in", safeguard: { gdpr: "certification", otherwise: "treaty" } }),
    ).toBeNull();
    expect(starts({ location: "in", safeguard: { otherwise: "nope" } })).toMatch(
      /give each its own, \{ (gdpr: …, second: …|second: …, gdpr: …) \}$/,
    );
    expect(
      starts({ location: "in", safeguard: { gdpr: "certification", second: "treaty" } }),
    ).toBeNull();
    expect(
      starts({ location: "in", safeguard: { otherwise: "standard-contractual-clauses" } }),
    ).toMatch(/give the value alone$/);
    expect(starts({ location: "in", safeguard: "standard-contractual-clauses" })).toBeNull();
    // Where one law takes one, the value alone is that law's.
    expect(starts({ location: "us", safeguard: { otherwise: "data-privacy-framework" } })).toMatch(
      /give the value alone$/,
    );
    expect(starts({ location: "us", safeguard: "data-privacy-framework" })).toBeNull();
    expect(starts({ location: "us", safeguard: { gdpr: "data-privacy-framework" } })).toBeNull();
  });

  it("asks a law for a safeguard by where the storage is, and not where it takes the place for adequate", () => {
    // In the storage's own regime no law takes one, whatever the regime.
    expect(judged({ location: "us" }, both, "us")).toBeNull();
    expect(judged({ location: "in" }, both, "in")).toBeNull();
    // Switzerland is adequate under the GDPR, and second takes one there.
    expect(judged({ location: "ch" })).toBe(
      `${PATH} keeps its data in "ch" without a safeguard, storage keeps the app's in "eu", and second takes one for a store kept in "ch": give it the safeguard keeping it there rests on, or keep it where the storage is and give its sqlite() location: "eu"`,
    );
    expect(judged({ location: "ch", safeguard: "treaty" })).toBeNull();
  });

  it("gives a law that takes none there no safeguard to judge", () => {
    // The word is the GDPR's alone, and second, which takes none in the United States, is not
    // asked: nothing of second's refuses it.
    expect(judged({ location: "us", safeguard: "data-privacy-framework" })).toBeNull();
    expect(judged({ location: "us", safeguard: "data-privacy-framework" }, [second])).toBe(
      `${PATH} declares the safeguard "data-privacy-framework", which second does not have`,
    );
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
      given({ location: "in", safeguard: { gdpr: "certification", otherwise: "treaty" } }),
    ).toEqual({ gdpr: "certification", second: "treaty" });
    expect(given({ location: "in", safeguard: "standard-contractual-clauses" })).toEqual({
      gdpr: "standard-contractual-clauses",
      second: "standard-contractual-clauses",
    });
    expect(given({ location: "us", safeguard: "data-privacy-framework" })).toEqual({
      gdpr: "data-privacy-framework",
      second: null,
    });
    expect(given({ location: "de" })).toEqual({ gdpr: null, second: null });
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

  it("gives one law the word the store declares, and each what it declares where nothing tells a transfer", () => {
    expect(given({ location: "in", safeguard: "certification" }, [gdpr])).toEqual({
      gdpr: "certification",
    });
    expect(given({ location: "de", safeguard: "certification" }, [gdpr])).toEqual({
      gdpr: "certification",
    });
    expect(given({ safeguard: "certification" })).toEqual({
      gdpr: "certification",
      second: "certification",
    });
    expect(given({ location: "in", safeguard: "treaty" }, both, {})).toEqual({
      gdpr: "treaty",
      second: "treaty",
    });
  });

  const EACH = { gdpr: "certification", second: "treaty" };

  it.each([
    ["the store declares no location", { safeguard: EACH }, { location: "eu" }],
    ["the storage declares none", { location: "in", safeguard: EACH }, {}],
    ["neither declares one", { safeguard: EACH }, {}],
  ])("gives a law its own, never the other laws', where %s", (_, store, storage) => {
    expect(given(store, both, storage)).toEqual(EACH);
    const { safeguard: __, ...placed } = store;
    expect(
      given(
        { ...placed, safeguard: { gdpr: "certification", otherwise: "treaty" } },
        both,
        storage,
      ),
    ).toEqual(EACH);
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
