import {
  type BoundaApp,
  type HostRejectionReason,
  hostLogOf,
  type Registry,
  resolveErrorText,
} from "@bounda-dev/core";
import type { ErrorText } from "@bounda-dev/core/config";
import { type CreateHostedAppsArgs, createHostedApps } from "@bounda-dev/core/host";
import { boot, createConsoleLogger } from "@bounda-dev/core/node";
import * as generated from "@bounda-dev/nextjs/registry";
import { digest } from "./digest.ts";
import { sharedGeneration } from "./generation.ts";
import { createReload } from "./reload.ts";
import { isOnDisk, type ProjectVersion } from "./version.ts";

const { registry } = generated;

const hosted: CreateHostedAppsArgs<Registry> = {
  key: "bounda.app",
  consistency: "read-your-writes",
  // Next.js evaluates this module more than once per process: one evaluation that stopped the
  // running app would fail the requests it is serving.
  takeover: false,
  boot: () =>
    boot({
      registry,
      importConfig: () => import("@bounda-dev/nextjs/config"),
      // Next.js has loaded its own `.env` files, `.env.local` and `.env.production` among them.
      loadEnv: false,
      // Next.js finishes the requests in flight before it exits, and they need the app.
      signals: false,
    }),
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
        takeOver: () => void createHostedApps<Registry>({ ...hosted, takeover: true }),
      })
    : undefined;

/**
 * The app the server runs, booted and started by whoever asks first, and again by the next one
 * after a boot that failed or, under `next dev`, after a change to what it was booted from.
 */
export const runningApp = (): Promise<BoundaApp<Registry>> =>
  reload === undefined ? apps.shared() : reload(apps.shared);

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
  { tenant, target }: { readonly tenant: string; readonly target: string },
): Promise<void> => {
  const record = hostLogOf({ registry, env: process.env, logger: createConsoleLogger() });
  await record({ tenant, reason, target, actor: null });
};
