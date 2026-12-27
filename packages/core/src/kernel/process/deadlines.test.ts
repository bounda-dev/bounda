import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_BACKOFF_BASE_DELAY_MS } from "../../config/defaults.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConcurrencyError, ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { asInstant, type Instant } from "../../contracts/instant.ts";
import { memory } from "../../memory/index.ts";
import type { ProcessAfterFunction, ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { createApp } from "../app.ts";
import { createDeadLetters } from "../dead-letters/dead-letters.ts";
import { gdpr } from "../laws/gdpr.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { DEADLINE_WAIT_ROUNDS } from "../scheduler/worker.ts";
import { deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import { tracer } from "../telemetry.ts";
import {
  breakNextCommit,
  choosePorts,
  createRecordingLogger,
  type OrderProcessConfigArgs,
  orderAggregateEntry,
  unrecordedAccess,
} from "../test-support.ts";
import { buildProcesses } from "./build-processes.ts";
import {
  afterFrom,
  deadlineAt,
  deadlineFieldsOf,
  nextDeadline,
  PROCESS_DEADLINE_COMMAND,
  processStateArgs,
  reachedKey,
} from "./deadlines.ts";
import { PROCESS_EVENTS } from "./lifecycle.ts";

interface RemindersState {
  readonly reminders: number;
  readonly nextReminder: Instant | null;
  readonly paymentDeadline: Instant | null;
  readonly paidAt: Instant | null;
}

interface Args {
  readonly state: RemindersState;
  readonly aggregateId: string;
  readonly event: { readonly timestamp: string };
  readonly after: ProcessAfterFunction;
  readonly idempotencyKey: string;
  readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
}

const calls: string[] = [];
const keys: string[] = [];
let placed: "both" | "tie" | "reminders" = "both";
let reminding: "ok" | "keep" | "flaky" | "conflict" | "hold" | "string" = "ok";
let failuresLeft = 0;
let conflictOn = "process:order.reminders:o-1";
let paidFails = false;
let paidKeeps = false;
let paidMoves = false;
let reminderLimit = 3;
let duringReminder: (() => Promise<unknown>) | undefined;

const reset = (): void => {
  calls.length = 0;
  keys.length = 0;
  placed = "both";
  reminding = "ok";
  failuresLeft = 0;
  conflictOn = "process:order.reminders:o-1";
  paidFails = false;
  paidKeeps = false;
  paidMoves = false;
  reminderLimit = 3;
  duringReminder = undefined;
};

const registry: Registry = stamped({
  aggregates: {
    order: {
      ...orderAggregateEntry(),
      processes: {
        reminders: {
          module: {
            config: ({
              events,
            }: OrderProcessConfigArgs<"OrderPlaced" | "OrderPaid" | "OrderArchived">) => ({
              startedBy: [events.order.OrderPlaced],
              completedBy: [events.order.OrderArchived],
              timeout: "40d",
            }),
            state: ({ z, deadline, instant }: ProcessStateArgs) =>
              z.object({
                reminders: z.int().default(0),
                nextReminder: deadline(),
                paymentDeadline: deadline(),
                paidAt: instant(),
              }),
          },
          handlers: {
            order: {
              orderPlaced: {
                handler: ({ after }: Args) => ({
                  nextReminder: after("24h"),
                  paymentDeadline:
                    placed === "both" ? after("72h") : placed === "tie" ? after("24h") : null,
                }),
              },
              orderPaid: {
                handler: ({ event, after }: Args) => {
                  if (paidFails) throw new Error("ledger is down");
                  if (paidKeeps) return undefined;
                  if (paidMoves) return { paymentDeadline: after("24h") };
                  return {
                    paidAt: asInstant(event.timestamp),
                    nextReminder: null,
                    paymentDeadline: null,
                  };
                },
              },
            },
          },
          deadlines: {
            nextReminder: {
              handler: async ({ state, aggregateId, after, commands, idempotencyKey }: Args) => {
                calls.push(`reminder:${state.nextReminder}`);
                keys.push(idempotencyKey);
                await duringReminder?.();
                if (reminding === "string") throw "mailer said no";
                if (reminding === "flaky" && failuresLeft > 0) {
                  failuresLeft -= 1;
                  throw new Error("mailer is down");
                }
                if (reminding === "conflict" && failuresLeft > 0) {
                  failuresLeft -= 1;
                  throw new ConcurrencyError({
                    streamId: conflictOn,
                    expectedVersion: 1,
                    actualVersion: 2,
                  });
                }
                if (reminding === "keep") return undefined;
                await commands.touchOrder?.({ orderId: aggregateId });
                const reminders = state.reminders + 1;
                return {
                  reminders,
                  nextReminder: reminders < reminderLimit ? after("24h") : null,
                };
              },
            },
            paymentDeadline: {
              handler: async ({ state, aggregateId, commands }: Args) => {
                calls.push(`payment:${state.paymentDeadline}`);
                await commands.archiveOrder?.({ orderId: aggregateId });
                return { paymentDeadline: null, nextReminder: null };
              },
            },
            timeout: {
              handler: () => {
                calls.push("timeout");
                return { reminders: -1 };
              },
            },
          },
        },
      },
    },
  },
  readModels: {},
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const t0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (ms: number): string => new Date(t0 + ms).toISOString();
const stream = { aggregateType: "process:order.reminders", aggregateId: "o-1" };

type Harness = Awaited<ReturnType<typeof createReactiveHarness>>;

const setUp = (config: object = {}): Promise<Harness> =>
  createReactiveHarness({ registry, config });

const settle = async (harness: Harness): Promise<void> => {
  for (;;) {
    await harness.dispatcher.runUntilIdle();
    if ((await harness.worker.runOnce()) === 0) return;
  }
};

const lifecycle = async (harness: Harness) =>
  (await harness.storage.eventStore.load(stream)).events;

const reachedOf = async (harness: Harness) =>
  (await lifecycle(harness))
    .filter((event) => event.type === PROCESS_EVENTS.deadlineReached)
    .map((event) => event.payload as { field: string; at: string; state: RemindersState });

describe("deadline helpers", () => {
  it("tells deadline fields from recorded moments and other fields", () => {
    const { deadline, instant } = processStateArgs;
    expect(
      deadlineFieldsOf(z.object({ b: deadline(), a: deadline(), paidAt: instant(), n: z.int() })),
    ).toEqual(["a", "b"]);
    expect(deadlineFieldsOf(z.object({ later: deadline().describe("wrapped") }))).toEqual([]);
    expect(deadlineFieldsOf(z.string())).toEqual([]);
    expect(z.object({ due: deadline(), paidAt: instant() }).parse({})).toEqual({
      due: null,
      paidAt: null,
    });
    expect(() => z.object({ due: deadline() }).parse({ due: "tomorrow" })).toThrow();
    expect(() =>
      z.object({ due: deadline() }).parse({ due: "2026-01-01T00:00:00+02:00" }),
    ).toThrow();
  });

  it("reads a deadline as set only when its field holds a moment", () => {
    expect(deadlineAt({ a: at(DAY) }, "a")).toBe(at(DAY));
    expect(deadlineAt({ a: null }, "a")).toBeNull();
    expect(deadlineAt({}, "a")).toBeNull();
  });

  it("counts after() from its base, in any unit", () => {
    const later = afterFrom("2026-01-01T00:00:00.000Z");
    expect(later("24h")).toBe("2026-01-02T00:00:00.000Z");
    expect(later("90s")).toBe("2026-01-01T00:01:30.000Z");
    expect(later(250)).toBe("2026-01-01T00:00:00.250Z");
    expect(afterFrom("2026-01-01T00:00:00Z")("1d")).toBe("2026-01-02T00:00:00.000Z");
  });

  it("picks the earliest deadline not reached yet, the field name breaking a tie", () => {
    const state = { a: "2026-01-02T00:00:00.000Z", b: "2026-01-02T00:00:00Z", c: null, other: 1 };
    expect(
      nextDeadline({ fields: ["b", "a", "c"], state, timeoutAt: null, reached: new Set() }),
    ).toEqual({ field: "a", at: "2026-01-02T00:00:00.000Z" });
    expect(
      nextDeadline({
        fields: ["a", "b"],
        state,
        timeoutAt: "2026-01-01T12:00:00.000Z",
        reached: new Set(),
      }),
    ).toEqual({ field: "timeout", at: "2026-01-01T12:00:00.000Z" });
    const reached = new Set([reachedKey({ field: "a", at: "2026-01-02T00:00:00Z" })]);
    expect(nextDeadline({ fields: ["a", "b"], state, timeoutAt: null, reached })).toEqual({
      field: "b",
      at: "2026-01-02T00:00:00Z",
    });
    expect(nextDeadline({ fields: [], state: {}, timeoutAt: null, reached })).toBeNull();
  });

  it("turns dates and UTC strings into instants and refuses anything else", () => {
    expect(asInstant(new Date(t0))).toBe("2026-01-01T00:00:00.000Z");
    expect(asInstant("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00Z");
    expect(() => asInstant("2026-01-01")).toThrow(
      expect.objectContaining({
        message: 'Invalid instant: "2026-01-01"',
        issues: [
          {
            path: [],
            message: "Expected an ISO 8601 date and time in UTC, such as 2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(() => asInstant(new Date(Number.NaN))).toThrow(ValidationError);
  });
});

describe("process deadlines at boot", () => {
  const config = resolveConfig(
    {
      storage: memory(),
      ports: { order: { notifier: "memory" } },
    },
    [gdpr],
    null,
  );
  const processesOf = (registry: Registry, resolved: ResolvedConfig) =>
    buildProcesses({
      registry,
      aggregates: buildAggregates({
        registry,
        ports: choosePorts(registry, resolved),
      }),
      config: resolved,
    });
  const withProcess = (process: Registry["aggregates"][string]["processes"][string]): Registry =>
    stamped({
      aggregates: { order: { ...orderAggregateEntry(), processes: { reminders: process } } },
      readModels: {},
    });
  const module = {
    config: () => ({ startedBy: ["order.OrderPlaced"] }),
    state: ({ z, deadline }: ProcessStateArgs) => z.object({ nextReminder: deadline() }),
  };

  it("compiles the deadline fields and their handlers, timeout included", () => {
    const [process] = processesOf(registry, config).all;
    expect(process?.deadlineFields).toEqual(["nextReminder", "paymentDeadline"]);
    expect(Object.keys(process?.deadlineHandlers ?? {}).sort()).toEqual([
      "nextReminder",
      "paymentDeadline",
      "timeout",
    ]);
  });

  it("names the file a deadline lacks, and the field a handler has no deadline for", () => {
    expect(() => processesOf(withProcess({ module, handlers: {} }), config)).toThrow(
      'aggregates.order.processes.reminders: the deadline "nextReminder" has no handler; add at-next-reminder.ts to the process',
    );
    expect(() =>
      processesOf(
        withProcess({
          module,
          handlers: {},
          deadlines: {
            nextReminder: { handler: () => undefined },
            paidAt: { handler: () => undefined },
          },
        }),
        config,
      ),
    ).toThrow(
      'aggregates.order.processes.reminders: at-paid-at.ts handles "paidAt", which the state does not declare with deadline(); a deadline() wrapped in .describe(), .optional() or the like no longer counts',
    );
  });

  it("keeps the name timeout for config.timeout", () => {
    expect(() =>
      processesOf(
        withProcess({
          module: {
            config: module.config,
            state: ({ z, deadline }: ProcessStateArgs) => z.object({ timeout: deadline() }),
          },
          handlers: {},
          deadlines: { timeout: { handler: () => undefined } },
        }),
        config,
      ),
    ).toThrow('the deadline "timeout" is reserved for config.timeout');
  });
});

describe("process deadlines", () => {
  it("are scheduled, moved and cancelled through the state, and none runs once the process ends", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    const [, placedStep] = await lifecycle(harness);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      {
        dedupeKey: "process-deadline:order.reminders:o-1",
        executeAt: at(DAY),
        command: { payload: { field: "nextReminder", at: at(DAY) } },
        context: { causationId: placedStep?.id, depth: 0 },
      },
    ]);
    await harness.processes.handleDeadline({
      payload: {
        process: "order.reminders",
        aggregateId: "o-1",
        field: "nextReminder",
        at: at(DAY),
      },
    });
    expect(calls).toEqual([]);

    harness.clock.advance(DAY);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect(await reachedOf(harness)).toEqual([
      {
        field: "nextReminder",
        at: at(DAY),
        state: {
          reminders: 1,
          nextReminder: at(2 * DAY),
          paymentDeadline: at(3 * DAY),
          paidAt: null,
        },
      },
    ]);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ executeAt: at(2 * DAY) }]);

    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    await settle(harness);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(40 * DAY), command: { payload: { field: "timeout" } } },
    ]);

    await harness.pipeline.dispatch({ type: "ArchiveOrder", payload: { orderId: "o-1" } });
    await settle(harness);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    harness.clock.advance(100 * DAY);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.completed);
  });

  it("are caused by the lifecycle event whose step set them, not by a later one that kept them", async () => {
    reset();
    paidKeeps = true;
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    const [, placedStep] = await lifecycle(harness);

    harness.clock.advance(DAY);
    await settle(harness);
    const first = (await lifecycle(harness)).at(-1);
    expect(first).toMatchObject({
      type: PROCESS_EVENTS.deadlineReached,
      metadata: { causationId: placedStep?.id },
    });

    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    await settle(harness);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.handled);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { context: { causationId: first?.id } },
    ]);

    harness.clock.advance(2 * DAY);
    await settle(harness);
    const reached = (await lifecycle(harness)).filter(
      (event) => event.type === PROCESS_EVENTS.deadlineReached,
    );
    expect(reached.map((event) => [event.payload, event.metadata.causationId])).toEqual([
      [expect.objectContaining({ field: "nextReminder", at: at(DAY) }), placedStep?.id],
      [expect.objectContaining({ field: "nextReminder", at: at(2 * DAY) }), first?.id],
      [expect.objectContaining({ field: "nextReminder", at: at(3 * DAY) }), reached[1]?.id],
      [expect.objectContaining({ field: "paymentDeadline", at: at(3 * DAY) }), placedStep?.id],
    ]);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events.at(-1)).toMatchObject({
      type: "OrderArchived",
      metadata: { causationId: reached[3]?.id },
    });
  });

  it("run under the correlation of the request whose step set them", async () => {
    reset();
    paidMoves = true;
    const harness = await setUp();
    await harness.pipeline.dispatch({
      type: "PlaceOrder",
      payload: { orderId: "o-1", total: 10 },
      options: { correlationId: "placing" },
    });
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
      options: { correlationId: "paying" },
    });
    await settle(harness);
    const [, placedStep, paidStep] = await lifecycle(harness);
    expect(paidStep?.metadata.correlationId).toBe("paying");

    harness.clock.advance(DAY);
    await settle(harness);
    const reached = (await lifecycle(harness)).filter(
      (event) => event.type === PROCESS_EVENTS.deadlineReached,
    );
    expect(
      reached.map((event) => [
        (event.payload as { field: string }).field,
        event.metadata.correlationId,
        event.metadata.causationId,
      ]),
    ).toEqual([
      ["nextReminder", "placing", placedStep?.id],
      ["paymentDeadline", "paying", paidStep?.id],
    ]);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events.at(-1)).toMatchObject({
      type: "OrderArchived",
      metadata: { correlationId: "paying", causationId: reached[1]?.id },
    });
  });

  it("reach each deadline once per moment, earliest first, the field name breaking a tie", async () => {
    reset();
    placed = "tie";
    reminderLimit = 1;
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, `payment:${at(DAY)}`]);
    expect((await reachedOf(harness)).map(({ field, at }) => `${field}@${at}`)).toEqual([
      `nextReminder@${at(DAY)}`,
      `paymentDeadline@${at(DAY)}`,
    ]);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.completed);
  });

  it("count after() from what triggered them, so a chain catches up in order after an outage", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    harness.clock.advance(2 * DAY + HOUR);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, `reminder:${at(2 * DAY)}`]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(3 * DAY), command: { payload: { field: "nextReminder" } } },
    ]);
    harness.clock.advance(DAY);
    await settle(harness);
    expect(calls).toEqual([
      `reminder:${at(DAY)}`,
      `reminder:${at(2 * DAY)}`,
      `reminder:${at(3 * DAY)}`,
      `payment:${at(3 * DAY)}`,
    ]);
  });

  it("fail for good when a handler leaves its deadline at the moment that came due, and retry with a new key", async () => {
    reset();
    reminding = "keep";
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect((await lifecycle(harness)).map((event) => event.type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
    ]);
    expect((await lifecycle(harness)).at(-1)?.payload).toMatchObject({
      deadline: "nextReminder",
      at: at(DAY),
      errorName: "ValidationError",
      errorCode: "VALIDATION_FAILED",
    });
    expect(await harness.storage.scheduler.list()).toEqual([]);
    await expect(
      harness.processes.retryDeadline({
        payload: { process: "order.reminders", aggregateId: "o-1" },
        context: { correlationId: "c", causationId: "c", depth: 0 },
        retryId: "r",
      }),
    ).rejects.toMatchObject({
      issues: [
        { path: ["nextReminder"], message: "Set it to null, or to another moment with after()" },
      ],
    });
    const [letter] = await harness.storage.deadLetterStore.list();
    expect(letter).toMatchObject({
      kind: "process",
      eventId: "deadline:nextReminder",
      errorType: "terminal",
      errorMessage:
        'Process order.reminders left the deadline "nextReminder" at the moment that came due',
    });

    reminding = "ok";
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
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBe(
      deriveIdempotencyKey({
        kind: "process",
        handler: "order.reminders",
        subject: `o-1:deadline:nextReminder:${at(DAY)}`,
      }),
    );
    expect(new Set(keys).size).toBe(3);
    expect((await lifecycle(harness)).slice(-2).map((event) => event.type)).toEqual([
      PROCESS_EVENTS.deadlineReached,
      PROCESS_EVENTS.resumed,
    ]);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ executeAt: at(2 * DAY) }]);
  });

  it("commit a deadline's step with the release of its entry, or neither", async () => {
    reset();
    const harness = await setUp({
      runtime: { processes: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "1s" } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    const crash = breakNextCommit(harness.storage);
    expect(await harness.worker.runOnce()).toBe(1);

    expect(crash.broke()).toBe(true);
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect((await lifecycle(harness)).map((event) => event.type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
    ]);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 1 }]);

    harness.clock.advance(1_000);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, `reminder:${at(DAY)}`]);
    expect(await reachedOf(harness)).toMatchObject([{ at: at(DAY) }]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { attempts: 0, executeAt: at(2 * DAY) },
    ]);
  });

  it("retry with back-off without moving the deadline or its key", async () => {
    reset();
    reminding = "flaky";
    failuresLeft = 2;
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect(await harness.storage.scheduler.list()).toMatchObject([{ attempts: 1 }]);
    harness.clock.advance(HOUR);
    await settle(harness);
    await settle(harness);
    harness.clock.advance(HOUR);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, `reminder:${at(DAY)}`, `reminder:${at(DAY)}`]);
    expect(new Set(keys).size).toBe(1);
    expect(await reachedOf(harness)).toMatchObject([
      { at: at(DAY), state: { nextReminder: at(2 * DAY) } },
    ]);
  });

  it("keep backing off when an event reaches the instance during a retry", async () => {
    reset();
    reminding = "flaky";
    failuresLeft = 99;
    const harness = await setUp({
      runtime: {
        processes: {
          retry: { strategy: "fixed", maxAttempts: 3, baseDelay: HOUR, maxDelay: HOUR },
        },
      },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(DAY + HOUR), attempts: 1 },
    ]);
    paidKeeps = true;
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    for (let pass = 0; pass < 5; pass += 1) {
      await harness.dispatcher.processOnce();
      await harness.worker.runOnce();
    }
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(DAY + HOUR), attempts: 1 },
    ]);
    expect(calls).toHaveLength(1);
    harness.clock.advance(HOUR);
    for (let pass = 0; pass < DEADLINE_WAIT_ROUNDS + 2; pass += 1) {
      await harness.dispatcher.processOnce();
      await harness.worker.runOnce();
    }
    expect(calls).toHaveLength(2);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(DAY + 2 * HOUR), attempts: 2 },
    ]);
  });

  it("keep the entry when recording that a deadline gave up fails, and give up again later", async () => {
    reset();
    reminding = "flaky";
    failuresLeft = 99;
    const harness = await setUp({ runtime: { processes: { retry: { strategy: "none" } } } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    const failDeadline = harness.processes.failDeadline;
    Object.assign(harness.processes, {
      failDeadline: async () => {
        throw new Error("event store is down");
      },
    });
    expect(await harness.worker.runOnce()).toBe(1);
    Object.assign(harness.processes, { failDeadline });
    expect(await harness.storage.scheduler.list()).toHaveLength(1);
    harness.clock.advance(harness.worker.leaseMs + 1);
    await settle(harness);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.failed);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: "deadline:nextReminder" },
    ]);
  });

  it("dead-letter a deadline whose retries run out and fail the process", async () => {
    reset();
    reminding = "flaky";
    failuresLeft = 99;
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry,
      logger,
      config: {
        runtime: {
          overrides: {
            order: {
              processes: { retry: { strategy: "fixed", maxAttempts: 2, baseDelay: 1_000 } },
            },
          },
        },
      },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    harness.clock.advance(1_000);
    await settle(harness);
    expect(calls).toHaveLength(2);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.failed);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: "deadline:nextReminder", errorType: "retriable_exhausted", attempts: 2 },
    ]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(entries.filter((entry) => entry.level === "warn").map((entry) => entry.message)).toEqual(
      ["scheduled command failed; rescheduled", "process dead-lettered"],
    );
    expect(entries).toContainEqual({
      level: "warn",
      message: "process dead-lettered",
      fields: {
        process: "order.reminders",
        eventId: "deadline:nextReminder",
        letterId: expect.any(String),
        errorName: "Error",
        errorType: "retriable_exhausted",
        attempts: 2,
      },
    });
  });

  it.each([
    ["its step", "ok"],
    ["its give-up", "flaky"],
  ] as const)("write nothing of %s once another instance took the entry over", async (_, mode) => {
    reset();
    reminding = mode;
    failuresLeft = 99;
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({
      registry,
      logger,
      config: { runtime: { processes: { retry: { strategy: "none" } } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    duringReminder = () =>
      harness.storage.scheduler.claimDue({
        now: new Date(harness.clock.now().getTime() + harness.worker.leaseMs + 1),
        limit: 10,
        leaseMs: harness.worker.leaseMs,
      });

    expect(await harness.worker.runOnce()).toBe(1);

    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect((await lifecycle(harness)).map((event) => event.type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
    ]);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { attempts: 1, executeAt: at(DAY) },
    ]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command no longer holds its claim; this run wrote nothing",
      fields: {
        command: "bounda.ProcessDeadline",
        dedupeKey: "process-deadline:order.reminders:o-1",
      },
    });
  });

  it("go back to the schedule without counting an attempt when the instance moved", async () => {
    reset();
    reminding = "conflict";
    failuresLeft = 1;
    const harness = await setUp({
      runtime: { processes: { retry: { strategy: "none" } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(DAY), attempts: 0 },
    ]);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, `reminder:${at(DAY)}`]);
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
  });

  it("fail the deadline whose handler threw something that is not an Error", async () => {
    reset();
    reminding = "string";
    const harness = await setUp({ runtime: { processes: { retry: { strategy: "none" } } } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect((await lifecycle(harness)).at(-1)).toMatchObject({
      type: PROCESS_EVENTS.failed,
      payload: { deadline: "nextReminder", errorName: "Error" },
    });
    expect((await lifecycle(harness)).at(-1)?.payload).not.toHaveProperty("errorCode");
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: "deadline:nextReminder", errorMessage: "mailer said no" },
    ]);
  });

  it("fail no process that ended while its deadline was failing", async () => {
    reset();
    reminding = "flaky";
    failuresLeft = 99;
    const harness = await setUp({ runtime: { processes: { retry: { strategy: "none" } } } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    const handleDeadline = harness.processes.handleDeadline;
    Object.assign(harness.processes, {
      handleDeadline: async (args: Parameters<typeof handleDeadline>[0]) => {
        try {
          await handleDeadline(args);
        } finally {
          await harness.pipeline.dispatch({ type: "ArchiveOrder", payload: { orderId: "o-1" } });
          await harness.dispatcher.runUntilIdle();
        }
      },
    });
    await harness.worker.runOnce();
    Object.assign(harness.processes, { handleDeadline });
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.completed);
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("count a conflict another stream met as an ordinary failure", async () => {
    reset();
    reminding = "conflict";
    failuresLeft = 99;
    conflictOn = "order:o-1";
    const harness = await setUp({
      runtime: { processes: { retry: { strategy: "none" } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: "deadline:nextReminder", errorType: "retriable_exhausted" },
    ]);
    expect((await lifecycle(harness)).at(-1)?.type).toBe(PROCESS_EVENTS.failed);
  });

  it("dead-letter a deadline whose step keeps failing outside its handler, and stop running it", async () => {
    reset();
    const harness = await setUp({
      runtime: { processes: { retry: { strategy: "none" } } },
    });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    let refuse = false;
    duringReminder = async () => {
      refuse = true;
    };
    const transact = harness.storage.transact.bind(harness.storage);
    harness.storage.transact = (work) =>
      transact(async (tx) => {
        const result = await work(tx);
        if (refuse) {
          refuse = false;
          throw new Error("store refused the batch");
        }
        return result;
      });
    harness.clock.advance(DAY);
    for (let round = 0; round < 5; round += 1) {
      await harness.dispatcher.runUntilIdle();
      await harness.worker.runOnce();
    }
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      {
        eventId: "deadline:nextReminder",
        errorType: "retriable_exhausted",
        errorMessage: "store refused the batch",
      },
    ]);
    expect((await lifecycle(harness)).at(-1)).toMatchObject({
      type: PROCESS_EVENTS.failed,
      payload: { deadline: "nextReminder", at: at(DAY) },
    });
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("wait for the process runner to handle the events stored before them", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    expect(await harness.worker.runOnce()).toBe(1);
    expect(harness.worker.waitingDeadlines()).toBe(1);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { executeAt: at(DAY), attempts: 0 },
    ]);
    await settle(harness);
    expect(calls).toEqual([]);
    expect(harness.worker.waitingDeadlines()).toBe(0);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { command: { payload: { field: "timeout" } } },
    ]);
  });

  it("run anyway once the wait runs out", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    await harness.pipeline.dispatch({ type: "TouchOrder", payload: { orderId: "o-1" } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-2", total: 10 } });
    for (let round = 0; round < DEADLINE_WAIT_ROUNDS; round += 1) await harness.worker.runOnce();
    expect(calls).toEqual([]);
    await harness.worker.runOnce();
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect(harness.worker.waitingDeadlines()).toBe(0);
  });

  it("end the process as timed out at config.timeout, keeping the state the handler returned", async () => {
    reset();
    placed = "reminders";
    reminderLimit = 1;
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    harness.clock.advance(40 * DAY);
    await settle(harness);
    expect(calls).toEqual([`reminder:${at(DAY)}`, "timeout"]);
    const events = await lifecycle(harness);
    expect(events.at(-1)).toMatchObject({
      type: PROCESS_EVENTS.timedOut,
      payload: {
        state: { reminders: -1, nextReminder: null, paymentDeadline: null, paidAt: null },
      },
      metadata: { causationId: events[0]?.id },
    });
    expect(await harness.storage.scheduler.list()).toEqual([]);
  });

  it("write the entry with the state the step decided on when the instance moved under it", async () => {
    reset();
    const harness = await setUp();
    const schedule = harness.storage.scheduler.schedule;
    let raced = false;
    harness.storage.scheduler.schedule = async (args) => {
      if (raced) return schedule(args);
      raced = true;
      const { events } = await harness.storage.eventStore.load(stream);
      await harness.storage.eventStore.append({
        ...stream,
        expectedVersion: events.length,
        events: [
          {
            id: "concurrent",
            ...stream,
            version: events.length + 1,
            type: PROCESS_EVENTS.handled,
            payload: {
              state: { reminders: 0, nextReminder: at(HOUR), paymentDeadline: null, paidAt: null },
            },
            timestamp: at(0),
            metadata: {
              correlationId: "c",
              causationId: "c",
              depth: 0,
              schemaVersion: 1,
              system: true,
            },
            person: null,
          },
        ],
      });
      return schedule(args);
    };
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.dispatcher.runUntilIdle();
    expect(raced).toBe(true);
    const events = await lifecycle(harness);
    expect(events.map((event) => event.type)).toEqual([
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
    ]);
    expect(events.at(-1)?.payload).toMatchObject({ state: { nextReminder: at(DAY) } });
    expect(await harness.storage.scheduler.list()).toMatchObject([{ executeAt: at(DAY) }]);
  });

  it("run scheduled commands at once beside deadlines that wait, and forget a wait whose entry moved", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
      options: { delay: "24h" },
    });
    await harness.pipeline.dispatch({ type: "TouchOrder", payload: { orderId: "o-1" } });
    harness.clock.advance(DAY);
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-2", total: 10 } });
    expect(await harness.worker.runOnce()).toBe(2);
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events.map((event) => event.type)).toContain("OrderPaid");
    expect(calls).toEqual([]);
    expect(harness.worker.waitingDeadlines()).toBe(1);

    await harness.dispatcher.runUntilIdle();
    await harness.pipeline.dispatch({
      type: "TouchOrder",
      payload: { orderId: "o-2" },
      options: { delay: "1s" },
    });
    harness.clock.advance(1_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(harness.worker.waitingDeadlines()).toBe(0);
    expect(calls).toEqual([]);
  });

  it("hold deadlines a round when their readiness cannot be read, run the commands beside them, then fail the round", async () => {
    reset();
    const harness = await setUp();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
      options: { delay: "24h" },
    });
    harness.clock.advance(DAY);
    const get = harness.storage.checkpointStore.get;
    harness.storage.checkpointStore.get = async () => {
      harness.storage.checkpointStore.get = get;
      throw new Error("checkpoint unreadable");
    };
    await expect(harness.worker.runOnce()).rejects.toEqual(new Error("checkpoint unreadable"));
    const order = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(order.events.map((event) => event.type)).toContain("OrderPaid");
    expect(calls).toEqual([]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { command: { payload: { field: "nextReminder" } }, executeAt: at(DAY), attempts: 0 },
    ]);
  });

  it("end the process as timed out with its state when there is no at-timeout.ts", async () => {
    const quiet: Registry = stamped({
      aggregates: {
        order: {
          ...orderAggregateEntry(),
          processes: {
            quiet: {
              module: {
                config: () => ({ startedBy: ["order.OrderPlaced"], timeout: "1h" }),
                state: ({ z }: ProcessStateArgs) => z.object({ step: z.int().default(3) }),
              },
              handlers: {},
            },
          },
        },
      },
      readModels: {},
    });
    const harness = await createReactiveHarness({ registry: quiet });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    harness.clock.advance(HOUR);
    await settle(harness);
    const { events } = await harness.storage.eventStore.load({
      aggregateType: "process:order.quiet",
      aggregateId: "o-1",
    });
    expect(events.at(-1)).toMatchObject({
      type: PROCESS_EVENTS.timedOut,
      payload: { state: { step: 3 } },
    });
  });

  it("keep a daily chain going for a month past maxChainDepth", async () => {
    reset();
    placed = "reminders";
    reminderLimit = 30;
    const harness = await setUp({ runtime: { policies: { maxChainDepth: 2 } } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    for (let day = 0; day < 30; day += 1) {
      harness.clock.advance(DAY);
      await settle(harness);
    }
    expect(calls).toHaveLength(30);
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
    const reached = await reachedOf(harness);
    expect(reached.at(-1)).toMatchObject({
      at: at(30 * DAY),
      state: { reminders: 30, nextReminder: null },
    });
  });
});

