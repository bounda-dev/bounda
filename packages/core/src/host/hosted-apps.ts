import type { ErrorText } from "../config/types.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { BoundaApp } from "../kernel/app.ts";
import { type Consistency, checkConsistency, readYourWrites } from "../kernel/read-your-writes.ts";
import { runtimeText } from "../kernel/shared/runtime-text.ts";
import type { Registry } from "../modules/registry.ts";
import type { AppRegistry } from "../register/index.ts";

/**
 * How many tenants' apps a host keeps running, and for how long without a request.
 */
export interface TenantAppsOptions {
  /**
   * At least 1. The app of the tenant least recently served goes first. Defaults to
   * `DEFAULT_TENANT_APPS`.
   */
  readonly max?: number;
  /**
   * An app without a request for this long is stopped at the next request of any tenant;
   * `Infinity` keeps it. Defaults to `DEFAULT_TENANT_IDLE_MS`.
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

export interface CreateHostedAppsArgs<R extends Registry = AppRegistry> {
  /**
   * Boots an app: `tenant`'s, or, without one, the app every request shares. One that serves
   * another tenant is stopped, and the request that asked for it rejects with
   * `ConfigurationError`.
   */
  readonly boot: (tenant?: string) => Promise<BoundaApp<R>>;
  /**
   * Where the running apps are kept on `globalThis`, so they survive a reload of the module that
   * holds them; one host per key.
   */
  readonly key: string;
  readonly consistency: Consistency;
  readonly tenantApps?: TenantAppsOptions | undefined;
  /**
   * Whether this call stops the apps an earlier one under the same key runs, so that the next
   * request boots from this one's `boot`. Defaults to `true`. With `false` it serves those apps:
   * for a framework that evaluates the module that calls it more than once in a process that never
   * reloads it.
   */
  readonly takeover?: boolean;
}

/**
 * The apps a process runs for the requests it serves.
 */
export interface HostedApps<R extends Registry = AppRegistry> {
  /**
   * The app every request shares, booted and started on the first call, and again on the next one
   * after a failed boot or a `dispose`.
   */
  readonly shared: () => Promise<BoundaApp<R>>;
  /**
   * Runs `work` with the app of `tenant`, booted and started on its first request, and resolves
   * to what `work` does. The app is not stopped for being idle or past the bound until `work` has
   * ended.
   */
  readonly withTenant: <Result>(
    tenant: string,
    work: (app: BoundaApp<R>) => Promise<Result>,
  ) => Promise<Result>;
  /**
   * The `runtime.telemetry.errorText` of an app running now, `undefined` while none has booted.
   */
  readonly errorText: () => ErrorText | undefined;
  /**
   * Stops every app and forgets it. Resolves once those booted under the same key have stopped,
   * including those an earlier `createHostedApps` left stopping.
   */
  readonly dispose: () => Promise<void>;
}

export interface CreateHostedAppsFunction {
  <R extends Registry = AppRegistry>(args: CreateHostedAppsArgs<R>): HostedApps<R>;
}

interface Slot<R extends Registry> {
  app?: Promise<BoundaApp<R>> | undefined;
  retired?: Promise<void> | undefined;
  /**
   * The rule of the app `app` resolved to, read without waiting for a boot in flight.
   */
  errorText?: ErrorText | undefined;
}

// A tenant's app, the requests it serves now, and when it served the last one.
interface TenantApp {
  readonly slot: Slot<Registry>;
  inFlight: number;
  lastUsed: number;
  readonly drained: (() => void)[];
}

// The apps of each tenant under a key, the one served last at the end, and the stops of those let
// go: a call that serves the apps of an earlier one also waits for what that one is stopping.
interface TenantApps {
  readonly running: Map<string, TenantApp>;
  readonly stopping: Set<Promise<void>>;
}

// Kept on `globalThis` as each slot is.
const tenantAppsFor = (key: string): TenantApps => {
  const store = globalThis as unknown as Record<symbol, TenantApps | undefined>;
  const symbol = Symbol.for(`${key}:tenants`);
  const existing = store[symbol];
  if (existing !== undefined) return existing;
  const created: TenantApps = { running: new Map(), stopping: new Set() };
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
  boot: () => Promise<BoundaApp<R>>,
  consistency: Consistency,
): Promise<BoundaApp<R>> => {
  if (slot.app !== undefined) return slot.app;
  const starting = (slot.retired === undefined ? boot() : slot.retired.then(() => boot()))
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

// The app `boot` gives for a tenant: one that serves another tenant would hand its data over.
const bootTenant = async <R extends Registry>(
  boot: (tenant?: string) => Promise<BoundaApp<R>>,
  tenant: string,
): Promise<BoundaApp<R>> => {
  const app = await boot(tenant);
  if (app.tenant === tenant) return app;
  await app.stop();
  throw runtimeText(
    new ConfigurationError(
      `The request is for tenant ${tenant}, and boot gave the app of tenant ${app.tenant}: pass the tenant it receives on, as in boot: (args) => boot({ ...args, registry })`,
    ),
  );
};

/**
 * Keeps the apps a host serves its requests from, for a package that ties Bounda to a web
 * framework in a process that stays up: one app for every request, or one for each tenant, each
 * booted once, on its first request. Called again under the same key, as when a development server
 * reloads the module, it stops the previous apps, unless `takeover` is `false`; the shared app
 * boots again only once the previous one has stopped, so the two never hold the storage at once.
 * Throws
 * `ConfigurationError` for a `consistency` it does not know, or for `tenantApps` that hold no
 * whole number of apps or no duration.
 */
export const createHostedApps: CreateHostedAppsFunction = <R extends Registry = AppRegistry>({
  boot,
  key,
  consistency,
  tenantApps: { max = DEFAULT_TENANT_APPS, idleMs = DEFAULT_TENANT_IDLE_MS } = {},
  takeover = true,
}: CreateHostedAppsArgs<R>): HostedApps<R> => {
  checkConsistency(consistency);
  checkTenantApps({ max, idleMs });
  const slot = slotFor<R>(key);
  const { running: tenants, stopping } = tenantAppsFor(key);
  const evict = (name: string, app: TenantApp): void => {
    if (tenants.get(name) === app) tenants.delete(name);
    const stopped = retireWhenDrained(app);
    stopping.add(stopped);
    void stopped.finally(() => stopping.delete(stopped));
  };
  if (takeover) {
    void retire(slot);
    for (const [name, app] of [...tenants]) evict(name, app);
  }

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

  return {
    shared: () => load(slot, () => boot(), consistency),
    withTenant: async (tenant, work) => {
      const app = tenantApp(tenant);
      app.inFlight += 1;
      try {
        return await work(
          await load(app.slot as Slot<R>, () => bootTenant(boot, tenant), consistency),
        );
      } finally {
        release(app);
      }
    },
    errorText: () =>
      slot.errorText ??
      [...tenants.values()].find(({ slot: each }) => each.errorText !== undefined)?.slot.errorText,
    dispose: async () => {
      for (const [name, app] of [...tenants]) evict(name, app);
      await Promise.all([retire(slot), ...stopping]);
    },
  };
};
