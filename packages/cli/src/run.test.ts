import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createApp, type PersonalDataExport, silentLogger } from "@bounda-dev/core";
import type {
  Adapter,
  ForgetLedger,
  ForgetLedgerEntry,
  TenantKeyRecord,
  TenantKeyStore,
} from "@bounda-dev/core/adapter";
import { pendingEvent } from "@bounda-dev/core/adapter/testing";
import { loadProject } from "@bounda-dev/core/node";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { registry as failingRegistry } from "./fixtures/rebuild-project/.bounda/failing-registry.ts";
import type { registry as fixtureRegistry } from "./fixtures/rebuild-project/.bounda/registry.ts";
import { EXIT_CONVENTION, EXIT_FAILURE, EXIT_OK, runCli } from "./run.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const fixtureRoot = join(repoRoot, "packages/core/test-types/fixtures/order-app-inferred");
const temporary: string[] = [];

const project = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-cli-"));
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
        paths: { "@bounda-dev/core": [join(repoRoot, "packages/core/src/index.ts")] },
      },
      include: ["."],
    }),
  );
  return root;
};

const capture = (onWrite: (text: string) => void = () => undefined) => {
  const chunks: string[] = [];
  return {
    text: () => chunks.join(""),
    write: (text: string) => {
      chunks.push(text);
      onWrite(text);
    },
  };
};

const cli = async (argv: readonly string[], cwd: string, signal?: AbortSignal) => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli({
    argv,
    cwd,
    stdout,
    stderr,
    ...(signal === undefined ? {} : { signal }),
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
};

// What a command wrote to standard error besides the app's log lines.
const besidesLogs = (stderr: string): string =>
  stderr
    .split("\n")
    .filter((row) => !row.startsWith("[bounda] "))
    .join("\n");

// The fields of each log line with this message, parsed.
const logged = (stderr: string, level: string, message: string): unknown[] => {
  const prefix = `[bounda] ${level} ${message} `;
  return stderr
    .split("\n")
    .filter((row) => row.startsWith(prefix))
    .map((row) => JSON.parse(row.slice(prefix.length)));
};

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

describe("bounda generate", () => {
  it("generates a project, reports the files and the inference warnings, and exits 0", async () => {
    const root = await project();
    const first = await cli(["generate"], root);
    expect(first.code).toBe(EXIT_OK);
    expect(first.stderr).toMatch(/^warning: order: field "cancellation" .* typed as unknown\./m);
    expect(first.stdout).toContain("  written  .bounda/registry.ts");
    expect(first.stdout).toContain("  written  app/domain/order/+types/order-placed.ts");
    expect(first.stdout).toMatch(
      /1 aggregate, 0 read models, 9 files \(9 written, 0 unchanged, 0 removed\)$/m,
    );

    const second = await cli(["generate", "--root", root], repoRoot);
    expect(second.code).toBe(EXIT_OK);
    expect(second.stdout).toBe(
      "1 aggregate, 0 read models, 9 files (0 written, 9 unchanged, 0 removed)\n",
    );
  });

  it("skips inference with --no-infer and honours --app-dir and --tsconfig", async () => {
    const root = await project();
    await cp(join(root, "app"), join(root, "src"), { recursive: true });
    await rm(join(root, "app"), { recursive: true });
    const result = await cli(
      ["generate", "--no-infer", "--app-dir", "src", "--tsconfig", "tsconfig.json"],
      root,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe("");
    expect(await readFile(join(root, ".bounda/types.ts"), "utf8")).toContain(
      "export type OrderState = core.UnknownState;",
    );
    expect(await stat(join(root, "src/domain/order/+types/order-paid.ts"))).toBeTruthy();
  });

  it("generates and watches domain/ and read/ at the project root with --app-dir ., and touches nothing beside them", async () => {
    const root = await project();
    await rename(join(root, "app/domain"), join(root, "domain"));
    await rm(join(root, "app"), { recursive: true });
    const beside = ["node_modules/pkg/+types/a.ts", "app/orders/+types/page.ts"].map((file) =>
      join(root, file),
    );
    for (const file of beside) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "export {};\n");
    }
    const controller = new AbortController();
    const stdout = capture();
    const stderr = capture();
    const running = runCli({
      argv: ["generate", "--app-dir", ".", "--watch"],
      cwd: root,
      stdout,
      stderr,
      signal: controller.signal,
    });
    await vi.waitFor(
      () =>
        expect(stderr.text()).toContain(
          "watching domain/, read/, bounda.personal-data.ts and bounda.audit.ts for changes",
        ),
      { timeout: 10_000 },
    );
    expect(stdout.text()).toContain("  written  domain/order/+types/order-placed.ts");
    expect(await readFile(join(root, ".bounda/registry.ts"), "utf8")).toContain(
      '"../domain/order/order-placed.ts"',
    );
    await mkdir(join(root, "read/orders"), { recursive: true });
    await writeFile(join(root, "read/orders/view.ts"), "export const view = {};\n");
    await vi.waitFor(() => stat(join(root, "read/orders/+types/view.ts")), { timeout: 10_000 });
    controller.abort();
    expect(await running).toBe(EXIT_OK);
    for (const file of beside) expect(await stat(file)).toBeTruthy();
  }, 30_000);

  it("exits 1 and lists every problem when the layout breaks a convention", async () => {
    const root = await project();
    await mkdir(join(root, "app/domain/order/infrastructure/helpers"), { recursive: true });
    await writeFile(
      join(root, "app/domain/order/Order_Shipped.ts"),
      "export const evolve = () => ({});\n",
    );
    const result = await cli(["generate"], root);
    expect(result.code).toBe(EXIT_CONVENTION);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      [
        "error: 2 problems in the project layout",
        "  app/domain/order/Order_Shipped.ts: Event names must be kebab-case (lower-case letters, digits and dashes)",
        "  app/domain/order/infrastructure/helpers: has no port: add helpers.ts at the aggregate root exporting interface Helpers",
        "",
      ].join("\n"),
    );
  });

  it("warns about a layout that is probably wrong, and exits 0", async () => {
    const root = await project();
    await mkdir(join(root, "app/domain/order/command"));
    await writeFile(join(root, "app/domain/order/command/place-order.ts"), "export {};\n");
    const result = await cli(["generate", "--no-infer"], root);
    expect(result.code).toBe(EXIT_OK);
    expect(result.stderr).toBe(
      "warning: order: app/domain/order/command: the generator does not read this directory; rename it to commands if that is what it holds\n",
    );
  });

  it("exits 2 on unexpected failures", async () => {
    const root = await project();
    await writeFile(join(root, ".bounda"), "not a directory\n");
    const result = await cli(["generate", "--no-infer"], root);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.stderr).toMatch(/^error: /);
  });

  it("prints help and version without running anything", async () => {
    const root = await project();
    const help = await cli(["--help"], root);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout).toContain("generate");
    const version = await cli(["--version"], root);
    expect(version.code).toBe(EXIT_OK);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const unknown = await cli(["frobnicate"], root);
    expect(unknown.code).toBe(EXIT_CONVENTION);
  });

  it("documents the options of forget in its help", async () => {
    const root = await project();
    const help = await cli(["forget", "--help"], root);
    expect(help.code).toBe(EXIT_OK);
    const flattened = help.stdout.replace(/\s+/g, " ");
    for (const text of [
      "--category <name>",
      "forget only this category of the person, as when a consent is withdrawn; repeat it for several",
      "--objection",
      "after an objection you upheld (article 21): of what it reaches, keep only what a legal obligation or legal claims keep",
    ]) {
      expect(flattened).toContain(text);
    }
  });

  it("documents every option of generate in its help", async () => {
    const root = await project();
    const help = await cli(["generate", "--help"], root);
    expect(help.code).toBe(EXIT_OK);
    const flattened = help.stdout.replace(/\s+/g, " ");
    for (const text of [
      "write .bounda/registry.ts, .bounda/types.ts and the +types of every module",
      "--root <dir>",
      "project root (default: current directory)",
      "--app-dir <dir>",
      "directory under the root that holds domain/ and read/",
      '(default: "app")',
      "--tsconfig <file>",
      "tsconfig used to infer state (default: <root>/tsconfig.json)",
      "--no-infer",
      "do not infer the state of aggregates whose state.ts declares no initialState",
      "--watch",
      "regenerate when a module changes",
    ]) {
      expect(flattened).toContain(text);
    }
    const program = await cli(["--help"], root);
    expect(program.stdout).toContain("Bounda: event sourcing and CQRS for TypeScript");
    expect(program.stdout).toContain("-v, --version");
  });

  it("exits without watching when the first generation fails outright", async () => {
    const root = await project();
    await writeFile(join(root, ".bounda"), "not a directory\n");
    const result = await cli(["generate", "--no-infer", "--watch"], root);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.stderr).toMatch(/^error: .*\.bounda/);
    expect(result.stdout).not.toContain("watching");
  });

  it("reports a missing application directory in watch mode without crashing", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-"));
    temporary.push(root);
    const controller = new AbortController();
    const stderr = capture();
    const stdout = capture();
    const running = runCli({
      argv: ["generate", "--no-infer", "--watch"],
      cwd: root,
      stdout,
      stderr,
      signal: controller.signal,
    });
    await vi.waitFor(
      () => expect(stderr.text()).toContain("the application directory does not exist"),
      { timeout: 5_000 },
    );
    controller.abort();
    expect(await running).not.toBe(EXIT_OK);
    expect(stdout.text()).not.toContain("watching");
  });

  it("listens for SIGINT and SIGTERM only while a watch runs, and stops it on one", async () => {
    const root = await project();
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    expect((await cli(["generate", "--no-infer"], root)).code).toBe(EXIT_OK);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);

    const stderr = capture();
    const running = runCli({
      argv: ["generate", "--no-infer", "--watch"],
      cwd: root,
      stdout: capture(),
      stderr,
    });
    await vi.waitFor(
      () =>
        expect(stderr.text()).toContain(
          "watching app/, bounda.personal-data.ts and bounda.audit.ts for changes",
        ),
      {
        timeout: 5_000,
      },
    );
    expect(process.listenerCount("SIGINT")).toBe((before[0] ?? 0) + 1);
    process.emit("SIGINT", "SIGINT");
    expect(await running).toBe(EXIT_OK);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });

  it("reports a failure of a later generation while watching and goes on", async () => {
    const root = await project();
    const controller = new AbortController();
    const stdout = capture();
    const stderr = capture();
    const running = runCli({
      argv: ["generate", "--no-infer", "--watch"],
      cwd: root,
      stdout,
      stderr,
      signal: controller.signal,
    });
    await vi.waitFor(
      () =>
        expect(stderr.text()).toContain(
          "watching app/, bounda.personal-data.ts and bounda.audit.ts for changes",
        ),
      {
        timeout: 5_000,
      },
    );
    const registry = join(root, ".bounda/registry.ts");
    // A directory in its place, since root writes a read-only file all the same.
    await rm(registry);
    await mkdir(registry);
    await writeFile(
      join(root, "app/domain/order/order-shipped.ts"),
      "export const evolve = () => ({});\n",
    );
    await vi.waitFor(() => expect(stderr.text()).toMatch(/^error: .*\.bounda[\\/]registry\.ts/m), {
      timeout: 5_000,
    });
    await rm(registry, { recursive: true });
    await writeFile(
      join(root, "app/domain/order/order-returned.ts"),
      "export const evolve = () => ({});\n",
    );
    await vi.waitFor(() => stat(join(root, "app/domain/order/+types/order-returned.ts")), {
      timeout: 5_000,
    });
    controller.abort();
    await running;
  });

  it("regenerates a module saved while the first generation is running, until aborted", async () => {
    const root = await project();
    const controller = new AbortController();
    let saved = false;
    const stdout = capture(() => {
      if (saved) return;
      saved = true;
      writeFileSync(
        join(root, "app/domain/order/order-shipped.ts"),
        'import type { Event } from "./+types/order-shipped";\n\nexport const evolve = ({ state }: Event.EvolveArgs) => state;\n',
      );
    });
    const running = runCli({
      argv: ["generate", "--no-infer", "--watch"],
      cwd: root,
      stdout,
      stderr: capture(),
      signal: controller.signal,
    });
    await vi.waitFor(() => stat(join(root, "app/domain/order/+types/order-shipped.ts")), {
      timeout: 5_000,
    });
    controller.abort();
    expect(await running).toBe(EXIT_OK);
  });
});

describe("bounda rebuild", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");

  it("loads the project, rebuilds the read model and reports what it did", async () => {
    const result = await cli(["rebuild", "counterTotals"], fixture);
    expect(besidesLogs(result.stderr)).toBe("");
    expect(result.stderr).toContain(
      '[bounda] info read model rebuilt {"readModel":"counterTotals","events":0,"position":0}',
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toBe(
      'rebuilt read model "counterTotals": 0 events, checkpoint at position 0\n',
    );
  });

  it("names who runs it with --actor, and refuses an actor as would", async () => {
    const result = await cli(["rebuild", "counterTotals", "--actor", "operator-1"], fixture);
    expect(result.code).toBe(EXIT_OK);
    expect(logged(result.stderr, "info", "read model rebuilt")).toEqual([
      { readModel: "counterTotals", events: 0, position: 0, actor: "operator-1" },
    ]);
    for (const actor of ["", "x".repeat(256)]) {
      const refused = await cli(["rebuild", "counterTotals", "--actor", actor], fixture);
      expect(refused.code).toBe(EXIT_CONVENTION);
      expect(refused.stderr).toContain("expected the id of who acts, of 1 to 255 characters");
    }
  });

  it("honours --root, --config and --registry", async () => {
    const result = await cli(
      [
        "rebuild",
        "counterTotals",
        "--root",
        fixture,
        "--config",
        "bounda.config.ts",
        "--registry",
        ".bounda/registry.ts",
      ],
      repoRoot,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toContain('rebuilt read model "counterTotals"');
  });

  it("documents its argument and options in its help", async () => {
    const help = await cli(["rebuild", "--help"], fixture);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout).toContain(
      "rebuild a read model from the whole stream into a fresh table and swap it in",
    );
    expect(help.stdout).toContain("<read-model>");
    expect(help.stdout).toContain("the read model's key in the registry, e.g. orderSummary");
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--error-text print the message of the error a command fails on, and log the text of errors: either may quote personal data",
    );
    for (const option of ["--root <dir>", "--config <file>", "--registry <file>", "--error-text"]) {
      expect(help.stdout).toContain(option);
    }
    expect(help.stdout).toMatch(/\(default:\s+"bounda\.config\.ts"\)/);
    expect(help.stdout).toMatch(/\(default:\s+"\.bounda\/registry\.ts"\)/);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--actor <id> the id of who runs the command, named in the events it writes, its log lines and the access log",
    );
  });

  it("prints and logs no text of a projection's error unless told to", async () => {
    const project = await loadProject<typeof failingRegistry>({
      root: fixture,
      registryPath: ".bounda/failing-registry.ts",
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.increment({ counterId: `c-${Date.now()}` });
    await app.stop();
    const args = ["rebuild", "failingTotals", "--registry", ".bounda/failing-registry.ts"];
    const quiet = await cli(args, fixture);
    expect(quiet.code).toBe(EXIT_FAILURE);
    expect(quiet.stderr).not.toContain("ana@example.com");
    expect(quiet.stderr).toContain(
      "error: Error; its message may quote personal data: run again with --error-text to print it\n",
    );
    const told = await cli([...args, "--error-text"], fixture);
    expect(told.code).toBe(EXIT_FAILURE);
    expect(told.stderr).toContain("error: cannot total ana@example.com\n");
    expect(told.stderr).toContain('"errorMessage":"cannot total ana@example.com"');
  });

  it("prints and logs the text of errors as BOUNDA_ERROR_TEXT says, under --error-text", async () => {
    const args = ["dead-letters", "list", "--registry", ".bounda/failing-registry.ts"];
    try {
      process.env.BOUNDA_ERROR_TEXT = "include";
      const told = await cli(args, fixture);
      expect(told.stderr).toContain('"errorMessage":"probed ana@example.com"');
      process.env.BOUNDA_ERROR_TEXT = "omit";
      const quiet = await cli(args, fixture);
      expect(quiet.stderr).not.toContain("ana@example.com");
      const flagged = await cli([...args, "--error-text"], fixture);
      expect(flagged.stderr).toContain('"errorMessage":"probed ana@example.com"');
      process.env.BOUNDA_ERROR_TEXT = "loud";
      const refused = await cli(args, fixture);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toBe(
        'error: BOUNDA_ERROR_TEXT must be "omit" or "include", not "loud"\n',
      );
    } finally {
      delete process.env.BOUNDA_ERROR_TEXT;
    }
  });

  it("prints the text of a rebuild's error when BOUNDA_ERROR_TEXT includes it", async () => {
    const project = await loadProject<typeof failingRegistry>({
      root: fixture,
      registryPath: ".bounda/failing-registry.ts",
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.increment({ counterId: `c-${Date.now()}` });
    await app.stop();
    try {
      process.env.BOUNDA_ERROR_TEXT = "include";
      const told = await cli(
        ["rebuild", "failingTotals", "--registry", ".bounda/failing-registry.ts"],
        fixture,
      );
      expect(told.code).toBe(EXIT_FAILURE);
      expect(told.stderr).toContain("error: cannot total ana@example.com\n");
      expect(told.stderr).toContain('"errorMessage":"cannot total ana@example.com"');
    } finally {
      delete process.env.BOUNDA_ERROR_TEXT;
    }
  });

  it("logs the text of errors while the app runs only with --error-text", async () => {
    const args = ["dead-letters", "list", "--registry", ".bounda/failing-registry.ts"];
    const quiet = await cli(args, fixture);
    expect(quiet.code).toBe(EXIT_OK);
    expect(quiet.stderr).toContain('probe {"cause":{"errorName":"Error"}}');
    expect(quiet.stderr).not.toContain("ana@example.com");
    const told = await cli([...args, "--error-text"], fixture);
    expect(told.stderr).toContain('"errorMessage":"probed ana@example.com"');
  });

  it("exits 2 with the reason when the read model or the project is not there", async () => {
    const unknown = await cli(["rebuild", "nope"], fixture);
    expect(unknown.code).toBe(EXIT_FAILURE);
    expect(unknown.stderr).toBe(
      'error: Unknown read model "nope". The registry has: counterTotals\n',
    );
    const missing = await cli(["rebuild", "counterTotals", "--registry", "missing.ts"], fixture);
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(missing.stderr).toMatch(/^error: Cannot find the registry \(export "registry"\) at /);
    expect(missing.stderr.trimEnd().split("\n")).toHaveLength(1);
    const unbooted = await cli(["dead-letters", "list", "--registry", "missing.ts"], fixture);
    expect(unbooted.code).toBe(EXIT_FAILURE);
    expect(unbooted.stderr).toMatch(
      /^error: Cannot find the registry \(export "registry"\) at [^\n]*\n$/,
    );
    const noArgument = await cli(["rebuild"], fixture);
    expect(noArgument.code).toBe(EXIT_CONVENTION);
  });

  it("refuses a registry an older bounda generate wrote, rebuilding or running the app", async () => {
    for (const command of [
      ["rebuild", "counterTotals"],
      ["dead-letters", "list"],
    ]) {
      const refused = await cli([...command, "--registry", ".bounda/older-registry.ts"], fixture);
      expect(refused.code, command.join(" ")).toBe(EXIT_FAILURE);
      expect(refused.stderr).toBe(
        "error: .bounda/ was written by an older bounda generate: run bounda generate\n",
      );
    }
  });
});

describe("bounda dead-letters", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");

  const deadLetter = async (): Promise<string> => {
    const project = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.increment({ counterId: `c-${Date.now()}` });
    await app.runUntilIdle();
    const letters = await app.deadLetters.list();
    await app.stop();
    const id = letters.at(-1)?.id;
    if (id === undefined) throw new Error("the fixture policy did not dead-letter");
    return id;
  };

  it("lists the failed letters of the project, or says there are none", async () => {
    const id = await deadLetter();
    const listed = await cli(["dead-letters", "list"], fixture);
    expect(besidesLogs(listed.stderr)).toBe("");
    expect(listed.code).toBe(EXIT_OK);
    expect(listed.stdout).toContain(`${id}  failed  policy  counter.alertOnIncremented`);
    expect(listed.stdout).toContain("Incremented on counter:c-");
    expect(listed.stdout).toContain("1 attempt, last 20");
    expect(listed.stdout).toContain(
      "(terminal)\n    ValidationError (VALIDATION_FAILED): alerts are down",
    );
    expect(listed.stdout).toMatch(/\d+ dead letters?\n$/);

    const json = await cli(["dead-letters", "list", "--json", "--kind", "policy"], fixture);
    expect(json.code).toBe(EXIT_OK);
    expect(JSON.parse(json.stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, kind: "policy", status: "failed" })]),
    );

    const none = await cli(["dead-letters", "list", "--status", "retried"], fixture);
    expect(none.code).toBe(EXIT_OK);
    expect(none.stdout).toBe("no dead letters\n");
  });

  it("prints the letters alone on standard output, so --json parses while the app logs on standard error", async () => {
    const id = await deadLetter();
    const json = await cli(["dead-letters", "list", "--json"], fixture);
    expect(json.code).toBe(EXIT_OK);
    expect(JSON.parse(json.stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, kind: "policy" })]),
    );
    expect(json.stderr).toContain("[bounda] info bounda app created");
    expect(logged(json.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({ operation: "deadLetters.list", actor: null }),
    ]);

    const acting = await cli(["dead-letters", "list", "--json", "--actor", "operator-1"], fixture);
    expect(JSON.parse(acting.stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id })]),
    );
    expect(logged(acting.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({ operation: "deadLetters.list", actor: "operator-1" }),
    ]);
  });

  it("names who retries or discards a letter with --actor, in the log and the access log", async () => {
    const id = await deadLetter();
    const retry = await cli(["dead-letters", "retry", id, "--actor", "operator-1"], fixture);
    expect(retry.code).toBe(EXIT_FAILURE);
    expect(logged(retry.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({ operation: "deadLetters.retry", actor: "operator-1" }),
    ]);
    const discard = await cli(["dead-letters", "discard", id, "--actor", "operator-2"], fixture);
    expect(discard.code).toBe(EXIT_OK);
    expect(logged(discard.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({ operation: "deadLetters.discard", actor: "operator-2" }),
    ]);
    expect(logged(discard.stderr, "info", "dead letter discarded")).toEqual([
      expect.objectContaining({ id, actor: "operator-2" }),
    ]);
    const refused = await cli(["dead-letters", "list", "--actor", ""], fixture);
    expect(refused.code).toBe(EXIT_CONVENTION);
    expect(refused.stderr).toContain("expected the id of who acts");
  });

  it("takes only a whole number of letters, 0 or more, as the limit", async () => {
    for (const limit of ["abc", "-1", "2.5", ""]) {
      const refused = await cli(["dead-letters", "list", "--limit", limit], fixture);
      expect(refused.code).toBe(EXIT_CONVENTION);
      expect(refused.stderr).toContain("expected a whole number of letters, 0 or more");
    }
  });

  it("applies every filter and counts what it prints", async () => {
    await deadLetter();
    await deadLetter();
    const one = await cli(["dead-letters", "list", "--limit", "1"], fixture);
    expect(one.stdout).toMatch(/\n1 dead letter\n$/);
    expect(one.stdout.split("\n").filter((row) => row.includes("  failed  policy  "))).toHaveLength(
      1,
    );
    const two = await cli(["dead-letters", "list", "--limit", "2"], fixture);
    expect(two.stdout).toMatch(/\n2 dead letters\n$/);
    for (const filter of [
      ["--kind", "scheduled"],
      ["--handler", "counter.nobody"],
      ["--status", "discarded", "--limit", "0"],
    ]) {
      const result = await cli(["dead-letters", "list", ...filter], fixture);
      expect(result.code).toBe(EXIT_OK);
      expect(result.stdout).toBe("no dead letters\n");
    }
    const byHandler = await cli(
      ["dead-letters", "list", "--handler", "counter.alertOnIncremented", "--limit", "1", "--json"],
      fixture,
    );
    expect(JSON.parse(byHandler.stdout)).toHaveLength(1);
    for (const filter of [
      ["--kind", "command"],
      ["--status", "replayed"],
    ]) {
      const result = await cli(["dead-letters", "list", ...filter], fixture);
      expect(result.code).toBe(EXIT_CONVENTION);
      expect(result.stderr).toContain("is invalid. Allowed choices are");
    }
  });

  it("retries a letter, reporting the handler's error when it fails again, and discards one", async () => {
    const id = await deadLetter();
    const retry = await cli(["dead-letters", "retry", id], fixture);
    expect(retry.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(retry.stderr)).toBe(
      "error: ValidationError (VALIDATION_FAILED); its message may quote personal data: run again with --error-text to print it\n",
    );
    expect(retry.stderr).not.toContain("alerts are down");
    const told = await cli(["dead-letters", "retry", id, "--error-text"], fixture);
    expect(told.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(told.stderr)).toBe("error: alerts are down\n");

    const discard = await cli(["dead-letters", "discard", id], fixture);
    expect(besidesLogs(discard.stderr)).toBe("");
    expect(discard.code).toBe(EXIT_OK);
    expect(discard.stdout).toBe(
      `discarded dead letter ${id}: policy counter.alertOnIncremented for Incremented\n`,
    );

    const again = await cli(["dead-letters", "retry", id], fixture);
    expect(again.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(again.stderr)).toBe(`error: Dead letter "${id}" was already discarded\n`);
    const missing = await cli(["dead-letters", "discard", "nope"], fixture);
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(missing.stderr)).toBe('error: Dead letter "nope" not found\n');
  });

  it("documents its subcommands and options in its help", async () => {
    const help = await cli(["dead-letters", "--help"], fixture);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout).toContain("list, retry or discard the handler runs that gave up");
    for (const sub of ["list", "retry", "discard"]) expect(help.stdout).toContain(sub);
    const list = await cli(["dead-letters", "list", "--help"], fixture);
    for (const option of [
      "--kind <kind>",
      "only letters of this kind",
      "--status <status>",
      "only letters in this status",
      "--handler <name>",
      "the policy, process, scheduled command or port that failed",
      "--limit <n>",
      "at most this many letters",
      "--json",
      "print the letters as JSON",
      "--root <dir>",
      "project root (default: current directory)",
      "configuration module under the root",
      "generated registry module under the root",
    ]) {
      expect(list.stdout).toContain(option);
    }
    expect(list.stdout).toMatch(
      /--kind <kind>.*\(choices:\s+"policy",\s+"process",\s+"scheduled",\s+"recipient"\)/s,
    );
    expect(list.stdout).toMatch(
      /--status <status>.*\(choices:\s+"failed",\s+"retried",\s+"discarded",\s+default:\s+"failed"\)/s,
    );
    expect(list.stdout).toContain("list dead letters, failed ones by default");
    expect(list.stdout).toContain("--actor <id>");
    const retry = await cli(["dead-letters", "retry", "--help"], fixture);
    expect(retry.stdout).toContain(
      "run the failed handler again and mark the letter retried if it succeeds",
    );
    expect(retry.stdout).toContain("<id>");
    expect(retry.stdout).toContain("--actor <id>");
    const discard = await cli(["dead-letters", "discard", "--help"], fixture);
    expect(discard.stdout).toContain("mark the letter discarded without running anything");
    expect(discard.stdout).toContain("the dead letter's id");
    expect(discard.stdout).toContain("--actor <id>");
  });
});

