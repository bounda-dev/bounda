import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ConfigurationError } from "@bounda-dev/core";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { generateOnce } from "./generate-once.ts";
import { headersNaming } from "./live-deployment.ts";
import { CONFIG_FILE, REGISTRY_FILE } from "./project-files.ts";
import { hasWakeTrigger } from "./wake-trigger.ts";
import { watchOnce } from "./watch-once.ts";

/**
 * A `next.config.ts` that exports a function.
 */
export interface NextConfigFunction {
  (
    phase: string,
    context: { readonly defaultConfig: NextConfig },
  ): NextConfig | Promise<NextConfig>;
}

export interface WithBoundaFunction {
  (
    config?: NextConfig | NextConfigFunction,
  ): (phase: string, context: { readonly defaultConfig: NextConfig }) => Promise<NextConfig>;
}

const REGISTRY = "@bounda-dev/nextjs/registry";
const CONFIG = "@bounda-dev/nextjs/config";
const INSTRUMENTATION = "@bounda-dev/nextjs/instrumentation";
const VERSION_LOADER = "@bounda-dev/nextjs/version-loader";
// Loaded by Node instead of bundled. Next.js bundles each part of an app apart, so with a copy of
// `core` in each, an error the app throws would be no `instanceof` of the class a Server Action
// imports; and pnpm leaves an adapter's driver where Next.js cannot find it to load it itself.
const EXTERNAL = ["@bounda-dev/core", "@bounda-dev/postgresql", "@bounda-dev/sqlite"];

const nextVersion = (root: string): string => {
  const manifest = createRequire(join(root, "package.json"))("next/package.json") as {
    readonly version: string;
  };
  return manifest.version;
};

// npm refuses to install the package beside an older one, but pnpm only warns.
const checkVersion = (version: string): void => {
  if (Number.parseInt(version, 10) >= 16) return;
  throw new ConfigurationError(
    `Bounda needs Next.js 16 or newer, and this project has ${version}: install next@latest, react@latest and react-dom@latest`,
  );
};

// Next.js warns of an option it does not know, as this one is before 16.5.
const takesInjectedInstrumentation = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 16 || minor >= 5;
};

// Next.js stops here by itself, but reads the configuration without waiting for a function that is
// asynchronous, as this one is: the project's webpack function would be left out in silence.
const checkBundler = ({ webpack, turbopack }: NextConfig): void => {
  if (process.env.TURBOPACK !== "auto" || !webpack || turbopack !== undefined) return;
  throw new ConfigurationError(
    "next.config.ts has a webpack function, and Next.js runs Turbopack, which ignores it: pass --webpack to next, or, if Turbopack does not need it, set turbopack: {} in next.config.ts",
  );
};

// What a build on Vercel adds, for the functions it makes: whether the wake-up route is triggered,
// and an address that says which deployment answers it.
const forVercel = (root: string, { env, headers }: NextConfig): NextConfig => {
  const { VERCEL_DEPLOYMENT_ID: deployment } = process.env;
  const triggered = hasWakeTrigger(root);
  if (triggered && deployment === undefined) {
    process.stderr.write(
      "[bounda] warning: this build does not know its deployment, so what is due on Vercel may wait for the next visit, or run with the code of an earlier one: build it on Vercel, with the system environment variables exposed in the project's settings\n",
    );
  }
  if (!triggered) {
    process.stderr.write(
      `[bounda] warning: nothing wakes Bounda on Vercel, so scheduled commands, deadlines and retries wait for the next visit: write app/api/bounda/route.ts and trigger it from vercel.json, as https://docs.bounda.dev/guides/nextjs-hosting/#on-vercel says\n`,
    );
  }
  return {
    env: { ...env, BOUNDA_WAKE_ROUTE: triggered ? "triggered" : "untriggered" },
    // An earlier deployment passes its messages on to one that says so, and nothing would take them.
    ...(deployment === undefined || !triggered
      ? {}
      : { headers: headersNaming(deployment, headers) }),
  };
};

/**
 * Connects Bounda to a Next.js project, around its configuration and any other wrapper:
 * `next dev` and `next build` run `bounda generate` first, and `next dev` again on every change to
 * the project, which the next request sees; `createBounda` finds the project's
 * registry and `bounda.config.ts`, and, from Next.js 16.5, the app starts with the server (before,
 * see `register` in `@bounda-dev/nextjs/instrumentation`). `domain/` and `read/` go beside the
 * `app/` of the routes, at the root or in `src/`. Rejects, which stops `next`, when Next.js is older
 * than 16, when the project breaks a convention, when `bounda.config.ts` is not in the directory
 * `next` runs in, and when a `webpack` function would be ignored by Turbopack.
 *
 * @example
 * // next.config.ts
 * import { withBounda } from "@bounda-dev/nextjs";
 *
 * export default withBounda({ reactStrictMode: true });
 */
export const withBounda: WithBoundaFunction =
  (config = {}) =>
  async (phase, context) => {
    const next = typeof config === "function" ? await config(phase, context) : config;
    // A server that runs what is built needs none of it, nor to run in the project's directory.
    if (phase !== PHASE_DEVELOPMENT_SERVER && phase !== PHASE_PRODUCTION_BUILD) return next;
    checkBundler(next);
    const root = process.cwd();
    if (!existsSync(join(root, CONFIG_FILE))) {
      throw new ConfigurationError(
        `There is no ${CONFIG_FILE} in ${root}: write it there, or run next from the project's directory`,
      );
    }
    const version = nextVersion(root);
    checkVersion(version);
    const developing = phase === PHASE_DEVELOPMENT_SERVER;
    await (developing ? watchOnce : generateOnce)(root);
    const versionLoader = {
      loader: VERSION_LOADER,
      options: { config: join(root, CONFIG_FILE) },
    };
    return {
      ...next,
      serverExternalPackages: [...(next.serverExternalPackages ?? []), ...EXTERNAL],
      turbopack: {
        ...next.turbopack,
        resolveAlias: {
          ...next.turbopack?.resolveAlias,
          [REGISTRY]: `./${REGISTRY_FILE}`,
          [CONFIG]: `./${CONFIG_FILE}`,
        },
        ...(developing
          ? {
              rules: {
                ...next.turbopack?.rules,
                [`**/${REGISTRY_FILE}`]: { loaders: [versionLoader] },
              },
            }
          : {}),
      },
      webpack: (webpackConfig, options) => {
        webpackConfig.resolve.alias = {
          ...webpackConfig.resolve.alias,
          [`${REGISTRY}$`]: join(root, REGISTRY_FILE),
          [`${CONFIG}$`]: join(root, CONFIG_FILE),
        };
        if (developing) {
          webpackConfig.module.rules.push({
            test: join(root, REGISTRY_FILE),
            use: [versionLoader],
          });
        }
        return next.webpack ? next.webpack(webpackConfig, options) : webpackConfig;
      },
      ...(takesInjectedInstrumentation(version)
        ? { instrumentationInject: [...(next.instrumentationInject ?? []), INSTRUMENTATION] }
        : {}),
      ...(!developing && process.env.VERCEL === "1" ? forVercel(root, next) : {}),
    };
  };
