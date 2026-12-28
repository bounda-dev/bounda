import { describe, expect, it } from "vitest";
import { z } from "zod";
import { valueShapeOf } from "./value-shape.ts";

describe("valueShapeOf", () => {
  it("tells a field's name, however deep, from a map's key", () => {
    const shape = valueShapeOf(
      z.object({
        address: z.object({ city: z.string() }).optional(),
        contacts: z.array(z.record(z.string(), z.object({ phone: z.string() }))),
        by: z.record(z.enum(["home", "work"]), z.string()),
      }),
    );
    expect(["address", "contacts", "by"].every(shape.isField)).toBe(true);
    expect(shape.isField("city")).toBe(false);
    expect(shape.at("address").isField("city")).toBe(true);
    expect(shape.at("by").isField("work")).toBe(true);
    const contacts = shape.at("contacts").item(0);
    expect(contacts.isField("Ana")).toBe(false);
    expect(contacts.at("Ana").isField("phone")).toBe(true);
  });

  it("follows a schema that holds itself, whole or in a part", () => {
    const person = z.object({
      name: z.string(),
      get friends() {
        return z.array(person);
      },
    });
    const root = valueShapeOf(person);
    expect(root.at("friends").item(0).at("friends").item(3).isField("name")).toBe(true);
    const part = valueShapeOf(z.object({ owner: person })).at("owner");
    expect(part.at("friends").item(0).at("friends").item(0).isField("name")).toBe(true);
    expect(part.at("friends").item(0).isField("Ana")).toBe(false);
  });

  it("tells the closed list of a field, and of no other", () => {
    const shape = valueShapeOf(
      z.object({
        gender: z.enum(["female", "male"]).nullable(),
        test: z.union([z.literal("positive"), z.literal("negative"), z.null()]),
        health: z.discriminatedUnion("status", [
          z.object({ status: z.literal("pregnant"), weeks: z.number() }),
          z.object({ status: z.literal("healthy") }),
        ]),
        sizes: z.array(z.enum(["S", "M"])),
        office: z.enum(["Madrid", "Oslo"]),
        birthplace: z.string(),
        title: z.union([z.enum(["Dr", "Ms"]), z.string()]),
      }),
    );
    expect(shape.at("gender").list).toEqual(["female", "male"]);
    expect(shape.at("test").list).toEqual(["positive", "negative"]);
    expect(shape.at("health").at("status").list).toEqual(["pregnant", "healthy"]);
    expect(shape.at("sizes").item(0).list).toEqual(["S", "M"]);
    expect(shape.at("birthplace").list).toBeNull();
    expect(shape.at("title").list).toBeNull();
    expect(shape.at("nothing").list).toBeNull();
  });

  it("gives no list for a literal, which could only stand for itself", () => {
    const shape = valueShapeOf(
      z.object({
        test: z.literal("positive").optional(),
        other: z.literal("positive").nullable(),
        kind: z.literal("email"),
      }),
    );
    expect(shape.at("test").list).toBeNull();
    expect(shape.at("other").list).toBeNull();
    expect(shape.at("kind").list).toBeNull();
  });

  it("tells the places of a tuple apart, and reads the keys of a pattern", () => {
    const shape = valueShapeOf(
      z.object({
        price: z.tuple([z.enum(["EUR", "USD"]), z.string()]),
        phones: z.looseRecord(z.string().regex(/^p_/), z.object({ number: z.string() })),
      }),
    );
    expect(shape.at("price").item(0).list).toEqual(["EUR", "USD"]);
    expect(shape.at("price").item(1).list).toBeNull();
    expect(shape.at("phones").at("p_1").isField("number")).toBe(true);
  });

  it("follows a schema that holds itself", () => {
    interface Relative {
      readonly bond: string;
      readonly of?: Relative | undefined;
    }
    const relative: z.ZodType<Relative> = z.lazy(() =>
      z.object({ bond: z.enum(["parent", "child"]), of: relative.optional() }),
    );
    const shape = valueShapeOf(z.object({ relative }));
    expect(shape.at("relative").at("of").at("of").at("bond").list).toEqual(["parent", "child"]);
  });

  it("takes every key for a value without a schema, or with one that has no JSON form", () => {
    const twice = z.object({
      a: z.enum(["x", "y"]).meta({ id: "same" }),
      b: z.number().meta({ id: "same" }),
    });
    for (const schema of [null, twice]) {
      const shape = valueShapeOf(schema);
      expect(shape.isField("a")).toBe(false);
      expect(shape.at("a").list).toBeNull();
      expect(shape.item(0).list).toBeNull();
    }
  });
});
