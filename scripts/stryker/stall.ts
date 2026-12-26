export const BEAT_MS = 1_000;

// What a worker may stay silent beyond the timeout: between one file and the next, while its
// successor starts, and while a busy machine delays a beat.
const GRACE_MS = 15_000;

export interface Beat {
  // The timeout of the test at hand, undefined between tests.
  readonly testTimeoutMs: number | undefined;
}

export interface StallWatch {
  readonly beat: (beat: Beat, now: number) => void;
  // Called every BEAT_MS.
  readonly stalled: (now: number) => boolean;
}

export interface WatchStallArgs {
  readonly now: number;
  // The longest a test or a hook may run by the configuration.
  readonly timeoutMs: number;
}

export interface WatchStallFunction {
  (args: WatchStallArgs): StallWatch;
}

// Tells a worker whose event loop has not turned for longer than the test it runs may take. Vitest
// fails a test that outlasts its timeout even when it never let the timeout fire, so such a test
// can only fail or never end: the mutant is detected, and nothing is learned by waiting for more.
export const watchStall: WatchStallFunction = ({ now: started, timeoutMs }) => {
  let lastBeat = started;
  let lastCheck = started;
  let allowedMs = timeoutMs;
  return {
    beat: ({ testTimeoutMs }, now) => {
      lastBeat = now;
      // No timeout, which Vitest writes as zero or infinity, leaves the mutant to Stryker's own.
      allowedMs =
        testTimeoutMs === 0 ? Number.POSITIVE_INFINITY : Math.max(testTimeoutMs ?? 0, timeoutMs);
    },
    stalled: (now) => {
      // This process was held up itself, and the beats sent meanwhile are still to be read.
      lastBeat += Math.max(0, now - lastCheck - BEAT_MS);
      lastCheck = now;
      return now - lastBeat > allowedMs + GRACE_MS;
    },
  };
};
