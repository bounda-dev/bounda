import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

const run = promisify(execFile);
const repoRoot = join(import.meta.dirname, "../../../..");
const temporary: string[] = [];
/**
 * The Bun job runs Vitest on Bun, and Next.js would run on it too.
 */
export const ON_BUN: boolean = process.versions.bun !== undefined;
const servers = new Set<ChildProcess>();

const environment = (database: string): NodeJS.ProcessEnv => {
  // What Vitest sets for itself, Next.js would take as its own mode.
  const { NODE_ENV: _mode, ...inherited } = process.env;
  return {
    ...inherited,
    NEXT_TELEMETRY_DISABLED: "1",
    NO_COLOR: "1",
    BOUNDA_DB: database,
  } as unknown as NodeJS.ProcessEnv;
};

const nextVersion = async (app: string): Promise<{ major: number; minor: number }> => {
  const manifest = await readFile(join(app, "node_modules/next/package.json"), "utf8");
  const [major = 0, minor = 0] = (JSON.parse(manifest) as { version: string }).version
    .split(".")
    .map(Number);
  return { major, minor };
};

// The app of `test-app` with the packages npm would install, in a directory of its own: linked
// from the workspace, Next.js would bundle what it loads from `node_modules` in a real project.
export const install = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "bounda-nextjs-app-"));
  temporary.push(directory);
  const app = join(directory, "app");
  await run(
    "pnpm",
    ["--filter", "@bounda-dev/nextjs-test-app", "deploy", "--legacy", "--prefer-offline", app],
    { cwd: repoRoot, shell: process.platform === "win32" },
  );
  const { major, minor } = await nextVersion(app);
  // The file the README has an older Next.js add; from 16.5 `withBounda` brings it.
  if (major < 16 || (major === 16 && minor < 5)) {
    await writeFile(
      join(app, "instrumentation.ts"),
      'export { register } from "@bounda-dev/nextjs/instrumentation";\n',
    );
  }
  return app;
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

const next = (app: string): string => join(app, "node_modules/next/dist/bin/next");

export interface Served {
  readonly url: string;
  readonly output: () => string;
  readonly stop: () => Promise<void>;
}

export const serve = async (
  app: string,
  command: "start" | "dev",
  database: string,
): Promise<Served> => {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [next(app), command, "--port", String(port), "--hostname", "127.0.0.1"],
    { cwd: app, env: environment(database) },
  );
  servers.add(child);
  let text = "";
  const ready = new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer): void => {
      text += stripVTControlCharacters(chunk.toString());
      if (text.includes("Ready in")) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) =>
      reject(new Error(`next ${command} exited with ${code}:\n${text}`)),
    );
  });
  await ready;
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => text,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await exited;
      }
      servers.delete(child);
    },
  };
};

export const build = async (
  app: string,
  { bundler, database }: { readonly bundler: string; readonly database: string },
): Promise<void> => {
  // Before 16 webpack is the default, and has no flag.
  const flags = bundler === "--webpack" && (await nextVersion(app)).major < 16 ? [] : [bundler];
  await run(process.execPath, [next(app), "build", ...flags], {
    cwd: app,
    env: environment(database),
  });
};

/**
 * Stops every server still running and removes every app installed, for an `afterAll`.
 */
export const cleanUp = async (): Promise<void> => {
  for (const child of servers) child.kill("SIGKILL");
  for (const directory of temporary) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};
