import { describe, expect, it, vi } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ClaimedCommand } from "../../adapter/storage/scheduler.ts";
import { pendingEvent, testContext, testMetadata } from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import {
  ConcurrencyError,
  RestoreUnreconciledError,
  ValidationError,
} from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PROCESSING_RESTRICTED_EVENT,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../../modules/bounda-events.ts";
import type { RejectFunction } from "../../modules/command.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { gdpr } from "../laws/gdpr.ts";
import { REDACTION_SCRUB_COMMAND } from "../personal-data/redaction.ts";
import {
  LIFT_RESTRICTION_COMMAND,
  type LiftRestrictionPayload,
  liftRestrictionKey,
} from "../personal-data/restriction.ts";
import { DELAYED_POLICY_COMMAND } from "../policy/delayed.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { ATTRIBUTES, METRICS } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import {
  advanceUntilWaiting,
  breakNextCommit,
  createRecordingLogger,
  eventually,
  orderAggregateEntry,
  orderRegistry,
  paidOrders,
  payOrderUpcasts,
  placeOrderKeys,
  renamedCommandRegistry,
  retiredNote,
  retiredNoteMarks,
  retiredNoteRegistry,
  sentMessages,
  slowJob,
} from "../test-support.ts";
import { IDEMPOTENCY_PURGE_INTERVAL_MS } from "./worker.ts";

const LOST_CLAIM = "scheduled command no longer holds its claim; this run wrote nothing";

const order = orderAggregateEntry();

// A scheduled command is dropped when it fails, never when it is rejected: placing an order twice
// fails here.
const failingRegistry: Registry = stamped({
  aggregates: {
    order: {
      ...order,
      commands: {
        ...order.commands,
        placeOrder: {
          module: {
            ...order.commands.placeOrder.module,
            handler: (args: Parameters<typeof order.commands.placeOrder.module.handler>[0]) => {
              if (args.state.status !== "new") {
                throw new ValidationError("Order already placed", []);
              }
              return order.commands.placeOrder.module.handler(args);
            },
          },
        },
      },
    },
  },
  readModels: {},
});

