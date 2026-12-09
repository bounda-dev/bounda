import { describe, expect, it } from "vitest";
import type { PendingEvent } from "../../adapter/storage/event-store.ts";
import { DEFAULT_BACKOFF_BASE_DELAY_MS } from "../../config/defaults.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { createDeadLetters } from "../dead-letters/dead-letters.ts";
import { createReactiveHarness, type ReactiveHarness } from "../reactive-harness.ts";
import { causedBy } from "../shared/causation.ts";
import { deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import { ATTRIBUTES, METRICS, tracer } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { createRecordingLogger, orderAggregateEntry, unrecordedAccess } from "../test-support.ts";
import { buildPolicies } from "./build-policies.ts";
import { DELAYED_POLICY_COMMAND } from "./delayed.ts";

interface Run {
  readonly key: string;
  readonly total: number;
}

interface HandlerArgs {
  readonly event: { aggregateId: string; payload: { total: number } };
  readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
  readonly idempotencyKey: string;
  readonly mailer: { send: (run: Run) => void };
}

const runs: Run[] = [];
let failures: { readonly left: number; readonly error: () => Error } = {
  left: 0,
  error: () => new Error("network"),
};

// An aggregate with an event of the same name as the order's.
const ledger = {
  events: { orderPlaced: { evolve: ({ state }: { state: object }) => state } },
  commands: {},
  policies: {},
  processes: {},
};

// With `source`, the policy reacts to the ledger's `OrderPlaced` instead of the order's.
const registryWith = (delay: string | number = "1m", source?: "ledger"): Registry =>
  stamped({
    aggregates: {
      order: {
        ...orderAggregateEntry(),
        policies: {
          remindOnOrderPlaced: {
            module: {
              delay: delay as "1m",
              handler: async ({ event, commands, idempotencyKey, mailer }: HandlerArgs) => {
                if (failures.left > 0) {
                  failures = { ...failures, left: failures.left - 1 };
                  throw failures.error();
                }
                mailer.send({ key: idempotencyKey, total: event.payload.total });
                await commands.archiveOrder?.({ orderId: event.aggregateId });
              },
            },
            ...(source === undefined ? {} : { source }),
          },
        },
        ports: {
          ...orderAggregateEntry().ports,
          mailer: { memory: { default: { send: (run: Run) => runs.push(run) } } },
        },
      },
      ...(source === undefined ? {} : { ledger }),
    },
    readModels: {},
  });

type HarnessArgs = Parameters<typeof createReactiveHarness>[0];

const setUp = async (config: HarnessArgs["config"] = {}, logger?: HarnessArgs["logger"]) => {
  runs.length = 0;
  failures = { left: 0, error: () => new Error("network") };
  const harness = await createReactiveHarness({
    registry: registryWith(),
    config,
    ...(logger === undefined ? {} : { logger }),
  });
  await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
  const [placed] = (
    await harness.storage.eventStore.load({ aggregateType: "order", aggregateId: "o-1" })
  ).events;
  return { harness, placed };
};

const orderEvents = async (harness: Awaited<ReturnType<typeof createReactiveHarness>>) =>
  (
    await harness.storage.eventStore.load({ aggregateType: "order", aggregateId: "o-1" })
  ).events.map((event) => event.type);

describe("delayed policies", () => {
  it("run the handler once the delay has passed since the event, with the live arguments", async () => {
    const { harness, placed } = await setUp();
    harness.clock.advance(30_000);
    await harness.dispatcher.runUntilIdle();
    expect(runs).toEqual([]);
    const [entry] = await harness.storage.scheduler.list();
    expect(entry).toMatchObject({
      dedupeKey: `policy:order.remindOnOrderPlaced:${placed?.id}`,
      executeAt: "2026-01-01T00:01:00.000Z",
      command: {
        type: DELAYED_POLICY_COMMAND,
        aggregateId: "o-1",
        payload: {
          policy: "order.remindOnOrderPlaced",
          eventId: placed?.id,
          eventType: "OrderPlaced",
          aggregateType: "order",
          position: placed?.position,
        },
      },
      context: { correlationId: placed?.metadata.correlationId, causationId: placed?.id, depth: 0 },
    });

    harness.clock.advance(29_999);
    expect(await harness.worker.runOnce()).toBe(0);
    harness.clock.advance(1);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(runs).toEqual([
      {
        key: deriveIdempotencyKey({
          kind: "policy",
          handler: "order.remindOnOrderPlaced",
          subject: placed?.id ?? "",
        }),
        total: 10,
      },
    ]);
    expect(await orderEvents(harness)).toEqual(["OrderPlaced", "OrderArchived"]);
    const archived = (
      await harness.storage.eventStore.load({ aggregateType: "order", aggregateId: "o-1" })
    ).events[1];
    expect(archived?.metadata).toMatchObject({
      correlationId: placed?.metadata.correlationId,
      depth: 1,
    });
    expect(await harness.storage.scheduler.list()).toEqual([]);

    await harness.dispatcher.runUntilIdle();
    await harness.worker.runOnce();
    expect(runs).toHaveLength(1);
  });

  it("schedule the run and mark the event together, so a delivery cut short schedules nothing and the next schedules it once", async () => {
    const { harness } = await setUp();
    const transact = harness.storage.transact.bind(harness.storage);
    let crashed = false;
    harness.storage.transact = (work) =>
      transact(async (tx) => {
        const result = await work(tx);
        if (!crashed) {
          crashed = true;
          throw new Error("crash before the commit");
        }
        return result;
      });
    await harness.dispatcher.processOnce().catch(() => undefined);
    expect(crashed).toBe(true);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    harness.clock.advance(harness.config.runtime.policies.timeoutMs * 2 + 1);
    await harness.dispatcher.runUntilIdle();
    expect(await harness.storage.scheduler.list()).toHaveLength(1);
    await harness.worker.runOnce();
    expect(runs).toHaveLength(1);
  });

  it("retry with the aggregate's settings and the same idempotency key", async () => {
    const { harness } = await setUp({
      runtime: {
        overrides: {
          order: { policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "10s" } } },
        },
      },
    });
    failures = { left: 2, error: () => new Error("network") };
    await harness.dispatcher.runUntilIdle();
    harness.clock.advance(60_000);
    await harness.worker.runOnce();
    const [rescheduled] = await harness.storage.scheduler.list();
    expect(rescheduled).toMatchObject({ attempts: 1, executeAt: "2026-01-01T00:01:10.000Z" });
    harness.clock.advance(10_000);
    await harness.worker.runOnce();
    harness.clock.advance(10_000);
    await harness.worker.runOnce();
    expect(runs).toHaveLength(1);
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
  });

  it("dead-letter a run that fails for good as the policy's, which a retry runs again", async () => {
    const telemetry = installFakeTelemetry();
    const { logger, entries } = createRecordingLogger("omit");
    const { harness, placed } = await setUp({}, logger);
    failures = { left: 1, error: () => new ValidationError("mailbox closed", []) };
    await harness.dispatcher.runUntilIdle();
    harness.clock.advance(60_000);
    await harness.worker.runOnce();
    expect(
      telemetry.spans.find((span) => span.name === "bounda.policy order.remindOnOrderPlaced"),
    ).toMatchObject({ attributes: { [ATTRIBUTES.attempt]: 1, [ATTRIBUTES.eventId]: placed?.id } });
    expect(telemetry.counts).toContainEqual({
      metric: METRICS.deadLetters,
      value: 1,
      attributes: {
        [ATTRIBUTES.handlerKind]: "policy",
        [ATTRIBUTES.handler]: "order.remindOnOrderPlaced",
        [ATTRIBUTES.outcome]: "terminal",
      },
    });
    telemetry.restore();
    expect(entries).toContainEqual({
      level: "warn",
      message: "policy dead-lettered",
      fields: {
        policy: "order.remindOnOrderPlaced",
        eventId: placed?.id,
        letterId: "id-3",
        errorName: "ValidationError",
        errorCode: "VALIDATION_FAILED",
        errorType: "terminal",
        attempts: 1,
      },
    });
    expect(await harness.storage.scheduler.list()).toEqual([]);
    const [letter] = await harness.storage.deadLetterStore.list();
    expect(letter).toMatchObject({
      kind: "policy",
      handler: "order.remindOnOrderPlaced",
      eventId: placed?.id,
      eventType: "OrderPlaced",
      aggregateType: "order",
      aggregateId: "o-1",
      errorType: "terminal",
      errorMessage: "mailbox closed",
      errorStack: expect.stringContaining("mailbox closed"),
      attempts: 1,
    });
    expect(await orderEvents(harness)).toEqual(["OrderPlaced"]);

    const deadLetters = createDeadLetters({
      names: { aggregates: { byName: {}, commandLineage: new Map() } },
      tracer,
      recordAccess: unrecordedAccess,
      storage: harness.storage,
      retries: harness.retries,
      processes: harness.processes,
      clock: harness.clock,
      logger: harness.logger,
      errorText: "omit",
    });
    await deadLetters.retry(letter?.id ?? "");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.key).not.toBe(
      deriveIdempotencyKey({
        kind: "policy",
        handler: "order.remindOnOrderPlaced",
        subject: placed?.id ?? "",
      }),
    );
    expect(await orderEvents(harness)).toEqual(["OrderPlaced", "OrderArchived"]);
  });

  it("leave no scheduled command behind when the run fails", async () => {
    const harness = await createReactiveHarness({
      registry: stamped({
        aggregates: {
          order: {
            ...orderAggregateEntry(),
            policies: {
              chaseOnOrderPlaced: {
                module: {
                  delay: "1m",
                  handler: async ({
                    event,
                    commands,
                  }: Pick<HandlerArgs, "event"> & {
                    readonly commands: Record<
                      string,
                      (payload: unknown, options?: object) => Promise<unknown>
                    >;
                  }) => {
                    await commands.payOrder?.(
                      { orderId: event.aggregateId, method: "card" },
                      { delay: "1h" },
                    );
                    throw new ValidationError("card declined", []);
                  },
                },
              },
            },
          },
        },
        readModels: {},
      }),
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.dispatcher.runUntilIdle();
    harness.clock.advance(60_000);
    await harness.worker.runOnce();

    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { handler: "order.chaseOnOrderPlaced", errorType: "terminal" },
    ]);
    expect(
      (await harness.storage.scheduler.list()).map((entry) => entry.command.type),
    ).not.toContain("PayOrder");
  });

  it("run again on the stream as it now is when the commit finds it moved, without spending an attempt", async () => {
    let harness: ReactiveHarness | undefined;
    let attempts = 0;
    const registry: Registry = stamped({
      aggregates: {
        order: {
          ...orderAggregateEntry(),
          policies: {
            payOnOrderPlaced: {
              module: {
                delay: "1m",
                handler: async ({
                  event,
                  commands,
                }: Pick<HandlerArgs, "event"> & {
                  readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
                }) => {
                  attempts += 1;
                  await commands.payOrder?.({ orderId: event.aggregateId, method: "card" });
                  if (attempts === 1) {
                    await harness?.pipeline.dispatch({
                      type: "ArchiveOrder",
                      payload: { orderId: event.aggregateId },
                    });
                  }
                },
              },
            },
          },
        },
      },
      readModels: {},
    });
    harness = await createReactiveHarness({
      registry,
      config: { runtime: { policies: { retry: { strategy: "none" } } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.dispatcher.runUntilIdle();
    harness.clock.advance(60_000);
    await harness.worker.runOnce();

    expect(attempts).toBe(2);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await orderEvents(harness)).toEqual(["OrderPlaced", "OrderArchived", "OrderPaid"]);
  });

  it("dead-letter a run whose policy or event is gone", async () => {
    const { harness, placed } = await setUp();
    const schedule = (policy: string, eventId: string) =>
      harness.storage.scheduler.schedule({
        dedupeKey: `policy:${policy}:${eventId}`,
        command: {
          type: DELAYED_POLICY_COMMAND,
          aggregateId: "o-1",
          payload: {
            policy,
            eventId,
            eventType: "OrderPlaced",
            aggregateType: "order",
            position: placed?.position ?? 0,
          },
        },
        executeAt: harness.clock.now(),
        scheduledAt: harness.clock.now(),
        context: { correlationId: "c", causationId: eventId, depth: 0 },
      });
    await schedule("order.renamedAway", placed?.id ?? "");
    await schedule("order.remindOnOrderPlaced", "not-the-event");
    await harness.storage.scheduler.schedule({
      dedupeKey: "policy:order.remindOnOrderPlaced:beyond-the-head",
      command: {
        type: DELAYED_POLICY_COMMAND,
        aggregateId: "o-1",
        payload: {
          policy: "order.remindOnOrderPlaced",
          eventId: "beyond-the-head",
          eventType: "OrderPlaced",
          aggregateType: "order",
          position: 999,
        },
      },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "beyond-the-head", depth: 0 },
    });
    await harness.worker.runOnce();
    const letters = await harness.storage.deadLetterStore.list();
    expect(
      letters.map((letter) => [letter.handler, letter.errorType, letter.errorMessage]),
    ).toEqual([
      ["order.remindOnOrderPlaced", "terminal", "Event beyond-the-head of order:o-1 not found"],
      ["order.remindOnOrderPlaced", "terminal", "Event not-the-event of order:o-1 not found"],
      ["order.renamedAway", "terminal", 'Policy "order.renamedAway" is no longer in the registry'],
    ]);
    expect(runs).toEqual([]);
  });

  it("drop, warning, a run whose policy now reacts to another aggregate's event of the same name", async () => {
    runs.length = 0;
    const adapter = memory();
    const before = await createReactiveHarness({ registry: registryWith(), adapter });
    await before.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await before.dispatcher.runUntilIdle();
    const { logger, entries } = createRecordingLogger("omit");
    const after = await createReactiveHarness({
      registry: registryWith("1m", "ledger"),
      adapter,
      logger,
    });
    after.clock.advance(60_000);
    expect(await after.worker.runOnce()).toBe(1);
    expect(runs).toEqual([]);
    expect(
      entries.filter(({ message }) => message.startsWith("delayed policy run dropped")),
    ).toMatchObject([
      {
        level: "warn",
        fields: { policy: "order.remindOnOrderPlaced", eventType: "order.OrderPlaced" },
      },
    ]);
    expect(await after.storage.scheduler.list()).toEqual([]);
    expect(await after.storage.deadLetterStore.count()).toBe(0);
  });

  it("defer a run whose event newer code wrote, or whose command meets such an event, by the dispatcher's base delay, counting no attempt, and run it once that code runs", async () => {
    runs.length = 0;
    failures = { left: 0, error: () => new Error("network") };
    const adapter = memory();
    const ports = { order: { notifier: "silent", mailer: "memory" } } as const;
    // Policies retry nothing, so one failure counted would dead-letter the run.
    const config = { runtime: { policies: { retry: { strategy: "none" as const } } } };
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock } = await createTestApp({
      registry: registryWith(),
      adapter,
      ports,
      config,
      logger,
    });
    await app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    const raw = await adapter.createStorage();
    const load = (aggregateId: string) =>
      raw.eventStore.load({ aggregateType: "order", aggregateId });
    const [placed] = (await load("o-1")).events;
    // Newer code, running beside this one, pays that order and places another, each in a shape
    // this code does not read, and schedules the run of the policy on the one it placed.
    const ahead = (
      id: string,
      aggregateId: string,
      version: number,
      type: string,
      payload: object,
    ): PendingEvent => ({
      id,
      aggregateType: "order",
      aggregateId,
      version,
      type,
      payload,
      timestamp: clock.now().toISOString(),
      metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 2, system: false },
      person: null,
    });
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 1,
      events: [ahead("paid-ahead", "o-1", 2, "OrderPaid", { method: "card" })],
    });
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-2",
      expectedVersion: 0,
      events: [ahead("placed-ahead", "o-2", 1, "OrderPlaced", { total: 5 })],
    });
    const [placedAhead] = (await load("o-2")).events;
    if (placed === undefined || placedAhead === undefined) throw new Error("no order placed");
    await raw.scheduler.schedule({
      dedupeKey: `policy:order.remindOnOrderPlaced:${placedAhead.id}`,
      command: {
        type: DELAYED_POLICY_COMMAND,
        aggregateId: "o-2",
        payload: {
          policy: "order.remindOnOrderPlaced",
          eventId: placedAhead.id,
          eventType: "OrderPlaced",
          aggregateType: "order",
          position: placedAhead.position,
        },
      },
      executeAt: new Date(clock.now().getTime() + 60_000),
      scheduledAt: clock.now(),
      context: causedBy(placedAhead),
    });
    const head = await raw.eventStore.lastPosition();
    clock.advance(60_000);
    const due = clock.now().getTime();
    await app.runUntilIdle();

    // The run on this code's order met the payment archiving it, after its handler mailed; the
    // run on the other met its event before its handler. Each waits the dispatcher's first
    // back-off, its attempts untouched, with nothing written and nothing given up.
    expect(runs.map(({ total }) => total)).toEqual([10]);
    const executeAt = new Date(due + DEFAULT_BACKOFF_BASE_DELAY_MS).toISOString();
    const keys = [
      `policy:order.remindOnOrderPlaced:${placed.id}`,
      `policy:order.remindOnOrderPlaced:${placedAhead.id}`,
    ];
    expect(await raw.scheduler.list()).toMatchObject(
      keys.map((dedupeKey) => ({ dedupeKey, attempts: 0, executeAt })),
    );
    expect(await raw.eventStore.lastPosition()).toBe(head);
    expect(await app.deadLetters.list()).toEqual([]);
    for (const dedupeKey of keys) {
      expect(entries).toContainEqual({
        level: "warn",
        message: "scheduled command waits for code that knows what newer code wrote",
        fields: expect.objectContaining({
          command: DELAYED_POLICY_COMMAND,
          dedupeKey,
          executeAt,
          errorName: "SchemaAheadError",
          errorCode: "SCHEMA_AHEAD",
        }),
      });
    }
    await app.stop();

    // The code that reads them runs both.
    const order = registryWith().aggregates.order;
    const newer = {
      ...registryWith(),
      aggregates: {
        order: {
          ...order,
          upcasts: {
            orderPlaced: { upcasts: [(payload: unknown) => payload] },
            orderPaid: { upcasts: [(payload: unknown) => payload] },
          },
        },
      },
    } as unknown as Registry;
    const deployed = await createTestApp({
      registry: newer,
      adapter,
      ports,
      config,
      now: clock.now(),
    });
    deployed.clock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await deployed.app.runUntilIdle();
    expect(runs.map(({ total }) => total).sort((a, b) => a - b)).toEqual([5, 10, 10]);
    for (const aggregateId of ["o-1", "o-2"]) {
      expect((await load(aggregateId)).events.at(-1)?.type).toBe("OrderArchived");
    }
    expect(await raw.scheduler.list()).toEqual([]);
    expect(await deployed.app.deadLetters.list()).toEqual([]);
    await deployed.app.stop();
  });

  it("refuse a delay that is not a duration at boot, naming the policy", () => {
    expect(() =>
      buildPolicies({
        registry: registryWith("a minute"),
        aggregates: buildAggregates({ registry: registryWith("a minute"), ports: {} }),
      }),
    ).toThrow(
      'aggregates.order.policies.remindOnOrderPlaced: delay "a minute" is not a duration such as "30s", "5m" or 60000',
    );
  });
});
