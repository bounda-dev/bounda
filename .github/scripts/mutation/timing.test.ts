import { describe, expect, it } from "vitest";
import { cutShort, shardClock } from "./timing.ts";

const at = (time: string): number => Date.parse(`2026-12-13T${time}Z`);

const log = (time: string): string =>
  [
    "16:11:49 (2949) INFO DryRunExecutor Starting initial test run.",
    `${time} (2949) INFO DryRunExecutor Initial test run succeeded. Ran 1033 tests in 1 minute.`,
    "16:34:16 (2949) INFO MutationTestExecutor Done in 22 minutes and 27 seconds.",
  ].join("\n");

describe("shardClock", () => {
  it("splits the job at the end of Stryker's initial test run", () => {
    expect(
      shardClock({ started: at("16:11:25"), ended: at("16:34:16"), log: log("16:13:40") }),
    ).toEqual({ setupMinutes: 2.25, mutateMinutes: 20.6 });
  });

  it("reads the log Stryker colours", () => {
    const coloured = `\u001b[32m16:13:40 (2949) INFO DryRunExecutor\u001b[39m Initial test run succeeded.`;
    expect(
      shardClock({ started: at("16:11:25"), ended: at("16:34:16"), log: coloured }).setupMinutes,
    ).toBe(2.25);
  });

  it("reads a time of day past midnight as the next day", () => {
    const clock = shardClock({
      started: at("23:59:00"),
      ended: at("23:59:00") + 10 * 60_000,
      log: log("00:01:00"),
    });
    expect(clock).toEqual({ setupMinutes: 2, mutateMinutes: 8 });
  });

  it("has no setup when the initial test run never ended", () => {
    expect(shardClock({ started: at("16:00:00"), ended: at("16:30:00"), log: "" })).toEqual({
      setupMinutes: undefined,
      mutateMinutes: 0,
    });
  });
});

describe("cutShort", () => {
  it("tells a job its timeout cut from one that failed sooner", () => {
    const started = at("16:00:00");
    expect(cutShort({ started, ended: started + 59.5 * 60_000, timeoutMinutes: 60 })).toBe(true);
    expect(cutShort({ started, ended: started + 61 * 60_000, timeoutMinutes: 60 })).toBe(true);
    expect(cutShort({ started, ended: started + 35 * 60_000, timeoutMinutes: 60 })).toBe(false);
  });
});
