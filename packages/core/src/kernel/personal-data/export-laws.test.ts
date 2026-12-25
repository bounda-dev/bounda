import { describe, expect, it } from "vitest";
import { ValidationError } from "../../contracts/errors.ts";
import { gdpr } from "../laws/gdpr.ts";
import { saidUnder } from "../laws/law.ts";
import { hasRuntimeText } from "../shared/runtime-text.ts";
import { keepsNothing, lawSaying } from "../test-support.ts";
import type { ExportedStore } from "./export.ts";
import { lawsAsked, storesUnder } from "./export-laws.ts";

const third = lawSaying("third", {});
const three = [gdpr, keepsNothing, third];

const asked = (declared: readonly (typeof gdpr)[], laws: unknown) =>
  lawsAsked({
    declared,
    asked: laws,
    needs: "exportPersonalData needs the laws it is asked under",
  }).map(({ name }) => name);

const refusal = (declared: readonly (typeof gdpr)[], laws: unknown): unknown => {
  try {
    asked(declared, laws);
    return null;
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return [error.message, error.issues];
  }
};

const refused = (...names: readonly string[]) => {
  const expected = `one or more of ${names.map((name) => `"${name}"`).join(", ")}, the laws the app is under, each once`;
  return [
    `exportPersonalData needs the laws it is asked under: ${expected}`,
    [{ path: ["laws"], message: `Expected ${expected}` }],
  ];
};

describe("lawsAsked", () => {
  it("is the app's law where it is under one and none is asked", () => {
    expect(asked([gdpr], undefined)).toEqual(["gdpr"]);
    expect(asked([keepsNothing], undefined)).toEqual(["keeps-nothing"]);
  });

  it("is those asked, in the order the app declares them", () => {
    expect(asked([gdpr], ["gdpr"])).toEqual(["gdpr"]);
    expect(asked(three, ["third", "gdpr"])).toEqual(["gdpr", "third"]);
    expect(asked(three, ["keeps-nothing"])).toEqual(["keeps-nothing"]);
    expect(asked(three, ["third", "keeps-nothing", "gdpr"])).toEqual([
      "gdpr",
      "keeps-nothing",
      "third",
    ]);
  });

  it("refuses none under two laws or more, naming them", () => {
    expect(refusal([gdpr, keepsNothing], undefined)).toEqual(refused("gdpr", "keeps-nothing"));
    expect(refusal(three, undefined)).toEqual(refused("gdpr", "keeps-nothing", "third"));
  });

  it.each([
    ["no law", []],
    ["what is no list", "gdpr"],
    ["what is no list", null],
    ["what is no list", { 0: "gdpr", length: 1 }],
    ["a law the app is not under", ["third"]],
    ["a law the app is not under beside one it is", ["gdpr", "third"]],
    ["what is no name", ["gdpr", 7]],
    ["a law twice", ["gdpr", "gdpr"]],
    ["a list of holes", new Array(1)],
    ["a list of holes as long as a list gets", new Array(2 ** 32 - 1)],
    ["a hole beside a law", Object.assign(new Array(2), { 1: "gdpr" })],
    ["a law beside a hole", Object.assign(new Array(2), { 0: "gdpr" })],
  ])("refuses %s, under one law as under several, in words of the app's laws alone", (_, laws) => {
    expect(refusal([gdpr], laws)).toEqual(refused("gdpr"));
    expect(refusal([gdpr, keepsNothing], laws)).toEqual(refused("gdpr", "keeps-nothing"));
  });

  it("vouches for its text, which names nothing of what was asked", () => {
    try {
      asked([gdpr], ["a person's name"]);
    } catch (error) {
      expect(hasRuntimeText(error)).toBe(true);
      expect(JSON.stringify([error, (error as Error).message])).not.toContain("a person");
      return;
    }
    expect.unreachable();
  });
});

const TRANSFER = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
} as const;

const store = (laws: object): ExportedStore => ({
  store: "read-model",
  readModel: "search",
  location: "us",
  laws: laws as ExportedStore["laws"],
});

describe("storesUnder", () => {
  const both = store({ gdpr: { transfer: TRANSFER }, "keeps-nothing": { transfer: TRANSFER } });
  const one = store({ gdpr: { transfer: TRANSFER }, "keeps-nothing": { transfer: null } });

  it("lists a store some law asked says is a transfer, with what those laws say alone", () => {
    expect(storesUnder([both, one], [gdpr, keepsNothing])).toEqual([both, one]);
    expect(storesUnder([both, one], [gdpr])).toEqual([
      store({ gdpr: { transfer: TRANSFER } }),
      store({ gdpr: { transfer: TRANSFER } }),
    ]);
  });

  it("leaves out a store that is a transfer under a law not asked alone", () => {
    expect(storesUnder([both, one], [keepsNothing])).toEqual([
      store({ "keeps-nothing": { transfer: TRANSFER } }),
    ]);
  });
});

describe("saidUnder", () => {
  it("keeps what the laws named say, and nothing of a law the thing does not name", () => {
    const said = { gdpr: 1, third: 3 } as { readonly gdpr: number };
    expect(saidUnder(said, [gdpr, keepsNothing])).toEqual({ gdpr: 1 });
    expect(saidUnder(said, [third])).toEqual({ third: 3 });
    expect(saidUnder(said, [])).toEqual({});
  });
});
