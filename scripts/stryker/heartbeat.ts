import { afterEach, beforeEach, inject } from "vitest";
import { BEAT_MS, type Beat } from "./stall.ts";

declare module "vitest" {
  interface ProvidedContext {
    readonly heartbeat: string;
  }
}

// Runs in the worker of each test file, beside Stryker's own setup file: tells the process that
// started it that its event loop turns, and how long the test at hand may run. The interval is
// set before any test can fake the timers.
const channel = new BroadcastChannel(inject("heartbeat"));
const beat = (testTimeoutMs?: number): void => {
  channel.postMessage({ testTimeoutMs } satisfies Beat);
};

let current: number | undefined;
beat();
setInterval(() => beat(current), BEAT_MS).unref();

beforeEach(({ task }) => {
  current = task.timeout;
  beat(current);
});
afterEach(() => {
  current = undefined;
  beat();
});
