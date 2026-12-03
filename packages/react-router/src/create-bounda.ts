import {
  type AppRegistry,
  type BoundaApp,
  type BoundaClient,
  ConfigurationError,
  type Consistency,
  checkConsistency,
  type Logger,
  type Registry,
  readYourWrites,
  resolveErrorText,
  type Witness,
} from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import { createContext, type MiddlewareFunction, type RouterContext } from "react-router";
import { type ActorFunction, actAs } from "./actor.ts";
import { createHandleError, type HandleBoundaErrorFunction } from "./handle-error.ts";
import { requestRefusals } from "./host-log.ts";
import { withIdempotencyKey } from "./idempotency-key.ts";
import { checkMiddlewareOptions } from "./middleware-options.ts";
import { type TenantFunction, tenantOfRequest } from "./tenant.ts";

export interface BootBoundaArgs {
  /**
   * The tenant the app serves, when the middleware's `tenant` names one per request.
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
 * How many tenants' apps the middleware keeps running, and for how long without a request.
 */
export interface TenantAppsOptions {
  /**
   * At least 1. The app of the tenant least recently served goes first.
   */
  readonly max?: number;
  /**
   * An app without a request for this long is stopped at the next request of any tenant;
   * `Infinity` keeps it.
   */
  readonly idleMs?: number;
}

/**
 * How many tenants' apps run at once by default.
 */
export const DEFAULT_TENANT_APPS = 100;

/**
 * How long, in milliseconds, a tenant's app is kept without a request by default.
 */
export const DEFAULT_TENANT_IDLE_MS: number = 15 * 60_000;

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
   * Names the tenant of each request, for a project that serves several, each its own database.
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

interface Slot<R extends Registry> {
  app?: Promise<BoundaApp<R>> | undefined;
  retired?: Promise<void> | undefined;
  /**
   * The rule of the app `app` resolved to, read without waiting for a boot in flight.
   */
  errorText?: ErrorText | undefined;
}

const DEFAULT_KEY = "bounda.app";

// A tenant's app, the requests it serves now, and when it served the last one.
interface TenantApp {
  readonly slot: Slot<Registry>;
  inFlight: number;
  lastUsed: number;
  readonly drained: (() => void)[];
}

// The apps of each tenant under a key, the one served last at the end, kept on `globalThis` as
// each slot is.
const tenantAppsFor = (key: string): Map<string, TenantApp> => {
  const store = globalThis as unknown as Record<symbol, Map<string, TenantApp> | undefined>;
  const symbol = Symbol.for(`${key}:tenants`);
  const existing = store[symbol];
  if (existing !== undefined) return existing;
  const created = new Map<string, TenantApp>();
  store[symbol] = created;
  return created;
};

// Stops a tenant's app once the requests it serves have ended.
const retireWhenDrained = async (app: TenantApp): Promise<void> => {
  if (app.inFlight > 0) await new Promise<void>((resolve) => app.drained.push(resolve));
  await retire(app.slot);
};

const checkTenantApps = ({ max, idleMs }: Required<TenantAppsOptions>): void => {
  if (!Number.isInteger(max) || max < 1) {
    throw new ConfigurationError(`tenantApps.max must be a whole number of at least 1, got ${max}`);
  }
  if (typeof idleMs !== "number" || Number.isNaN(idleMs) || idleMs < 0) {
    throw new ConfigurationError(
      `tenantApps.idleMs must be a duration in milliseconds, got ${idleMs}`,
    );
  }
};

const slotFor = <R extends Registry>(key: string): Slot<R> => {
  const store = globalThis as unknown as Record<symbol, Slot<R> | undefined>;
  const symbol = Symbol.for(key);
  const existing = store[symbol];
  if (existing !== undefined) return existing;
  const created: Slot<R> = {};
  store[symbol] = created;
  return created;
};

const started = <R extends Registry>(app: BoundaApp<R>): BoundaApp<R> => {
  app.start();
  return app;
};

const retire = <R extends Registry>(slot: Slot<R>): Promise<void> => {
  const running = slot.app;
  slot.app = undefined;
  slot.errorText = undefined;
  if (running === undefined && slot.retired === undefined) return Promise.resolve();
  const stopping = (slot.retired ?? Promise.resolve()).then(async () => {
    const app = await running?.catch(() => undefined);
    await app?.stop();
  });
  const retired = stopping
    .catch(() => undefined)
    .then(() => {
      if (slot.retired === retired) slot.retired = undefined;
    });
  slot.retired = retired;
  return stopping;
};

const load = <R extends Registry>(
  slot: Slot<R>,
  bootApp: BootBoundaFunction<R>,
  consistency: Consistency,
): Promise<BoundaApp<R>> => {
  if (slot.app !== undefined) return slot.app;
  const starting = (slot.retired === undefined ? bootApp() : slot.retired.then(() => bootApp()))
    .then(started)
    .then((app) => {
      if (slot.app === starting) slot.errorText = app.config.runtime.telemetry.errorText;
      return consistency === "read-your-writes" ? readYourWrites(app) : app;
    });
  slot.app = starting;
  starting.catch(() => {
    if (slot.app === starting) slot.app = undefined;
  });
  return starting;
};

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
 *   boot: () => boot({ registry }),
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
  tenantApps: { max = DEFAULT_TENANT_APPS, idleMs = DEFAULT_TENANT_IDLE_MS } = {},
  registry,
  witness,
}: CreateBoundaArgs<R> = {}): Bounda<R> => {
  checkConsistency(consistency);
  checkTenantApps({ max, idleMs });
  const bounda = createContext<BoundaClient<R>>();
  const slot = slotFor<R>(key);
  void retire(slot);
  // Each tenant's app, by the key it is kept under; those of an earlier call under `key` go first.
  const tenants = tenantAppsFor(key);
  const stopping = new Set<Promise<void>>();
  const evict = (name: string, app: TenantApp): void => {
    if (tenants.get(name) === app) tenants.delete(name);
    const stopped = retireWhenDrained(app);
    stopping.add(stopped);
    void stopped.finally(() => stopping.delete(stopped));
  };
  for (const [name, app] of [...tenants]) evict(name, app);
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

  // The tenant's app, served last now; the apps past the bound or idle too long go.
  const tenantApp = (name: string): TenantApp => {
    const now = Date.now();
    const known = tenants.get(name);
    const app = known ?? { slot: {}, inFlight: 0, lastUsed: now, drained: [] };
    tenants.delete(name);
    tenants.set(name, app);
    for (const [other, each] of [...tenants]) {
      if (each !== app && each.inFlight === 0 && now - each.lastUsed >= idleMs) evict(other, each);
    }
    // The one served now is last, and `max` is at least 1: it never goes here.
    for (const [other, each] of [...tenants]) {
      if (tenants.size <= max) break;
      evict(other, each);
    }
    return app;
  };

  const release = (app: TenantApp): void => {
    app.inFlight -= 1;
    app.lastUsed = Date.now();
    if (app.inFlight === 0) for (const resolve of app.drained.splice(0)) resolve();
  };

  // One app serves every request.
  const sharedMiddleware =
    (actor: ActorFunction | undefined): BoundaMiddleware =>
    async (args, next) => {
      const booting = () => (witness === undefined ? bootApp() : bootApp({ witness }));
      const app = await load(slot, booting, consistency);
      const client = await actAs(app, actor, args, (reason) =>
        refuse(args, reason, { tenant: app.tenant }),
      );
      args.context.set(bounda, await withIdempotencyKey(client, args.request));
      return next();
    };

  const tenantMiddleware =
    (actor: ActorFunction | undefined, tenant: TenantFunction): BoundaMiddleware =>
    async (args, next) => {
      let name: string;
      try {
        name = await tenantOfRequest(tenant, args);
      } catch (error) {
        await refuse(args, "tenant-unresolved");
        throw error;
      }
      const app = tenantApp(name);
      app.inFlight += 1;
      try {
        const booted = await load(
          app.slot as Slot<R>,
          () => bootApp({ tenant: name, ...(witness === undefined ? {} : { witness }) }),
          consistency,
        );
        const client = await actAs(booted, actor, args, (reason) =>
          refuse(args, reason, { tenant: name }),
        );
        args.context.set(bounda, await withIdempotencyKey(client, args.request));
        return await next();
      } finally {
        release(app);
      }
    };

  const boundaMiddleware: BoundaMiddlewareFunction = (options = {}) => {
    checkMiddlewareOptions(options);
    const { actor, tenant } = options;
    return tenant === undefined ? sharedMiddleware(actor) : tenantMiddleware(actor, tenant);
  };

  const dispose: DisposeBoundaFunction = async () => {
    for (const [name, app] of [...tenants]) evict(name, app);
    await Promise.all([retire(slot), ...stopping]);
  };

  const handleError = createHandleError({
    message: "request failed",
    // Before any app has booted, what `boot()` would resolve without the configuration.
    errorText: () =>
      slot.errorText ??
      [...tenants.values()].find(({ slot: each }) => each.errorText !== undefined)?.slot
        .errorText ??
      resolveErrorText({ env: process.env, fallback: errorText, ignoreInvalidEnv: true }),
    logger: hostLogger,
  });

  return { bounda, boundaMiddleware, dispose, handleError };
};