describe("scheduled command worker", () => {
  it("starts the jobs over on a restore its pass finds without a forget ledger, which only an app with no personal data runs, and logs no error", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    let finds: { first: boolean } | null = { first: true };
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => undefined,
        check: async () => {
          const result = finds;
          finds = null;
          return result;
        },
        declare: async () => ({ first: true, counted: true }),
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
    });
    expect(await harness.worker.runOnce()).toBe(0);
    expect(entries.map(({ level, message }) => [level, message])).toEqual([
      ["warn", "the database went back to an earlier copy; background jobs start over"],
    ]);
  });

  it("starts the jobs over on a restore its pass finds, and reconciles before it claims anything, once", async () => {
    const steps: string[] = [];
    const found = { first: true };
    let finds: { first: boolean } | null = found;
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => {
          steps.push("settled");
        },
        check: async () => {
          steps.push("check");
          const result = finds;
          finds = null;
          return result;
        },
        declare: async () => ({ first: true, counted: true }),
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => {
          steps.push("sweep");
          return 1;
        },
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => 0,
        past: () => 0,
        declared: () => undefined,
        restored: async (first) => {
          steps.push(`restored ${first}`);
        },
      },
    });
    const { scheduler } = harness.storage;
    const nextDueAt = scheduler.nextDueAt.bind(scheduler);
    vi.spyOn(scheduler, "nextDueAt").mockImplementation((args) => {
      steps.push("claim");
      return nextDueAt(args);
    });
    expect(await harness.worker.runOnce()).toBe(2);
    // Settled once reconciled, before anything else the pass does; the periodic round comes
    // before anything is claimed too.
    expect(steps.slice(0, 6)).toEqual([
      "check",
      "restored true",
      "sweep",
      "settled",
      "sweep",
      "claim",
    ]);
    // The pass settles the restore it handled, and only that one.
    expect(steps.filter((step) => step === "settled")).toHaveLength(1);
    expect(entries.map(({ message }) => message)).toEqual([
      "the database went back to an earlier copy; background jobs start over",
    ]);
    // Found by this pass already: a dispatcher, or another pass, that shared the check leaves it.
    expect(await harness.worker.restored(found)).toBe(false);
    finds = found;
    await harness.worker.runOnce();
    expect(steps.filter((step) => step.startsWith("restored"))).toEqual(["restored true"]);
    expect(steps.filter((step) => step === "settled")).toHaveLength(1);
    expect(await harness.worker.restored({ first: false })).toBe(true);
    expect(steps.at(-1)).toBe("restored false");
  });

  it("declares and settles a restore its periodic reconciliation tells before it claims anything or the retention forgets anyone", async () => {
    const steps: string[] = [];
    let undone = 1;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => {
          steps.push("settled");
        },
        check: async () => null,
        declare: async () => {
          steps.push("declare");
          return { first: true, counted: true };
        },
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => {
          steps.push("sweep");
          return 0;
        },
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => undone,
        past: () => 0,
        declared: () => {
          undone = 0;
        },
        restored: async () => undefined,
      },
    });
    const { scheduler } = harness.storage;
    const nextDueAt = scheduler.nextDueAt.bind(scheduler);
    vi.spyOn(scheduler, "nextDueAt").mockImplementation((args) => {
      steps.push("claim");
      return nextDueAt(args);
    });
    await harness.worker.runOnce();
    expect(steps).toEqual(["sweep", "declare", "sweep", "settled", "claim"]);
  });

  it("handles the restore its reconciliation tells as one with another found since it looked", async () => {
    const steps: string[] = [];
    let undone = 1;
    let outstanding: { readonly first: boolean } | null = null;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      restoring: { behind: () => false, during: (pass) => pass(), outstanding: () => outstanding },
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => undefined,
        check: async () => null,
        declare: async () => {
          outstanding = { first: true };
          return { first: true, counted: true };
        },
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => 0,
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => undone,
        past: () => 0,
        declared: () => {
          undone = 0;
        },
        restored: async (first) => {
          steps.push(`restored ${first}`);
        },
      },
    });
    await harness.worker.runOnce();
    await harness.worker.runOnce();
    expect(steps).toEqual(["restored true"]);
  });

  it("does not start the jobs over for the restore its reconciliation tells while its handling is under way", async () => {
    const steps: string[] = [];
    let undone = 1;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      restoring: { behind: () => false, during: (pass) => pass(), outstanding: () => null },
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => undefined,
        check: async () => null,
        declare: async () => ({ first: true, counted: true }),
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => 0,
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => undone,
        past: () => 0,
        declared: (count) => {
          undone = 0;
          steps.push(`declared ${count}`);
        },
        restored: async (first) => {
          steps.push(`restored ${first}`);
        },
      },
    });
    await harness.worker.runOnce();
    expect(steps).toEqual(["declared 1"]);
  });

  it("declares nothing a reconciliation found without a restore watch to count it", async () => {
    const steps: string[] = [];
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => 0,
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => 2,
        past: () => 0,
        declared: (count) => {
          steps.push(`declared ${count}`);
        },
        restored: async (first) => {
          steps.push(`restored ${first}`);
        },
      },
    });
    await harness.worker.runOnce();
    expect(steps).toEqual([]);
    expect(entries.filter(({ level }) => level === "error")).toEqual([]);
  });

  it("declares, once, the restore a reconciliation found from committed entries the database lost, and logs a declaration that fails", async () => {
    const steps: string[] = [];
    let undone = 2;
    let failing = true;
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => {
          steps.push("settled");
        },
        check: async () => null,
        declare: async (options) => {
          expect(options).toEqual({ reconciled: true, past: 3 });
          steps.push("declare");
          if (failing) throw new Error("store is down");
          return { first: true, counted: true };
        },
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      reconciliation: {
        reconcile: async () => 0,
        drain: async () => 0,
        sweep: async () => 0,
        nextDueAt: () => null,
        reconciled: () => true,
        status: async () => ({}) as never,
        behindRestore: () => false,
        outdated: () => undefined,
        undone: () => undone,
        past: () => 3,
        declared: (count) => {
          steps.push(`declared ${count}`);
          undone -= count;
        },
        restored: async (first) => {
          steps.push(`restored ${first}`);
        },
      },
    });
    await harness.worker.runOnce();
    expect(steps).toEqual(["declare"]);
    expect(entries.map(({ level, message }) => [level, message])).toEqual([
      ["error", "the restore the forget ledger tells could not be declared; it is tried again"],
    ]);
    expect(entries[0]?.fields).toEqual({ errorName: "Error" });
    failing = false;
    steps.length = 0;
    await harness.worker.runOnce();
    await harness.worker.runOnce();
    // The reconciliation that told it is what found it: it is not restarted, and a pass that
    // handled no restore settles none.
    expect(steps).toEqual(["declare", "declared 2", "settled"]);
    expect(entries.at(-1)?.message).toBe(
      "the database went back to an earlier copy; background jobs start over",
    );
  });

  it("claims nothing while a restore waits for the forget ledger, and handles one another check of the instance found", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    let behind = true;
    let outstanding: { first: boolean } | null = { first: false };
    let during = 0;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      restoring: {
        behind: () => behind,
        during: (pass) => {
          during += 1;
          return pass();
        },
        outstanding: () => outstanding,
      },
    });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    await harness.worker.runOnce();
    outstanding = null;
    await harness.worker.runOnce();
    expect(entries.filter(({ level }) => level === "warn")).toHaveLength(1);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 0 }]);
    behind = false;
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(during).toBe(3);
  });

  it("has a command that met a restored database wait, spending no attempt and filing no letter", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: orderRegistry, logger });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    vi.spyOn(harness.storage, "transact").mockRejectedValueOnce(new RestoreUnreconciledError());
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 0 }]);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(entries.at(-1)).toMatchObject({
      level: "warn",
      message:
        "scheduled command waits for the forget ledger to be reconciled with the restored database",
      fields: { errorCode: "RESTORE_UNRECONCILED" },
    });
    harness.clock.advance(60_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("does nothing in a run that finds it paused, not even the restore check", async () => {
    let paused = true;
    let checks = 0;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      paused: () => paused,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => undefined,
        check: async () => {
          checks += 1;
          return null;
        },
        declare: async () => ({ first: true, counted: true }),
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
    });
    await harness.storage.scheduler.schedule({
      dedupeKey: "k-1",
      command: { type: "order.placeOrder", aggregateId: "o-1", payload: {} } as never,
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c" } as never,
    });
    expect(await harness.worker.runOnce()).toBe(0);
    expect(checks).toBe(0);
    expect(await harness.storage.scheduler.list()).toHaveLength(1);
    paused = false;
    await harness.worker.runOnce();
    expect(checks).toBe(1);
  });

  it("purges the expired idempotency keys once per interval, and goes on when it cannot", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: orderRegistry, logger });
    const { idempotencyStore } = harness.storage;
    const { purge } = idempotencyStore;
    const record = (key: string, expiresInMs: number) => ({
      key,
      answer: {
        outcome: { rejected: "Nope", message: "no", aggregateType: "order", aggregateId: "1" },
      },
      expiresAt: new Date(harness.clock.now().getTime() + expiresInMs).toISOString(),
      persons: [],
      now: harness.clock.now(),
    });
    await idempotencyStore.put(record("gone", -1));
    await idempotencyStore.put(record("kept", 30_000));
    expect(await harness.worker.runOnce()).toBe(0);
    expect(await idempotencyStore.get({ key: "gone", now: harness.clock.now() })).toBeNull();
    expect(entries).toContainEqual({
      level: "debug",
      message: "expired idempotency keys purged",
      fields: { purged: 1 },
    });

    harness.clock.advance(IDEMPOTENCY_PURGE_INTERVAL_MS - 1);
    await harness.worker.runOnce();
    expect(
      await harness.storage.idempotencyStore.get({ key: "kept", now: new Date(0) }),
    ).not.toBeNull();
    harness.clock.advance(1);
    harness.storage.idempotencyStore.purge = async () => {
      throw new Error("down");
    };
    expect(await harness.worker.runOnce()).toBe(0);
    expect(entries).toContainEqual({
      level: "error",
      message: "expired idempotency keys could not be purged",
      fields: expect.objectContaining({ errorName: "Error" }),
    });
    harness.storage.idempotencyStore.purge = purge;
    harness.clock.advance(IDEMPOTENCY_PURGE_INTERVAL_MS);
    await harness.worker.runOnce();
    expect(
      await harness.storage.idempotencyStore.get({ key: "kept", now: new Date(0) }),
    ).toBeNull();
    expect(
      entries.filter((entry) => entry.message === "expired idempotency keys purged"),
    ).toHaveLength(2);
  });

  it("reads no runner's position when nothing it claimed waits for one", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    const { eventStore } = harness.storage;
    const lastPosition = vi.spyOn(eventStore, "lastPosition");
    expect(await harness.worker.runOnce()).toBe(1);
    expect(lastPosition).not.toHaveBeenCalled();
  });

  it("runs due commands with their stored context and completes them", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    sentMessages.length = 0;
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "10m", correlationId: "req-7" },
    });
    expect(await harness.worker.runOnce()).toBe(0);
    expect(sentMessages).toEqual([]);

    harness.clock.advance(600_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(sentMessages).toEqual(["placed o-1 v0"]);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events[0]?.metadata).toMatchObject({ correlationId: "req-7", depth: 0 });
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.worker.runOnce()).toBe(0);
  });

  it("commits a run with the release of its claim, or neither, so a crash after the run does not run it twice", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      logger,
      config: {
        runtime: { policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "1s" } } },
      },
    });
    sentMessages.length = 0;
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    const crash = breakNextCommit(harness.storage);
    expect(await harness.worker.runOnce()).toBe(1);

    expect(crash.broke()).toBe(true);
    expect(sentMessages).toEqual(["placed o-1 v0"]);
    const order = { aggregateType: "order", aggregateId: "o-1" };
    expect((await harness.storage.eventStore.load(order)).events).toEqual([]);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 1 }]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command failed; rescheduled",
      fields: expect.objectContaining({ command: "PlaceOrder", attempts: 1 }),
    });

    expect(await harness.worker.runOnce()).toBe(0);
    harness.clock.advance(1_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(sentMessages).toEqual(["placed o-1 v0", "placed o-1 v0"]);
    expect(
      (await harness.storage.eventStore.load(order)).events.map((event) => event.type),
    ).toEqual(["OrderPlaced"]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("drops a command with its dead letter, ScheduledCommandFailed and the claim's failure together, or neither", async () => {
    const harness = await createReactiveHarness({ registry: failingRegistry });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 99 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    const crash = breakNextCommit(harness.storage);
    expect(await harness.worker.runOnce()).toBe(1);

    expect(crash.broke()).toBe(true);
    const order = { aggregateType: "order", aggregateId: "o-1" };
    expect(
      (await harness.storage.eventStore.load(order)).events.map((event) => event.type),
    ).toEqual(["OrderPlaced"]);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(await harness.storage.scheduler.list()).toHaveLength(1);

    harness.clock.advance(harness.worker.leaseMs + 1);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(
      (await harness.storage.eventStore.load(order)).events.map((event) => event.type),
    ).toEqual(["OrderPlaced", SCHEDULED_COMMAND_FAILED_EVENT]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { kind: "scheduled", eventType: "PlaceOrder", errorMessage: "Order already placed" },
    ]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("runs a command scheduled again under its key while it ran, once the run ends", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: "1m" },
    });
    const [entry] = await harness.storage.scheduler.list();
    if (entry === undefined) throw new Error("nothing scheduled");
    const dispatch = harness.pipeline.dispatchUnattended;
    vi.spyOn(harness.pipeline, "dispatchUnattended").mockImplementationOnce(async (args) => {
      await harness.storage.scheduler.schedule({
        dedupeKey: entry.dedupeKey,
        command: { ...entry.command, payload: { orderId: "o-2", total: 5 } },
        executeAt: harness.clock.now(),
        scheduledAt: harness.clock.now(),
        context: entry.context,
      });
      return dispatch(args);
    });

    harness.clock.advance(60_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.worker.runOnce()).toBe(1);

    const second = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-2",
    });
    expect(second.events.map((event) => event.type)).toEqual(["OrderPlaced"]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("drops a command that fails for good, records ScheduledCommandFailed and dead-letters it", async () => {
    const telemetry = installFakeTelemetry();
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: failingRegistry, logger });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 99 },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    expect(await harness.worker.runOnce()).toBe(1);

    expect(await harness.storage.scheduler.list()).toEqual([]);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events.map((event) => event.type)).toEqual([
      "OrderPlaced",
      SCHEDULED_COMMAND_FAILED_EVENT,
    ]);
    expect(order.events[1]).toMatchObject({
      payload: {
        commandType: "PlaceOrder",
        errorName: "ValidationError",
        errorCode: "VALIDATION_FAILED",
        attempts: 1,
      },
      metadata: { system: true },
    });
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      {
        kind: "scheduled",
        eventType: "PlaceOrder",
        aggregateType: "order",
        aggregateId: "o-1",
        errorType: "terminal",
        payload: { orderId: "o-1", total: 99 },
        schemaVersion: 1,
        scheduledAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    await expect(
      harness.pipeline.dispatch({ type: "PayOrder", payload: { orderId: "o-1", method: "card" } }),
    ).resolves.toMatchObject({ version: 3 });
    expect(telemetry.counts).toContainEqual({
      metric: METRICS.deadLetters,
      value: 1,
      attributes: {
        [ATTRIBUTES.handlerKind]: "scheduled",
        [ATTRIBUTES.handler]: "PlaceOrder",
        [ATTRIBUTES.outcome]: "terminal",
      },
    });
    telemetry.restore();
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command dropped",
      fields: {
        command: "PlaceOrder",
        dedupeKey: expect.stringMatching(/^command:/),
        letterId: expect.any(String),
        errorName: "ValidationError",
        errorCode: "VALIDATION_FAILED",
        reason: "terminal",
        attempts: 1,
      },
    });
  });

  it("reschedules transient failures with back-off and gives up after the configured attempts", async () => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: {
        runtime: { policies: { retry: { strategy: "fixed", maxAttempts: 2, baseDelay: "30s" } } },
      },
    });
    const original = harness.pipeline.dispatchUnattended.bind(harness.pipeline);
    let failures = 5;
    harness.pipeline.dispatchUnattended = async (args) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("db unavailable");
      }
      return original(args);
    };
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 0 },
    });

    expect(await harness.worker.runOnce()).toBe(1);
    const [rescheduled] = await harness.storage.scheduler.list();
    expect(rescheduled).toMatchObject({ attempts: 1, executeAt: "2026-01-01T00:00:30.000Z" });

    harness.clock.advance(29_000);
    expect(await harness.worker.runOnce()).toBe(0);
    harness.clock.advance(1_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      {
        kind: "scheduled",
        errorType: "retriable_exhausted",
        attempts: 2,
        errorMessage: "db unavailable",
        errorStack: expect.stringContaining("db unavailable"),
      },
    ]);
  });

  it("retries a command as its aggregate's override says", async () => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: {
        runtime: {
          policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "30s" } },
          overrides: {
            order: { policies: { retry: { strategy: "fixed", maxAttempts: 2, baseDelay: "5s" } } },
          },
        },
      },
    });
    harness.pipeline.dispatchUnattended = async () => {
      throw new Error("db unavailable");
    };
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 0 },
    });

    await harness.worker.runOnce();
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { attempts: 1, executeAt: "2026-01-01T00:00:05.000Z" },
    ]);
    harness.clock.advance(5_000);
    await harness.worker.runOnce();
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { errorType: "retriable_exhausted", attempts: 2 },
    ]);
  });

  it("runs a scheduled command with the id it was scheduled with, on every retry", async () => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: {
        runtime: { policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "30s" } } },
      },
    });
    placeOrderKeys.length = 0;
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 0 },
    });
    const [scheduled] = await harness.storage.scheduler.list();
    const complete = harness.storage.scheduler.complete;
    let failures = 1;
    harness.storage.scheduler.complete = async (claim) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("db unavailable");
      }
      return complete(claim);
    };

    await harness.worker.runOnce();
    harness.clock.advance(30_000);
    await harness.worker.runOnce();

    expect(scheduled?.dedupeKey).toBe("command:id-1");
    expect(placeOrderKeys).toEqual(["id-1", "id-1"]);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events[0]?.metadata).toMatchObject({ causationId: "id-1", commandId: "id-1" });
  });

  it("drops a retriable failure at once when retries are off", async () => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: { runtime: { policies: { retry: { strategy: "none" } } } },
    });
    const original = harness.pipeline.dispatch.bind(harness.pipeline);
    harness.pipeline.dispatchUnattended = async () => {
      const bare = new Error("db unavailable");
      Reflect.deleteProperty(bare, "stack");
      throw bare;
    };
    await original({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 0 },
    });
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    const [letter] = await harness.storage.deadLetterStore.list();
    expect(letter).toMatchObject({
      errorType: "retriable_exhausted",
      attempts: 1,
      errorMessage: "db unavailable",
    });
    expect(letter).not.toHaveProperty("errorStack");
  });

  it("reschedules a command whose handler runs out of time", async () => {
    const { registry, started } = slowJob();
    const harness = await createReactiveHarness({
      registry,
      config: { runtime: { commands: { timeout: "1s" } } },
    });
    await harness.pipeline.dispatch({
      type: "RunJob",
      payload: { jobId: "j-1" },
      options: { delay: "1m" },
    });
    harness.clock.advance(60_000);
    const running = harness.worker.runOnce();
    await started;
    harness.clock.advance(1_000);

    expect(await running).toBe(1);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { command: { type: "RunJob" }, attempts: 1 },
    ]);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
  });

  it("claims due commands with a lease of twice the handler timeout", async () => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: {
        runtime: {
          commands: { timeout: "5s" },
          policies: { timeout: "10s" },
          processes: { handlerTimeout: "5s" },
        },
      },
    });
    const leases: number[] = [];
    const scheduler = harness.storage.scheduler;
    const original = {
      claimDue: scheduler.claimDue.bind(scheduler),
      nextDueAt: scheduler.nextDueAt.bind(scheduler),
    };
    scheduler.claimDue = async (args) => {
      leases.push(args.leaseMs);
      return original.claimDue(args);
    };
    scheduler.nextDueAt = async (args) => {
      leases.push(args.leaseMs);
      return original.nextDueAt(args);
    };
    await scheduler.schedule({
      dedupeKey: "command:x",
      command: { type: "TouchOrder", aggregateId: "o-1", payload: { orderId: "o-1" } },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await harness.worker.runOnce();
    expect(leases).toEqual([20_000, 20_000]);
  });

  it.each<[string, RuntimeConfig, number]>([
    ["commands", { commands: { timeout: "40s" } }, 80_000],
    ["policies", { policies: { timeout: "40s" } }, 80_000],
    ["processes, whose deadlines it runs", { processes: { handlerTimeout: "40s" } }, 80_000],
    [
      "one aggregate's commands",
      { overrides: { order: { commands: { timeout: "1m" } } } },
      120_000,
    ],
    [
      "one aggregate's policies",
      { overrides: { order: { policies: { timeout: "1m" } }, other: { policies: {} } } },
      120_000,
    ],
    [
      "one aggregate's processes",
      { overrides: { order: { processes: { handlerTimeout: "1m" } } } },
      120_000,
    ],
  ])("holds its claims long enough for the slowest handler: %s", async (_, slowest, leaseMs) => {
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      config: {
        runtime: {
          commands: { timeout: "10s" },
          policies: { timeout: "10s" },
          processes: { handlerTimeout: "10s" },
          ...slowest,
        },
      },
    });
    expect(harness.worker.leaseMs).toBe(leaseMs);
  });

  it.each([
    ["succeeds", () => undefined, 0],
    [
      "fails for good",
      () => {
        throw new ValidationError("Orders are closed", []);
      },
      1,
    ],
    [
      "fails and would retry",
      () => {
        throw new Error("db unavailable");
      },
      1,
    ],
  ])(
    "writes nothing of a run that %s after another instance took its claim over",
    async (_, outcome, failures) => {
      const { logger, entries } = createRecordingLogger("omit");
      const harness = await createReactiveHarness({ registry: orderRegistry, logger });
      await harness.pipeline.dispatch({
        type: "PlaceOrder",
        payload: { orderId: "o-1", total: 10 },
        options: { delay: "1m" },
      });
      harness.clock.advance(60_000);
      let takenOver: readonly ClaimedCommand[] = [];
      const dispatch = harness.pipeline.dispatchUnattended;
      vi.spyOn(harness.pipeline, "dispatchUnattended").mockImplementationOnce(async (args) => {
        const result = await dispatch(args);
        harness.clock.advance(harness.worker.leaseMs + 1);
        takenOver = await harness.storage.scheduler.claimDue({
          now: harness.clock.now(),
          limit: 10,
          leaseMs: harness.worker.leaseMs,
        });
        outcome();
        return result;
      });

      const fail = vi.spyOn(harness.storage.scheduler, "fail");
      expect(await harness.worker.runOnce()).toBe(1);

      expect(fail).toHaveBeenCalledTimes(failures);
      expect(takenOver).toHaveLength(1);
      expect(await harness.storage.eventStore.lastPosition()).toBe(0);
      expect(await harness.storage.deadLetterStore.count()).toBe(0);
      expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 1 }]);
      expect(entries).toEqual([
        {
          level: "warn",
          message: LOST_CLAIM,
          fields: { command: "PlaceOrder", dedupeKey: expect.stringMatching(/^command:/) },
        },
      ]);
      const [current] = takenOver;
      if (current === undefined) throw new Error("nothing taken over");
      await harness.storage.scheduler.complete(current);
      expect(await harness.storage.scheduler.list()).toEqual([]);
    },
  );

  it("runs none of the entries of its batch another instance took over before it reached them", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: orderRegistry, logger });
    sentMessages.length = 0;
    for (const orderId of ["o-1", "o-2", "o-3"]) {
      await harness.pipeline.dispatch({
        type: "PlaceOrder",
        payload: { orderId, total: 10 },
        options: { delay: "1m" },
      });
    }
    harness.clock.advance(60_000);
    let takenOver: readonly ClaimedCommand[] = [];
    const dispatch = harness.pipeline.dispatchUnattended;
    vi.spyOn(harness.pipeline, "dispatchUnattended").mockImplementationOnce(async (args) => {
      const result = await dispatch(args);
      harness.clock.advance(harness.worker.leaseMs + 1);
      takenOver = await harness.storage.scheduler.claimDue({
        now: harness.clock.now(),
        limit: 10,
        leaseMs: harness.worker.leaseMs,
      });
      return result;
    });

    expect(await harness.worker.runOnce()).toBe(3);

    expect(takenOver).toHaveLength(3);
    expect(sentMessages).toHaveLength(1);
    expect(await harness.storage.eventStore.lastPosition()).toBe(0);
    expect(entries.map((entry) => entry.message)).toEqual(
      Array.from({ length: 3 }, () => LOST_CLAIM),
    );
  });

  it("hands back unrun, without an attempt, the entries of a batch it reaches too late in their lease", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    sentMessages.length = 0;
    for (const orderId of ["o-1", "o-2", "o-3"]) {
      await harness.pipeline.dispatch({
        type: "PlaceOrder",
        payload: { orderId, total: 10 },
        options: { delay: "1m" },
      });
    }
    harness.clock.advance(60_000);
    const dispatch = harness.pipeline.dispatchUnattended;
    const slow =
      (ms: number): typeof dispatch =>
      async (args) => {
        harness.clock.advance(ms);
        return dispatch(args);
      };
    vi.spyOn(harness.pipeline, "dispatchUnattended")
      .mockImplementationOnce(slow(harness.worker.leaseMs / 4))
      .mockImplementationOnce(slow(1));

    expect(await harness.worker.runOnce()).toBe(3);

    expect(sentMessages).toHaveLength(2);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 0 }]);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(sentMessages).toHaveLength(3);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  describe("a run that meets a conflict", () => {
    const conflicting = async (harness: Awaited<ReturnType<typeof createReactiveHarness>>) => {
      await harness.pipeline.dispatch({
        type: "PlaceOrder",
        payload: { orderId: "o-1", total: 10 },
        options: { delay: "1m" },
      });
      harness.clock.advance(60_000);
      const dispatch = harness.pipeline.dispatchUnattended;
      const runs = vi
        .spyOn(harness.pipeline, "dispatchUnattended")
        .mockImplementationOnce(async (args) => {
          const result = await dispatch(args);
          await harness.pipeline.dispatch({
            type: "PlaceOrder",
            payload: { orderId: "o-1", total: 10 },
          });
          return result;
        });
      return runs;
    };

    const afterTheConflict = (
      harness: Awaited<ReturnType<typeof createReactiveHarness>>,
      then: () => Promise<unknown>,
    ): void => {
      const transact = harness.storage.transact.bind(harness.storage);
      harness.storage.transact = async (work) => {
        harness.storage.transact = transact;
        try {
          return await transact(work);
        } catch (error) {
          await then();
          throw error;
        }
      };
    };

    it("renews its claim before running again, and stops once the claim moved", async () => {
      const { logger, entries } = createRecordingLogger("omit");
      const harness = await createReactiveHarness({ registry: orderRegistry, logger });
      const runs = await conflicting(harness);
      afterTheConflict(harness, async () => {
        harness.clock.advance(harness.worker.leaseMs + 1);
        await harness.storage.scheduler.claimDue({
          now: harness.clock.now(),
          limit: 10,
          leaseMs: harness.worker.leaseMs,
        });
      });

      expect(await harness.worker.runOnce()).toBe(1);

      expect(runs).toHaveBeenCalledTimes(1);
      const order = await harness.storage.eventStore.load({
        aggregateType: "order",
        aggregateId: "o-1",
      });
      expect(order.events.map((event) => event.type)).toEqual(["OrderPlaced"]);
      expect(await harness.storage.deadLetterStore.count()).toBe(0);
      expect(entries.map((entry) => entry.message)).toEqual([LOST_CLAIM]);
    });

    it("keeps its claim for the rerun, past the lease it was claimed with", async () => {
      const harness = await createReactiveHarness({ registry: orderRegistry });
      const runs = await conflicting(harness);
      const transact = harness.storage.transact.bind(harness.storage);
      let peer: readonly ClaimedCommand[] = [];
      afterTheConflict(harness, async () => {
        harness.clock.advance(harness.worker.leaseMs - 1);
        harness.storage.transact = async (work) => {
          peer = await harness.storage.scheduler.claimDue({
            now: new Date(harness.clock.now().getTime() + 2),
            limit: 10,
            leaseMs: harness.worker.leaseMs,
          });
          return transact(work);
        };
      });

      expect(await harness.worker.runOnce()).toBe(1);

      expect(peer).toEqual([]);
      expect(runs).toHaveBeenCalledTimes(2);
      expect(await harness.storage.scheduler.list()).toEqual([]);
    });

    it("leaves its claim to lapse when renewing it fails in the store, spending no attempt", async () => {
      const { logger, entries } = createRecordingLogger("omit");
      const harness = await createReactiveHarness({ registry: orderRegistry, logger });
      const runs = await conflicting(harness);
      afterTheConflict(harness, async () => {
        harness.storage.scheduler.renew = async () => {
          throw new Error("connection reset");
        };
      });

      expect(await harness.worker.runOnce()).toBe(1);

      expect(runs).toHaveBeenCalledTimes(1);
      expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 0 }]);
      expect(await harness.storage.deadLetterStore.count()).toBe(0);
      expect(entries).toEqual([
        {
          level: "error",
          message: "scheduled command could not be settled; its lease will lapse",
          fields: expect.objectContaining({ command: "PlaceOrder", errorName: "Error" }),
        },
      ]);
    });
  });

  it("arms one timer per interval, re-arms after each run and leaves nothing behind on stop", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    const scheduler = harness.storage.scheduler;
    const original = scheduler.nextDueAt.bind(scheduler);
    let release: () => void = () => undefined;
    let claims = 0;
    scheduler.nextDueAt = async (args) => {
      claims += 1;
      if (claims === 2) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return original(args);
    };
    const interval = harness.config.runtime.dispatcher.pollIntervalMs;
    harness.worker.start();
    harness.worker.start();
    expect(harness.clock.pending()).toBe(1);

    await advanceUntilWaiting(harness.clock, interval);
    expect(claims).toBe(1);

    harness.clock.advance(interval);
    await eventually(() => expect(claims).toBe(2));
    expect(harness.clock.pending()).toBe(0);

    const stopping = harness.worker.stop();
    release();
    await stopping;
    expect(harness.clock.pending()).toBe(0);
    harness.clock.advance(interval * 5);
    expect(claims).toBe(2);
  });

  it("claims nothing, writing nothing, while nothing is due", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    sentMessages.length = 0;
    const scheduler = harness.storage.scheduler;
    const claims: Date[] = [];
    const original = scheduler.claimDue.bind(scheduler);
    scheduler.claimDue = async (args) => {
      claims.push(args.now);
      return original(args);
    };
    expect(await harness.worker.runOnce()).toBe(0);
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 60_000 },
    });
    expect(await harness.worker.runOnce()).toBe(0);
    expect(claims).toEqual([]);
    harness.clock.advance(60_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(claims).toEqual([harness.clock.now()]);
    expect(sentMessages).toEqual(["placed o-1 v0"]);
  });

  it("reports a failing run and keeps polling", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: orderRegistry, logger });
    sentMessages.length = 0;
    const scheduler = harness.storage.scheduler;
    const original = scheduler.claimDue.bind(scheduler);
    let failures = 1;
    scheduler.claimDue = async (args) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("scheduler unavailable");
      }
      return original(args);
    };
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { delay: 0 },
    });
    const interval = harness.config.runtime.dispatcher.pollIntervalMs;
    harness.worker.start();
    await advanceUntilWaiting(harness.clock, interval);
    expect(entries).toEqual([
      {
        level: "error",
        message: "scheduled command worker failed",
        fields: { errorName: "Error" },
      },
    ]);
    await advanceUntilWaiting(harness.clock, interval);
    expect(sentMessages).toEqual(["placed o-1 v0"]);
    await harness.worker.stop();
  });

  it("treats a concurrency conflict from the pipeline as transient", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    harness.pipeline.dispatchUnattended = async () => {
      throw new ConcurrencyError({ streamId: "order:o-1", expectedVersion: 0, actualVersion: 1 });
    };
    await harness.storage.scheduler.schedule({
      dedupeKey: "command:x",
      command: { type: "TouchOrder", aggregateId: "o-1", payload: { orderId: "o-1" } },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await harness.worker.runOnce();
    expect((await harness.storage.scheduler.list())[0]?.attempts).toBe(1);
  });

  it("does not record ScheduledCommandFailed for terminal errors on unknown aggregates and polls in the background", async () => {
    const harness = await createReactiveHarness({ registry: orderRegistry });
    harness.pipeline.dispatchUnattended = async () => {
      throw new ValidationError("nope", []);
    };
    await harness.storage.scheduler.schedule({
      dedupeKey: "command:y",
      command: { type: "Unknown", aggregateId: "z", payload: {} },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    harness.worker.start();
    harness.worker.start();
    expect(harness.clock.pending()).toBe(1);
    await advanceUntilWaiting(harness.clock, harness.config.runtime.dispatcher.pollIntervalMs);
    await harness.worker.stop();
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.storage.deadLetterStore.count()).toBe(1);
    expect(await harness.storage.eventStore.lastPosition()).toBe(0);
  });
});

