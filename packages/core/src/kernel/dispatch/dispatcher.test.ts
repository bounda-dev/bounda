import { SpanStatusCode } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { TenantFrozenError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { tracer } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import {
  advanceUntilWaiting,
  createRecordingLogger,
  drained,
  eventually,
  readingAll,
} from "../test-support.ts";
import { createDispatcher, type Subscriber } from "./dispatcher.ts";

const storage = () => memory().createStorage();

const appendMany = async (
  eventStore: Awaited<ReturnType<typeof storage>>["eventStore"],
  count: number,
) => {
  await eventStore.append({
    aggregateType: "order",
    aggregateId: "1",
    expectedVersion: 0,
    events: Array.from({ length: count }, (_, index) =>
      pendingEvent({ aggregateId: "1", version: index + 1 }),
    ),
  });
};

const recorder = (
  name: string,
  kind: Subscriber["kind"] = "projection",
): Subscriber & { readonly seen: number[][] } => {
  const seen: number[][] = [];
  return {
    name,
    kind,
    seen,
    process: async (events) => {
      seen.push(events.map((event) => event.position));
      return events.length;
    },
  };
};

describe("createDispatcher", () => {
  it("runs beforePass at the start of every pass, before it delivers, and delivers nothing when it throws", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 2);
    const steps: string[] = [];
    let failing = false;
    const subscriber: Subscriber = {
      name: "a",
      kind: "projection",
      process: async (events) => {
        steps.push(`deliver ${events.length}`);
        return events.length;
      },
    };
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [subscriber],
      batchSize: 1,
      pollIntervalMs: 10,
      beforePass: async () => {
        steps.push("before");
        if (failing) throw new Error("the store cannot be read");
      },
      logger: silentLogger,
      errorText: "include",
    });
    await dispatcher.processOnce();
    expect(steps).toEqual(["before", "deliver 1"]);
    await dispatcher.catchUp("projection");
    expect(steps).toEqual(["before", "deliver 1", "before", "deliver 1", "before"]);
    failing = true;
    await expect(dispatcher.runUntilIdle()).rejects.toThrow("the store cannot be read");
    expect(steps.at(-1)).toBe("before");
  });

  it("delivers to no policy or process while a restore waits for the forget ledger, and to every other subscriber", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 1);
    const kinds = ["projection", "policy", "process"] as const;
    const subscribers = kinds.map((kind) => recorder(kind, kind));
    let behind = true;
    let during = 0;
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers,
      batchSize: 2,
      pollIntervalMs: 1_000,
      restoring: {
        behind: () => behind,
        during: (pass) => {
          during += 1;
          return pass();
        },
      },
      logger: silentLogger,
      errorText: "omit",
    });
    expect(await dispatcher.processOnce()).toBe(true);
    expect(subscribers.map(({ seen }) => seen)).toEqual([[[1]], [], []]);
    expect(await dispatcher.processOnce()).toBe(false);
    behind = false;
    expect(await dispatcher.processOnce()).toBe(true);
    expect(subscribers.map(({ seen }) => seen)).toEqual([[[1]], [[1]], [[1]]]);
    expect(during).toBe(3);
  });

  it("delivers batches per subscriber in order and checkpoints after each", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 5);
    const a = recorder("a");
    const b = recorder("b");
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a, b],
      batchSize: 2,
      pollIntervalMs: 1_000,
      logger: silentLogger,
      errorText: "omit",
    });

    expect(await dispatcher.processOnce()).toBe(true);
    expect(a.seen).toEqual([[1, 2]]);
    expect(b.seen).toEqual([[1, 2]]);
    expect(await checkpointStore.get("a")).toBe(2);

    await dispatcher.runUntilIdle();
    expect(a.seen).toEqual([[1, 2], [3, 4], [5]]);
    expect(await checkpointStore.get("b")).toBe(5);
    expect(await dispatcher.processOnce()).toBe(false);
    expect(await dispatcher.getLag()).toEqual({
      lastPosition: 5,
      subscribers: [
        { subscriber: "a", position: 5, lag: 0 },
        { subscriber: "b", position: 5, lag: 0 },
      ],
      maxLag: 0,
    });
  });

  it("reports a subscriber whose checkpoint cannot be read, with what it failed on, and no max lag then", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    let down = false;
    const a = recorder("a");
    const b: Subscriber = {
      name: "b",
      kind: "projection",
      process: async () => {
        throw new Error("b cannot handle it");
      },
    };
    const { logger, entries } = createRecordingLogger();
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore: {
        ...checkpointStore,
        get: async (name) => {
          if (down && name === "b") throw new Error("b's database is down");
          return checkpointStore.get(name);
        },
      },
      subscribers: [b, a],
      batchSize: 1,
      pollIntervalMs: 1_000,
      logger,
      errorText: "include",
    });
    await dispatcher.processOnce();
    expect(await dispatcher.standings()).toEqual(await dispatcher.getLag());
    down = true;
    expect(await dispatcher.standings()).toEqual({
      lastPosition: 3,
      subscribers: [
        {
          subscriber: "b",
          unreadable: true,
          failing: expect.objectContaining({ position: 1, attempts: 1 }),
        },
        { subscriber: "a", position: 1, lag: 2 },
      ],
      maxLag: null,
    });
    expect(
      entries.filter(({ message }) => message === "a subscriber's checkpoint could not be read"),
    ).toEqual([
      {
        level: "error",
        message: "a subscriber's checkpoint could not be read",
        fields: expect.objectContaining({ subscriber: "b" }),
      },
    ]);
    await expect(dispatcher.getLag()).rejects.toThrow("b's database is down");
  });

  it("leaves the lag unread for the status when the events past a checkpoint cannot be read, rather than blaming each subscriber", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    let down = false;
    const handling = (name: string): Subscriber => ({
      ...recorder(name),
      handles: () => false,
    });
    const { logger, entries } = createRecordingLogger();
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll({
        ...eventStore,
        readAll: (args) => {
          if (down) throw new Error("the events cannot be read");
          return eventStore.readAll(args);
        },
      }),
      checkpointStore,
      subscribers: [handling("a"), handling("b")],
      batchSize: 10,
      pollIntervalMs: 1_000,
      logger,
      errorText: "include",
    });
    down = true;
    await expect(dispatcher.standings()).rejects.toThrow("the events cannot be read");
    expect(entries).toEqual([]);
  });

  it("catches up the subscribers of one kind and leaves the others where they were", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    const projection = recorder("projection:orders");
    const policies = recorder("policies", "policy");
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [projection, policies],
      batchSize: 2,
      pollIntervalMs: 1_000,
      logger: silentLogger,
      errorText: "omit",
    });

    await dispatcher.catchUp("projection");
    expect(projection.seen).toEqual([[1, 2], [3]]);
    expect(policies.seen).toEqual([]);
    expect(await checkpointStore.get("projection:orders")).toBe(3);
    expect(await checkpointStore.get("policies")).toBe(0);

    await dispatcher.catchUp("process");
    expect(policies.seen).toEqual([]);
    expect(await dispatcher.processOnce()).toBe(true);
    expect(policies.seen).toEqual([[1, 2]]);
  });

  it("tells after every pass that delivered to the projections, and after no pass of another kind", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    let after = 0;
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [recorder("projection:orders"), recorder("policies", "policy")],
      batchSize: 2,
      pollIntervalMs: 1_000,
      logger: silentLogger,
      errorText: "omit",
      afterPass: async () => {
        after += 1;
      },
    });
    await dispatcher.catchUp("policy");
    expect(after).toBe(0);
    // Two passes that move the projection, and the one that finds it caught up.
    await dispatcher.catchUp("projection");
    expect(after).toBe(3);
    await dispatcher.processOnce();
    expect(after).toBe(4);
  });

  it("holds the checkpoint when a subscriber throws or declines, and redelivers", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 2);
    let failures = 2;
    const flaky: Subscriber = {
      name: "flaky",
      kind: "projection",
      process: async (events) => {
        if (failures > 0) {
          failures -= 1;
          if (failures === 1) throw new Error("boom");
          return 0;
        }
        return events.length;
      },
    };
    const { logger, entries } = createRecordingLogger();
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [flaky],
      batchSize: 10,
      pollIntervalMs: 1_000,
      logger,
      errorText: "omit",
    });
    const telemetry = installFakeTelemetry();
    try {
      expect(await dispatcher.processOnce()).toBe(false);
      expect(await checkpointStore.get("flaky")).toBe(0);
      expect(entries).toEqual([
        {
          level: "error",
          message: "subscriber failed; batch will be redelivered",
          fields: {
            subscriber: "flaky",
            afterPosition: 0,
            failedPosition: 1,
            errorName: "Error",
            errorMessage: "boom",
            errorStack: expect.stringContaining("boom"),
          },
        },
      ]);
      expect(await dispatcher.processOnce()).toBe(false);
      expect(await checkpointStore.get("flaky")).toBe(0);
      expect(await dispatcher.processOnce()).toBe(true);
      expect(await checkpointStore.get("flaky")).toBe(2);
      expect((await dispatcher.getLag()).maxLag).toBe(0);
      expect(telemetry.spans.map((span) => span.attributes["bounda.outcome"])).toEqual([
        "failed",
        "held",
        "advanced",
      ]);
      expect(telemetry.spans[0]?.status.code).toBe(SpanStatusCode.UNSET);
    } finally {
      telemetry.restore();
    }
  });

  it("counts no failure of a delivery the tenant's fence refused, tells it, and backs off nothing", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 2);
    const refusal = new TenantFrozenError("acme", "2026-03-01T00:00:00.000Z");
    let refusing = true;
    const subscriber: Subscriber = {
      name: "fenced",
      kind: "projection",
      process: async (events) => {
        if (refusing) throw refusal;
        return events.length;
      },
    };
    const refused: unknown[] = [];
    const recorded: unknown[] = [];
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [subscriber],
      batchSize: 10,
      pollIntervalMs: 1_000,
      refused: (error) => refused.push(error),
      lastFailures: {
        record: async (failure) => {
          recorded.push(failure);
        },
        resolve: async () => undefined,
      },
      logger: silentLogger,
      errorText: "include",
    });
    expect(await dispatcher.processOnce()).toBe(false);
    expect(refused).toEqual([refusal]);
    expect(recorded).toEqual([]);
    const [lag] = (await dispatcher.getLag()).subscribers;
    expect(lag).not.toHaveProperty("failing");
    refusing = false;
    expect(await dispatcher.processOnce()).toBe(true);
    expect(await checkpointStore.get("fenced")).toBe(2);
  });

  it("resolves the last failure kept for a subscriber only once a delivery advances it, and once", async () => {
    const { eventStore, checkpointStore } = await storage();
    const outcomes = ["idle", "busy", "held", "advanced", "advanced"] as const;
    let delivered = 0;
    const resolved: string[] = [];
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [
        {
          name: "a",
          kind: "projection",
          position: async () => 0,
          deliver: async () => ({ outcome: outcomes[delivered++] ?? "idle" }),
        },
      ],
      batchSize: 10,
      pollIntervalMs: 10,
      lastFailures: {
        record: async () => undefined,
        resolve: async (subscriber) => {
          resolved.push(`${subscriber} after ${delivered}`);
        },
      },
      logger: silentLogger,
      errorText: "omit",
    });
    for (const _ of outcomes) await dispatcher.processOnce();
    expect(resolved).toEqual(["a after 4"]);
  });

  it("delivers nothing in a pass that finds it paused once its beforePass ran", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 1);
    const steps: string[] = [];
    let paused = true;
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [recorder("a")],
      batchSize: 10,
      pollIntervalMs: 1_000,
      beforePass: async () => {
        steps.push("before");
        paused = steps.length === 1;
      },
      paused: () => paused,
      logger: silentLogger,
      errorText: "include",
    });
    expect(await dispatcher.processOnce()).toBe(false);
    expect(await checkpointStore.get("a")).toBe(0);
    expect(await dispatcher.processOnce()).toBe(true);
    expect(steps).toEqual(["before", "before"]);
    expect(await checkpointStore.get("a")).toBe(1);
  });

  it("advances the checkpoint past the leading events a subscriber reports done", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    const seen: number[][] = [];
    const partial: Subscriber = {
      name: "partial",
      kind: "policy",
      process: async (events) => {
        seen.push(events.map((event) => event.position));
        return seen.length === 1 ? 1 : events.length;
      },
    };
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [partial],
      batchSize: 10,
      pollIntervalMs: 1_000,
      logger: silentLogger,
      errorText: "omit",
    });
    const telemetry = installFakeTelemetry();
    try {
      expect(await dispatcher.processOnce()).toBe(true);
      expect(await checkpointStore.get("partial")).toBe(1);
      expect(await dispatcher.processOnce()).toBe(true);
      expect(await checkpointStore.get("partial")).toBe(3);
      expect(seen).toEqual([
        [1, 2, 3],
        [2, 3],
      ]);
      expect(telemetry.spans.map((span) => span.attributes["bounda.outcome"])).toEqual([
        "advanced",
        "advanced",
      ]);
    } finally {
      telemetry.restore();
    }
  });

  it("leaves a checkpoint alone when someone else moved it during the batch", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 5);
    await checkpointStore.set("orders", 2);
    const seen: number[][] = [];
    const orders: Subscriber = {
      name: "orders",
      kind: "projection",
      process: async (events) => {
        seen.push(events.map((event) => event.position));
        if (seen.length === 1) await checkpointStore.set("orders", 0);
        return events.length;
      },
    };
    const { logger, entries } = createRecordingLogger();
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [orders],
      batchSize: 2,
      pollIntervalMs: 1_000,
      logger,
      errorText: "omit",
    });

    const telemetry = installFakeTelemetry();
    try {
      expect(await dispatcher.processOnce()).toBe(true);
      expect(telemetry.spans).toEqual([
        expect.objectContaining({
          name: "bounda.subscriber orders",
          attributes: {
            "bounda.subscriber": "orders",
            "bounda.subscriber.kind": "projection",
            "bounda.position.after": 2,
            "bounda.event.count": 2,
            "bounda.outcome": "moved",
          },
          ended: true,
        }),
      ]);
    } finally {
      telemetry.restore();
    }
    expect(seen).toEqual([[3, 4]]);
    expect(await checkpointStore.get("orders")).toBe(0);
    expect(entries).toEqual([
      {
        level: "warn",
        message: "checkpoint moved by someone else; batch will be redelivered from there",
        fields: { subscriber: "orders", afterPosition: 2, current: 0 },
      },
    ]);

    await dispatcher.runUntilIdle();
    expect(seen).toEqual([[3, 4], [1, 2], [3, 4], [5]]);
    expect(await checkpointStore.get("orders")).toBe(5);
    expect(entries).toHaveLength(1);
  });

  it("never runs two passes at once, whoever triggers them", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 3);
    let inside = 0;
    let overlap = false;
    const held: Array<() => void> = [];
    const slow: Subscriber = {
      name: "slow",
      kind: "projection",
      process: async (events) => {
        inside += 1;
        overlap = overlap || inside > 1;
        await new Promise<void>((release) => held.push(release));
        inside -= 1;
        return events.length;
      },
    };
    const clock = createFixedClock();
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [slow],
      batchSize: 1,
      pollIntervalMs: 1,
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    dispatcher.start();
    const manual = Promise.all([
      dispatcher.runUntilIdle(),
      dispatcher.processOnce(),
      dispatcher.runUntilIdle(),
    ]);
    let settled = false;
    void manual.then(() => {
      settled = true;
    });
    clock.advance(1);
    while (!settled || clock.pending() === 0) {
      await drained();
      held.shift()?.();
    }
    expect(clock.pending()).toBe(1);
    await dispatcher.stop();
    expect(held).toEqual([]);
    expect(overlap).toBe(false);
    expect(await checkpointStore.get("slow")).toBe(3);
  });

  it("polls in the background until stopped", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    const seen: StoredEvent[] = [];
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [
        {
          name: "bg",
          kind: "projection",
          process: async (events) => {
            seen.push(...events);
            return events.length;
          },
        },
      ],
      batchSize: 10,
      pollIntervalMs: 2,
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await appendMany(eventStore, 2);
    await advanceUntilWaiting(clock, 2);
    expect(seen.map((event) => event.position)).toEqual([1, 2]);
    expect((await dispatcher.getLag()).lastPosition).toBe(2);
    await dispatcher.stop();
    expect(clock.pending()).toBe(0);
  });

  it("reports how far behind the head each subscriber is", async () => {
    const { eventStore, checkpointStore } = await storage();
    await appendMany(eventStore, 5);
    await checkpointStore.set("b", 3);
    const dispatcher = createDispatcher({
      tracer,
      clock: createFixedClock(),
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [recorder("a"), recorder("b")],
      batchSize: 10,
      pollIntervalMs: 1_000,
      logger: silentLogger,
      errorText: "omit",
    });
    expect(await dispatcher.getLag()).toEqual({
      lastPosition: 5,
      subscribers: [
        { subscriber: "a", position: 0, lag: 5 },
        { subscriber: "b", position: 3, lag: 2 },
      ],
      maxLag: 5,
    });
  });

  it("arms one timer per interval, re-arms after each pass and leaves nothing behind on stop", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    let release: () => void = () => undefined;
    let passes = 0;
    const gated: Subscriber = {
      name: "gated",
      kind: "projection",
      process: async (events) => {
        passes += 1;
        if (passes === 2)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return events.length;
      },
    };
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [gated],
      batchSize: 1,
      pollIntervalMs: 100,
      logger: silentLogger,
      errorText: "omit",
    });
    await appendMany(eventStore, 3);
    dispatcher.start();
    dispatcher.start();
    expect(clock.pending()).toBe(1);

    await advanceUntilWaiting(clock, 100);
    expect(passes).toBe(1);

    clock.advance(100);
    await eventually(() => expect(passes).toBe(2));
    expect(clock.pending()).toBe(0);

    const stopping = dispatcher.stop();
    release();
    await stopping;
    expect(clock.pending()).toBe(0);
    clock.advance(1_000);
    expect(passes).toBe(2);
    expect(await checkpointStore.get("gated")).toBe(2);
  });

  it("reports a failing pass and keeps polling", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    const original = checkpointStore.get.bind(checkpointStore);
    let failures = 1;
    checkpointStore.get = async (subscriber) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("checkpoints unavailable");
      }
      return original(subscriber);
    };
    const { logger, entries } = createRecordingLogger();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      logger,
      errorText: "omit",
    });
    await appendMany(eventStore, 1);
    dispatcher.start();
    await advanceUntilWaiting(clock, 100);
    expect(entries).toEqual([
      {
        level: "error",
        message: "dispatcher pass failed",
        fields: {
          errorName: "Error",
          errorMessage: "checkpoints unavailable",
          errorStack: expect.any(String),
        },
      },
    ]);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1]]);
    await dispatcher.stop();
  });

  it("passes as soon as the storage notifies and stretches the timer while idle", async () => {
    const adapter = memory();
    const { eventStore, checkpointStore, notifier } = await adapter.createStorage();
    const clock = createFixedClock();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      ...(notifier === undefined ? {} : { notifier }),
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    expect(clock.pending()).toBe(1);

    await appendMany(eventStore, 2);
    await eventually(() => expect(a.seen).toEqual([[1, 2]]));
    await eventually(() => expect(clock.pending()).toBe(1));

    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1, 2]]);
    await advanceUntilWaiting(clock, 29_900);
    expect(a.seen).toEqual([[1, 2]]);

    await eventStore.append({
      aggregateType: "order",
      aggregateId: "2",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "2", version: 1 })],
    });
    await eventually(() => expect(a.seen).toEqual([[1, 2], [3]]));

    await dispatcher.stop();
    expect(clock.pending()).toBe(0);
    await eventStore.append({
      aggregateType: "order",
      aggregateId: "3",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "3", version: 1 })],
    });
    clock.advance(60_000);
    expect(a.seen).toEqual([[1, 2], [3]]);
  });

  it("keeps polling at the poll interval while passes find events, and idles after", async () => {
    const adapter = memory();
    const { eventStore, checkpointStore, notifier } = await adapter.createStorage();
    await appendMany(eventStore, 3);
    const clock = createFixedClock();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 1,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      ...(notifier === undefined ? {} : { notifier }),
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1]]);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1], [2]]);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1], [2], [3]]);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toHaveLength(3);
    await advanceUntilWaiting(clock, 29_800);
    expect(a.seen).toHaveLength(3);
    await dispatcher.stop();
  });

  it("runs one more pass after the one in flight when notifications arrive meanwhile", async () => {
    const adapter = memory();
    const { eventStore: rawStore, checkpointStore, notifier } = await adapter.createStorage();
    let reads = 0;
    const eventStore = {
      ...rawStore,
      readAll: (args: Parameters<typeof rawStore.readAll>[0]) => {
        reads += 1;
        return rawStore.readAll(args);
      },
    };
    let release: () => void = () => undefined;
    const seen: number[][] = [];
    const gated: Subscriber = {
      name: "gated",
      kind: "projection",
      process: async (events) => {
        seen.push(events.map((event) => event.position));
        if (seen.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return events.length;
      },
    };
    const clock = createFixedClock();
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [gated],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      ...(notifier === undefined ? {} : { notifier }),
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await appendMany(eventStore, 1);
    await eventually(() => expect(seen).toEqual([[1]]));
    expect(clock.pending()).toBe(0);

    for (const aggregateId of ["2", "3"]) {
      await eventStore.append({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId, version: 1 })],
      });
    }
    expect(seen).toEqual([[1]]);
    expect(reads).toBe(1);
    release();
    await eventually(() => expect(clock.pending()).toBe(1));
    expect(seen).toEqual([[1], [2, 3]]);
    expect(reads).toBe(2);
    await dispatcher.stop();
  });

  it("runs no pass after stopping, even one a notification marked due during the last", async () => {
    const adapter = memory();
    const { eventStore, checkpointStore, notifier } = await adapter.createStorage();
    let release: () => void = () => undefined;
    const seen: number[][] = [];
    const gated: Subscriber = {
      name: "gated",
      kind: "projection",
      process: async (events) => {
        seen.push(events.map((event) => event.position));
        if (seen.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return events.length;
      },
    };
    const clock = createFixedClock();
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [gated],
      batchSize: 10,
      pollIntervalMs: 100,
      ...(notifier === undefined ? {} : { notifier }),
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await appendMany(eventStore, 1);
    await eventually(() => expect(seen).toEqual([[1]]));
    await eventStore.append({
      aggregateType: "order",
      aggregateId: "2",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "2", version: 1 })],
    });

    const stopped = dispatcher.stop();
    release();
    await stopped;
    await drained();
    expect(seen).toEqual([[1]]);
    expect(clock.pending()).toBe(0);
  });

  it("falls back to polling when subscribing to notifications fails", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    const { logger, entries } = createRecordingLogger();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      notifier: {
        subscribe: async () => {
          throw new Error("no LISTEN for you");
        },
      },
      logger,
      errorText: "omit",
    });
    dispatcher.start();
    await eventually(() =>
      expect(entries).toEqual([
        {
          level: "error",
          message: "dispatcher could not subscribe to notifications; polling",
          fields: {
            errorName: "Error",
            errorMessage: "no LISTEN for you",
            errorStack: expect.any(String),
          },
        },
      ]),
    );
    await appendMany(eventStore, 1);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1]]);
    await dispatcher.stop();
  });

  it("never idles without a notifier, whatever idleIntervalMs says", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await advanceUntilWaiting(clock, 100);
    await advanceUntilWaiting(clock, 100);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([]);
    await appendMany(eventStore, 1);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1]]);
    await dispatcher.stop();
  });

  it("retries at the poll interval after a failed pass, even with a notifier", async () => {
    const adapter = memory();
    const { eventStore, checkpointStore, notifier } = await adapter.createStorage();
    const original = checkpointStore.get.bind(checkpointStore);
    let failures = 1;
    checkpointStore.get = async (subscriber) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("checkpoints unavailable");
      }
      return original(subscriber);
    };
    const clock = createFixedClock();
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      ...(notifier === undefined ? {} : { notifier }),
      logger: silentLogger,
      errorText: "omit",
    });
    await appendMany(eventStore, 1);
    dispatcher.start();
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([]);
    await advanceUntilWaiting(clock, 100);
    expect(a.seen).toEqual([[1]]);
    await dispatcher.stop();
  });

  it("ignores a notification that arrives after it stopped", async () => {
    const { eventStore, checkpointStore } = await storage();
    const clock = createFixedClock();
    let listener: ((position?: number) => void) | undefined;
    const a = recorder("a");
    const dispatcher = createDispatcher({
      tracer,
      clock,
      eventStore: readingAll(eventStore),
      checkpointStore,
      subscribers: [a],
      batchSize: 10,
      pollIntervalMs: 100,
      idleIntervalMs: 30_000,
      notifier: {
        subscribe: async (next) => {
          listener = next;
          return async () => undefined;
        },
      },
      logger: silentLogger,
      errorText: "omit",
    });
    dispatcher.start();
    await dispatcher.stop();
    await appendMany(eventStore, 1);
    listener?.(1);
    clock.advance(1_000);
    expect(a.seen).toEqual([]);
    expect(clock.pending()).toBe(0);
  });
});