describe("bounda forgotten and bounda forget", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");

  const open = async () => {
    const project = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      logger: silentLogger,
    });
    return createApp({ ...project, logger: silentLogger });
  };

  const list = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-forget-"));
    temporary.push(root);
    return root;
  };

  it("prints the persons forgotten since a position or a date, which forget --from takes back", async () => {
    const run = Date.now();
    const [kept, forgotten] = [`m-${run}-kept`, `m-${run}-forgotten`];
    const app = await open();
    await app.commands.join({ memberId: kept, name: "Ana" });
    await app.commands.join({ memberId: forgotten, name: "Bea" });
    const { lastPosition } = await app.getLag();
    const before = new Date(Date.now() - 1).toISOString();
    await app.forget(forgotten);
    const [event] = (await app.events.read({ after: lastPosition })).filter(
      ({ type }) => type === "PersonalDataForgotten",
    );
    await app.stop();

    const byPosition = await cli(["forgotten", "--since", String(lastPosition)], fixture);
    expect(byPosition.code).toBe(EXIT_OK);
    expect(besidesLogs(byPosition.stderr)).toBe("1 person forgotten\n");
    expect(byPosition.stdout).toBe(
      `${JSON.stringify({
        personId: forgotten,
        eventId: event?.id,
        forgottenAt: event?.timestamp,
        categories: null,
        reason: "requested",
        fingerprints: Reflect.get(Object(event?.payload), "fingerprints"),
        outcome: { forgotten: ["default"], retained: [] },
      })}\n`,
    );
    const byDate = await cli(["forgotten", "--since", before], fixture);
    expect(byDate.code).toBe(EXIT_OK);
    expect(byDate.stdout).toContain(`"personId":"${forgotten}"`);
    const none = await cli(["forgotten", "--since", "2999-01-01"], fixture);
    expect(none).toMatchObject({ code: EXIT_OK, stdout: "" });
    expect(besidesLogs(none.stderr)).toBe("0 persons forgotten\n");

    const file = join(await list(), "forgotten.jsonl");
    await writeFile(file, `${byPosition.stdout}\n  ${kept}  \n`);
    const forget = await cli(["forget", "--from", file], fixture);
    expect(besidesLogs(forget.stderr)).toBe("");
    expect(forget.code).toBe(EXIT_OK);
    expect(forget.stdout).toBe(
      `forgot again ${kept}\nforgot again 1 of 2 listed; the rest hold no key the line names, or this store holds their forgetting\n`,
    );
    expect(logged(forget.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({
        operation: "forgetAgain",
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: { entries: 2, forgotten: 1 },
      }),
    ]);
    const after = await open();
    const reasons = (await after.events.read({ after: lastPosition, limit: 100 }))
      .filter(({ type }) => type === "PersonalDataForgotten")
      .map(({ aggregateId, payload }) => [aggregateId, (payload as { reason: string }).reason]);
    await after.stop();
    expect(reasons).toEqual([
      [forgotten, "requested"],
      [kept, "requested"],
    ]);
  });

  it("prints the recipients a person's data went to, recording it in the access log, and how many persons each recipient was disclosed", async () => {
    const withRecipients = [
      "--registry",
      ".bounda/recipients-registry.ts",
      "--config",
      "recipients.config.ts",
    ];
    const project = await loadProject({
      root: fixture,
      configPath: "recipients.config.ts",
      registryPath: ".bounda/recipients-registry.ts",
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    const commands = app.commands as unknown as Record<
      string,
      (payload: { subscriberId: string; email: string }) => Promise<unknown>
    >;
    const subscriberId = `s-${Date.now()}-recipients`;
    await commands.subscribe?.({ subscriberId, email: "ivo@example.com" });
    await app.runUntilIdle();
    await app.stop();

    const listed = await cli(
      ["recipients", subscriberId, ...withRecipients, "--actor", "operator-1"],
      fixture,
    );
    expect(listed.code).toBe(EXIT_OK);
    expect(JSON.parse(listed.stdout)).toEqual([
      {
        port: "subscriber.mailer",
        implementation: "mailchimp",
        name: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        status: "disclosed",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: expect.any(String),
        lastDisclosedAt: expect.any(String),
        declared: true,
      },
    ]);
    expect(
      logged(listed.stderr, "info", "personal data accessed").map((fields) => {
        const { operation, actor, persons, outcome } = fields as Record<string, unknown>;
        return { operation, actor, persons, outcome };
      }),
    ).toEqual([
      { operation: "recipientsOf", actor: "operator-1", persons: [subscriberId], outcome: "ok" },
    ]);
    const all = await cli(["recipients", ...withRecipients], fixture);
    expect(all).toMatchObject({
      code: EXIT_OK,
      stdout:
        "recipients\n  subscriber.mailer.mailchimp (chosen)  Mailchimp, processor, US, transferred to US under standard-contractual-clauses (article 46(2)(c)): contact; 1 person disclosed through it\n",
    });
    const json = JSON.parse(
      (await cli(["recipients", ...withRecipients, "--json"], fixture)).stdout,
    );
    expect(json).toEqual([
      expect.objectContaining({
        port: "subscriber.mailer",
        implementation: "mailchimp",
        declared: {
          chosen: true,
          recipient: expect.objectContaining({ name: "Mailchimp" }),
          categories: ["contact"],
        },
        persons: 1,
        failedNotices: 0,
      }),
    ]);
  });

  it("forgets a person, or some categories of theirs, and exports what the store holds of them", async () => {
    const memberId = `m-${Date.now()}-direct`;
    const app = await open();
    await app.commands.join({ memberId, name: "Ivo" });
    await app.stop();

    const exported = await cli(
      ["personal-data", "export", memberId, "--actor", "operator-1"],
      fixture,
    );
    expect(exported.code).toBe(EXIT_OK);
    expect(exported.stdout.endsWith("}\n")).toBe(true);
    const data = JSON.parse(exported.stdout) as PersonalDataExport;
    expect(data.personId).toBe(memberId);
    expect(data.recipients).toEqual([]);
    const included = (stderr: string) =>
      logged(stderr, "info", "personal data accessed").map(
        (fields) => (fields as { detail: { includeWithheld: boolean } }).detail.includeWithheld,
      );
    expect(included(exported.stderr)).toEqual([false, false]);
    const opened = await cli(["personal-data", "export", memberId, "--include-withheld"], fixture);
    expect(opened.code).toBe(EXIT_OK);
    expect(included(opened.stderr)).toEqual([true, true]);
    // Under its law by name, the same export; under a law the app is not under, the app's refusal.
    const named = await cli(["personal-data", "export", memberId, "--law", "gdpr"], fixture);
    expect(named.code).toBe(EXIT_OK);
    expect(JSON.parse(named.stdout)).toEqual({ ...data, exportedAt: expect.any(String) });
    const asked = (stderr: string) =>
      logged(stderr, "info", "personal data accessed").map((fields) => {
        const { outcome, detail } = fields as { outcome: unknown; detail: { laws: unknown } };
        return [outcome, detail.laws];
      });
    expect(asked(named.stderr)).toEqual([
      ["started", ["gdpr"]],
      ["ok", ["gdpr"]],
    ]);
    // In the flag's name: the app's own refusal names the function it was asked through.
    const refusal = 'error: --law takes one or more of "gdpr", each once\n';
    for (const laws of [["pipeda"], ["gdpr", "pipeda"], ["gdpr", "gdpr"]]) {
      const refused = await cli(
        ["personal-data", "export", memberId, ...laws.flatMap((law) => ["--law", law])],
        fixture,
      );
      expect(refused).toMatchObject({ code: EXIT_FAILURE, stdout: "" });
      expect(besidesLogs(refused.stderr)).toBe(refusal);
      expect(asked(refused.stderr)).toEqual([["refused", []]]);
    }
    const help = await cli(["personal-data", "export", "--help"], fixture);
    expect(help.stdout).toContain("--law <law>");
    expect(help.stdout).not.toContain("default: []");
    const listed = await cli(["recipients", memberId], fixture);
    expect(listed).toMatchObject({ code: EXIT_OK, stdout: "[]\n" });
    expect(await cli(["recipients"], fixture)).toMatchObject({
      code: EXIT_OK,
      stdout: "recipients: no port sends personal data\n",
    });
    expect(await cli(["recipients", "--json"], fixture)).toMatchObject({
      code: EXIT_OK,
      stdout: "[]\n",
    });
    expect(data.categories.default).toMatchObject({
      restrictedUntil: null,
      laws: { gdpr: { basis: null } },
    });
    expect(data.events.length).toBeGreaterThan(0);
    const into = join(await list(), "export.json");
    const saved = await cli(["personal-data", "export", memberId, "--output", into], fixture);
    expect(saved).toMatchObject({ code: EXIT_OK, stdout: "" });
    expect(besidesLogs(saved.stderr)).toBe(`exported ${memberId} to ${into}\n`);
    expect(JSON.parse(await readFile(into, "utf8"))).toEqual({
      ...data,
      exportedAt: expect.any(String),
    });
    if (process.platform !== "win32") expect((await stat(into)).mode & 0o777).toBe(0o600);
    const empty = await cli(["personal-data", "export", "", "--output", `${into}.again`], fixture);
    expect(empty.code).toBe(EXIT_FAILURE);
    // Any refusal but that of the laws is the app's own, in its words.
    expect(besidesLogs(empty.stderr)).toBe(
      "error: ValidationError (VALIDATION_FAILED); its message may quote personal data: run again with --error-text to print it\n",
    );
    await expect(stat(`${into}.again`)).rejects.toThrow();
    await expect(stat(`${into}.again.partial`)).rejects.toThrow();

    const unknown = await cli(["forget", memberId, "--category", "marketing"], fixture);
    expect(unknown.code).not.toBe(EXIT_OK);
    const partial = await cli(["forget", memberId, "--category", "default"], fixture);
    expect(partial).toMatchObject({ code: EXIT_OK, stdout: `forgot default of ${memberId}\n` });
    const objected = await cli(
      ["forget", memberId, "--category", "default", "--category", "default", "--objection"],
      fixture,
    );
    expect(objected).toMatchObject({
      code: EXIT_OK,
      stdout: `forgot default, default of ${memberId} after their objection\n`,
    });
    const whole = await cli(["forget", memberId, "--actor", "operator-1"], fixture);
    expect(whole).toMatchObject({ code: EXIT_OK, stdout: `forgot ${memberId}\n` });
    expect(logged(unknown.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({ operation: "forget", outcome: "refused", detail: null }),
    ]);
    expect(logged(whole.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({
        operation: "forget",
        actor: "operator-1",
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: expect.objectContaining({ reason: "requested", whole: true, handler: null }),
      }),
    ]);
    const after = await open();
    const forgettings = (await after.events.read({ limit: 1_000 }))
      .filter((event) => event.type === "PersonalDataForgotten" && event.aggregateId === memberId)
      .map(({ payload, metadata }) => {
        const { whole: all, reason } = payload as { whole: boolean; reason: string };
        return [all, reason, metadata.actor];
      });
    await after.stop();
    expect(forgettings).toEqual([
      [false, "requested", undefined],
      [false, "objection", undefined],
      [true, "requested", "operator-1"],
    ]);
  });

  it("restricts a person on a ground, and lifts the restriction at once or announces it", async () => {
    const memberId = `m-${Date.now()}-restricted`;
    const app = await open();
    await app.commands.join({ memberId, name: "Ivo" });
    await app.stop();

    const restricted = await cli(
      ["restrict", memberId, "--ground", "accuracy-contested", "--actor", "operator-1"],
      fixture,
    );
    expect(restricted).toMatchObject({
      code: EXIT_OK,
      stdout: `restricted ${memberId} on accuracy-contested\n`,
    });
    expect(logged(restricted.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({
        operation: "restrict",
        actor: "operator-1",
        persons: [],
        detail: expect.objectContaining({ ground: "accuracy-contested", categories: null }),
      }),
    ]);
    const again = await cli(["restrict", memberId, "--ground", "accuracy-contested"], fixture);
    expect(again.stdout).toBe(`${memberId} was restricted on accuracy-contested already\n`);
    const unknown = await cli(["restrict", memberId, "--ground", "annoyed"], fixture);
    expect(unknown.code).not.toBe(EXIT_OK);
    expect(unknown.stderr).toContain("accuracy-contested");
    const ungrounded = await cli(["restrict", memberId], fixture);
    expect(ungrounded.code).not.toBe(EXIT_OK);
    const category = await cli(
      ["restrict", memberId, "--ground", "legal-claims", "--category", "default"],
      fixture,
    );
    expect(category.stdout).toBe(`restricted default of ${memberId} on legal-claims\n`);

    const announced = await cli(
      ["unrestrict", memberId, "--notice", "7d", "--ground", "legal-claims"],
      fixture,
    );
    expect(announced).toMatchObject({
      code: EXIT_OK,
      stdout: `announced the lift of the restriction of ${memberId}, lifted 7d from now\n`,
    });
    const unnoticed = await cli(["unrestrict", memberId], fixture);
    expect(unnoticed.code).not.toBe(EXIT_OK);
    const badNotice = await cli(["unrestrict", memberId, "--notice", "soon"], fixture);
    expect(badNotice.code).not.toBe(EXIT_OK);
    expect(badNotice.stderr).toContain('"given"');
    const noNotice = await cli(["unrestrict", memberId, "--notice", "0s"], fixture);
    expect(noNotice.code).not.toBe(EXIT_OK);
    const lifted = await cli(
      ["unrestrict", memberId, "--notice", " given ", "--ground", "accuracy-contested"],
      fixture,
    );
    expect(lifted.stdout).toBe(`lifted the restriction of ${memberId}\n`);
    const nothing = await cli(
      ["unrestrict", memberId, "--notice", "given", "--ground", "accuracy-contested"],
      fixture,
    );
    expect(nothing.stdout).toBe(`${memberId} has no restriction to lift on accuracy-contested\n`);
    const categoryLifted = await cli(
      ["unrestrict", memberId, "--notice", "given", "--category", "default"],
      fixture,
    );
    expect(categoryLifted.stdout).toBe(`lifted the restriction of default of ${memberId}\n`);
    const none = await cli(["unrestrict", memberId, "--notice", "given"], fixture);
    expect(none.stdout).toBe(`${memberId} has no restriction to lift\n`);

    const after = await open();
    const changes = (await after.events.read({ limit: 1_000 }))
      .filter((event) => event.aggregateType === "bounda" && event.aggregateId === memberId)
      .map(({ type, metadata, payload }) => [
        type,
        metadata.actor,
        (payload as { categories: readonly string[] | null }).categories,
      ]);
    await after.stop();
    expect(changes).toEqual([
      ["ProcessingRestricted", "operator-1", null],
      ["ProcessingRestricted", undefined, ["default"]],
      ["ProcessingRestrictionLiftAnnounced", undefined, null],
      ["ProcessingRestrictionLifted", undefined, null],
      ["ProcessingRestrictionLifted", undefined, ["default"]],
    ]);
  });

  it("redacts the fields listed of a person's events, and refuses a list it cannot read", async () => {
    const memberId = `m-${Date.now()}-redacted`;
    const app = await open();
    await app.commands.join({ memberId, name: "Ivo Wrongname" });
    const [joined] = (await app.exportPersonalData(memberId)).events;
    await app.stop();
    if (joined === undefined) throw new Error("not joined");
    const dir = await mkdtemp(join(tmpdir(), "bounda-cli-redact-"));
    const list = join(dir, "redact.jsonl");
    const { aggregateType, aggregateId, type, id } = joined;
    await writeFile(
      list,
      `${JSON.stringify({ aggregateType, aggregateId, type, id, fields: ["name"] })}\n\n`,
    );

    const help = await cli(["redact", "--help"], fixture);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "redact [options] <person> rectify a person's data (article 16)",
    );
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "Arguments: person the id of the person whose data is wrong",
    );
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--from <file> the events, one a line as JSON",
    );
    const redacted = await cli(
      ["redact", memberId, "--from", list, "--actor", "operator-1"],
      fixture,
    );
    expect(redacted).toMatchObject({ code: EXIT_OK, stdout: `redacted 1 event of ${memberId}\n` });
    const missing = join(dir, "missing.jsonl");
    await writeFile(
      missing,
      JSON.stringify({ aggregateType, aggregateId, type, id: `${id}-missing`, fields: ["name"] }),
    );
    const unknown = await cli(["redact", memberId, "--from", missing], fixture);
    expect(unknown.code).toBe(EXIT_FAILURE);
    expect(unknown.stderr).toContain("ValidationError (VALIDATION_FAILED)");
    const again = await cli(["redact", memberId, "--from", list], fixture);
    expect(again.stdout).toBe(
      `nothing of ${memberId} left to redact: what was listed reads as null already\n`,
    );
    const broken = join(dir, "broken.jsonl");
    await writeFile(broken, `${JSON.stringify({ id, fields: ["name"] })}\nIvo Wrongname\n`);
    const refused = await cli(["redact", memberId, "--from", broken], fixture);
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(refused.stderr).toContain("line 1 needs the event's aggregateType");
    expect(refused.stderr).not.toContain("Wrongname");
    const pairId = `${memberId}-pair`;
    const pairApp = await open();
    await pairApp.commands.join({ memberId: pairId, name: "Ivo Wrongname" });
    await pairApp.commands.join({ memberId: pairId, name: "Ivo Wrongname" });
    const joins = (await pairApp.exportPersonalData(pairId)).events;
    await pairApp.stop();
    const pair = join(dir, "pair.jsonl");
    await writeFile(
      pair,
      [...joins, ...joins]
        .map((event) =>
          JSON.stringify({
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            type: event.type,
            id: event.id,
            fields: ["name"],
          }),
        )
        .join("\n"),
    );
    expect((await cli(["redact", pairId, "--from", pair], fixture)).stdout).toBe(
      `redacted 2 events of ${pairId}\n`,
    );
    const noList = await cli(["redact", memberId], fixture);
    expect(noList.code).not.toBe(EXIT_OK);
    await rm(dir, { recursive: true, force: true });

    const after = await open();
    const exported = await after.exportPersonalData(memberId);
    const redactions = (await after.events.read({ limit: 1_000 }))
      .filter((event) => event.type === "PersonalDataRedacted" && event.aggregateId === memberId)
      .map(({ metadata }) => metadata.actor);
    await after.stop();
    expect(exported.events[0]).toMatchObject({ data: { name: null }, redacted: ["name"] });
    expect(redactions).toEqual(["operator-1"]);
  });

  it("refuses a forget that names no one, or both a person and a list", async () => {
    const neither = await cli(["forget"], fixture);
    expect(neither.code).toBe(EXIT_CONVENTION);
    expect(neither.stderr).toContain("name one person, or a list with --from, not both");
    const both = await cli(["forget", "m-1", "--from", "list.txt"], fixture);
    expect(both.code).toBe(EXIT_CONVENTION);
    for (const asked of [["--category", "default"], ["--objection"]]) {
      const listed = await cli(["forget", "--from", "list.txt", ...asked], fixture);
      expect(listed.code).toBe(EXIT_CONVENTION);
      expect(listed.stderr).toContain("--category and --objection forget one person");
    }
  });

  it("names who forgets again with --actor, in the event's metadata", async () => {
    const memberId = `m-${Date.now()}-acted`;
    const app = await open();
    await app.commands.join({ memberId, name: "Eva" });
    await app.stop();
    const file = join(await list(), "forget.txt");
    await writeFile(file, `${memberId}\n`);
    const forget = await cli(["forget", "--from", file, "--actor", "operator-1"], fixture);
    expect(forget.code).toBe(EXIT_OK);
    expect(logged(forget.stderr, "info", "personal data forgotten")).toEqual([
      expect.objectContaining({ personId: memberId, reason: "requested", actor: "operator-1" }),
    ]);
    const after = await open();
    const forgetting = (await after.events.read({ limit: 1_000 })).find(
      (event) => event.type === "PersonalDataForgotten" && event.aggregateId === memberId,
    );
    await after.stop();
    expect(forgetting?.metadata.actor).toBe("operator-1");
  });

  it("lists what the database holds without starting the app, so a ledger that is down does not stop it", async () => {
    const down = ["--config", "ledger-down.config.ts"];
    const listed = await cli(["forgotten", "--since", "0", ...down], fixture);
    expect(listed).toMatchObject({ code: EXIT_OK, stdout: "" });
    expect(besidesLogs(listed.stderr)).toBe("0 persons forgotten\n");
    const booted = await cli(["dead-letters", "list", ...down], fixture);
    expect(booted.code).toBe(EXIT_FAILURE);
    expect(booted.stderr).toContain(
      "error: The forget ledger could not be read, and nothing that may tell of a person is handed out until it is",
    );
  });

  it("fails a listing whose project cannot load, or whose storage cannot open, and closes what opened", async () => {
    const missing = await cli(
      ["forgotten", "--since", "0", "--config", "missing.config.ts"],
      fixture,
    );
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(missing.stdout).toBe("");
    expect(besidesLogs(missing.stderr).match(/^error: /gm)).toHaveLength(1);
    const root = await list();
    await writeFile(
      join(root, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    const adapter = (open: string) =>
      `import { writeFileSync } from "node:fs";\nexport default { storage: { kind: "bounda-adapter", name: "broken", options: {}, createReadModel: async () => undefined, rebuildReadModel: async () => undefined, readOnly() { return this; }, ${open} } };\n`;
    await writeFile(
      join(root, "down.config.ts"),
      adapter(`createStorage: async () => { throw new Error("database is down"); }`),
    );
    const down = await cli(
      ["forgotten", "--since", "0", "--config", "down.config.ts", "--registry", "registry.ts"],
      root,
    );
    expect(down.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(down.stderr)).toBe(
      "error: Error; its message may quote personal data: run again with --error-text to print it\n",
    );
    await writeFile(
      join(root, "failing.config.ts"),
      adapter(
        `createStorage: async () => ({ eventStore: { readAll: async () => { throw new Error("read failed"); } }, close: async () => writeFileSync(${JSON.stringify(join(root, "closed"))}, "") })`,
      ),
    );
    const failing = await cli(
      ["forgotten", "--since", "0", "--config", "failing.config.ts", "--registry", "registry.ts"],
      root,
    );
    expect(failing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(failing.stderr)).toMatch(/^error: Error; /);
    await expect(stat(join(root, "closed"))).resolves.toBeDefined();
  });

  it("says a storage without its factories cannot be listed", async () => {
    const root = await list();
    await writeFile(
      join(root, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "elsewhere", options: {} } };\n`,
    );
    await writeFile(
      join(root, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    const refused = await cli(["forgotten", "--since", "0", "--registry", "registry.ts"], root);
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(refused.stderr).toContain(
      `error: storage "elsewhere" is a definition without factories. Import the adapter package's factory.`,
    );
  });

  it("refuses a --since that is neither a position nor a date", async () => {
    for (const since of ["yesterday", "-3", "", "2026-13-45"]) {
      const refused = await cli(["forgotten", "--since", since], fixture);
      expect(refused.code).toBe(EXIT_CONVENTION);
      expect(refused.stderr).toContain(
        "expected a position of the stream, a whole number, or a date such as 2026-11-01",
      );
    }
    expect((await cli(["forgotten"], fixture)).code).toBe(EXIT_CONVENTION);
  });

  it("forgets nobody from a list it cannot read, and says which line is wrong", async () => {
    const root = await list();
    const missing = await cli(["forget", "--from", "nowhere.jsonl"], root);
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(missing.stderr).toMatch(/^error: nowhere\.jsonl: ENOENT/);
    for (const [content, message] of [
      ["m-1\n{not json", "line 2 is neither a person's id nor JSON"],
      ['{"eventId":"e-1"}', 'line 1 needs a "personId" string; "eventId" and "forgottenAt"'],
      ['{"personId":"m-1","eventId":7}', 'line 1 needs a "personId" string'],
    ] as const) {
      await writeFile(join(root, "list.jsonl"), content);
      const refused = await cli(["forget", "--from", "list.jsonl", "--root", fixture], root);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain(message);
    }
  });

  it("documents bounda recipients in its help", async () => {
    const help = (await cli(["recipients", "--help"], fixture)).stdout.replace(/\s+/g, " ");
    expect(help).toContain(
      "print every implementation of the ports that send personal data, who receives it, how many persons were disclosed through it and its failed notices; with a person, print as JSON the recipients of their data, recorded in the access log",
    );
    expect(help).toContain("person the id of the person whose recipients to print");
    expect(help).toContain("--json print every implementation as JSON");
    expect(help).toContain("--actor <id>");
  });

  it("documents both commands in their help", async () => {
    const help = async (command: string) =>
      (await cli([command, "--help"], fixture)).stdout.replace(/\s+/g, " ");
    const forgotten = await help("forgotten");
    expect(forgotten).toContain("--since <date|position>");
    expect(forgotten).toContain("since a position or a date, for bounda forget --from");
    expect(forgotten).toContain(
      "a date such as 2026-11-01, or a position of the stream to read after",
    );
    expect(forgotten).not.toContain("--actor");
    expect((await cli(["generate", "--help"], fixture)).stdout).not.toContain("--actor");
    const forget = await help("forget");
    expect(forget).toContain("--actor <id>");
    expect(forget).toContain("--from <file>");
    expect(forget).toContain("what bounda forgotten printed, or one person's id a line");
    expect(forget).toContain(
      "forget again, after restoring a backup, each person listed who still holds a key and whose forgetting the store does not hold",
    );
  });
});