const receivedNotes: unknown[] = [];
let rejectNotes = false;
let closeNotes = false;

const noteRegistry = stamped({
  aggregates: {
    note: {
      events: {
        noteWritten: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ text: notPersonal(z.string()) }),
          evolve: ({ state }: { state: object }) => state,
        },
      },
      commands: {
        writeNote: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                noteId: notPersonal(z.string()),
                text: notPersonal(z.string().transform((text) => `${text}!`)),
              }),
            rejections: () => ({ Closed: "Notes are closed" }),
            handler: ({
              command,
              events,
              reject,
            }: {
              command: { payload: { text: string } };
              events: Record<string, (payload?: unknown) => unknown>;
              reject: RejectFunction<"Closed">;
            }) => {
              receivedNotes.push(command.payload);
              if (closeNotes) return reject("Closed");
              if (rejectNotes) throw new ValidationError("Notes are unreadable", []);
              return [events.noteWritten?.({ text: command.payload.text })];
            },
          },
        },
        pinNote: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ noteId: notPersonal(z.string()), at: z.date() }),
            handler: () => [],
          },
        },
        postponeNote: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ noteId: notPersonal(z.string()), until: z.coerce.date() }),
            handler: ({ command }: { command: { payload: unknown } }) => {
              receivedNotes.push(command.payload);
              return [];
            },
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as const satisfies HandBuiltRegistry);

