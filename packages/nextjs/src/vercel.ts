import "server-only";
import { errorFields } from "@bounda-dev/core";
import { createConsoleLogger } from "@bounda-dev/core/node";
import { errorTextOf, tenantHolder } from "./host.ts";
import { onVercel } from "./on-vercel.ts";
import type { WakeMessage } from "./wake-queue.ts";

const MAX_DELIVERIES = 5;
const FIRST_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 300;

export interface WakeRouteFunction {
  (request: Request): Promise<Response>;
}

const log = (tenant: string, message: string, error: unknown): void => {
  createConsoleLogger().error(message, {
    tenant,
    ...errorFields({ error, errorText: errorTextOf() }),
  });
};

// The deployment a message wakes is the one that left it, which may no longer be the live one.
const passedOn = async (message: WakeMessage, deliveries: number): Promise<boolean> => {
  // One passed on to here stays, unless it failed: then this may be what a rollback left behind.
  if (message.forwarded !== undefined && deliveries === 1) return false;
  const { liveDeployment } = await import("./live-deployment.ts");
  const live = await liveDeployment();
  if (live === undefined || live === process.env.VERCEL_DEPLOYMENT_ID) return false;
  const { forward } = await import("./wake-queue.ts");
  try {
    await forward(message, live);
    return true;
  } catch (error) {
    log(message.tenant, "the live deployment could not be woken; this one runs what is due", error);
    return false;
  }
};

const wake = async (message: WakeMessage, deliveries: number): Promise<void> => {
  if (await passedOn(message, deliveries)) return;
  const { settle } = await import("./settle.ts");
  const { app, release } = await tenantHolder(undefined)(message.tenant);
  try {
    await settle(app, message);
  } finally {
    release();
  }
};

/**
 * Runs what Bounda has pending when Vercel wakes it, at the time a scheduled command, a deadline of
 * a process or a retry is due: Vercel stops the process between requests. Export it from
 * `app/api/bounda/route.ts`, and have `vercel.json` trigger that file with the topic `bounda`,
 * which also keeps it out of reach from outside:
 *
 * @example
 * // app/api/bounda/route.ts
 * export { POST } from "@bounda-dev/nextjs/vercel";
 *
 * // vercel.json
 * {
 *   "functions": {
 *     "app/api/bounda/route.ts": {
 *       "experimentalTriggers": [{ "type": "queue/v2beta", "topic": "bounda" }]
 *     }
 *   }
 * }
 *
 * It answers 404 anywhere but on Vercel, and in a build whose `vercel.json` does not trigger it.
 */
export const POST: WakeRouteFunction = async (request) => {
  // Without the trigger, anyone could call it.
  if (!onVercel() || process.env.BOUNDA_WAKE_ROUTE !== "triggered") {
    return new Response(null, { status: 404 });
  }
  const { Queue } = await import("@vercel/queue");
  const handle = new Queue().handleCallback<WakeMessage>(
    async (message, { deliveryCount }) => {
      try {
        await wake(message, deliveryCount);
      } catch (error) {
        log(message.tenant, "what is due could not run; Vercel tries again", error);
        if (message.failingSince === undefined && deliveryCount < MAX_DELIVERIES) throw error;
        const { wakeWhileFailing } = await import("./wake-queue.ts");
        if (!(await wakeWhileFailing(message))) {
          log(message.tenant, "what is due failed for days; the next request tries again", error);
        }
      }
    },
    {
      retry: (_error, { deliveryCount }) => ({
        afterSeconds: Math.min(MAX_RETRY_SECONDS, FIRST_RETRY_SECONDS * 2 ** (deliveryCount - 1)),
      }),
    },
  );
  return handle(request);
};
