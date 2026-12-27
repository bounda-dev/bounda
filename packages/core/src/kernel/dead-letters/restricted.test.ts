import { describe, expect, it } from "vitest";
import type { NewDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import { testDeadLetter } from "../../adapter/testing/fixtures.ts";
import { DEFAULT_BACKOFF_BASE_DELAY_MS, DEFAULT_POLICIES } from "../../config/defaults.ts";
import {
  DeadLetterNotRetriableError,
  DeadLetterSettledError,
  ForgetLedgerUnavailableError,
  PROCESSING_RESTRICTED,
  ProcessingRestrictedError,
} from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { RestrictionNotice } from "../../modules/personal-data.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { RETRY_RESTRICTED_COMMAND } from "../command/pipeline.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { noteReads } from "../personal-data/reads.ts";
import { unrestrictProcessing } from "../personal-data/restriction.ts";
import { PROCESS_DEADLINE_COMMAND } from "../process/deadlines.ts";
import { PROCESS_EVENTS } from "../process/lifecycle.ts";
import { PROCESSES_SUBSCRIBER } from "../process/runner.ts";
import { createReactiveHarness } from "../reactive-harness.ts";
import { DEADLINE_WAIT_ROUNDS } from "../scheduler/worker.ts";
import {
  createRecordingLogger,
  type OrderProcessConfigArgs,
  orderAggregateEntry,
  orderRegistry,
} from "../test-support.ts";
import { createUnitOfWork } from "../unit-of-work/unit-of-work.ts";
import { createRestrictedRetries } from "./restricted.ts";

const refused = (
  id: string,
  command: string,
  orderId: string,
  person: string,
  firstFailedAt: string,
  errorCode = "PROCESSING_RESTRICTED",
): NewDeadLetter => ({
  ...testDeadLetter(id),
  kind: "scheduled",
  handler: command,
  eventId: `command:${id}`,
  eventType: command,
  aggregateType: "order",
  aggregateId: orderId,
  person,
  errorName: "ProcessingRestrictedError",
  errorCode,
  firstFailedAt,
  lastFailedAt: firstFailedAt,
  payload: { orderId },
});

// A policy with a placed order it has yet to see: the work a retry waits for.
const registry: Registry = stamped({
  ...orderRegistry,
  aggregates: {
    order: {
      ...orderAggregateEntry(),
      policies: { noteOnOrderPlaced: { module: { handler: async () => {} } } },
    },
  },
});

// The payments, by event id, whose handler touches the order newer code placed.
const touchingAhead = new Set<string>();

interface BillingArgs {
  readonly event: { readonly id: string };
  readonly commands: { readonly touchOrder: (payload: { orderId: string }) => Promise<unknown> };
}

// A process whose state names the order's customer, so its steps are refused while they are
// restricted.
const billing: Registry = stamped({
  ...orderRegistry,
  aggregates: {
    order: {
      ...orderAggregateEntry(),
      processes: {
        billing: {
          module: {
            config: ({ events }: OrderProcessConfigArgs<"OrderPlaced">) => ({
              startedBy: [events.order.OrderPlaced],
            }),
            state: ({ z, person }: ProcessStateArgs) =>
              z.object({ customer: person(z.string()).nullable().default(null) }),
          },
          handlers: {
            order: {
              orderPlaced: { handler: () => ({ customer: "c-1" }) },
              orderPaid: {
                handler: async ({ event, commands }: BillingArgs) => {
                  if (touchingAhead.has(event.id))
                    await commands.touchOrder({ orderId: "o-ahead" });
                  return undefined;
                },
              },
            },
          },
        },
      },
    },
  },
});

const setup = async (config?: Parameters<typeof createReactiveHarness>[0]["config"]) => {
  const { logger, entries } = createRecordingLogger("omit");
  const harness = await createReactiveHarness({
    registry,
    logger,
    ...(config === undefined ? {} : { config }),
  });
  await harness.pipeline.dispatch({ type: "PlaceOrder", payload: { orderId: "o-0", total: 1 } });
  const lift = (personId: string, actor?: string, notice: RestrictionNotice = "given") =>
    unrestrictProcessing({
      storage: harness.storage,
      ids: harness.ids,
      clock: harness.clock,
      logger,
      concurrencyRetries: 2,
      personId,
      actor,
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      intentions: { asked: async () => [] },
      addressOf: (address) => address,
      options: { notice },
    });
  return { harness, entries, lift };
};

describe("the retry of a restricted person's dead letters", () => {
  it("retries them in order once the runners caught up, and files again under the same id one that fails for another reason", async () => {
    const { harness, entries, lift } = await setup();
    const { deadLetterStore } = harness.storage;
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-1",
    });
    await deadLetterStore.add(refused("later", "TouchOrder", "o-1", "c-1", "2026-01-01T00:02:00Z"));
    await deadLetterStore.add(
      refused("broken", "BreakOrder", "o-2", "c-1", "2026-01-01T00:01:00Z"),
    );
    await deadLetterStore.add(refused("other", "TouchOrder", "o-3", "c-2", "2026-01-01T00:00:00Z"));
    await deadLetterStore.add(
      refused("coded", "TouchOrder", "o-4", "c-1", "2026-01-01T00:00:00Z", "VALIDATION_FAILED"),
    );
    await deadLetterStore.add({
      ...refused("gone", "TouchOrder", "o-5", "c-1", "2026-01-01T00:00:00Z"),
      kind: "policy",
      handler: "order.gone",
    });
    await lift("c-1");
    harness.clock.advance(60_000);

    // The entry waits for the policy and process runners, as a deadline does.
    expect(await harness.worker.runOnce()).toBe(1);
    expect(harness.worker.waitingDeadlines()).toBe(1);
    expect((await deadLetterStore.get("later"))?.status).toBe("failed");
    await harness.dispatcher.runUntilIdle();
    expect(await harness.worker.runOnce()).toBe(1);
    expect(harness.worker.waitingDeadlines()).toBe(0);
    expect(await harness.storage.scheduler.list()).toEqual([]);

    expect((await deadLetterStore.list()).map(({ id, status }) => [id, status])).toEqual([
      ["coded", "failed"],
      ["gone", "failed"],
      ["other", "failed"],
      ["broken", "failed"],
      ["later", "retried"],
    ]);
    const broken = await deadLetterStore.get("broken");
    expect(broken).toMatchObject({
      kind: "scheduled",
      handler: "BreakOrder",
      person: "c-1",
      errorType: "terminal",
      errorName: "ConfigurationError",
      errorCode: "INVALID_CONFIGURATION",
      errorMessage: { $personal: { person: "c-1" } },
      attempts: 2,
      firstFailedAt: "2026-01-01T00:01:00Z",
      lastFailedAt: "2026-01-01T00:01:00.000Z",
      payload: { orderId: "o-2" },
    });
    const touched = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(touched.version).toBe(0);
    expect(entries.filter((entry) => entry.level !== "debug")).toEqual([
      expect.objectContaining({ message: "processing restriction lifted" }),
      {
        level: "warn",
        message: "dead letter cannot be retried once the restriction was lifted",
        fields: {
          id: "gone",
          kind: "policy",
          handler: "order.gone",
          personId: "c-1",
          errorName: "DeadLetterNotRetriableError",
          errorCode: "DEAD_LETTER_NOT_RETRIABLE",
          errorMessage: 'Policy "order.gone" is no longer in the registry',
        },
      },
      {
        level: "warn",
        message: "dead letter failed again once the restriction was lifted",
        fields: {
          id: "broken",
          kind: "scheduled",
          handler: "BreakOrder",
          personId: "c-1",
          errorName: "ConfigurationError",
          errorCode: "INVALID_CONFIGURATION",
        },
      },
      {
        level: "info",
        message: "dead letter retried once the restriction was lifted",
        fields: { id: "later", kind: "scheduled", handler: "TouchOrder", personId: "c-1" },
      },
    ]);

    // Lifted again, nothing is left to retry, and the retried letter is left alone.
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-2",
    });
    await lift("c-1");
    await harness.dispatcher.runUntilIdle();
    expect(await harness.worker.runOnce()).toBe(1);
    expect((await deadLetterStore.get("later"))?.status).toBe("retried");
    expect((await deadLetterStore.get("broken"))?.attempts).toBe(2);
  });

  it("waits for every runner, where a deadline waits for the process runner alone", async () => {
    const { harness, lift } = await setup();
    const { storage, worker } = harness;
    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-3",
    });
    await lift("c-1");
    const payload = { process: "order.gone", aggregateId: "o-1", field: "timeout", at: "" };
    await storage.scheduler.schedule({
      dedupeKey: `process-deadline:${payload.process}:${payload.aggregateId}`,
      command: { type: PROCESS_DEADLINE_COMMAND, aggregateId: "o-1", payload },
      executeAt: harness.clock.now(),
      scheduledAt: harness.clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    await storage.checkpointStore.set(
      PROCESSES_SUBSCRIBER,
      await storage.eventStore.lastPosition(),
    );
    expect(await worker.runOnce()).toBe(2);
    // The deadline of a process no longer registered is cancelled when it runs.
    expect((await storage.scheduler.list()).map((entry) => entry.dedupeKey)).toEqual([
      "retry-restricted:c-1",
    ]);
    expect(worker.waitingDeadlines()).toBe(1);
  });

  it("runs the entry anyway once the runners have had their rounds", async () => {
    const { harness, lift } = await setup();
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-4",
    });
    await harness.storage.deadLetterStore.add(
      refused("one", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"),
    );
    await lift("c-1");
    for (let round = 0; round < DEADLINE_WAIT_ROUNDS; round += 1) {
      expect(await harness.worker.runOnce()).toBe(1);
    }
    expect((await harness.storage.deadLetterStore.get("one"))?.status).toBe("failed");
    expect(await harness.worker.runOnce()).toBe(1);
    expect((await harness.storage.deadLetterStore.get("one"))?.status).toBe("retried");
  });

  it("retries them as whoever lifted the restriction", async () => {
    const { harness, lift } = await setup();
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-5",
    });
    await harness.storage.deadLetterStore.add({
      ...refused("one", "PlaceOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"),
      payload: { orderId: "o-1", total: 10 },
    });
    await lift("c-1", "dpo-1");
    await harness.dispatcher.runUntilIdle();
    expect(await harness.worker.runOnce()).toBe(1);

    const { events } = await harness.storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(events.map((event) => [event.type, event.metadata.actor])).toEqual([
      ["OrderPlaced", "dpo-1"],
    ]);
  });

  it("drops the entry without a letter when it keeps failing, telling the operator", async () => {
    const { harness, entries, lift } = await setup({
      runtime: { policies: { retry: { strategy: "none" } } },
    });
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-6",
    });
    await lift("c-1");
    await harness.dispatcher.runUntilIdle();
    harness.storage.deadLetterStore.listFailed = async () => {
      throw new Error("down");
    };
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(await harness.storage.deadLetterStore.count()).toBe(0);
    expect(entries).toContainEqual({
      level: "error",
      message: "restricted dead letters could not be retried; retry them by hand",
      fields: expect.objectContaining({ personId: "c-1", attempts: 1, errorName: "Error" }),
    });
  });

  it("drops an announced lift that keeps failing, telling the operator to lift it by hand", async () => {
    const { harness, entries, lift } = await setup({
      runtime: { policies: { retry: { strategy: "none" } } },
    });
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-7",
    });
    await lift("c-1", undefined, "1h");
    harness.storage.persons.unrestrict = async () => {
      throw new Error("down");
    };
    harness.clock.advance(3_600_000);
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(entries).toContainEqual({
      level: "error",
      message: "an announced restriction lift could not run; lift it with unrestrict",
      fields: expect.objectContaining({ personId: "c-1", attempts: 1, errorName: "Error" }),
    });
  });

  it("spends an attempt of an announced lift on each other failure, and gives it up after the last", async () => {
    const { harness, entries, lift } = await setup();
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-8",
    });
    await lift("c-1", undefined, "1h");
    harness.storage.persons.unrestrict = async () => {
      throw new Error("down");
    };
    harness.clock.advance(3_600_000);
    const attempts: number[] = [];
    for (let round = 1; round < DEFAULT_POLICIES.retry.maxAttempts; round += 1) {
      expect(await harness.worker.runOnce()).toBe(1);
      const [entry] = await harness.storage.scheduler.list();
      attempts.push(entry?.attempts ?? 0);
      harness.clock.advance(DEFAULT_POLICIES.retry.maxDelayMs);
    }
    expect(await harness.worker.runOnce()).toBe(1);
    expect(attempts).toEqual([1, 2]);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(entries).toContainEqual({
      level: "error",
      message: "an announced restriction lift could not run; lift it with unrestrict",
      fields: expect.objectContaining({ personId: "c-1", attempts: 3, errorName: "Error" }),
    });
  });

  it("spends the attempts of the retry of restricted letters on a forget ledger that does not answer, as on any failure", async () => {
    const { harness, entries, lift } = await setup({
      runtime: { policies: { retry: { strategy: "none" } } },
    });
    await harness.storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: harness.clock.now(),
      by: "r-9",
    });
    await lift("c-1");
    await harness.dispatcher.runUntilIdle();
    harness.storage.deadLetterStore.listFailed = async () => {
      throw new ForgetLedgerUnavailableError(new Error("down"));
    };
    expect(await harness.worker.runOnce()).toBe(1);
    expect(await harness.storage.scheduler.list()).toEqual([]);
    expect(entries).toContainEqual({
      level: "error",
      message: "restricted dead letters could not be retried; retry them by hand",
      fields: expect.objectContaining({
        personId: "c-1",
        attempts: 1,
        errorName: "ForgetLedgerUnavailableError",
      }),
    });
  });

  it("skips a letter settled meanwhile, leaves one the person is still restricted for and goes on, and hands a letter refused for someone else to them", async () => {
    const { harness, entries } = await setup();
    const { deadLetterStore } = harness.storage;
    const retried: string[] = [];
    const failures = new Map<string, unknown>([
      ["settled", new DeadLetterSettledError({ id: "settled" })],
      ["theirs", new ProcessingRestrictedError("c-9")],
      ["again", new ProcessingRestrictedError("c-1")],
    ]);
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async (letter) => {
          retried.push(letter.id);
          const failure = failures.get(letter.id);
          if (failure !== undefined) throw failure;
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    const ids = ["settled", "ok", "theirs", "again", "after"];
    for (const [index, id] of ids.entries()) {
      await deadLetterStore.add(
        refused(id, "TouchOrder", `o-${id}`, "c-1", `2026-01-01T00:0${index}:00Z`),
      );
    }
    const unit = createUnitOfWork({ storage: harness.storage });
    let renewals = 0;
    await retries.retryAll({
      personId: "c-1",
      unit,
      beforeEach: async () => {
        renewals += 1;
      },
    });
    await unit.commit();
    expect(retried).toEqual(["settled", "ok", "theirs", "again", "after"]);
    expect(renewals).toBe(5);
    expect(await deadLetterStore.get("theirs")).toMatchObject({
      person: "c-9",
      status: "failed",
      errorCode: "PROCESSING_RESTRICTED",
      attempts: 2,
    });
    expect(await deadLetterStore.get("again")).toMatchObject({ person: "c-1", attempts: 1 });
    expect(entries).toContainEqual({
      level: "info",
      message: "dead letter waits: the person is still restricted",
      fields: { id: "again", kind: "scheduled", handler: "TouchOrder", personId: "c-1" },
    });
    expect(
      (await deadLetterStore.listFailed({ person: "c-1", errorCode: "PROCESSING_RESTRICTED" })).map(
        ({ id }) => id,
      ),
    ).toEqual(["settled", "ok", "again", "after"]);
  });

  it("keeps the person of a process's state on a letter it files again, but for the one the refusal names now", async () => {
    const { harness } = await setup();
    const { deadLetterStore } = harness.storage;
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async () => {
          throw new ProcessingRestrictedError("c-9");
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    const base = refused("other", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z");
    await deadLetterStore.add({ ...base, kind: "process", statePerson: "c-5" });
    await deadLetterStore.add({
      ...base,
      id: "same",
      kind: "process",
      statePerson: "c-9",
      firstFailedAt: "2026-01-01T00:01:00Z",
    });
    await deadLetterStore.add({ ...base, id: "none", firstFailedAt: "2026-01-01T00:02:00Z" });
    const unit = createUnitOfWork({ storage: harness.storage });
    await retries.retryAll({ personId: "c-1", unit, beforeEach: async () => {} });
    await unit.commit();
    expect(await deadLetterStore.get("other")).toMatchObject({ person: "c-9", statePerson: "c-5" });
    expect((await deadLetterStore.get("other"))?.errorMessage).toMatchObject({
      $personal: { person: "c-5" },
    });
    expect(await deadLetterStore.get("same")).toMatchObject({ person: "c-9" });
    expect(await deadLetterStore.get("same")).not.toHaveProperty("statePerson");
    expect(await deadLetterStore.get("none")).not.toHaveProperty("statePerson");
  });

  it("names on a letter it files again whom else the new failure read, not whom the old one did", async () => {
    const { harness } = await setup();
    const { deadLetterStore } = harness.storage;
    let reads: readonly KeyedPerson[] = [];
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async () => {
          const error = new ProcessingRestrictedError("c-9");
          noteReads(error, reads);
          throw error;
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    const base = refused("read", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z");
    await deadLetterStore.add({ ...base, readPersons: ["c-7"] });
    await deadLetterStore.add({
      ...base,
      id: "reads",
      readPersons: ["c-7"],
      firstFailedAt: "2026-01-01T00:01:00Z",
    });
    const unit = createUnitOfWork({ storage: harness.storage });
    let retried = 0;
    await retries.retryAll({
      personId: "c-1",
      unit,
      beforeEach: async () => {
        reads = retried === 0 ? [] : [{ person: "c-8", fingerprint: "k" }];
        retried += 1;
      },
    });
    await unit.commit();
    expect(await deadLetterStore.get("read")).not.toHaveProperty("readPersons");
    expect(await deadLetterStore.get("read")).toMatchObject({ person: "c-9" });
    expect(await deadLetterStore.get("reads")).toMatchObject({ readPersons: ["c-8"] });
  });

  it("goes past a letter another retry settled first, and resolves", async () => {
    const { harness } = await setup();
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async () => {
          throw new DeadLetterSettledError({ id: "one" });
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    await harness.storage.deadLetterStore.add(
      refused("one", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"),
    );
    const unit = createUnitOfWork({ storage: harness.storage });
    await expect(
      retries.retryAll({ personId: "c-1", unit, beforeEach: async () => {} }),
    ).resolves.toBeUndefined();
  });

  it("leaves a letter that fails in a way worth retrying as it is, retries the rest, then rejects with that failure", async () => {
    const { harness, entries } = await setup();
    const { deadLetterStore } = harness.storage;
    const down = new Error("mail down");
    const retried: string[] = [];
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async (letter) => {
          retried.push(letter.id);
          if (letter.id === "flaky") throw down;
          await deadLetterStore.updateStatus(letter.id, "retried", new Date());
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    await deadLetterStore.add(refused("flaky", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"));
    await deadLetterStore.add(refused("fine", "TouchOrder", "o-2", "c-1", "2026-01-01T00:01:00Z"));
    const unit = createUnitOfWork({ storage: harness.storage });
    await expect(
      retries.retryAll({ personId: "c-1", unit, beforeEach: async () => {} }),
    ).rejects.toBe(down);
    expect(retried).toEqual(["flaky", "fine"]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "dead letter retry failed once the restriction was lifted; will retry",
      fields: {
        id: "flaky",
        kind: "scheduled",
        handler: "TouchOrder",
        personId: "c-1",
        errorName: "Error",
      },
    });
    expect(await deadLetterStore.get("flaky")).toEqual({
      ...refused("flaky", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"),
      status: "failed",
    });
  });

  it("stops before the next letter when the entry's claim can no longer be renewed", async () => {
    const { harness } = await setup();
    const { deadLetterStore } = harness.storage;
    const retried: string[] = [];
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async (letter) => {
          retried.push(letter.id);
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    await deadLetterStore.add(refused("one", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"));
    await deadLetterStore.add(refused("two", "TouchOrder", "o-2", "c-1", "2026-01-01T00:01:00Z"));
    const lost = new Error("lost");
    let renewals = 0;
    const unit = createUnitOfWork({ storage: harness.storage });
    await expect(
      retries.retryAll({
        personId: "c-1",
        unit,
        beforeEach: async () => {
          renewals += 1;
          if (renewals > 1) throw lost;
        },
      }),
    ).rejects.toBe(lost);
    expect(retried).toEqual(["one"]);
  });

  it("leaves a letter the app cannot retry as it is", async () => {
    const { harness } = await setup();
    const { deadLetterStore } = harness.storage;
    const retries = createRestrictedRetries({
      storage: harness.storage,
      retries: {
        retry: async () => {
          throw new DeadLetterNotRetriableError("gone");
        },
      },
      clock: harness.clock,
      logger: harness.logger,
    });
    await deadLetterStore.add(refused("one", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"));
    const unit = createUnitOfWork({ storage: harness.storage });
    await retries.retryAll({ personId: "c-1", unit, beforeEach: async () => {} });
    await unit.commit();
    expect(await deadLetterStore.get("one")).toEqual({
      ...refused("one", "TouchOrder", "o-1", "c-1", "2026-01-01T00:00:00Z"),
      status: "failed",
    });
  });

  it("defers the retry whose letter meets an event newer code wrote by the dispatcher's base delay, counting no attempt, and retries the letter once that code runs", async () => {
    const adapter = memory();
    const ports = { order: { notifier: "silent" } } as const;
    // The entry retries nothing, so one failure counted would drop it.
    const config = { runtime: { policies: { retry: { strategy: "none" as const } } } };
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock } = await createTestApp({ registry, adapter, ports, config, logger });
    const raw = await adapter.createStorage();
    const held = refused("held", "ArchiveOrder", "o-1", "c-1", "2026-01-01T00:00:00Z");
    await app.restrict("c-1", { ground: "accuracy-contested" });
    await raw.deadLetterStore.add(held);
    // Newer code, running beside this one, places the order in a shape this code does not read.
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        {
          id: "placed-ahead",
          aggregateType: "order",
          aggregateId: "o-1",
          version: 1,
          type: "OrderPlaced",
          payload: { total: 5 },
          timestamp: clock.now().toISOString(),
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
    await app.unrestrict("c-1", { notice: "given" });
    const head = await raw.eventStore.lastPosition();
    const due = clock.now().getTime();
    await app.runUntilIdle();

    // The letter's archive met the order: the entry waits the dispatcher's first back-off, its
    // attempts untouched, the letter as it was, with nothing written and nothing given up.
    const executeAt = new Date(due + DEFAULT_BACKOFF_BASE_DELAY_MS).toISOString();
    expect(await raw.scheduler.list()).toMatchObject([
      { dedupeKey: "retry-restricted:c-1", attempts: 0, executeAt },
    ]);
    expect(await raw.deadLetterStore.list()).toEqual([{ ...held, status: "failed" }]);
    expect(await raw.eventStore.lastPosition()).toBe(head);
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command waits for code that knows what newer code wrote",
      fields: expect.objectContaining({
        command: RETRY_RESTRICTED_COMMAND,
        dedupeKey: "retry-restricted:c-1",
        executeAt,
        errorName: "SchemaAheadError",
        errorCode: "SCHEMA_AHEAD",
      }),
    });
    await app.stop();

    // The code that reads it retries the letter.
    const newer = {
      ...registry,
      aggregates: {
        order: {
          ...registry.aggregates.order,
          upcasts: { orderPlaced: { upcasts: [(payload: unknown) => payload] } },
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
    expect(await raw.deadLetterStore.get("held")).toMatchObject({ status: "retried" });
    expect(
      (await raw.eventStore.load({ aggregateType: "order", aggregateId: "o-1" })).events.map(
        ({ type }) => type,
      ),
    ).toEqual(["OrderPlaced", "OrderArchived"]);
    expect(await raw.scheduler.list()).toEqual([]);
    await deployed.app.stop();
  });

  it("defers the retry whose process meets an event newer code wrote while it drains, filing no letter, and resumes the process once that code runs", async () => {
    touchingAhead.clear();
    const adapter = memory();
    const ports = { order: { notifier: "silent" } } as const;
    const { app, clock } = await createTestApp({ registry: billing, adapter, ports });
    const raw = await adapter.createStorage();
    const stream = { aggregateType: "process:order.billing", aggregateId: "o-1" };
    const types = async () => (await raw.eventStore.load(stream)).events.map(({ type }) => type);
    await app.commands.placeOrder?.({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    await app.restrict("c-1", { ground: "accuracy-contested" });
    await app.commands.payOrder?.({ orderId: "o-1", method: "card" });
    await app.runUntilIdle();
    const [held] = await raw.deadLetterStore.list();
    expect(held).toMatchObject({
      kind: "process",
      errorCode: PROCESSING_RESTRICTED,
      person: "c-1",
    });
    // A second payment, parked behind the refused one, whose handler touches an order newer code,
    // running beside this one, places in a shape this code does not read.
    const order = await raw.eventStore.load({ aggregateType: "order", aggregateId: "o-1" });
    const paid = order.events.at(-1);
    if (paid === undefined) throw new Error("no payment");
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: order.events.length,
      events: [{ ...paid, id: "later", version: order.events.length + 1 }],
    });
    await app.runUntilIdle();
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-ahead",
      expectedVersion: 0,
      events: [
        {
          ...paid,
          id: "placed-ahead",
          aggregateId: "o-ahead",
          version: 1,
          type: "OrderPlaced",
          payload: { total: 5 },
          metadata: { ...paid.metadata, schemaVersion: 2 },
        },
      ],
    });
    touchingAhead.add("later");
    await app.unrestrict("c-1", { notice: "given" });
    const due = clock.now().getTime();
    await app.runUntilIdle();

    // The refused payment ran, and the one parked behind it met the order: the entry waits the
    // dispatcher's first back-off, its attempts untouched, the letter failed, and no other filed.
    const executeAt = new Date(due + DEFAULT_BACKOFF_BASE_DELAY_MS).toISOString();
    expect(await raw.scheduler.list()).toMatchObject([
      { dedupeKey: "retry-restricted:c-1", attempts: 0, executeAt },
    ]);
    expect(await raw.deadLetterStore.list()).toEqual([held]);
    expect(await types()).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
      PROCESS_EVENTS.handled,
    ]);
    await app.stop();

    // The code that reads it drains the parked payment, and the process resumes.
    const newer = {
      ...billing,
      aggregates: {
        order: {
          ...billing.aggregates.order,
          upcasts: { orderPlaced: { upcasts: [(payload: unknown) => payload] } },
        },
      },
    } as unknown as Registry;
    const deployed = await createTestApp({ registry: newer, adapter, ports, now: clock.now() });
    deployed.clock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await deployed.app.runUntilIdle();
    expect(await raw.deadLetterStore.get(held?.id ?? "")).toMatchObject({ status: "retried" });
    expect((await types()).slice(-2)).toEqual([PROCESS_EVENTS.handled, PROCESS_EVENTS.resumed]);
    expect((await raw.scheduler.list()).map(({ dedupeKey }) => dedupeKey).sort()).toEqual([
      "process-deadline:order.billing:o-1",
      "process-deadline:order.billing:o-ahead",
    ]);
    expect(await raw.deadLetterStore.list({ status: "failed" })).toEqual([]);
    await deployed.app.stop();
  });
});
