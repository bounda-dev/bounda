import {
  type AppRegistry,
  type BoundaApp,
  type BoundaClient,
  type Consistency,
  type Logger,
  type Registry,
  resolveErrorText,
  type Witness,
} from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import {
  actAs,
  createHostedApps,
  type TenantAppsOptions,
  tenantOfRequest,
} from "@bounda-dev/core/host";
import { createContext, type MiddlewareFunction, type RouterContext } from "react-router";
import type { ActorFunction } from "./actor.ts";
import { createHandleError, type HandleBoundaErrorFunction } from "./handle-error.ts";
import { requestRefusals } from "./host-log.ts";
import { withIdempotencyKey } from "./idempotency-key.ts";
import { checkMiddlewareOptions } from "./middleware-options.ts";
import type { TenantFunction } from "./tenant.ts";

export interface BootBoundaArgs {
  /**
   * The tenant the app serves, when the middleware's `tenant` names one per request: pass it to
   * `boot()`, since the app of another tenant is refused.
   */
  readonly tenant?: string;
  /**
   * The `witness` `createBounda` was given, for `boot()` or `createApp` to take as theirs.
   */
  readonly witness?: Witness;
}

/**
 * Boots the app the middleware serves. Called on the first request, and again on the next one
 * after a failed boot or a `dispose`.
 */
export interface BootBoundaFunction<R extends Registry> {
  (args?: BootBoundaArgs): Promise<BoundaApp<R>>;
}

export interface CreateBoundaArgs<R extends Registry = AppRegistry> {
  /**
   * How to boot the app. Defaults to `boot()` from `@bounda-dev/core/node`, which reads
   * `bounda.config.ts` and `.bounda/registry.ts` from the working directory.
   */
  readonly boot?: BootBoundaFunction<R>;
  /**
   * Where the running app is kept on `globalThis`, so it survives a reload of the module that
   * calls `createBounda` in development. Calling it again under the same key stops the previous
   * app, and the next request boots a fresh one once that app has stopped. Defaults to
   * `"bounda.app"`; one app per key.
   */
  readonly key?: string;
  /**
   * What a loader sees right after an action dispatched a command. Defaults to
   * `"read-your-writes"`, so the page a redirect lands on already reflects it.
   */
  readonly consistency?: Consistency;
  /**
   * Where `handleError` logs, and the host log goes without `bounda.audit.ts`. Defaults to
   * `createConsoleLogger()` from `@bounda-dev/core/node`, the logger `boot()` defaults to.
   */
  readonly logger?: Logger;
  /**
   * How `handleError` logs an error thrown while no app has booted, such as the boot's own
   * failure, unless `BOUNDA_ERROR_TEXT` says otherwise. Defaults to `"omit"`; once an app has
   * booted, `handleError` follows its `runtime.telemetry.errorText`.
   */
  readonly errorText?: ErrorText | undefined;
  /**
   * How many tenants' apps are kept running at once, and for how long one is kept without a
   * request, when the middleware takes a `tenant`. Past either, an app is stopped once its
   * requests in flight have ended, and its tenant's next request boots it again. Defaults to
   * `DEFAULT_TENANT_APPS` apps and `DEFAULT_TENANT_IDLE_MS`.
   */
  readonly tenantApps?: TenantAppsOptions | undefined;
  /**
   * The registry `boot` runs, whose `bounda.audit.ts` receives the host log: each request refused
   * before the app serves it, for a tenant the middleware's `tenant` does not name or an actor its
   * `actor` does not. Left out, or without `bounda.audit.ts`, the records go to `logger` at
   * `info`. The `bounda()` Vite plugin passes the project's.
   */
  readonly registry?: Registry | undefined;
  /**
   * For tests: what `createWitness()` from `@bounda-dev/core/testing` returns. `boot` receives it
   * with each app's arguments, the default one handing it to `boot()`, so the witness records
   * what every app booted seals, keeps, logs and traces, and `handleError` logs through it too;
   * `expectForgotten` and the other expectations then take the witness.
   */
  readonly witness?: Witness | undefined;
}

/**
 * A React Router middleware that boots the app on the first request, starts it and puts it in
 * the context of every request, acting as the request's `actor`, its commands carrying the
 * request's `Idempotency-Key` header, when it has one, as their `idempotencyKey`.
 */
export interface BoundaMiddleware {
  <Result>(...args: Parameters<MiddlewareFunction<Result>>): Promise<Result>;
}

/**
 * Who makes each request and which tenant it reaches, read from the request or from what an
 * earlier middleware put in the context.
 */
export interface BoundaMiddlewareOptions {
  /**
   * Who makes each request, which the client in its context acts as. Left out, requests act as
   * nobody.
   */
  readonly actor?: ActorFunction | undefined;
  /**
   * Names the tenant of each request, for a project that serves several, each its own database,
   * and whose `bounda.config.ts` is a function of the tenant.
   * In Node one app is booted for each tenant on its first request, and left out, one app serves
   * every request; on Cloudflare it is required, since every request reaches its tenant's
   * Durable Object.
   */
  readonly tenant?: TenantFunction | undefined;
}

/**
 * The middleware to mount in `root.tsx`, after any middleware `actor` or `tenant` reads from:
 * `export const middleware = [boundaMiddleware({ actor })]`. Throws `ConfigurationError` for an
 * `actor` or a `tenant` that is no function, and on Cloudflare without a `tenant`.
 */
