import { expect, it } from "vitest";
import { summaryOf } from "./summary.ts";

it("takes the middle run, or halfway between the two in the middle", () => {
  expect(summaryOf({ seconds: [5, 1, 2], events: 100 })).toEqual({
    median: 2,
    min: 1,
    max: 5,
    eventsPerSecond: 50,
  });
  expect(summaryOf({ seconds: [4, 1, 2, 10], events: 300 }).median).toBe(3);
});

it("refuses to sum up no runs", () => {
  expect(() => summaryOf({ seconds: [], events: 100 })).toThrow("Nothing was measured");
});
