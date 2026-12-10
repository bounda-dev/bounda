import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createRedactor } from "./redaction.ts";

const sealed = (person: string) => ({
  $personal: { person, key: "k", iv: "i", data: "d" },
});

const UUID = "0b8f4c1e-7a52-4d3b-9e61-2f4a8c5d7e90";

describe("createRedactor", () => {
  it("turns sealed envelopes into null at any depth", () => {
    const redact = createRedactor();
    expect(
      redact({
        value: { a: sealed("p"), b: { c: [sealed("p"), 1] }, d: "clear" },
        persons: [],
      }),
    ).toEqual({ a: null, b: { c: [null, 1] }, d: "clear" });
  });

  it("replaces a person id wherever it appears as a value, keeping the rest", () => {
    const redact = createRedactor();
    const out = redact({
      value: { owner: "usr_Ab12-xY", list: ["usr_Ab12-xY", "other"], other: "kept" },
      persons: ["usr_Ab12-xY"],
    }) as { owner: string; list: string[]; other: string };
    expect(out.owner).not.toBe("usr_Ab12-xY");
    expect(out.list).toEqual([out.owner, "other"]);
    expect(out.other).toBe("kept");
  });

  it("keeps length, separators and the class of each character", () => {
    const redact = createRedactor();
    const id = "usr_Ab12-xY";
    const out = redact({ value: id, persons: [id] }) as string;
    expect(out).toHaveLength(id.length);
    const classOf = (char: string): string =>
      /[0-9]/.test(char)
        ? "digit"
        : /[a-z]/.test(char)
          ? "lower"
          : /[A-Z]/.test(char)
            ? "upper"
            : char;
    expect([...out].map(classOf)).toEqual([...id].map(classOf));
  });

  it("gives a UUID a stand-in that is still a UUID of the same version and variant", () => {
    const redact = createRedactor();
    const out = redact({ value: UUID, persons: [UUID] }) as string;
    expect(out).not.toBe(UUID);
    expect(z.uuid().safeParse(out).success).toBe(true);
    expect(out[14]).toBe(UUID[14]);
    expect(out[19]).toBe(UUID[19]);
  });

  it("gives the same id the same stand-in across calls and runs, and others another", () => {
    const first = createRedactor();
    const second = createRedactor();
    const a = first({ value: "person-1", persons: ["person-1"] });
    expect(first({ value: ["person-1"], persons: ["person-1"] })).toEqual([a]);
    expect(second({ value: "person-1", persons: ["person-1"] })).toBe(a);
    expect(first({ value: "person-1", persons: ["person-1"] })).toBe(a);
    expect(first({ value: "person-2", persons: ["person-2"] })).not.toBe(a);
  });

  it("derives a stand-in from the order ids are seen, not from the id", () => {
    const first = createRedactor();
    const second = createRedactor();
    const a = first({ value: "abcdef", persons: ["abcdef"] });
    expect(second({ value: "zyxwvu", persons: ["zyxwvu"] })).toBe(a);
    expect(first({ value: "zyxwvu", persons: ["zyxwvu"] })).not.toBe(a);
  });

  it("does not touch a string equal to an id the record does not name", () => {
    const redact = createRedactor();
    expect(redact({ value: "person-1", persons: [] })).toBe("person-1");
  });

  it("replaces a number id by its ordinal", () => {
    const redact = createRedactor();
    redact({ value: null, persons: ["10"] });
    expect(redact({ value: { id: 42, other: 7 }, persons: ["42"] })).toEqual({ id: 2, other: 7 });
    expect(redact({ value: 10, persons: ["10"] })).toBe(1);
  });

  it("passes other values through", () => {
    const redact = createRedactor();
    expect(redact({ value: [true, null, 1.5, "x"], persons: ["p"] })).toEqual([
      true,
      null,
      1.5,
      "x",
    ]);
  });
});