describe("a pass of the worker", () => {
  it("tells code serving other read models that this code still serves its own, unless paused", async () => {
    let served = 0;
    let paused = false;
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      redactionScrubs: {
        advance: async () => "waiting",
        settle: async () => true,
        serve: async () => {
          served += 1;
          return false;
        },
      },
      paused: () => paused,
    });
    await harness.worker.runOnce();
    await harness.worker.runOnce();
    expect(served).toBe(2);
    paused = true;
    await harness.worker.runOnce();
    expect(served).toBe(2);
  });
});

describe("a pass of the worker's look for a restore", () => {
  it("is told the last pass did something when only a slice of a rebuild after a settling wrote", async () => {
    const looks: (boolean | undefined)[] = [];
    const wrote = [true, false];
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      restores: {
        start: async () => null,
        verify: async () => undefined,
        settled: async () => undefined,
        check: async (_, options) => {
          looks.push(options?.active);
          return null;
        },
        declare: async () => ({ first: true, counted: true }),
        flush: async () => undefined,
        found: async () => 0,
        reached: async () => ({ generation: 0, position: 0 }),
        saw: () => undefined,
      },
      redactionScrubs: {
        advance: async () => "waiting",
        settle: async () => true,
        serve: async () => wrote.shift() ?? false,
      },
    });
    for (let pass = 0; pass < 3; pass += 1) expect(await harness.worker.runOnce()).toBe(0);
    expect(looks).toEqual([false, true, false]);
  });
});

