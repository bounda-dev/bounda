import {
  type BoundaApp,
  type HostRejectionReason,
  hostLogOf,
  type Registry,
} from "@bounda-dev/core";
import { createHostedApps } from "@bounda-dev/core/host";
import { boot, createConsoleLogger } from "@bounda-dev/core/node";
import { registry } from "@bounda-dev/nextjs/registry";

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
 * after a boot that failed.
 */
export const runningApp = (): Promise<BoundaApp<Registry>> => apps.shared();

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
