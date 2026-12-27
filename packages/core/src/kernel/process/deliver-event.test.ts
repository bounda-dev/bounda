import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { createForgetIntentions } from "../personal-data/intention.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { ignoredRetries } from "../shared/pending-retries.ts";
import { tracer } from "../telemetry.ts";
import {
  breakNextCommit,
  createRecordingLogger,
  type OrderProcessConfigArgs,
  orderAggregateEntry,
  type RecordingLogger,
  unrecordedAccess,
} from "../test-support.ts";
import { buildProcesses, type ProcessRuntime } from "./build-processes.ts";
import { createEventDelivery } from "./deliver-event.ts";
import { createProcessFailures } from "./failures.ts";
import { createProcessHandlers } from "./handlers.ts";
import { PROCESS_EVENTS } from "./lifecycle.ts";
import { createDeadlineSchedule } from "./schedule.ts";
import { createProcessUnits } from "./units.ts";

const HOUR = 3_600_000;

// How many times the `orderPaid` handler ran: what a handler does outside its unit of work is
// seen nowhere else.
let paidRuns = 0;

const registry: Registry = {
  aggregates: {
    order: {
      ...orderAggregateEntry(),
      processes: {
        checkout: {
          module: {
            config: ({
              events,
            }: OrderProcessConfigArgs<"OrderPlaced" | "OrderPaid" | "OrderArchived">) => ({
              startedBy: [events.order.OrderPlaced],
              completedBy: [events.order.OrderArchived],
              timeout: "1h",
            }),
            state: ({ z }: PayloadArgs) => z.object({ paid: z.boolean().default(false) }),
          },
          handlers: {
            order: {
              orderPaid: {
                handler: () => {
                  paidRuns += 1;
                  return { paid: true };
                },
              },
            },
          },
        },
      },
    },
  },
  readModels: {},
};

// The delivery as the process runner builds it, over the harness's stores, so a test reads what
// each event comes to, how many transactions it opened and how many times it read an instance.
const setUp = async (recording?: RecordingLogger) => {
  const harness = await createReactiveHarness({
    registry,
    ...(recording === undefined ? {} : { logger: recording.logger }),
  });
  const { storage, config, aggregates, ids, clock, logger } = harness;
  const units = createProcessUnits({ storage, config, ids, clock });
  const delivery = createEventDelivery({
    units,
    aggregates,
    failures: createProcessFailures({ aggregates, keys: storage.personalKeys, ids, clock, logger }),
    handlers: createProcessHandlers({
      aggregates,
      pipeline: harness.pipeline,
      config,
      tracer,
      personalCategories: buildPersonalCategories({
        module: undefined,
        retention: config.runtime.personalData.retention,
      }),
      recipients: NO_RECIPIENTS,
      ids,
      clock,
      logger,
      intentions: createForgetIntentions({
        ledger: null,
        categories: storage.personalKeys,
        ids,
        clock,
        logger,
      }),
      keys: storage.personalKeys,
      recordAccess: unrecordedAccess,
    }),
    schedule: createDeadlineSchedule({ storage, units, clock }),
    storage,
    config,
    clock,
    pendingRetries: ignoredRetries,
    logger,
  });
  const [checkout] = buildProcesses({ registry, aggregates, config }).all;
  if (checkout === undefined) throw new Error("no process");
  const transact = storage.transact.bind(storage);
  let transactions = 0;
  storage.transact = (work) => {
    transactions += 1;
    return transact(work);
  };
  const place = async (orderId: string): Promise<StoredEvent> => {
    await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId, total: 10 } });
    const [placed] = (
      await storage.eventStore.load({ aggregateType: "order", aggregateId: orderId })
    ).events;
    if (placed === undefined) throw new Error("not placed");
    return placed;
  };
  const instance = { aggregateType: "process:order.checkout" };
  const lifecycle = async (orderId: string) =>
    (await storage.eventStore.load({ ...instance, aggregateId: orderId })).events;
  const types = async (orderId: string) => (await lifecycle(orderId)).map((event) => event.type);
  const append = async (orderId: string, type: string, payload: unknown): Promise<void> => {
    const events = await lifecycle(orderId);
    const last = events.at(-1);
    if (last === undefined) throw new Error("no instance");
    await storage.eventStore.append({
      ...instance,
      aggregateId: orderId,
      expectedVersion: events.length,
      events: [
        {
          ...last,
          id: `raw-${orderId}-${events.length}`,
          version: events.length + 1,
          type,
          payload,
        },
      ],
    });
  };
  const load = storage.eventStore.load.bind(storage.eventStore);
  let reads = 0;
  storage.eventStore.load = (args) => {
    if (args.aggregateType === instance.aggregateType) reads += 1;
    return load(args);
  };
  const deliver = async (process: ProcessRuntime, event: StoredEvent) => {
    const before = { transactions, reads };
    const outcome = await delivery.deliver(process, event);
    return {
      outcome,
      transactions: transactions - before.transactions,
      reads: reads - before.reads,
    };
  };
  return { harness, checkout, place, types, append, deliver };
};

