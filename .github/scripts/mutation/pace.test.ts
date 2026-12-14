import { describe, expect, it } from "vitest";
import { measurePace, parsePace, type ShardTiming } from "./pace.ts";

const shard = (timing: Partial<ShardTiming> = {}): ShardTiming => ({
  work: 10,
  setupMinutes: 3,
  mutateMinutes: 20,
  finished: true,
  cut: false,
  ...timing,
});

describe("measurePace", () => {
  it("takes the mean setup and the minutes each minute of work took", () => {
    const pace = measurePace({
      previous: undefined,
      timings: [
        shard({ setupMinutes: 2, work: 10, mutateMinutes: 10 }),
        shard({ setupMinutes: 4, work: 30, mutateMinutes: 50 }),
      ],
    });
    expect(pace).toEqual({ setupMinutes: 3, factor: 1.5 });
  });

  it("moves the previous pace halfway to the one measured", () => {
    const pace = measurePace({
      previous: { setupMinutes: 1, factor: 1 },
      timings: [shard({ setupMinutes: 3, work: 10, mutateMinutes: 20 })],
    });
    expect(pace).toEqual({ setupMinutes: 2, factor: 1.5 });
  });

  it("raises the factor to what a shard the timeout cut got through", () => {
    const pace = measurePace({
      previous: undefined,
      timings: [
        shard({ work: 10, mutateMinutes: 10 }),
        shard({ work: 20, mutateMinutes: 50, finished: false, cut: true }),
      ],
    });
    expect(pace?.factor).toBe(2.5);
  });

  it("leaves out of the factor a shard that failed before its timeout", () => {
    const pace = measurePace({
      previous: undefined,
      timings: [
        shard({ work: 10, mutateMinutes: 10 }),
        shard({ work: 10, mutateMinutes: 35, finished: false }),
      ],
    });
    expect(pace?.factor).toBe(1);
  });

  it("keeps the previous factor when the run had too little work to measure it", () => {
    const pace = measurePace({
      previous: { setupMinutes: 2, factor: 1.4 },
      timings: [shard({ setupMinutes: 2, work: 0.5, mutateMinutes: 5 })],
    });
    expect(pace).toEqual({ setupMinutes: 2, factor: 1.4 });
  });

  it("leaves out a shard whose initial test run never ended", () => {
    const pace = measurePace({
      previous: undefined,
      timings: [
        shard({ setupMinutes: 2, work: 10, mutateMinutes: 10 }),
        shard({ setupMinutes: undefined, mutateMinutes: 0, finished: false }),
      ],
    });
    expect(pace).toEqual({ setupMinutes: 2, factor: 1 });
  });

  it("bounds the factor", () => {
    const pace = measurePace({
      previous: undefined,
      timings: [shard({ work: 10, mutateMinutes: 500 })],
    });
    expect(pace?.factor).toBe(4);
  });

  it("measures nothing from no shard", () => {
    expect(measurePace({ previous: undefined, timings: [] })).toBeUndefined();
    expect(measurePace({ previous: { setupMinutes: 2, factor: 1 }, timings: [] })).toEqual({
      setupMinutes: 2,
      factor: 1,
    });
  });
});

describe("parsePace", () => {
  it("reads a pace a run wrote and nothing else", () => {
    expect(parsePace('{"setupMinutes":3,"factor":1.2}')).toEqual({ setupMinutes: 3, factor: 1.2 });
    expect(parsePace('{"setupMinutes":3,"factor":0}')).toBeUndefined();
    expect(parsePace('{"factor":1}')).toBeUndefined();
  });
});
