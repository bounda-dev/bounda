import { setTimeout as sleep } from "node:timers/promises";
import type { AppLag, BoundaApp, Registry } from "@bounda-dev/core";
import { nextWake, wakeLagOf } from "@bounda-dev/core/host";
import { takeOverAt, type WakeMessage, wakeAt } from "./wake-queue.ts";

type App = Pick<BoundaApp<Registry>, "tenant" | "getLag" | "nextDueAt" | "runUntilIdle">;

const SECOND_MS = 1_000;
const PASSES_PER_SLICE = 10;
// How long one function works before it leaves the rest to the next one: a function has a limit
// of its own, which the project sets.
const WORK_MS = 20_000;
// How long the work waits for the message that would take it over to be accepted.
const TAKE_OVER_WAIT_MS = 2_000;
// The clocks of two functions differ: a wake-up asked for less ahead could be one already delivered.
const LEAD_MS = 2_000;
// A freeze lifted by another process, as the CLI, wakes nobody here: this looks for it.
const FROZEN_MS = 3_600_000;
// The wait for work nobody knows when can go on doubles, up to this, with each wake-up in a row
// that finds some.
const MAX_RETRY_MS = 64_000;
// The steps the retries of a subscriber are rounded up to, by its attempts.
const MAX_RETRY_STEP_MS = 32_000;

// How far ahead `core` puts what cannot run yet, at most, unless the project says otherwise.
const PUT_OFF_MS = 2_000;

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
  /**
   * What there was before the work, when a message began it.
   */
  readonly before?: { readonly position: number; readonly overdue: boolean } | undefined;
}

const pendingOf = async (
  app: App,
  { idle, settled, waits, before }: Found,
): Promise<Pending | undefined> => {
  const [lag, due] = await Promise.all([app.getLag(), app.nextDueAt()]);
  const now = Date.now();
  if (lag.frozen) {
    // What this process knows may be old: a round of work looks again.
    return { at: settled ? roundUp(now + 1, FROZEN_MS) : now, waiting: false };
  }
  const retryMs = Math.min(MAX_RETRY_MS, SECOND_MS * 2 ** waits);
  // When a subscriber behind goes on, if this process saw it fail: at the end of its back-off.
  const retryOf = ({ failing, ...each }: AppLag["subscribers"][number]): number | undefined => {
    if (failing === undefined || ("lag" in each && each.lag === 0)) return undefined;
    const at = Date.parse(failing.retryAt);
    // On steps, so that the wake-ups of requests and functions that saw it fail become one.
    const step = Math.min(MAX_RETRY_STEP_MS, SECOND_MS * 2 ** (failing.attempts - 1));
    return at > now ? roundUp(at, step) : undefined;
  };
  // What was due is due again at once, and nothing came of it: what holds it may take long to go.
  const postponed =
    due !== null &&
    before?.overdue === true &&
    lag.lastPosition === before.position &&
    due.getTime() <= now + PUT_OFF_MS;
  const known = [
    ...(due === null || postponed ? [] : [due.getTime()]),
    ...lag.subscribers.flatMap((each) => retryOf(each) ?? []),
  ];
  const others = lag.subscribers.filter((each) => retryOf(each) === undefined);
  const next = nextWake({
    idle,
    settled,
    ...wakeLagOf({
      frozen: false,
      subscribers: others,
      maxLag: others.some((each) => "unreadable" in each) ? null : 0,
    }),
    rebuild: "none",
    due: null,
    now,
    retryMs,
  });
  const at = next ?? (postponed ? now + retryMs : null);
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

const standing = async (app: App): Promise<Found["before"]> => {
  const [{ lastPosition: position }, due] = await Promise.all([app.getLag(), app.nextDueAt()]);
  return { position, overdue: due !== null && due.getTime() <= Date.now() };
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
    if (pending.at > Date.now()) {
      const at = Math.max(pending.at, Date.now() + LEAD_MS);
      return ask(app, { at: roundUp(at, SECOND_MS), waits: 0 });
    }
    // The function may be stopped before it ends. Without who takes over, it still does what it can.
    const asking = ask(app, { at: takeOverAt(), waits: 0 }).catch(() => undefined);
    await Promise.race([asking, sleep(TAKE_OVER_WAIT_MS, undefined, { ref: false })]);
  } else {
    // What was asked for may have been a step on the way, and this its message.
    asked.delete(app);
  }
  const before = woken && (await standing(app));
  const idle = await work(app);
  const pending = await pendingOf(app, { idle, settled: true, waits, before });
  if (pending === undefined) return;
  // Past the second it is, and the one `woken` was for: a message for either was delivered.
  const soonest = Math.max(Date.now(), woken?.at ?? 0) + 1;
  const at = roundUp(Math.max(pending.at, soonest), SECOND_MS);
  await ask(app, { at, waits: pending.waiting ? waits + 1 : 0 });
};
