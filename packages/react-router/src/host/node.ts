import {
  type AppRegistry,
  ConfigurationError,
  checkGeneratedRegistry,
  type Registry,
  withErrorText,
} from "@bounda-dev/core";
import type { ErrorText, ProjectConfig, TenantConfigArgs } from "@bounda-dev/core/config";
import { boot, type ImportModuleFunction } from "@bounda-dev/core/node";
import { type Bounda, createBounda } from "../create-bounda.ts";
import type { CreateHostArgs, CreateHostFunction } from "./args.ts";

export { personalDataExportResponse, tenantExportResponse } from "@bounda-dev/core/host";
export { failure } from "../failure.ts";
export type { CreateHostArgs, CreateHostFunction } from "./args.ts";

// What Node says when `bounda.config.ts` imports `@bounda-dev/cloudflare`.
const needsWorkers = (error: unknown): boolean =>
  error instanceof Error &&
  Reflect.get(error, "code") === "ERR_UNSUPPORTED_ESM_URL_SCHEME" &&
  error.message.includes("'cloudflare:'");

// The host's default applies under the configuration's own `errorText`; `boot()` then applies
// `BOUNDA_ERROR_TEXT` over both.
const withFallback = (module: Readonly<Record<string, unknown>>, fallback: ErrorText) => {
  const config = module.default as ProjectConfig | undefined;
  if (config === undefined) return module;
  return {
    ...module,
    default:
      typeof config === "function"
        ? (args: TenantConfigArgs) => withErrorText({ config: config(args), fallback })
        : withErrorText({ config, fallback }),
  };
};

const explainWorkers =
  (importConfig: ImportModuleFunction, errorText: ErrorText | undefined): ImportModuleFunction =>
  async () => {
    try {
      const module = await importConfig();
      return errorText === undefined ? module : withFallback(module, errorText);
    } catch (error) {
      if (!needsWorkers(error)) throw error;
      throw new ConfigurationError(
        'bounda.config.ts imports the Workers runtime, as cloudflare() does, so React Router has to run in the Worker: add cloudflare({ viteEnvironment: { name: "ssr" } }) from @cloudflare/vite-plugin to the plugins in vite.config.ts',
        { cause: error },
      );
    }
  };

/**
 * The host the `bounda()` Vite plugin serves the app from: in Node, `createBounda` booting the
 * project; under the `workerd` condition, the one of `@bounda-dev/react-router/cloudflare`. Not
 * meant to be called by hand: call either `createBounda` instead. Throws `ConfigurationError` for
 * a registry an older `bounda generate` wrote. In Node the boot rejects with `ConfigurationError`
 * when the configuration needs the Workers runtime, as `cloudflare()` does, or when requests name a
 * tenant and it is not a function of the tenant; otherwise it throws as
 * `createBounda` does.
 */
export const createHost: CreateHostFunction = <R extends Registry = AppRegistry>({
  root,
  registry,
  importConfig,
  consistency,
  errorText,
  tenantApps,
}: CreateHostArgs<R>): Bounda<R> => {
  checkGeneratedRegistry(registry);
  return createBounda<R>({
    boot: (args) =>
      boot<R>({
        ...(root === undefined ? {} : { root }),
        registry,
        importConfig: explainWorkers(importConfig, errorText),
        ...(args?.tenant === undefined ? {} : { tenant: args.tenant }),
      }),
    consistency,
    errorText,
    ...(tenantApps === undefined ? {} : { tenantApps }),
    registry,
  });
};
