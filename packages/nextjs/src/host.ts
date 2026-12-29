import {
  type BoundaApp,
  ConfigurationError,
  type HostRejectionReason,
  hostLogOf,
  type Registry,
} from "@bounda-dev/core";
import { createHostedApps } from "@bounda-dev/core/host";
import { boot, createConsoleLogger } from "@bounda-dev/core/node";
import { registry } from "@bounda-dev/nextjs/registry";
import { PHASE_PRODUCTION_BUILD } from "next/constants.js";

const apps = createHostedApps<Registry>({
  key: "bounda.app",
  consistency: "read-your-writes",
  // A production server evaluates this module once per bundle that holds it, all of the same
  // build: one that stopped the running app would fail the requests it is serving.
  takeover: process.env.NODE_ENV === "development",
  boot: () =>
    boot({
      registry,
      importConfig: () => import("@bounda-dev/nextjs/config"),
      // Next.js has loaded its own `.env` files, `.env.local` and `.env.production` among them.
      loadEnv: false,
      // Next.js finishes the requests in flight before it exits, and they need the app.
      signals: false,
    }),
});

/**
 * The app the server runs, booted and started by whoever asks first, and again by the next one
 * after a boot that failed. Rejects with `ConfigurationError` while `next build` runs.
 */
export const runningApp = async (): Promise<BoundaApp<Registry>> => {
  // `connection()` holds a build back, except on a route forced static, whose page would keep what
  // it read, personal data included, where a forgetting does not reach.
  if (process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) {
    throw new ConfigurationError(
      'Bounda was called while next build prerenders a route, which would keep what it read in a static page: remove dynamic = "force-static" from the route',
    );
  }
  return apps.shared();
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
