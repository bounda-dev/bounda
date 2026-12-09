import { describe, expect, it } from "vitest";
import { heldUnderFormerName } from "./schedule.ts";

describe("heldUnderFormerName", () => {
  const process = { renamedDeadlines: new Map([["reminder", "nudge"]]) };
  const due = { field: "nudge", at: "2026-01-01T10:00:00.000Z" };

  it("gives the deadline an entry holds under a name state.upcast.ts renamed, as the entry holds it", () => {
    const held = { field: "reminder", at: "2026-01-01T10:00:00Z" };
    expect(heldUnderFormerName(process, held, due)).toEqual(held);
  });

  it("gives nothing for an entry under the name the deadline has now, under another deadline due at the same moment, or under a former name at another moment", () => {
    for (const held of [
      { field: "nudge", at: due.at },
      { field: "reply", at: due.at },
      { field: "reminder", at: "2026-01-01T11:00:00.000Z" },
    ]) {
      expect(heldUnderFormerName(process, held, due)).toBeUndefined();
    }
  });
});
