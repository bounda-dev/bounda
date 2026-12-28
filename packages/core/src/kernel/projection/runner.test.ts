import { describe, expect, it } from "vitest";
import type { Table } from "../../adapter/storage/table.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { markUnread } from "../aggregate/unread.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { openedMark } from "../read-model/newer-table.ts";
import { tracer } from "../telemetry.ts";
import { createRecordingLogger, orderRegistry } from "../test-support.ts";
import { projectBatch } from "./runner.ts";

interface Row {
  readonly orderId: string;
  readonly status: string;
  readonly total: number;
  readonly touched: number;
}

let failProjection = false;
let failPaidOnce = false;
let holdPlaced: (() => Promise<void>) | undefined;
let onAnyChange: (() => void) | undefined;

const registry: Registry = {
  aggregates: orderRegistry.aggregates,
  readModels: {
    orderSummary: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey(),
          status: f.string(),
          total: f.number(),
          touched: f.number(),
        }),
      },
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { total: number } };
              table: Table<Row>;
            }) => {
              if (failProjection) throw new Error("db down");
              await holdPlaced?.();
              await table.upsert({
                orderId: event.aggregateId,
                status: "placed",
                total: event.payload.total,
                touched: 0,
              });
            },
          },
          anyChange: {
            on: ["OrderPlaced", "OrderPaid"],
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; type: string };
              table: Table<Row>;
            }) => {
              onAnyChange?.();
              if (event.type === "OrderPaid" && failPaidOnce) {
                failPaidOnce = false;
                throw new Error("transient");
              }
              const current = await table.findOne({ orderId: event.aggregateId });
              await table.update(
                { orderId: event.aggregateId },
                {
                  touched: (current?.touched ?? 0) + 1,
                  ...(event.type === "OrderPaid" ? { status: "paid" } : {}),
                },
              );
            },
          },
        },
      },
      queries: {},
      literals: {},
    },
  },
};

const table = async (harness: Awaited<ReturnType<typeof createReactiveHarness>>) =>
  harness.readModels.byName.orderSummary?.storage.table as unknown as Table<Row>;

