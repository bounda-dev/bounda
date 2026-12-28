import { describe, expect, it } from "vitest";
import { z } from "zod";
import { valueShapeOf } from "./value-shape.ts";

describe("valueShapeOf", () => {
  it("tells a field's name, however deep, from a map's key", () => {
    const { isField } = valueShapeOf(
      z.object({
        address: z.object({ city: z.string() }).optional(),
        contacts: z.array(z.record(z.string(), z.object({ phone: z.string() }))),
        by: z.record(z.enum(["home", "work"]), z.string()),
      }),
    );
    expect(["address", "city", "contacts", "phone", "home", "work"].every(isField)).toBe(true);
    expect(isField("Ana")).toBe(false);
  });

  it("tells the closed list a text is one of", () => {
    const { listOf } = valueShapeOf(
      z.object({
        gender: z.enum(["female", "male"]),
        plan: z.union([z.literal("free"), z.literal("paid")]),
        kind: z.literal("person"),
        name: z.string(),
      }),
    );
    expect(listOf("male")).toEqual(["female", "male"]);
    expect(listOf("free")).toEqual(["free", "paid"]);
    expect(listOf("person")).toEqual(["person"]);
    expect(listOf("Ana")).toBeNull();
  });

  it("takes every key for a value without a schema, or with one that has no JSON form", () => {
    const twice = z.object({
      a: z.string().meta({ id: "same" }),
      b: z.number().meta({ id: "same" }),
    });
    for (const schema of [null, twice]) {
      const shape = valueShapeOf(schema);
      expect(shape.isField("a")).toBe(false);
      expect(shape.listOf("a")).toBeNull();
    }
  });
});