export interface BoundaMiddlewareFunction {
  (options?: BoundaMiddlewareOptions): BoundaMiddleware;
}

/**
 * Stops the running app, if any, and forgets it, so the next request boots again. Resolves once
 * every app booted under the same key has stopped, including one a later `createBounda` is still
 * stopping.
 */
export interface DisposeBoundaFunction {
  (): Promise<void>;
}

export interface Bounda<R extends Registry = AppRegistry> {
  /**
   * The context that holds the app in loaders and actions: `context.get(bounda)`.
   */
  readonly bounda: RouterContext<BoundaClient<R>>;
  readonly boundaMiddleware: BoundaMiddlewareFunction;
  readonly dispose: DisposeBoundaFunction;
  readonly handleError: HandleBoundaErrorFunction;
}

export interface CreateBoundaFunction {
  <R extends Registry = AppRegistry>(args?: CreateBoundaArgs<R>): Bounda<R>;
}

const DEFAULT_KEY = "bounda.app";

/**
 * Wires Bounda into a React Router app: a context for the running app and the middleware that
 * boots it once and provides it to every loader and action. Declare it once in a server module,
 * mount the middleware in `root.tsx` and export `handleError` from `app/entry.server.tsx`, which
 * logs what a request throws as the app's `runtime.telemetry.errorText` says. By default a command resolves once the read models
 * reflect it (see `consistency`). When the server module is re-evaluated in development, the next
 * request boots from the new modules only once the previous app has stopped, so the two never
 * hold the storage at once. Throws `ConfigurationError` for a `consistency` it does not know.
 *
 * @example
 * // app/bounda.server.ts
 * export const { bounda, boundaMiddleware, handleError } = createBounda({
 *   boot: (args) => boot({ ...args, registry }),
 * });
 *
 * // app/root.tsx
 * export const middleware = [boundaMiddleware({ actor })];
 *
 * // app/entry.server.tsx
 * export { handleError } from "./bounda.server.ts";
 *
 * // app/routes/user.tsx
 * export const action = ({ params, context }: Route.ActionArgs) =>
 *   context.get(bounda).commands.activateUser({ userId: params.userId });
 */
export const createBounda: CreateBoundaFunction = <R extends Registry = AppRegistry>({
  // Imported on demand, so that importing this package does not load Node's modules on Cloudflare.
  boot: bootApp = async (args) => (await import("@bounda-dev/core/node")).boot<R>(args),
  key = DEFAULT_KEY,
  consistency = "read-your-writes",
  logger,
  errorText = "omit",
  tenantApps,
  registry,
  witness,
}: CreateBoundaArgs<R> = {}): Bounda<R> => {
  const apps = createHostedApps<R>({
    boot: (tenant) =>
      tenant === undefined && witness === undefined
        ? bootApp()
        : bootApp({
            ...(tenant === undefined ? {} : { tenant }),
            ...(witness === undefined ? {} : { witness }),
          }),
    key,
    consistency,
    tenantApps,
  });
  const bounda = createContext<BoundaClient<R>>();
  let consoleLogger: Promise<Logger> | undefined;
  // What `handleError` logs, through the witness when there is one.
  const logged = (to: Logger): Logger => (witness === undefined ? to : witness.logger(to));
  const given = logger === undefined ? undefined : logged(logger);
  // Where `handleError` and the host log go.
  const hostLogger = (): Logger | Promise<Logger> => {
    if (given !== undefined) return given;
    consoleLogger ??= import("@bounda-dev/core/node").then((node) =>
      logged(node.createConsoleLogger()),
    );
    return consoleLogger;
  };
  const refuse = requestRefusals({ registry, env: process.env, logger: hostLogger });

  // One app serves every request.
  const sharedMiddleware =
    (actor: ActorFunction | undefined): BoundaMiddleware =>
    async (args, next) => {
      const app = await apps.shared();
      const client = await actAs({
        client: app,
        actor: actor === undefined ? undefined : () => actor(args),
        refuse: (reason) => refuse(args, reason, { tenant: app.tenant }),
      });
      args.context.set(bounda, await withIdempotencyKey(client, args.request));
      return next();
    };

  const tenantMiddleware =
    (actor: ActorFunction | undefined, tenant: TenantFunction): BoundaMiddleware =>
    async (args, next) => {
      const name = await tenantOfRequest({
        tenant: () => tenant(args),
        refuse: (reason) => refuse(args, reason),
      });
      return apps.withTenant(name, async (app) => {
        const client = await actAs({
          client: app,
          actor: actor === undefined ? undefined : () => actor(args),
          refuse: (reason) => refuse(args, reason, { tenant: name }),
        });
        args.context.set(bounda, await withIdempotencyKey(client, args.request));
        return next();
      });
    };

  const boundaMiddleware: BoundaMiddlewareFunction = (options = {}) => {
    checkMiddlewareOptions(options);
    const { actor, tenant } = options;
    return tenant === undefined ? sharedMiddleware(actor) : tenantMiddleware(actor, tenant);
  };

  const handleError = createHandleError({
    message: "request failed",
    // Before any app has booted, what `boot()` would resolve without the configuration.
    errorText: () =>
      apps.errorText() ??
      resolveErrorText({ env: process.env, fallback: errorText, ignoreInvalidEnv: true }),
    logger: hostLogger,
  });

  return { bounda, boundaMiddleware, dispose: apps.dispose, handleError };
};
