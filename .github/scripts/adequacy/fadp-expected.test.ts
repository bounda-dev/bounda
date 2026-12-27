import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FADP_ADEQUATE_COUNTRIES,
  FADP_PARTIAL_ADEQUACY,
} from "../../../packages/core/src/modules/fadp-transfer.ts";
import { EEA_COUNTRIES } from "../../../packages/core/src/modules/recipient.ts";
import { countryName } from "./entry.ts";
import { FADP_CONDITIONS, FADP_NAMED_COUNTRIES, FADP_TERRITORIES } from "./fadp-expected.ts";

const reference = readFileSync(
  new URL("../../../docs/src/content/docs/reference/fadp.md", import.meta.url),
  "utf8",
);

describe("what the check expects of Switzerland", () => {
  it("holds the words of every partial entry, and takes no country for both", () => {
    expect(Object.keys(FADP_CONDITIONS)).toEqual(Object.keys(FADP_PARTIAL_ADEQUACY));
    expect(new Set(FADP_NAMED_COUNTRIES).size).toBe(FADP_NAMED_COUNTRIES.length);
  });

  it("counts each territory the annex leaves out with a country it names", () => {
    for (const [territory, country] of Object.entries(FADP_TERRITORIES)) {
      expect(FADP_ADEQUATE_COUNTRIES).toContain(territory);
      expect(FADP_NAMED_COUNTRIES).toContain(country);
      expect(FADP_NAMED_COUNTRIES).not.toContain(territory);
    }
  });

  it("is what the reference lists as adequate as a whole", () => {
    const list = /\| The European Economic Area, ([^|]+) \(`FADP_ADEQUATE_COUNTRIES`\)/.exec(
      reference,
    )?.[1];
    const names = (list ?? "").split(/, | and /).map((name) => name.replace(/^the /, ""));
    const others = FADP_ADEQUATE_COUNTRIES.filter(
      (country) => !(EEA_COUNTRIES as readonly string[]).includes(country),
    );
    expect(names.sort()).toEqual(others.map(countryName).sort());
  });
});
