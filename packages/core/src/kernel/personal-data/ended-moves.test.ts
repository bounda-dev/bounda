import { describe, expect, it } from "vitest";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import { endedCommandId, endedUnder, mergedEnded, untoldEnded } from "./ended-moves.ts";

const on = (day: number): string => `2026-01-0${day}T00:00:00.000Z`;
const move = (day: number, category: string, ...records: readonly string[]): EndedMove => ({
  acceptedAt: on(day),
  category,
  records,
});

describe("what moves ended", () => {
  it("is told once for each move, earliest first, with every record of it", () => {
    expect(
      mergedEnded([
        move(2, "offers", "e-3"),
        move(1, "offers", "e-2", "e-1"),
        move(1, "contact", "e-1"),
        move(1, "offers", "e-1", "e-4"),
      ]),
    ).toEqual([
      move(1, "contact", "e-1"),
      move(1, "offers", "e-1", "e-2", "e-4"),
      move(2, "offers", "e-3"),
    ]);
    expect(
      endedUnder([{ endedMoves: [move(1, "offers", "e-1")] }, {}, { endedMoves: [] }]),
    ).toEqual([move(1, "offers", "e-1")]);
  });

  it("is untold for the records of a move told without them, and for a move not told", () => {
    const keys = [
      { endedMoves: [move(1, "offers", "e-1", "e-2"), move(1, "contact", "e-1")] },
      { endedMoves: [move(2, "offers", "e-1")] },
    ];
    expect(untoldEnded(keys, undefined)).toEqual(endedUnder(keys));
    expect(untoldEnded(keys, [move(1, "offers", "e-1"), move(2, "offers", "e-1")])).toEqual([
      move(1, "contact", "e-1"),
      move(1, "offers", "e-2"),
    ]);
    expect(untoldEnded(keys, endedUnder(keys))).toEqual([]);
  });

  it("names a command by what it was scheduled under, telling nothing of it", () => {
    expect(endedCommandId("command:ana@example.com")).toBe(
      endedCommandId("command:ana@example.com"),
    );
    expect(endedCommandId("command:ana@example.com")).toMatch(/^[0-9a-f-]{36}$/);
    expect(endedCommandId("command:1")).not.toBe(endedCommandId("command:2"));
  });
});
