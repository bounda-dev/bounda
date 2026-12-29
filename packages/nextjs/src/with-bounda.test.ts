import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NextConfig } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withBounda } from "./with-bounda.ts";

const DEVELOPMENT = "phase-development-server";
const BUILD = "phase-production-build";
const SERVER = "phase-production-server";
const context = { defaultConfig: {} };
const EVENT = "export const payload = ({ z }) => z.object({ total: z.number() });\n";
const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

interface ProjectOptions {
  readonly next?: string;
  readonly files?: Readonly<Record<string, string>>;
}

// A project `next` runs in, with the version of Next.js named installed.
const project = async ({ next = "16.5.3", files = {} }: ProjectOptions = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-nextjs-"));
  directories.push(root);
  const all = {
    "package.json": "{}",
    "tsconfig.json": "{}",
    "node_modules/next/package.json": JSON.stringify({ name: "next", version: next }),
    "bounda.config.ts": "export default {};\n",
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  vi.spyOn(process, "cwd").mockReturnValue(root);
  return root;
};

const registryOf = (root: string): Promise<string> =>
  readFile(join(root, ".bounda/registry.ts"), "utf8");

describe("withBounda, the configuration", () => {
  it("adds what Bounda needs to the project's own, and points its modules at the project's files", async () => {
    await project();
    const own: NextConfig = {
      reactStrictMode: true,
      serverExternalPackages: ["pg"],
      instrumentationInject: ["tracing"],
      turbopack: { root: "/repo", resolveAlias: { a: "b" } },
    };
    const config = await withBounda(own)(BUILD, context);
    expect(config).toEqual({
      reactStrictMode: true,
      serverExternalPackages: [
        "pg",
        "@bounda-dev/core",
        "@bounda-dev/postgresql",
        "@bounda-dev/sqlite",
      ],
      instrumentationInject: ["tracing", "@bounda-dev/nextjs/instrumentation"],
      turbopack: {
        root: "/repo",
        resolveAlias: {
          a: "b",
          "@bounda-dev/nextjs/registry": "./.bounda/registry.ts",
          "@bounda-dev/nextjs/config": "./bounda.config.ts",
        },
      },
      webpack: expect.any(Function),
    });
  });

  it("takes a function, which it calls as Next.js does, and no configuration at all", async () => {
    await project();
    const own = vi.fn(async () => ({ poweredByHeader: false }));
    expect((await withBounda(own)(BUILD, context)).poweredByHeader).toBe(false);
    expect(own).toHaveBeenCalledWith(BUILD, context);
    expect((await withBounda()(BUILD, context)).instrumentationInject).toEqual([
      "@bounda-dev/nextjs/instrumentation",
    ]);
  });

  it("sets the aliases on webpack before the project's own function, whose result it returns", async () => {
    const root = await project();
    const aliases = {
      kept: "k",
      "@bounda-dev/nextjs/registry$": join(root, ".bounda/registry.ts"),
      "@bounda-dev/nextjs/config$": join(root, "bounda.config.ts"),
    };
    const run = async (own: NextConfig) => {
      const { webpack } = await withBounda(own)(BUILD, context);
      return webpack?.({ resolve: { alias: { kept: "k" } } }, "options" as never);
    };
    expect(await run({})).toEqual({ resolve: { alias: aliases } });
    expect(await run({ webpack: null })).toEqual({ resolve: { alias: aliases } });
    expect(await run({ webpack: (config, options) => ({ config, options }) })).toEqual({
      config: { resolve: { alias: aliases } },
      options: "options",
    });
  });

  it("has next dev, and no build, compile the registry with the version of its modules", async () => {
    const root = await project();
    const loader = {
      loader: "@bounda-dev/nextjs/version-loader",
      options: { config: join(root, "bounda.config.ts") },
    };
    const own: NextConfig = { turbopack: { rules: { "*.svg": ["svg"] } } };
    const rulesOf = async (phase: string) => {
      const config = await withBounda(own)(phase, context);
      const webpackConfig = { resolve: {}, module: { rules: ["own"] } };
      config.webpack?.(webpackConfig, "options" as never);
      return { turbopack: config.turbopack?.rules, webpack: webpackConfig.module.rules };
    };
    expect(await rulesOf(DEVELOPMENT)).toEqual({
      turbopack: { "*.svg": ["svg"], "**/.bounda/registry.ts": { loaders: [loader] } },
      webpack: ["own", { test: join(root, ".bounda/registry.ts"), use: [loader] }],
    });
    expect(await rulesOf(BUILD)).toEqual({ turbopack: { "*.svg": ["svg"] }, webpack: ["own"] });
  });

  it.each([
    ["16.0.0", false],
    ["16.4.9", false],
    ["16.5.0", true],
    ["16.10.0-canary.1", true],
    ["17.0.0", true],
  ])("has Next.js %s start the app with the server: %s", async (next, injects) => {
    await project({ next });
    const config = await withBounda()(BUILD, context);
    expect("instrumentationInject" in config).toBe(injects);
  });
});

describe("withBounda, generating", () => {
  it("runs bounda generate before a build, once per process", async () => {
    const root = await project({
      files: { "app/page.tsx": "", "domain/order/order-placed.ts": EVENT },
    });
    const configure = withBounda();
    await Promise.all([configure(BUILD, context), configure(BUILD, context)]);
    expect(await registryOf(root)).toContain("../domain/order/order-placed.ts");
    const { mtimeMs } = await stat(join(root, ".bounda/registry.ts"));
    await rm(join(root, "domain"), { recursive: true });
    await withBounda()(BUILD, context);
    expect((await stat(join(root, ".bounda/registry.ts"))).mtimeMs).toBe(mtimeMs);
  });

  it("reads src/ when the routes are there, and the root when both could be", async () => {
    const files = {
      "src/app/page.tsx": "",
      "src/domain/order/order-placed.ts": EVENT,
      "domain/invoice/invoice-sent.ts": EVENT,
    };
    const inSource = await project({ files });
    await withBounda()(BUILD, context);
    expect(await registryOf(inSource)).toContain("../src/domain/order/order-placed.ts");
    const atRoot = await project({ files: { ...files, "app/page.tsx": "" } });
    await withBounda()(BUILD, context);
    expect(await registryOf(atRoot)).toContain("../domain/invoice/invoice-sent.ts");
  });

  it("leaves the configuration as it is for a server that runs what is built, from any directory", async () => {
    const root = await project();
    await rm(root, { recursive: true });
    const own: NextConfig = { reactStrictMode: true };
    expect(await withBounda(own)(SERVER, context)).toBe(own);
    expect(existsSync(root)).toBe(false);
  });

  it("stops next where there is no bounda.config.ts", async () => {
    const root = await project();
    await rm(join(root, "bounda.config.ts"));
    await expect(withBounda()(BUILD, context)).rejects.toThrow(
      `There is no bounda.config.ts in ${root}`,
    );
  });

  it.each(["15.5.31", "9.5.0"])("stops Next.js %s, before it generates", async (next) => {
    const root = await project({ next });
    for (const phase of [BUILD, DEVELOPMENT]) {
      await expect(withBounda()(phase, context)).rejects.toThrow(
        `Bounda needs Next.js 16 or newer, and this project has ${next}: install next@latest`,
      );
    }
    expect(existsSync(join(root, ".bounda"))).toBe(false);
  });

  it("stops next with the conventions the project breaks", async () => {
    await project({ files: { "domain/order/commands/Place_Order.ts": "" } });
    await expect(withBounda()(BUILD, context)).rejects.toThrow(
      /^\[bounda\] error: 1 problem in the project layout\n {2}domain\/order\/commands\/Place_Order\.ts: /,
    );
  });

  it("prints the generator's warnings", async () => {
    const root = await project({ files: { "domain/order/order-placed.ts": EVENT } });
    // Without it, the generator cannot infer the aggregate's state.
    await rm(join(root, "tsconfig.json"));
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await withBounda()(BUILD, context);
    expect(written.mock.calls.join("\n")).toMatch(/^\[bounda\] warning: /m);
  });
});

describe("withBounda, a webpack function under Turbopack", () => {
  const webpack = (config: unknown) => config;

  it("stops next when it runs Turbopack by default, as Next.js does without withBounda", async () => {
    await project();
    vi.stubEnv("TURBOPACK", "auto");
    await expect(withBounda({ webpack })(BUILD, context)).rejects.toThrow("pass --webpack to next");
    await expect(withBounda({ webpack })(SERVER, context)).resolves.toBeDefined();
  });

  it("goes on when the bundler was chosen, or Turbopack configured", async () => {
    await project();
    vi.stubEnv("TURBOPACK", "auto");
    await withBounda({ webpack, turbopack: {} })(BUILD, context);
    await withBounda({ webpack: null })(BUILD, context);
    vi.stubEnv("TURBOPACK", "1");
    await withBounda({ webpack })(BUILD, context);
    vi.stubEnv("TURBOPACK", undefined);
    await withBounda({ webpack })(BUILD, context);
  });
});

describe("withBounda, in a build on Vercel", () => {
  const ROUTE = "app/api/bounda/route.ts";
  const TRIGGERED = {
    [ROUTE]: "",
    "vercel.json": JSON.stringify({
      functions: { [ROUTE]: { experimentalTriggers: [{ topic: "bounda" }] } },
    }),
  };
  const printed = () => {
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    return () => written.mock.calls.join("\n");
  };

  it("tells its functions that the wake-up route is triggered, and which deployment they are", async () => {
    await project({ files: TRIGGERED });
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_1");
    const output = printed();
    const headers = async () => [{ source: "/", headers: [{ key: "x-own", value: "1" }] }];
    const config = await withBounda({ env: { OWN: "1" }, headers })(BUILD, context);
    expect(config.env).toEqual({ OWN: "1", BOUNDA_WAKE_ROUTE: "triggered" });
    expect((await config.headers?.())?.map(({ source }) => source)).toEqual([
      "/",
      "/_bounda/deployment",
    ]);
    expect(output()).toBe("");
  });

  it("warns that nothing wakes the app, and has no earlier deployment pass its messages on to it", async () => {
    await project();
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_1");
    const output = printed();
    const config = await withBounda()(BUILD, context);
    expect(config.env).toEqual({ BOUNDA_WAKE_ROUTE: "untriggered" });
    expect(config).not.toHaveProperty("headers");
    expect(output()).toContain("[bounda] warning: nothing wakes Bounda on Vercel");
  });

  it("warns when it cannot say which deployment it is", async () => {
    await project({ files: TRIGGERED });
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", undefined);
    const output = printed();
    const config = await withBounda()(BUILD, context);
    expect(config).not.toHaveProperty("headers");
    expect(output()).toContain("[bounda] warning: this build does not know its deployment");
  });

  it("adds nothing to a build elsewhere", async () => {
    await project({ files: TRIGGERED });
    vi.stubEnv("VERCEL", undefined);
    const config = await withBounda()(BUILD, context);
    expect(config).not.toHaveProperty("env");
    expect(config).not.toHaveProperty("headers");
  });
});
