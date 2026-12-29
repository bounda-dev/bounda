import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type { CreateOptions } from "./options.ts";
import { belongsToPnpmWorkspace } from "./pnpm-workspace.ts";
import { runCommand } from "./steps.ts";
import type { Versions } from "./versions.ts";

export interface ScaffoldProjectArgs {
  readonly templateRoot: string;
  readonly options: CreateOptions;
  readonly versions: Versions;
  /**
   * The master key written into `.env` or `.dev.vars`. Defaults to 32 random bytes in base64.
   */
  readonly masterKey?: string;
}

export interface ScaffoldReport {
  // Relative to the project directory, with `/` on every platform, sorted.
  readonly files: readonly string[];
}

export interface ScaffoldProjectFunction {
  (args: ScaffoldProjectArgs): Promise<ScaffoldReport>;
}

const ADAPTER_PACKAGES = {
  sqlite: "@bounda-dev/sqlite",
  postgresql: "@bounda-dev/postgresql",
  "durable-object": "@bounda-dev/cloudflare",
} as const;

// Each becomes `{{<script>Command}}`, spelled for the package manager, so a README never tells bun
// users to run `bun test`, which is bun's own test runner.
const SCRIPTS = ["install", "test", "start", "dev", "build", "deploy", "generate"] as const;

const TEMPLATE_SUFFIX = ".tpl";
/**
 * Files that cannot travel under their real name: npm drops `.gitignore` from packages and the
 * repository ignores `.env*` and `.dev.vars*`.
 */
const RENAMES: Readonly<Record<string, string>> = {
  _gitignore: ".gitignore",
  _env: ".env",
  "_env.example": ".env.example",
  "_dev.vars": ".dev.vars",
  "_dev.vars.example": ".dev.vars.example",
};

const MASTER_KEY_BYTES = 32;
const VOLUME_ID_BYTES = 6;

// Paths inside the template are built with `/` and handled with `posix`, never with the platform's
// separator, so they come out the same on Windows; `join` only meets them at the file system.
const listFiles = async (root: string, prefix = ""): Promise<readonly string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await listFiles(root, path)));
    else found.push(path);
  }
  return found;
};

const targetNameOf = (source: string): string => {
  const base = posix.basename(source);
  const withoutSuffix = base.endsWith(TEMPLATE_SUFFIX)
    ? base.slice(0, -TEMPLATE_SUFFIX.length)
    : base;
  return posix.join(posix.dirname(source), RENAMES[withoutSuffix] ?? withoutSuffix);
};

// The base keeps Bounda's modules in `app/`, which in a Next.js project holds the routes, and only
// them: there they go beside it.
const MODULES_IN_APP = /^app\/(?=(?:domain|read)\/)/;

export interface RenderTemplateArgs {
  readonly content: string;
  readonly values: Readonly<Record<string, string>>;
  // Whether the lines between `{{#<name>}}` and `{{/<name>}}`, each on a line of its own, stay.
  readonly sections?: Readonly<Record<string, boolean>>;
}

export interface RenderTemplateFunction {
  (args: RenderTemplateArgs): string;
}

// An unknown key or section is an error, so a template typo cannot ship.
export const renderTemplate: RenderTemplateFunction = ({ content, values, sections = {} }) =>
  content
    .replace(/^\{\{#(\w+)\}\}\n(.*?)^\{\{\/\1\}\}\n/gms, (_, name: string, lines: string) => {
      const kept = sections[name];
      if (kept === undefined) throw new Error(`template refers to an unknown section "${name}"`);
      return kept ? lines : "";
    })
    .replace(/\{\{([^{}]*)\}\}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`template refers to an unknown value "${key}"`);
      return value;
    });

const isEmptyDirectory = async (directory: string): Promise<boolean> => {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};

// pnpm reads its settings only from a workspace's root: a file of the project's own would cut it off
// from the workspace it belongs to.
const takesPnpmSettings = async ({
  runtime,
  packageManager,
  directory,
}: CreateOptions): Promise<boolean> =>
  runtime === "cloudflare" &&
  packageManager === "pnpm" &&
  !(await belongsToPnpmWorkspace(directory));

export const scaffoldProject: ScaffoldProjectFunction = async ({
  templateRoot,
  options,
  versions,
  masterKey = randomBytes(MASTER_KEY_BYTES).toString("base64"),
}) => {
  if (!(await isEmptyDirectory(options.directory))) {
    throw new Error(`${options.directory} exists and is not empty`);
  }
  const values: Readonly<Record<string, string>> = {
    name: options.name,
    masterKey,
    volumeId: randomBytes(VOLUME_ID_BYTES).toString("hex"),
    adapterPackage: ADAPTER_PACKAGES[options.database],
    boundaVersion: versions.bounda,
    typescriptVersion: versions.typescript,
    vitestVersion: versions.vitest,
    typesNodeVersion: versions.typesNode,
    nextVersion: versions.next,
    reactVersion: versions.react,
    reactRouterVersion: versions.reactRouter,
    viteVersion: versions.vite,
    isbotVersion: versions.isbot,
    typesReactVersion: versions.typesReact,
    typesReactDomVersion: versions.typesReactDom,
    wranglerVersion: versions.wrangler,
    cloudflareVitestPluginVersion: versions.cloudflareVitestPlugin,
    cloudflareVitePluginVersion: versions.cloudflareVitePlugin,
    moduleFolders: options.framework === "nextjs" ? "`domain/` and `read/`" : "`app/`",
    ...Object.fromEntries(
      SCRIPTS.map((script) => [`${script}Command`, runCommand(options.packageManager, script)]),
    ),
  };
  const sections = {
    postgresql: options.database === "postgresql",
    nextjs: options.framework === "nextjs",
  };
  // Later layers win. A framework's files are the same on every runtime, except those that tie it
  // to one, which live in `<runtime>-<framework>`. Next.js on PostgreSQL also brings what Vercel
  // asks for: on SQLite it would lose its data there, where no disk is kept.
  const layers = [
    "base",
    options.database,
    ...(options.framework === "none"
      ? [options.runtime]
      : [options.framework, `${options.runtime}-${options.framework}`]),
    ...(options.framework === "nextjs" && options.database === "postgresql"
      ? ["nextjs-postgresql"]
      : []),
    ...((await takesPnpmSettings(options)) ? ["cloudflare-pnpm"] : []),
  ].map((layer) => join(templateRoot, layer));
  const sources = new Map<string, string>();
  for (const layer of layers) {
    for (const file of await listFiles(layer)) {
      const target = targetNameOf(file);
      sources.set(
        options.framework === "nextjs" ? target.replace(MODULES_IN_APP, "") : target,
        join(layer, file),
      );
    }
  }
  const written: string[] = [];
  for (const [target, source] of sources) {
    // Bytes unless it is rendered: read as text, an icon would be written broken.
    const raw = await readFile(source);
    const content = source.endsWith(TEMPLATE_SUFFIX)
      ? renderTemplate({ content: raw.toString("utf8"), values, sections })
      : raw;
    const path = join(options.directory, target);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    written.push(target);
  }
  return { files: written.sort() };
};
