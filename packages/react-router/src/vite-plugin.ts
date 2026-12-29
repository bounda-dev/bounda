import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Clock, Consistency } from "@bounda-dev/core";
import type { TenantAppsOptions } from "@bounda-dev/core/host";
import { type Logger, normalizePath, type Plugin, type ViteDevServer } from "vite";
import { APP_MODULE_ID } from "./app-module.ts";
import type { BoundaVitePluginOptions } from "./vite.ts";

export interface CreateBoundaPluginArgs extends BoundaVitePluginOptions {
  readonly clock: Clock;
}

export interface CreateBoundaPluginFunction {
  (args: CreateBoundaPluginArgs): Plugin;
}

const RESOLVED_ID = `\0${APP_MODULE_ID}`;
const PACKAGE_ID = "@bounda-dev/react-router";
const HOST_ID = `${PACKAGE_ID}/host`;
/**
 * Vite externalises `node_modules` on the server, and Node loads an external import without
 * asking any plugin, so `resolveId` would never serve the app module. `noExternal` matches the
 * package, not the subpath. A workspace link is never external, so only an install from a
 * registry shows it.
 */
const PACKAGE_PATTERN = /^@bounda-dev\/react-router(\/|$)/;
const APP_DIRECTORY = "app";
const CONFIG_FILE = "bounda.config.ts";
const REGISTRY_FILE = ".bounda/registry.ts";
const WATCHED = ["domain", "read"];
// What the generator reads at the root, beside the configuration.
const ROOT_FILES = ["bounda.personal-data.ts", "bounda.audit.ts"];
const ENTRY_SERVER = /^entry\.server\.[cm]?[jt]sx?$/;
const EXPORTS_HANDLE_ERROR =
  /export\s+(?:async\s+)?(?:function\*?|const|let|var)\s+handleError\b|export\s*\{[^}]*\bhandleError\b[^}]*\}/;
const LOGGING_ERRORS = "https://docs.bounda.dev/guides/react-router-hosting/#logging-errors";
const EVENTS = ["add", "change", "unlink", "addDir", "unlinkDir"] as const;
// What Vite reads as a module's text, which it may take from the plugin.
const MODULE_FILE = /\.(?:[cm]?[jt]sx?|json)$/;

/**
 * The registry and the configuration are imported here rather than by the host, so that Vite
 * re-evaluates this module, and the app reboots, whenever either changes, and so that a build
 * bundles both. In Node the configuration is imported once `boot` has loaded `.env`, which it may
 * read. Only the dev server pins `root`, since a build runs wherever it is deployed, from the
 * working directory, and logs the text of errors unless the configuration says otherwise. The
 * `workerd` condition picks the Cloudflare host. Paths go in with `/`, Vite's form on every
 * platform.
 */
// As JavaScript, so an `idleMs` of `Infinity`, which JSON cannot hold, means never.
const tenantAppsLiteral = ({ max, idleMs }: TenantAppsOptions): string =>
  `{ ${[
    ...(max === undefined ? [] : [`max: ${max}`]),
    ...(idleMs === undefined ? [] : [`idleMs: ${idleMs}`]),
  ].join(", ")} }`;

const serverModule = (
  { root, command }: Generation,
  consistency: Consistency,
  tenantApps: TenantAppsOptions | undefined,
): string =>
  [
    `import { createHost } from ${JSON.stringify(HOST_ID)};`,
    `import { registry } from ${JSON.stringify(normalizePath(join(root, REGISTRY_FILE)))};`,
    "",
    "export const { bounda, boundaMiddleware, dispose, handleError } = createHost({",
    ...(command === "serve" ? [`  root: ${JSON.stringify(root)},`, '  errorText: "include",'] : []),
    "  registry,",
    `  importConfig: () => import(${JSON.stringify(normalizePath(join(root, CONFIG_FILE)))}),`,
    `  consistency: ${JSON.stringify(consistency)},`,
    ...(tenantApps === undefined ? [] : [`  tenantApps: ${tenantAppsLiteral(tenantApps)},`]),
    "});",
    `export { failure, personalDataExportResponse, tenantExportResponse } from ${JSON.stringify(HOST_ID)};`,
    "",
  ].join("\n");

const clientModule = (): string =>
  [
    "const serverOnly = () => {",
    `  throw new Error(${JSON.stringify(`${APP_MODULE_ID} is server-only: use it in loaders, actions and middleware, not in components`)});`,
    "};",
    "export const bounda = new Proxy({}, { get: serverOnly });",
    "export const boundaMiddleware = serverOnly;",
    "export const dispose = serverOnly;",
    "export const handleError = serverOnly;",
    "export const failure = serverOnly;",
    "export const personalDataExportResponse = serverOnly;",
    "export const tenantExportResponse = serverOnly;",
    "",
  ].join("\n");

