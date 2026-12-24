import { env } from "cloudflare:workers";
import { hostLogger, workersLogger } from "@bounda-dev/cloudflare";
import {
  type AppRegistry,
  type Consistency,
  checkConsistency,
  type Logger,
  privacyLawsOf,
  type Registry,
} from "@bounda-dev/core";
import type { Config } from "@bounda-dev/core/config";
import type { Bounda } from "../create-bounda.ts";
import { requestRefusals } from "../host-log.ts";
import { cloudflareClients } from "./clients.ts";
import { cloudflareHandleError } from "./handle-error.ts";
import { serve } from "./serve.ts";

export interface CreateBoundaArgs {
  /**
   * The app's configuration, with `storage: cloudflare()`, whose `binding` names the Bounda
   * Durable Object's binding and whose `jurisdiction`, when it names one, holds every object.
   */
  readonly config: Config;
  /**
   * What a loader sees right after an action dispatched a command. Defaults to
   * `"read-your-writes"`, so the page a redirect lands on already reflects it.
   */
  readonly consistency?: Consistency;
  /**
   * Where `handleError` logs, and the host log goes without `bounda.audit.ts`. Defaults to
   * `workersLogger` from `@bounda-dev/cloudflare`, one JSON line per entry.
   */
  readonly logger?: Logger;
  /**
   * The registry the Durable Objects run, whose `bounda.audit.ts` receives the host log: each
   * request refused before an object serves it, for a tenant the middleware's `tenant` does not
   * name or an actor its `actor` does not. Left out, or without `bounda.audit.ts`, the records go
   * to `logger` at `info`. The privacy laws its `bounda.personal-data.ts` names judge where the
   * configuration keeps the tenant key store and the forget ledger, as the objects do when they
   * start; left out, or without that file, the GDPR alone does.
   */
  readonly registry?: Registry | undefined;
}

export interface CreateBoundaFunction {
  <R extends Registry = AppRegistry>(args: CreateBoundaArgs): Bounda<R>;
}

/**
 * Wires a React Router app served by a Worker to the Bounda Durable Objects it binds: the
 * `bounda` context holds, in every loader and action, a client for the store the middleware's
 * `tenant` names, reached as `tenantStub` reaches it, through `connect`. Declare it once in a
 * server module, mount the middleware in `root.tsx` and export `handleError` from `app/entry.server.tsx`, which
 * logs what a request throws as `BOUNDA_ERROR_TEXT` in the Worker's `env` says, or else the
 * configuration's `runtime.telemetry.errorText`; `dispose` does nothing, since the app runs in
 * the objects. A command's `signal` only counts before the call leaves the Worker. Throws
 * `ConfigurationError` when `storage` is not `cloudflare()`, when the Worker has no such binding,
 * or for a `consistency` it does not know; `boundaMiddleware` throws one without a `tenant`.
 *
 * @example
 * // app/bounda.server.ts
 * export const { bounda, boundaMiddleware, handleError } = createBounda({ config });
 *
 * // app/root.tsx
 * export const middleware = [
 *   boundaMiddleware({ tenant: ({ params }) => params.workspace ?? "default" }),
 * ];
 */
export const createBounda: CreateBoundaFunction = <R extends Registry = AppRegistry>({
  config,
  consistency = "read-your-writes",
  logger,
  registry,
}: CreateBoundaArgs): Bounda<R> => {
  checkConsistency(consistency);
  const clientOf = cloudflareClients<R>({
    env,
    config,
    consistency,
    laws: privacyLawsOf({ registry }),
  });
  return serve<R>({
    load: () => clientOf,
    handleErrorOf: cloudflareHandleError({ config: () => config, logger }),
    refusalsOf: (host) =>
      requestRefusals({ registry, env, logger: () => hostLogger(host, logger ?? workersLogger) }),
  });
};