describe("projection subscriber", () => {
  it("projects events into the read model table through the dispatcher", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 42 } });
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    await harness.dispatcher.runUntilIdle();
    expect(await (await table(harness)).findOne({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "paid",
      total: 42,
      touched: 2,
    });
    expect((await harness.dispatcher.getLag()).maxLag).toBe(0);
  });

  it("rests on events no projection declares, writing nothing, and reports them behind it", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    await harness.pipeline.dispatch({ type: "ArchiveOrder", payload: { orderId: "o-9" } });
    await harness.dispatcher.runUntilIdle();
    expect(await (await table(harness)).count()).toBe(0);
    expect(await harness.storage.checkpointStore.get("projection:orderSummary")).toBe(0);
    expect(await harness.dispatcher.positionOf("projection:orderSummary")).toBe(1);
    expect((await harness.dispatcher.getLag()).subscribers).toContainEqual({
      subscriber: "projection:orderSummary",
      position: 1,
      lag: 0,
    });
  });

  it("moves past the events it rested on with the next batch it projects", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    await harness.pipeline.dispatch({ type: "ArchiveOrder", payload: { orderId: "o-9" } });
    await harness.dispatcher.runUntilIdle();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 42 } });
    await harness.dispatcher.runUntilIdle();
    expect(await (await table(harness)).count()).toBe(1);
    expect(await harness.storage.checkpointStore.get("projection:orderSummary")).toBe(2);
  });

  it.each([
    ["empties with its first batch a table its database never opened", 0, ["o-1", "o-2"]],
    ["keeps with its first batch the rows of a table opened before", 1, ["o-1", "o-2", "own"]],
  ] as const)("%s", async (_what, opened, held) => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    const rows = await table(harness);
    await rows.upsert({ orderId: "own", status: "paid", total: 1, touched: 0 });
    await harness.storage.checkpointStore.set(openedMark("orderSummary"), opened);
    for (const orderId of ["o-1", "o-2"]) {
      await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId, total: 42 } });
      await harness.dispatcher.runUntilIdle();
    }
    expect((await rows.findMany({})).map(({ orderId }) => orderId).sort()).toEqual(held);
  });

  it("holds the checkpoint while a projection fails and catches up when it recovers", async () => {
    failProjection = true;
    const harness = await createReactiveHarness({ registry });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 1 } });
    await harness.dispatcher.runUntilIdle();
    expect(await harness.storage.checkpointStore.get("projection:orderSummary")).toBe(0);
    expect(await (await table(harness)).count()).toBe(0);

    failProjection = false;
    await harness.dispatcher.runUntilIdle();
    expect(await harness.storage.checkpointStore.get("projection:orderSummary")).toBe(1);
    expect((await (await table(harness)).findOne({ orderId: "o-1" }))?.touched).toBe(1);
  });

  it("delivers the same result when redelivered, because writes are idempotent", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 5 } });
    await harness.dispatcher.runUntilIdle();
    await harness.storage.checkpointStore.set("projection:orderSummary", 0);
    await harness.dispatcher.runUntilIdle();
    const row = await (await table(harness)).findOne({ orderId: "o-1" });
    expect(row).toMatchObject({ status: "placed", total: 5 });
  });

  it("keeps the events before the one that failed, backs off, then applies that one once", async () => {
    failProjection = false;
    failPaidOnce = true;
    const { logger, entries } = createRecordingLogger();
    const harness = await createReactiveHarness({ registry, logger });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 3 } });
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    const checkpoint = () => harness.storage.checkpointStore.get("projection:orderSummary");
    await harness.dispatcher.catchUp("projection");
    expect(await (await table(harness)).findOne({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "placed",
      total: 3,
      touched: 1,
    });
    expect(await checkpoint()).toBe(1);
    expect(entries).toContainEqual({
      level: "error",
      message: "projection failed",
      fields: {
        readModel: "orderSummary",
        projection: "order.anyChange",
        eventId: expect.any(String),
        eventType: "OrderPaid",
        errorName: "Error",
        errorMessage: "transient",
        errorStack: expect.stringContaining("transient"),
      },
    });
    expect(entries).toContainEqual({
      level: "info",
      message: "subscriber applied the events before the one that failed",
      fields: { subscriber: "projection:orderSummary", afterPosition: 0, through: 1 },
    });

    await harness.dispatcher.catchUp("projection");
    expect(await checkpoint()).toBe(1);
    harness.clock.advance(1_000);
    await harness.dispatcher.catchUp("projection");
    expect(await checkpoint()).toBe(2);
    expect(await (await table(harness)).findOne({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "paid",
      total: 3,
      touched: 2,
    });
  });

  it("lets one instance at a time apply a read model's batches, so a slow one overwrites nothing", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({ registry });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = (): void => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    holdPlaced = async () => {
      holdPlaced = undefined;
      entered();
      await gate;
    };
    const slow = harness.createDispatcher();
    const fast = harness.createDispatcher();

    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 8 } });
    const lagging = slow.catchUp("projection");
    await holding;
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    const waiting = fast.catchUp("projection");
    release();
    await Promise.all([lagging, waiting]);
    await fast.catchUp("projection");

    expect(await (await table(harness)).findOne({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "paid",
      total: 8,
      touched: 2,
    });
    expect((await fast.getLag()).subscribers).toContainEqual({
      subscriber: "projection:orderSummary",
      position: 2,
      lag: 0,
    });
  });

  it("commits what a batch got through once it outlasts its budget and delivers the rest next", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({
      registry,
      config: { runtime: { dispatcher: { projectionBatchTime: "250ms" } } },
    });
    onAnyChange = () => harness.clock.advance(250);
    try {
      await harness.pipeline.dispatch({
        type: "PlaceOrder",
        payload: { orderId: "o-1", total: 4 },
      });
      await harness.pipeline.dispatch({
        type: "PayOrder",
        payload: { orderId: "o-1", method: "card" },
      });
      const checkpoint = () => harness.storage.checkpointStore.get("projection:orderSummary");
      await harness.dispatcher.processOnce();
      expect(await checkpoint()).toBe(1);
      await harness.dispatcher.processOnce();
      expect(await checkpoint()).toBe(2);
    } finally {
      onAnyChange = undefined;
    }
    expect(await (await table(harness)).findOne({ orderId: "o-1" })).toMatchObject({ touched: 2 });
  });

  it("projects one event per batch, never none, when the budget is zero", async () => {
    failProjection = false;
    const harness = await createReactiveHarness({
      registry,
      config: { runtime: { dispatcher: { projectionBatchTime: 0 } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 4 } });
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    const checkpoint = () => harness.storage.checkpointStore.get("projection:orderSummary");
    await harness.dispatcher.processOnce();
    expect(await checkpoint()).toBe(1);
    await harness.dispatcher.processOnce();
    expect(await checkpoint()).toBe(2);
  });
});