interface Generation {
  readonly root: string;
  readonly logger: Logger;
  readonly command: "serve" | "build";
}

interface Regeneration extends Pick<Generation, "root" | "logger"> {
  readonly failOnConvention: boolean;
}

// Whether it wrote the project: not when a convention it logs is broken.
const regenerate = async ({ root, logger, failOnConvention }: Regeneration): Promise<boolean> => {
  const cli = await import("@bounda-dev/cli");
  try {
    const report = await cli.generate({ root });
    const warnings = cli.formatWarnings(report);
    if (warnings !== "") logger.warn(`[bounda] ${warnings}`);
    return true;
  } catch (error) {
    if (error instanceof cli.ConventionError && !failOnConvention) {
      logger.error(`[bounda] ${cli.formatConventionError({ error, root })}`);
      return false;
    }
    throw error;
  }
};

// What the generator reads, in Vite's form on both sides, so the watcher's separator, `\` on
// Windows, does not matter.
const isWatched = (root: string, file: string): boolean => {
  const path = normalizePath(file);
  return (
    ROOT_FILES.some((name) => path === normalizePath(join(root, name))) ||
    (WATCHED.some((directory) =>
      path.startsWith(`${normalizePath(join(root, APP_DIRECTORY, directory))}/`),
    ) &&
      !path.split("/").includes("+types"))
  );
};

// The text of every module the generator reads, and of the registry, last.
const sourcesOf = async (root: string): Promise<ReadonlyMap<string, string>> => {
  const listed = await Promise.all(
    WATCHED.map(async (directory) =>
      (
        await readdir(join(root, APP_DIRECTORY, directory), {
          recursive: true,
          withFileTypes: true,
        }).catch(() => [])
      )
        .filter((entry) => entry.isFile())
        .map(({ parentPath, name }) => join(parentPath, name)),
    ),
  );
  const files = [
    ...[...ROOT_FILES.map((name) => join(root, name)), ...listed.flat()].filter(
      (file) => MODULE_FILE.test(file) && isWatched(root, file),
    ),
    join(root, REGISTRY_FILE),
  ];
  const sources = await Promise.all(
    files.map(async (file) => {
      const text = await readFile(file, "utf8").catch(() => undefined);
      return text === undefined ? [] : [[normalizePath(file), text] as const];
    }),
  );
  return new Map(sources.flat());
};

const changedBetween = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): readonly string[] =>
  [...new Set([...before.keys(), ...after.keys()])].filter(
    (file) => before.get(file) !== after.get(file),
  );

const invalidate = (server: ViteDevServer, files: Iterable<string>): void => {
  for (const { moduleGraph } of Object.values(server.environments)) {
    for (const file of files) {
      for (const module of moduleGraph.getModulesByFile(file) ?? []) {
        moduleGraph.invalidateModule(module);
      }
    }
  }
};

// The changes one regeneration is for, settled once it has run.
interface Batch {
  readonly done: Promise<void>;
  readonly settle: () => void;
}

const batch = (): Batch => {
  let settle = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { done, settle };
};

// Without its own `handleError`, React Router logs every message and stack, in production too.
const checkEntryServer = async ({ root, logger }: Pick<Generation, "root" | "logger">) => {
  const directory = join(root, APP_DIRECTORY);
  const files = await readdir(directory).catch(() => undefined);
  const name = files?.find((file) => ENTRY_SERVER.test(file));
  if (
    name !== undefined &&
    EXPORTS_HANDLE_ERROR.test(String(await readFile(join(directory, name))))
  ) {
    return;
  }
  logger.warn(
    `[bounda] ${name === undefined ? `${APP_DIRECTORY}/entry.server.tsx is missing` : `${APP_DIRECTORY}/${name} does not export handleError`}, so React Router logs the message and the stack of whatever a loader, an action or the render throws, and a message may quote personal data. Export Bounda's from it: export { handleError } from "${APP_MODULE_ID}"; see ${LOGGING_ERRORS}`,
  );
};

