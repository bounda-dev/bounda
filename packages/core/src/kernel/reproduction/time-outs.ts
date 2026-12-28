import { type FixedClock, systemClock } from "../../contracts/clock.ts";
import { HANDLER_TIMEOUT } from "../shared/timeout.ts";
import type { Reproduction } from "./format.ts";

// How long a handler gets, of real time: it runs in memory and waits for no provider.
const LIMIT_MS = 10_000;
// One that already failed so gets less, so its test ends well before the test runner gives up on it.
const LIMIT_OF_A_TIMEOUT_MS = 1_000;
const LONGEST_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface MeetingTimeoutsFunction {
  <T>(args: {
    readonly letter: Reproduction["letter"];
    readonly clock: FixedClock;
    readonly work: Promise<T>;
  }): Promise<T>;
}

/**
 * Waits for the retry of a reproduction's letter, and moves the test app's clock past every time-out
 * once the handler has had its time: nothing else moves it.
 */
export const meetingTimeouts: MeetingTimeoutsFunction = async ({ letter, clock, work }) => {
  const limit = letter.errorCode === HANDLER_TIMEOUT ? LIMIT_OF_A_TIMEOUT_MS : LIMIT_MS;
  let cancel = (): void => undefined;
  const wait = (): void => {
    cancel = systemClock.after(limit, () => {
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
