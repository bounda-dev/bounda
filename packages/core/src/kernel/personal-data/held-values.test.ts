import { describe, expect, it } from "vitest";
import { createHeldValues } from "./held-values.ts";

const holding = (...values: readonly unknown[]) => {
  const held = createHeldValues("ada-1");
  held.add(values);
  return held.quotedBy;
};

describe("createHeldValues", () => {
  it("finds a value inside another, whatever its case and however deep", () => {
    const quoted = holding("AB-4111-1111");
    expect(quoted("ab-4111-1111")).toBe(true);
    expect(quoted("Ada paid with AB-4111-1111 twice")).toBe(true);
    expect(quoted({ paid: [{ with: "AB-4111-1111" }] })).toBe(true);
    expect(quoted("4111")).toBe(false);
  });

  it("finds each part of one", () => {
    const quoted = holding({ number: "4111-1111", cvv: "973", month: 4 });
    expect(["card 4111-1111", "973"].map(quoted)).toEqual([true, true]);
    expect(["4", 4].map(quoted)).toEqual([false, false]);
  });

  it("finds a document held as JSON text whole, and not by the words it has in it", () => {
    const text = JSON.stringify({ number: "J7654321", issued: "Spain" });
    const quoted = holding(text);
    const copies = [text, `Label: ${text}`, { copies: [text] }, JSON.stringify({ document: text })];
    expect(copies.map(quoted)).toEqual(copies.map(() => true));
    expect(quoted("Spain")).toBe(false);
    expect(holding("J7654321")(text)).toBe(true);
    expect(quoted(new Date(Number.NaN))).toBe(false);
  });

  it("finds a short one only where it is all the other says, and never one of a letter or two", () => {
    const quoted = holding("1234", "x7");
    expect(["1234", "x7"].map(quoted)).toEqual([true, false]);
    expect(quoted("1234 Main Street")).toBe(false);
  });

  it("finds a number wherever it is kept as text, and nothing in the person's id or while it holds none", () => {
    expect(holding(41111111)("41111111")).toBe(true);
    expect(holding("ada-1")("ada-1")).toBe(false);
    expect(holding()("anything")).toBe(false);
  });
});
