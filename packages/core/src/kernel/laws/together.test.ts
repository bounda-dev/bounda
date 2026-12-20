import { describe, expect, it } from "vitest";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { gdpr } from "./gdpr.ts";
import type { KeptUnderLaw, Law } from "./law.ts";
import { objectable, pendsObjection, survives } from "./together.ts";

const category = buildPersonalCategories({ module: undefined, retention: null }).default;

const NOTHING: KeptUnderLaw = { obliged: false, request: false, objection: false };

// A law that says of every category what it is given to say.
const saying = (said: Partial<Pick<Law, "keeps" | "objectable" | "pendsObjection">>): Law => ({
  ...gdpr,
  keeps: () => NOTHING,
  objectable: () => false,
  pendsObjection: () => false,
  ...said,
});

const keeping = (kept: Partial<KeptUnderLaw>): Law =>
  saying({ keeps: () => ({ ...NOTHING, ...kept }) });

describe("survives", () => {
  it("is what the one law the app is under keeps", () => {
    expect(survives([keeping({})], category)).toEqual({
      request: false,
      objection: false,
      tenant: false,
    });
    expect(survives([keeping({ request: true })], category)).toEqual({
      request: true,
      objection: false,
      tenant: false,
    });
    expect(survives([keeping({ objection: true })], category)).toEqual({
      request: false,
      objection: true,
      tenant: false,
    });
  });

  it("outlives a forgetting only when every law lets it", () => {
    const lets = keeping({ request: true, objection: true });
    const FORGOTTEN = { request: false, objection: false, tenant: false };
    expect(survives([lets, keeping({})], category)).toEqual(FORGOTTEN);
    expect(survives([keeping({}), lets], category)).toEqual(FORGOTTEN);
    expect(survives([lets, lets], category)).toEqual({
      request: true,
      objection: true,
      tenant: false,
    });
    expect(survives([keeping({ request: true }), keeping({ objection: true })], category)).toEqual(
      FORGOTTEN,
    );
  });

  it("outlives every forgetting as soon as one law requires it kept, whatever the others say", () => {
    const KEPT = { request: true, objection: true, tenant: true };
    const requires = keeping({ obliged: true });
    expect(survives([requires], category)).toEqual(KEPT);
    expect(survives([requires, keeping({})], category)).toEqual(KEPT);
    expect(survives([keeping({}), requires], category)).toEqual(KEPT);
  });

  it("is never asked of no law, under which everything would count as kept", () => {
    expect(() => survives([], category)).toThrow("what a forgetting keeps was asked of no law");
  });

  it("asks each law of the category itself", () => {
    const asked: unknown[] = [];
    const law = saying({
      keeps: (given) => {
        asked.push(given);
        return NOTHING;
      },
    });
    survives([law], category);
    expect(asked).toEqual([category]);
  });
});

describe("objectable and pendsObjection", () => {
  it("hold as soon as one law says so, of the category it is asked of", () => {
    const yes = saying({ objectable: () => true, pendsObjection: () => true });
    const no = saying({});
    expect(objectable([no], category)).toBe(false);
    expect(objectable([no, yes], category)).toBe(true);
    expect(pendsObjection([no], category)).toBe(false);
    expect(pendsObjection([no, yes], category)).toBe(true);
    const asked: unknown[] = [];
    objectable([saying({ objectable: (given) => asked.push(given) > 0 })], category);
    pendsObjection([saying({ pendsObjection: (given) => asked.push(given) > 0 })], category);
    expect(asked).toEqual([category, category]);
  });

  it("answer by one law's objection and by another's weighing apart", () => {
    expect(objectable([saying({ pendsObjection: () => true })], category)).toBe(false);
    expect(pendsObjection([saying({ objectable: () => true })], category)).toBe(false);
  });
});
