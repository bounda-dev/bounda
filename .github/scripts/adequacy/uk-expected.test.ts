import { describe, expect, it } from "vitest";
import { UK_PARTIAL_ADEQUACY } from "../../../packages/core/src/modules/uk-transfer.ts";
import {
  UK_DECIDED_COUNTRIES,
  UK_KEPT_DECISIONS,
  UK_OTHER_INSTRUMENTS,
  UK_REGULATIONS,
} from "./uk-expected.ts";

const citationOf = (celex: string): string => {
  const [, year = "", number = ""] = /^3(\d{4})D0*(\d+)$/.exec(celex) ?? [];
  return `${year}/${number}`;
};

describe("what Bounda expects of the United Kingdom's law", () => {
  it("names each country in one list alone, and rests it on one act", () => {
    expect(new Set(UK_DECIDED_COUNTRIES).size).toBe(UK_DECIDED_COUNTRIES.length);
    const resting = [
      ...Object.values(UK_KEPT_DECISIONS),
      ...Object.values(UK_REGULATIONS).map(({ country }) => country),
    ];
    expect(new Set(resting).size).toBe(resting.length);
  });

  // Read in each act: which transfers it covers is in its text, which no search tells.
  it("holds as partial the countries whose act covers some recipients alone", () => {
    expect(Object.keys(UK_PARTIAL_ADEQUACY).sort()).toEqual(["CA", "JP", "KR", "US"]);
  });

  it("rests each partial decision on the act its text names", () => {
    for (const [country, { decision }] of Object.entries(UK_PARTIAL_ADEQUACY)) {
      const kept = Object.entries(UK_KEPT_DECISIONS).find(([, code]) => code === country);
      const made = Object.entries(UK_REGULATIONS).find(([, { country: code }]) => code === country);
      if (kept !== undefined) expect(decision).toContain(citationOf(kept[0]));
      else {
        expect(decision).toContain(made?.[1].title.replace(/^The /, "the "));
        expect(decision).toContain(`(${made?.[0].replace("uksi/", "SI ")})`);
      }
    }
  });

  it("holds no instrument as both an approval and another thing", () => {
    expect(
      Object.keys(UK_OTHER_INSTRUMENTS).filter((path) => Object.hasOwn(UK_REGULATIONS, path)),
    ).toEqual([]);
  });
});
