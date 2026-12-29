import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queue, resetQueue } from "./test-support/queue.ts";

vi.mock("@vercel/queue", () => import("./test-support/queue.ts"));

const NOW = Date.parse("2027-01-10T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// Each test starts as a new process does, which has not asked what the project may do.
const load = async () => {
  vi.resetModules();
  return import("./wake-queue.ts");
};

beforeEach(() => {
  resetQueue();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("wakeAt", () => {
  it("has the message arrive at its time, and never before it", async () => {
    const { wakeAt } = await load();
    const message = { tenant: "acme", at: NOW + 6_200, waits: 0 };
    await wakeAt(message);
    await wakeAt({ ...message, at: NOW - 1 });
    expect(queue.sent.map(({ delaySeconds }) => delaySeconds)).toEqual([7, 0]);
    expect(queue.sent[0]).toMatchObject({ message, to: "own" });
  });

  it("goes in steps every request of a day agrees on when it is too far", async () => {
    const { wakeAt } = await load();
    const message = { tenant: "acme", at: NOW + 30 * DAY_MS, waits: 0 };
    await wakeAt(message);
    vi.setSystemTime(NOW + HOUR_MS);
    await wakeAt(message);
    const [first, second] = queue.sent;
    expect(first?.message.at).toBe(Date.parse("2027-01-16T00:00:00.000Z"));
    expect(first?.delaySeconds).toBe((5 * DAY_MS + 14 * HOUR_MS) / 1_000);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
  });

  it("goes at once to its time when Vercel can hold it until then", async () => {
    const { wakeAt } = await load();
    await wakeAt({ tenant: "acme", at: NOW + 6 * DAY_MS, waits: 0 });
    expect(queue.sent[0]?.delaySeconds).toBe((6 * DAY_MS) / 1_000);
  });

  it("is one wake-up for whoever asks for the same, and another for a tenant, a time or a deployment", async () => {
    const { wakeAt } = await load();
    const message = { tenant: "acme", at: NOW + 5_000, waits: 0 };
    await wakeAt(message);
    await wakeAt({ ...message, waits: 3 });
    await wakeAt({ ...message, tenant: "globex" });
    await wakeAt({ ...message, at: NOW + 6_000 });
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_2");
    await wakeAt(message);
    const keys = queue.sent.map(({ idempotencyKey }) => idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(4);
  });

  it("goes to whichever deployment is live when the project may send there", async () => {
    queue.follows = true;
    const { wakeAt } = await load();
    await wakeAt({ tenant: "acme", at: NOW, waits: 0 });
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0]).not.toHaveProperty("to");
  });

  it("asks Vercel only once whether the project may, and fails for anything else", async () => {
    const { wakeAt } = await load();
    const message = { tenant: "acme", at: NOW, waits: 0 };
    await wakeAt(message);
    queue.follows = true;
    await wakeAt(message);
    expect(queue.sent[1]?.to).toBe("own");
    queue.failing = new Error("no network");
    const fresh = await load();
    await expect(fresh.wakeAt(message)).rejects.toThrow("no network");
    expect(queue.sent).toHaveLength(2);
    // Nor is what failed once taken for what the project may not do.
    queue.failing = undefined;
    await fresh.wakeAt(message);
    expect(queue.sent[2]).not.toHaveProperty("to");
  });
});

describe("forward", () => {
  it("sends the message now to the deployment named, marked, and as another wake-up", async () => {
    queue.follows = true;
    const { forward, wakeAt } = await load();
    const message = { tenant: "acme", at: NOW - 1_000, waits: 2 };
    await wakeAt(message);
    await forward(message, "dpl_2");
    await forward(message, "dpl_3");
    await forward({ ...message, forwarded: 2 }, "dpl_3");
    const [own, second, third, again] = queue.sent;
    expect(second).toMatchObject({
      message: { ...message, forwarded: 1 },
      delaySeconds: 0,
      to: "dpl_2",
    });
    expect(new Set([own, second, third, again].map((sent) => sent?.idempotencyKey)).size).toBe(4);
  });
});
