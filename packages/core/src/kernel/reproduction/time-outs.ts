import { type FixedClock, systemClock } from "../../contracts/clock.ts";

// How long a handler gets, of real time: it runs in memory and waits for no provider, and its test
// has to end before the runner gives up on it, which Vitest does after five seconds.
const LIMIT_MS = 4_000;
const LONGEST_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface MeetingTimeoutsFunction {
  <T>(args: { readonly clock: FixedClock; readonly work: Promise<T> }): Promise<T>;
}

/**
 * Waits for the retry of a reproduction's letter, and moves the test app's clock past every time-out
 * once the handler has had its time: nothing else moves it.
 */
export const meetingTimeouts: MeetingTimeoutsFunction = async ({ clock, work }) => {
  let cancel = (): void => undefined;
  const wait = (): void => {
    cancel = systemClock.after(LIMIT_MS, () => {
      wait();
      clock.advance(LONGEST_TIMEOUT_MS);
    });
  };
  wait();
  try {
    return await work;
  } finally {
    cancel();
  }
};