// An event of the order that no command decided, as one written by other code would be.
const paid = (placed: StoredEvent, orderId: string): StoredEvent => ({
  ...placed,
  id: `paid-${orderId}`,
  aggregateId: orderId,
  type: "OrderPaid",
  payload: { method: "card" },
});

describe("delivering an event to a process", () => {
  it("lets it through on one read of its instance, opening no transaction, when that has ended or never started", async () => {
    const { harness, checkout, place, types, append, deliver } = await setUp();
    const placed = await place("completed");
    await harness.pipeline.dispatch({ type: "ArchiveOrder", payload: { orderId: "completed" } });
    await place("timed-out");
    await place("abandoned");
    await harness.dispatcher.runUntilIdle();
    await append("abandoned", PROCESS_EVENTS.failed, { eventId: "elsewhere", letterId: "gone" });
    await append("abandoned", PROCESS_EVENTS.abandoned, { letterId: "gone" });
    harness.clock.advance(HOUR);
    await harness.worker.runOnce();
    await harness.dispatcher.runUntilIdle();
    const before = {
      completed: await types("completed"),
      "timed-out": await types("timed-out"),
      abandoned: await types("abandoned"),
    };
    expect(before).toEqual({
      completed: [PROCESS_EVENTS.started, PROCESS_EVENTS.completed],
      "timed-out": [PROCESS_EVENTS.started, PROCESS_EVENTS.timedOut],
      abandoned: [PROCESS_EVENTS.started, PROCESS_EVENTS.failed, PROCESS_EVENTS.abandoned],
    });

    for (const orderId of ["completed", "timed-out", "abandoned", "never-placed"]) {
      expect(await deliver(checkout, paid(placed, orderId))).toEqual({
        outcome: "done",
        transactions: 0,
        reads: 1,
      });
    }
    expect({
      completed: await types("completed"),
      "timed-out": await types("timed-out"),
      abandoned: await types("abandoned"),
    }).toEqual(before);
    expect(await types("never-placed")).toEqual([]);
    expect(
      await harness.storage.inboxLedger.get({
        handler: checkout.identity,
        eventId: "paid-completed",
      }),
    ).toBeNull();
  });

  it("lets through an event that belongs to no instance, opening no transaction", async () => {
    const { checkout, place, deliver } = await setUp();
    const placed = await place("o-1");
    expect(await deliver({ ...checkout, instanceOf: () => null }, placed)).toEqual({
      outcome: "done",
      transactions: 0,
      reads: 0,
    });
  });

  it("opens no transaction for an event its failed instance does nothing with", async () => {
    const { harness, checkout, place, types, append, deliver } = await setUp();
    const placed = await place("o-1");
    await harness.dispatcher.runUntilIdle();
    await append("o-1", PROCESS_EVENTS.failed, { eventId: "paid-o-1", letterId: "gone" });
    expect(await deliver(checkout, paid(placed, "o-1"))).toMatchObject({
      outcome: "done",
      transactions: 0,
    });
    expect(await types("o-1")).toEqual([PROCESS_EVENTS.started, PROCESS_EVENTS.failed]);
  });

  it("is done with an event the inbox holds as handled, saying nothing of it", async () => {
    const recording = createRecordingLogger();
    const { harness, checkout, place, types, deliver } = await setUp(recording);
    const placed = await place("o-1");
    await harness.dispatcher.runUntilIdle();
    const key = { handler: checkout.identity, eventId: "paid-o-1" };
    const claimId = await harness.storage.inboxLedger.tryClaim({
      ...key,
      now: harness.clock.now(),
      leaseMs: 1_000,
    });
    if (claimId === null) throw new Error("not claimed");
    await harness.storage.inboxLedger.complete({ ...key, claimId });
    expect((await deliver(checkout, paid(placed, "o-1"))).outcome).toBe("done");
    expect(await types("o-1")).toEqual([PROCESS_EVENTS.started]);
    expect(recording.entries.map((entry) => entry.message)).not.toContain(
      "process event parked behind a failure",
    );
  });

  it("is done with an event once the step it takes without a claim commits", async () => {
    const { checkout, place, types, deliver } = await setUp();
    const placed = await place("o-1");
    expect(await deliver(checkout, placed)).toMatchObject({ outcome: "done", transactions: 1 });
    expect(await types("o-1")).toEqual([PROCESS_EVENTS.started]);
  });
});

