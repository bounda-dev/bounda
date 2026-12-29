import {
  type BoundaApp,
  ConfigurationError,
  type HostRejectionReason,
  hostLogOf,
  type Registry,
  resolveErrorText,
} from "@bounda-dev/core";
import { runtimeText } from "@bounda-dev/core/adapter";
import {
  type Config,
  DEFAULT_TENANT,
  type ErrorText,
  type ProjectConfig,
} from "@bounda-dev/core/config";
import {
  type CreateHostedAppsArgs,
  createHostedApps,
  type TenantAppsOptions,
} from "@bounda-dev/core/host";
import { boot, createConsoleLogger } from "@bounda-dev/core/node";
import * as generated from "@bounda-dev/nextjs/registry";
import { digest } from "./digest.ts";
import { sharedGeneration } from "./generation.ts";
import { onVercel } from "./on-vercel.ts";
import { createReload } from "./reload.ts";
import { isOnDisk, type ProjectVersion } from "./version.ts";

const { registry } = generated;

type Boot = CreateHostedAppsArgs<Registry>["boot"];

const asWeb = ({ runtime, ...config }: Config): Config => ({
  ...config,
  runtime: { ...runtime, role: "web" },
});

// The project's configuration. On Vercel, without the background work, which would only run while
// a request is served: `settleAfterResponse` and the wake-up route run it.
const importConfig = async (): Promise<Readonly<Record<string, unknown>>> => {
  const module: { readonly default: ProjectConfig } = await import("@bounda-dev/nextjs/config");
  if (!onVercel()) return module;
  const { default: config } = module;
  return {
    ...module,
    default: typeof config === "function" ? (args) => asWeb(config(args)) : asWeb(config),
  } satisfies { readonly default: ProjectConfig };
};

const ownBoot: Boot = (tenant) =>
  boot({
    registry,
    importConfig,
    ...(tenant === undefined ? {} : { tenant }),
    // Next.js has loaded its own `.env` files, `.env.local` and `.env.production` among them.
    loadEnv: false,
    // Next.js finishes the requests in flight before it exits, and they need the app.
    signals: false,
  });

// The boot of the evaluation that `reload` chose. One from before a change may still be the first
// to ask for a tenant, and what it boots serves every later request.
const BOOT = Symbol.for("bounda.nextjs:boot");
const store = globalThis as unknown as Record<symbol, Boot | undefined>;

const hosted: CreateHostedAppsArgs<Registry> = {
  key: "bounda.app",
  consistency: "read-your-writes",
  // Next.js evaluates this module more than once per process: one evaluation that stopped the
  // running app would fail the requests it is serving.
  takeover: false,
  boot: (tenant) => (store[BOOT] ?? ownBoot)(tenant),
};
const apps = createHostedApps<Registry>(hosted);

const reload =
  process.env.NODE_ENV === "development"
    ? createReload({
        // `version-loader.ts` adds it, under `next dev` alone.
        version: Reflect.get(generated, "version") as ProjectVersion | undefined,
        // Next.js reads its `.env` files again when they change, and the configuration may read them.
        environment: digest(JSON.stringify(Object.entries(process.env).sort())),
        generation: sharedGeneration(),
        isOnDisk,
        takeOver: (replaces) => {
          store[BOOT] = ownBoot;
          if (replaces) createHostedApps<Registry>({ ...hosted, takeover: true });
        },
      })
    : undefined;

const fromCurrent = <App>(start: () => Promise<App>): Promise<App> =>
  reload === undefined ? start() : reload(start);

/**
 * The app the server runs, booted and started by whoever asks first, and again by the next one
 * after a boot that failed or, under `next dev`, after a change to what it was booted from.
 */
export const runningApp = (): Promise<BoundaApp<Registry>> => fromCurrent(apps.shared);

export interface HeldApp {
  readonly app: BoundaApp<Registry>;
  /**
   * Lets the app be stopped, which it is not before.
   */
  readonly release: () => void;
}

/**
 * The app of a tenant, booted and started by whoever asks first, as `runningApp` is. It rejects
 * only when the app does not boot.
 */
export interface HoldAppFunction {
  (tenant: string): Promise<HeldApp>;
}

export interface TenantHolderFunction {
  (tenantApps: TenantAppsOptions | undefined): HoldAppFunction;
}

// The tenant the environment names for `runningApp`, as `boot` reads it.
const namedTenant = (): string | undefined => process.env.BOUNDA_TENANT?.trim() || undefined;

export const tenantHolder: TenantHolderFunction = (tenantApps) => {
  const { withTenant } = createHostedApps<Registry>({ ...hosted, tenantApps });
  return async (tenant) => {
    // It has an app already when the server started one, and two would work on one database.
    if (tenant === (namedTenant() ?? DEFAULT_TENANT)) {
      const app = await runningApp();
      // Under `next dev`, one from before `BOUNDA_TENANT` changed may still run.
      if (app.tenant === tenant) return { app, release: () => {} };
    }
    return fromCurrent(
      () =>
        new Promise<HeldApp>((resolve, reject) => {
          const work = (app: BoundaApp<Registry>) =>
            new Promise<void>((release) => resolve({ app, release }));
          withTenant(tenant, work).catch(reject);
        }),
    );
  };
};

/**
 * Whether the server knows which app to start before a visit: not when `bounda.config.ts` is a
 * function of the tenant, unless `BOUNDA_TENANT` names one.
 */
export const startsWithServer = async (): Promise<boolean> => {
  const { default: config } = await import("@bounda-dev/nextjs/config");
  return typeof config !== "function" || namedTenant() !== undefined;
};

/**
 * Rejects with `ConfigurationError` when `bounda.config.ts` is not a function of the tenant.
 * `boot` refuses it too, but the default tenant is served from the app the server starts.
 */
export const checkTenantConfig = async (): Promise<void> => {
  const { default: config } = await import("@bounda-dev/nextjs/config");
  if (typeof config === "function") return;
  throw runtimeText(
    new ConfigurationError(
      "createBounda names a tenant for each request, and bounda.config.ts gives every tenant one configuration, and so one database: export a function of the tenant, as in defineConfig(({ tenant }) => ({ storage: postgresql({ url, schema: tenant }) })). If the app serves a single tenant, leave tenant out and set BOUNDA_TENANT",
    ),
  );
};

/**
 * Whether what `app` throws at a request keeps its text, or, without one, what kept it from
 * booting, its configuration maybe: then `BOUNDA_ERROR_TEXT` alone tells. Under `next dev`, always.
 */
export const errorTextOf = (app?: BoundaApp<Registry>): ErrorText => {
  if (process.env.NODE_ENV === "development") return "include";
  return (
    app?.config.runtime.telemetry.errorText ??
    resolveErrorText({ env: process.env, ignoreInvalidEnv: true })
  );
};

/**
 * Records in the host log a request refused before the app served its call to `target`.
 */
export const refuseRequest = async (
  reason: HostRejectionReason,
  { tenant, target }: { readonly tenant: string | null; readonly target: string },
): Promise<void> => {
  const record = hostLogOf({ registry, env: process.env, logger: createConsoleLogger() });
  await record({ tenant, reason, target, actor: null });
};
