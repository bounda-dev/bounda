import { memory } from "@bounda-dev/core/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployed } from "./test-support/vercel.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@bounda-dev/nextjs/config");
  vi.restoreAllMocks();
});

const setUp = async () => {
  vi.resetModules();
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.join(" ")));
  }
  // A new evaluation in development stops what an earlier test left running.
  vi.stubEnv("NODE_ENV", "development");
  await import("./host.ts");
  const { register } = await import("./instrumentation.ts");
  const { boots } = await import("./test-support/config.ts");
  // The configuration of the tests is a function of the tenant.
  vi.stubEnv("BOUNDA_TENANT", "acme");
  return { register, boots, lines };
};

describe("register", () => {
  it("starts the app in the Node.js runtime, and nothing in another", async () => {
    const { register, boots } = await setUp();
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(boots.count).toBe(0);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expect(boots.count).toBe(1);
  });

  it("starts nothing when the configuration is a function of the tenant and nobody names one", async () => {
    const { register, boots, lines } = await setUp();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    for (const tenant of [undefined, " "]) {
      vi.stubEnv("BOUNDA_TENANT", tenant);
      await register();
    }
    expect(boots.count).toBe(0);
    expect(lines).toEqual(Array(2).fill(expect.stringContaining("no app starts with the server")));
  });

  it("starts nothing in a function on Vercel, which may serve what uses no app", async () => {
    const { register, boots } = await setUp();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    deployed();
    await register();
    expect(boots.count).toBe(0);
  });

  it("starts the app of a configuration that is no function", async () => {
    vi.doMock("@bounda-dev/nextjs/config", () => ({
      default: { storage: memory() },
      boots: {},
      tenants: undefined,
    }));
    const { register, lines } = await setUp();
    vi.stubEnv("BOUNDA_TENANT", undefined);
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expect(lines.join("\n")).toContain("bounda app created");
    const { runningApp } = await import("./host.ts");
    await (await runningApp()).stop();
  });

  it.each([
    ["development", undefined, true],
    ["production", undefined, false],
    ["production", "include", true],
  ])(
    "leaves the server up when the app cannot start, and in %s with BOUNDA_ERROR_TEXT %s logs its message: %s",
    async (mode, errorText, text) => {
      const { register, boots, lines } = await setUp();
      vi.stubEnv("NODE_ENV", mode);
      vi.stubEnv("NEXT_RUNTIME", "nodejs");
      vi.stubEnv("BOUNDA_ERROR_TEXT", errorText);
      boots.failing = true;
      await register();
      const logged = lines.join("\n");
      expect(logged).toContain("the app did not start with the server");
      expect(logged.includes("ada@example.com")).toBe(text);

      boots.failing = false;
      const { runningApp } = await import("./host.ts");
      await (await runningApp()).stop();
    },
  );
});