describe("a redaction's scrub", () => {
  it("is handed back, completing nothing, when settling it finds code that came back, and completed once it is settled", async () => {
    const settled = [false, true];
    const harness = await createReactiveHarness({
      registry: orderRegistry,
      redactionScrubs: {
        advance: async () => "ready",
        settle: async () => settled.shift() ?? true,
        serve: async () => false,
      },
    });
    await harness.storage.scheduler.schedule({
      dedupeKey: "redaction:e-1",
      command: {
        type: REDACTION_SCRUB_COMMAND,
        aggregateId: "c-1",
        payload: { personId: "c-1", position: 3, values: [], types: [] },
      },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await harness.worker.runOnce();
    expect(settled).toEqual([true]);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 0 }]);

    harness.clock.advance(harness.config.runtime.dispatcher.pollIntervalMs);
    await harness.worker.runOnce();
    expect(settled).toEqual([]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });
});

describe("scheduled command payload", () => {
  it("is validated once, when the command runs", async () => {
    receivedNotes.length = 0;
    rejectNotes = false;
    const { app, clock } = await createTestApp({ registry: noteRegistry });
    await app.commands.writeNote({ noteId: "n-1", text: "hello" }, { delay: "1m" });

    clock.advance(60_000);
    await app.runUntilIdle();

    expect(receivedNotes).toEqual([{ noteId: "n-1", text: "hello!" }]);
    await app.stop();
  });

  it("is validated once when a dropped command is retried from its dead letter", async () => {
    receivedNotes.length = 0;
    rejectNotes = true;
    const { app, clock } = await createTestApp({ registry: noteRegistry });
    await app.commands.writeNote({ noteId: "n-1", text: "hello" }, { delay: "1m" });
    clock.advance(60_000);
    await app.runUntilIdle();
    const [letter] = await app.deadLetters.list();

    rejectNotes = false;
    receivedNotes.length = 0;
    await app.deadLetters.retry(letter?.id ?? "");

    expect(letter?.payload).toEqual({ noteId: "n-1", text: "hello" });
    expect(receivedNotes).toEqual([{ noteId: "n-1", text: "hello!" }]);
    await app.stop();
  });

  it("changes nothing when the handler rejects it, and is reported by runUntilIdle", async () => {
    receivedNotes.length = 0;
    closeNotes = true;
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock } = await createTestApp({ registry: noteRegistry, logger });
    await app.commands.writeNote({ noteId: "n-1", text: "hello" }, { delay: "1m" });
    clock.advance(60_000);

    const { rejections } = await app.runUntilIdle();

    closeNotes = false;
    const rejection = {
      type: "WriteNote",
      rejected: "Closed",
      message: "Notes are closed",
      aggregateType: "note",
      aggregateId: "n-1",
    };
    expect(rejections).toEqual([rejection]);
    // The log leaves the message out: it may quote personal data.
    const { message: _message, ...logged } = rejection;
    expect(entries).toContainEqual({ level: "info", message: "command rejected", fields: logged });
    expect(await app.deadLetters.list()).toEqual([]);
    expect((await app.runUntilIdle()).rejections).toEqual([]);
    await app.stop();
  });

  it("reaches the handler as it was dispatched, though the caller changes it afterwards", async () => {
    receivedNotes.length = 0;
    rejectNotes = false;
    const { app, clock } = await createTestApp({ registry: noteRegistry });
    const payload = { noteId: "n-1", text: "hello" };
    await app.commands.writeNote(payload, { delay: "1m" });
    payload.text = "changed";

    clock.advance(60_000);
    await app.runUntilIdle();

    expect(receivedNotes).toEqual([{ noteId: "n-1", text: "hello!" }]);
    await app.stop();
  });

  it("carries a date its schema coerces from the JSON it is stored as", async () => {
    receivedNotes.length = 0;
    const { app, clock } = await createTestApp({ registry: noteRegistry });
    const until = new Date("2026-02-01T00:00:00.000Z");
    await app.commands.postponeNote({ noteId: "n-1", until }, { delay: "1m" });

    clock.advance(60_000);
    await app.runUntilIdle();

    expect(receivedNotes).toEqual([{ noteId: "n-1", until }]);
    await app.stop();
  });

  it("rejects at dispatch a field JSON cannot carry, which runs when not delayed", async () => {
    const { app } = await createTestApp({ registry: noteRegistry });
    const at = new Date("2026-02-01T00:00:00.000Z");

    await expect(app.commands.pinNote({ noteId: "n-1", at }, { delay: "1m" })).rejects.toThrow(
      "Invalid payload for scheduled command PinNote",
    );
    await expect(app.commands.pinNote({ noteId: "n-1", at })).resolves.toMatchObject({
      scheduled: false,
    });
    await app.stop();
  });

  it("rejects an invalid payload when the command is scheduled", async () => {
    const harness = await createReactiveHarness({ registry: noteRegistry });

    await expect(
      harness.pipeline.dispatch({
        type: "WriteNote",
        payload: { noteId: "n-1" },
        options: { delay: "1m" },
      }),
    ).rejects.toThrow("Invalid payload for scheduled command WriteNote");
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });
});

