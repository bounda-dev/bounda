import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  leavesIn,
  MIN_SUBSTRING_LENGTH,
  matches,
  needlesOf,
  sameValueText,
} from "./value-search.ts";

const found = (value: unknown, haystack: unknown, opaque = false): boolean => {
  const [needle] = needlesOf({ values: [value], personId: "c-1" });
  if (needle === undefined) throw new Error("no needle");
  return leavesIn(haystack, opaque).some((leaf) => matches(needle, leaf));
};

describe("needlesOf", () => {
  it("takes every string and number however deep, once whatever its case, and never a key", () => {
    const needles = needlesOf({
      values: [
        { email: "Ana@example.com", address: { street: "Main St 1", floor: 3 } },
        ["ana@EXAMPLE.com", 42n, new Date("2026-01-01T00:00:00Z")],
        true,
        null,
        undefined,
        "  ",
      ],
      personId: "c-1",
    });
    expect(needles.map(({ value }) => value)).toEqual([
      "Ana@example.com",
      "Main St 1",
      "3",
      "42",
      "2026-01-01T00:00:00.000Z",
    ]);
  });

  it("never looks for the person's id, which stays by design", () => {
    expect(needlesOf({ values: ["C-1", "c-1"], personId: "c-1" })).toEqual([]);
  });
});

describe("matching", () => {
  it(`finds a value of ${MIN_SUBSTRING_LENGTH} characters or more inside any text, case aside`, () => {
    expect(found("ana@example.com", "no mailbox for ANA@EXAMPLE.COM.")).toBe(true);
    expect(found("Garcia", "AnaGarciaLopez")).toBe(true);
    expect(found("Garcia", "Garci")).toBe(false);
  });

  it("finds a shorter value only as a whole word", () => {
    expect(found("Ana", "Hello, ana!")).toBe(true);
    expect(found("Ana", "Ana")).toBe(true);
    expect(found("Ana", "Banana")).toBe(false);
    expect(found("ada", "metadata")).toBe(false);
    expect(found("Zoë", "für Zoë.")).toBe(true);
    expect(found("Zoë", "Zoëy")).toBe(false);
    expect(found("a.b", "axb")).toBe(false);
    expect(found("a+b", "x a+b y")).toBe(true);
  });

  it("compares key material and ciphertext whole, never inside", () => {
    expect(found("Ana", "xAna/+", true)).toBe(false);
    expect(found("ana", "ANA", true)).toBe(true);
    expect(
      found("Ana", { $personal: { person: "c-1", key: "k", iv: "+Ana+", data: "Ana+" } }),
    ).toBe(false);
    expect(found("Ana", { persons: [{ person: "c-2", fingerprint: "+Ana+" }] })).toBe(false);
    expect(found("Ana", { $personal: { person: "Ana Smith", key: "k", iv: "i", data: "d" } })).toBe(
      true,
    );
    expect(leavesIn({ $personal: { person: "c-1", key: "k", iv: "i", data: "d" } })).toEqual([
      { path: ["$personal", "person"], text: "c-1", lower: "c-1", opaque: false },
      { path: ["$personal", "key"], text: "k", lower: "k", opaque: true },
      { path: ["$personal", "iv"], text: "i", lower: "i", opaque: true },
      { path: ["$personal", "data"], text: "d", lower: "d", opaque: true },
    ]);
    expect(leavesIn({ $personal: null })).toEqual([
      { path: ["$personal"], text: "$personal", lower: "$personal", opaque: false },
    ]);
  });

  it("reads a JSON document held as text, its keys included, and bytes as UTF-8", () => {
    expect(found("ana@example.com", '{"to":["ana@example.com"]}')).toBe(true);
    expect(found("ana@example.com", '{"ana@example.com":3}')).toBe(true);
    expect(found("ana@example.com", "{not json ana@example.com")).toBe(true);
    expect(found("ana@example.com", new TextEncoder().encode("to ana@example.com"))).toBe(true);
    expect(found("ana@example.com", new TextEncoder().encode("to ana@example.com").buffer)).toBe(
      true,
    );
    expect(found("2026-01-01T00:00:00.000Z", new Date("2026-01-01T00:00:00Z"))).toBe(true);
    expect(found("42", 42)).toBe(true);
    expect(leavesIn(42n)).toEqual([{ path: [], text: "42", lower: "42", opaque: false }]);
    expect(leavesIn(new Date("not a date"))).toEqual([
      { path: [], text: "", lower: "", opaque: false },
    ]);
    expect(leavesIn("true")).toEqual([{ path: [], text: "true", lower: "true", opaque: false }]);
    expect(leavesIn('  ["ana@example.com"]').map(({ path }) => path)).toEqual([[], ["[0]"]]);
    expect(leavesIn('{"a":1} trailing').map(({ text }) => text)).toEqual(['{"a":1} trailing']);
    expect(leavesIn("plain [text").map(({ text }) => text)).toEqual(["plain [text"]);
    expect(found("42", [true, null, undefined, () => 42])).toBe(false);
  });

  it("finds a JSON document held as text whole, whatever its case and however deep, and not by a word in it", () => {
    const text = '{"number":"J7654321","issued":"Spain"}';
    for (const copy of [
      text,
      text.toUpperCase(),
      { copies: [text] },
      JSON.stringify({ copies: [text] }),
      JSON.stringify({ outer: JSON.stringify([text]) }),
      `Passport: ${text}`,
    ]) {
      expect(found(text, copy)).toBe(true);
    }
    for (const other of ["Spain", { country: "Spain" }, '{"issued":"Spain"}', '["number"]']) {
      expect(found(text, other)).toBe(false);
    }
    expect(found('["ES"]', '{"langs":["ES"]}')).toBe(false);
    expect(found('{"floor":3}', { copies: ['{"floor":3}'] })).toBe(true);
  });

  it("tells apart two documents JSON would read alike", () => {
    expect(found('{"card":6304000000000000001}', '{"card":6304000000000000002}')).toBe(false);
  });

  it("takes a JSON document without a text or a number in it for no copy of another", () => {
    for (const empty of ["{}", "[]", "[null]", '{"news":false}', '{"note":" "}', '{"a":[{}]}']) {
      expect(found(empty, { tags: empty })).toBe(false);
    }
  });

  it("looks for a JSON document nested deeper than the stack", () => {
    const deep = `${"[".repeat(20_000)}1${"]".repeat(20_000)}`;
    expect(needlesOf({ values: [deep], personId: "c-1" })).toHaveLength(1);
  });

  it("names the path to what it found", () => {
    const self: Record<string, unknown> = { to: "ana@example.com" };
    self.self = self;
    expect(leavesIn({ payload: '{"lines":[{"note":"x"}]}' }).map(({ path }) => path)).toEqual([
      ["payload"],
      ["payload"],
      ["payload", "lines"],
      ["payload", "lines", "[0]", "note"],
      ["payload", "lines", "[0]", "note"],
    ]);
    expect(leavesIn(self).filter(({ text }) => text === "ana@example.com")).toHaveLength(1);
  });
});