export const createBoundaPlugin: CreateBoundaPluginFunction = ({
  consistency = "read-your-writes",
  debounceMs = 100,
  tenantApps,
  clock,
}) => {
  let generation: Generation | undefined;
  let generated: Promise<unknown> | undefined;
  let entryChecked = false;
  // Every regeneration that has started or waits its turn, run one after another.
  let queue: Promise<void> = Promise.resolve();
  let cancelPending: (() => void) | undefined;
  let server: ViteDevServer | undefined;
  // The changes waiting for quiet.
  let next: Batch | undefined;
  // The modules the generator reads and the registry, as the last generation of a dev server that
  // wrote the project read and wrote them, which Vite reads in their place: a request never starts
  // the app on a module beside a registry written for another version of it, which the start
  // refuses, however edits and generations interleave.
  let published: ReadonlyMap<string, string> | undefined;

  // Generates, and has Vite read what it generated from, unless the generation failed or a file it
  // reads changed while it ran, which it returns.
  const generateServed = async (current: Generation): Promise<readonly string[]> => {
    const registry = normalizePath(join(current.root, REGISTRY_FILE));
    const before = await sourcesOf(current.root);
    const wrote = await regenerate({ ...current, failOnConvention: false });
    const after = await sourcesOf(current.root);
    const changed = changedBetween(before, after).filter((file) => file !== registry);
    if (changed.length > 0 || !wrote) return changed;
    const previous = published;
    published = after;
    if (server !== undefined) {
      invalidate(server, previous === undefined ? after.keys() : changedBetween(previous, after));
    }
    return [];
  };
  // Resolves once a regeneration that started after the change has run, at once for a change it
  // does not regenerate on; changes come in bursts, so it waits for `debounceMs` of quiet. A
  // change to the registry waits for the regeneration that wrote it, so Vite learns of it only
  // once the modules it was written for are read anew with it.
  const schedule = (file: string): Promise<void> => {
    const current = generation;
    if (current === undefined || server === undefined) return Promise.resolve();
    const registry = normalizePath(join(current.root, REGISTRY_FILE));
    if (!isWatched(current.root, file)) {
      return normalizePath(file) === registry ? queue : Promise.resolve();
    }
    cancelPending?.();
    const changes = next ?? batch();
    next = changes;
    cancelPending = clock.after(debounceMs, () => {
      cancelPending = undefined;
      next = undefined;
      queue = queue
        .then(() =>
          generateServed(current).then((changed) => {
            // Read before or after the generator read it: the next generation reads it again, and
            // these changes go on with it.
            void Promise.all(changed.map((file) => schedule(file))).then(changes.settle);
          }),
        )
        .catch((error: unknown) => {
          current.logger.error(
            `[bounda] ${error instanceof Error ? error.message : String(error)}`,
          );
          changes.settle();
        });
    });
    return changes.done;
  };

  return {
    name: "bounda",
    enforce: "pre",
    // One instance for every environment of a build, so `buildStart` generates once.
    sharedDuringBuild: true,
    configEnvironment: (name, config) =>
      name === "client"
        ? { optimizeDeps: { exclude: [PACKAGE_ID] } }
        : {
            resolve: { noExternal: [PACKAGE_PATTERN] },
            // A Worker's environment pre-bundles its dependencies, and only the app module imports
            // the host: found on the first request, it would make Vite pre-bundle again and reload.
            ...(config.resolve?.conditions?.includes("workerd")
              ? { optimizeDeps: { include: [HOST_ID] } }
              : {}),
          },
    configResolved(config) {
      generation = { root: config.root, logger: config.logger, command: config.command };
    },
    async buildStart() {
      const current = generation;
      if (current === undefined) return;
      const run = () =>
        current.command === "serve"
          ? generateServed(current).then((changed) => {
              for (const file of changed) void schedule(file);
            })
          : regenerate({ ...current, failOnConvention: true });
      // A watching build starts again after every change, and each start has to see it.
      generated = this.meta.watchMode ? run() : (generated ?? run());
      await generated;
      if (!entryChecked) {
        entryChecked = true;
        await checkEntryServer(current);
      }
    },
    configureServer(served) {
      server = served;
      for (const event of EVENTS) served.watcher.on(event, (file) => void schedule(file));
    },
    // Vite awaits it for a changed file before it invalidates the modules that import it, which
    // reboots the app, and reloads the page: the reload meets what the regeneration for the change
    // has Vite read.
    async watchChange(file) {
      await schedule(file);
    },
    /**
     * Vite awaits it when the server closes, so no regeneration writes after the server is gone.
     */
    async closeBundle() {
      server = undefined;
      cancelPending?.();
      cancelPending = undefined;
      next?.settle();
      next = undefined;
      await queue;
    },
    resolveId(id) {
      return id === APP_MODULE_ID ? RESOLVED_ID : null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return published?.get(id) ?? null;
      if (generation === undefined) return null;
      return this.environment.config.consumer === "client"
        ? clientModule()
        : serverModule(generation, consistency, tenantApps);
    },
  };
};
