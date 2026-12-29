import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ConfigurationError } from "@bounda-dev/core";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { generateOnce } from "./generate-once.ts";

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
// Loaded by Node instead of bundled. Next.js bundles each part of an app apart, so with a copy of
// `core` in each, an error the app throws would be no `instanceof` of the class a Server Action
// imports; and pnpm leaves an adapter's driver where Next.js cannot find it to load it itself.
const EXTERNAL = ["@bounda-dev/core", "@bounda-dev/postgresql", "@bounda-dev/sqlite"];
const REGISTRY_FILE = ".bounda/registry.ts";
const CONFIG_FILE = "bounda.config.ts";

// Next.js warns of an option it does not know, as this one is before 16.5.
const takesInjectedInstrumentation = (root: string): boolean => {
  const { version } = createRequire(join(root, "package.json"))("next/package.json") as {
    readonly version: string;
  };
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 16 || (major === 16 && minor >= 5);
};

// Next.js stops here by itself, but reads the configuration without waiting for a function that is
// asynchronous, as this one is: the project's webpack function would be left out in silence.
const checkBundler = ({ webpack, turbopack }: NextConfig): void => {
  if (process.env.TURBOPACK !== "auto" || !webpack || turbopack !== undefined) return;
  throw new ConfigurationError(
    "next.config.ts has a webpack function, and Next.js runs Turbopack, which ignores it: pass --webpack to next, or, if Turbopack does not need it, set turbopack: {} in next.config.ts",
  );
};

/**
 * Connects Bounda to a Next.js project, around its configuration and any other wrapper:
 * `next dev` and `next build` run `bounda generate` first, `createBounda` finds the project's
 * registry and `bounda.config.ts`, and, from Next.js 16.5, the app starts with the server (before,
 * see `register` in `@bounda-dev/nextjs/instrumentation`). `domain/` and `read/` go beside the
 * `app/` of the routes, at the root or in `src/`. Rejects, which stops `next`, when the project
 * breaks a convention, when `bounda.config.ts` is not in the directory `next` runs in, and when a
 * `webpack` function would be ignored by Turbopack.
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
    await generateOnce(root);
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
      },
      webpack: (webpackConfig, options) => {
        webpackConfig.resolve.alias = {
          ...webpackConfig.resolve.alias,
          [`${REGISTRY}$`]: join(root, REGISTRY_FILE),
          [`${CONFIG}$`]: join(root, CONFIG_FILE),
        };
        return next.webpack ? next.webpack(webpackConfig, options) : webpackConfig;
      },
      ...(takesInjectedInstrumentation(root)
        ? { instrumentationInject: [...(next.instrumentationInject ?? []), INSTRUMENTATION] }
        : {}),
    };
  };