describe("canonicalJson and sameValueText", () => {
  it("orders object keys at every depth and keeps arrays as they are", () => {
    expect(JSON.stringify(canonicalJson({ c: 1, b: { z: 1, a: [{ y: 2, x: 1 }] }, a: 3 }))).toBe(
      '{"a":3,"b":{"a":[{"x":1,"y":2}],"z":1},"c":1}',
    );
    expect(canonicalJson(["b", "a"])).toEqual(["b", "a"]);
    const date = new Date("2026-01-01T00:00:00.000Z");
    expect(canonicalJson(date)).toBe(date);
    expect(canonicalJson(null)).toBeNull();
  });

  it("tells values apart as JSON keeps them, a date as its text", () => {
    expect(sameValueText({ b: 1, a: 2 })).toBe(sameValueText({ a: 2, b: 1 }));
    expect(sameValueText(new Date("2026-01-01T00:00:00.000Z"))).toBe('"2026-01-01T00:00:00.000Z"');
    expect(sameValueText("2026-01-01T00:00:00.000Z")).toBe('"2026-01-01T00:00:00.000Z"');
    expect(sameValueText(new Date(Number.NaN))).toBe("null");
    expect(sameValueText(undefined)).toBe("undefined");
    expect(sameValueText([1, 2])).not.toBe(sameValueText([2, 1]));
  });
});
