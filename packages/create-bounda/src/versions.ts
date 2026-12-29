import { readFileSync } from "node:fs";

export interface Versions {
  // The version of `create-bounda` itself: the Bounda packages are released together.
  readonly bounda: string;
  readonly typescript: string;
  readonly vitest: string;
  readonly typesNode: string;
  readonly next: string;
  readonly react: string;
  readonly reactRouter: string;
  readonly vite: string;
  readonly isbot: string;
  readonly typesReact: string;
  readonly typesReactDom: string;
  readonly wrangler: string;
  readonly cloudflareVitestPlugin: string;
  readonly cloudflareVitePlugin: string;
}

export interface Manifest {
  readonly version: string;
  readonly devDependencies: Readonly<Record<string, string>>;
}

export interface CatalogFunction {
  (name: string): string;
}

export interface VersionsFromArgs {
  readonly manifest: Manifest;
  readonly catalog: CatalogFunction;
}

export interface VersionsFromFunction {
  (args: VersionsFromArgs): Versions;
}

const CATALOG = /^catalog:/;

/**
 * The tools a generated project gets are this package's own dev dependencies: the workspace
 * catalog is the only place a third-party version is written down, and `pnpm pack` resolves the
 * `catalog:` specifiers into the published manifest.
 */
export const versionsFrom: VersionsFromFunction = ({ manifest, catalog }) => {
  const versionOf = (name: string): string => {
    const specifier = manifest.devDependencies[name];
    if (specifier === undefined) throw new Error(`${name} is not a dev dependency`);
    const version = CATALOG.test(specifier) ? catalog(name) : specifier;
    return `^${version.replace(/^\^/, "")}`;
  };
  return {
    bounda: `^${manifest.version}`,
    // In the range of the one `@bounda-dev/cli` depends on, so a project installs a single copy.
    typescript: versionOf("typescript").replace("^", "~"),
    vitest: versionOf("vitest"),
    typesNode: versionOf("@types/node"),
    next: versionOf("next"),
    react: versionOf("react"),
    reactRouter: versionOf("react-router"),
    vite: versionOf("vite"),
    isbot: versionOf("isbot"),
    typesReact: versionOf("@types/react"),
    typesReactDom: versionOf("@types/react-dom"),
    wrangler: versionOf("wrangler"),
    cloudflareVitestPlugin: versionOf("@cloudflare/vitest-plugin"),
    cloudflareVitePlugin: versionOf("@cloudflare/vite-plugin"),
  };
};

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

/** Only used inside the workspace: a published install has its versions in the manifest. */
export const fromWorkspaceCatalog: CatalogFunction = (name) => {
  const workspace = read("../../../pnpm-workspace.yaml");
  const entry = new RegExp(`^\\s*"?${name.replaceAll(".", "\\.")}"?:\\s*(\\S+)$`, "m");
  const match = entry.exec(workspace);
  if (match?.[1] === undefined) throw new Error(`${name} is not in the workspace catalog`);
  return match[1];
};

export interface CurrentVersionsFunction {
  (): Versions;
}

export const currentVersions: CurrentVersionsFunction = () =>
  versionsFrom({
    manifest: JSON.parse(read("../package.json")) as Manifest,
    catalog: fromWorkspaceCatalog,
  });
