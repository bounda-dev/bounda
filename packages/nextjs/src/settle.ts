import type { AppLag, BoundaApp, Registry } from "@bounda-dev/core";
import { nextWake, wakeLagOf } from "@bounda-dev/core/host";
import { type WakeMessage, wakeAt } from "./wake-queue.ts";

type App = Pick<BoundaApp<Registry>, "tenant" | "getLag" | "nextDueAt" | "runUntilIdle">;

const SECOND_MS = 1_000;
const PASSES_PER_SLICE = 10;
// How long one function works before it leaves the rest to the next one: a function has a limit
// of its own, which the project sets.
const WORK_MS = 20_000;
// How long after the request that began it a message takes over work the function did not end.
const TAKE_OVER_MS = 60_000;
// The wait for work nobody knows when can go on doubles, up to this, with each wake-up in a row
// that finds some.
const MAX_RETRY_MS = 64_000;

const roundUp = (at: number, step: number): number => Math.ceil(at / step) * step;

interface Pending {
  readonly at: number;
  /**
   * Whether nobody knows when it can go on, only that it could not now.
   */
  readonly waiting: boolean;
}

interface Found {
  readonly idle: boolean;
  readonly settled: boolean;
  readonly waits: number;
}

const pendingOf = async (
  app: App,
  { idle, settled, waits }: Found,
): Promise<Pending | undefined> => {
  const [lag, due] = await Promise.all([app.getLag(), app.nextDueAt()]);
  const now = Date.now();
  const retryMs = Math.min(MAX_RETRY_MS, SECOND_MS * 2 ** waits);
  // When a subscriber behind goes on, if this process saw it fail: at the end of its back-off.
  const retryOf = ({ failing, ...each }: AppLag["subscribers"][number]): number | undefined => {
    const at = failing === undefined ? now : Date.parse(failing.retryAt);
    return at > now && !("lag" in each && each.lag === 0) ? at : undefined;
  };
  const known = [
    ...(due === null ? [] : [due.getTime()]),
    ...(lag.frozen ? [] : lag.subscribers.flatMap((each) => retryOf(each) ?? [])),
  ];
  const others = lag.subscribers.filter((each) => retryOf(each) === undefined);
  const at = nextWake({
    idle,
    settled,
    ...wakeLagOf({
      frozen: lag.frozen,
      subscribers: others,
      maxLag: others.some((each) => "unreadable" in each) ? null : 0,
    }),
    rebuild: "none",
    due: null,
    now,
    retryMs,
  });
  const waiting = at !== null && at > now;
  // On the same steps for whoever asks, so that they all ask for one wake-up.
  if (at !== null) known.push(waiting ? roundUp(at, retryMs) : at);
  return known.length === 0 ? undefined : { at: Math.min(...known), waiting };
};

// The last wake-up each app of this process asked for.
const asked = new WeakMap<App, number>();

const ask = async (app: App, message: Omit<WakeMessage, "tenant">): Promise<void> => {
  if (asked.get(app) === message.at) return;
  await wakeAt({ ...message, tenant: app.tenant });
  asked.set(app, message.at);
};

const work = async (app: App): Promise<boolean> => {
  const until = Date.now() + WORK_MS;
  for (;;) {
    const { idle } = await app.runUntilIdle({ maxPasses: PASSES_PER_SLICE });
    if (idle || Date.now() >= until) return idle;
  }
};

/**
 * Runs what is due and has Vercel wake the app for what is left. `woken` is the message that began
 * it, when one did: Vercel delivers it again if this does not end.
 */
export const settle = async (app: App, woken?: WakeMessage): Promise<void> => {
  const waits = woken?.waits ?? 0;
  if (woken === undefined) {
    const pending = await pendingOf(app, { idle: true, settled: false, waits });
    if (pending === undefined) return;
    if (pending.at > Date.now()) return ask(app, { at: roundUp(pending.at, SECOND_MS), waits: 0 });
    // The function may be stopped before it ends. Without who takes over, it still does what it can.
    await ask(app, { at: roundUp(Date.now() + TAKE_OVER_MS, TAKE_OVER_MS), waits: 0 }).catch(
      () => undefined,
    );
  }
  const idle = await work(app);
  const pending = await pendingOf(app, { idle, settled: true, waits });
  if (pending === undefined) return;
  // Past the second it is, and the one `woken` was for: a message for either was delivered.
  const soonest = Math.max(Date.now(), woken?.at ?? 0) + 1;
  const at = roundUp(Math.max(pending.at, soonest), SECOND_MS);
  await ask(app, { at, waits: pending.waiting ? waits + 1 : 0 });
};
