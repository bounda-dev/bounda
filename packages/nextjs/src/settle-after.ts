import { type BoundaApp, errorFields, type Registry } from "@bounda-dev/core";
import { createConsoleLogger } from "@bounda-dev/core/node";
import { after } from "next/server.js";
import { errorTextOf, type HeldApp } from "./host.ts";
import { onVercel } from "./on-vercel.ts";

type App = BoundaApp<Registry>;

// How long a request that only reads leaves the app alone once this process settled it: what
// changed since was settled by the request that changed it.
const QUIET_MS = 60_000;

const settledAt = new WeakMap<App, number>();
// The last turn each app was given, and the one among them that has not begun.
const last = new WeakMap<App, Promise<void>>();
const waiting = new WeakMap<App, Promise<void>>();

const settleAfter = async (previous: Promise<void> | undefined, app: App): Promise<void> => {
  await previous?.catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  waiting.delete(app);
  // Loaded here alone: elsewhere no server needs what it brings.
  const { settle } = await import("./settle.ts");
  await settle(app);
  settledAt.set(app, Date.now());
};

// One at a time per app: the calls of a request, and requests that end together, share one.
const settleTogether = (app: App): Promise<void> => {
  const joined = waiting.get(app);
  if (joined !== undefined) return joined;
  const turn = settleAfter(last.get(app), app);
  last.set(app, turn);
  waiting.set(app, turn);
  return turn;
};

export interface SettleAfterResponseArgs {
  readonly app: App;
  /**
   * The call the request made, as the host log names it.
   */
  readonly target: string;
  readonly hold: () => Promise<HeldApp>;
}

/**
 * Tells that the call has ended, and whether it failed.
 */
export interface CallEndedFunction {
  (failed?: boolean): void;
}

export interface SettleAfterResponseFunction {
  (args: SettleAfterResponseArgs): CallEndedFunction;
}

// What they resolve to is read later, or never, and leaves nothing for the background.
const STREAMS = ["streamPersonalData", "exportTenant"];

/**
 * On Vercel, where the process stops with the request, has the app do, once the response is sent
 * and the call has ended, what a command left for the background, and ask to be woken for the rest.
 * Anywhere else, nothing.
 */
export const settleAfterResponse: SettleAfterResponseFunction = ({ app, target, hold }) => {
  const call = Promise.withResolvers<boolean>();
  const ended: CallEndedFunction = (failed = false) => call.resolve(failed);
  if (!onVercel() || STREAMS.includes(target)) return ended;
  const settled = settledAt.get(app);
  const quiet =
    target.startsWith("queries.") && settled !== undefined && Date.now() - settled < QUIET_MS;
  after(async () => {
    // A read that failed may have found its read model behind, which the background mends.
    if (!(await call.promise) && quiet) return;
    try {
      const held = await hold();
      try {
        await settleTogether(held.app);
      } finally {
        held.release();
      }
    } catch (error) {
      createConsoleLogger().error(
        "what is due could not run, or no wake-up was left for it; the next request tries again",
        { tenant: app.tenant, ...errorFields({ error, errorText: errorTextOf(app) }) },
      );
      // Nobody may have looked at what the command left. When this fails too, a request does.
      const { takeOverAt, wakeAt } = await import("./wake-queue.ts");
      await wakeAt({ tenant: app.tenant, at: takeOverAt(), waits: 0 }).catch(() => undefined);
    }
  });
  return ended;
};
