import { describe, expect, it } from "vitest";
import { shapeOf } from "./shape.ts";

describe("shapeOf", () => {
  it("ignores values and key order of the same shape", () => {
    expect(shapeOf({ a: 1, b: "x" })).toBe(shapeOf({ b: "y", a: 2 }));
  });

  it("tells null from a present value", () => {
    expect(shapeOf({ a: null })).not.toBe(shapeOf({ a: "x" }));
  });

  it("tells an absent key from a null one", () => {
    expect(shapeOf({})).not.toBe(shapeOf({ a: null }));
  });

  it("tells an empty array from a filled one", () => {
    expect(shapeOf({ a: [] })).not.toBe(shapeOf({ a: [1] }));
  });

  it("looks into array items and nested objects", () => {
    expect(shapeOf({ a: [{ b: 1 }] })).not.toBe(shapeOf({ a: [{ b: "1" }] }));
    expect(shapeOf({ a: [{ b: 1 }, { b: 2 }] })).toBe(shapeOf({ a: [{ b: 3 }] }));
  });

  it("tells the JSON types of leaves apart", () => {
    const shapes = [1, "1", true, null, [], {}].map(shapeOf);
    expect(new Set(shapes).size).toBe(shapes.length);
  });
});
