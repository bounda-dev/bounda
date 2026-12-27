import { describe, expect, it, vi } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { lawsNamed } from "../kernel/laws/declared.ts";
import { memory } from "../memory/index.ts";
import { resolveConfig } from "./schema.ts";

const DECLARED = lawsNamed(["gdpr", "lgpd", "fadp"]);

const lawsOf = (laws: unknown, tenant: string | null = "acme") =>
  resolveConfig(
    { storage: memory(), runtime: { personalData: { laws: laws as never } } },
    DECLARED,
    tenant,
  ).runtime.personalData.laws;

const refusal = (laws: unknown): string => {
  try {
    lawsOf(laws);
  } catch (error) {
    if (error instanceof ConfigurationError) return error.message;
    throw error;
  }
  return "took them";
};

describe("the laws a tenant is under", () => {
  it("are every one the app declares where the configuration gives none", () => {
    expect(
      resolveConfig({ storage: memory() }, DECLARED, "acme").runtime.personalData.laws,
    ).toEqual(["gdpr", "lgpd", "fadp"]);
    expect(lawsOf(undefined)).toEqual(["gdpr", "lgpd", "fadp"]);
    expect(lawsOf(() => undefined)).toEqual(["gdpr", "lgpd", "fadp"]);
  });

  it("are those a list names, in the order the app declares them, whoever the tenant is", () => {
    expect(lawsOf(["fadp", "gdpr"])).toEqual(["gdpr", "fadp"]);
    expect(lawsOf(["fadp", "gdpr"], null)).toEqual(["gdpr", "fadp"]);
  });

  it("are those a function returns for the tenant", () => {
    const laws = vi.fn(({ tenant }: { readonly tenant: string }) =>
      tenant === "acme-br" ? ["lgpd"] : ["gdpr", "fadp"],
    );
    expect([lawsOf(laws, "acme-br"), lawsOf(laws, "acme-es")]).toEqual([
      ["lgpd"],
      ["gdpr", "fadp"],
    ]);
    expect(laws).toHaveBeenCalledWith({ tenant: "acme-br" });
  });

  it("are every one, the function not asked, where no tenant is known", () => {
    const laws = vi.fn(() => ["lgpd"]);
    expect(lawsOf(laws, null)).toEqual(["gdpr", "lgpd", "fadp"]);
    expect(laws).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a law the app does not declare",
      ["gdpr", "ccpa"],
      'runtime.personalData.laws names "ccpa", which bounda.personal-data.ts does not declare: it declares "gdpr", "lgpd", "fadp", and a tenant is under some of those or all',
    ],
    ["a law named twice", ["gdpr", "gdpr"], 'runtime.personalData.laws names "gdpr" twice'],
    [
      "an empty list",
      [],
      'runtime.personalData.laws must name at least one of the laws bounda.personal-data.ts declares, "gdpr", "lgpd", "fadp", not []: leave it out for every one of them',
    ],
    [
      "a law the app does not declare, for the tenant the function was asked of",
      () => ["ccpa"],
      'runtime.personalData.laws, for tenant "acme", names "ccpa", which bounda.personal-data.ts does not declare: it declares "gdpr", "lgpd", "fadp", and a tenant is under some of those or all',
    ],
    [
      "an empty list from a function",
      () => [],
      'runtime.personalData.laws, for tenant "acme", must name at least one of the laws bounda.personal-data.ts declares, "gdpr", "lgpd", "fadp", not []: return nothing for every one of them',
    ],
    [
      "what a function returns that is no list",
      () => "gdpr",
      'runtime.personalData.laws, for tenant "acme", must name at least one of the laws bounda.personal-data.ts declares, "gdpr", "lgpd", "fadp", not "gdpr": return nothing for every one of them',
    ],
    [
      "a promise of a list",
      async () => ["gdpr"],
      'runtime.personalData.laws, for tenant "acme", must be told at once, not by a promise',
    ],
    [
      "neither a list nor a function",
      "gdpr",
      "Invalid bounda.config.ts:\n  runtime.personalData.laws: Expected a list of some of the laws bounda.personal-data.ts declares, or a function of the tenant that returns one",
    ],
  ])("refuses %s", (_, laws, message) => {
    expect(refusal(laws)).toBe(message);
  });
});