describe("bounda forget-ledger prune", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
  const config = ["--config", "prune-ledger.config.ts"];
  const tenantOf = (name: string): string => `${name}-${Date.now()}`;
  const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();

  const projectOf = (tenant: string) =>
    loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "prune-ledger.config.ts",
      tenant,
      logger: silentLogger,
    });

  // The ledger of `tenant`, from the store the configuration of `loaded` names.
  const ledgerOf = async (loaded: string, tenant = loaded): Promise<ForgetLedger> => {
    const store = (await projectOf(loaded)).config.runtime?.personalData?.forgetLedger?.store;
    if (store?.kind !== "bounda-adapter") throw new Error("the fixture's ledger is an adapter");
    return store.createForgetLedger({ tenant });
  };

  const ledgerEntry = (personId: string, eventId: string): ForgetLedgerEntry => ({
    personId,
    categories: null,
    eventId,
    forgottenAt: old,
    reason: "requested",
  });

  it("prunes the tenant named, keeping what its database has not applied, and says so", async () => {
    const tenant = tenantOf("pruned");
    const project = await projectOf(tenant);
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.stop();
    const ledger = await ledgerOf(tenant);
    await ledger.append([ledgerEntry("ghost", "e-ghost")]);
    // Another tenant's entries in the same store, which a prune of this one leaves.
    const other = await ledgerOf(tenantOf("left"));
    await other.append([ledgerEntry("p-left", "e-left")]);
    await other.fence.set({ state: "forgotten", tenant: "left", since: old });
    const pruned = await cli(["forget-ledger", "prune", ...config, "--tenant", tenant], fixture);
    expect(besidesLogs(pruned.stderr)).toBe("");
    expect(pruned.code).toBe(EXIT_OK);
    expect(pruned.stdout).toBe(
      `${tenant}: removed 0 entries before ${old}; kept from then on those older than keepFor its database has not applied: an app of the tenant applies them when it starts\n`,
    );
    expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual(["e-ghost"]);
    expect(await other.read({ limit: 10 })).toHaveLength(1);
  });

  it("records each prune in the access log as --actor, with how many entries it removed", async () => {
    const tenant = tenantOf("audited");
    const ledger = await ledgerOf(tenant);
    await ledger.append([ledgerEntry("p-1", "e-1"), ledgerEntry("p-2", "e-2")]);
    // Forgotten, so its database is never opened, and its entries go past keepFor.
    await ledger.fence.set({ state: "forgotten", tenant, since: old });
    const pruned = await cli(
      ["forget-ledger", "prune", ...config, "--tenant", tenant, "--actor", "ops-1"],
      fixture,
    );
    expect(pruned.code).toBe(EXIT_OK);
    expect(pruned.stdout).toMatch(new RegExp(`^${tenant}: removed 2 entries before \\S+Z$`, "m"));
    expect(logged(pruned.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({
        operation: "pruneForgetLedger",
        actor: "ops-1",
        persons: [],
        personCount: 0,
        outcome: "ok",
        detail: { before: expect.any(String), entries: 2, named: true, former: false },
      }),
    ]);
  });

  it("fails, pruning and listing nothing, on a database that recorded a category the app neither declares nor retires or holds events of a type it has no module for", async () => {
    // Newer code recorded `invoices`, which this code neither declares nor retires.
    const ahead = tenantOf("ahead");
    const newer = await createApp({
      ...(await loadProject({
        root: fixture,
        configPath: "prune-ledger.config.ts",
        registryPath: ".bounda/invoicing-registry.ts",
        tenant: ahead,
        logger: silentLogger,
      })),
      logger: silentLogger,
    });
    const commands = newer.commands as unknown as Record<
      string,
      (payload: { memberId: string; taxId: string }) => Promise<unknown>
    >;
    await commands.join?.({ memberId: "m-1", taxId: "ES-12345678Z" });
    await newer.stop();
    // An event of `member` that no module of the aggregate names, as one whose module was dropped.
    const orphan = tenantOf("orphan");
    const project = await projectOf(orphan);
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.stop();
    const storage = await (project.config.storage as Adapter).createStorage();
    await storage.eventStore.append({
      aggregateType: "member",
      aggregateId: "m-2",
      expectedVersion: 0,
      events: [
        pendingEvent({ aggregateType: "member", aggregateId: "m-2", version: 1, type: "left" }),
      ],
    });
    await storage.close();

    for (const [tenant, args, refusal] of [
      [
        ahead,
        [...config, "--error-text"],
        'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "invoices"',
      ],
      [
        orphan,
        [...config, "--error-text"],
        'The store holds events this code does not account for:\n- member.left: no module of the aggregate "member" names it',
      ],
    ] as const) {
      // Older than keepFor, so the prune opens the database to tell whether it applied it.
      const ledger = await ledgerOf(tenant);
      await ledger.append([ledgerEntry("ghost", "e-ghost")]);
      try {
        const pruned = await cli(["forget-ledger", "prune", ...args, "--tenant", tenant], fixture);
        expect(pruned.code).toBe(EXIT_FAILURE);
        expect(pruned.stdout).toBe("");
        expect(besidesLogs(pruned.stderr)).toContain(`error: ${refusal}`);
        const all = await cli(["forget-ledger", "prune", "--all-tenants", ...args], fixture);
        expect(all.code).toBe(EXIT_FAILURE);
        expect(besidesLogs(all.stderr)).toContain(
          `error: ${tenant} could not be pruned: ${refusal}`,
        );
        const listed = await cli(
          ["forget-ledger", "stranded", ...args, "--tenant", tenant],
          fixture,
        );
        expect(listed.code).toBe(EXIT_FAILURE);
        expect(listed.stdout).toBe("");
        expect(besidesLogs(listed.stderr)).toContain(`error: ${refusal}`);
        expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual([
          "e-ghost",
        ]);
      } finally {
        await ledger.clear();
      }
    }
  });

  it("prunes every tenant the ledger holds through its own configuration, and goes on past one that fails", async () => {
    const [gone, unloadable, unkept, young] = [
      tenantOf("gone"),
      tenantOf("unloadable"),
      tenantOf("unkept"),
      tenantOf("young"),
    ];
    const goneLedger = await ledgerOf(gone);
    await goneLedger.append([ledgerEntry("p-1", "e-1")]);
    // Forgotten, so its database is never opened, and its entries go past keepFor.
    await goneLedger.fence.set({ state: "forgotten", tenant: gone, since: old });
    // In the same store, though no configuration loads for it.
    const unloadableLedger = await ledgerOf(gone, unloadable);
    await unloadableLedger.append([ledgerEntry("p-2", "e-2")]);
    // Nothing older than keepFor, so nothing to remove, and its database never opened.
    const youngLedger = await ledgerOf(young);
    await youngLedger.append([
      { ...ledgerEntry("p-4", "e-4"), forgottenAt: new Date().toISOString() },
    ]);
    // Loaded, and refused.
    const unkeptLedger = await ledgerOf(gone, unkept);
    await unkeptLedger.append([ledgerEntry("p-3", "e-3")]);

    const pruned = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(pruned.code).toBe(EXIT_FAILURE);
    expect(pruned.stdout).toMatch(new RegExp(`^${gone}: removed 1 entry before \\S+Z$`, "m"));
    expect(besidesLogs(pruned.stderr)).toMatch(
      new RegExp(
        `^error: the stores ${unloadable}'s configuration names could not be listed: Error\\nerror: ${unkept} could not be pruned: Pruning the forget ledger needs runtime\\.personalData\\.forgetLedger\\.keepFor: without it, entries are kept until their tenant is forgotten\\nerror: ${unloadable} could not be pruned: ${unloadable} has no database\\n2 tenant\\(s\\) not pruned or listed: run again once what failed is fixed\\n$`,
      ),
    );
    expect(await goneLedger.read({ limit: 10 })).toEqual([]);
    expect(await unloadableLedger.read({ limit: 10 })).toHaveLength(1);

    // Once what failed is gone, every tenant is pruned; once none holds an entry, it says so.
    await unloadableLedger.clear();
    await unkeptLedger.clear();
    const again = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(besidesLogs(again.stderr)).toBe("");
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).not.toContain(gone);
    expect(again.stdout).toMatch(
      new RegExp(`^${young}: removed \\d+ entr(?:y|ies) before \\S+Z$`, "m"),
    );
    expect(await youngLedger.read({ limit: 10 })).toHaveLength(1);
    for (const tenant of (await goneLedger.tenants?.()) ?? []) {
      await (await ledgerOf(gone, tenant)).clear();
    }
    const none = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(none.code).toBe(EXIT_OK);
    expect(none.stdout).toBe("the forget ledgers hold no tenant's entries\n");
  });

  it("prunes a tenant's entries in a store its configuration no longer names, and fails while it keeps there what no app reads", async () => {
    const tenant = tenantOf("moved");
    const project = await projectOf(tenant);
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.stop();
    // Left in the store the tenant's configuration named before its ledger moved: a forgetting its
    // database lacks, of a member who still holds a key, which the ledger it names now does not
    // hold.
    const left = await ledgerOf(tenantOf("holder"), tenant);
    await left.append([ledgerEntry("m-1", "e-lost")]);
    // Forgotten, so the store is listed, and the holder's own entries go past keepFor.
    const holder = await ledgerOf(tenantOf("holder"));
    await holder.fence.set({ state: "forgotten", tenant: "holder", since: old });

    const pruned = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(pruned.code).toBe(EXIT_FAILURE);
    expect(pruned.stdout).toContain(
      `${tenant}: removed 0 entries before ${old} from a store its configuration no longer names; kept from then on those older than keepFor its database has not applied\n`,
    );
    expect(besidesLogs(pruned.stderr)).toContain(
      `error: ${tenant}'s database has not applied entries that no app of the tenant reads: list them with bounda forget-ledger stranded --tenant ${tenant}, and apply them again with bounda forget-ledger apply\n`,
    );
    expect(besidesLogs(pruned.stderr)).toMatch(
      /1 tenant\(s\) hold entries no app reads: apply them again with bounda forget-ledger apply\n$/,
    );
    expect(besidesLogs(pruned.stderr)).not.toContain("not pruned or listed");

    // Copied into the ledger it names, where its reconciliation reads it, an app applies it there.
    const named = await (await projectOf(tenant)).config.runtime?.personalData?.forgetLedger;
    if (named?.store.kind !== "bounda-adapter")
      throw new Error("the fixture's ledgers are adapters");
    await (await named.store.createForgetLedger({ tenant })).append([ledgerEntry("m-1", "e-lost")]);
    const kept = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(kept.stdout).toContain(
      `${tenant}: removed 0 entries before ${old} from a store its configuration no longer names; kept from then on those older than keepFor its database has not applied: an app of the tenant applies them when it starts, from the ledger its configuration names\n`,
    );
    expect(besidesLogs(kept.stderr)).not.toContain(tenant);

    // An intention nothing applies, of a person who holds no key, goes from both.
    await left.clear();
    await left.append([{ ...ledgerEntry("ghost", "e-ghost"), committed: false }]);
    const again = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(again.stdout).toMatch(
      new RegExp(
        `^${tenant}: removed \\d+ entr(?:y|ies) before \\S+Z from a store its configuration no longer names$`,
        "m",
      ),
    );
    expect(await left.read({ limit: 10 })).toEqual([]);
  });

  it("lists the entries no app of a tenant applies, applies them again once, and the prune then removes them", async () => {
    const tenant = tenantOf("moved");
    const app = await createApp({ ...(await projectOf(tenant)), logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.stop();
    const left = await ledgerOf("default", tenant);
    const lost = ledgerEntry("m-1", "e-lost");
    await left.append([lost]);
    const tenantArgs = [...config, "--tenant", tenant];

    const listed = await cli(["forget-ledger", "stranded", ...tenantArgs], fixture);
    expect(listed.code).toBe(EXIT_OK);
    expect(listed.stdout).toBe(`${JSON.stringify({ tenant, ...lost })}\n`);
    expect(besidesLogs(listed.stderr)).toBe(`1 entry of ${tenant} no app applies\n`);

    const directory = await mkdtemp(join(tmpdir(), "bounda-stranded-"));
    try {
      const file = join(directory, "stranded.jsonl");
      await writeFile(file, listed.stdout);
      const applied = await cli(
        ["forget-ledger", "apply", "--from", file, "--actor", "ops-ana", ...tenantArgs],
        fixture,
      );
      expect(besidesLogs(applied.stderr)).toBe("");
      expect(applied.code).toBe(EXIT_OK);
      expect(applied.stdout).toBe(
        "applied again: the forgetting e-lost of m-1\napplied again 1 of 1 listed; 0 held already, 0 left to the reconciliation, 0 refused as applying nothing\n",
      );
      expect(logged(applied.stderr, "info", "personal data forgotten")).toEqual([
        expect.objectContaining({ personId: "m-1", actor: "ops-ana" }),
      ]);
      expect(logged(applied.stderr, "info", "personal data accessed")).toEqual([
        expect.objectContaining({
          operation: "applyAgain",
          actor: "ops-ana",
          persons: [],
          personCount: 1,
          outcome: "ok",
          detail: expect.objectContaining({ entries: 1, forgettings: 1, held: 0 }),
        }),
      ]);
      // In the ledger the configuration names, the record of its application, made now, which a
      // copy taken before reads: the stream copies nothing older than keepFor.
      const named = await (await ledgerOf(tenant)).read({ limit: 10 });
      expect(named).toEqual([
        expect.objectContaining({
          personId: "m-1",
          appliedAgain: { eventId: "e-lost", forgottenAt: old, committed: true },
        }),
      ]);
      expect(Date.parse(named[0]?.forgottenAt ?? "")).toBeGreaterThan(Date.parse(old));

      const again = await cli(["forget-ledger", "apply", "--from", file, ...tenantArgs], fixture);
      expect(again.code).toBe(EXIT_OK);
      expect(again.stdout).toBe(
        "held already: the forgetting e-lost of m-1\napplied again 0 of 1 listed; 1 held already, 0 left to the reconciliation, 0 refused as applying nothing\n",
      );
      expect(logged(again.stderr, "info", "personal data accessed")).toEqual([
        expect.objectContaining({
          operation: "applyAgain",
          actor: null,
          personCount: 0,
          detail: expect.objectContaining({ entries: 1, forgettings: 0, held: 1 }),
        }),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const none = await cli(["forget-ledger", "stranded", ...tenantArgs], fixture);
    expect(none.stdout).toBe("");
    expect(besidesLogs(none.stderr)).toBe(`0 entries of ${tenant} no app applies\n`);
    const pruned = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
    expect(pruned.stdout).toMatch(
      new RegExp(
        `^${tenant}: removed \\d+ entr(?:y|ies) before \\S+Z from a store its configuration no longer names$`,
        "m",
      ),
    );
    expect(await left.read({ limit: 10 })).toEqual([]);
  });

  it("lists, and applies again from what it printed, a lift a copy carried of it names read committed", async () => {
    const tenant = tenantOf("moved");
    const app = await createApp({ ...(await projectOf(tenant)), logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    const {
      eventIds: [restriction = ""],
    } = await app.restrict("m-1", { ground: "legal-claims" });
    await app.stop();
    // Carried while it waited, in a store the configuration no longer names, the lift itself gone.
    const left = await ledgerOf("default", tenant);
    await left.append([
      {
        ...ledgerEntry("m-1", "e-copy"),
        committed: false,
        appliedAgain: { eventId: "e-lift", forgottenAt: old, committed: true },
        restriction: {
          type: "ProcessingRestrictionLifted",
          payload: {
            personId: "m-1",
            grounds: ["legal-claims"],
            categories: null,
            lifts: [{ by: restriction, ground: "legal-claims", category: null }],
            restrictions: [],
          },
        },
      },
    ]);
    const tenantArgs = [...config, "--tenant", tenant];

    const listed = await cli(["forget-ledger", "stranded", ...tenantArgs], fixture);
    expect(besidesLogs(listed.stderr)).toBe(`1 entry of ${tenant} no app applies\n`);
    const directory = await mkdtemp(join(tmpdir(), "bounda-stranded-"));
    try {
      const file = join(directory, "stranded.jsonl");
      await writeFile(file, listed.stdout);
      const applied = await cli(["forget-ledger", "apply", "--from", file, ...tenantArgs], fixture);
      expect(besidesLogs(applied.stderr)).toBe("");
      expect(applied.stdout).toBe(
        "applied again: the restriction e-lift of m-1\napplied again 1 of 1 listed; 0 held already, 0 left to the reconciliation, 0 refused as applying nothing\n",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const after = await createApp({ ...(await projectOf(tenant)), logger: silentLogger });
    try {
      expect(
        (await after.events.read({ limit: 100 }))
          .filter(
            ({ aggregateId, type }) =>
              aggregateId === "m-1" && type.startsWith("ProcessingRestrict"),
          )
          .map(({ id, type }) => [id, type]),
      ).toEqual([
        [restriction, "ProcessingRestricted"],
        ["e-lift", "ProcessingRestrictionLifted"],
      ]);
    } finally {
      await after.stop();
    }
  });

  it("lists no stranded entry for an error text it does not know or a registry it cannot find, and names a tenant it cannot reach, which it prunes nowhere twice", async () => {
    const tenant = tenantOf("moved");
    const tenantArgs = [...config, "--tenant", tenant];
    try {
      process.env.BOUNDA_ERROR_TEXT = "loud";
      const refused = await cli(["forget-ledger", "stranded", ...tenantArgs], fixture);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toBe(
        'error: BOUNDA_ERROR_TEXT must be "omit" or "include", not "loud"\n',
      );
    } finally {
      delete process.env.BOUNDA_ERROR_TEXT;
    }
    const missing = await cli(
      ["forget-ledger", "stranded", ...tenantArgs, "--registry", "missing.ts"],
      fixture,
    );
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(missing.stderr)).toMatch(/^error: Cannot find the registry/);

    // Held in the store the default tenant names and in the one the moved tenant names.
    const unloadable = tenantOf("unloadable");
    const held = [await ledgerOf("default", unloadable), await ledgerOf(tenant, unloadable)];
    for (const ledger of held) await ledger.append([ledgerEntry("p-9", "e-unloadable")]);
    await (await ledgerOf("default", tenant)).append([ledgerEntry("p-8", "e-moved")]);
    try {
      const listed = await cli(["forget-ledger", "stranded", ...tenantArgs], fixture);
      expect(listed.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(listed.stderr)).toContain(
        `error: the stores ${unloadable}'s configuration names could not be read for the tenant, and may hold more: Error\n`,
      );
      const pruned = await cli(["forget-ledger", "prune", "--all-tenants", ...config], fixture);
      expect(
        besidesLogs(pruned.stderr)
          .split("\n")
          .filter(
            (row) =>
              row === `error: ${unloadable} could not be pruned: ${unloadable} has no database`,
          ),
      ).toHaveLength(1);
    } finally {
      for (const ledger of held) await ledger.clear();
      await (await ledgerOf("default", tenant)).clear();
    }
  });

  it("refuses to list stranded entries without a forget ledger", async () => {
    const refused = await cli(["forget-ledger", "stranded"], fixture);
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(refused.stderr)).toBe(
      "error: Listing stranded entries needs runtime.personalData.forgetLedger or formerForgetLedgers\n",
    );
  });

  it("describes the commands that list and apply stranded entries", async () => {
    const help = await cli(["forget-ledger", "--help"], fixture);
    // Wrapped as the terminal is wide.
    const text = help.stdout.replace(/\s+/g, " ");
    expect(text).toContain(
      "print, one JSON line each, the entries of the tenant that no app applies, for bounda forget-ledger apply --from",
    );
    expect(text).toContain(
      "apply again each entry listed, a forgetting, a change of restrictions, a redaction or a disclosure, as the reconciliation applies it",
    );
    const apply = await cli(["forget-ledger", "apply", "--help"], fixture);
    expect(apply.stdout.replace(/\s+/g, " ")).toContain(
      "--from <file> what bounda forget-ledger stranded printed",
    );
  });

  it("refuses a file that holds a line that is not a forget ledger's entry, applying nothing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-stranded-"));
    try {
      const file = join(directory, "stranded.jsonl");
      await writeFile(
        file,
        `${JSON.stringify({ tenant: "default", ...ledgerEntry("m-1", "e-1") })}\n\n{"personId":"m-1"}\n`,
      );
      const refused = await cli(["forget-ledger", "apply", "--from", file, ...config], fixture);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stdout).toBe("");
      expect(besidesLogs(refused.stderr)).toBe(
        `error: ${file}: line 3 is not a forget ledger's entry: it needs "personId", "eventId", "forgottenAt" as a time, "reason" and "categories", with "fingerprints" only as a list of strings, "actor" only as a string, "committed" only as false, "reached" only as a position and a generation, "appliedAgain" only as an "eventId" and a "forgottenAt", with "committed" only as true, "endedMoves" only as a list of moves, each with "acceptedAt" as a time, a "category" and "records" as a list of ids, "origins" only as a list, each with a "category", a "field" and "from" as a list of strings and nulls, "waitsForLift" only as true, and "outcome" only as "forgotten" and "retained", lists of strings\n`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("applies no line of a file that holds another tenant's, whose entry is not this database's", async () => {
    const tenant = tenantOf("isolated");
    const app = await createApp({ ...(await projectOf(tenant)), logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.stop();
    const directory = await mkdtemp(join(tmpdir(), "bounda-stranded-"));
    try {
      const file = join(directory, "stranded.jsonl");
      const other = tenantOf("other");
      await writeFile(
        file,
        [
          JSON.stringify({ tenant, ...ledgerEntry("m-1", "e-own") }),
          JSON.stringify({ tenant: other, ...ledgerEntry("m-1", "e-other") }),
          JSON.stringify({ tenant: other, ...ledgerEntry("m-1", "e-third") }),
        ].join("\n"),
      );
      const refused = await cli(
        ["forget-ledger", "apply", "--from", file, ...config, "--tenant", tenant],
        fixture,
      );
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stdout).toBe("");
      expect(besidesLogs(refused.stderr)).toBe(
        `error: ${file}: line(s) 2, 3 name another tenant than ${tenant}, the one the app serves: apply each tenant's list with its --tenant\n`,
      );
      const after = await createApp({ ...(await projectOf(tenant)), logger: silentLogger });
      try {
        expect(
          (await after.events.read({ limit: 100 })).filter(
            ({ type }) => type === "PersonalDataForgotten",
          ),
        ).toEqual([]);
      } finally {
        await after.stop();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prunes a tenant's ledger as the one its configuration names, though the configuration defines it anew", async () => {
    const defined = ["--config", "prune-ledger-defined.config.ts"];
    const tenant = tenantOf("defined");
    const loaded = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "prune-ledger-defined.config.ts",
      tenant,
      logger: silentLogger,
    });
    const store = loaded.config.runtime?.personalData?.forgetLedger?.store;
    if (store?.kind !== "bounda-forget-ledger") throw new Error("the fixture defines its ledger");
    const ledger = await store.create({ env: {}, tenant });
    await ledger.append([ledgerEntry("p-1", "e-1")]);
    await ledger.fence.set({ state: "forgotten", tenant, since: old });
    const pruned = await cli(
      ["forget-ledger", "prune", "--all-tenants", ...defined, "--tenant", tenant],
      fixture,
    );
    expect(besidesLogs(pruned.stderr)).toBe("");
    expect(pruned.stdout).toMatch(
      new RegExp(`^${tenant}: removed \\d+ entr(?:y|ies) before \\S+Z$`, "m"),
    );
  });

  it("visits a store the configuration defines anew for every tenant once, pruning there every tenant it holds", async () => {
    const defined = ["--config", "prune-ledger-defined.config.ts"];
    const tenants = [tenantOf("one"), tenantOf("two"), tenantOf("three")];
    for (const tenant of tenants) {
      const loaded = await loadProject<typeof fixtureRegistry>({
        root: fixture,
        configPath: "prune-ledger-defined.config.ts",
        tenant,
        logger: silentLogger,
      });
      const store = loaded.config.runtime?.personalData?.forgetLedger?.store;
      if (store?.kind !== "bounda-forget-ledger") throw new Error("the fixture defines its ledger");
      const ledger = await store.create({ env: {}, tenant });
      await ledger.append([ledgerEntry("p-1", `e-${tenant}`)]);
      await ledger.fence.set({ state: "forgotten", tenant, since: old });
    }
    const opens = (globalThis as { boundaDefinedLedgerOpens?: string[] }).boundaDefinedLedgerOpens;
    if (opens === undefined) throw new Error("the fixture counts what it opens");
    opens.length = 0;
    const [first] = tenants as [string, ...string[]];
    const pruned = await cli(
      ["forget-ledger", "prune", "--all-tenants", ...defined, "--tenant", first],
      fixture,
    );
    expect(besidesLogs(pruned.stderr)).toBe("");
    expect(pruned.code).toBe(EXIT_OK);
    const lines = pruned.stdout.trimEnd().split("\n");
    // One line per tenant the store holds, each tenant once, as one store.
    expect(new Set(lines.map((row) => row.split(":")[0])).size).toBe(lines.length);
    for (const tenant of tenants) {
      expect(lines.filter((row) => row.startsWith(`${tenant}:`))).toEqual([
        expect.stringMatching(new RegExp(`^${tenant}: removed \\d+ entr(?:y|ies) before \\S+Z$`)),
      ]);
      // Once to tell which store it is, once to prune it there.
      expect(opens.filter((each) => each === tenant)).toHaveLength(2);
    }
  });

  it("prunes with the project's registry, and refuses without one", async () => {
    const tenant = tenantOf("unregistered");
    await (await ledgerOf(tenant)).append([ledgerEntry("ghost", "e-ghost")]);
    const missing = await cli(
      ["forget-ledger", "prune", ...config, "--tenant", tenant, "--registry", "missing.ts"],
      fixture,
    );
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(missing.stderr)).toMatch(/^error: Cannot find the registry/);
    expect(await (await ledgerOf(tenant)).read({ limit: 10 })).toHaveLength(1);
  });

  it("prunes the tenants of every ledger's store the configuration names, those its tenants export names included", async () => {
    const ledgers = ["--config", "prune-ledgers.config.ts"];
    const [a, b, unlistable] = [tenantOf("a"), tenantOf("b"), tenantOf("unlistable")];
    const ownLedgerOf = async (tenant: string): Promise<ForgetLedger> => {
      const loaded = await loadProject<typeof fixtureRegistry>({
        root: fixture,
        configPath: "prune-ledgers.config.ts",
        tenant,
        logger: silentLogger,
      });
      const store = loaded.config.runtime?.personalData?.forgetLedger?.store;
      if (store?.kind !== "bounda-adapter") throw new Error("the fixture's ledgers are adapters");
      return store.createForgetLedger({ tenant });
    };
    for (const tenant of [a, b]) {
      const ledger = await ownLedgerOf(tenant);
      await ledger.append([ledgerEntry(`p-${tenant}`, `e-${tenant}`)]);
      // Forgotten, so its database is never opened, and its entries go past keepFor.
      await ledger.fence.set({ state: "forgotten", tenant, since: old });
    }
    // Each ledger is a store of its own, which only the tenants export reaches.
    const unnamed = await cli(["forget-ledger", "prune", "--all-tenants", ...ledgers], fixture);
    expect(besidesLogs(unnamed.stderr)).toBe("");
    expect(unnamed.stdout).toBe("the forget ledgers hold no tenant's entries\n");

    process.env.PRUNE_TENANTS = [a, b, unlistable].join(",");
    try {
      const pruned = await cli(["forget-ledger", "prune", "--all-tenants", ...ledgers], fixture);
      expect(pruned.code).toBe(EXIT_FAILURE);
      expect(pruned.stdout).toMatch(
        new RegExp(`^${a}: removed \\d+ entr(?:y|ies) before \\S+Z$`, "m"),
      );
      expect(pruned.stdout).toMatch(
        new RegExp(`^${b}: removed \\d+ entr(?:y|ies) before \\S+Z$`, "m"),
      );
      // Each in its own store alone, which holds no other's entries.
      expect(pruned.stdout).not.toContain("no longer names");
      expect(besidesLogs(pruned.stderr)).toBe(
        `error: the stores ${unlistable}'s configuration names could not be listed: The forget ledger cannot list its tenants: give it tenants(), or prune each tenant by name\n1 tenant(s) not pruned or listed: run again once what failed is fixed\n`,
      );
      for (const tenant of [a, b])
        expect(await (await ownLedgerOf(tenant)).read({ limit: 10 })).toEqual([]);

      // A tenant only it names that cannot be listed is not pruned, though no ledger holds entries.
      process.env.PRUNE_TENANTS = unlistable;
      const unlisted = await cli(["forget-ledger", "prune", "--all-tenants", ...ledgers], fixture);
      expect(unlisted.code).toBe(EXIT_FAILURE);
      expect(unlisted.stdout).toBe("");
      expect(besidesLogs(unlisted.stderr)).toBe(
        `error: the stores ${unlistable}'s configuration names could not be listed: The forget ledger cannot list its tenants: give it tenants(), or prune each tenant by name\n1 tenant(s) not pruned or listed: run again once what failed is fixed\n`,
      );

      process.env.PRUNE_TENANTS = [a, b].join(",");
      const again = await cli(["forget-ledger", "prune", "--all-tenants", ...ledgers], fixture);
      expect(besidesLogs(again.stderr)).toBe("");
      expect(again.code).toBe(EXIT_OK);
      expect(again.stdout).toBe("the forget ledgers hold no tenant's entries\n");
    } finally {
      delete process.env.PRUNE_TENANTS;
    }
  });

  it("names a tenant listed whose configuration then fails to load", async () => {
    const once = tenantOf("once");
    const loaded = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "prune-ledgers.config.ts",
      tenant: `holder-${once}`,
      logger: silentLogger,
    });
    const store = loaded.config.runtime?.personalData?.forgetLedger?.store;
    if (store?.kind !== "bounda-adapter") throw new Error("the fixture's ledgers are adapters");
    // In the store of another tenant, which only the tenants export names.
    await (await store.createForgetLedger({ tenant: once })).append([ledgerEntry("p-1", "e-1")]);
    process.env.PRUNE_TENANTS = `holder-${once}`;
    try {
      const pruned = await cli(
        ["forget-ledger", "prune", "--all-tenants", "--config", "prune-ledgers.config.ts"],
        fixture,
      );
      expect(pruned.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(pruned.stderr)).toBe(
        `error: ${once} could not be pruned: ${once} is gone\n1 tenant(s) not pruned or listed: run again once what failed is fixed\n`,
      );
    } finally {
      delete process.env.PRUNE_TENANTS;
    }
  });

  it("refuses a tenants export that names no tenants, for --all-tenants alone", async () => {
    const unlisted = ["--config", "prune-ledgers-unlisted.config.ts"];
    const all = await cli(["forget-ledger", "prune", "--all-tenants", ...unlisted], fixture);
    expect(all.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(all.stderr)).toMatch(
      /^error: \S+prune-ledgers-unlisted\.config\.ts must export tenants as a list of tenant names, or a function that resolves to one\n$/,
    );
    const one = await cli(["forget-ledger", "prune", ...unlisted], fixture);
    expect(besidesLogs(one.stderr)).toBe("");
    expect(one.code).toBe(EXIT_OK);
  });

  it("says why it prunes nothing for a project without a forget ledger, or a ledger without entries", async () => {
    const plain = await cli(["forget-ledger", "prune"], fixture);
    expect(plain.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(plain.stderr)).toBe(
      "error: Pruning the forget ledger needs runtime.personalData.forgetLedger\n",
    );
    const all = await cli(["forget-ledger", "prune", "--all-tenants"], fixture);
    expect(besidesLogs(all.stderr)).toBe(
      "error: Pruning the forget ledger needs runtime.personalData.forgetLedger\n",
    );
    const missing = await cli(["forget-ledger", "prune", "--config", "missing.config.ts"], fixture);
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(missing.stderr)).toMatch(/^error: Cannot find the configuration/);
    process.env.BOUNDA_ERROR_TEXT = "loud";
    try {
      const loud = await cli(["forget-ledger", "prune", ...config], fixture);
      expect(loud.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(loud.stderr)).toBe(
        'error: BOUNDA_ERROR_TEXT must be "omit" or "include", not "loud"\n',
      );
    } finally {
      delete process.env.BOUNDA_ERROR_TEXT;
    }
  });

  it("documents itself in its help", async () => {
    const help = (await cli(["forget-ledger", "prune", "--help"], fixture)).stdout.replace(
      /\s+/g,
      " ",
    );
    for (const text of [
      "prune a SQL forget ledger past keepFor with no app of the tenant running, keeping what the tenant's database has not applied yet",
      "--all-tenants",
      "every tenant whose entries a ledger's store the configuration names holds, each through its own configuration, in every store that holds them",
      "--tenant <name>",
      "--error-text",
    ]) {
      expect(help).toContain(text);
    }
  });
});

describe("a command that only looks", () => {
  it("writes nothing in the app's stores, run with code that is not deployed", async () => {
    const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
    const tenant = `looked-at-${Date.now()}`;
    const deployed = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "tenants.config.ts",
      tenant,
      logger: silentLogger,
    });
    const storage = deployed.config.storage as Adapter;
    const app = await createApp({ ...deployed, logger: silentLogger });
    await app.commands.join({ memberId: "m-1", name: "Ana" });
    await app.runUntilIdle();
    await app.stop();
    const before = await storage.inspect();
    const newer = ["--config", "tenants.config.ts", "--registry", ".bounda/failing-registry.ts"];
    const ran: unknown[] = [];
    for (const command of [
      ["status"],
      ["dead-letters", "list"],
      ["reproduce", "nope"],
      ["recipients"],
      ["recipients", "m-1"],
      ["personal-data", "export", "m-1"],
      ["personal-data", "changes"],
      ["samples", "capture", "--output", "no-such-folder/samples.json"],
      ["forgotten", "--since", "0"],
    ]) {
      const { code, stderr } = await cli([...command, ...newer, "--tenant", tenant], fixture);
      ran.push([command.join(" "), code]);
      expect(await storage.inspect(), `${command.join(" ")}\n${stderr}`).toEqual(before);
    }
    await cli(["export-tenant", tenant, ...newer], fixture);
    expect(await storage.inspect()).toEqual(before);
    expect(ran).toEqual([
      ["status", EXIT_OK],
      ["dead-letters list", EXIT_OK],
      ["reproduce nope", EXIT_FAILURE],
      ["recipients", EXIT_OK],
      ["recipients m-1", EXIT_OK],
      ["personal-data export m-1", EXIT_OK],
      ["personal-data changes", EXIT_OK],
      ["samples capture --output no-such-folder/samples.json", EXIT_FAILURE],
      ["forgotten --since 0", EXIT_OK],
    ]);
  });
});

