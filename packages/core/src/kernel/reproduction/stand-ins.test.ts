import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createStandIns } from "./stand-ins.ts";
import type { ValueShape } from "./value-shape.ts";

const now = new Date("2026-05-04T10:00:00.000Z");
const shapeWith = (shape: Pick<Partial<ValueShape>, "isField" | "list">): ValueShape => {
  const whole: ValueShape = {
    isField: () => true,
    list: null,
    at: () => whole,
    item: () => whole,
    ...shape,
  };
  return whole;
};
const anyField = shapeWith({});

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
    const standIn = createStandIns({ now }).value(value, anyField);
    expect(standIn).toMatch(form);
    expect(standIn).not.toBe(value);
  });

  it("gives a date that is one", () => {
    const standIns = createStandIns({ now });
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
    const standIn = createStandIns({ now }).value(value, anyField);
    expect(standIn).toBeTypeOf("number");
    expect(standIn).not.toBe(value);
    expect(String(standIn)).toMatch(form);
  });

  it("gives null for what no other value of its form can stand in for", () => {
    const standIns = createStandIns({ now });
    for (const value of [true, null, 1e300, "🙂", "---"]) {
      expect(standIns.value(value, anyField)).toBeNull();
    }
    expect(standIns.value("", anyField)).toBe("");
  });

  it.each([
    ["2005-03-21", 2000, 2025],
    ["2031-01-01", 2027, 2099],
  ])("keeps %s before or after the failure", (value, from, to) => {
    const standIns = createStandIns({ now });
    for (let day = 10; day < 29; day += 1) {
      const year = Number(
        String(standIns.value(`${value.slice(0, 8)}${day}`, anyField)).slice(0, 4),
      );
      expect(year).toBeGreaterThanOrEqual(from);
      expect(year).toBeLessThanOrEqual(to);
    }
  });

  it("draws one of a closed list by the order alone, a different one for each value", () => {
    const list = ["male", "female", "other"];
    const shape = shapeWith({ list });
    const drawn = list.map((value) => createStandIns({ now }).value(value, shape));
    expect(new Set(drawn).size).toBe(1);
    expect(list).toContain(drawn[0]);
    const standIns = createStandIns({ now });
    const given = list.map((value) => standIns.value(value, shape));
    expect([...given].sort()).toEqual([...list].sort());
    expect(list.map((value) => standIns.value(value, shape))).toEqual(given);
    expect(standIns.clean("she is female")).toBe(`she is ${given[1]}`);
    expect(standIns.text("list-female")).toBe("list-female");
  });

  it("takes a few digits for a person's id only where an id is named", () => {
    const standIns = createStandIns({ now });
    const person = standIns.person("10");
    expect(
      standIns.clean({
        qty: 10,
        paid: 10,
        due: "2026-10-10",
        customerId: 10,
        order_id: "order-10",
        IDs: ["10"],
      }),
    ).toEqual({
      qty: 10,
      paid: 10,
      due: "2026-10-10",
      customerId: Number(person),
      order_id: `order-${person}`,
      IDs: [person],
    });
    expect(standIns.original(`order-${person}`)).toBe("order-10");
    expect(standIns.value(10, anyField, "age")).toBeLessThan(100);
    expect(standIns.value({ customerId: 10 }, anyField)).toEqual({ customerId: Number(person) });
  });

  it("finds a long number behind letters or a prefix, and a copy written in another way", () => {
    const standIns = createStandIns({ now });
    const id = standIns.person("40721133");
    const phone = standIns.value("612345679", anyField);
    const name = standIns.value(' Íñigo "Iñi" Ruiz', anyField);
    expect(standIns.text("ACC40721133")).toBe(`ACC${id}`);
    expect(standIns.text("tel:0034612345679")).toBe(`tel:0034${phone}`);
    const trimmed = String(name).trim();
    expect(standIns.text('Íñigo "Iñi" Ruiz'.normalize("NFD"))).not.toMatch(/n\u0303igo|Ruiz/);
    expect(standIns.text('for Íñigo "Iñi" Ruiz.')).toBe(`for ${trimmed}.`);
    expect(standIns.text(JSON.stringify({ to: ' Íñigo "Iñi" Ruiz' }))).toBe(
      JSON.stringify({ to: name }),
    );
    const email = standIns.value("ana@example.com", anyField);
    const link = standIns.text("/u?to=ana%40example.com");
    expect(link).toBe(`/u?to=${encodeURIComponent(String(email))}`);
    expect(standIns.original(link)).toBe("/u?to=ana%40example.com");
    const person = standIns.person("bo@example.com");
    expect(standIns.clean("/u?to=bo%40example.com")).toBe(`/u?to=${encodeURIComponent(person)}`);
  });

  it("brings an accented id back as it was given", () => {
    const standIns = createStandIns({ now });
    for (const id of ["josé-gómez", "josé-gómez".normalize("NFD"), "ñu-ñu-ñu"]) {
      expect(standIns.original(standIns.person(id))).toBe(id);
    }
  });

  it("words a message in both ways when a text is a person's id and a value", () => {
    const standIns = createStandIns({ now });
    const person = standIns.person("42");
    const age = standIns.value(42, anyField, "age");
    expect(standIns.message("42 is too young")).toBe(`${person} is too young`);
    expect(standIns.otherMessage("42 is too young")).toBe(`${age} is too young`);
    const [one, two] = [
      ["other", "a", "b"],
      ["other", "c", "d", "e"],
    ].map((list) => standIns.value("other", shapeWith({ list })));
    expect([standIns.message("bad other"), standIns.otherMessage("bad other")]).toEqual([
      `bad ${two}`,
      `bad ${one}`,
    ]);
  });

  it("keeps the tag of an id, and not what looks like one at the head of a value", () => {
    const standIns = createStandIns({ now });
    const text = "garcia_JuanPabloLopez";
    expect(standIns.person("cus_NffrFeUfNV2Hib")).toMatch(/^cus_[A-Za-z0-9]{14}$/);
    expect(standIns.value(text, anyField)).not.toContain("garcia");
  });

  it("leaves a key the shape names as a field, though it is a personal value too", () => {
    const standIns = createStandIns({ now });
    standIns.copied("status", anyField);
    const only = shapeWith({ isField: (key) => key === "status" });
    expect(standIns.clean({ status: "open" }, "", only)).toEqual({ status: "open" });
    expect(standIns.clean({ status: "open" })).not.toHaveProperty("status");
  });

  it("gives a date of the same century when no later year of it is left", () => {
    const standIns = createStandIns({ now: new Date("2099-05-04T10:00:00.000Z") });
    expect(standIns.value("2099-12-31", anyField)).toMatch(/^20\d{2}-\d{2}-\d{2}$/);
  });

  it("numbers an id and a key that no other text of their form can stand in for", () => {
    const standIns = createStandIns({ now });
    const map = shapeWith({ isField: () => false });
    expect(standIns.value({ "🙂🙂🙂": null }, map)).toEqual({ "key-1": null });
    expect(standIns.person("🙃🙃🙃")).toBe("person-1");
  });

  it("leaves one of a closed list as it is, though it is a personal value too", () => {
    const standIns = createStandIns({ now });
    standIns.copied("premium", anyField);
    const listed = shapeWith({ list: ["premium", "basic"] });
    expect(standIns.clean({ plan: "premium" }, "", listed)).toEqual({ plan: "premium" });
    expect(standIns.holdsValue({ plan: ["premium"] }, listed)).toBe(false);
    expect(standIns.clean({ plan: "premium" })).not.toEqual({ plan: "premium" });
    expect(standIns.holdsValue({ plan: ["premium"] })).toBe(true);
  });

  it("tells what holds a personal value from what quotes one or a person's id", () => {
    const standIns = createStandIns({ now });
    standIns.person("customer-7");
    for (const value of ["Bilbao", "ES", 600123456]) standIns.copied(value, anyField);
    standIns.value("basic", shapeWith({ list: ["premium", "basic"] }));
    for (const held of ["Bilbao", 600123456, ["x", "Bilbao"], { city: "Bilbao" }])
      expect(standIns.holdsValue(held)).toBe(true);
    for (const other of ["in Bilbao", "ES", "customer-7", 7, null, ["x"]])
      expect(standIns.holdsValue(other)).toBe(false);
  });

  it("replaces a key that is no field's name", () => {
    const standIn = createStandIns({ now }).value(
      { city: "Oslo", "ana@example.com": "x" },
      shapeWith({ isField: (key) => key === "city" }),
    );
    expect(Object.keys(standIn as object)).toEqual([
      "city",
      expect.stringMatching(/^[a-z]{3}@[a-z]{7}\.[a-z]{3}$/),
    ]);
  });

  it("never gives two persons the same one, however short their ids", () => {
    const standIns = createStandIns({ now });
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
    const standIns = createStandIns({ now });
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
    const standIns = createStandIns({ now });
    const country = standIns.value("ES", anyField);
    expect(standIns.clean({ to: "ES", vat: 21 })).toEqual({ to: "ES", vat: 21 });
    expect(standIns.message("no VAT for ES")).toBe(`no VAT for ${country}`);
  });

  it("replaces a copy of a long number, and takes out one of what nothing can stand in for", () => {
    const standIns = createStandIns({ now });
    const phone = standIns.value(600123456, anyField);
    standIns.value("🙂🙂🙂", anyField);
    expect(standIns.clean({ call: 600123456, or: "600123456", mood: "so 🙂🙂🙂" })).toEqual({
      call: phone,
      or: String(phone),
      mood: "so ",
    });
  });

  it("replaces the copies of a value that is not in the file, but for what anyone may share", () => {
    const standIns = createStandIns({ now });
    const plans = shapeWith({ list: ["premium", "basic"] });
    for (const shared of ["premium", true, null]) standIns.copied(shared, plans);
    for (const shared of [100, "28001", "ES", "------"]) standIns.copied(shared, anyField);
    const clear = { plan: "premium", limit: 100, code: "28001", to: "ES", note: "x ------ y" };
    expect(standIns.clean(clear)).toEqual(clear);
    expect(standIns.message("premium has 100 in ES")).toBe("premium has 100 in ES");

    standIns.copied({ city: "Donostia", phones: [600123456] }, anyField);
    standIns.copied({ "ana@example.com": 1 }, shapeWith({ isField: () => false }));
    const copies = ["Donostia", 600123456, "ana@example.com"];
    const replaced = standIns.clean(copies) as readonly unknown[];
    expect(replaced).toHaveLength(copies.length);
    for (const copy of copies) expect(replaced).not.toContain(copy);
    expect(standIns.clean({ city: 1 })).toEqual({ city: 1 });
  });

  it("does not take a number inside a longer one for a person's id", () => {
    const standIns = createStandIns({ now });
    const person = standIns.person("1234567");
    expect(standIns.text("order 91234567 of 1234567")).toBe(`order 91234567 of ${person}`);
  });

  it("says the same for the same value, and never the value", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ unit: "grapheme", minLength: 1 })), (values) => {
        const standIns = createStandIns({ now });
        const given = values.map((value) => standIns.value(value, anyField));
        expect(values.map((value) => standIns.value(value, anyField))).toEqual(given);
        given.forEach((standIn, index) => {
          expect(standIn).not.toBe(values[index]);
        });
      }),
    );
  });
});
