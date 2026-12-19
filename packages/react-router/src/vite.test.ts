import { EventEmitter } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFixedClock, type FixedClock, type Registry } from "@bounda-dev/core";
import {
  createServer,
  type Logger,
  normalizePath,
  type Plugin,
  type ResolvedConfig,
  type ViteDevServer,
} from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bounda } from "./vite.ts";
import { createBoundaPlugin } from "./vite-plugin.ts";

// What the next generation does: it starts once `before` resolves, and once it has written the
// project, calls `written` and returns once `after` resolves, as a generation inferring state takes
// seconds to.
interface Step {
  readonly before?: Promise<void>;
  readonly written?: () => void;
  readonly after?: Promise<void>;
}

const { steps } = vi.hoisted(() => ({ steps: [] as Step[] }));

vi.mock("@bounda-dev/cli", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bounda-dev/cli")>();
  return {
    ...actual,
    generate: async (args: Parameters<typeof actual.generate>[0]) => {
      const step = steps.shift();
      await step?.before;
      const report = await actual.generate(args);
      step?.written?.();
      await step?.after;
      return report;
    },
  };
});

const gate = () => {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

const repoRoot = resolve(import.meta.dirname, "../../..");
const fixtures = join(repoRoot, "packages/core/test-types/fixtures");
const temporary: string[] = [];

// Inferring the state of an aggregate without state.ts starts TypeScript's API, a native process
// that takes every core: the generator's own tests measured it past 5 s on a loaded Windows runner.
const INFERENCE_TIMEOUT_MS = 30_000;

// Starting the plugin imports the generator, which Vitest transforms on its first import, about a
// second alone, then writes the project's generated files, tens of milliseconds alone: a case that
// generates four times took 6.5 s on a loaded runner. The import runs once before the cases, and
// each case has the time its disk work takes under load.
const GENERATION_TIMEOUT_MS = 30_000;

beforeAll(async () => {
  await import("@bounda-dev/cli");
}, GENERATION_TIMEOUT_MS);

afterAll(async () => {
  await Promise.all(temporary.map((directory) => rm(directory, { recursive: true, force: true })));
});

afterEach(() => {
  steps.length = 0;
});

const project = async (fixture = "order-app"): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-vite-"));
  temporary.push(root);
  await cp(join(fixtures, fixture, "app"), join(root, "app"), {
    recursive: true,
    filter: (source) => !source.includes("/+types"),
  });
  await writeFile(
    join(root, "app/entry.server.tsx"),
    'export { handleError } from "@bounda-dev/react-router/app";\n',
  );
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
      include: [".", ".bounda/**/*"],
    }),
  );
  return root;
};

interface Recorded {
  readonly logger: Logger;
  readonly warnings: string[];
  readonly errors: string[];
}

const recordingLogger = (): Recorded => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const logger = {
    info: () => undefined,
    warn: (message: string) => void warnings.push(message),
    warnOnce: (message: string) => void warnings.push(message),
    error: (message: string) => void errors.push(message),
    clearScreen: () => undefined,
    hasErrorLogged: () => false,
    hasWarned: false,
  } as unknown as Logger;
  return { logger, warnings, errors };
};

type Hook<Name extends keyof Plugin> = Extract<Plugin[Name], (...args: never[]) => unknown>;

const hookOf = <Name extends keyof Plugin>(plugin: Plugin, name: Name): Hook<Name> => {
  const hook = plugin[name];
  return (typeof hook === "function" ? hook : (hook as { handler: unknown }).handler) as Hook<Name>;
};

interface Harness {
  readonly plugin: Plugin;
  readonly recorded: Recorded;
  readonly configure: (command: "serve" | "build") => void;
  readonly start: (watchMode?: boolean) => Promise<void>;
  readonly load: (id: string, consumer: "client" | "server") => unknown;
  readonly resolve: (id: string) => unknown;
  readonly serve: () => EventEmitter;
  // What Vite does with a changed file before it invalidates the modules that import it.
  readonly change: (file: string) => Promise<void>;
  // The files whose modules the plugin invalidated, in each environment.
  readonly invalidated: string[];
  readonly close: () => Promise<void>;
  readonly clock: FixedClock;
}

