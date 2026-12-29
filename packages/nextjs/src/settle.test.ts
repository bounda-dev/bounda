import type { AppLag } from "@bounda-dev/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settle } from "./settle.ts";
import { queue, resetQueue } from "./test-support/queue.ts";

vi.mock("@vercel/queue", () => import("./test-support/queue.ts"));

type Subscriber = AppLag["subscribers"][number];

const DAY_MS = 86_400_000;
const NOW = Date.parse("2027-01-10T10:00:00.000Z");

const subscriber = (lag: number, retryAt?: number, attempts = 1): Subscriber =>
  ({
    name: "orders",
    lag,
    ...(retryAt === undefined
      ? {}
      : { failing: { attempts, retryAt: new Date(retryAt).toISOString() } }),
  }) as unknown as Subscriber;

interface State {
  subscribers?: readonly Subscriber[];
  due?: number | null;
  frozen?: boolean;
  /**
   * The end of the stream.
   */
  head?: number;
}

/**
 * An app in `before`, and in the next of `after` with each run.
 */
const appOf = (
  before: State,
  ...after: readonly (State & { readonly idle?: boolean; readonly tookMs?: number })[]
) => {
  let state = before;
  const runUntilIdle = vi.fn(async () => {
    const { idle = true, tookMs = 0, ...next } = after[runUntilIdle.mock.calls.length - 1] ?? {};
    vi.setSystemTime(Date.now() + tookMs);
    state = next;
    return { idle } as never;
  });
  return {
    tenant: "acme",
    runUntilIdle,
    nextDueAt: async () => (typeof state.due === "number" ? new Date(state.due) : null),
    getLag: async () =>
      ({
        subscribers: state.subscribers ?? [],
        maxLag: 0,
        frozen: state.frozen ?? false,
        lastPosition: state.head ?? 1,
      }) as never,
  };
};

const wakeUps = () => queue.sent.map(({ message }) => [Number(message.at) - NOW, message.waits]);

const woken = (waits = 0, at = NOW) => ({ tenant: "acme", at, waits });

beforeEach(() => {
  resetQueue();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});

afterEach(() => vi.useRealTimers());

describe("settle, after a request", () => {
  it("does nothing when nothing is pending", async () => {
    const app = appOf({});
    await settle(app);
    expect(app.runUntilIdle).not.toHaveBeenCalled();
    expect(queue.sent).toEqual([]);
  });

  it("only asks to be woken for what is due later, once however many requests end", async () => {
    const app = appOf({ due: NOW + 6_200 });
    await settle(app);
    await settle(app);
    expect(app.runUntilIdle).not.toHaveBeenCalled();
    expect(wakeUps()).toEqual([[7_000, 0]]);
    expect(queue.sent[0]?.message.tenant).toBe("acme");
  });

  it("asks again when the wake-up could not be left", async () => {
    const app = appOf({ due: NOW + 6_000 });
    queue.failing = new Error("no network");
    await expect(settle(app)).rejects.toThrow("no network");
    queue.failing = undefined;
    await settle(app);
    expect(wakeUps()).toEqual([[6_000, 0]]);
  });

  it("runs what is new, after leaving who takes over if the function is stopped", async () => {
    const app = appOf({ subscribers: [subscriber(2)] }, {});
    app.runUntilIdle.mockImplementationOnce(async () => {
      expect(wakeUps()).toEqual([[60_000, 0]]);
      return { idle: true } as never;
    });
    await settle(app);
    expect(app.runUntilIdle).toHaveBeenCalledOnce();
  });

  it("runs what is new though no message can be left, and rejects only for what it leaves", async () => {
    queue.failing = new Error("no network");
    const app = appOf({ subscribers: [subscriber(1)] }, {});
    await settle(app);
    expect(app.runUntilIdle).toHaveBeenCalledOnce();
    const leaving = appOf({ subscribers: [subscriber(1)] }, { due: NOW + 30_000 });
    await expect(settle(leaving)).rejects.toThrow("no network");
    expect(leaving.runUntilIdle).toHaveBeenCalledOnce();
  });

  it("asks to be woken for the deadline what it ran left", async () => {
    await settle(appOf({ subscribers: [subscriber(1)] }, { due: NOW + 30_000 }));
    expect(wakeUps()).toEqual([
      [60_000, 0],
      [30_000, 0],
    ]);
  });

  it("asks for no wake-up so near that another clock may have delivered it", async () => {
    await settle(appOf({ due: NOW + 500 }));
    expect(wakeUps()).toEqual([[2_000, 0]]);
  });

  it("does not wait long for the message that would take over", async () => {
    const app = appOf({ subscribers: [subscriber(1)] }, {});
    queue.stalled = true;
    await settle(app);
    expect(app.runUntilIdle).toHaveBeenCalledOnce();
  });

  it("looks again at a freeze another process may have lifted", async () => {
    const app = appOf({ frozen: true }, { due: NOW + 10_000 });
    await settle(app);
    expect(app.runUntilIdle).toHaveBeenCalledOnce();
    expect(wakeUps()).toEqual([
      [60_000, 0],
      [10_000, 0],
    ]);
  });
});

