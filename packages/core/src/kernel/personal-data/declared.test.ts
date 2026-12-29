import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testSealedValue } from "../../adapter/testing/fixtures.ts";
import { declaredIn, prunedIn } from "./declared.ts";

describe("declaredIn", () => {
  it("leaves out what the schema does not declare, a name every object has among it", () => {
    const schema = z.object({ street: z.string(), floor: z.number() });
    expect(
      declaredIn(schema, { street: null, address: "Gran Via 1", constructor: "Ada", floor: 2 }),
    ).toEqual({ street: null, floor: 2 });
  });

  it("leaves those it is to keep", () => {
    const schema = z.object({ street: z.string() });
    const held = { street: "Gran Via 1", address: "Gran Via 1", note: "ring twice" };
    expect(declaredIn(schema, held, ["note", "gone"])).toEqual({
      street: "Gran Via 1",
      note: "ring twice",
    });
  });

  it("leaves as it is what no schema tells the keys of", () => {
    const held = { address: "Gran Via 1" };
    expect(declaredIn(null, held)).toEqual(held);
    expect(declaredIn(z.looseObject({ phone: z.string() }), held)).toEqual(held);
    expect(declaredIn(z.strictObject({ phone: z.string() }), held)).toEqual({});
    expect(declaredIn(z.object({ phone: z.string() }), "unread")).toBe("unread");
  });
});

describe("prunedIn", () => {
  it("leaves it out of the objects and lists it holds, however they are wrapped", () => {
    const contact = z.object({ phone: z.string() });
    const held = { phone: "600", address: "Gran Via 1" };
    for (const schema of [
      contact,
      contact.optional(),
      contact.exactOptional(),
      contact.nullable(),
      contact.default({ phone: "" }),
      contact.prefault({ phone: "" }),
      contact.optional().nonoptional(),
      contact.readonly(),
      contact.catch({ phone: "" }),
      contact.nullable().optional(),
    ]) {
      expect(prunedIn(z.object({ contact: schema }), { contact: held })).toEqual({
        contact: { phone: "600" },
      });
      expect(prunedIn(z.object({ contact: schema }), { contact: null })).toEqual({
        contact: null,
      });
    }
    expect(prunedIn(z.object({ all: z.array(contact) }), { all: [held, held] })).toEqual({
      all: [{ phone: "600" }, { phone: "600" }],
    });
    expect(prunedIn(z.object({ all: z.array(contact) }), { all: null })).toEqual({ all: null });
  });

  it("leaves as it is what is sealed, and what no schema tells the keys of", () => {
    const held = { address: "Gran Via 1" };
    const phone = { phone: z.string() };
    const sealed = testSealedValue("c-1", "1");
    expect(prunedIn(z.object({ contact: z.object(phone) }), { contact: sealed })).toEqual({
      contact: sealed,
    });
    expect(prunedIn(null, held)).toEqual(held);
    for (const open of [
      z.union([z.object(phone), z.string()]),
      z.looseObject(phone),
      z.object(phone).catchall(z.string()),
    ]) {
      expect(prunedIn(z.object({ open }), { open: held, beside: held })).toEqual({
        open: held,
        beside: held,
      });
    }
  });
});
