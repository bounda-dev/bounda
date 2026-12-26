import { resolve } from "node:path";
import { createApp, silentLogger } from "@bounda-dev/core";
import { loadProject } from "@bounda-dev/core/node";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
const CONFIG = "prune-ledgers.config.ts";
const AT = "\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z";
const LISTED = `  invoices {2}kept 30d instead of 6y, no longer kept past a forgetting on request, an objection or the tenant's \\(in force since ${AT}\\)\n`;

const cli = async (argv: readonly string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli({
    argv,
    cwd: fixture,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => err.push(text) },
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
};

const changesTo = (registry: string, ...args: readonly string[]) =>
  cli(["personal-data", "changes", "--config", CONFIG, "--registry", registry, ...args]);

const changes = (...args: readonly string[]) =>
  changesTo(".bounda/uninvoiced-registry.ts", ...args);

let tenants = 0;
const tenantOf = (name: string): string => {
  tenants += 1;
  return `${name}-${tenants}`;
};

// A member of the tenant whose tax id the law keeps, as the previous deploy declared it.
const invoiced = async (
  tenant: string,
  { forgotten = false, registryPath = ".bounda/invoicing-registry.ts" } = {},
): Promise<void> => {
  const app = await createApp({
    ...(await loadProject({
      root: fixture,
      configPath: CONFIG,
      registryPath,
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
  delete process.env.PRUNE_TENANTS;
});

describe("bounda personal-data changes", () => {
  it("prints what is declared to keep less, and accepts it, as --actor, only with --apply", async () => {
    const tenant = tenantOf("changed");
    await invoiced(tenant);
    for (const _ of ["first", "again"]) {
      const listed = await changes("--tenant", tenant);
      expect(listed.code).toBe(EXIT_OK);
      expect(listed.stdout).toMatch(
        new RegExp(
          `^declared to keep less than the database accepted; nothing is destroyed for it until bounda personal-data changes --apply\n${LISTED} {4}once accepted, destroys no one's data now\n {2}the worker is \\d+ events? behind in recording when each person was last active: the numbers may change until it catches up\n$`,
        ),
      );
    }
    const status = await cli([
      "status",
      "--config",
      CONFIG,
      "--registry",
      ".bounda/uninvoiced-registry.ts",
      "--tenant",
      tenant,
    ]);
    expect(status.stdout).toMatch(
      new RegExp(
        `^personal data changes: destroying nothing until bounda personal-data changes --apply accepts them\n${LISTED}`,
        "m",
      ),
    );

    const applied = await changes("--tenant", tenant, "--apply", "--actor", "ops-1");
    expect(applied.code).toBe(EXIT_OK);
    expect(applied.stdout).toMatch(
      new RegExp(
        `^accepted; the worker destroys what is no longer kept from now on, for good\n${LISTED}$`,
      ),
    );
    expect(applied.stderr).toMatch(
      /personal data accessed .*"operation":"acceptPersonalDataChanges".*"actor":"ops-1"/,
    );
    const after = await changes("--tenant", tenant);
    expect(after).toMatchObject({
      code: EXIT_OK,
      stdout: "nothing waits: the database accepted the personal data declared\n",
    });
  });

  it("prints how many persons' data accepting it destroys", async () => {
    const tenant = tenantOf("forgotten");
    await invoiced(tenant, { forgotten: true });
    const listed = await changes("--tenant", tenant);
    expect(listed.stdout).toMatch(
      new RegExp(`\n${LISTED} {4}once accepted, destroys the data of 1 person now\n$`),
    );
  });

  it("prints what adding the FADP to an app under the GDPR ends, and destroys it only once accepted", async () => {
    const tenant = tenantOf("claims");
    const swiss = ".bounda/swiss-claims-registry.ts";
    await invoiced(tenant, { forgotten: true, registryPath: ".bounda/claims-registry.ts" });
    const waiting = new RegExp(
      `\n {2}\\+ fadp\n {4}kept data that fadp does not let you keep\n {6}invoices {2}no longer kept past a forgetting on request or an objection \\(in force since ${AT}\\)\n {8}once accepted, destroys the data of 1 person now\n$`,
    );
    for (const _ of ["first", "again"]) {
      expect((await changesTo(swiss, "--tenant", tenant)).stdout).toMatch(waiting);
    }
    expect((await changesTo(swiss, "--tenant", tenant, "--apply")).code).toBe(EXIT_OK);
    expect((await changesTo(swiss, "--tenant", tenant)).stdout).toBe(
      "nothing waits: the database accepted the personal data declared\n",
    );
  });

  it("goes through every tenant that holds personal data, past one that fails", async () => {
    const [first, second, empty] = [tenantOf("one"), tenantOf("two"), tenantOf("empty")];
    for (const tenant of [first, second]) await invoiced(tenant);
    process.env.PRUNE_TENANTS = [first, second, empty].join(",");
    const listed = await changes("--all-tenants");
    expect(listed.code).toBe(EXIT_OK);
    for (const tenant of [first, second]) {
      expect(listed.stdout).toContain(`${tenant}: declared to keep less than`);
    }
    expect(listed.stdout).not.toContain(empty);

    // Its configuration resolves only the first time.
    const gone = tenantOf("once");
    await invoiced(gone);
    process.env.PRUNE_TENANTS = [gone, first, second].join(",");
    const applied = await changes("--all-tenants", "--apply");
    expect(applied.code).toBe(EXIT_FAILURE);
    expect(applied.stderr).toContain(`error: ${gone}'s key could not be read: `);
    for (const tenant of [first, second]) {
      expect(applied.stdout).toContain(`${tenant}: accepted; the worker`);
    }
    process.env.PRUNE_TENANTS = [first, second].join(",");
    expect(await changes("--all-tenants")).toMatchObject({
      code: EXIT_OK,
      stdout: [first, second]
        .map(
          (tenant) =>
            `${tenant}: nothing waits: the database accepted the personal data declared\n`,
        )
        .join(""),
    });
  });

  it("says when no tenant holds any, and fails on a project that does not load", async () => {
    process.env.PRUNE_TENANTS = tenantOf("empty");
    expect(await changes("--all-tenants")).toMatchObject({
      code: EXIT_OK,
      stdout: "no tenant holds personal data\n",
    });
    for (const all of [["--all-tenants"], []]) {
      const missing = await cli([
        "personal-data",
        "changes",
        "--config",
        "missing.config.ts",
        ...all,
      ]);
      expect(missing.code).toBe(EXIT_FAILURE);
      expect(missing.stdout).toBe("");
    }
  });
});
