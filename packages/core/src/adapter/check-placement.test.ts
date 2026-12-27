import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { checkPlacement } from "./check-placement.ts";

describe("checkPlacement", () => {
  it("refuses a storage in global, which is in no jurisdiction to judge a store against", () => {
    expect(() =>
      checkPlacement({
        laws: ["gdpr"],
        path: "readModels.search",
        holder: { location: "global", safeguard: "standard-contractual-clauses" },
        where: "global",
        fix: () => "never",
      }),
    ).toThrow(
      'storage declares the location "global", and storage is where the app keeps its data, which "global" places in no jurisdiction: declare where it keeps it, or no location',
    );
  });

  it("refuses a storage location it does not know, as a ConfigurationError", () => {
    expect(() =>
      checkPlacement({
        laws: ["gdpr"],
        path: "readModels.search",
        holder: { location: "eu" },
        where: "jurisdiction eu" as never,
        fix: () => "never",
      }),
    ).toThrow(
      new ConfigurationError(
        'storage declares where it keeps its data as "jurisdiction eu", which is no location Bounda knows: a country by its ISO 3166-1 alpha-2 code in lower case, such as "de", or one of "eu", "eea", "fedramp", "fedramp-high", "global"',
      ),
    );
  });

  it("accepts a store with neither location nor safeguard under a storage that declares none", () => {
    expect(() =>
      checkPlacement({
        laws: ["gdpr"],
        path: "readModels.search",
        holder: {},
        where: undefined,
        fix: () => "",
      }),
    ).not.toThrow();
  });

  const placed = (holder: object, where: "eu" | undefined) => ({
    path: "readModels.search",
    holder,
    where,
    fix: () => 'give it location: "eu"',
  });

  it.each([
    [
      "a store abroad without a safeguard",
      { location: "us" },
      /^readModels\.search keeps its data in "us" without a safeguard, /,
    ],
    [
      "a safeguard where keeping the data is no transfer",
      { location: "de", safeguard: "standard-contractual-clauses" },
      /so keeping it there is no transfer: remove its safeguard$/,
    ],
    [
      "a derogation",
      { location: "us", safeguard: "derogation" },
      /^readModels\.search rests keeping its data abroad on "derogation", /,
    ],
    [
      "a word that is no safeguard",
      { location: "us", safeguard: "trust" },
      /^readModels\.search declares the safeguard "trust", which is none of /,
    ],
  ])("has the law judge %s", (_, holder, refusal) => {
    expect(() => checkPlacement({ laws: ["gdpr"], ...placed(holder, "eu") })).toThrow(refusal);
  });

  it.each([
    [
      "a location it does not know",
      { location: "mars" },
      "eu",
      /^readModels\.search declares where it keeps its data as "mars", which is no location Bounda knows/,
    ],
    [
      "a safeguard and no location",
      { safeguard: "standard-contractual-clauses" },
      "eu",
      /^readModels\.search declares a safeguard and no location: /,
    ],
    [
      "a safeguard under a storage that declares no location",
      { location: "us", safeguard: "standard-contractual-clauses" },
      undefined,
      /^readModels\.search keeps its data in "us" under a safeguard, and storage declares no location, /,
    ],
    [
      "no location under a storage that declares one",
      {},
      "eu",
      /^readModels\.search declares no location, and storage keeps the app's in "eu": every store says where it is kept, so give it location: "eu"$/,
    ],
  ] as const)("refuses %s, which no law is needed for", (_, holder, where, refusal) => {
    expect(() => checkPlacement({ laws: ["gdpr"], ...placed(holder, where) })).toThrow(refusal);
  });

  it("refuses laws that name none, which would leave the store unjudged, a law Bounda does not admit, and one named twice", () => {
    expect(() => checkPlacement({ laws: [], ...placed({ location: "us" }, "eu") })).toThrow(
      new ConfigurationError(
        'laws must be a list of the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa", not []',
      ),
    );
    expect(() =>
      checkPlacement({ laws: ["pipeda" as never], ...placed({ location: "eu" }, "eu") }),
    ).toThrow(
      new ConfigurationError(
        'laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
      ),
    );
    expect(() =>
      checkPlacement({ laws: "gdpr" as never, ...placed({ location: "eu" }, "eu") }),
    ).toThrow(
      new ConfigurationError(
        'laws must be a list of the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa", not "gdpr"',
      ),
    );
    expect(() =>
      checkPlacement({ laws: ["gdpr", "gdpr"], ...placed({ location: "eu" }, "eu") }),
    ).toThrow(new ConfigurationError('laws names "gdpr" twice'));
  });
});
