import { afterEach, describe, expect, it, vi } from "vitest";
import { onVercel } from "./on-vercel.ts";

afterEach(() => vi.unstubAllEnvs());

describe("onVercel", () => {
  it.each([
    ["a function of a deployment", {}, true],
    ["a server elsewhere", { VERCEL: undefined }, false],
    [
      "a project that does not expose Vercel's variables",
      { VERCEL_DEPLOYMENT_ID: undefined },
      false,
    ],
    ["next dev", { NODE_ENV: "development" }, false],
    ["next build", { NEXT_PHASE: "phase-production-build" }, false],
  ])("tells %s", (_, env, expected) => {
    const deployed = { VERCEL: "1", VERCEL_DEPLOYMENT_ID: "dpl_1", NODE_ENV: "production" };
    for (const [name, value] of Object.entries({ ...deployed, ...env })) vi.stubEnv(name, value);
    expect(onVercel()).toBe(expected);
  });
});
