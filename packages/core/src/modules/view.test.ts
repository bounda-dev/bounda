import { describe, expect, it } from "vitest";
import { fieldBuilder as f } from "./view.ts";

describe("fieldBuilder", () => {
  it("creates plain fields with every flag off", () => {
    expect(f.string()).toMatchObject({
      type: "string",
      isOptional: false,
      isPrimaryKey: false,
      isUnique: false,
      isIndexed: false,
      mark: null,
    });
    expect(f.number().type).toBe("number");
    expect(f.boolean().type).toBe("boolean");
    expect(f.date().type).toBe("date");
    expect(f.json<{ tags: string[] }>().type).toBe("json");
  });

  it("returns a new field on every modifier and never mutates the original", () => {
    const base = f.string();
    const key = base.primaryKey();
    const optionalIndexed = base.optional().index();
    expect(base.isPrimaryKey).toBe(false);
    expect(key.isPrimaryKey).toBe(true);
    expect(key.isOptional).toBe(false);
    expect(optionalIndexed).toMatchObject({
      isOptional: true,
      isIndexed: true,
      isPrimaryKey: false,
    });
    expect(f.string().unique().isUnique).toBe(true);
  });

  it("marks a field personal or as the person's id, keeping every other flag", () => {
    const email = f.string().optional().personal().index();
    expect(email).toMatchObject({ mark: "personal", isOptional: true, isIndexed: true });
    const customerId = f.string().primaryKey().person().unique();
    expect(customerId).toMatchObject({ mark: "person", isPrimaryKey: true, isUnique: true });
    expect(f.json<{ street: string }>().personal().mark).toBe("personal");
    expect(f.string().primaryKey().mark).toBeNull();
  });

  it("keeps the kinds of data a personal field was found not to hold, none without", () => {
    expect(f.string().isNot).toEqual([]);
    expect(f.string().personal().isNot).toEqual([]);
    expect(
      f
        .string()
        .personal({ isNot: ["government-ids"] })
        .optional().isNot,
    ).toEqual(["government-ids"]);
  });

  it("marks a field not personal, keeping every other flag", () => {
    const id = f.string().primaryKey().notPersonal().unique();
    expect(id).toMatchObject({
      mark: "not-personal",
      category: null,
      clear: false,
      isPrimaryKey: true,
      isUnique: true,
    });
  });
});
