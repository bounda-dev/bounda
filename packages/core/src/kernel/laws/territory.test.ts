import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { transfersOf } from "./territory.ts";

const { storeSafeguard } = transfersOf<"treaty" | "derogation", never, "treaty">({
  within: "CH",
  isAdequate: () => false,
  partialOf: () => null,
  safeguards: ["treaty", "derogation"],
  storeSafeguards: ["treaty"],
  partialSafeguards: [],
  articles: { adequacy: "16(1)", treaty: "16(2)(a)", derogation: "17" },
  words: {
    territory: "Switzerland",
    authority: "the Federal Council",
    occasional: "occasional transfers",
  },
});

const refusal = (safeguard: unknown): string => {
  try {
    storeSafeguard({ path: "storage", safeguard });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("transfersOf", () => {
  it("refuses a store a derogation by the article of the law it is", () => {
    expect(refusal("derogation")).toBe(
      'storage rests keeping its data abroad on "derogation", which article 17 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of "treaty" (article 16(2)(a))',
    );
  });

  it("takes what is no safeguard of the law for none, a store's own for allowed", () => {
    expect(refusal("addendum")).toBe(
      'storage declares the safeguard "addendum", which is none of "treaty" (article 16(2)(a))',
    );
    expect(() => storeSafeguard({ path: "storage", safeguard: "treaty" })).not.toThrow();
  });
});