describe("a scheduled command stored by other code", () => {
  type Harness = Awaited<ReturnType<typeof createReactiveHarness>>;
  const schedule = (harness: Harness, type: string, payload: unknown, schemaVersion: number) =>
    harness.storage.scheduler.schedule({
      dedupeKey: "command:k-1",
      command: { type, aggregateId: "o-1", payload },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      schemaVersion,
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });

  it("runs one stored under a former name in an older version as the command it became, through its upcasts", async () => {
    paidOrders.length = 0;
    payOrderUpcasts.length = 0;
    const telemetry = installFakeTelemetry();
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry });
    await schedule(harness, "SettleOrder", { orderId: "o-1", total: 5 }, 1);
    expect(await harness.worker.runOnce()).toBe(1);
    telemetry.restore();
    expect(paidOrders).toEqual([{ orderId: "o-1", amount: 5 }]);
    expect(payOrderUpcasts).toEqual([
      { type: "SettleOrder", aggregateId: "o-1", timestamp: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(telemetry.spans.map(({ name }) => name)).toContain("bounda.scheduled PayOrder");
    await schedule(harness, "PayOrder", { orderId: "o-1", amount: 7 }, 2);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(paidOrders).toEqual([
      { orderId: "o-1", amount: 5 },
      { orderId: "o-1", amount: 7 },
    ]);
    expect(payOrderUpcasts).toHaveLength(1);
  });

  it("drops one the schema refuses in its own version, its letter as stored and its failure under the current name", async () => {
    const telemetry = installFakeTelemetry();
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry, logger });
    await schedule(harness, "SettleOrder", { orderId: "o-1", total: "five" }, 1);
    expect(await harness.worker.runOnce()).toBe(1);
    telemetry.restore();
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      {
        kind: "scheduled",
        handler: "SettleOrder",
        eventType: "SettleOrder",
        aggregateType: "order",
        errorCode: "VALIDATION_FAILED",
        payload: { orderId: "o-1", total: "five" },
        schemaVersion: 1,
        scheduledAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    const stream = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(stream.events.map(({ type, payload }) => [type, payload])).toEqual([
      [
        SCHEDULED_COMMAND_FAILED_EVENT,
        expect.objectContaining({ commandType: "PayOrder", errorCode: "VALIDATION_FAILED" }),
      ],
    ]);
    expect(telemetry.counts).toContainEqual(
      expect.objectContaining({
        metric: METRICS.deadLetters,
        attributes: expect.objectContaining({ [ATTRIBUTES.handler]: "PayOrder" }),
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "scheduled command dropped",
        fields: expect.objectContaining({ command: "PayOrder" }),
      }),
    );
  });

  it("waits, spending no attempt and filing no letter, for one in a version past its own or under a name newer code recorded", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: renamedCommandRegistry, logger });
    const waited = async (type: string, schemaVersion: number) => {
      await schedule(harness, type, { orderId: "o-1", amount: 5 }, schemaVersion);
      const at = harness.clock.now().getTime();
      expect(await harness.worker.runOnce()).toBe(1);
      const [entry] = await harness.storage.scheduler.list();
      expect(entry).toMatchObject({ attempts: 0, command: { type }, schemaVersion });
      expect(new Date(entry?.executeAt ?? 0).getTime()).toBe(
        at + harness.config.runtime.dispatcher.backoff.baseDelayMs,
      );
      await harness.storage.scheduler.cancel("command:k-1");
    };
    await waited("PayOrder", 3);
    // Renamed by newer code, or added by it after this code started.
    await harness.storage.eventStore.recordLineage({
      names: [
        {
          kind: "command",
          scope: "",
          name: "ChargeOrder",
          identity: "SettleOrder",
          role: "current",
        },
        {
          kind: "command",
          scope: "",
          name: "ArchiveOrder",
          identity: "ArchiveOrder",
          role: "current",
        },
      ],
    });
    await waited("ChargeOrder", 1);
    await waited("ArchiveOrder", 1);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(entries.map(({ fields }) => fields)).toEqual(
      ["PayOrder", "ChargeOrder", "ArchiveOrder"].map((command) =>
        expect.objectContaining({
          command,
          errorName: "CommandAheadError",
          errorCode: "SCHEMA_AHEAD",
        }),
      ),
    );
    // A name the store never recorded is no command of any code: one removed before it did.
    await schedule(harness, "RefundOrder", { orderId: "o-1" }, 1);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { handler: "RefundOrder", aggregateType: "", errorCode: "NOT_FOUND", errorType: "terminal" },
    ]);
  });

  it("waits, spending no attempt and filing no letter, for a restriction's lift once the person's stream holds an event of newer Bounda code", async () => {
    const adapter = memory();
    const { app, clock } = await createTestApp({ registry: orderRegistry, adapter });
    const storage = await adapter.createStorage();
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        {
          ...pendingEvent({
            aggregateType: BOUNDA_AGGREGATE,
            aggregateId: "c-1",
            version: 1,
            type: PROCESSING_RESTRICTED_EVENT,
            payload: {},
            person: "c-1",
          }),
          metadata: { ...testMetadata, schemaVersion: 99, system: true },
        },
      ],
    });
    await storage.scheduler.schedule({
      dedupeKey: liftRestrictionKey("c-1", "legal-claims", null),
      command: {
        type: LIFT_RESTRICTION_COMMAND,
        aggregateId: "c-1",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          announcement: "a-1",
        } satisfies LiftRestrictionPayload,
      },
      executeAt: clock.now(),
      scheduledAt: clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    const at = clock.now().getTime();
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    const [entry] = await storage.scheduler.list();
    expect(entry).toMatchObject({ attempts: 0, command: { type: LIFT_RESTRICTION_COMMAND } });
    expect(new Date(entry?.executeAt ?? 0).getTime()).toBe(
      at + resolveConfig({ storage: adapter }, [gdpr], null).runtime.dispatcher.backoff.baseDelayMs,
    );
    expect(await storage.deadLetterStore.count()).toBe(0);
    await app.stop();
  });
});