describe("bounda status", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
  const failing = ["--registry", ".bounda/failing-registry.ts"];

  const fail = async (): Promise<void> => {
    const project = await loadProject<typeof failingRegistry>({
      root: fixture,
      registryPath: ".bounda/failing-registry.ts",
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.increment({ counterId: `c-${Date.now()}` });
    await app.runUntilIdle({ maxPasses: 2 });
    await app.stop();
  };

  it("prints every subscriber's lag and last failure without its text, and the background jobs", async () => {
    await fail();
    const result = await cli(["status", ...failing], fixture);
    expect(result.code).toBe(EXIT_OK);
    expect(besidesLogs(result.stderr)).toBe("");
    expect(result.stdout).not.toContain("ana@example.com");
    const lines = result.stdout.split("\n");
    expect(lines.slice(0, 3)).toEqual(["tables", "  no tables to version", expect.any(String)]);
    expect(lines[2]).toMatch(/^restores found while running: \d+$/);
    expect(result.stdout).toMatch(/^ {2}projection:failingTotals {2}at \d+, \d+ behind$/m);
    expect(result.stdout).toMatch(
      /^ {4}failing: Error on Incremented at \d+, \d+ attempts? since \S+$/m,
    );
    // The fixture's other registry marks personal data, and the store is shared by the tests.
    const background = lines.slice(
      lines.findIndex((line) => line.startsWith("personal data backfill: ")),
    );
    expect(background[0]).toMatch(
      /^personal data backfill: (no personal data marked|sealed through position \d+, caught up)$/,
    );
    expect(background.slice(1).filter((line) => line !== "")).toEqual([
      // In memory, with the storage's own: memory() brings one to an app that marks personal data.
      expect.stringMatching(/^forget ledger: reconciled, applied through .+, last run \S+$/),
      expect.stringMatching(
        /^tenant: (no keys: no personal data marked|default, key \S+, wrapped under master key ephemeral-\S+)$/,
      ),
      expect.stringMatching(/^key rotation: (not configured|under \S+, every key wrapped .*)$/),
      "retention: not configured",
      // The fixture's database holds a letter another test may have resolved.
      expect.stringMatching(
        /^dead letter retention: 30d, next purge (when a letter is resolved|\d{4}-)/,
      ),
      "subscriber failure retention: 30d, next purge when a failure is resolved",
      "recipients: no port sends personal data",
    ]);
    expect(logged(result.stderr, "info", "personal data accessed")).toEqual([]);
  });

  it("prints the text of each failure with --error-text, through a call the access log records", async () => {
    await fail();
    const result = await cli(
      ["status", ...failing, "--error-text", "--actor", "operator-1"],
      fixture,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(result.stdout).toMatch(/^ {4}cannot total ana@example\.com$/m);
    expect(logged(result.stderr, "info", "personal data accessed")).toEqual([
      expect.objectContaining({
        operation: "subscriberFailures.list",
        actor: "operator-1",
        outcome: "ok",
      }),
    ]);
  });

  it.each([
    ["include", [], true],
    ["omit", [], false],
    ["omit", ["--error-text"], true],
  ] as const)(
    "opens the texts of the failures as BOUNDA_ERROR_TEXT %s says, under %j",
    async (variable, flags, opened) => {
      await fail();
      try {
        process.env.BOUNDA_ERROR_TEXT = variable;
        const result = await cli(["status", ...failing, ...flags], fixture);
        expect(result.code).toBe(EXIT_OK);
        expect(result.stdout.includes("cannot total ana@example.com")).toBe(opened);
        expect(logged(result.stderr, "info", "personal data accessed")).toHaveLength(
          opened ? 1 : 0,
        );
      } finally {
        delete process.env.BOUNDA_ERROR_TEXT;
      }
    },
  );

  it("prints the status as JSON with --json, with the texts only when asked for", async () => {
    await fail();
    const quiet = await cli(["status", ...failing, "--json"], fixture);
    expect(quiet.code).toBe(EXIT_OK);
    const status = JSON.parse(quiet.stdout);
    expect(status).toMatchObject({ schema: [], forgetLedger: { reconciled: true } });
    expect(status.subscriberFailures).toContainEqual(
      expect.objectContaining({ subscriber: "projection:failingTotals", errorName: "Error" }),
    );
    expect(quiet.stdout).not.toContain("ana@example.com");
    const told = await cli(["status", ...failing, "--json", "--error-text"], fixture);
    expect(JSON.parse(told.stdout).subscriberFailures).toContainEqual(
      expect.objectContaining({ errorMessage: "cannot total ana@example.com" }),
    );
  });

  it("prints what it read, says which part it could not, and exits 2 so a check alerts", async () => {
    const unreadable = ["--config", "unreadable.config.ts"];
    const text = await cli(["status", ...unreadable], fixture);
    expect(text.code).toBe(EXIT_FAILURE);
    expect(text.stdout).toMatch(/^restores found while running: \d+$/m);
    expect(text.stdout).toContain("  last failures: its store could not be read, see the logs\n");
    expect(text.stdout).toContain(
      "subscriber failure retention: 30d, its store could not be read, see the logs\n",
    );
    expect(text.stdout).toContain("recipients: its store could not be read, see the logs\n");
    expect(besidesLogs(text.stderr)).toBe(
      "error: could not read subscriberFailures, subscriberFailureRetention, recipients; see the logs\n",
    );
    expect(logged(text.stderr, "error", "a part of the status could not be read")).toEqual([
      expect.objectContaining({ part: "subscriberFailures" }),
      expect.objectContaining({ part: "recipients" }),
    ]);
    const json = await cli(["status", ...unreadable, "--json"], fixture);
    expect(json.code).toBe(EXIT_FAILURE);
    expect(JSON.parse(json.stdout)).toMatchObject({
      subscriberFailures: { unreadable: true },
      recipients: { unreadable: true },
      restoresFound: expect.any(Number),
    });
    const opened = await cli(["status", ...unreadable, "--json", "--error-text"], fixture);
    expect(opened.code).toBe(EXIT_FAILURE);
    expect(JSON.parse(opened.stdout).subscriberFailures).toEqual({ unreadable: true });
    expect(besidesLogs(opened.stderr)).toBe(
      "error: could not read subscriberFailures, subscriberFailureRetention, recipients; see the logs\n",
    );
    expect(logged(opened.stderr, "info", "personal data accessed")).toEqual([]);
    const recipients = await cli(["recipients", ...unreadable], fixture);
    expect(recipients.code).toBe(EXIT_FAILURE);
    expect(recipients.stdout).toBe("");
    expect(besidesLogs(recipients.stderr)).toBe("error: could not read recipients; see the logs\n");
  });

  it("prints the rest while the forget ledger is down, and exits 2", async () => {
    const result = await cli(["status", "--config", "ledger-down.config.ts"], fixture);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.stdout).toMatch(/^restores found while running: \d+$/m);
    expect(besidesLogs(result.stderr)).toBe("error: could not read forgetLedger; see the logs\n");
  });

  it("prints the status without the failures' text it could not open, and exits 2", async () => {
    await fail();
    try {
      process.env.BOUNDA_TEST_ACCESS_LOG_DOWN = "1";
      const result = await cli(
        ["status", "--registry", ".bounda/unopenable-registry.ts", "--error-text"],
        fixture,
      );
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.stdout).toMatch(/^ {4}failing: Error on Incremented at \d+/m);
      expect(result.stdout).not.toContain("cannot total");
      expect(besidesLogs(result.stderr)).toBe(
        "error: the access log is down\nerror: could not read the failures' text; see the logs\n",
      );
    } finally {
      delete process.env.BOUNDA_TEST_ACCESS_LOG_DOWN;
    }
  });

  it("documents its options in its help", async () => {
    const help = await cli(["status", "--help"], fixture);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "print the version of the tables, every subscriber's lag and last failure, and how the backfill, forget ledger, key rotation and retention stand",
    );
    for (const option of ["--json", "--error-text", "--actor <id>", "--registry <file>"]) {
      expect(help.stdout).toContain(option);
    }
  });
});

