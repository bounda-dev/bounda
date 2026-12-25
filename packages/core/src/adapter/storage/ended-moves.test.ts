import { describe, expect, it } from "vitest";
import { endedMovesOf } from "./ended-moves.ts";

const MOVE = { acceptedAt: "2026-01-01T00:00:00.000Z", category: "offers", records: ["e-1"] };

describe("endedMovesOf", () => {
  it("reads the moves it knows, with nothing else they carry", () => {
    expect(endedMovesOf([{ ...MOVE, more: true }])).toEqual([MOVE]);
    expect(endedMovesOf([])).toEqual([]);
  });

  it.each([
    null,
    undefined,
    MOVE,
    [MOVE, null],
    ["2026-01-01T00:00:00.000Z"],
    [{ ...MOVE, acceptedAt: "yesterday" }],
    [{ ...MOVE, acceptedAt: 1 }],
    [{ ...MOVE, category: "" }],
    [{ ...MOVE, category: null }],
    [{ ...MOVE, records: "e-1" }],
    [{ ...MOVE, records: ["e-1", ""] }],
    [{ ...MOVE, records: [1] }],
  ])("tells %j from them", (value) => {
    expect(endedMovesOf(value)).toBeNull();
  });
});
