import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoundaApp, Registry } from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import { createHostedApps } from "@bounda-dev/core/host";
import { memory } from "@bounda-dev/core/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployed } from "./test-support/vercel.ts";

afterEach(() => {
  vi.doUnmock("@bounda-dev/nextjs/config");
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

describe("runningApp, on Vercel", () => {
  it("runs no background work, whatever the configuration says, and keeps the rest of it", async () => {
    vi.doMock("@bounda-dev/nextjs/config", () => ({
      default: { storage: memory(), runtime: { role: "all", telemetry: { errorText: "include" } } },
      tenants: undefined,
    }));
    // What an earlier test booted is not this one's.
    const boot = () => Promise.reject(new Error("no app"));
    await createHostedApps({ key: "bounda.app", consistency: "eventual", boot }).dispose();
    deployed();
    const app = await (await evaluated()).runningApp();
    expect(app.config.runtime).toMatchObject({
      role: "web",
      telemetry: { errorText: "include" },
    });
    await app.stop();
  });
});

describe("tenantHolder", () => {
  it("stops every tenant's app, in development, for an evaluation of another version", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const holding = async () => {
      const { tenantHolder } = await evaluated();
      const { boots } = await import("./test-support/config.ts");
      return { hold: tenantHolder(undefined), stopped: boots.stopped };
    };
    const { hold, stopped } = await holding();
    const [acme, globex] = await Promise.all([hold("acme"), hold("globex")]);
    acme.release();
    const next = await holding();
    const reloaded = await next.hold("acme");
    expect(reloaded.app).not.toBe(acme.app);
    // One still held stops once it is let go.
    await vi.waitFor(() => expect(stopped).toEqual(["acme"]));
    globex.release();
    await vi.waitFor(() => expect(stopped).toEqual(["acme", "globex"]));
    reloaded.release();
    await reloaded.app.stop();
  });
});

const PREFIX = `bounda-host-${process.pid}`;

describe("tenantHolder, from an evaluation a change left behind", () => {
  it("boots a tenant from the modules that run, not its own", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const evaluatedAs = async (modules: string) => {
      vi.resetModules();
      const { registry } = await import("./test-support/registry.ts");
      const { boots } = await import("./test-support/config.ts");
      vi.doMock("@bounda-dev/nextjs/registry", () => ({
        registry,
        version: { files: [[join(tmpdir(), `${PREFIX}-${modules}`), ""]], complete: true },
      }));
      const { tenantHolder } = await import("./host.ts");
      return { hold: tenantHolder(undefined), boots };
    };
    const before = await evaluatedAs("before");
    (await before.hold("acme")).release();
    const after = await evaluatedAs("after");
    (await after.hold("acme")).release();
    // The change is on disk now: what `before` was compiled from is not.
    const file = join(tmpdir(), `${PREFIX}-before`);
    await writeFile(file, "changed");
    try {
      (await before.hold("globex")).release();
      expect(before.boots.tenants).toEqual(["acme"]);
      expect(after.boots.tenants).toEqual(["acme", "globex"]);
    } finally {
      await rm(file);
      vi.doUnmock("@bounda-dev/nextjs/registry");
    }
  });
});

describe("errorTextOf", () => {
  it("follows the app's rule, the environment's without an app, and shows it all under next dev", async () => {
    const { errorTextOf } = await evaluated();
    const following = (errorText: ErrorText) =>
      ({ config: { runtime: { telemetry: { errorText } } } }) as unknown as BoundaApp<Registry>;
    vi.stubEnv("NODE_ENV", "production");
    expect(errorTextOf(following("include"))).toBe("include");
    expect(errorTextOf(following("omit"))).toBe("omit");
    expect(errorTextOf()).toBe("omit");
    vi.stubEnv("BOUNDA_ERROR_TEXT", "include");
    expect(errorTextOf()).toBe("include");
    // What the boot fails on then.
    vi.stubEnv("BOUNDA_ERROR_TEXT", "yes");
    expect(errorTextOf()).toBe("omit");
    vi.stubEnv("NODE_ENV", "development");
    expect(errorTextOf(following("omit"))).toBe("include");
  });
});