describe("deadline entries under races and partial failures", () => {
  interface StepsState {
    readonly first: Instant | null;
    readonly second: Instant | null;
  }
  interface StepsArgs {
    readonly state: StepsState;
    readonly after: ProcessAfterFunction;
  }
  const steps: string[] = [];
  let secondFails = false;
  const stepsRegistry: Registry = stamped({
    aggregates: {
      order: {
        ...orderAggregateEntry(),
        processes: {
          steps: {
            module: {
              config: ({ events }: OrderProcessConfigArgs<"OrderPlaced" | "OrderPaid">) => ({
                startedBy: [events.order.OrderPlaced],
                timeout: "40d",
              }),
              state: ({ z, deadline }: ProcessStateArgs) =>
                z.object({ first: deadline(), second: deadline() }),
            },
            handlers: {
              order: {
                orderPlaced: {
                  handler: ({ state, after: later }: StepsArgs) => ({
                    ...state,
                    second: later("24h"),
                  }),
                },
                orderPaid: {
                  handler: ({ state, after: later }: StepsArgs) => ({
                    ...state,
                    first: later("0s"),
                  }),
                },
              },
            },
            deadlines: {
              first: {
                handler: ({ state, after: later }: StepsArgs) => {
                  steps.push("first");
                  return { ...state, first: null, second: later("0s") };
                },
              },
              second: {
                handler: ({ state }: StepsArgs) => {
                  steps.push("second");
                  if (secondFails) throw new ValidationError("second refuses", []);
                  return { ...state, second: null };
                },
              },
              timeout: {
                handler: ({ state }: StepsArgs) => {
                  steps.push("timeout");
                  return state;
                },
              },
            },
          },
        },
      },
    },
    readModels: {},
  });
  const stepsStream = { aggregateType: "process:order.steps", aggregateId: "o-1" };
  const setUpSteps = async () => {
    steps.length = 0;
    secondFails = false;
    const { logger, entries } = createRecordingLogger("omit");
    const harness = await createReactiveHarness({ registry: stepsRegistry, logger });
    return { harness, entries };
  };

  it("keep the entry when the deadline that ran was not the one claimed", async () => {
    const { harness } = await setUpSteps();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    const handleDeadline = harness.processes.handleDeadline;
    const claimed: unknown[] = [];
    Object.assign(harness.processes, {
      handleDeadline: async (args: Parameters<typeof handleDeadline>[0]) => {
        claimed.push((await harness.storage.scheduler.list())[0]?.command.payload);
        await harness.pipeline.dispatch({
          type: "PayOrder",
          payload: { orderId: "o-1", method: "card" },
        });
        await harness.dispatcher.runUntilIdle();
        await handleDeadline(args);
      },
    });
    expect(await harness.worker.runOnce()).toBe(1);
    Object.assign(harness.processes, { handleDeadline });
    expect(claimed).toMatchObject([{ field: "second" }]);
    expect(steps).toEqual(["first"]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { command: { payload: { field: "second" } } },
    ]);
    await settle(harness);
    expect(steps).toEqual(["first", "second"]);
    harness.clock.advance(40 * DAY);
    await settle(harness);
    expect(steps).toEqual(["first", "second", "timeout"]);
  });

  it("fail the deadline that threw, even when the entry names one already reached, running again what a store blip rolled back", async () => {
    const { harness } = await setUpSteps();
    secondFails = true;
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.pipeline.dispatch({
      type: "PayOrder",
      payload: { orderId: "o-1", method: "card" },
    });
    await harness.dispatcher.runUntilIdle();
    const schedule = harness.storage.scheduler.schedule;
    let blip = true;
    harness.storage.scheduler.schedule = async (args) => {
      if (blip && (args.command.payload as { field: string }).field === "second") {
        blip = false;
        throw new Error("database blip");
      }
      return schedule(args);
    };
    await harness.worker.runOnce();
    expect(steps).toEqual(["first"]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { attempts: 1, command: { payload: { field: "first" } } },
    ]);
    harness.clock.advance(HOUR);
    await settle(harness);
    expect(steps).toEqual(["first", "first", "second"]);
    const { events } = await harness.storage.eventStore.load(stepsStream);
    expect(events.at(-1)).toMatchObject({
      type: PROCESS_EVENTS.failed,
      payload: { deadline: "second", errorName: "ValidationError" },
    });
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: "deadline:second", errorType: "terminal" },
    ]);
  });

  it("fail no process for an error outside a deadline handler, and write the entry again", async () => {
    const { harness, entries } = await setUpSteps();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await settle(harness);
    await harness.storage.scheduler.cancel("process-deadline:order.steps:o-1");
    await harness.processes.failDeadline({
      payload: { process: "order.steps", aggregateId: "o-1" },
      error: new Error("database blip"),
      attempts: 3,
      errorType: "retriable_exhausted",
      settle: async () => undefined,
    });
    const { events } = await harness.storage.eventStore.load(stepsStream);
    expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.handled);
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
    expect(await harness.storage.scheduler.list()).toMatchObject([
      { command: { payload: { field: "second" } } },
    ]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "process deadline gave up without failing the process",
      fields: {
        process: "order.steps",
        aggregateId: "o-1",
        status: "started",
        thrownBy: null,
        errorName: "Error",
      },
    });
  });

  // A process no name of the registry refers to does not start; one the app retired is kept as a
  // name its instances' entries still come due under.
  it("drop the entries of a retired process when they come due, warning of each", async () => {
    const { logger, entries } = createRecordingLogger("omit");
    const order = stepsRegistry.aggregates.order as Registry["aggregates"][string];
    const harness = await createReactiveHarness({
      registry: stamped({
        ...stepsRegistry,
        aggregates: { order: { ...order, retiredProcesses: { gone: { retired: true } } } },
      }),
      logger,
    });
    const entry = {
      command: {
        type: "bounda.ProcessDeadline",
        aggregateId: "o-1",
        payload: { process: "order.gone", aggregateId: "o-1", field: "x", at: at(0) },
      },
      executeAt: new Date(t0),
      scheduledAt: new Date(t0),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    };
    await harness.storage.scheduler.schedule({
      ...entry,
      dedupeKey: "process-deadline:order.gone:o-1",
    });
    const second = {
      ...entry,
      dedupeKey: "process-deadline:order.gone:o-2",
      command: {
        ...entry.command,
        aggregateId: "o-2",
        payload: { ...entry.command.payload, aggregateId: "o-2" },
      },
    };
    await harness.storage.scheduler.schedule(second);
    expect(await harness.worker.runOnce()).toBe(2);
    const cancelled = (aggregateId: string) => ({
      level: "warn",
      message: "a deadline of a retired process came due and was cancelled",
      fields: { process: "order.gone", aggregateId },
    });
    expect(entries).toEqual([cancelled("o-1"), cancelled("o-2")]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    await harness.storage.scheduler.schedule(second);
    let settles = 0;
    await harness.processes.failDeadline({
      payload: { process: "order.gone", aggregateId: "o-2" },
      error: new Error("x"),
      attempts: 1,
      errorType: "terminal",
      settle: async () => {
        settles += 1;
      },
    });
    expect(settles).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(entries.at(-1)).toEqual(cancelled("o-2"));
    expect(
      harness.processes.lostRace(
        { process: "order.gone", aggregateId: "o-1" },
        new ConcurrencyError({
          streamId: "process:order.gone:o-1",
          expectedVersion: 1,
          actualVersion: 2,
        }),
      ),
    ).toBe(false);
    expect(harness.processes.retryOf("order.gone")).toEqual(harness.config.runtime.processes.retry);
  });

  it("settle each entry of a round on its own when one cannot be settled", async () => {
    const { harness, entries } = await setUpSteps();
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-1", total: 10 } });
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-2", total: 10 } });
    await settle(harness);
    harness.clock.advance(DAY);
    const load = harness.storage.eventStore.load;
    harness.storage.eventStore.load = async (args) => {
      if (args.aggregateId === "o-1" && args.aggregateType === "process:order.steps") {
        throw new Error("disk on fire");
      }
      return load(args);
    };
    const complete = harness.storage.scheduler.fail;
    harness.storage.scheduler.fail = async () => {
      throw new Error("scheduler on fire");
    };
    expect(await harness.worker.runOnce()).toBe(2);
    harness.storage.scheduler.fail = complete;
    harness.storage.eventStore.load = load;
    expect(steps).toEqual(["second"]);
    expect(entries).toContainEqual({
      level: "error",
      message: "scheduled command could not be settled; its lease will lapse",
      fields: expect.objectContaining({
        command: "bounda.ProcessDeadline",
        dedupeKey: "process-deadline:order.steps:o-1",
        errorName: "Error",
      }),
    });
  });
});