describe("delivering an event whose instance cannot be told", () => {
  const unroutable = (checkout: ProcessRuntime): ProcessRuntime => ({
    ...checkout,
    instanceOf: () => {
      throw new Error("no order on this event");
    },
  });

  it("files a letter once, and is done with the event on every later delivery", async () => {
    const { harness, checkout, place, deliver } = await setUp();
    const placed = await place("o-1");
    const process = unroutable(checkout);
    expect((await deliver(process, placed)).outcome).toBe("done");
    expect((await deliver(process, placed)).outcome).toBe("done");
    expect(await harness.storage.deadLetterStore.list()).toMatchObject([
      { eventId: placed.id, errorType: "terminal", attempts: 1 },
    ]);
  });

  it("holds the event, opening no transaction, while another delivery holds its claim", async () => {
    const { harness, checkout, place, deliver } = await setUp();
    const placed = await place("o-1");
    await harness.storage.inboxLedger.tryClaim({
      handler: checkout.identity,
      eventId: placed.id,
      now: harness.clock.now(),
      leaseMs: HOUR,
    });
    expect(await deliver(unroutable(checkout), placed)).toEqual({
      outcome: "hold",
      transactions: 0,
      reads: 0,
    });
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
  });

  it("holds the event, filing nothing, when its claim was handed out again while the letter was filed", async () => {
    const { harness, checkout, place, deliver } = await setUp();
    const placed = await place("o-1");
    const ledger = harness.storage.inboxLedger;
    const tryClaim = ledger.tryClaim.bind(ledger);
    ledger.tryClaim = async (args) => {
      const claimId = await tryClaim(args);
      await tryClaim({ ...args, now: new Date(args.now.getTime() + args.leaseMs + 1) });
      return claimId;
    };
    expect((await deliver(unroutable(checkout), placed)).outcome).toBe("hold");
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
  });

  it("lets a store failure while filing the letter reach the caller", async () => {
    const { harness, checkout, place, deliver } = await setUp();
    const placed = await place("o-1");
    breakNextCommit(harness.storage);
    await expect(deliver(unroutable(checkout), placed)).rejects.toThrow("connection lost");
    expect(await harness.storage.deadLetterStore.list()).toEqual([]);
  });
});

