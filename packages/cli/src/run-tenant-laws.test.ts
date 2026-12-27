import { resolve } from "node:path";
import { createApp, type PersonalDataInventory, silentLogger } from "@bounda-dev/core";
import { loadProject } from "@bounda-dev/core/node";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT_CONVENTION, EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
const CONFIG = "tenant-laws.config.ts";
const REGISTRY = ".bounda/swiss-claims-registry.ts";

const cliOf = async (registry: string, ...argv: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli({
    argv: [...argv, "--config", CONFIG, "--registry", registry],
    cwd: fixture,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
};

const cli = (...argv: readonly string[]) => cliOf(REGISTRY, ...argv);

const underLaws = (laws: Readonly<Record<string, readonly string[]>>): void => {
  process.env.TENANT_LAWS = JSON.stringify(laws);
};

const inventoryOf = async (...args: readonly string[]): Promise<PersonalDataInventory> =>
  JSON.parse((await cli("personal-data", "inventory", "--json", ...args)).stdout);

const joined = async (tenant: string, { forgotten = false } = {}): Promise<void> => {
  const app = await createApp({
    ...(await loadProject({
      root: fixture,
      configPath: CONFIG,
      registryPath: REGISTRY,
      tenant,
      logger: silentLogger,
    })),
    logger: silentLogger,
  });
  const commands = app.commands as unknown as Record<
    string,
    (payload: { memberId: string; taxId: string }) => Promise<unknown>
  >;
  await commands.join?.({ memberId: "m-1", taxId: "ES-12345678Z" });
  if (forgotten) {
    await app.forget("m-1");
    await app.runUntilIdle();
  }
  await app.stop();
};

afterEach(() => {
  delete process.env.TENANT_LAWS;
  delete process.env.LAW_TENANTS;
});

describe("a tenant under fewer laws than the app", () => {
  it("has the inventory of its own laws, and the app's is of every law when no tenant is named", async () => {
    underLaws({ acme: ["fadp"], default: ["fadp"] });
    const lawsOf = async (...args: readonly string[]) =>
      Object.keys((await inventoryOf(...args)).laws);
    expect(await lawsOf("--tenant", "acme")).toEqual(["fadp"]);
    expect(await lawsOf("--tenant", "globex")).toEqual(["gdpr", "fadp"]);
    // The configuration answers for the default tenant, whose laws are not the app's.
    expect(await lawsOf()).toEqual(["gdpr", "fadp"]);
    expect(await lawsOf("--tenant", "default")).toEqual(["fadp"]);
  });

  it("prints the exemption that comes to nothing for it, and by which law", async () => {
    underLaws({ acme: ["lgpd", "fadp"] });
    const inventory = (...args: readonly string[]) =>
      cliOf(".bounda/three-laws-registry.ts", "personal-data", "inventory", ...args);
    const voided =
      'category "invoices" claims an erasureExemption under fadp, and it keeps nothing here: lgpd does not keep the category';
    const acme = await inventory("--tenant", "acme");
    expect(acme.code).toBe(EXIT_CONVENTION);
    expect(acme.stdout).toContain(voided);
    expect((await inventory()).stdout).not.toContain(voided);
  });

  it("is refused a law it lacks, with those it has", async () => {
    underLaws({ acme: ["fadp"] });
    const inventory = await cli("personal-data", "inventory", "--tenant", "acme", "--law", "gdpr");
    expect(inventory).toMatchObject({ code: EXIT_FAILURE, stdout: "" });
    expect(inventory.stderr).toContain("--law takes");
    expect(inventory.stderr).toContain("fadp");

    await joined("acme");
    const refused = await cli(
      "personal-data",
      "export",
      "m-1",
      "--tenant",
      "acme",
      "--law",
      "gdpr",
    );
    expect(refused).toMatchObject({ code: EXIT_FAILURE, stdout: "" });
    expect(refused.stderr).toContain("fadp");
    const exported = await cli("personal-data", "export", "m-1", "--tenant", "acme");
    expect(exported.code).toBe(EXIT_OK);
    expect(Object.keys(JSON.parse(exported.stdout).laws)).toEqual(["fadp"]);
  });

  it("waits for the declaration change that losing a law is, tenant by tenant", async () => {
    // Under the GDPR alone a forgotten member's tax id is kept, which the FADP does not let it be.
    underLaws({ kept: ["gdpr"], moved: ["gdpr"] });
    for (const tenant of ["kept", "moved"]) await joined(tenant, { forgotten: true });
    process.env.LAW_TENANTS = "kept,moved";
    underLaws({ kept: ["gdpr"], moved: ["fadp"] });

    const listed = await cli("personal-data", "changes", "--all-tenants");
    expect(listed.code).toBe(EXIT_OK);
    expect(listed.stdout).toContain("kept: nothing waits");
    expect(listed.stdout).toMatch(/moved: declared to keep less/);
    expect(listed.stdout).toContain("once accepted, destroys the data of 1 person now");
    expect(await cli("personal-data", "changes", "--tenant", "moved")).toMatchObject({
      code: EXIT_OK,
      stdout: expect.stringContaining("once accepted, destroys the data of 1 person now"),
    });

    expect((await cli("personal-data", "changes", "--all-tenants", "--apply")).code).toBe(EXIT_OK);
    expect((await cli("personal-data", "changes", "--all-tenants")).stdout).toBe(
      ["kept", "moved"]
        .map((name) => `${name}: nothing waits: the database accepted the personal data declared\n`)
        .join(""),
    );
  });

  it("does not start under a law the app does not declare", async () => {
    underLaws({ acme: ["lgpd"] });
    const status = await cli("status", "--tenant", "acme", "--error-text");
    expect(status.code).toBe(EXIT_FAILURE);
    expect(status.stderr).toContain("runtime.personalData.laws");
  });
});