describe("process deadlines in an app", () => {
  const startApp = async () => {
    const clock = createFixedClock();
    const app = await createApp({
      registry,
      config: { storage: memory(), ports: { order: { notifier: "memory" } } },
      ids: createSequentialIdGenerator(),
      clock,
    });
    return { app, clock };
  };

  it("come due with one clock advance and one runUntilIdle", async () => {
    reset();
    const { app, clock } = await startApp();
    await app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    expect(await app.nextDueAt()).toEqual(new Date(at(DAY)));
    clock.advance(3 * DAY);
    expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    expect(calls).toEqual([
      `reminder:${at(DAY)}`,
      `reminder:${at(2 * DAY)}`,
      `reminder:${at(3 * DAY)}`,
      `payment:${at(3 * DAY)}`,
    ]);
    expect(await app.nextDueAt()).toBeNull();
  });

  it("show in getLag while they wait for a process runner held by a failing handler", async () => {
    reset();
    const { app, clock } = await startApp();
    await app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    paidFails = true;
    await app.commands.payOrder?.({ orderId: "o-1", method: "card" });
    clock.advance(DAY);
    await app.runUntilIdle({ maxPasses: 1 });
    expect((await app.getLag()).waitingDeadlines).toBe(1);
    expect(calls).toEqual([]);
    expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    expect((await app.getLag()).waitingDeadlines).toBe(0);
    await app.stop();
  });

  it("defer a deadline that meets an event newer code wrote by the dispatcher's base delay, counting no attempt, and run it once that code runs", async () => {
    reset();
    paidKeeps = true;
    const storage = memory();
    // Deadlines retry nothing, so one failure counted would fail the process.
    const config = {
      storage,
      ports: { order: { notifier: "memory" } },
      runtime: { processes: { retry: { strategy: "none" as const } } },
    };
    const { logger, entries } = createRecordingLogger("omit");
    const clock = createFixedClock();
    const app = await createApp({
      registry,
      config,
      ids: createSequentialIdGenerator(),
      clock,
      logger,
    });
    await app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    // Newer code, running beside this one, pays the order in a shape this code does not read.
    const raw = await storage.createStorage();
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 1,
      events: [
        {
          id: "paid-ahead",
          aggregateType: "order",
          aggregateId: "o-1",
          version: 2,
          type: "OrderPaid",
          payload: { method: "card" },
          timestamp: at(HOUR),
          metadata: {
            correlationId: "c",
            causationId: "c",
            depth: 0,
            schemaVersion: 2,
            system: false,
          },
          person: null,
        },
      ],
    });
    const head = await raw.eventStore.lastPosition();
    clock.advance(DAY);
    await app.runUntilIdle();

    // Its handler met the event touching the order: the deadline waits the dispatcher's first
    // back-off, its attempts untouched, with nothing written and nothing given up.
    expect(calls).toEqual([`reminder:${at(DAY)}`]);
    const executeAt = at(DAY + DEFAULT_BACKOFF_BASE_DELAY_MS);
    expect(await raw.scheduler.list()).toMatchObject([
      { dedupeKey: "process-deadline:order.reminders:o-1", attempts: 0, executeAt },
    ]);
    expect(await raw.eventStore.lastPosition()).toBe(head);
    expect((await raw.eventStore.load(stream)).events.map(({ type }) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command waits for code that knows what newer code wrote",
      fields: expect.objectContaining({
        command: PROCESS_DEADLINE_COMMAND,
        dedupeKey: "process-deadline:order.reminders:o-1",
        executeAt,
        errorName: "SchemaAheadError",
        errorCode: "SCHEMA_AHEAD",
      }),
    });
    await app.stop();

    // The code that reads it runs the deadline, as it would have run.
    const newer = {
      ...registry,
      aggregates: {
        order: {
          ...registry.aggregates.order,
          upcasts: { orderPaid: { upcasts: [(payload: unknown) => payload] } },
        },
      },
    } as unknown as Registry;
    const newerClock = createFixedClock(clock.now());
    const deployed = await createApp({
      registry: newer,
      config,
      ids: createSequentialIdGenerator({ prefix: "newer" }),
      clock: newerClock,
    });
    newerClock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await deployed.runUntilIdle();
    expect(calls).toEqual([`reminder:${at(DAY)}`, `reminder:${at(DAY)}`]);
    expect(
      (await raw.eventStore.load(stream)).events
        .filter(({ type }) => type === PROCESS_EVENTS.deadlineReached)
        .map(({ payload }) => payload),
    ).toMatchObject([{ field: "nextReminder", at: at(DAY), state: { reminders: 1 } }]);
    expect(await raw.scheduler.list()).toMatchObject([{ executeAt: at(2 * DAY), attempts: 0 }]);
    expect(await deployed.deadLetters.list()).toEqual([]);
    await deployed.stop();
  });
});