describe("projections and the aggregate whose events they project", () => {
  it("project an event only from the aggregate its folder names, whatever the other aggregates call theirs", async () => {
    const seen: string[] = [];
    const project = async ({ event }: { event: { aggregateType: string; type: string } }) => {
      seen.push(`${event.aggregateType}.${event.type}`);
    };
    const harness = await createReactiveHarness({
      registry: {
        aggregates: {
          ...orderRegistry.aggregates,
          ledger: {
            events: { orderPlaced: { evolve: () => ({}) } },
            commands: {
              record: {
                module: {
                  handler: ({ events }: { events: Record<string, () => unknown> }) => [
                    events.orderPlaced?.(),
                  ],
                },
              },
            },
            policies: {},
            processes: {},
            literals: {},
          },
        },
        readModels: {
          orders: {
            view: { fields: ({ f }: FieldsArgs) => ({ orderId: f.string().primaryKey() }) },
            projections: { order: { orderPlaced: { project } } },
            queries: {},
            literals: {},
          },
        },
      },
    });
    await harness.pipeline.dispatch({ type: "Record", payload: { ledgerId: "l-1" } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.dispatcher.runUntilIdle();
    expect(seen).toEqual(["order.OrderPlaced"]);
  });
});

describe("a batch with an event this code could not read", () => {
  const unreadable = new Error("its upcast threw");
  const projected = { key: "anyChange", project: async () => undefined };
  const apply = (aggregateType: string, type: string, projections: readonly (typeof projected)[]) =>
    projectBatch({
      readModel: {
        name: "orderSummary",
        projectionsByEvent: { [`${aggregateType}.${type}`]: projections },
      } as unknown as Parameters<typeof projectBatch>[0]["readModel"],
      events: [
        markUnread(
          { ...pendingEvent({ aggregateId: "o-1", version: 1 }), aggregateType, type, position: 1 },
          { error: unreadable },
        ),
      ],
      transaction: {} as Parameters<typeof projectBatch>[0]["transaction"],
      sealing: { layout: { personal: [] }, indexer: null } as unknown as Parameters<
        typeof projectBatch
      >[0]["sealing"],
      logger: silentLogger,
      errorText: "omit",
      tracer,
      budget: { clock: createFixedClock(), maxMs: 1_000 },
    });

  it("passes by it where no projection takes it", async () => {
    await expect(apply("order", "OrderPlaced", [])).resolves.toBe(1);
  });

  it.each([
    ["a projection takes it", "order", "OrderPlaced", [projected]],
    ["it records a forgetting", "bounda", "PersonalDataForgotten", []],
    ["it records a redaction", "bounda", "PersonalDataRedacted", []],
  ])("fails on it where %s", async (_, aggregateType, type, projections) => {
    await expect(apply(aggregateType, type, projections)).rejects.toMatchObject({
      name: "PartialBatchError",
      done: 0,
      cause: unreadable,
    });
  });
});
