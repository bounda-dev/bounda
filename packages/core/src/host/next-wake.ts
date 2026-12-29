import type { AppLag } from "../kernel/app.ts";

export interface NextWakeArgs {
  /**
   * What `runUntilIdle` said: `false` when it ran out of passes with work left.
   */
  readonly idle: boolean;
  /**
   * `true` after a round of work: events still behind the head are held by a retry back-off, not
   * new. `false` after a command: they are new and should be handled at once.
   */
  readonly settled: boolean;
  /**
   * How far the furthest subscriber read is behind the head of the stream.
   */
  readonly lag: number;
  /**
   * `true` when a subscriber's checkpoint could not be read: it may be behind, so the host tries
   * again after `retryMs`.
   */
  readonly unread: boolean;
  /**
   * A paused read model rebuild: `"next"` when its next slice can run at once, `"held"` when the
   * last one failed and should wait `retryMs`.
   */
  readonly rebuild: "none" | "next" | "held";
  /**
   * What `nextDueAt` said.
   */
  readonly due: Date | null;
  readonly now: number;
  readonly retryMs: number;
}

export interface NextWakeFunction {
  (args: NextWakeArgs): number | null;
}

/**
 * When a host with no background loop has to run the app again: a time on the app's clock, in
 * milliseconds like `now`, not a delay, and never before it; `null` when nothing is pending.
 */
export const nextWake: NextWakeFunction = ({
  idle,
  settled,
  lag,
  unread,
  rebuild,
  due,
  now,
  retryMs,
}) => {
  const candidates: number[] = [];
  if (!idle || rebuild === "next") candidates.push(now);
  if (lag > 0) candidates.push(settled ? now + retryMs : now);
  if (unread) candidates.push(now + retryMs);
  if (rebuild === "held") candidates.push(now + retryMs);
  if (due !== null) candidates.push(Math.max(due.getTime(), now));
  return candidates.length === 0 ? null : Math.min(...candidates);
};

export interface WakeLagOfFunction {
  (lag: Pick<AppLag, "subscribers" | "maxLag" | "frozen">): Pick<NextWakeArgs, "lag" | "unread">;
}

/**
 * What `nextWake` asks of the app's lag; none while the tenant is frozen, whose lag stays until
 * lifting the freeze wakes the host again.
 */
export const wakeLagOf: WakeLagOfFunction = ({ subscribers, maxLag, frozen }) =>
  frozen
    ? { lag: 0, unread: false }
    : {
        lag: Math.max(0, ...subscribers.map((each) => ("lag" in each ? each.lag : 0))),
        unread: maxLag === null,
      };
