import { describe, expect, it } from "vitest";
import { BACKFILL_FOLLOW_INTERVAL_MS, BACKFILL_PREFIX, sealedUpTo } from "./backfill.ts";

const AT = 10_000_000;
const row = (name: string, marks = "these") => `${BACKFILL_PREFIX}${marks}:${name}`;
const through = { [row("started")]: 5, [row("stores")]: 1, [row("position")]: 8 };

const asked = (rows: Readonly<Record<string, number>>, position: number, leftForGood = 0) =>
  sealedUpTo({
    checkpointStore: {
      list: async () =>
        Object.entries(rows).map(([subscriber, held]) => ({ subscriber, position: held })) as never,
    },
    eventStore: { lastPosition: async () => 12 },
    marks: "these",
    position,
    at: AT,
    leftForGood,
  });

describe("sealedUpTo", () => {
  it.each<[string, Readonly<Record<string, number>>, number, boolean]>([
    ["at the position a walk is through", through, 8, true],
    ["past it", through, 9, false],
    [
      "before it, while the walk was never at the head",
      { ...through, [row("stores")]: 0 },
      3,
      false,
    ],
    [
      "at the head, though the stores are left",
      { ...through, [row("stores")]: 0, [row("position")]: 12 },
      12,
      true,
    ],
    ["past the head, where the stream went back", { ...through, [row("position")]: 12 }, 40, true],
    ["with an event left in an older shape", { ...through, [row("rewrite")]: 2 }, 3, false],
    ["once other marks walked", { ...through, [row("started", "others")]: 6 }, 3, false],
    ["with other marks that walked before", { ...through, [row("started", "others")]: 4 }, 3, true],
    [
      "with an instance on other marks beside, before the head was reached",
      { ...through, [row("stores")]: 0, [row("position")]: 12, [row("lease", "others")]: AT },
      3,
      false,
    ],
    ["with one beside since", { ...through, [row("lease", "others")]: AT }, 3, true],
    [
      "once that one is gone",
      {
        ...through,
        [row("stores")]: 0,
        [row("position")]: 12,
        [row("lease", "others")]: AT - BACKFILL_FOLLOW_INTERVAL_MS,
      },
      3,
      true,
    ],
  ])("tells %s", async (_, rows, position, sealed) => {
    expect(await asked(rows, position)).toBe(sealed);
  });

  it("waits for no event this code can do no more for, but for any other", async () => {
    const rows = { ...through, [row("rewrite")]: 2 };
    expect(await asked(rows, 3, 2)).toBe(true);
    expect(await asked(rows, 3, 4)).toBe(false);
  });
});
