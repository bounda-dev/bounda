import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("keeps, in development, the app of an evaluation of the same version, and boots for another", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const evaluatedAs = async (modules: string) => {
      vi.resetModules();
      const { registry } = await import("./test-support/registry.ts");
      vi.doMock("@bounda-dev/nextjs/registry", () => ({
        registry,
        version: { files: [[join(tmpdir(), `gone-${modules}`), ""]], complete: true },
      }));
      return import("./host.ts");
    };
    const app = await (await evaluatedAs("a")).runningApp();
    expect(await (await evaluatedAs("a")).runningApp()).toBe(app);
    vi.stubEnv("SOME_SETTING", "changed");
    const configured = await (await evaluatedAs("a")).runningApp();
    expect(configured).not.toBe(app);
    const changed = await (await evaluatedAs("b")).runningApp();
    expect(changed).not.toBe(configured);
    await changed.stop();
    vi.doUnmock("@bounda-dev/nextjs/registry");
  });

  it("starts anew, in development, from the last evaluation when the bundler gives no version", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const app = await (await evaluated()).runningApp();
    const reloaded = await (await evaluated()).runningApp();
    expect(reloaded).not.toBe(app);
    await reloaded.stop();
  });
});
