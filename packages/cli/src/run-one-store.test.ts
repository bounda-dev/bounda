import { resolve } from "node:path";
import { silentLogger } from "@bounda-dev/core";
import { boot } from "@bounda-dev/core/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
const CONFIG = "one-store.config.ts";
const REGISTRY = ".bounda/empty-registry.ts";

const cliOn = async (config: string, ...argv: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli({
    argv: [...argv, "--config", config, "--registry", REGISTRY],
    cwd: fixture,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
};

const cli = (...argv: readonly string[]) => cliOn(CONFIG, ...argv);

// Named in BOUNDA_TENANT, as the app of a single configuration is.
const started = async (tenant?: string): Promise<string> => {
  const before = process.env.BOUNDA_TENANT;
  if (tenant !== undefined) process.env.BOUNDA_TENANT = tenant;
  try {
    const app = await bootOne();
    await app.stop();
    return app.tenant;
  } finally {
    if (before === undefined) delete process.env.BOUNDA_TENANT;
    else process.env.BOUNDA_TENANT = before;
  }
};

const bootOne = () =>
  boot({
    root: fixture,
    configPath: CONFIG,
    registryPath: REGISTRY,
    signals: false,
    logger: silentLogger,
  });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a tenant named to the CLI over one configuration for every tenant", () => {
  it("takes no database from the app that serves it naming none", async () => {
    vi.stubEnv("ONE_STORE", "unnamed");
    await started();
    for (const argv of [
      ["status", "--tenant", "acme"],
      ["freeze-tenant", "acme"],
    ]) {
      const refused = await cli(...argv);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain(
        "error: No app has served tenant acme from this database: bounda.config.ts is not a function of the tenant, so name the tenant its app serves, the one BOUNDA_TENANT gives it or else default",
      );
    }
    expect((await cli("status", "--tenant", "default")).code).toBe(EXIT_OK);
    expect(await started()).toBe("default");
    // Nobody's still: the first tenant an app names has it.
    expect(await started("acme")).toBe("acme");
  });

  it("is served once an app has, and never another", async () => {
    vi.stubEnv("ONE_STORE", "named");
    await started("acme");
    expect((await cli("status", "--tenant", "acme")).code).toBe(EXIT_OK);
    for (const tenant of ["globex", "default"]) {
      const refused = await cli("status", "--tenant", tenant);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain(
        `This database belongs to tenant acme, and the app serves ${tenant}`,
      );
    }
  });

  it("is the app's own when BOUNDA_TENANT names it, though no app has started", async () => {
    vi.stubEnv("ONE_STORE", "environment");
    vi.stubEnv("BOUNDA_TENANT", " acme ");
    const refused = await cli("status", "--tenant", "default");
    expect(refused.stderr).toContain("No app has served tenant default from this database");
    expect((await cli("status", "--tenant", "acme")).code).toBe(EXIT_OK);
    // Only looked at: the first app to start on it is still the one it belongs to.
    expect(await started("globex")).toBe("globex");
  });

  it("is served unseen where a mistyped name takes no database over: a function of the tenant, keys, or memory", async () => {
    vi.stubEnv("ONE_STORE_MASTER", "5hmVukCECFtCyFw3rgVhT/y8hR2OrZBY5JonQlvHN1U=");
    for (const config of ["one-store-tenants.config.ts", "bounda.config.ts"]) {
      const status = await cliOn(config, "status", "--tenant", "acme");
      expect(status.stderr).not.toContain("error");
      expect(status.code).toBe(EXIT_OK);
    }
    // Served, and then found without the key a start would have made the tenant.
    const keyed = await cliOn("one-store-keyed.config.ts", "status", "--tenant", "acme");
    expect(keyed.stderr).not.toContain("No app has served");
    expect(keyed.stderr).toContain("error: The tenant key store was opened only to be read");
  });
});