const harness = (root: string, options?: Parameters<typeof bounda>[0]): Harness => {
  const clock = createFixedClock();
  const plugin = createBoundaPlugin({ ...options, clock });
  const recorded = recordingLogger();
  const invalidated: string[] = [];
  // An environment's module graph, which holds one module for each file.
  const moduleGraph = {
    getModulesByFile: (file: string) => new Set([{ file }]),
    invalidateModule: ({ file }: { readonly file: string }) => void invalidated.push(file),
  };
  return {
    plugin,
    recorded,
    clock,
    invalidated,
    change: async (file) => {
      const watchChange = hookOf(plugin, "watchChange") as (
        this: unknown,
        id: string,
        change: { readonly event: "update" },
      ) => Promise<void>;
      await watchChange.call({}, file, { event: "update" });
    },
    close: async () => {
      const closeBundle = hookOf(plugin, "closeBundle") as (this: unknown) => Promise<void>;
      await closeBundle.call({});
    },
    configure: (command) => {
      const configResolved = hookOf(plugin, "configResolved") as (
        this: unknown,
        config: ResolvedConfig,
      ) => void;
      configResolved.call({}, { root, command, logger: recorded.logger } as ResolvedConfig);
    },
    start: async (watchMode = false) => {
      const buildStart = hookOf(plugin, "buildStart") as (this: unknown) => Promise<void>;
      await buildStart.call({ meta: { watchMode } });
    },
    load: (id, consumer) => {
      const load = hookOf(plugin, "load") as (this: unknown, id: string) => unknown;
      // Vite hands a hook a file's id with `/`, on Windows too.
      return load.call({ environment: { config: { consumer } } }, normalizePath(id));
    },
    resolve: (id) => {
      const resolveId = hookOf(plugin, "resolveId") as (this: unknown, id: string) => unknown;
      return resolveId.call({}, id);
    },
    serve: () => {
      const watcher = new EventEmitter();
      const configureServer = hookOf(plugin, "configureServer") as (
        this: unknown,
        server: ViteDevServer,
      ) => void;
      const environments = { client: { moduleGraph }, ssr: { moduleGraph } };
      configureServer.call({}, { watcher, environments } as unknown as ViteDevServer);
      return watcher;
    },
  };
};

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const until = async (condition: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await settle(25);
  }
};

