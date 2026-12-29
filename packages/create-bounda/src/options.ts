import { basename, resolve } from "node:path";

export type Runtime = "node" | "cloudflare";
export type Framework = "none" | "react-router" | "nextjs";
export type Database = "sqlite" | "postgresql" | "durable-object";
export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";

const RUNTIMES: readonly Runtime[] = ["node", "cloudflare"];
// `durable-object` is never chosen: it comes with the `cloudflare` runtime, whose store is the
// Durable Object's own SQLite.
const DATABASES: readonly Database[] = ["sqlite", "postgresql"];
const PACKAGE_MANAGERS: readonly PackageManager[] = ["pnpm", "npm", "yarn", "bun"];
const DEFAULT_DIRECTORY: string = "bounda-app";

// Gates the `cloudflare` runtime in the prompt: a runtime whose package is not on npm yet stays
// out, so nobody picks an option whose install fails.
export const OFFER_CLOUDFLARE: boolean = true;

// Gates the `nextjs` framework, in the prompt and in the flag: `@bounda-dev/nextjs` is not on npm
// yet, so a project on it does not install.
export const OFFER_NEXTJS: boolean = false;

export interface FrameworksOfferedFunction {
  (offerNextjs: boolean): readonly Framework[];
}

export const frameworksOffered: FrameworksOfferedFunction = (offerNextjs) => [
  "none",
  "react-router",
  ...(offerNextjs ? (["nextjs"] as const) : []),
];

export interface RawOptions {
  readonly directory?: string;
  readonly runtime?: string;
  readonly framework?: string;
  readonly database?: string;
  readonly packageManager?: string;
  readonly install: boolean;
  readonly git: boolean;
  readonly yes: boolean;
}

export interface CreateOptions {
  readonly directory: string;
  readonly name: string;
  readonly runtime: Runtime;
  readonly framework: Framework;
  readonly database: Database;
  readonly packageManager: PackageManager;
  readonly install: boolean;
  readonly git: boolean;
}

export interface DetectPackageManagerFunction {
  (userAgent: string | undefined): PackageManager;
}

export const detectPackageManager: DetectPackageManagerFunction = (userAgent) => {
  const name = userAgent?.split("/")[0];
  return PACKAGE_MANAGERS.find((candidate) => candidate === name) ?? "npm";
};

const PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

export interface ProjectNameOfFunction {
  (directory: string): string;
}

export const projectNameOf: ProjectNameOfFunction = (directory) => {
  const candidate = basename(resolve(directory))
    .toLowerCase()
    .replace(/[^a-z0-9-._~]+/g, "-")
    .replace(/^[-._]+/, "");
  return PACKAGE_NAME.test(candidate) && candidate.length > 0 ? candidate : "bounda-app";
};

export interface Prompts {
  text(message: string, fallback: string): Promise<string | null>;
  select<Value extends string>(
    message: string,
    options: readonly { readonly value: Value; readonly label: string; readonly hint?: string }[],
  ): Promise<Value | null>;
}

export interface ResolveOptionsArgs {
  readonly raw: RawOptions;
  readonly cwd: string;
  readonly userAgent: string | undefined;
  // `null` from a prompt means the user cancelled.
  readonly prompts: Prompts | null;
  readonly offerNextjs?: boolean;
}

export interface ResolveOptionsFunction {
  (args: ResolveOptionsArgs): Promise<CreateOptions | "cancelled">;
}

const oneOf =
  <Value extends string>(values: readonly Value[]) =>
  (value: string | undefined): value is Value =>
    values.some((candidate) => candidate === value);

const isRuntime = oneOf(RUNTIMES);
const isDatabase = oneOf(DATABASES);
const isPackageManager = oneOf(PACKAGE_MANAGERS);

