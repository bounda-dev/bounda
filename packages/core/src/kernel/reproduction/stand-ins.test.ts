import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createStandIns } from "./stand-ins.ts";

const anyField = () => true;

describe("createStandIns", () => {
  it.each([
    ["ana@example.com", /^[a-z]{3}@[a-z]{7}\.[a-z]{3}$/],
    ["+34 600 123 456", /^\+\d{2} \d{3} \d{3} \d{3}$/],
    ["Íñigo Ruiz", /^\p{Lu}\p{Ll}{4} [A-Z][a-z]{3}$/u],
    ["Иван", /^\p{Script=Cyrillic}{4}$/u],
    ["李小龙", /^\p{Script=Han}{3}$/u],
    ["1987-03-21", /^19\d{2}-(0[1-9]|1[0-2])-(0[1-9]|1\d|2[0-8])$/],
    ["1987-03-21T10:20:30.123Z", /^19\d{2}-\d{2}-\d{2}T[0-2]\d:[0-5]\d:[0-5]\d\.\d{3}Z$/],
    ["1987-03-21T10:20+02:00", /^19\d{2}-\d{2}-\d{2}T[0-2]\d:[0-5]\d\+02:00$/],
    ["28001", /^[1-9]\d{4}$/],
    [
      "0b6c1f0e-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    ],
  ])("puts another of the same form in place of %s", (value, form) => {
    const standIn = createStandIns().value(value, anyField);
    expect(standIn).toMatch(form);
    expect(standIn).not.toBe(value);
  });

  it("gives a date that is one", () => {
    const standIns = createStandIns();
    for (let day = 10; day < 29; day += 1) {
      const standIn = String(standIns.value(`1987-03-${day}T23:59:59Z`, anyField));
      expect(Number.isNaN(Date.parse(standIn))).toBe(false);
    }
  });

  it.each([
    [7, /^[1-9]$/],
    [0, /^[1-9]$/],
    [-12.5, /^-\d\d\.[1-9]$/],
    [1234567890, /^[1-9]\d{9}$/],
  ])("keeps the sign and the digits of %d", (value, form) => {
    const standIn = createStandIns().value(value, anyField);
    expect(standIn).toBeTypeOf("number");
    expect(standIn).not.toBe(value);
    expect(String(standIn)).toMatch(form);
  });

  it("gives null for what no other value of its form can stand in for", () => {
    const standIns = createStandIns();
    for (const value of [true, null, 1e300, "🙂", "---"]) {
      expect(standIns.value(value, anyField)).toBeNull();
    }
    expect(standIns.value("", anyField)).toBe("");
  });

  it("keeps the tag of an id, and not what looks like one at the head of a value", () => {
    const standIns = createStandIns();
    const text = "garcia_JuanPabloLopez";
    expect(standIns.person("cus_NffrFeUfNV2Hib")).toMatch(/^cus_[A-Za-z0-9]{14}$/);
    expect(standIns.value(text, anyField)).not.toContain("garcia");
  });

  it("replaces a key that is no field's name", () => {
    const standIn = createStandIns().value(
      { city: "Oslo", "ana@example.com": "x" },
      (key) => key === "city",
    );
    expect(Object.keys(standIn as object)).toEqual([
      "city",
      expect.stringMatching(/^[a-z]{3}@[a-z]{7}\.[a-z]{3}$/),
    ]);
  });

  it("never gives two persons the same one, however short their ids", () => {
    const standIns = createStandIns();
    const ids = Array.from({ length: 200 }, (_, index) => String(index));
    const given = ids.map((id) => standIns.person(id));
    expect(new Set(given).size).toBe(ids.length);
    expect(given.every((id) => /^[1-9]\d*$/.test(id))).toBe(true);
    expect(standIns.person("-")).toBe("person-201");
    expect(standIns.clean({ id: 7, ids: ["7", 8] })).toEqual({
      id: Number(given[7]),
      ids: [given[7], Number(given[8])],
    });
  });

  it("finds a person's id and a personal value inside other text, whatever its case, and brings an id back", () => {
    const standIns = createStandIns();
    const person = standIns.person("user-ana-1");
    const email = standIns.value("ana@example.com", anyField);
    const short = standIns.value("Ana", anyField);
    expect(standIns.text("cart:user-ana-1")).toBe(`cart:${person}`);
    expect(standIns.original(`cart:${person}`)).toBe("cart:user-ana-1");
    expect(standIns.clean({ "to ANA@example.com": ["for Ana, in Banana"] })).toEqual({
      [`to ${email}`]: [`for ${short}, in Banana`],
    });
  });

  it("leaves another field that holds a country or a size alone, and replaces it in a message", () => {
    const standIns = createStandIns();
    const country = standIns.value("ES", anyField);
    expect(standIns.clean({ to: "ES", vat: 21 })).toEqual({ to: "ES", vat: 21 });
    expect(standIns.message("no VAT for ES")).toBe(`no VAT for ${country}`);
  });

  it("replaces a copy of a long number, and takes out one of what nothing can stand in for", () => {
    const standIns = createStandIns();
    const phone = standIns.value(600123456, anyField);
    standIns.value("🙂🙂🙂", anyField);
    expect(standIns.clean({ call: 600123456, or: "600123456", mood: "so 🙂🙂🙂" })).toEqual({
      call: phone,
      or: String(phone),
      mood: "so ",
    });
  });

  it("does not take a number inside a longer one for a person's id", () => {
    const standIns = createStandIns();
    const person = standIns.person("1234567");
    expect(standIns.text("order 91234567 of 1234567")).toBe(`order 91234567 of ${person}`);
  });

  it("says the same for the same value, and never the value", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ unit: "grapheme", minLength: 1 })), (values) => {
        const standIns = createStandIns();
        const given = values.map((value) => standIns.value(value, anyField));
        expect(values.map((value) => standIns.value(value, anyField))).toEqual(given);
        given.forEach((standIn, index) => {
          expect(standIn).not.toBe(values[index]);
        });
      }),
    );
  });
});
