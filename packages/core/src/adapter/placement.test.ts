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
      "a word alone that a law which takes one does not have, in that law's words",
      { location: "in", safeguard: "certification" },
      `${PATH} declares the safeguard "certification", which second does not have`,
    ],
    [
      "a word a law does not have under its name, in that law's words",
      { location: "in", safeguard: { gdpr: "derogation", second: "treaty" } },
      `${PATH} rests keeping its data abroad on a derogation, which article 49 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of "data-privacy-framework" (article 45), "pipeda" (article 45), "appi" (article 45), "pipa" (article 45), "standard-contractual-clauses" (article 46(2)(c)), "binding-corporate-rules" (article 47), "code-of-conduct" (article 46(2)(e)), "certification" (article 46(2)(f))`,
    ],
    [
      "one per law without a location, as any safeguard without one",
      { safeguard: { gdpr: "certification", second: "treaty" } },
      `${PATH} declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it`,
    ],
  ])("refuses %s", (_, holder, refusal) => {
    expect(judged(holder)).toBe(refusal);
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

describe("a store's safeguard per law under one law, and under none", () => {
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

  it("leaves it to the start under no law", () => {
    expect(judged({ location: "in", safeguard: { gdpr: "certification" } }, [])).toBeNull();
    expect(judged({ safeguard: { gdpr: "certification" } }, [])).toBe(
      `${PATH} declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it`,
    );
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
    expect(given({ location: "in", safeguard: { gdpr: "certification" } }, [gdpr])).toEqual({
      gdpr: { gdpr: "certification" },
    });
  });

  it("gives one law what the store declares, and each what it declares where nothing tells a transfer", () => {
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
});
