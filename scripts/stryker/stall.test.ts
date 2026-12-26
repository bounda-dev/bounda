import { describe, expect, it } from "vitest";
import { BEAT_MS, type StallWatch, watchStall } from "./stall.ts";

const TIMEOUT_MS = 30_000;

// The seconds from `from` until the watch, checked every beat, tells a stall; null within an hour.
const stallsAfter = (watch: StallWatch, from = 0): number | null => {
  for (let now = from; now <= from + 3_600_000; now += BEAT_MS) {
    if (watch.stalled(now)) return (now - from) / 1000;
  }
  return null;
};

const watching = (): StallWatch => watchStall({ now: 0, timeoutMs: TIMEOUT_MS });

describe("the watch of a mutant's worker", () => {
  it("tells no stall while the worker beats, however long the run", () => {
    const watch = watching();
    for (let now = 0; now <= 3_600_000; now += BEAT_MS) {
      watch.beat({ testTimeoutMs: TIMEOUT_MS }, now);
      expect(watch.stalled(now)).toBe(false);
    }
  });

  it("tells a stall only once a silence outlasts what a test may take", () => {
    const seconds = stallsAfter(watching());
    expect(seconds).toBeGreaterThan(TIMEOUT_MS / 1000);
    expect(seconds).toBeLessThan(60);
  });

  it("waits as long as a test with a longer timeout of its own may take", () => {
    const watch = watching();
    watch.beat({ testTimeoutMs: 600_000 }, 0);
    expect(stallsAfter(watch)).toBeGreaterThan(600);
  });

  it("goes back to the configured timeout once that test ends", () => {
    const watch = watching();
    watch.beat({ testTimeoutMs: 600_000 }, 0);
    watch.beat({ testTimeoutMs: undefined }, 0);
    expect(stallsAfter(watch)).toBeLessThan(60);
  });

  it("gives a test with a shorter timeout the configured one, which its hooks have", () => {
    const watch = watching();
    watch.beat({ testTimeoutMs: 1_000 }, 0);
    expect(stallsAfter(watch)).toBeGreaterThan(TIMEOUT_MS / 1000);
  });

  it("never tells a stall of a test without a timeout", () => {
    for (const testTimeoutMs of [0, Number.POSITIVE_INFINITY]) {
      const watch = watching();
      watch.beat({ testTimeoutMs }, 0);
      expect(stallsAfter(watch)).toBeNull();
    }
  });

  it("does not take for a stall the time this process was held up itself", () => {
    const watch = watching();
    expect(watch.stalled(BEAT_MS)).toBe(false);
    expect(watch.stalled(600_000)).toBe(false);
    expect(stallsAfter(watch, 600_000)).toBeGreaterThan(TIMEOUT_MS / 1000 - 2);
  });
});