describe("bounda forget-tenant and bounda tenant-key", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
  // A store of its own for each tenant, so forgetting one leaves the other tests' alone.
  const tenantOf = (name: string): string => `${name}-${Date.now()}`;
  const config = ["--config", "tenants.config.ts"];

  const joinMember = async (tenant: string, memberId: string): Promise<void> => {
    const project = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "tenants.config.ts",
      tenant,
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.commands.join({ memberId, name: "Ana" });
    await app.stop();
  };

  it("hands a tenant back as JSON Lines, checks the file whole, then forgets the tenant", async () => {
    const tenant = tenantOf("handed-back");
    await joinMember(tenant, "m-1");
    await joinMember(tenant, "m-2");
    const other = await cli(
      ["export-tenant", "someone-else", ...config, "--tenant", tenant],
      fixture,
    );
    expect(other.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(other.stderr)).toBe(
      "error: exportTenant names tenant someone-else, and the app serves another\n",
    );
    const open = await cli(["export-tenant", tenant, ...config], fixture);
    expect(open.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(open.stderr)).toBe(
      `error: Tenant ${tenant} is not frozen in every store: freeze it with freezeTenant, then export it\n`,
    );
    const frozen = await cli(
      ["freeze-tenant", tenant, ...config, "--actor", "operator-1"],
      fixture,
    );
    expect(frozen.code).toBe(EXIT_OK);
    expect(frozen.stdout).toMatch(
      new RegExp(
        `^froze tenant ${tenant} at \\S+: no write of it lands until bounda unfreeze-tenant ${tenant}; bounda export-tenant hands it back as one cut\n$`,
      ),
    );
    const status = await cli(["status", ...config, "--tenant", tenant], fixture);
    expect(status.stdout).toMatch(
      /^frozen tenant: since \S+, every store; no write lands until bounda unfreeze-tenant$/m,
    );
    const refusedWrite = await joinMember(tenant, "m-3").catch((error: unknown) => error);
    expect(refusedWrite).toMatchObject({ code: "TENANT_FROZEN", tenant });

    const printed = await cli(
      ["export-tenant", tenant, ...config, "--actor", "operator-1"],
      fixture,
    );
    expect(printed.code).toBe(EXIT_OK);
    const lines = printed.stdout
      .trimEnd()
      .split("\n")
      .map((text) => JSON.parse(text));
    expect(lines[0]).toMatchObject({ kind: "header", header: { tenant } });
    expect(lines.flatMap((part) => (part.kind === "person" ? [part.person.personId] : []))).toEqual(
      ["m-1", "m-2"],
    );
    expect(lines.at(-1)).toMatchObject({ kind: "end", counts: { persons: 2 } });
    expect(besidesLogs(printed.stderr)).toMatch(
      new RegExp(
        `^exported tenant ${tenant} to standard output: 2 persons, 0 recipients, 0 recipients of forgotten persons, \\d+ events, 0 scheduled commands, 0 dead letters, 0 subscriber failures, 0 remembered answers, \\d+ read model rows, 0 forget ledger entries; check it with bounda check-tenant-export before forgetting the tenant\n$`,
      ),
    );
    expect(
      logged(printed.stderr, "info", "personal data accessed").map(
        (fields) => fields as { operation: string; outcome: string; actor: string },
      ),
    ).toEqual([
      expect.objectContaining({
        operation: "exportTenant",
        outcome: "started",
        actor: "operator-1",
      }),
      expect.objectContaining({ operation: "exportTenant", outcome: "ok", actor: "operator-1" }),
    ]);

    const into = join(await mkdtemp(join(tmpdir(), "bounda-cli-tenant-")), "tenant.jsonl");
    temporary.push(dirname(into));
    const saved = await cli(["export-tenant", tenant, ...config, "--output", into], fixture);
    expect(saved).toMatchObject({ code: EXIT_OK, stdout: "" });
    expect(besidesLogs(saved.stderr)).toContain(`exported tenant ${tenant} to ${into}: 2 persons`);
    if (process.platform !== "win32") expect((await stat(into)).mode & 0o777).toBe(0o600);
    const checked = await cli(["check-tenant-export", into], fixture);
    expect(checked.code).toBe(EXIT_OK);
    expect(
      checked.stdout.startsWith(`${into} is a whole export of tenant ${tenant} up to position `),
    ).toBe(true);
    expect(checked.stdout).toContain(": 2 persons, ");
    // As the release before wrote it.
    const before = `${into}.v11`;
    const [first, ...rest] = (await readFile(into, "utf8")).split("\n");
    const header = JSON.parse(first ?? "");
    await writeFile(
      before,
      [JSON.stringify({ ...header, header: { ...header.header, version: 11 } }), ...rest].join(
        "\n",
      ),
    );
    const outdated = await cli(["check-tenant-export", before], fixture);
    expect(outdated).toMatchObject({ code: EXIT_FAILURE, stdout: "" });
    expect(outdated.stderr).toBe(
      "error: The tenant export is in format bounda.tenant-export version 11, not bounda.tenant-export version 12\n",
    );
    const cut = `${into}.cut`;
    await writeFile(cut, (await readFile(into, "utf8")).split("\n").slice(0, -2).join("\n"));
    const refused = await cli(["check-tenant-export", cut], fixture);
    expect(refused).toMatchObject({ code: EXIT_FAILURE, stdout: "" });
    expect(refused.stderr).toBe(
      "error: The tenant export ends before its end part: it is not whole\n",
    );
    const missing = await cli(["check-tenant-export", `${into}.missing`], fixture);
    expect(missing.code).toBe(EXIT_FAILURE);

    const unfrozen = await cli(["unfreeze-tenant", tenant, ...config], fixture);
    expect(unfrozen).toMatchObject({
      code: EXIT_OK,
      stdout: `unfroze tenant ${tenant}: it takes writes again\n`,
    });
    await joinMember(tenant, "m-3");
    expect((await cli(["forget-tenant", tenant, ...config, "--yes"], fixture)).code).toBe(EXIT_OK);
    const gone = await cli(["export-tenant", tenant, ...config], fixture);
    expect(gone.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(gone.stderr)).toMatch(/TenantForgottenError|forgotten/);
  });

  it("asks for --yes before it forgets a tenant", async () => {
    const tenant = tenantOf("unconfirmed");
    await joinMember(tenant, "m-1");
    const refused = await cli(["forget-tenant", tenant, ...config], fixture);
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(refused.stderr)).toBe(
      `error: forgetting tenant ${tenant} destroys its key: nothing personal of it opens again, in the database or in any backup, and the app serves nothing more. Run again with --yes to forget it\n`,
    );
    const status = await cli(["status", ...config, "--tenant", tenant, "--json"], fixture);
    expect(JSON.parse(status.stdout).tenant).toMatchObject({ tenant, forgottenAt: null });
  });

  it("forgets the tenant it names, which the app then serves no more, and no other", async () => {
    const tenant = tenantOf("forgotten");
    await joinMember(tenant, "m-1");
    const other = await cli(
      ["forget-tenant", "someone-else", ...config, "--tenant", tenant, "--yes"],
      fixture,
    );
    expect(other.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(other.stderr)).toBe(
      "error: forgetTenant names tenant someone-else, and the app serves another\n",
    );

    const forgotten = await cli(
      ["forget-tenant", tenant, ...config, "--yes", "--actor", "operator-1"],
      fixture,
    );
    expect(besidesLogs(forgotten.stderr)).toBe("");
    expect(forgotten.code).toBe(EXIT_OK);
    expect(forgotten.stdout).toMatch(
      new RegExp(
        `^forgot tenant ${tenant} at \\S+ \\(event \\S+\\); the app tells its recipients in the background\n$`,
      ),
    );
    const status = await cli(["status", ...config, "--tenant", tenant], fixture);
    expect(status.stdout).toMatch(new RegExp(`^tenant: ${tenant}, forgotten at \\S+$`, "m"));
    const again = await cli(["forget-tenant", tenant, ...config, "--yes"], fixture);
    expect(again.code).toBe(EXIT_OK);
    const exported = await cli(
      ["personal-data", "export", "m-1", ...config, "--tenant", tenant],
      fixture,
    );
    expect(exported.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(exported.stderr)).toMatch(
      new RegExp(`^error: Tenant ${tenant} was forgotten at \\S+\n$`),
    );
  });

  it("rotates the tenant's key, and retires the older versions only once nothing is under them", async () => {
    const tenant = tenantOf("rotated");
    await joinMember(tenant, "m-1");
    const before = JSON.parse(
      (await cli(["status", ...config, "--tenant", tenant, "--json"], fixture)).stdout,
    ).tenant.kid as string;
    const rotated = await cli(["tenant-key", "rotate", ...config, "--tenant", tenant], fixture);
    expect(besidesLogs(rotated.stderr)).toBe("");
    expect(rotated.code).toBe(EXIT_OK);
    const [, kid] = /^tenant key (\S+) in force;/.exec(rotated.stdout) ?? [];
    expect(kid).not.toBe(before);
    expect(rotated.stdout).toBe(
      `tenant key ${kid} in force; the worker rewraps every key under it, then retire ${before} with bounda tenant-key retire\n`,
    );
    const status = JSON.parse(
      (await cli(["status", ...config, "--tenant", tenant, "--json"], fixture)).stdout,
    );
    expect(status.tenant).toMatchObject({ kid, previous: [before] });
    const retired = await cli(["tenant-key", "retire", ...config, "--tenant", tenant], fixture);
    expect(retired.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(retired.stderr)).toMatch(
      /^error: The version of the tenant's key in force was created at \S+: older versions can be retired once every instance wraps under it, twice the key cache's time after\n$/,
    );
  });

  it("reseals with --reseal, refusing another rotation while it runs, and status says its step", async () => {
    const tenant = tenantOf("resealed");
    await joinMember(tenant, "m-1");
    const before = JSON.parse(
      (await cli(["status", ...config, "--tenant", tenant, "--json"], fixture)).stdout,
    ).tenant.kid as string;
    const rotated = await cli(["tenant-key", "rotate", ...config, "--tenant", tenant], fixture);
    const [, between] = /^tenant key (\S+) in force;/.exec(rotated.stdout) ?? [];
    const resealed = await cli(
      ["tenant-key", "rotate", ...config, "--tenant", tenant, "--reseal"],
      fixture,
    );
    expect(besidesLogs(resealed.stderr)).toBe("");
    expect(resealed.code).toBe(EXIT_OK);
    const [, kid] = /^tenant key (\S+) in force;/.exec(resealed.stdout) ?? [];
    expect(resealed.stdout).toBe(
      `tenant key ${kid} in force; the worker replaces every key that seals personal data and seals it all again under the new ones, which bounda status follows, then retire ${between}, ${before} with bounda tenant-key retire\n`,
    );
    const status = await cli(["status", ...config, "--tenant", tenant], fixture);
    expect(status.stdout).toMatch(/^reseal: replacing since \S+$/m);
    const again = await cli(["tenant-key", "rotate", ...config, "--tenant", tenant], fixture);
    expect(again.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(again.stderr)).toBe(
      "error: A reseal keeps the persons' keys it replaced: the tenant's key rotates again once it destroys them\n",
    );
    const retired = await cli(["tenant-key", "retire", ...config, "--tenant", tenant], fixture);
    expect(retired.code).toBe(EXIT_FAILURE);
    const help = await cli(["tenant-key", "rotate", "--help"], fixture);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--reseal after a leak of the persons' keys themselves: replace every key that seals personal data, and the database's key, and seal it all again under the new ones",
    );
  });

  it("forgets a tenant whose persons hold keys a legal obligation keeps only when told to", async () => {
    const tenant = tenantOf("invoicing");
    const invoicing = ["--registry", ".bounda/invoicing-registry.ts", ...config];
    const project = await loadProject({
      root: fixture,
      configPath: "tenants.config.ts",
      registryPath: ".bounda/invoicing-registry.ts",
      tenant,
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    const commands = app.commands as unknown as Record<
      string,
      (payload: { memberId: string; taxId: string }) => Promise<unknown>
    >;
    await commands.join?.({ memberId: "m-1", taxId: "ES-12345678Z" });
    await app.stop();
    const kept = await cli(["forget-tenant", tenant, ...invoicing, "--yes"], fixture);
    expect(kept.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(kept.stderr)).toBe(
      `error: Tenant ${tenant}'s persons hold keys a legal obligation keeps (invoices): hand the data back first, then forget the tenant with despiteLegalObligations\n`,
    );
    const told = await cli(
      ["forget-tenant", tenant, ...invoicing, "--yes", "--despite-legal-obligations"],
      fixture,
    );
    expect(told.code).toBe(EXIT_OK);
    expect(told.stdout).toMatch(new RegExp(`^forgot tenant ${tenant} at `));
  });

  it("names every older version to retire, and retires them once nothing is under them", async () => {
    const tenant = tenantOf("retired");
    await joinMember(tenant, "m-1");
    const none = await cli(["tenant-key", "retire", ...config, "--tenant", tenant], fixture);
    expect(none).toMatchObject({
      code: EXIT_OK,
      stdout: "no older version of the tenant key to retire\n",
    });
    const first = JSON.parse(
      (await cli(["status", ...config, "--tenant", tenant, "--json"], fixture)).stdout,
    ).tenant.kid as string;
    await cli(["tenant-key", "rotate", ...config, "--tenant", tenant], fixture);
    const rotated = await cli(["tenant-key", "rotate", ...config, "--tenant", tenant], fixture);
    const [, second] = /retire (\S+), /.exec(rotated.stdout) ?? [];
    expect(rotated.stdout).toContain(
      `then retire ${second}, ${first} with bounda tenant-key retire`,
    );

    // The worker rewraps every key under the version in force, which retiring waits for.
    const project = await loadProject({
      root: fixture,
      configPath: "tenants.config.ts",
      tenant,
      logger: silentLogger,
    });
    const app = await createApp({ ...project, logger: silentLogger });
    await app.runUntilIdle();
    await app.stop();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
    try {
      const retired = await cli(["tenant-key", "retire", ...config, "--tenant", tenant], fixture);
      expect(besidesLogs(retired.stderr)).toBe("");
      expect(retired.stdout).toBe(
        `retired ${second}, ${first}: a backup with keys wrapped under them opens nothing personal any more\n`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebuilds a read model of the tenant it names", async () => {
    const tenant = tenantOf("rebuilt");
    await joinMember(tenant, "m-1");
    const rebuilt = await cli(["rebuild", "counterTotals", ...config, "--tenant", tenant], fixture);
    expect(besidesLogs(rebuilt.stderr)).not.toContain("error");
    expect(rebuilt.code).toBe(EXIT_OK);
  });

  it("rewraps the key of every tenant under the master key in force, their apps running or not", async () => {
    const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    process.env.REWRAP_A = key();
    process.env.REWRAP_B = key();
    const rewrap = ["--config", "rewrap.config.ts"];
    try {
      const joinUnder = async (tenant: string, from: string) => {
        const was = process.env.REWRAP_FROM;
        process.env.REWRAP_FROM = from;
        try {
          const project = await loadProject<typeof fixtureRegistry>({
            root: fixture,
            configPath: "rewrap.config.ts",
            tenant,
            logger: silentLogger,
          });
          const app = await createApp({ ...project, env: process.env, logger: silentLogger });
          await app.commands.join({ memberId: "m-1", name: "Ana" });
          await app.stop();
        } finally {
          if (was === undefined) delete process.env.REWRAP_FROM;
          else process.env.REWRAP_FROM = was;
        }
      };
      const tenants = [tenantOf("rewrap-1"), tenantOf("rewrap-2")];
      for (const tenant of tenants) await joinUnder(tenant, "REWRAP_A");
      process.env.REWRAP_FROM = "REWRAP_B";
      process.env.REWRAP_PREVIOUS = "REWRAP_A";
      const rewrapped = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(besidesLogs(rewrapped.stderr)).toBe("");
      expect(rewrapped.code).toBe(EXIT_OK);
      for (const tenant of tenants) expect(rewrapped.stdout).toContain(`rewrapped ${tenant}\n`);
      expect(rewrapped.stdout).toMatch(
        /\d+ tenant key\(s\) rewrapped; none is left under a previous master key: remove them\n$/,
      );
      // Without the previous master key, what is under it cannot be rewrapped: it stays, named.
      delete process.env.REWRAP_PREVIOUS;
      await joinUnder(tenantOf("rewrap-3"), "REWRAP_A");
      const left = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(left.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(left.stderr)).toMatch(
        /^error: rewrap-3-\d+'s key could not be rewrapped: Tenant rewrap-3-\d+'s key is wrapped under the master key \S+, which is neither the key wrapper's key nor one of its previous ones\n1 tenant\(s\) not rewrapped or listed: keep the previous master keys until none is, and run again once what failed is fixed\n$/,
      );
      process.env.REWRAP_PREVIOUS = "REWRAP_A";
      await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      const again = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(again.stdout).toBe(
        "0 tenant key(s) rewrapped; none is left under a previous master key: remove them\n",
      );
      // The previous master key can go: every tenant opens under the one in force alone.
      delete process.env.REWRAP_PREVIOUS;
      const status = await cli(
        ["status", ...rewrap, "--tenant", tenants[0] ?? "", "--json"],
        fixture,
      );
      expect(JSON.parse(status.stdout).tenant).toMatchObject({ master: { pending: 0 } });
    } finally {
      for (const name of ["REWRAP_A", "REWRAP_B", "REWRAP_FROM", "REWRAP_PREVIOUS"]) {
        delete process.env[name];
      }
    }
  });

  it("rewraps the keys in every tenant key store the configuration names, those its tenants export reaches included", async () => {
    const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    process.env.REWRAP_A = key();
    process.env.REWRAP_B = key();
    const rewrap = ["--config", "rewrap-stores.config.ts"];
    try {
      const joinUnder = async (tenant: string) => {
        const project = await loadProject<typeof fixtureRegistry>({
          root: fixture,
          configPath: "rewrap-stores.config.ts",
          tenant,
          logger: silentLogger,
        });
        const app = await createApp({ ...project, env: process.env, logger: silentLogger });
        await app.commands.join({ memberId: "m-1", name: "Ana" });
        await app.stop();
      };
      const [shared, own, broken] = [tenantOf("shared"), tenantOf("own"), tenantOf("broken")];
      for (const tenant of [shared, own]) await joinUnder(tenant);
      process.env.REWRAP_FROM = "REWRAP_B";
      process.env.REWRAP_PREVIOUS = "REWRAP_A";
      const pending = await cli(["tenant-key", "status", ...rewrap], fixture);
      expect(besidesLogs(pending.stderr)).toBe("");
      expect(pending.code).toBe(EXIT_OK);
      expect(pending.stdout).toMatch(
        new RegExp(
          `^1 tenant key store\\(s\\) read\n\\d+ tenant\\(s\\) with a key under a previous master key: .*${shared}.*; rewrap them with bounda tenant-key rewrap-master\n$`,
        ),
      );
      expect(pending.stdout).not.toContain(own);
      // A store of its own, which nothing lists: only the tenants export reaches it.
      const unnamed = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(besidesLogs(unnamed.stderr)).toBe("");
      expect(unnamed.stdout).toContain(`rewrapped ${shared}\n`);
      expect(unnamed.stdout).not.toContain(own);

      process.env.REWRAP_TENANTS = [own, broken].join(",");
      const unread = await cli(["tenant-key", "status", ...rewrap], fixture);
      expect(unread.code).toBe(EXIT_FAILURE);
      expect(unread.stdout).toBe(
        `2 tenant key store(s) read\n1 tenant(s) with a key under a previous master key: ${own}; rewrap them with bounda tenant-key rewrap-master\n`,
      );
      expect(besidesLogs(unread.stderr)).toBe(
        `error: the stores ${broken}'s configuration names could not be listed: Error\n1 tenant(s) not read: what their stores hold is unknown, so keep the previous master keys\n`,
      );
      const named = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(named.code).toBe(EXIT_FAILURE);
      expect(named.stdout).toBe(`rewrapped ${own}\n`);
      expect(besidesLogs(named.stderr)).toBe(
        `error: the stores ${broken}'s configuration names could not be listed: Error\n1 tenant(s) not rewrapped or listed: keep the previous master keys until none is, and run again once what failed is fixed\n`,
      );

      process.env.REWRAP_TENANTS = own;
      const again = await cli(["tenant-key", "rewrap-master", ...rewrap], fixture);
      expect(besidesLogs(again.stderr)).toBe("");
      expect(again.code).toBe(EXIT_OK);
      expect(again.stdout).toBe(
        "0 tenant key(s) rewrapped; none is left under a previous master key: remove them\n",
      );
      // The previous master key can go: the tenant with a store of its own opens under the one in
      // force alone.
      delete process.env.REWRAP_PREVIOUS;
      const status = await cli(["status", ...rewrap, "--tenant", own, "--json"], fixture);
      expect(JSON.parse(status.stdout).tenant).toMatchObject({ master: { pending: 0 } });

      // Started from a tenant the option names: its store of its own is read without the export.
      delete process.env.REWRAP_TENANTS;
      process.env.REWRAP_PREVIOUS = "REWRAP_A";
      process.env.REWRAP_FROM = "REWRAP_A";
      const started = tenantOf("own-started");
      await joinUnder(started);
      process.env.REWRAP_FROM = "REWRAP_B";
      const fromTenant = await cli(
        ["tenant-key", "rewrap-master", ...rewrap, "--tenant", started],
        fixture,
      );
      expect(besidesLogs(fromTenant.stderr)).toBe("");
      expect(fromTenant.stdout).toContain(`rewrapped ${started}\n`);

      // Started from a tenant the option names, whose configuration cannot load.
      const unloadable = await cli(
        ["tenant-key", "rewrap-master", ...rewrap, "--tenant", broken],
        fixture,
      );
      expect(unloadable.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(unloadable.stderr)).toBe(`error: ${broken} has no configuration\n`);
    } finally {
      for (const name of [
        "REWRAP_A",
        "REWRAP_B",
        "REWRAP_FROM",
        "REWRAP_PREVIOUS",
        "REWRAP_TENANTS",
      ]) {
        delete process.env[name];
      }
    }
  });

  it("names the copies of keys a move left, removes them once safe, and removes a forgotten tenant's with its forgetting", async () => {
    process.env.MOVED_MASTER = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      "base64",
    );
    const movedConfig = ["--config", "moved-keys.config.ts"];
    const loaded = (tenant: string) =>
      loadProject<typeof fixtureRegistry>({
        root: fixture,
        configPath: "moved-keys.config.ts",
        tenant,
        logger: silentLogger,
      });
    const keysOf = async (tenant: string): Promise<TenantKeyStore> => {
      const { config: tenantConfig } = await loaded(tenant);
      const source = tenantConfig.runtime?.personalData?.tenantKeys;
      if (source === undefined || source.kind !== "bounda-tenant-key-store") {
        throw new Error("no tenant key store");
      }
      return source.create({ env: process.env });
    };
    // The store every tenant started in, whatever MOVED_TENANTS says.
    const firstKeysOf = async (tenant: string): Promise<TenantKeyStore> => {
      const was = process.env.MOVED_TENANTS;
      delete process.env.MOVED_TENANTS;
      try {
        return await keysOf(tenant);
      } finally {
        if (was !== undefined) process.env.MOVED_TENANTS = was;
      }
    };
    const recordOf = async (store: TenantKeyStore, tenant: string): Promise<TenantKeyRecord> => {
      const held = await store.get(tenant);
      if (held === null) throw new Error("no record");
      const { revision: _, ...record } = held;
      return record;
    };
    const copy = async (
      tenant: string,
      change: (held: TenantKeyRecord) => TenantKeyRecord = (held) => held,
    ): Promise<void> => {
      const record = await recordOf(await firstKeysOf(tenant), tenant);
      await (await keysOf(tenant)).put(tenant, change(record), null);
    };
    const [held, only, differs, forgotten] = [
      tenantOf("held"),
      tenantOf("only"),
      tenantOf("differs"),
      tenantOf("forgotten"),
    ];
    const where = "in the tenant key store default's configuration names";
    try {
      for (const tenant of [held, only, differs, forgotten]) {
        const app = await createApp({
          ...(await loaded(tenant)),
          env: process.env,
          logger: silentLogger,
        });
        await app.commands.join({ memberId: "m-1", name: "Ana" });
        await app.stop();
      }
      process.env.MOVED_TENANTS = [held, only, differs, forgotten].join(",");
      await copy(held);
      await copy(forgotten);
      await copy(differs, (record) => ({
        ...record,
        keys: record.keys.map((key) => ({ ...key, fingerprint: "another" })),
      }));

      const status = await cli(["tenant-key", "status", ...movedConfig], fixture);
      const onlyLeft = `error: 1 tenant(s) whose record only a store their configuration does not name holds: move them with bounda tenant-key remove-stale, or start their apps, once their configurations name a tenant key store\n`;
      expect(besidesLogs(status.stderr)).toBe(onlyLeft);
      expect(status.code).toBe(EXIT_FAILURE);
      const kid = (await (await keysOf(differs)).get(differs))?.keys[0]?.kid;
      expect(status.stdout).toBe(
        [
          "2 tenant key store(s) read",
          "no tenant's key read is under a previous master key",
          `${differs}: a copy of its key ${where}, holding versions ${kid}, which the store its own configuration names neither holds nor retired`,
          `${forgotten}: a copy of its key ${where}; the store its own configuration names holds the same key: remove it with bounda tenant-key remove-stale ${forgotten}`,
          `${held}: a copy of its key ${where}; the store its own configuration names holds the same key: remove it with bounda tenant-key remove-stale ${held}`,
          `${only}: a copy of its key ${where}, the only one: the store its own configuration names holds no record of it: move it there with bounda tenant-key remove-stale ${only}, or start ${only}'s app, which moves it, once its configuration names a tenant key store`,
          "",
        ].join("\n"),
      );
      // The same, as JSON, and failing the same.
      const json = await cli(["tenant-key", "status", ...movedConfig, "--json"], fixture);
      expect(json.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(json.stderr)).toBe("");
      const read = JSON.parse(json.stdout) as {
        stores: number;
        stale: { tenant: string; named: string; former: boolean }[];
        failed: unknown[];
        unreached: unknown[];
      };
      expect(read.stores).toBe(2);
      expect(read.stale.map(({ tenant, named }) => [tenant, named])).toEqual([
        [differs, "differs"],
        [forgotten, "holds"],
        [held, "holds"],
        [only, "lacks"],
      ]);
      expect([read.failed, read.unreached]).toEqual([[], []]);

      const live = await recordOf(await firstKeysOf(forgotten), forgotten);
      const forgetting = await cli(
        ["forget-tenant", forgotten, ...movedConfig, "--yes", "--despite-legal-obligations"],
        fixture,
      );
      expect(besidesLogs(forgetting.stderr)).toBe("");
      expect(forgetting.code).toBe(EXIT_OK);
      expect(forgetting.stdout).toMatch(
        new RegExp(`^forgot tenant ${forgotten} at .*\nremoved ${forgotten}'s copy ${where}\n$`),
      );
      expect(logged(forgetting.stderr, "info", "personal data accessed")).toEqual([
        expect.objectContaining({
          operation: "forgetTenant",
          persons: [],
          outcome: "ok",
          detail: expect.objectContaining({ keyCopies: { removed: 1, refused: 0, unreached: 0 } }),
        }),
      ]);

      // A copy of the forgotten tenant's key put back, as a restore of the store it moved from would.
      await (await firstKeysOf(forgotten)).put(forgotten, live, null);
      const breach = await cli(["tenant-key", "status", ...movedConfig], fixture);
      expect(breach.code).toBe(EXIT_FAILURE);
      expect(breach.stdout).toContain(
        `${forgotten}: a copy of its key ${where}, though it is forgotten: remove it with bounda tenant-key remove-stale ${forgotten}\n`,
      );
      expect(besidesLogs(breach.stderr)).toBe(
        `error: 1 copy(ies) of forgotten tenants' keys left: remove them with bounda tenant-key remove-stale\n${onlyLeft}`,
      );

      const removing = await cli(
        ["tenant-key", "remove-stale", held, forgotten, ...movedConfig, "--actor", "ops-9"],
        fixture,
      );
      expect(besidesLogs(removing.stderr)).toBe("");
      expect(removing.code).toBe(EXIT_OK);
      expect(removing.stdout).toBe(
        `removed ${forgotten}'s copy ${where}\nremoved ${held}'s copy ${where}\n2 stale copy(ies) removed; none is left\n`,
      );
      // Each copy recorded in the access log, by whoever removed it, naming no one.
      expect(logged(removing.stderr, "info", "personal data accessed")).toEqual([
        expect.objectContaining({
          operation: "removeStaleTenantKeys",
          actor: "ops-9",
          persons: [],
          outcome: "ok",
          detail: expect.objectContaining({ namedBy: "default", named: "forgotten" }),
        }),
        expect.objectContaining({
          operation: "removeStaleTenantKeys",
          actor: "ops-9",
          outcome: "ok",
          detail: expect.objectContaining({ namedBy: "default", named: "holds" }),
        }),
      ]);

      // The registry's bounda.audit.ts takes the records: one that throws fails the command once
      // every copy is judged, while reading the stores needs no registry at all.
      process.env.BOUNDA_TEST_ACCESS_LOG_DOWN = "1";
      try {
        const unaudited = await cli(
          [
            "tenant-key",
            "remove-stale",
            differs,
            ...movedConfig,
            "--registry",
            ".bounda/unopenable-registry.ts",
          ],
          fixture,
        );
        expect(unaudited.code).toBe(EXIT_FAILURE);
        expect(besidesLogs(unaudited.stderr)).toContain("error: Error;");
      } finally {
        delete process.env.BOUNDA_TEST_ACCESS_LOG_DOWN;
      }
      const unregistered = await cli(
        ["tenant-key", "status", ...movedConfig, "--registry", ".bounda/none.ts"],
        fixture,
      );
      // Read without the registry: what fails it is the only record still to move.
      expect(besidesLogs(unregistered.stderr)).toBe(onlyLeft);
      expect(unregistered.code).toBe(EXIT_FAILURE);

      const onlyRecord = await recordOf(await firstKeysOf(only), only);
      const refusing = await cli(["tenant-key", "remove-stale", ...movedConfig], fixture);
      expect(refusing.code).toBe(EXIT_FAILURE);
      // The only record moves into the store the tenant's configuration names, whole.
      expect(refusing.stdout).toBe(
        `moved ${only}'s only record from the tenant key store default's configuration names into the store its own configuration names, and removed it there\n`,
      );
      expect(await recordOf(await keysOf(only), only)).toEqual(onlyRecord);
      expect(await (await firstKeysOf(only)).get(only)).toBeNull();
      expect(
        (logged(refusing.stderr, "info", "personal data accessed") as { outcome: string }[]).filter(
          ({ outcome }) => outcome === "ok",
        ),
      ).toEqual([
        expect.objectContaining({
          operation: "removeStaleTenantKeys",
          detail: expect.objectContaining({ moved: true, named: "holds" }),
        }),
      ]);
      expect(besidesLogs(refusing.stderr)).toBe(
        [
          `error: ${differs}'s copy ${where} was not removed: The copy of tenant ${differs}'s key ${where} holds versions ${kid}, which the store ${differs}'s own configuration names neither holds nor retired: what was encrypted under them opens with nothing else. Remove it despite them only once nothing needs them`,
          "1 copy(ies) not removed or store(s) not listed: run again once what failed is fixed",
          "",
        ].join("\n"),
      );
      // Its app starts on the record moved, its data opening as before.
      const onlyApp = await createApp({
        ...(await loaded(only)),
        env: process.env,
        logger: silentLogger,
      });
      await onlyApp.commands.join({ memberId: "m-2", name: "Bea" });
      await onlyApp.stop();

      const despite = await cli(
        ["tenant-key", "remove-stale", differs, only, ...movedConfig, "--despite-lost-keys"],
        fixture,
      );
      expect(besidesLogs(despite.stderr)).toBe("");
      expect(despite.code).toBe(EXIT_OK);
      expect(despite.stdout).toBe(
        `removed ${differs}'s copy ${where}\n1 stale copy(ies) removed; none is left\n`,
      );

      // A copy of the forgetting alone, holding no key, opens nothing: named, but not a breach.
      await (await firstKeysOf(forgotten)).put(forgotten, { ...live, keys: [] }, null);
      const keyless = await cli(["tenant-key", "status", ...movedConfig], fixture);
      expect(besidesLogs(keyless.stderr)).toBe("");
      expect(keyless.code).toBe(EXIT_OK);
      expect(keyless.stdout).toContain(
        `${forgotten}: a copy of its key ${where}, though it is forgotten`,
      );

      // A tenant forgotten, then made anew: its forgetting in the store it left, a live record in
      // the one its configuration names.
      const anew = tenantOf("anew");
      const anewApp = await createApp({
        ...(await loaded(anew)),
        env: process.env,
        logger: silentLogger,
      });
      await anewApp.stop();
      const left = await firstKeysOf(anew);
      const anewLive = await recordOf(left, anew);
      process.env.MOVED_TENANTS = [held, only, differs, forgotten, anew].join(",");
      await (await keysOf(anew)).put(anew, anewLive, null);
      const anewForgetting = {
        ...anewLive,
        keys: [],
        forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-anew" },
      };
      const before = (await left.get(anew))?.revision ?? 0;
      expect(await left.put(anew, anewForgetting, before)).toBe(true);
      const madeAnew = await cli(["tenant-key", "status", ...movedConfig], fixture);
      expect(madeAnew.code).toBe(EXIT_FAILURE);
      expect(madeAnew.stdout).toContain(
        `${anew}: a copy of its key ${where}, holding its forgetting, while the store its own configuration names holds a live record of it, made anew since: forget it with bounda forget-tenant ${anew} if it is not meant to live again, after which the copy goes, or remove the copy with bounda tenant-key remove-stale ${anew} --despite-forgetting\n`,
      );
      expect(besidesLogs(madeAnew.stderr)).toBe(
        "error: 1 tenant(s) forgotten and made anew since, their forgetting in a store their configuration does not name: forget each not meant to live again, or remove its copy with bounda tenant-key remove-stale --despite-forgetting\n",
      );
      const anewJson = await cli(["tenant-key", "status", ...movedConfig, "--json"], fixture);
      expect(anewJson.code).toBe(EXIT_FAILURE);
      expect(
        (JSON.parse(anewJson.stdout) as { stale: { tenant: string; named: string }[] }).stale.find(
          ({ tenant }) => tenant === anew,
        )?.named,
      ).toBe("anew");
      const kept = await cli(["tenant-key", "remove-stale", anew, ...movedConfig], fixture);
      expect(kept.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(kept.stderr)).toContain(
        `error: ${anew}'s copy ${where} was not removed: The copy of tenant ${anew}'s key ${where} holds its forgetting`,
      );
      expect(await left.get(anew)).toEqual({ ...anewForgetting, revision: before + 1 });
      const despiteForgetting = await cli(
        [
          "tenant-key",
          "remove-stale",
          anew,
          ...movedConfig,
          "--despite-forgetting",
          "--actor",
          "ops-9",
        ],
        fixture,
      );
      expect(besidesLogs(despiteForgetting.stderr)).toBe("");
      expect(despiteForgetting.code).toBe(EXIT_OK);
      expect(despiteForgetting.stdout).toBe(
        `removed ${anew}'s copy ${where}\n1 stale copy(ies) removed; none is left\n`,
      );
      expect(logged(despiteForgetting.stderr, "info", "personal data accessed")).toEqual([
        expect.objectContaining({
          operation: "removeStaleTenantKeys",
          actor: "ops-9",
          outcome: "ok",
          detail: expect.objectContaining({ named: "anew", despiteForgetting: true }),
        }),
      ]);
      expect(await left.get(anew)).toBeNull();

      // A tenant the tenants export names whose configuration cannot load: its stores are unread.
      process.env.MOVED_REACH = "broken-reach";
      const unread = await cli(["forget-tenant", held, ...movedConfig, "--yes"], fixture);
      expect(unread.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(unread.stderr)).toBe(
        `error: the stores broken-reach's configuration names could not be listed: Error\n1 copy(ies) of tenant ${held}'s key not removed or tenant(s) not read: run bounda forget-tenant ${held} --yes again once what failed is fixed\n`,
      );
      delete process.env.MOVED_REACH;
      const reread = await cli(["forget-tenant", held, ...movedConfig, "--yes"], fixture);
      expect(besidesLogs(reread.stderr)).toBe("");
      expect(reread.code).toBe(EXIT_OK);

      // The store a starting tenant's configuration names is down: nothing can be read.
      process.env.MOVED_DOWN = "1";
      for (const command of ["status", "remove-stale"]) {
        const down = await cli(["tenant-key", command, ...movedConfig, "--tenant", held], fixture);
        expect(down.code).toBe(EXIT_FAILURE);
        expect(down.stdout).toBe("");
        expect(besidesLogs(down.stderr)).toBe(
          "error: Error; its message may quote personal data: run again with --error-text to print it\n",
        );
      }
      for (const command of ["status", "remove-stale"]) {
        const missing = await cli(
          ["tenant-key", command, "--config", "nowhere.config.ts"],
          fixture,
        );
        expect(missing.code).toBe(EXIT_FAILURE);
        expect(missing.stdout).toBe("");
        expect(besidesLogs(missing.stderr)).toMatch(/^error: .*nowhere\.config\.ts[^\n]*\n$/);
      }
    } finally {
      for (const name of ["MOVED_MASTER", "MOVED_TENANTS", "MOVED_REACH", "MOVED_DOWN"]) {
        delete process.env[name];
      }
    }
  });

  it("reads a store each configuration defines anew once, and removes the copies a former store holds, those its own store retired included", async () => {
    process.env.FORMER_MASTER = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      "base64",
    );
    const formerConfig = ["--config", "former-keys.config.ts"];
    const [held, retired] = [tenantOf("held"), tenantOf("retired")];
    process.env.FORMER_REACH = [held, retired].join(",");
    const loaded = (tenant: string) =>
      loadProject<typeof fixtureRegistry>({
        root: fixture,
        configPath: "former-keys.config.ts",
        tenant,
        logger: silentLogger,
      });
    const opened = async (tenant: string) => {
      const { config: tenantConfig } = await loaded(tenant);
      const personalData = tenantConfig.runtime?.personalData;
      const [current, former] = [personalData?.tenantKeys, personalData?.formerTenantKeys?.[0]];
      if (
        current?.kind !== "bounda-tenant-key-store" ||
        former?.kind !== "bounda-tenant-key-store"
      ) {
        throw new Error("no tenant key stores");
      }
      return {
        current: await current.create({ env: process.env }),
        former: await former.create({ env: process.env }),
      };
    };
    const where = "in the tenant key store default's configuration names among its former ones";
    try {
      for (const tenant of [held, retired]) {
        const app = await createApp({
          ...(await loaded(tenant)),
          env: process.env,
          logger: silentLogger,
        });
        await app.commands.join({ memberId: "m-1", name: "Ana" });
        await app.stop();
        const { current, former } = await opened(tenant);
        const record = await current.get(tenant);
        if (record === null) throw new Error("no record");
        const { revision, ...copied } = record;
        if (tenant === held) {
          await former.put(tenant, copied, null);
          continue;
        }
        // A version its own store retired since the copy was taken.
        const version = { ...copied.keys[0], kid: "t-0", fingerprint: "fp-0" } as never;
        await former.put(tenant, { ...copied, keys: [...copied.keys, version] }, null);
        await current.put(
          tenant,
          { ...copied, retiredKeys: [{ kid: "t-0", fingerprint: "fp-0", at: "2026-01-01" }] },
          revision,
        );
      }

      const status = await cli(["tenant-key", "status", ...formerConfig], fixture);
      expect(besidesLogs(status.stderr)).toBe("");
      expect(status.code).toBe(EXIT_OK);
      expect(status.stdout).toBe(
        [
          "2 tenant key store(s) read",
          "no tenant's key read is under a previous master key",
          `${held}: a copy of its key ${where}; the store its own configuration names holds the same key: remove it with bounda tenant-key remove-stale ${held}`,
          `${retired}: a copy of its key ${where}; the store its own configuration names holds the same key, and retired versions t-0, which the copy holds too: remove it with bounda tenant-key remove-stale ${retired}`,
          "",
        ].join("\n"),
      );

      const removing = await cli(["tenant-key", "remove-stale", ...formerConfig], fixture);
      expect(besidesLogs(removing.stderr)).toBe("");
      expect(removing.code).toBe(EXIT_OK);
      expect(removing.stdout).toBe(
        `removed ${held}'s copy ${where}\nremoved ${retired}'s copy ${where}\n2 stale copy(ies) removed; none is left\n`,
      );
      const { former } = await opened(held);
      expect(await former.list({ cursor: null, limit: 10 })).toEqual({ tenants: [], cursor: null });
    } finally {
      for (const name of ["FORMER_MASTER", "FORMER_REACH"]) delete process.env[name];
    }
  });

  it("says why it rewraps nothing for a project without keys, or one it cannot load", async () => {
    const plain = await cli(["tenant-key", "rewrap-master"], fixture);
    expect(plain.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(plain.stderr)).toBe(
      "error: Rewrapping the tenants' keys needs runtime.personalData.keyWrapper and runtime.personalData.tenantKeys\n",
    );
    const missing = await cli(
      ["tenant-key", "rewrap-master", "--config", "nowhere.config.ts"],
      fixture,
    );
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(besidesLogs(missing.stderr)).toMatch(/^error: .*nowhere\.config\.ts/);
    process.env.BOUNDA_ERROR_TEXT = "loud";
    try {
      const loud = await cli(["tenant-key", "rewrap-master"], fixture);
      expect(loud.code).toBe(EXIT_FAILURE);
      expect(besidesLogs(loud.stderr)).toBe(
        'error: BOUNDA_ERROR_TEXT must be "omit" or "include", not "loud"\n',
      );
    } finally {
      delete process.env.BOUNDA_ERROR_TEXT;
    }
  });

  it("documents its options in its help", async () => {
    const forget = await cli(["forget-tenant", "--help"], fixture);
    for (const text of [
      "forget a tenant as a whole: destroy its key, so nothing personal of it opens again in the database, its backups or a Durable Object's copies, and the app serves nothing but the notices to its recipients",
      "<tenant>",
      "the tenant to forget, the one the app serves",
      "--yes",
      "confirm: the tenant's data cannot be read again",
      "--despite-legal-obligations",
      "destroy too the keys a legal obligation keeps, once their data was handed back",
      "--tenant <name>",
      "the tenant the app serves, for a configuration that is a function of the tenant (default:",
    ]) {
      expect(forget.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const removing = await cli(["tenant-key", "remove-stale", "--help"], fixture);
    for (const text of [
      "remove every copy of a tenant's key in a tenant key store its configuration no longer names, once the store it names holds the same key or the tenant's forgetting; a copy that is the tenant's only record moves into the store it names first",
      "[tenants...]",
      "the tenants whose copies to remove (default: every tenant's)",
      "--despite-lost-keys",
      "remove too a copy holding versions or file keys the named store neither holds nor retired: what was encrypted under them opens no more",
      "--despite-forgetting",
      "remove too a copy holding the tenant's forgetting while the named store holds a live record of it, made anew since: only for a tenant meant to live again",
    ]) {
      expect(removing.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const exporting = await cli(["export-tenant", "--help"], fixture);
    for (const text of [
      "hand a frozen tenant's data back to its controller, as JSON Lines: every person, event, scheduled command, dead letter, subscriber failure, remembered answer, read model row and forget ledger entry, every value opened, read and written a page at a time; recorded in the access log. Freeze it first with bounda freeze-tenant",
      "<tenant>",
      "the tenant to export, the one the app serves",
      "--output <file>",
      "write it to this file, readable by its owner alone, and only once whole, instead of printing it",
    ]) {
      expect(exporting.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const freezing = await cli(["freeze-tenant", "--help"], fixture);
    for (const text of [
      "freeze a tenant: no write of it lands, from this or any running instance, until it is unfrozen; reads go on, and bounda export-tenant hands it back as one cut",
      "<tenant>",
      "the tenant to freeze, the one the app serves",
      "--actor <id>",
    ]) {
      expect(freezing.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const unfreezing = await cli(["unfreeze-tenant", "--help"], fixture);
    for (const text of [
      "lift a tenant's freeze: it takes writes again, and the background work goes on",
      "<tenant>",
      "the tenant to unfreeze, the one the app serves",
    ]) {
      expect(unfreezing.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const checking = await cli(["check-tenant-export", "--help"], fixture);
    for (const text of [
      "check that a file bounda export-tenant wrote is whole, every part in its place and counted by its end, before the tenant is forgotten",
      "<file>",
      "the file the export was written to",
    ]) {
      expect(checking.stdout.replace(/\s+/g, " ")).toContain(text);
    }
    const keys = await cli(["tenant-key", "--help"], fixture);
    expect(keys.stdout.replace(/\s+/g, " ")).toContain(
      "rotate the tenant's key and retire its older versions, rewrap every tenant's under a new master key, and look after the tenant key stores",
    );
    for (const [command, ...texts] of [
      [
        "rotate",
        "put a new version of the tenant's key in force: the worker rewraps every person's key and the database's key under it",
      ],
      [
        "retire",
        "remove the older versions of the tenant's key once nothing is wrapped under them: backups that need them open nothing personal any more",
      ],
      [
        "rewrap-master",
        "rewrap under the master key in force the key of every tenant every tenant key store the configuration names holds, each through its own configuration, their apps running or not: once none is left under a previous master key, remove those",
      ],
      [
        "status",
        "read every tenant key store the configuration names, writing nothing: the tenants whose key is still under a previous master key, and every copy of a tenant's key in a store its configuration no longer names; exits with 2 while a store cannot be read, a forgotten tenant's key has a copy left, a tenant's only record is in such a store, or a forgotten tenant was made anew",
        "print what it read as JSON",
      ],
    ] as const) {
      const help = await cli(["tenant-key", command, "--help"], fixture);
      for (const text of texts) expect(help.stdout.replace(/\s+/g, " ")).toContain(text);
    }
  });
});

describe("bounda samples capture", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
  const config = ["--config", "tenants.config.ts"];

  // Joined events of the given payloads, written as stored, so their shapes differ.
  const joinedWith = async (
    tenant: string,
    payloads: readonly Record<string, string>[],
  ): Promise<void> => {
    const project = await loadProject<typeof fixtureRegistry>({
      root: fixture,
      configPath: "tenants.config.ts",
      tenant,
      logger: silentLogger,
    });
    await (await createApp({ ...project, logger: silentLogger })).stop();
    const storage = await (project.config.storage as Adapter).createStorage();
    for (const [index, payload] of payloads.entries()) {
      await storage.eventStore.append({
        aggregateType: "member",
        aggregateId: `m-${index}`,
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "member",
            aggregateId: `m-${index}`,
            version: 1,
            type: "Joined",
            payload,
          }),
        ],
      });
    }
    await storage.close();
  };

  const shapes = [{ name: "Ana" }, { name: "Ana", nick: "a" }, { name: "Bo", nick: "b" }];

  it("writes the samples the store holds, resolving --output against --root and not the cwd, and says how many", async () => {
    const tenant = `samples-${Date.now()}`;
    await joinedWith(tenant, shapes);
    const root = await mkdtemp(join(tmpdir(), "bounda-samples-"));
    temporary.push(root);
    const run = await cli(
      [
        "samples",
        "capture",
        ...config,
        "--tenant",
        tenant,
        "--root",
        fixture,
        "--output",
        relative(fixture, join(root, "elsewhere.json")),
      ],
      root,
    );
    expect(run.code).toBe(EXIT_OK);
    const text = await readFile(join(root, "elsewhere.json"), "utf8");
    const file = JSON.parse(text) as { format: string; version: number; events: unknown[] };
    expect(file).toMatchObject({ format: "bounda-stored-samples", version: 1 });
    expect(file.events).toHaveLength(2);
    expect(text.endsWith("\n")).toBe(true);
    expect(run.stdout).toBe(`captured 2 samples of 1 type into ${join(root, "elsewhere.json")}\n`);
  });

  it("says why the file could not be written, with its path, and exits with 2", async () => {
    const tenant = `samples-${Date.now()}-w`;
    await joinedWith(tenant, shapes);
    const run = await cli(
      [
        "samples",
        "capture",
        ...config,
        "--tenant",
        tenant,
        "--root",
        fixture,
        "--output",
        "no-such-folder/samples.json",
      ],
      fixture,
    );
    expect(run.code).toBe(EXIT_FAILURE);
    expect(run.stderr).toContain(
      `error: could not write ${join(fixture, "no-such-folder", "samples.json")}: `,
    );
    expect(run.stderr).toContain("ENOENT");
  });

  it("keeps a sample of each shape by default, --per-version fewer, and refuses a bad count", async () => {
    const tenant = `samples-${Date.now()}-n`;
    await joinedWith(tenant, shapes);
    const root = await mkdtemp(join(tmpdir(), "bounda-samples-"));
    temporary.push(root);
    const captureEvents = async (name: string, extra: readonly string[]): Promise<unknown[]> => {
      const run = await cli(
        [
          "samples",
          "capture",
          ...config,
          "--tenant",
          tenant,
          "--root",
          fixture,
          "--output",
          relative(fixture, join(root, name)),
          ...extra,
        ],
        root,
      );
      expect(run.code).toBe(EXIT_OK);
      const file = JSON.parse(await readFile(join(root, name), "utf8")) as { events: unknown[] };
      return file.events;
    };
    expect(await captureEvents("all.json", [])).toHaveLength(2);
    expect(await captureEvents("one.json", ["--per-version", "1"])).toHaveLength(1);
    const refused = await cli(["samples", "capture", ...config, "--per-version", "0"], fixture);
    expect(refused.code).not.toBe(EXIT_OK);
    expect(refused.stderr).toContain("expected a whole number of samples, 1 or more");
  });

  it("sends every command that opens a Durable Object's store to a Worker, or says none does it", async () => {
    // A root of its own: the configuration a path names is imported once per process.
    const root = await mkdtemp(join(tmpdir(), "bounda-durable-object-"));
    temporary.push(root);
    await writeFile(
      join(root, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "cloudflare", options: {} } };\n`,
    );
    await writeFile(
      join(root, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    await writeFile(join(root, "forgotten.jsonl"), "");
    const registry = ["--registry", "registry.ts"];
    const throughConnect =
      "error: The storage is opened only by its host, as a Durable Object's is: reach it from a Worker through connect(tenantStub({ config, env, tenant })) from @bounda-dev/cloudflare\n";
    const noCall =
      "error: The storage is opened only by its host, as a Durable Object's is, and no call from a Worker does this\n";
    for (const [args, refusal] of [
      [["status"], throughConnect],
      [["rebuild", "orders"], throughConnect],
      [["dead-letters", "list"], throughConnect],
      [["forget", "person-1"], throughConnect],
      [["personal-data", "changes"], throughConnect],
      [["restrict", "person-1", "--ground", "accuracy-contested"], throughConnect],
      [["forget-tenant", "acme", "--yes"], throughConnect],
      [["forget", "--from", "forgotten.jsonl"], noCall],
      [["restored"], noCall],
      [
        ["reproduce", "letter-1"],
        "error: The storage is opened only by its host, as a Durable Object's is: capture the failure from a Worker with captureReproduction from @bounda-dev/cloudflare, and give the file of what it answers to bounda reproduce --from\n",
      ],
      [["forget-ledger", "apply", "--from", "forgotten.jsonl"], noCall],
    ] as const) {
      const refused = await cli([...args, ...registry], root);
      expect({ args, code: refused.code, stderr: refused.stderr }).toEqual({
        args,
        code: EXIT_FAILURE,
        stderr: refusal,
      });
    }
  });

  it("says what a Durable Object does on its own of what restore, migrate and rekey do, and that no call lists the forgotten", async () => {
    // A root of its own: the configuration a path names is imported once per process.
    const root = await mkdtemp(join(tmpdir(), "bounda-durable-object-"));
    temporary.push(root);
    await writeFile(
      join(root, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "cloudflare", options: {} } };\n`,
    );
    await writeFile(
      join(root, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    const registry = ["--registry", "registry.ts"];
    for (const [args, refusal] of [
      [
        ["forgotten", "--since", "0", ...registry],
        "error: The storage is opened only by its host, as a Durable Object's is, and no call from a Worker does this\n",
      ],
      [
        ["restore", "app.db", ...registry],
        "error: The storage is opened only by its host, as a Durable Object's is: restore it inside the object with ctx.storage.onNextSessionRestoreBookmark, then ctx.abort(), and the object restarts on the restored storage and forgets again whoever it brought back (https://docs.bounda.dev/guides/backups/#restoring)\n",
      ],
      [
        ["migrate"],
        "error: The storage is opened only by its host, as a Durable Object's is, and the object migrates its own tables the first time it starts on the new code: deploying it is the migration\n",
      ],
      [
        ["rekey"],
        "error: The storage is opened only by its host, as a Durable Object's is, and is no database file encrypted under the tenant's keys: there is nothing to rekey\n",
      ],
    ] as const) {
      const refused = await cli(args, root);
      expect({ args, code: refused.code, stdout: refused.stdout, stderr: refused.stderr }).toEqual({
        args,
        code: EXIT_FAILURE,
        stdout: "",
        stderr: refusal,
      });
    }
  });

  it("leaves to migrate and rekey a storage without factories that is not a Durable Object's", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-elsewhere-"));
    temporary.push(root);
    await writeFile(
      join(root, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "elsewhere", options: {} } };\n`,
    );
    expect(await cli(["migrate"], root)).toMatchObject({
      code: EXIT_OK,
      stdout: "migrated\n  no tables to version\n",
    });
    expect(await cli(["rekey"], root)).toMatchObject({
      code: EXIT_OK,
      stdout: "no database file is encrypted under the tenant's keys\n",
    });
  });

  it("says a Durable Object's store is captured from a Worker, and writes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-samples-"));
    temporary.push(root);
    await writeFile(
      join(root, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "cloudflare", options: {} } };\n`,
    );
    await writeFile(
      join(root, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    const refused = await cli(["samples", "capture", "--registry", "registry.ts"], root);
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(refused.stderr).toBe(
      "error: The storage is opened only by its host, as a Durable Object's is: capture its samples from a Worker with captureStoredSamples from @bounda-dev/cloudflare\n",
    );
    await expect(stat(join(root, "stored-samples.json"))).rejects.toMatchObject({ code: "ENOENT" });
    // Another root: the configuration a path names is imported once per process.
    const other = await mkdtemp(join(tmpdir(), "bounda-samples-"));
    temporary.push(other);
    await writeFile(
      join(other, "bounda.config.ts"),
      `export default { storage: { kind: "bounda-adapter", name: "elsewhere", options: {} } };\n`,
    );
    await writeFile(
      join(other, "registry.ts"),
      "export const registry = { aggregates: {}, readModels: {} };\n",
    );
    const elsewhere = await cli(["samples", "capture", "--registry", "registry.ts"], other);
    expect(elsewhere.code).toBe(EXIT_FAILURE);
    // Refused by the app's start, as any other command refuses it, not sent to a Worker.
    expect(elsewhere.stderr).toContain("error: ConfigurationError (INVALID_CONFIGURATION)");
    expect(elsewhere.stderr).not.toContain("Durable Object");
  });
});

describe("bounda migrate", () => {
  // A configuration whose storage records the scopes it is asked to migrate: what the CLI hands
  // over. Migrating real tables is core's, tested there on every database.
  const migrating = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-migrate-"));
    temporary.push(root);
    await writeFile(
      join(root, "bounda.config.ts"),
      `const versions = (scopes) => [
  { scope: "storage", version: scopes.includes("storage") ? 2 : 0, latest: 2 },
  { scope: "checkpoints", version: scopes.includes("checkpoints") ? 1 : 0, latest: 1 },
];
const adapter = {
  kind: "bounda-adapter",
  name: "recording",
  options: {},
  createStorage: async () => { throw new Error("not opened by migrate"); },
  createReadModel: async () => { throw new Error("not opened by migrate"); },
  rebuildReadModel: async () => { throw new Error("not opened by migrate"); },
  createForgetLedger: async () => { throw new Error("not opened by migrate"); },
  schemaVersions: async () => versions([]),
  migrate: async (scopes) => {
    globalThis.migratedScopes = scopes;
    if (process.env.REFUSE_MIGRATION === "1") throw new Error("too new for ana@example.com");
    return versions(scopes);
  },
};
export default { storage: adapter };
`,
    );
    return root;
  };

  it("migrates the scopes of every database the configuration names, needing no registry", async () => {
    const root = await migrating();
    const result = await cli(["migrate"], root);
    expect(result.code).toBe(EXIT_OK);
    expect(Reflect.get(globalThis, "migratedScopes")).toEqual(["storage", "checkpoints"]);
    expect(result.stdout).toBe(
      "migrated\n  storage  storage  2 of 2\n  storage  checkpoints  1 of 1\n",
    );
  });

  it("migrates where an app module does not import, under the laws bounda.personal-data.ts names", async () => {
    const root = await migrating();
    await mkdir(join(root, ".bounda"));
    await writeFile(
      join(root, ".bounda/registry.ts"),
      'throw new Error("an app module that does not import");\n',
    );
    await writeFile(join(root, "bounda.personal-data.ts"), 'export const laws = ["gdpr"];\n');
    const migrated = await cli(["migrate"], root);
    expect(migrated.stderr).toBe("");
    expect(migrated.code).toBe(EXIT_OK);
    expect(migrated.stdout).toContain("migrated\n  storage  storage  2 of 2\n");
    const unloaded = await cli(["status", "--error-text"], root);
    expect(unloaded.code).toBe(EXIT_FAILURE);
    expect(unloaded.stderr).toContain("an app module that does not import");
  });

  // A project that keeps a read model in the United States under a storage in the European Union,
  // without the safeguard its law takes there, and notes every store a command opens.
  const misplaced = async (personalData?: string): Promise<string> => {
    const root = await migrating();
    const config = join(root, "bounda.config.ts");
    await writeFile(
      config,
      (await readFile(config, "utf8"))
        .replaceAll(
          'async () => { throw new Error("not opened by migrate"); }',
          'async () => { globalThis.storesOpened = true; throw new Error("opened"); }',
        )
        .replace(
          "export default { storage: adapter };",
          'export default { storage: { ...adapter, location: "eu" }, readModels: { search: { ...adapter, location: "us" } } };',
        ),
    );
    await mkdir(join(root, ".bounda"));
    // The registry exports what bounda.personal-data.ts does, as the generated one.
    const declared =
      personalData === undefined
        ? ""
        : "import * as personalData from '../bounda.personal-data.ts';\n";
    await writeFile(
      join(root, ".bounda/registry.ts"),
      `${declared}export const registry = { aggregates: {}, readModels: {}${declared === "" ? "" : ", personalData"} };\n`,
    );
    if (personalData !== undefined) {
      await writeFile(join(root, "bounda.personal-data.ts"), personalData);
    }
    return root;
  };
  const untouched = (): void => {
    expect(Reflect.get(globalThis, "migratedScopes")).toBeUndefined();
    expect(Reflect.get(globalThis, "storesOpened")).toBeUndefined();
  };

  it.each([
    ["migrate", ["migrate"]],
    ["rekey", ["rekey"]],
    ["tenant-key rewrap-master", ["tenant-key", "rewrap-master"]],
    ["tenant-key status", ["tenant-key", "status"]],
    ["tenant-key remove-stale", ["tenant-key", "remove-stale"]],
    ["forget-ledger prune --all-tenants", ["forget-ledger", "prune", "--all-tenants"]],
    ["personal-data changes --all-tenants", ["personal-data", "changes", "--all-tenants"]],
  ])(
    "refuses with %s a store kept where the app's laws do not allow it, and writes nothing: under the GDPR without a bounda.personal-data.ts, and under those it names",
    async (_, command) => {
      process.env.BOUNDA_ERROR_TEXT = "include";
      try {
        const declaring = (law: string) =>
          `export const laws = ["${law}"];\nexport const categories = {};\nexport const automatedDecisions = {};\n`;
        // Each law's own adequacy decision for the United States, or whose it would be, tells which one
        // judged.
        for (const [personalData, decision] of [
          [undefined, "Commission Implementing Decision (EU) 2023/1795"],
          [declaring("gdpr"), "Commission Implementing Decision (EU) 2023/1795"],
          [declaring("uk-gdpr"), "Regulations 2023 (SI 2023/1028)"],
          [declaring("fadp"), "annex 1 to the Data Protection Ordinance"],
          [declaring("lgpd"), "the Brazilian data protection authority (ANPD)"],
        ] as const) {
          Reflect.deleteProperty(globalThis, "migratedScopes");
          Reflect.deleteProperty(globalThis, "storesOpened");
          const refused = await cli(command, await misplaced(personalData));
          expect(refused.code).toBe(EXIT_FAILURE);
          expect(refused.stdout).toBe("");
          expect(besidesLogs(refused.stderr)).toMatch(
            /^error: readModels\.search keeps its data in "us" without a safeguard, storage keeps the app's in "eu", /,
          );
          expect(refused.stderr).toContain(decision);
          untouched();
        }
      } finally {
        delete process.env.BOUNDA_ERROR_TEXT;
      }
    },
  );

  it.each([
    ["migrate", ["migrate"]],
    ["rekey", ["rekey"]],
    ["tenant-key rewrap-master", ["tenant-key", "rewrap-master"]],
    ["tenant-key status", ["tenant-key", "status"]],
  ])(
    "stops %s, which reads the laws alone, for a bounda.personal-data.ts whose laws Bounda refuses or that does not import",
    async (_, command) => {
      Reflect.deleteProperty(globalThis, "migratedScopes");
      const placed = async (personalData: string): Promise<string> => {
        const root = await migrating();
        await writeFile(join(root, "bounda.personal-data.ts"), personalData);
        return root;
      };
      expect(await cli(command, await placed("export const laws = [];\n"))).toEqual({
        code: EXIT_FAILURE,
        stdout: "",
        stderr:
          'error: bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"\n',
      });
      expect(await cli(command, await placed('export const laws = ["gdpr", "pipeda"];\n'))).toEqual(
        {
          code: EXIT_FAILURE,
          stdout: "",
          stderr:
            'error: bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"\n',
        },
      );
      expect(
        await cli(command, await placed('throw new Error("personal data does not import");\n')),
      ).toEqual({
        code: EXIT_FAILURE,
        stdout: "",
        stderr: "error: personal data does not import\n",
      });
      expect(Reflect.get(globalThis, "migratedScopes")).toBeUndefined();
    },
  );

  it.each([
    ["forgotten", ["forgotten", "--since", "0"]],
    ["restore", ["restore", "copy.db"]],
    ["forget-ledger prune", ["forget-ledger", "prune"]],
    ["tenant-key remove-stale", ["tenant-key", "remove-stale"]],
    ["forget-ledger prune --all-tenants", ["forget-ledger", "prune", "--all-tenants"]],
    ["personal-data changes --all-tenants", ["personal-data", "changes", "--all-tenants"]],
  ] as const)(
    "stops %s, which loads the registry, for a declaration whose laws Bounda refuses or that exports none, as the start does",
    async (_, command) => {
      process.env.BOUNDA_ERROR_TEXT = "include";
      try {
        const none =
          'bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"';
        for (const [declared, refusal] of [
          ["{ laws: [] }", none],
          ["{}", none],
          [
            '{ laws: ["pipeda"] }',
            'bounda.personal-data.ts: laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
          ],
        ] as const) {
          Reflect.deleteProperty(globalThis, "storesOpened");
          const root = await misplaced();
          await writeFile(
            join(root, ".bounda/registry.ts"),
            `export const registry = { aggregates: {}, readModels: {}, personalData: ${declared} };\n`,
          );
          const refused = await cli(command, root);
          expect(refused.code).toBe(EXIT_FAILURE);
          expect(refused.stdout).toBe("");
          expect(besidesLogs(refused.stderr)).toBe(`error: ${refusal}\n`);
          expect(Reflect.get(globalThis, "storesOpened")).toBeUndefined();
        }
      } finally {
        delete process.env.BOUNDA_ERROR_TEXT;
      }
    },
  );

  it("opens a file its storage encrypts under the keys of the tenant --tenant names, as forgotten does", async () => {
    const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
    process.env.ENCRYPTED_MASTER = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      "base64",
    );
    try {
      const config = ["--config", "encrypted.config.ts"];
      for (const tenant of ["acme", "globex"]) {
        const migrated = await cli(["migrate", ...config, "--tenant", tenant], fixture);
        expect(besidesLogs(migrated.stderr)).toBe("");
        expect(migrated.code).toBe(EXIT_OK);
      }
      const listed = await cli(
        ["forgotten", "--since", "0", ...config, "--tenant", "globex"],
        fixture,
      );
      expect(listed.code).toBe(EXIT_OK);
      expect(await cli(["rekey"], fixture)).toMatchObject({
        code: EXIT_OK,
        stdout: "no database file is encrypted under the tenant's keys\n",
      });
      const missing = await cli(["rekey", "--config", "missing.config.ts"], fixture);
      expect(missing.code).toBe(EXIT_FAILURE);
      expect(missing.stderr).toMatch(/^error: /);
      const held = await cli(["rekey", ...config, "--tenant", "initech"], fixture);
      expect(held.code).toBe(EXIT_FAILURE);
      expect(held.stdout).toBe(
        "database files\n  storage  app.db  still in the clear: bounda rekey\n  readModels.reports  reports.db  encrypted under the tenant's key in force\n",
      );
      process.env.ENCRYPTED_FREE = "1";
      const freed = await cli(["rekey", ...config, "--tenant", "initech"], fixture);
      expect(freed).toMatchObject({
        code: EXIT_OK,
        stdout:
          "database files\n  storage  app.db  encrypted under the tenant's key in force\n  readModels.reports  reports.db  encrypted under the tenant's key in force\n",
      });
      expect(Reflect.get(globalThis, "encryptedOpenedFor")).toEqual([
        "acme",
        "globex",
        "globex",
        "initech",
        "initech",
      ]);
      const keys = (await Reflect.get(globalThis, "encryptedKeys")) as TenantKeyStore;
      expect((await keys.list({ cursor: null, limit: 10 })).tenants).toEqual([
        "acme",
        "globex",
        "initech",
      ]);
    } finally {
      delete process.env.ENCRYPTED_MASTER;
      delete process.env.ENCRYPTED_FREE;
    }
  });

  it("migrates the databases of the tenant --tenant names, for a configuration of the tenant", async () => {
    const root = await migrating();
    const config = join(root, "bounda.config.ts");
    await writeFile(
      config,
      (await readFile(config, "utf8")).replace(
        "export default { storage: adapter };",
        "export default ({ tenant }) => { globalThis.migratedTenant = tenant; return { storage: adapter }; };",
      ),
    );
    const result = await cli(["migrate", "--tenant", "acme"], root);
    expect(result.code).toBe(EXIT_OK);
    expect(Reflect.get(globalThis, "migratedTenant")).toBe("acme");
    await cli(["migrate"], root);
    expect(Reflect.get(globalThis, "migratedTenant")).toBe("default");
  });

  it("names the error a migration fails on without its text, and exits 2", async () => {
    const root = await migrating();
    process.env.REFUSE_MIGRATION = "1";
    try {
      const result = await cli(["migrate", "--root", root], repoRoot);
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.stderr).not.toContain("ana@example.com");
      expect(result.stderr).toContain("error: Error; its message may quote personal data");
    } finally {
      delete process.env.REFUSE_MIGRATION;
    }
  });

  it("prints the text a migration fails on under BOUNDA_ERROR_TEXT, and refuses a value it does not know before migrating", async () => {
    const root = await migrating();
    process.env.REFUSE_MIGRATION = "1";
    try {
      process.env.BOUNDA_ERROR_TEXT = "include";
      const told = await cli(["migrate", "--root", root], repoRoot);
      expect(told.code).toBe(EXIT_FAILURE);
      expect(told.stderr).toContain("ana@example.com");
      Reflect.deleteProperty(globalThis, "migratedScopes");
      process.env.BOUNDA_ERROR_TEXT = "loud";
      const refused = await cli(["migrate", "--root", root], repoRoot);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toBe(
        'error: BOUNDA_ERROR_TEXT must be "omit" or "include", not "loud"\n',
      );
      expect(Reflect.get(globalThis, "migratedScopes")).toBeUndefined();
    } finally {
      delete process.env.REFUSE_MIGRATION;
      delete process.env.BOUNDA_ERROR_TEXT;
    }
  });

  it("exits 2 with the reason when the configuration is not there", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-cli-migrate-"));
    temporary.push(root);
    const result = await cli(["migrate"], root);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.stderr).toMatch(/^error: Cannot find the configuration/);
  });

  it("documents its options in its help", async () => {
    const help = await cli(["migrate", "--help"], repoRoot);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "bring Bounda's tables to this release's version in every database of the configuration, before a deploy",
    );
    for (const option of ["--root <dir>", "--config <file>"]) {
      expect(help.stdout).toContain(option);
    }
  });
});

describe("bounda restore", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");
  const restoredFrom = (): readonly string[] =>
    (Reflect.get(globalThis, "restoredFrom") as string[] | undefined) ?? [];

  it("puts the copy back through the storage, which counts the restore itself, and records nothing more", async () => {
    const result = await cli(
      ["restore", "backups/app.db", "--config", "restore.config.ts"],
      fixture,
    );
    expect(result.code).toBe(EXIT_OK);
    expect(besidesLogs(result.stderr)).toBe("");
    expect(result.stderr).not.toContain("went back to an earlier copy");
    expect(restoredFrom().at(-1)).toBe(join(fixture, "backups/app.db"));
    expect(result.stdout).toBe(
      "restored backups/app.db in place, in one transaction: running instances find the restore at their next pass, and a stopped app when it starts\n",
    );
  });

  it("fails on a copy the storage refuses, and on a storage that restores with its engine's tools", async () => {
    const refused = await cli(
      ["restore", "refused.db", "--config", "restore.config.ts", "--error-text"],
      fixture,
    );
    expect(refused.code).toBe(EXIT_FAILURE);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain(
      `error: The copy at ${join(fixture, "refused.db")} is not one`,
    );
    const memory = await cli(["restore", "app.db"], fixture);
    expect(memory.code).toBe(EXIT_FAILURE);
    expect(memory.stderr).toContain(
      'error: storage "memory" is restored with its engine\'s own tools: see https://docs.bounda.dev/guides/backups/',
    );
  });

  it("restores a configuration without a runtime, opens the files of the tenant --tenant names, and fails on a project that does not load", async () => {
    const bare = await cli(["restore", "app.db", "--config", "restore-bare.config.ts"], fixture);
    expect(bare.code).toBe(EXIT_OK);
    expect(restoredFrom().at(-1)).toBe(join(fixture, "app.db"));
    process.env.ENCRYPTED_MASTER = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      "base64",
    );
    try {
      const encrypted = await cli(
        ["restore", "app.db", "--config", "encrypted.config.ts", "--tenant", "umbrella"],
        fixture,
      );
      expect(encrypted.code).toBe(EXIT_FAILURE);
      expect((Reflect.get(globalThis, "encryptedOpenedFor") as string[]).at(-1)).toBe("umbrella");
      expect((Reflect.get(globalThis, "encryptedKeysOf") as string[]).at(-1)).toBe("umbrella");
    } finally {
      delete process.env.ENCRYPTED_MASTER;
    }
    const missing = await cli(["restore", "app.db", "--config", "missing.config.ts"], fixture);
    expect(missing.code).toBe(EXIT_FAILURE);
    expect(missing.stdout).toBe("");
    // The one line that says why it did not load.
    expect(missing.stderr).toMatch(/^error: [^\n]*\n$/);
  });

  it("documents itself in its help", async () => {
    const help = await cli(["restore", "--help"], fixture);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "put a copy of a SQLite file back in place, in one transaction through the app's own engine",
    );
    expect(help.stdout).toContain("<copy>");
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "the copy of the database file, taken with VACUUM INTO or the sqlite3 shell",
    );
  });
});

