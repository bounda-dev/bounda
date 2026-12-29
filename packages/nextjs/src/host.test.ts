import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// The module as another bundle of the same server evaluates it, on the same `globalThis`.
const evaluated = async () => {
  vi.resetModules();
  return import("./host.ts");
};

describe("runningApp", () => {
  it("keeps, in production, the app the first evaluation started", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const app = await (await evaluated()).runningApp();
    expect(await (await evaluated()).runningApp()).toBe(app);
    await app.commands.increment?.({ counterId: "a" });
    await app.stop();
  });

  it("starts anew, in development, from the last evaluation", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const app = await (await evaluated()).runningApp();
    const reloaded = await (await evaluated()).runningApp();
    expect(reloaded).not.toBe(app);
    await reloaded.stop();
  });

  it("starts nothing while next build prerenders", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const { runningApp } = await evaluated();
    const { boots } = await import("./test-support/config.ts");
    await expect(runningApp()).rejects.toThrow('remove dynamic = "force-static" from the route');
    expect(boots.count).toBe(0);
  });
});
