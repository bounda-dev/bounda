import { describe, expect, it } from "vitest";
import { z } from "zod";
import { declaredIn } from "./declared.ts";

describe("declaredIn", () => {
  it("leaves out what the schema does not declare, a name every object has among it", () => {
    const schema = z.object({ street: z.string(), floor: z.number() });
    expect(
      declaredIn(schema, { street: null, address: "Gran Via 1", constructor: "Ada", floor: 2 }),
    ).toEqual({ street: null, floor: 2 });
  });

  it("leaves it out of the objects and lists it holds, however they are wrapped", () => {
    const contact = z.object({ phone: z.string() });
    const held = { phone: "600", address: "Gran Via 1" };
    for (const schema of [
      contact,
      contact.optional(),
      contact.nullable(),
      contact.default({ phone: "" }),
      contact.prefault({ phone: "" }),
      contact.optional().nonoptional(),
      contact.readonly(),
      contact.catch({ phone: "" }),
      contact.nullable().optional(),
    ]) {
      expect(declaredIn(z.object({ contact: schema }), { contact: held })).toEqual({
        contact: { phone: "600" },
      });
      expect(declaredIn(z.object({ contact: schema }), { contact: null })).toEqual({
        contact: null,
      });
    }
    expect(declaredIn(z.object({ all: z.array(contact) }), { all: [held, held] })).toEqual({
      all: [{ phone: "600" }, { phone: "600" }],
    });
    expect(declaredIn(z.object({ all: z.array(contact) }), { all: null })).toEqual({ all: null });
  });

  it("leaves as it is what no schema tells the keys of", () => {
    const held = { address: "Gran Via 1" };
    const union = z.union([z.object({ phone: z.string() }), z.string()]);
    expect(declaredIn(null, held)).toEqual(held);
    expect(declaredIn(z.object({ either: union }), { either: held })).toEqual({ either: held });
    expect(declaredIn(z.object({ phone: z.string() }), "unread")).toBe("unread");
  });
});