describe("settle, woken by a message", () => {
  it("runs what is due though nothing seems pending, and asks for nothing when all is done", async () => {
    const app = appOf({});
    await settle(app, woken());
    expect(app.runUntilIdle).toHaveBeenCalledOnce();
    expect(queue.sent).toEqual([]);
  });

  it("comes back for the first of what is left", async () => {
    const left = { due: NOW + 9_000, head: 2, subscribers: [subscriber(1, NOW + 4_000)] };
    await settle(appOf({}, left), woken());
    expect(wakeUps()).toEqual([[4_000, 0]]);
  });

  it("goes on until all is done, in slices that let it stop in time", async () => {
    const app = appOf({}, { idle: false }, { idle: false }, {});
    await settle(app, woken());
    expect(app.runUntilIdle).toHaveBeenCalledWith({ maxPasses: expect.any(Number) });
    expect(app.runUntilIdle).toHaveBeenCalledTimes(3);
    expect(queue.sent).toEqual([]);
  });

  it("leaves the rest to another function when it takes too long", async () => {
    const app = appOf({}, { idle: false, tookMs: 12_000 }, { idle: false, tookMs: 12_000 });
    await settle(app, woken());
    expect(app.runUntilIdle).toHaveBeenCalledTimes(2);
    expect(wakeUps()).toEqual([[25_000, 0]]);
  });

  it("comes back when a subscriber that failed may try again, on steps that lengthen with its attempts", async () => {
    for (const [attempts, retryAt] of [
      [1, 3_400],
      [3, 9_000],
      [9, 40_000],
    ] as const) {
      const failing = subscriber(1, NOW + retryAt, attempts);
      await settle(appOf({}, { subscribers: [failing, subscriber(0, NOW + 1_000)] }), woken(4));
    }
    expect(wakeUps()).toEqual([
      [4_000, 0],
      [12_000, 0],
      [64_000, 0],
    ]);
  });

  it("asks for the next step of a wake-up far away, also in the process that asked for it", async () => {
    const app = appOf({ due: NOW + 20 * DAY_MS }, { due: NOW + 20 * DAY_MS, head: 2 });
    await settle(app);
    const [step] = queue.sent;
    vi.setSystemTime(Number(step?.message.at));
    await settle(app, step?.message as never);
    expect(queue.sent).toHaveLength(2);
  });

  it("waits longer each time for work put off when nothing came of the last time", async () => {
    const overdue = { due: NOW - 1 };
    await settle(appOf(overdue, { due: NOW }), woken(0));
    await settle(appOf(overdue, { due: NOW + 1_000 }), woken(3));
    expect(wakeUps()).toEqual([
      [1_000, 1],
      [8_000, 4],
    ]);
  });

  it("is on time for what is due soon, however long something else has waited", async () => {
    // Something came of what was due; it is due later than what is put off; it was not due before.
    await settle(appOf({ due: NOW - 1 }, { due: NOW + 1_000, head: 2 }), woken(6));
    await settle(appOf({ due: NOW - 1 }, { due: NOW + 5_000 }), woken(6));
    await settle(appOf({ due: NOW + 1_000 }, { due: NOW + 1_000 }), woken(6));
    expect(wakeUps()).toEqual([
      [1_000, 0],
      [5_000, 0],
      [1_000, 0],
    ]);
  });

  it("comes back to a frozen tenant within the hour, as its freeze may be lifted elsewhere", async () => {
    vi.setSystemTime(NOW + 600_000);
    const frozen = { frozen: true, subscribers: [subscriber(3)] };
    await settle(appOf(frozen, frozen), woken(2));
    expect(wakeUps()).toEqual([[3_600_000, 0]]);
  });

  it("waits longer each time for work that nobody knows when can go on, up to a limit", async () => {
    for (const waits of [0, 1, 3, 6, 9]) {
      await settle(appOf({}, { subscribers: [subscriber(1)] }), woken(waits));
    }
    expect(wakeUps()).toEqual([
      [1_000, 1],
      [2_000, 2],
      [8_000, 4],
      // 64 seconds, up to the step whoever else asks then agrees on.
      [96_000, 7],
      [96_000, 10],
    ]);
  });

  it("waits for a subscriber behind whose retry has already passed as for any other", async () => {
    await settle(appOf({}, { subscribers: [subscriber(1, NOW - 1_000)] }), woken(1));
    expect(wakeUps()).toEqual([[2_000, 2]]);
  });

  it("comes back for a subscriber whose checkpoint could not be read, as it may be behind", async () => {
    const unreadable = { name: "orders", unreadable: true } as unknown as Subscriber;
    await settle(appOf({}, { subscribers: [unreadable] }), woken());
    expect(wakeUps()).toEqual([[1_000, 1]]);
  });

  it("asks for a time after the one it was woken for, whose message was delivered", async () => {
    await settle(appOf({}, { due: NOW - 5_000, head: 2 }), woken(0, NOW + 2_000));
    expect(wakeUps()).toEqual([[3_000, 0]]);
  });
});