describe("bounda restored", () => {
  const fixture = resolve(import.meta.dirname, "fixtures/rebuild-project");

  it("records a restore, which the status counts", async () => {
    const before = JSON.parse((await cli(["status", "--json"], fixture)).stdout).restoresFound;
    const result = await cli(["restored"], fixture);
    expect(result.code).toBe(EXIT_OK);
    expect(besidesLogs(result.stderr)).toBe("");
    expect(result.stdout).toBe(
      `restore recorded: ${before + 1} found so far; the background jobs start over from the copy, without the holds it brought back\n`,
    );
    expect(result.stderr).toContain(
      '[bounda] warn the database went back to an earlier copy; background jobs start over {"first":true}',
    );
  });

  it("counts nothing run again while the database stands where it left it, and counts with --again", async () => {
    await cli(["restored"], fixture);
    const before = JSON.parse((await cli(["status", "--json"], fixture)).stdout).restoresFound;
    const repeated = await cli(["restored"], fixture);
    expect(repeated.code).toBe(EXIT_OK);
    expect(repeated.stdout).toBe(
      "nothing counted: the database stands exactly where handling the last restore left it, as when this already ran or a start found that restore; if it was restored from a copy taken right then, run bounda restored --again\n",
    );
    const again = await cli(["restored", "--again"], fixture);
    expect(again.code).toBe(EXIT_OK);
    expect(again.stdout).toBe(
      `restore recorded: ${before + 1} found so far; the background jobs start over from the copy, without the holds it brought back\n`,
    );
  });

  it("documents itself in its help", async () => {
    const help = await cli(["restored", "--help"], fixture);
    expect(help.code).toBe(EXIT_OK);
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "say the database was restored from a copy while the app was stopped",
    );
    expect(help.stdout).toContain("--registry <file>");
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "--again count the restore though the database stands exactly where handling the last one left it",
    );
  });
});