describe("a delayed policy's letter on a retired type's event", () => {
  // The memory adapter, whose storage runs what `afterRead` holds once, after the next read of the
  // marks outside a transaction returns.
  const withAfterRead = () => {
    const hooks: { afterRead?: () => Promise<void> } = {};
    const base = memory();
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        const marksOf: EventStore["marksOf"] = async (args) => {
          const read = await storage.eventStore.marksOf(args);
          const hook = hooks.afterRead;
          delete hooks.afterRead;
          await hook?.();
          return read;
        };
        return {
          ...storage,
          eventStore: new Proxy(storage.eventStore, {
            get: (target, property, receiver) =>
              property === "marksOf" ? marksOf : Reflect.get(target, property, receiver),
          }),
        };
      },
    };
    return { adapter, hooks };
  };

  // A run of a policy the registry no longer holds, on `retiredNote`, due now, which fails for good;
  // the aggregates as a start read the marks, the agent's set sealed last.
  const setUp = async (adapter: Adapter) => {
    const harness = await createReactiveHarness({ registry: retiredNoteRegistry, adapter });
    await harness.storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-1",
          version: 1,
          type: "OrderNoted",
          payload: retiredNote.payload,
        }),
      ],
    });
    const { started, moved } = await retiredNoteMarks(
      harness.storage.eventStore,
      harness.aggregates,
    );
    Object.assign(harness.aggregates, { storedMarks: started.storedMarks });
    await harness.storage.scheduler.schedule({
      dedupeKey: `policy:order.noteReminder:${retiredNote.id}`,
      command: {
        type: DELAYED_POLICY_COMMAND,
        aggregateId: "o-1",
        payload: {
          policy: "order.noteReminder",
          eventId: retiredNote.id,
          eventType: "OrderNoted",
          aggregateType: "order",
          position: retiredNote.position,
        },
      },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: testContext,
    });
    return { harness, moved };
  };

  it("names whom the sets the store holds name when it files it, not those the start read", async () => {
    const { harness, moved } = await setUp(memory());
    await moved();
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { kind: "policy", handler: "order.noteReminder", person: "o-1" },
    ]);
  });

  it("is sealed again for whom they name once a walk of other code caught up alone between its sealing and its commit", async () => {
    const { adapter, hooks } = withAfterRead();
    const { harness, moved } = await setUp(adapter);
    hooks.afterRead = moved;
    const renew = vi.spyOn(harness.storage.scheduler, "renew");
    expect(await harness.worker.runOnce()).toBe(1);
    expect(hooks.afterRead).toBeUndefined();
    // It holds its claim before it files the letter again.
    expect(renew).toHaveBeenCalledTimes(1);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { kind: "policy", handler: "order.noteReminder", person: "o-1" },
    ]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });
});