export const resolveOptions: ResolveOptionsFunction = async ({
  raw,
  cwd,
  userAgent,
  prompts,
  offerNextjs = OFFER_NEXTJS,
}) => {
  const frameworks = frameworksOffered(offerNextjs);
  const isFramework = oneOf(frameworks);
  if (raw.runtime !== undefined && !isRuntime(raw.runtime)) {
    throw new Error(`--runtime must be one of ${RUNTIMES.join(", ")}; got "${raw.runtime}"`);
  }
  if (raw.framework !== undefined && !isFramework(raw.framework)) {
    throw new Error(`--framework must be one of ${frameworks.join(", ")}; got "${raw.framework}"`);
  }
  if (raw.database !== undefined && !isDatabase(raw.database)) {
    throw new Error(`--database must be one of ${DATABASES.join(", ")}; got "${raw.database}"`);
  }
  if (raw.packageManager !== undefined && !isPackageManager(raw.packageManager)) {
    throw new Error(
      `--pm must be one of ${PACKAGE_MANAGERS.join(", ")}; got "${raw.packageManager}"`,
    );
  }
  if (raw.runtime === "cloudflare" && raw.database !== undefined) {
    throw new Error(
      "--database does not apply to --runtime cloudflare: the app keeps everything in its Durable Object's SQLite",
    );
  }
  if (raw.runtime === "cloudflare" && raw.framework === "nextjs") {
    throw new Error(
      "--framework nextjs does not apply to --runtime cloudflare: Bounda runs with Next.js on Node",
    );
  }
  const ask = raw.yes ? null : prompts;

  let directory = raw.directory;
  if (directory === undefined) {
    if (ask === null) directory = DEFAULT_DIRECTORY;
    else {
      const answer = await ask.text("Where should the project go?", DEFAULT_DIRECTORY);
      if (answer === null) return "cancelled";
      directory = answer.trim() === "" ? DEFAULT_DIRECTORY : answer.trim();
    }
  }

  // Only Node takes a database or Next.js, so naming either answers where the app runs.
  const needsNode = raw.database !== undefined || raw.framework === "nextjs";
  let runtime: Runtime | undefined = raw.runtime ?? (needsNode ? "node" : undefined);
  if (runtime === undefined) {
    if (ask === null) runtime = "node";
    else {
      const answer = await ask.select("Where will the app run?", [
        { value: "node" as const, label: "Node", hint: "your own server, a container or a script" },
        ...(OFFER_CLOUDFLARE
          ? [
              {
                value: "cloudflare" as const,
                label: "Cloudflare",
                hint: "a Worker and a Durable Object per tenant, no server",
              },
            ]
          : []),
      ]);
      if (answer === null) return "cancelled";
      runtime = answer;
    }
  }

  let framework: Framework | undefined = raw.framework;
  if (framework === undefined) {
    if (ask === null) framework = "none";
    else {
      const answer = await ask.select("Which framework?", [
        {
          value: "none" as const,
          label: "None",
          hint: runtime === "node" ? "a script that boots the app" : "a JSON API in the Worker",
        },
        { value: "react-router" as const, label: "React Router", hint: "framework mode, Vite" },
        ...(offerNextjs && runtime === "node"
          ? [{ value: "nextjs" as const, label: "Next.js", hint: "App Router" }]
          : []),
      ]);
      if (answer === null) return "cancelled";
      framework = answer;
    }
  }

  let database: Database | undefined = runtime === "cloudflare" ? "durable-object" : raw.database;
  if (database === undefined) {
    if (ask === null) database = "sqlite";
    else {
      const answer = await ask.select("Which database?", [
        { value: "sqlite" as const, label: "SQLite", hint: "a file, no server; also Turso" },
        { value: "postgresql" as const, label: "PostgreSQL", hint: "for several instances" },
      ]);
      if (answer === null) return "cancelled";
      database = answer;
    }
  }

  return {
    directory: resolve(cwd, directory),
    name: projectNameOf(resolve(cwd, directory)),
    runtime,
    framework,
    database,
    packageManager: raw.packageManager ?? detectPackageManager(userAgent),
    install: raw.install,
    git: raw.git,
  };
};
