import { describe, expect, it } from "vitest";
import { changesBetween } from "./changes.ts";

const lines = (...text: readonly string[]): string => text.join("\n");

const before = lines("one", "two", "three", "four", "five");

describe("changesBetween", () => {
  it("reaches nothing between two sources that are the same", () => {
    const { reaches, added } = changesBetween(before, before);
    expect(reaches(1, 5)).toBe(false);
    expect(added).toBe(0);
  });

  it("reaches the lines edited and the ones beside them", () => {
    const { reaches } = changesBetween(before, lines("one", "two", "3", "four", "five"));
    expect([1, 2, 3, 4, 5].map((line) => reaches(line, line))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(reaches(1, 2)).toBe(true);
    expect(reaches(4, 5)).toBe(true);
  });

  it("reaches the lines removed and the ones beside them", () => {
    const { reaches, added } = changesBetween(before, lines("one", "four", "five"));
    expect([1, 2, 3, 4, 5].map((line) => reaches(line, line))).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(added).toBe(0);
  });

  it("reaches what spans the place lines were added at and the lines beside it", () => {
    const { reaches, added } = changesBetween(
      before,
      lines("one", "two", "new", "newer", "three", "four", "five"),
    );
    expect([1, 2, 3, 4, 5].map((line) => reaches(line, line))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    expect(reaches(1, 5)).toBe(true);
    expect(reaches(4, 5)).toBe(false);
    expect(added).toBe("new\nnewer\n".length);
  });

  it("reaches the first line for lines added before it, and the last for lines added after", () => {
    const { reaches, added } = changesBetween(before, lines("zero", before, "six"));
    expect([1, 2, 3, 4, 5].map((line) => reaches(line, line))).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
    expect(added).toBe("zero\nsix\n".length);
  });

  it("counts as added only what the new lines hold beyond the lines they replace", () => {
    expect(changesBetween(before, lines("one", "2", "three", "four", "five")).added).toBe(0);
    expect(changesBetween(before, lines("one", "twenty", "three", "four", "five")).added).toBe(3);
  });

  it("counts as removed only what the lines lost held beyond the lines that replace them", () => {
    expect(changesBetween(before, lines("one", "four", "five")).removed).toBe(
      "two\nthree\n".length,
    );
    expect(changesBetween(before, lines("one", "2", "three", "four", "five")).removed).toBe(2);
    expect(changesBetween(before, lines("one", "twenty", "three", "four", "five")).removed).toBe(0);
  });

  it("follows lines that moved as removed where they were and added where they are", () => {
    const { reaches } = changesBetween(before, lines("two", "three", "four", "five", "one"));
    expect(reaches(1, 1)).toBe(true);
    expect(reaches(3, 4)).toBe(false);
    expect(reaches(5, 5)).toBe(true);
  });

  it("reaches every line of a source rewritten whole", () => {
    const { reaches, added } = changesBetween(before, lines("a", "b"));
    expect([1, 2, 3, 4, 5].every((line) => reaches(line, line))).toBe(true);
    expect(added).toBe(0);
  });
});
