import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { PersonalDataInventory } from "@bounda-dev/core";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../..");
const fixtureRoot = join(repoRoot, "packages/core/test-types/fixtures/order-app-inferred");
const temporary: string[] = [];
const run = promisify(execFile);

const project = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-cli-e2e-"));
  temporary.push(root);
  await cp(join(fixtureRoot, "app"), join(root, "app"), {
    recursive: true,
    filter: (source) => basename(source) !== "+types",
  });
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      extends: join(repoRoot, "tsconfig.base.json"),
      compilerOptions: {
        isolatedDeclarations: false,
        declaration: false,
        types: [],
        paths: {
          "@bounda-dev/core": [join(repoRoot, "packages/core/src/index.ts")],
          "@bounda-dev/core/register": [join(repoRoot, "packages/core/src/register/index.ts")],
        },
      },
      include: [".", ".bounda/**/*"],
    }),
  );
  return root;
};

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

describe("bounda binary end to end", () => {
  it("runs from source and the generated project type-checks", async () => {
    const root = await project();
    const node = process.execPath;
    const { stdout } = await run(node, [join(repoRoot, "packages/cli/src/cli.ts"), "generate"], {
      cwd: root,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    expect(stdout).toContain("9 files (9 written");
    await run(
      process.execPath,
      [
        join(repoRoot, "node_modules/typescript/bin/tsc"),
        "--noEmit",
        "-p",
        join(root, "tsconfig.json"),
      ],
      {
        cwd: root,
      },
    );
  }, 60_000);

  // The oldest TypeScript the docs promise and a tsconfig.json that says nothing of Bounda, as
  // `create-next-app` leaves both. Against the `dist` of core, as in an app: its sources are for the
  // TypeScript of this repository.
  it("writes types that a project on TypeScript 5.9 compiles, with its tsconfig.json as it was", async () => {
    // `tsc` writes a path under a symlink, as macOS has its temporary directory, from the real one.
    const root = await realpath(await project());
    const files = {
      "app/domain/order/mailer.ts":
        "export interface Mailer {\n  (orderId: string): Promise<void>;\n}\n",
      "app/domain/order/infrastructure/mailer/live.ts":
        "export default async (orderId: string) => console.log(orderId);\n",
      "app/domain/order/infrastructure/mailer/broken.ts":
        "export default async (orderId: number) => console.log(orderId);\n",
      "app/domain/order/infrastructure/mailer/empty.ts": "",
      "app/server.ts": [
        'import type { BoundaApp } from "@bounda-dev/core";',
        "export const pay = (app: BoundaApp) =>",
        '  app.commands.payOrder({ orderId: "order-1", method: "barter" });',
        "",
      ].join("\n"),
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          lib: ["dom", "esnext"],
          module: "esnext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
          paths: {
            "@bounda-dev/core": [join(repoRoot, "packages/core/dist/index.d.ts")],
            "@bounda-dev/core/register": [join(repoRoot, "packages/core/dist/register/index.d.ts")],
          },
        },
        include: ["**/*.ts"],
      }),
    );
    await run(process.execPath, [join(repoRoot, "packages/cli/src/cli.ts"), "generate"], {
      cwd: root,
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    expect(await readFile(join(root, ".bounda/types.ts"), "utf8")).toContain(
      "readonly placedAt: Date;",
    );
    const tsc = fileURLToPath(import.meta.resolve("typescript-5/bin/tsc"));
    const { stdout } = await run(process.execPath, [tsc, "-p", root], { cwd: root }).catch(
      (error: { readonly stdout: string }) => error,
    );
    // What only a project that reaches the registration, and the registry's checks, sees.
    expect(stdout.match(/^\S+(?=\(\d+,\d+\): error)/gm)).toEqual([
      ".bounda/registry.ts",
      ".bounda/registry.ts",
      "app/server.ts",
    ]);
    expect(stdout).toMatch(/infrastructure\/mailer\/empty\.ts' is not a module/);
    expect(stdout).toContain('Type \'"barter"\' is not assignable to type \'"card" | "transfer"\'');
  }, 60_000);

  it("ends a reproduction once it is answered, though the handler left something running", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-e2e-"));
    temporary.push(root);
    const core = (path: string): string =>
      JSON.stringify(pathToFileURL(join(repoRoot, "packages/core/dist", path)).href);
    await writeFile(
      join(root, "bounda.config.ts"),
      [
        `import { defineConfig } from ${core("config/index.js")};`,
        `import { memory } from ${core("memory/index.js")};`,
        "setInterval(() => undefined, 1_000);",
        "export default defineConfig({ storage: memory() });",
      ].join("\n"),
    );
    const refused = run(
      process.execPath,
      [
        join(repoRoot, "packages/cli/src/cli.ts"),
        "reproduce",
        "nope",
        "--registry",
        join(import.meta.dirname, "fixtures/rebuild-project/.bounda/registry.ts"),
      ],
      { cwd: root, env: { ...process.env, NODE_NO_WARNINGS: "1" }, timeout: 20_000 },
    );
    await expect(refused).rejects.toMatchObject({
      code: 2,
      killed: false,
      stderr: expect.stringContaining('Dead letter "nope" not found'),
    });
  }, 60_000);

  it("keeps standard output to the result while the app writes to the console", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-e2e-"));
    temporary.push(root);
    const core = (path: string): string =>
      JSON.stringify(pathToFileURL(join(repoRoot, "packages/core/dist", path)).href);
    await writeFile(
      join(root, "bounda.config.ts"),
      [
        `import { defineConfig } from ${core("config/index.js")};`,
        `import { memory } from ${core("memory/index.js")};`,
        'console.log("the app writes to the console");',
        "export default defineConfig({ storage: memory() });",
      ].join("\n"),
    );
    const { stdout, stderr } = await run(
      process.execPath,
      [
        join(repoRoot, "packages/cli/src/cli.ts"),
        "dead-letters",
        "list",
        "--json",
        "--registry",
        join(import.meta.dirname, "fixtures/rebuild-project/.bounda/registry.ts"),
      ],
      { cwd: root, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
    );
    expect(JSON.parse(stdout)).toEqual([]);
    expect(stderr).toContain("the app writes to the console\n");
    expect(stderr).toContain("[bounda] info bounda app created");
    expect(stderr).toContain("[bounda] info personal data accessed");
  }, 60_000);

  it("prints the record of a Cloudflare project, whose modules import the Workers runtime, and where its objects keep the data", async () => {
    const { stdout } = await run(
      process.execPath,
      [join(repoRoot, "packages/cli/src/cli.ts"), "personal-data", "inventory", "--json"],
      {
        cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    const { holders, records } = JSON.parse(stdout) as PersonalDataInventory;
    expect(new Set(holders.map(({ database, location }) => `${database}, ${location}`))).toEqual(
      new Set(["cloudflare, eu"]),
    );
    expect(records.find(({ name }) => name === "persons")).toMatchObject({
      where: "cloudflare",
      location: "eu",
    });
  }, 60_000);

  it("lists no stranded entry of a Cloudflare project, whose storage only its object opens", async () => {
    await expect(
      run(
        process.execPath,
        [
          join(repoRoot, "packages/cli/src/cli.ts"),
          "forget-ledger",
          "stranded",
          "--config",
          "bounda.keeper.config.ts",
        ],
        {
          cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
          env: { ...process.env, NODE_NO_WARNINGS: "1" },
        },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("The storage is opened only by its host"),
    });
  }, 60_000);

  it("says where a Cloudflare project's tenant keys are rewrapped, since a terminal reaches no keeper or KV namespace", async () => {
    const rewrap = (config: string) =>
      run(
        process.execPath,
        [
          join(repoRoot, "packages/cli/src/cli.ts"),
          "tenant-key",
          "rewrap-master",
          "--config",
          config,
        ],
        {
          cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
          env: {
            ...process.env,
            NODE_NO_WARNINGS: "1",
            BOUNDA_MASTER_KEY: "5hmVukCECFtCyFw3rgVhT/y8hR2OrZBY5JonQlvHN1U=",
          },
        },
      );
    await expect(rewrap("bounda.keeper.config.ts")).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        "runtime.personalData.tenantKeys is kept in keeper Durable Objects, which only a Worker reaches, and this runs outside one: each tenant's key is rewrapped in its own Durable Object, which the scheduled handler of createWorker wakes",
      ),
    });
    await expect(rewrap("bounda.kv.config.ts")).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        "runtime.personalData.tenantKeys names the KV binding TENANT_KEYS, which only a Worker holds, and this runs outside one: each tenant's key is rewrapped in its own Durable Object",
      ),
    });
    // The record of processing reads the keeper's stores without opening them.
    const { stdout } = await run(
      process.execPath,
      [
        join(repoRoot, "packages/cli/src/cli.ts"),
        "personal-data",
        "inventory",
        "--json",
        "--config",
        "bounda.keeper.config.ts",
      ],
      {
        cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    expect((JSON.parse(stdout) as PersonalDataInventory).records).toContainEqual({
      name: "forget-ledger",
      where: "forget-ledger",
      location: "eu",
      laws: { gdpr: { transfer: null } },
      keptFor: null,
      withheld: [],
    });
  }, 60_000);

  it("loads a Cloudflare project to prune its forget ledger, and says why there is nothing to prune", async () => {
    const pruned = run(
      process.execPath,
      [
        join(repoRoot, "packages/cli/src/cli.ts"),
        "forget-ledger",
        "prune",
        "--config",
        "bounda.keeper.config.ts",
      ],
      {
        cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    await expect(pruned).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        "error: Pruning the forget ledger needs runtime.personalData.forgetLedger.keepFor",
      ),
    });
  }, 60_000);

  it("says a Cloudflare project's samples are captured from a Worker, since a terminal opens no Durable Object", async () => {
    const captured = run(
      process.execPath,
      [join(repoRoot, "packages/cli/src/cli.ts"), "samples", "capture"],
      {
        cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    await expect(captured).rejects.toMatchObject({
      code: 2,
      stderr:
        "error: The storage is opened only by its host, as a Durable Object's is: capture its samples from a Worker with captureStoredSamples from @bounda-dev/cloudflare\n",
    });
  }, 60_000);

  it("sends a command over a Cloudflare project's store to a Worker, since a terminal opens no Durable Object", async () => {
    const status = run(process.execPath, [join(repoRoot, "packages/cli/src/cli.ts"), "status"], {
      cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    await expect(status).rejects.toMatchObject({
      code: 2,
      stderr:
        "error: The storage is opened only by its host, as a Durable Object's is: reach it from a Worker through connect(tenantStub({ config, env, tenant })) from @bounda-dev/cloudflare\n",
    });
  }, 60_000);

  it("says a Cloudflare project's tables are migrated by its Durable Object, which a terminal never opens", async () => {
    const migrated = run(process.execPath, [join(repoRoot, "packages/cli/src/cli.ts"), "migrate"], {
      cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    await expect(migrated).rejects.toMatchObject({
      code: 2,
      stderr:
        "error: The storage is opened only by its host, as a Durable Object's is, and the object migrates its own tables the first time it starts on the new code: deploying it is the migration\n",
    });
  }, 60_000);

  it("refuses the record of a Cloudflare project the app would refuse to start", async () => {
    const refused = run(
      process.execPath,
      [
        join(repoRoot, "packages/cli/src/cli.ts"),
        "personal-data",
        "inventory",
        "--config",
        "bounda.mismatched.config.ts",
      ],
      {
        cwd: join(repoRoot, "packages/cli/src/fixtures/cloudflare-project"),
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    await expect(refused).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        "The read model customers lives in the tenant's Durable Object, in the jurisdiction storage names",
      ),
    });
  }, 60_000);
});