describe("delivering an event to a failed instance that a retry resumes meanwhile", () => {
  // The instance fails on another event, then a retry resumes it right after the delivery's
  // `read`-th read of it: the first is the read that routes the event, the second the step's.
  const resumedAfterRead = async (read: number) => {
    const set = await setUp();
    const { harness, place, append } = set;
    const placed = await place("o-1");
    await harness.dispatcher.runUntilIdle();
    await append("o-1", PROCESS_EVENTS.failed, { eventId: "elsewhere", letterId: "gone" });
    paidRuns = 0;
    const { eventStore } = harness.storage;
    const load = eventStore.load.bind(eventStore);
    let reads = 0;
    eventStore.load = async (args) => {
      const loaded = await load(args);
      if (args.aggregateType !== "process:order.checkout") return loaded;
      reads += 1;
      if (reads === read) await append("o-1", PROCESS_EVENTS.resumed, {});
      return loaded;
    };
    return { ...set, event: paid(placed, "o-1") };
  };

  const windows: [string, number][] = [
    ["between the read that routes it and the step", 1],
    ["between the step's read and its commit", 2],
  ];

  it.each(windows)(
    "runs no handler while another delivery holds its claim, resumed %s",
    async (_, read) => {
      const { harness, checkout, types, deliver, event } = await resumedAfterRead(read);
      const key = { handler: checkout.identity, eventId: event.id };
      await harness.storage.inboxLedger.tryClaim({
        ...key,
        now: harness.clock.now(),
        leaseMs: HOUR,
      });

      expect((await deliver(checkout, event)).outcome).toBe("hold");
      expect(paidRuns).toBe(0);
      expect(await types("o-1")).toEqual([
        PROCESS_EVENTS.started,
        PROCESS_EVENTS.failed,
        PROCESS_EVENTS.resumed,
      ]);
    },
  );

  it.each(windows)("runs the handler under its claim, resumed %s", async (_, read) => {
    const { harness, checkout, types, deliver, event } = await resumedAfterRead(read);
    expect((await deliver(checkout, event)).outcome).toBe("done");
    expect(paidRuns).toBe(1);
    expect(await types("o-1")).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.resumed,
      PROCESS_EVENTS.handled,
    ]);
    expect(
      await harness.storage.inboxLedger.get({ handler: checkout.identity, eventId: event.id }),
    ).toMatchObject({ status: "succeeded" });
  });
});

describe("delivering an event that would park behind its instance's failure", () => {
  const failedElsewhere = async () => {
    const set = await setUp();
    const { harness, place, append } = set;
    const placed = await place("o-1");
    await harness.dispatcher.runUntilIdle();
    await append("o-1", PROCESS_EVENTS.failed, { eventId: "elsewhere", letterId: "gone" });
    const event = paid(placed, "o-1");
    const key = { handler: set.checkout.identity, eventId: event.id };
    await harness.storage.inboxLedger.tryClaim({
      ...key,
      now: harness.clock.now(),
      leaseMs: HOUR,
    });
    return { ...set, event, key };
  };

  it("parks nothing while another delivery holds its claim", async () => {
    const { checkout, types, deliver, event } = await failedElsewhere();
    expect((await deliver(checkout, event)).outcome).toBe("hold");
    expect(await types("o-1")).toEqual([PROCESS_EVENTS.started, PROCESS_EVENTS.failed]);
  });

  it("parks it under its claim once the lease of the delivery that held it ran out", async () => {
    const { harness, checkout, types, deliver, event, key } = await failedElsewhere();
    harness.clock.advance(checkout.handlerTimeoutMs * 2 + 1);
    expect((await deliver(checkout, event)).outcome).toBe("done");
    expect(await types("o-1")).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
    ]);
    expect(await harness.storage.inboxLedger.get(key)).toMatchObject({ status: "succeeded" });
  });
});