describe("bounda() Vite plugin", { timeout: GENERATION_TIMEOUT_MS }, () => {
  it("resolves the app module and nothing else, before Vite's own resolver", () => {
    const { plugin, resolve: resolveId } = harness("/project");
    expect(plugin.name).toBe("bounda");
    expect(plugin.enforce).toBe("pre");
    expect(resolveId("@bounda-dev/react-router/app")).toBe("\0@bounda-dev/react-router/app");
    expect(resolveId("@bounda-dev/react-router")).toBeNull();
    expect(resolveId("./app.ts")).toBeNull();
  });

  it("keeps the package inside the server bundle and out of the client pre-bundle", () => {
    const plugin = bounda();
    const configEnvironment = hookOf(plugin, "configEnvironment") as unknown as (
      this: unknown,
      name: string,
      config: { readonly resolve?: { readonly conditions?: readonly string[] } },
    ) => {
      readonly resolve?: { readonly noExternal?: readonly RegExp[] };
      readonly optimizeDeps?: {
        readonly exclude?: readonly string[];
        readonly include?: readonly string[];
      };
    };
    const server = configEnvironment.call({}, "ssr", { resolve: { conditions: ["node"] } });
    const pattern = server.resolve?.noExternal?.[0] as RegExp;
    expect(pattern.test("@bounda-dev/react-router/app")).toBe(true);
    expect(pattern.test("@bounda-dev/react-router")).toBe(true);
    expect(pattern.test("@bounda-dev/react-router-other")).toBe(false);
    expect(pattern.test("not-@bounda-dev/react-router")).toBe(false);
    expect(server.optimizeDeps).toBeUndefined();
    expect(configEnvironment.call({}, "ssr", {}).optimizeDeps).toBeUndefined();
    expect(configEnvironment.call({}, "ssr", { resolve: {} }).optimizeDeps).toBeUndefined();
    const client = configEnvironment.call({}, "client", {});
    expect(client.optimizeDeps?.exclude).toEqual(["@bounda-dev/react-router"]);
    expect(client.resolve).toBeUndefined();
  });

  it("pre-bundles the host where the server runs in a Worker", () => {
    const configEnvironment = hookOf(bounda(), "configEnvironment") as unknown as (
      this: unknown,
      name: string,
      config: { readonly resolve?: { readonly conditions?: readonly string[] } },
    ) => {
      readonly resolve?: { readonly noExternal?: readonly RegExp[] };
      readonly optimizeDeps?: { readonly include?: readonly string[] };
    };
    const worker = configEnvironment.call({}, "ssr", {
      resolve: { conditions: ["workerd", "worker", "module", "browser"] },
    });
    expect(worker.optimizeDeps?.include).toEqual(["@bounda-dev/react-router/host"]);
    expect(worker.resolve?.noExternal?.[0]?.test("@bounda-dev/react-router/host")).toBe(true);
  });

  it("serves the server module wired to the project's registry and configuration, reading its own writes", () => {
    const { configure, load } = harness("/project");
    configure("serve");
    const code = load("\0@bounda-dev/react-router/app", "server");
    expect(code).toBe(
      [
        'import { createHost } from "@bounda-dev/react-router/host";',
        'import { registry } from "/project/.bounda/registry.ts";',
        "",
        "export const { bounda, boundaMiddleware, dispose, handleError } = createHost({",
        '  root: "/project",',
        '  errorText: "include",',
        "  registry,",
        '  importConfig: () => import("/project/bounda.config.ts"),',
        '  consistency: "read-your-writes",',
        "});",
        'export { failure, personalDataExportResponse, tenantExportResponse } from "@bounda-dev/react-router/host";',
        "",
      ].join("\n"),
    );
    expect(load("\0other", "server")).toBeNull();
  });

  it("leaves the root of a build to the directory it runs from", () => {
    const { configure, load } = harness("/project");
    configure("build");
    const code = load("\0@bounda-dev/react-router/app", "server") as string;
    expect(code).toContain(
      'createHost({\n  registry,\n  importConfig: () => import("/project/bounda.config.ts"),',
    );
    expect(code).not.toContain("root:");
    expect(code).not.toContain("errorText");
  });

  it("passes the consistency option through", () => {
    const { configure, load } = harness("/project", { consistency: "eventual" });
    configure("serve");
    expect(load("\0@bounda-dev/react-router/app", "server")).toContain('consistency: "eventual"');
  });

  it("passes the bound of tenants' apps through, and leaves it out when not given", () => {
    const bounded = harness("/project", { tenantApps: { max: 5, idleMs: 1_000 } });
    bounded.configure("serve");
    expect(bounded.load("\0@bounda-dev/react-router/app", "server")).toContain(
      "tenantApps: { max: 5, idleMs: 1000 },",
    );
    const forever = harness("/project", { tenantApps: { idleMs: Number.POSITIVE_INFINITY } });
    forever.configure("serve");
    expect(forever.load("\0@bounda-dev/react-router/app", "server")).toContain(
      "tenantApps: { idleMs: Infinity },",
    );
    const plain = harness("/project", {});
    plain.configure("serve");
    expect(plain.load("\0@bounda-dev/react-router/app", "server")).not.toContain("tenantApps");
  });

  it("serves the client a stub that fails loudly when touched", async () => {
    const { configure, load } = harness("/project");
    configure("serve");
    const code = load("\0@bounda-dev/react-router/app", "client") as string;
    expect(code).toBe(
      [
        "const serverOnly = () => {",
        '  throw new Error("@bounda-dev/react-router/app is server-only: use it in loaders, actions and middleware, not in components");',
        "};",
        "export const bounda = new Proxy({}, { get: serverOnly });",
        "export const boundaMiddleware = serverOnly;",
        "export const dispose = serverOnly;",
        "export const handleError = serverOnly;",
        "export const failure = serverOnly;",
        "export const personalDataExportResponse = serverOnly;",
        "export const tenantExportResponse = serverOnly;",
        "",
      ].join("\n"),
    );
    const module = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
      bounda: { defaultValue?: unknown };
      boundaMiddleware: () => unknown;
      failure: () => unknown;
      handleError: () => unknown;
      personalDataExportResponse: () => unknown;
      tenantExportResponse: () => unknown;
    };
    expect(() => module.bounda.defaultValue).toThrow("server-only");
    expect(() => module.boundaMiddleware()).toThrow("server-only");
    expect(() => module.failure()).toThrow("server-only");
    expect(() => module.handleError()).toThrow("server-only");
    expect(() => module.personalDataExportResponse()).toThrow("server-only");
    expect(() => module.tenantExportResponse()).toThrow("server-only");
  });

  it("serves nothing before the config is resolved", () => {
    const { load } = harness("/project");
    expect(load("\0@bounda-dev/react-router/app", "server")).toBeNull();
  });

  it("generates the project when the build starts and reports inference warnings", {
    timeout: INFERENCE_TIMEOUT_MS,
  }, async () => {
    const root = await project("order-app-inferred");
    const { configure, start, recorded } = harness(root);
    configure("serve");
    await start();
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(true);
    expect(await exists(join(root, ".bounda/register.d.ts"))).toBe(true);
    expect(await exists(join(root, "app/domain/order/+types/order-placed.ts"))).toBe(true);
    expect(recorded.warnings.join("\n")).toContain("[bounda] warning: order:");
    expect(recorded.errors).toEqual([]);
  });

  it("generates once for every environment of a build, sharing one instance between them", async () => {
    const root = await project();
    const { plugin, configure, start } = harness(root);
    expect(plugin.sharedDuringBuild).toBe(true);
    configure("build");
    await start();
    await rm(join(root, ".bounda/registry.ts"));
    configure("build");
    await start();
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(false);
  });

  it("generates on every start of a watching build", async () => {
    const root = await project();
    const { configure, start } = harness(root);
    configure("build");
    await start(true);
    await rm(join(root, ".bounda/registry.ts"));
    await start(true);
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(true);
  });

  it("stays quiet when there is nothing to warn about", async () => {
    const root = await project();
    const { configure, start, recorded } = harness(root);
    configure("serve");
    await start();
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(true);
    expect(recorded.warnings).toEqual([]);
    expect(recorded.errors).toEqual([]);
  });

  it.each([
    ['export { handleError } from "@bounda-dev/react-router/app";', "entry.server.tsx", false],
    ['export { default, handleError } from "./server.ts";', "entry.server.ts", false],
    ["export function handleError() {}", "entry.server.jsx", false],
    ["export async function handleError() {}", "entry.server.mts", false],
    ["export const handleError = () => undefined;", "entry.server.js", false],
    ["export default function handleRequest() {}", "entry.server.tsx", true],
    ["const handleError = () => undefined;", "entry.server.tsx", true],
    [undefined, undefined, true],
  ] as const)(
    "warns once, on serve and build, unless the entry server exports handleError: %s in %s",
    async (source, file, warned) => {
      const root = await project();
      await rm(join(root, "app/entry.server.tsx"));
      if (source !== undefined && file !== undefined) {
        await writeFile(join(root, "app", file), `${source}\n`);
      }
      for (const command of ["serve", "build"] as const) {
        const { configure, start, recorded } = harness(root);
        configure(command);
        await start(true);
        await start(true);
        expect(recorded.warnings).toEqual(
          warned
            ? [
                `[bounda] ${file === undefined ? "app/entry.server.tsx is missing" : `app/${file} does not export handleError`}, so React Router logs the message and the stack of whatever a loader, an action or the render throws, and a message may quote personal data. Export Bounda's from it: export { handleError } from "@bounda-dev/react-router/app"; see https://docs.bounda.dev/guides/react-router-hosting/#logging-errors`,
              ]
            : [],
        );
      }
    },
  );

  it("warns that the entry server is missing in a project without an app directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "bounda-vite-"));
    temporary.push(root);
    const { configure, start, recorded } = harness(root);
    configure("serve");
    await start().catch(() => undefined);
    expect(recorded.warnings[0]).toMatch(/^\[bounda\] app\/entry\.server\.tsx is missing, /);
  });

  it("does nothing at build start before the config is resolved", async () => {
    const root = await project();
    const { start } = harness(root);
    await start();
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(false);
  });

  it("logs convention problems in dev and fails the build with them", async () => {
    const root = await project();
    await writeFile(
      join(root, "app/domain/order/BadName.ts"),
      "export const evolve = () => ({});\n",
    );
    const dev = harness(root);
    dev.configure("serve");
    await dev.start();
    expect(dev.recorded.errors.join("\n")).toContain("app/domain/order/BadName.ts");

    const build = harness(root);
    build.configure("build");
    await expect(build.start()).rejects.toThrow("problem");
  });

  it("regenerates after a burst of changes under domain/ and read/, ignoring the rest", async () => {
    const root = await project();
    const { configure, start, serve, recorded, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();

    await writeFile(
      join(root, "app/domain/order/order-shipped.ts"),
      'import type { Event } from "./+types/order-shipped";\n\nexport const evolve = ({ state }: Event.EvolveArgs) => state;\n',
    );
    watcher.emit("add", join(root, "app/domain/order/order-shipped.ts"));
    watcher.emit("change", join(root, "app/domain/order/order-shipped.ts"));
    expect(clock.pending()).toBe(1);
    clock.advance(20);
    await until(() => exists(join(root, "app/domain/order/+types/order-shipped.ts")));
    await until(async () =>
      (await readFile(join(root, ".bounda/registry.ts"), "utf8")).includes("order-shipped"),
    );

    watcher.emit("change", join(root, "app/domain/order/+types/order-shipped.ts"));
    watcher.emit("change", join(root, "app/routes/home.tsx"));
    watcher.emit("change", join(root, "bounda.config.ts"));
    await rm(join(root, "app/domain/order/order-shipped.ts"));
    expect(clock.pending()).toBe(0);
    expect(await exists(join(root, "app/domain/order/+types/order-shipped.ts"))).toBe(true);

    watcher.emit("unlink", join(root, "app/domain/order/order-shipped.ts"));
    clock.advance(20);
    await until(
      async () => !(await exists(join(root, "app/domain/order/+types/order-shipped.ts"))),
    );
    expect(recorded.errors).toEqual([]);
    await close();
  });

  it("regenerates when bounda.personal-data.ts or bounda.audit.ts at the root changes, and only there", async () => {
    const root = await project();
    const { configure, start, serve, recorded, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();
    const registry = () => readFile(join(root, ".bounda/registry.ts"), "utf8");

    for (const file of [
      "app/bounda.audit.ts",
      "app/bounda.personal-data.ts",
      "other/bounda.personal-data.ts",
      "bounda.audit.tsx",
    ]) {
      watcher.emit("change", join(root, file));
    }
    expect(clock.pending()).toBe(0);

    for (const file of ["bounda.personal-data.ts", "bounda.audit.ts"]) {
      await writeFile(join(root, file), "export {};\n");
      watcher.emit("add", join(root, file));
      expect(clock.pending()).toBe(1);
      clock.advance(20);
      await until(async () => (await registry()).includes(`../${file}`));
      await rm(join(root, file));
      watcher.emit("unlink", join(root, file));
      expect(clock.pending()).toBe(1);
      clock.advance(20);
      await until(async () => !(await registry()).includes(`../${file}`));
    }
    expect(recorded.errors).toEqual([]);
    await close();
  });

  it("waits 100 ms of quiet before regenerating when no debounce is given", async () => {
    const root = await project();
    const { configure, start, serve, clock, close } = harness(root);
    configure("serve");
    await start();
    const watcher = serve();

    watcher.emit("change", join(root, "app/domain/order/order-paid.ts"));
    clock.advance(99);
    expect(clock.pending()).toBe(1);
    clock.advance(1);
    expect(clock.pending()).toBe(0);
    await close();
  });

  it("ignores changes outside domain/ and read/, and events before the config is resolved", async () => {
    const root = await project();
    const early = harness(root, { debounceMs: 20 });
    const earlyWatcher = early.serve();
    expect(() =>
      earlyWatcher.emit("change", join(root, "app/domain/order/order-paid.ts")),
    ).not.toThrow();
    expect(early.clock.pending()).toBe(0);
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(false);

    const { configure, start, serve, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();
    await rm(join(root, ".bounda/registry.ts"));
    for (const file of [
      "app/routes/home.tsx",
      "app/root.tsx",
      "bounda.config.ts",
      "app/domain/order/+types/order-paid.ts",
      "application/domain/order/order-paid.ts",
    ]) {
      watcher.emit("change", join(root, file));
    }
    expect(clock.pending()).toBe(0);
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(false);

    await mkdir(join(root, "app/read/summary"), { recursive: true });
    await writeFile(join(root, "app/read/summary/view.ts"), "export const fields = () => ({});\n");
    watcher.emit("addDir", join(root, "app/read/summary"));
    expect(clock.pending()).toBe(1);
    clock.advance(20);
    await until(() => exists(join(root, "app/read/summary/+types/view.ts")));
    expect(await exists(join(root, ".bounda/registry.ts"))).toBe(true);
    await close();
  });

  it("reports a generator failure that is not about conventions and keeps watching", async () => {
    const root = await project();
    const { configure, start, serve, change, recorded, clock, close } = harness(root, {
      debounceMs: 20,
    });
    configure("serve");
    await start();
    const watcher = serve();

    await rm(join(root, ".bounda"), { recursive: true });
    await writeFile(join(root, ".bounda"), "not a directory\n");
    // Vite waits for the change to settle, failed or not.
    const failing = change(join(root, "app/domain/order/order-paid.ts"));
    clock.advance(20);
    await failing;
    expect(recorded.errors[0]).toMatch(/^\[bounda\] .*(ENOTDIR|EEXIST|not a directory)/i);

    await rm(join(root, ".bounda"));
    watcher.emit("change", join(root, "app/domain/order/order-paid.ts"));
    clock.advance(20);
    await until(() => exists(join(root, ".bounda/registry.ts")));
    await close();
  });

  it("keeps serving after a change that breaks a convention, and recovers", async () => {
    const root = await project();
    const { configure, start, serve, recorded, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();

    await writeFile(join(root, "app/domain/order/Loose.ts"), "export const evolve = () => ({});\n");
    watcher.emit("add", join(root, "app/domain/order/Loose.ts"));
    clock.advance(20);
    await until(async () => recorded.errors.join("\n").includes("Loose.ts"));
    expect(recorded.errors[0]).toMatch(/^\[bounda\] error: 1 problem in the project layout\n/);

    await rm(join(root, "app/domain/order/Loose.ts"));
    await rm(join(root, ".bounda/registry.ts"));
    watcher.emit("unlink", join(root, "app/domain/order/Loose.ts"));
    clock.advance(20);
    await until(() => exists(join(root, ".bounda/registry.ts")));
    await close();
  });

  it("rewrites the registry before Vite invalidates a changed module, and has Vite read it anew", async () => {
    const root = await project();
    const { configure, start, serve, change, invalidated, recorded, clock, close } = harness(root, {
      debounceMs: 20,
    });
    configure("serve");
    await start();
    serve();
    const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
    const registry = join(root, ".bounda/registry.ts");
    await writeFile(
      policy,
      (await readFile(policy, "utf8")).replace(
        '["OrderPaid", "OrderCancelled"]',
        '["OrderPaid", "OrderCancelled", "OrderPlaced"]',
      ),
    );
    let changed = false;
    const changing = change(policy).then(() => {
      changed = true;
    });
    // As the environments of a dev server each ask, before the change has a regeneration.
    const again = change(policy);
    await settle(20);
    expect(changed).toBe(false);
    expect(clock.pending()).toBe(1);
    clock.advance(20);
    // The registry's own change, which the regeneration writes, waits for it too, while a change
    // the generator reads nothing of goes on at once.
    const invalidatedBefore = change(registry).then(() => [...invalidated]);
    await change(join(root, "app/routes/home.tsx"));
    expect(invalidated).toEqual([]);
    const both = [policy, registry, policy, registry].map((file) => normalizePath(file));
    expect(await invalidatedBefore).toEqual(both);
    await Promise.all([changing, again]);
    expect(await readFile(registry, "utf8")).toContain(
      'auditSettlement: { on: ["OrderPaid", "OrderCancelled", "OrderPlaced"] }',
    );
    expect(invalidated).toEqual(both);
    // So does one to the registry when no regeneration runs.
    await change(registry);
    expect(clock.pending()).toBe(0);
    expect(invalidated).toHaveLength(4);
    expect(recorded.errors).toEqual([]);
    await close();
  });

  it("has a change to the registry wait for every regeneration started before it", async () => {
    const root = await project();
    const { configure, start, serve, change, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    serve();
    const held = gate();
    steps.push({}, { after: held.opened });
    const first = change(join(root, "app/domain/order/order-paid.ts"));
    clock.advance(20);
    const second = change(join(root, "app/domain/order/order-placed.ts"));
    clock.advance(20);
    await first;
    // The registry the first regeneration wrote changes while the second waits its turn or runs.
    let changed = false;
    const registryChanged = change(join(root, ".bounda/registry.ts")).then(() => {
      changed = true;
    });
    await settle(50);
    expect(changed).toBe(false);
    held.open();
    await Promise.all([registryChanged, second]);
    await close();
  });

  it("never has a dev server read a changed module beside the registry written before it, nor the other way", async () => {
    const root = await project();
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [bounda({ debounceMs: 20 })],
      // The project's modules import core, which a project installs.
      resolve: { alias: { "@bounda-dev/core": join(repoRoot, "packages/core/dist/index.js") } },
      server: { middlewareMode: true, ws: false },
      appType: "custom",
    });
    try {
      await server.pluginContainer.buildStart({});
      const registry = join(root, ".bounda/registry.ts");
      // What the module exports as `on`, and what the registry says the generator read of it.
      const read = async () => {
        const loaded = (await server.ssrLoadModule(registry)) as { readonly registry: Registry };
        const order = loaded.registry.aggregates.order;
        return [
          JSON.stringify(order?.policies.auditSettlement?.module.on),
          JSON.stringify(order?.literals?.policies?.auditSettlement?.on),
        ];
      };
      expect(await read()).toEqual([
        '["OrderPaid","OrderCancelled"]',
        '["OrderPaid","OrderCancelled"]',
      ]);
      const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
      await writeFile(
        policy,
        (await readFile(policy, "utf8")).replace(
          '["OrderPaid", "OrderCancelled"]',
          '["OrderPaid", "OrderCancelled", "OrderPlaced"]',
        ),
      );
      const edited = '["OrderPaid","OrderCancelled","OrderPlaced"]';
      const apart: (string | undefined)[][] = [];
      let after = 0;
      // Read as requests would, until the edit is in and for as long again.
      for (const deadline = Date.now() + 10_000; Date.now() < deadline && after < 100; ) {
        const [exported, generated] = await read();
        if (exported !== generated) apart.push([exported, generated]);
        if (exported === edited && generated === edited) after += 1;
        await settle(2);
      }
      expect(after).toBe(100);
      expect(apart).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("never has a dev server read a module saved again while the generator ran beside the registry written for the save before", async () => {
    const root = await project();
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [bounda({ debounceMs: 20 })],
      resolve: { alias: { "@bounda-dev/core": join(repoRoot, "packages/core/dist/index.js") } },
      server: { middlewareMode: true, ws: false },
      appType: "custom",
    });
    try {
      await server.pluginContainer.buildStart({});
      const registry = join(root, ".bounda/registry.ts");
      const read = async () => {
        const loaded = (await server.ssrLoadModule(registry)) as { readonly registry: Registry };
        const order = loaded.registry.aggregates.order;
        return [
          JSON.stringify(order?.policies.auditSettlement?.module.on),
          JSON.stringify(order?.literals?.policies?.auditSettlement?.on),
        ];
      };
      expect(await read()).toEqual([
        '["OrderPaid","OrderCancelled"]',
        '["OrderPaid","OrderCancelled"]',
      ]);
      const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
      const text = await readFile(policy, "utf8");
      const written = gate();
      const first = gate();
      const second = gate();
      steps.push({ written: written.open, after: first.opened }, { before: second.opened });
      await writeFile(
        policy,
        text.replace(
          '["OrderPaid", "OrderCancelled"]',
          '["OrderPaid", "OrderCancelled", "OrderPlaced"]',
        ),
      );
      await written.opened;
      // Saved again while the generation for the first save still runs.
      await writeFile(policy, text.replace('["OrderPaid", "OrderCancelled"]', '["OrderPaid"]'));
      await settle(200);
      first.open();
      const apart: (string | undefined)[][] = [];
      // Read as requests would while the generation for the second save waits, and after it.
      for (const deadline = Date.now() + 500; Date.now() < deadline; await settle(5)) {
        const [exported, generated] = await read();
        if (exported !== generated) apart.push([exported, generated]);
      }
      second.open();
      let after = 0;
      for (const deadline = Date.now() + 10_000; Date.now() < deadline && after < 50; ) {
        const [exported, generated] = await read();
        if (exported !== generated) apart.push([exported, generated]);
        if (exported === '["OrderPaid"]' && generated === '["OrderPaid"]') after += 1;
        await settle(5);
      }
      expect(after).toBe(50);
      expect(apart).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("regenerates again for a file saved while the generator ran, and has Vite read it only then", async () => {
    const root = await project();
    const { configure, start, serve, change, invalidated, load, clock, close } = harness(root, {
      debounceMs: 20,
    });
    configure("serve");
    await start();
    serve();
    const paid = join(root, "app/domain/order/order-paid.ts");
    const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
    const registry = join(root, ".bounda/registry.ts");
    const original = await readFile(policy, "utf8");
    const written = gate();
    const held = gate();
    steps.push({ written: written.open, after: held.opened });
    let changed = false;
    const changing = change(paid).then(() => {
      changed = true;
    });
    clock.advance(20);
    await written.opened;
    // Saved once the generator has read it, before the watcher tells of it, if it ever does.
    const edited = original.replace('["OrderPaid", "OrderCancelled"]', '["OrderPaid"]');
    await writeFile(policy, edited);
    held.open();
    await until(async () => clock.pending() === 1);
    expect(invalidated).toEqual([]);
    expect(changed).toBe(false);
    expect(load(policy, "server")).toBe(original);
    clock.advance(20);
    await changing;
    expect(load(policy, "server")).toBe(edited);
    expect(load(registry, "server")).toContain('auditSettlement: { on: ["OrderPaid"] }');
    const both = [policy, registry].map((file) => normalizePath(file));
    expect(invalidated).toEqual([...both, ...both]);
    await close();
  });

  it("regenerates again for a file saved while the dev server's first generation ran", async () => {
    const root = await project();
    const { configure, start, serve, change, load, clock, close } = harness(root, {
      debounceMs: 20,
    });
    const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
    configure("serve");
    serve();
    const written = gate();
    const held = gate();
    steps.push({ written: written.open, after: held.opened });
    const starting = start();
    await written.opened;
    const edited = (await readFile(policy, "utf8")).replace(
      '["OrderPaid", "OrderCancelled"]',
      '["OrderPaid"]',
    );
    await writeFile(policy, edited);
    held.open();
    await starting;
    expect(load(policy, "server")).toBeNull();
    expect(clock.pending()).toBe(1);
    const changing = change(policy);
    clock.advance(20);
    await changing;
    expect(load(policy, "server")).toBe(edited);
    await close();
  });

  it("has Vite read the files the generator reads as the last generation that wrote the project read them", async () => {
    const root = await project();
    const { configure, start, serve, change, invalidated, load, recorded, clock, close } = harness(
      root,
      { debounceMs: 20 },
    );
    const policy = join(root, "app/domain/order/policies/audit-settlement.ts");
    const registry = join(root, ".bounda/registry.ts");
    const original = await readFile(policy, "utf8");
    const rootFiles = ["bounda.personal-data.ts", "bounda.audit.ts"];
    for (const file of rootFiles) await cp(join(fixtures, "order-app", file), join(root, file));
    configure("serve");
    expect(load(policy, "server")).toBeNull();
    await start();
    serve();
    expect(load(policy, "server")).toBe(original);
    expect(load(registry, "server")).toBe(await readFile(registry, "utf8"));
    for (const file of rootFiles) {
      expect(load(join(root, file), "server")).toBe(await readFile(join(root, file), "utf8"));
    }
    // What Vite reads otherwise, or with a query, comes from the disk.
    expect(load(join(root, "app/routes/home.tsx"), "server")).toBeNull();
    expect(load(`${normalizePath(policy)}?raw`, "server")).toBeNull();
    expect(load(join(root, "app/domain/order/+types/order-paid.ts"), "server")).toBeNull();
    // Saved with no word from the watcher: what the next generation reads with the rest.
    const edited = original.replace('["OrderPaid", "OrderCancelled"]', '["OrderPaid"]');
    await writeFile(policy, edited);
    expect(load(policy, "server")).toBe(original);
    const changing = change(join(root, "app/domain/order/order-paid.ts"));
    clock.advance(20);
    await changing;
    expect(load(policy, "server")).toBe(edited);
    const both = [policy, registry].map((file) => normalizePath(file));
    expect(invalidated).toEqual([...both, ...both]);
    // A layout that breaks a convention leaves the app on what the last generation read.
    const loose = join(root, "app/domain/order/Loose.ts");
    await writeFile(loose, "export const evolve = () => ({});\n");
    await writeFile(policy, original);
    const breaking = change(loose);
    clock.advance(20);
    await breaking;
    expect(recorded.errors.join("\n")).toContain("Loose.ts");
    expect(load(policy, "server")).toBe(edited);
    expect(invalidated).toHaveLength(4);
    await rm(loose);
    const fixing = change(loose);
    clock.advance(20);
    await fixing;
    expect(load(policy, "server")).toBe(original);
    expect(load(registry, "server")).toContain(
      'auditSettlement: { on: ["OrderPaid", "OrderCancelled"] }',
    );
    await close();
  });

  it("lets every change it holds go on when the server closes", async () => {
    const root = await project();
    const { configure, start, serve, change, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    serve();
    const changing = change(join(root, "app/domain/order/order-paid.ts"));
    expect(clock.pending()).toBe(1);
    await close();
    await expect(changing).resolves.toBeUndefined();
    // Before a dev server, as in a watching build, it regenerates nothing on a change.
    const building = harness(root, { debounceMs: 20 });
    building.configure("build");
    await building.change(join(root, "app/domain/order/order-paid.ts"));
    expect(building.clock.pending()).toBe(0);
  });

  it("drops a regeneration still waiting when the server closes", async () => {
    const root = await project();
    const { configure, start, serve, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();
    await writeFile(
      join(root, "app/domain/order/order-shipped.ts"),
      "export const evolve = () => ({});\n",
    );
    watcher.emit("add", join(root, "app/domain/order/order-shipped.ts"));
    expect(clock.pending()).toBe(1);
    await close();
    expect(clock.pending()).toBe(0);
    clock.advance(20);
    await close();
    expect(await exists(join(root, "app/domain/order/+types/order-shipped.ts"))).toBe(false);
  });

  it("waits for the regeneration in flight when the server closes", async () => {
    const root = await project();
    const { configure, start, serve, clock, close } = harness(root, { debounceMs: 20 });
    configure("serve");
    await start();
    const watcher = serve();
    await writeFile(
      join(root, "app/domain/order/order-shipped.ts"),
      "export const evolve = () => ({});\n",
    );
    watcher.emit("add", join(root, "app/domain/order/order-shipped.ts"));
    clock.advance(20);
    await close();
    expect(await exists(join(root, "app/domain/order/+types/order-shipped.ts"))).toBe(true);
    expect(
      (await readFile(join(root, ".bounda/registry.ts"), "utf8")).includes("order-shipped"),
    ).toBe(true);
  });

  it("is the same plugin behind the public bounda(), with its options, on the wall clock", async () => {
    const root = await project();
    const plugin = bounda({ consistency: "eventual" });
    const recorded = recordingLogger();
    expect(plugin.name).toBe("bounda");
    expect(plugin.enforce).toBe("pre");
    const configResolved = hookOf(plugin, "configResolved") as (
      this: unknown,
      config: ResolvedConfig,
    ) => void;
    configResolved.call({}, { root, command: "serve", logger: recorded.logger } as ResolvedConfig);
    const load = hookOf(plugin, "load") as (this: unknown, id: string) => unknown;
    const resolveId = hookOf(plugin, "resolveId") as (this: unknown, id: string) => unknown;
    const server = load.call(
      { environment: { config: { consumer: "server" } } },
      resolveId.call({}, "@bounda-dev/react-router/app") as string,
    );
    expect(server).toContain('consistency: "eventual"');

    const watcher = new EventEmitter();
    const configureServer = hookOf(plugin, "configureServer") as (
      this: unknown,
      server: ViteDevServer,
    ) => void;
    configureServer.call({}, { watcher } as unknown as ViteDevServer);
    expect(() =>
      watcher.emit("change", join(root, "app/domain/order/order-paid.ts")),
    ).not.toThrow();
    const closeBundle = hookOf(plugin, "closeBundle") as (this: unknown) => Promise<void>;
    await closeBundle.call({});
    expect(recorded.errors).toEqual([]);
  });
});
