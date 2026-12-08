import { env } from "cloudflare:workers";
import { hostLogger, workersLogger } from "@bounda-dev/cloudflare";
import {
  type AppRegistry,
  ConfigurationError,
  checkConsistency,
  checkGeneratedRegistry,
  type Registry,
} from "@bounda-dev/core";
import type { Config } from "@bounda-dev/core/config";
import { cloudflareClients } from "../cloudflare/clients.ts";
import { cloudflareHandleError } from "../cloudflare/handle-error.ts";
import { serve } from "../cloudflare/serve.ts";
import type { Bounda } from "../create-bounda.ts";
import { requestRefusals } from "../host-log.ts";
import type { CreateHostArgs, CreateHostFunction } from "./args.ts";

export { failure } from "../failure.ts";
export { personalDataExportResponse } from "../personal-data-export.ts";
export { tenantExportResponse } from "../tenant-export.ts";
export type { CreateHostArgs, CreateHostFunction } from "./args.ts";

/**
 * The host the `bounda()` Vite plugin serves the app from under the `workerd` condition: the
 * `createBounda` of `@bounda-dev/react-router/cloudflare`, with the project's configuration,
 * imported on the first request; its `handleError` follows `BOUNDA_ERROR_TEXT` in the Worker's
 * `env`, or else the configuration's `runtime.telemetry.errorText` once a request has imported it.
 * Not meant to be called by hand. Throws `ConfigurationError` for a `consistency` it does not
 * know, or a registry an older `bounda generate` wrote; `boundaMiddleware` throws one without a
 * `tenant`, and the first request rejects as `createBounda` does.
 */
export const createHost: CreateHostFunction = <R extends Registry = AppRegistry>({
  registry,
  importConfig,
  consistency,
}: CreateHostArgs<R>): Bounda<R> => {
  checkConsistency(consistency);
  checkGeneratedRegistry(registry);
  // What `handleError` reads: it cannot wait for an import, which the Worker may cancel once the
  // response is sent, so until the first request has imported it only the `env` decides.
  let imported: Config | undefined;
  return serve<R>({
    load: async () => {
      const { default: config } = await importConfig();
      if (config === undefined) {
        throw new ConfigurationError(
          "bounda.config.ts does not export the configuration (default export)",
        );
      }
      imported = config as Config;
      return cloudflareClients<R>({ env, config: config as Config, consistency });
    },
    handleErrorOf: cloudflareHandleError({ config: () => imported }),
    refusalsOf: (host) =>
      requestRefusals({ registry, env, logger: () => hostLogger(host, workersLogger) }),
  });
};
