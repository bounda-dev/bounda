import { type Clock, createFixedClock, type FixedClock, systemClock } from "@bounda-dev/core";

const fixed = createFixedClock();

/**
 * The clock the test objects run on, moved by the tests. Moving it fires no wait: every object
 * shares it, and a wait fired from a test, or from another object, goes on where it may not touch
 * its own object's storage. A wait passes in real time, on a timer of the object that armed it.
 */
export const clock: Clock & Pick<FixedClock, "set" | "advance"> = {
  now: fixed.now,
  set: fixed.set,
  advance: fixed.advance,
  after: systemClock.after,
};
