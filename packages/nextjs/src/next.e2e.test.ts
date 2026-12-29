import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify, stripVTControlCharacters } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const repoRoot = join(import.meta.dirname, "../../..");
const temporary: string[] = [];
// The Bun job runs Vitest on Bun, and Next.js would run on it too.
const ON_BUN = process.versions.bun !== undefined;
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

// The app of `test-app` with the packages npm would install, in a directory of its own: linked
// from the workspace, Next.js would bundle what it loads from `node_modules` in a real project.
const install = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "bounda-nextjs-app-"));
  temporary.push(directory);
  const app = join(directory, "app");
  await run(
    "pnpm",
    ["--filter", "@bounda-dev/nextjs-test-app", "deploy", "--legacy", "--prefer-offline", app],
    { cwd: repoRoot, shell: process.platform === "win32" },
  );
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

interface Served {
  readonly url: string;
  readonly output: () => string;
  readonly stop: () => Promise<void>;
}

const serve = async (app: string, command: "start" | "dev", database: string): Promise<Served> => {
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

const postOrder = async (url: string, product: string): Promise<Record<string, unknown>> => {
  const response = await fetch(`${url}/api/orders`, {
    method: "POST",
    body: JSON.stringify({ product }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

const confirmations = (database: string): number => {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db
      .prepare("select count(*) as count from bounda_events where type = 'OrderConfirmed'")
      .get();
    return Number(row?.count);
  } finally {
    db.close();
  }
};

afterAll(async () => {
  for (const child of servers) child.kill("SIGKILL");
  for (const directory of temporary) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe.skipIf(ON_BUN).each(["--turbopack", "--webpack"])(
  "a Next.js app built with %s",
  (bundler) => {
    let app: string;
    let database: string;

    beforeAll(async () => {
      app = await install();
      database = join(app, "app.db");
      await run(process.execPath, [next(app), "build", bundler], {
        cwd: app,
        env: environment(database),
      });
    }, 180_000);

    it("serves a form's Server Action, whose redirect lands on what it wrote, by who sent it", async () => {
      const server = await serve(app, "start", database);
      const form = await (await fetch(server.url)).text();
      const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(form)?.[1] ?? "";
      const body = new FormData();
      body.set(action, "");
      body.set("product", "coffee");
      const headers = { cookie: "user=user-1", origin: server.url };
      const answer = await fetch(server.url, { method: "POST", headers, body, redirect: "manual" });
      expect(answer.status).toBe(303);
      const page = await fetch(new URL(answer.headers.get("location") ?? "", server.url));
      expect(await page.text()).toContain("coffee for user-1");
      await server.stop();
    });

    it("refuses a page forced static, which would keep what it read after a forgetting", async () => {
      const server = await serve(app, "start", database);
      const { orderId } = await postOrder(server.url, "tea");
      expect((await fetch(`${server.url}/orders/${orderId}`)).status).toBe(200);
      expect((await fetch(`${server.url}/forced/${orderId}`)).status).toBe(500);
      expect(server.output()).toContain("Bounda was called from a route forced static");
      await server.stop();
    });

    it("runs one app however many routes load it, and with the server, what was pending without a visit", async () => {
      const server = await serve(app, "start", database);
      expect(await postOrder(server.url, "tea")).toMatchObject({
        product: "tea",
        placedBy: "partner",
      });
      await fetch(`${server.url}/orders/none`);
      expect(server.output().match(/bounda app created/g)).toHaveLength(1);
      await server.stop();
      const before = confirmations(database);

      const restarted = await serve(app, "start", database);
      await expect.poll(() => confirmations(database), { timeout: 20_000 }).toBeGreaterThan(before);
      await restarted.stop();
    });
  },
);

describe.skipIf(ON_BUN)("a Next.js app under next dev", () => {
  it("generates the project and serves it", { timeout: 120_000 }, async () => {
    const app = await install();
    const server = await serve(app, "dev", join(app, "app.db"));
    expect(await postOrder(server.url, "tea")).toMatchObject({ product: "tea" });
    await server.stop();
  });
});
