import { describe, expect, it, onTestFinished, vi } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { SnapshotError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { createAggregateLoader } from "../aggregate/load-aggregate.ts";
import { deserializeFold, serializeFold } from "../aggregate/snapshot-codec.ts";
import { gdpr } from "../laws/gdpr.ts";
import { NO_STORED_MARKS } from "../personal-data/stored-marks.ts";
import { ATTRIBUTES, SPAN_EVENTS, tracer } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { choosePorts, createRecordingLogger, orderAggregate } from "../test-support.ts";
import { createSnapshotSubscriber, takesSnapshots } from "./subscriber.ts";

class Clock {}

const registry: Registry = {
  aggregates: {
    order: { ...orderAggregate, stateFingerprint: "fp" },
    ticker: {
      stateFingerprint: "tick",
      events: { ticked: { evolve: () => ({ clock: new Clock() }) } },
      commands: {},
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {},
};

interface SetUpArgs {
  readonly aggregate?: "order" | "ticker";
  readonly strict?: boolean;
}

const setUp = async ({ aggregate: name = "order", strict = false }: SetUpArgs = {}) => {
  const adapter = memory();
  const config = resolveConfig(
    {
      storage: adapter,
      ports: { order: { notifier: "silent" } },
      runtime: {
        overrides: { order: { snapshot: { every: 2 } }, ticker: { snapshot: { every: 1 } } },
      },
    },
    [gdpr],
    null,
  );
  const aggregate = buildAggregates({ registry, ports: choosePorts(registry, config), config })
    .byName[name];
  if (aggregate === undefined || !takesSnapshots(aggregate)) throw new Error("no aggregate");
  const storage = await adapter.createStorage();
  const { logger, entries } = createRecordingLogger();
  const errors: SnapshotError[] = [];
  const snapshotStore = {
    ...storage.snapshotStore,
    get: vi.fn(storage.snapshotStore.get),
    put: vi.fn(storage.snapshotStore.put),
  };
  const subscriber = createSnapshotSubscriber({
    aggregate,
    eventStore: storage.eventStore,
    snapshotStore,
    loader: createAggregateLoader({ storedMarks: NO_STORED_MARKS, snapshotStore, logger, strict }),
    logger,
    ...(strict ? { strict: { onError: (error: SnapshotError) => errors.push(error) } } : {}),
  });
  const append = async (
    aggregateType: string,
    aggregateId: string,
    ...events: readonly (readonly [number, string, unknown])[]
  ) => {
    await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: (events[0]?.[0] ?? 1) - 1,
      events: events.map(([version, type, payload]) =>
        pendingEvent({ aggregateType, aggregateId, version, type, payload }),
      ),
    });
  };
  const deliver = async (afterPosition = 0) =>
    subscriber.process(
      await storage.eventStore.readAll({ afterPosition, limit: 100 }),
      tracer().startSpan("batch"),
    );
  const stored = async (aggregateId = "1") =>
    storage.snapshotStore.get({ aggregateType: name, aggregateId });
  return { subscriber, storage, snapshotStore, entries, errors, append, deliver, stored };
};

describe("createSnapshotSubscriber", () => {
  it("writes a snapshot of a stream that gathered `every` events, at the head it finds", async () => {
    const { subscriber, snapshotStore, append, deliver, stored, entries } = await setUp();
    expect(subscriber).toMatchObject({ name: "snapshot:order", kind: "snapshot" });
    await append("order", "1", [1, "OrderPlaced", { total: 10 }]);
    expect(await deliver()).toBe(1);
    expect(await stored()).toBeNull();
    expect(snapshotStore.get).not.toHaveBeenCalled();
    await append("order", "1", [2, "OrderPaid", { method: "card" }]);
    await append("order", "1", [3, "OrderArchived", {}]);
    expect(await deliver(1)).toBe(2);
    const snapshot = await stored();
    expect(snapshot).toMatchObject({
      aggregateType: "order",
      aggregateId: "1",
      version: 3,
      fingerprint: "fp:1",
    });
    expect(deserializeFold(snapshot?.state ?? "")).toEqual({
      state: { status: "paid", total: 10 },
      created: true,
      opened: true,
      openedWithout: null,
    });
    expect(entries).toEqual([
      {
        level: "debug",
        message: "snapshot written",
        fields: { aggregateType: "order", aggregateId: "1", version: 3 },
      },
    ]);
  });

  it("notes on the batch's span each snapshot it wrote, and the highest version", async () => {
    const telemetry = installFakeTelemetry();
    onTestFinished(() => telemetry.restore());
    const { append, deliver } = await setUp();
    await append(
      "order",
      "1",
      [1, "OrderPlaced", { total: 10 }],
      [2, "OrderPaid", { method: "card" }],
      [3, "OrderArchived", {}],
    );
    await append(
      "order",
      "2",
      [1, "OrderPlaced", { total: 7 }],
      [2, "OrderPaid", { method: "card" }],
    );
    await deliver();
    expect(telemetry.spans).toMatchObject([
      { name: "batch", attributes: { [ATTRIBUTES.snapshotVersion]: 3 } },
    ]);
    expect(telemetry.spanEvents).toEqual([
      {
        span: "batch",
        name: SPAN_EVENTS.snapshotWritten,
        attributes: { [ATTRIBUTES.aggregateId]: "1", [ATTRIBUTES.snapshotVersion]: 3 },
      },
      {
        span: "batch",
        name: SPAN_EVENTS.snapshotWritten,
        attributes: { [ATTRIBUTES.aggregateId]: "2", [ATTRIBUTES.snapshotVersion]: 2 },
      },
    ]);
  });

  it("counts the events since the last snapshot of this code, per stream", async () => {
    const { snapshotStore, storage, append, deliver, stored } = await setUp();
    await append(
      "order",
      "1",
      [1, "OrderPlaced", { total: 10 }],
      [2, "OrderPaid", { method: "card" }],
    );
    await append("order", "2", [1, "OrderPlaced", { total: 7 }]);
    await append("customer", "9", [1, "CustomerRegistered", {}], [2, "CustomerRegistered", {}]);
    expect(await deliver()).toBe(5);
    expect(snapshotStore.put).toHaveBeenCalledTimes(1);
    expect(await stored("1")).toMatchObject({ version: 2 });
    expect(await stored("2")).toBeNull();
    expect(await stored("9")).toBeNull();
    await append("order", "1", [3, "OrderArchived", {}]);
    await deliver(5);
    expect(await stored("1")).toMatchObject({ version: 2 });
    await append("order", "1", [4, "OrderArchived", {}]);
    await deliver(6);
    expect(await stored("1")).toMatchObject({ version: 4 });
    await storage.snapshotStore.put({
      aggregateType: "order",
      persons: [],
      aggregateId: "1",
      version: 4,
      fingerprint: "fp:2",
      state: serializeFold({ state: {}, created: true, opened: true, openedWithout: null }),
    });
    await append("order", "1", [5, "OrderArchived", {}]);
    await deliver(7);
    expect(await stored("1")).toMatchObject({ version: 5, fingerprint: "fp:1" });
  });

  it("writes the next snapshot once the stream reaches the next multiple of `every`", async () => {
    const { append, deliver, stored } = await setUp();
    await append(
      "order",
      "1",
      [1, "OrderPlaced", { total: 10 }],
      [2, "OrderPaid", { method: "card" }],
      [3, "OrderArchived", {}],
    );
    await deliver();
    expect(await stored()).toMatchObject({ version: 3 });
    await append("order", "1", [4, "OrderArchived", {}]);
    await deliver(3);
    expect(await stored()).toMatchObject({ version: 4 });
    await append("order", "1", [5, "OrderArchived", {}]);
    await deliver(4);
    expect(await stored()).toMatchObject({ version: 4 });
  });

  it("is given work only by an event of its aggregate at a multiple of `every`", async () => {
    const { subscriber, storage, append } = await setUp();
    await append(
      "order",
      "1",
      [1, "OrderPlaced", { total: 10 }],
      [2, "OrderPaid", { method: "card" }],
      [3, "OrderArchived", {}],
      [4, "OrderArchived", {}],
    );
    await append("customer", "9", [1, "CustomerRegistered", {}], [2, "CustomerRegistered", {}]);
    const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 100 });
    expect(events.map((event) => subscriber.handles?.(event))).toEqual([
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  it("logs a state it cannot keep and goes on", async () => {
    const { append, deliver, stored, entries } = await setUp({ aggregate: "ticker" });
    await append("ticker", "1", [1, "Ticked", {}]);
    expect(await deliver()).toBe(1);
    expect(await stored()).toBeNull();
    expect(entries).toEqual([
      {
        level: "error",
        message: "aggregate state cannot be snapshotted",
        fields: expect.objectContaining({
          aggregateType: "ticker",
          aggregateId: "1",
          version: 1,
          errorMessage: "Cannot stringify arbitrary non-POJOs",
        }),
      },
    ]);
  });

  it("throws on a state it cannot keep in strict mode, telling the app first", async () => {
    const { append, deliver, stored, entries, errors } = await setUp({
      aggregate: "ticker",
      strict: true,
    });
    await append("ticker", "1", [1, "Ticked", {}]);
    const error = await deliver().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SnapshotError);
    expect((error as SnapshotError).message).toBe(
      "State of ticker:1 cannot be snapshotted: Cannot stringify arbitrary non-POJOs",
    );
    expect(errors).toEqual([error]);
    expect((error as SnapshotError).cause).toMatchObject({ name: "DevalueError" });
    expect(await stored()).toBeNull();
    expect(entries).toEqual([]);
  });

  it("lets any other failure of the batch through, telling the app nothing", async () => {
    for (const strict of [true, false]) {
      const { snapshotStore, append, deliver, errors } = await setUp({ strict });
      snapshotStore.get.mockRejectedValue(new Error("database down"));
      await append(
        "order",
        "1",
        [1, "OrderPlaced", { total: 10 }],
        [2, "OrderPaid", { method: "card" }],
      );
      await expect(deliver()).rejects.toThrow("database down");
      expect(errors).toEqual([]);
    }
  });

  it("tells the app of a snapshot that folds to another state in strict mode", async () => {
    const { storage, append, deliver, errors } = await setUp({ strict: true });
    await append(
      "order",
      "1",
      [1, "OrderPlaced", { total: 10 }],
      [2, "OrderPaid", { method: "card" }],
    );
    await storage.snapshotStore.put({
      aggregateType: "order",
      persons: [],
      aggregateId: "1",
      version: 2,
      fingerprint: "fp:1",
      state: serializeFold({
        state: { status: "paid", total: 99 },
        created: true,
        opened: true,
        openedWithout: null,
      }),
    });
    await append("order", "1", [3, "OrderArchived", {}], [4, "OrderArchived", {}]);
    await expect(deliver(2)).rejects.toThrow(SnapshotError);
    expect(errors).toHaveLength(1);
  });
});
