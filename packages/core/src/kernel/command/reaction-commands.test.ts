import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { boundForgetLedger } from "../personal-data/forget-ledger.ts";
import { createForgetIntentions } from "../personal-data/intention.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { createReactionCommandIds } from "../shared/idempotency-key.ts";
import {
  createKernelHarness,
  createRecordingLogger,
  drained,
  orderRegistry,
  slowJob,
  TEST_TENANT_KID,
  unrecordedCategories,
  withoutLedger,
} from "../test-support.ts";
import { createUnitOfWork } from "../unit-of-work/unit-of-work.ts";
import { scheduledCommandKey } from "./pipeline.ts";
import {
  createReactionCommands,
  ReactionAbandonedError,
  ReactionFinishedError,
} from "./reaction-commands.ts";

const context = { correlationId: "req-1", causationId: "evt-1", depth: 4 };

const personalCategories = buildPersonalCategories({ module: undefined, retention: null });

const setUp = async (registry: Registry = orderRegistry) => {
  const accesses: unknown[] = [];
  const harness = await createKernelHarness({ registry });
  const unit = createUnitOfWork({ storage: harness.storage });
  const { logger, entries } = createRecordingLogger();
  const ids = createSequentialIdGenerator();
  const reaction = createReactionCommands({
    recipients: NO_RECIPIENTS,
    aggregates: harness.aggregates,
    pipeline: harness.pipeline,
    context,
    idempotencyKey: "key-1",
    within: unit,
    logger,
    ids,
    clock: harness.clock,
    intentions: withoutLedger({ ids, clock: harness.clock }),
    maxChainDepth: 5,
    personalCategories,
    batchSize: 10,
    handler: "notifyCustomer",
    recordAccess: async (access) => {
      accesses.push(access);
    },
  });
  return { ...harness, reaction, unit, entries, accesses };
};

const forgottenEvents = async (storage: Storage) =>
  (await storage.eventStore.readAll({ afterPosition: 0, limit: 50 })).filter(
    (event) => event.type === "PersonalDataForgotten",
  );

const withLedger = async (categories = personalCategories, actor?: string) => {
  const accesses: unknown[] = [];
  const harness = await createKernelHarness({ registry: orderRegistry });
  const unit = createUnitOfWork({ storage: harness.storage });
  const recorded: ForgetLedgerEntry[] = [];
  const keysAtRecord: unknown[] = [];
  const ids = createSequentialIdGenerator();
  const { logger, entries } = createRecordingLogger();
  const reaction = createReactionCommands({
    recipients: NO_RECIPIENTS,
    aggregates: harness.aggregates,
    pipeline: harness.pipeline,
    context: actor === undefined ? context : { ...context, actor },
    idempotencyKey: "key-1",
    within: unit,
    logger,
    ids,
    clock: harness.clock,
    personalCategories: categories,
    batchSize: 10,
    intentions: createForgetIntentions({
      categories: unrecordedCategories,
      ledger: boundForgetLedger({
        ledger: {
          readMark: async () => [],
          raiseMark: async () => undefined,
          clear: async () => true,
          fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
          append: async (appended) => {
            recorded.push(...appended);
            keysAtRecord.push(await harness.storage.personalKeys.get("c-1", "default"));
          },
          read: async () => [],
          readLanded: async () => [],
        },
        timeoutMs: 1_000,
        clock: harness.clock,
      }),
      ids,
      clock: harness.clock,
      logger,
    }),
    maxChainDepth: 5,
    handler: "notifyCustomer",
    recordAccess: async (access) => {
      accesses.push(access);
    },
  });
  return { harness, unit, reaction, recorded, keysAtRecord, entries, accesses };
};

describe("createReactionCommands", () => {
  it("dispatches one causal hop deeper, with ids derived from the idempotency key", async () => {
    const { reaction, storage, unit } = await setUp();
    await reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
    await reaction.commands.payOrder?.({ orderId: "o-1", method: "card" }, { delay: "1h" });
    await unit.commit();

    const loaded = await storage.eventStore.load({ aggregateType: "order", aggregateId: "o-1" });
    expect(loaded.events[0]?.metadata).toMatchObject({ correlationId: "req-1", depth: 5 });
    const ids = createReactionCommandIds("key-1");
    expect(await storage.scheduler.list()).toMatchObject([
      { dedupeKey: scheduledCommandKey(ids("PayOrder")) },
    ]);
    expect(reaction.signal.aborted).toBe(false);
  });

  it("keeps a run's commands, immediate and scheduled, in its unit until it commits, as decisions without a position", async () => {
    const { reaction, storage, unit } = await setUp();
    const placed = await reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
    const paid = await reaction.commands.payOrder?.({ orderId: "o-1", method: "card" });
    await reaction.commands.archiveOrder?.({ orderId: "o-1" }, { delay: "1h" });

    expect(placed).toEqual({
      rejected: false,
      scheduled: false,
      aggregateType: "order",
      aggregateId: "o-1",
      version: 1,
      eventIds: ["id-1"],
      eventTypes: ["OrderPlaced"],
    });
    expect(paid).toMatchObject({ scheduled: false, version: 2, eventTypes: ["OrderPaid"] });
    expect(await storage.eventStore.lastPosition()).toBe(0);
    expect(await storage.scheduler.list()).toEqual([]);

    const cancelled: string[] = [];
    storage.scheduler.cancel = async (dedupeKey) => {
      cancelled.push(dedupeKey);
    };
    await reaction.abandon(new Error("too late"));
    expect(cancelled).toEqual([]);
    expect(await storage.scheduler.list()).toEqual([]);
    await unit?.commit();
    const loaded = await storage.eventStore.load({ aggregateType: "order", aggregateId: "o-1" });
    expect(loaded.events.map((event) => [event.type, event.position])).toEqual([
      ["OrderPlaced", 1],
      ["OrderPaid", 2],
    ]);
    expect(await storage.scheduler.list()).toHaveLength(1);
  });

  it("refuses a command dispatched once decided has resolved, naming it, and logs the refusal", async () => {
    const { reaction, unit, entries } = await setUp();
    await reaction.decided();
    const late = reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });

    await expect(late).rejects.toBeInstanceOf(ReactionFinishedError);
    await expect(late).rejects.toMatchObject({
      code: "REACTION_FINISHED",
      command: "PlaceOrder",
      message:
        "Command PlaceOrder was dispatched after its run had finished: dispatch commands while the handler runs",
    });
    expect(
      await unit.eventStore.load({ aggregateType: "order", aggregateId: "o-1" }),
    ).toMatchObject({ events: [] });
    expect(entries).toEqual([
      {
        level: "error",
        message: "command dispatched after its run had finished; refused",
        fields: { command: "PlaceOrder", correlationId: "req-1", causationId: "evt-1" },
      },
    ]);
    expect(reaction.signal.aborted).toBe(false);
  });

  it("leaves no command refused once the run has finished unhandled", async () => {
    const { reaction } = await setUp();
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", record);
    try {
      await reaction.decided();
      void reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
      await drained();
      await drained();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("refuses commands dispatched once decided has rejected", async () => {
    const { reaction } = await setUp();
    void reaction.commands.payOrder?.({ orderId: "o-1", method: "cash" });
    await expect(reaction.decided()).rejects.toThrow(ValidationError);

    await expect(
      reaction.commands.placeOrder?.({ orderId: "o-2", total: 3 }),
    ).rejects.toBeInstanceOf(ReactionFinishedError);
  });

  it("refuses commands with the abandonment when the run was abandoned after decided settled", async () => {
    const { reaction } = await setUp();
    await reaction.decided();
    reaction.abandon(new Error("timed out"));

    await expect(
      reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 }),
    ).rejects.toBeInstanceOf(ReactionAbandonedError);
  });

  it("refuses commands after the run is abandoned, saying why, logs the refusal and aborts its signal", async () => {
    const { reaction, unit, entries } = await setUp();
    const reason = new Error("timed out");

    reaction.abandon(reason);

    expect(reaction.signal.aborted).toBe(true);
    expect(reaction.signal.reason).toBe(reason);
    const refused = reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
    await expect(refused).rejects.toBeInstanceOf(ReactionAbandonedError);
    await expect(refused).rejects.toMatchObject({
      code: "REACTION_ABANDONED",
      message: "The run that dispatched this command was abandoned: timed out",
      cause: reason,
    });
    expect(
      await unit.eventStore.load({ aggregateType: "order", aggregateId: "o-1" }),
    ).toMatchObject({ events: [] });
    expect(entries).toEqual([
      {
        level: "warn",
        message: "command dispatched after its run was abandoned; refused",
        fields: { command: "PlaceOrder", correlationId: "req-1", causationId: "evt-1" },
      },
    ]);
  });

  it("refuses a command after the run is abandoned before validating its payload", async () => {
    const { reaction } = await setUp();
    reaction.abandon(new Error("timed out"));

    await expect(
      reaction.commands.payOrder?.({ orderId: "o-1", method: "cash" }),
    ).rejects.toBeInstanceOf(ReactionAbandonedError);
  });

  it("stops a command still running when the run is abandoned", async () => {
    const { registry, started } = slowJob();
    const { reaction } = await setUp(registry);
    const reason = new Error("timed out");
    const outcome = reaction.commands.runJob?.({ jobId: "j-1" });
    const signal = await started;
    reaction.abandon(reason);

    await expect(outcome).rejects.toMatchObject({ code: "REACTION_ABANDONED", cause: reason });
    expect(signal.reason).toMatchObject({ code: "REACTION_ABANDONED", cause: reason });
    expect(reaction.signal.reason).toBe(reason);
  });

  it("leaves no dispatch the handler did not await unhandled when the run is abandoned", async () => {
    const { registry, started } = slowJob();
    const { reaction } = await setUp(registry);
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", record);
    try {
      void reaction.commands.runJob?.({ jobId: "j-1" });
      await started;
      reaction.abandon(new Error("timed out"));
      void reaction.commands.runJob?.({ jobId: "j-2" });
      await drained();
      await drained();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("keeps the error of a command that failed on its own when the run is then abandoned", async () => {
    const { reaction } = await setUp();
    const failed = reaction.commands.payOrder?.({ orderId: "o-1", method: "cash" });
    await expect(failed).rejects.toThrow(ValidationError);
    reaction.abandon(new Error("timed out"));
    await expect(failed).rejects.toThrow(ValidationError);
  });

  it("resolves a rejected command with its code and message, deciding nothing", async () => {
    const { reaction, storage, unit } = await setUp();
    const paid = await reaction.commands.payOrder?.({ orderId: "o-1", method: "card" });
    await unit.commit();

    expect(paid).toEqual({
      rejected: "NotPlaced",
      message: "Only placed orders can be paid; this one is new",
      aggregateType: "order",
      aggregateId: "o-1",
    });
    expect(await reaction.decided()).toEqual([paid]);
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("waits for the commands the handler did not await, and rejects with the first that failed", async () => {
    const { reaction } = await setUp();
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", record);
    try {
      void reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
      void reaction.commands.payOrder?.({ orderId: "o-2", method: "cash" });
      void reaction.commands.archiveOrder?.({});
      await expect(reaction.decided()).rejects.toThrow("Invalid payload for command PayOrder");
      await drained();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("resolves decided with every decision, those the handler did not await included", async () => {
    const { reaction } = await setUp();
    void reaction.commands.placeOrder?.({ orderId: "o-1", total: 3 });
    void reaction.commands.payOrder?.({ orderId: "o-2", method: "card" });

    const decided = await reaction.decided();
    expect(decided).toHaveLength(2);
    expect(decided).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rejected: false, eventTypes: ["OrderPlaced"] }),
        expect.objectContaining({ rejected: "NotPlaced" }),
      ]),
    );
  });

  it("lets a handler withdraw a command it dispatched without abandoning its run", async () => {
    const { registry, started } = slowJob();
    const { reaction } = await setUp(registry);
    const controller = new AbortController();
    const reason = new Error("no longer needed");
    const outcome = reaction.commands.runJob?.({ jobId: "j-1" }, { signal: controller.signal });
    await started;
    controller.abort(reason);

    await expect(outcome).rejects.toBe(reason);
    expect(reaction.signal.aborted).toBe(false);
    expect(await reaction.decided()).toEqual([]);
  });

  it("still fails the run for a command that failed before the handler withdrew it", async () => {
    const { reaction } = await setUp();
    const controller = new AbortController();
    const failed = reaction.commands.payOrder?.(
      { orderId: "o-1", method: "cash" },
      { signal: controller.signal },
    );
    await expect(failed).rejects.toThrow(ValidationError);
    controller.abort(new Error("no longer needed"));

    await expect(reaction.decided()).rejects.toThrow(ValidationError);
  });

  it("resolves a command dispatched with a delay as not rejected and scheduled", async () => {
    const { reaction } = await setUp();
    expect(await reaction.commands.archiveOrder?.({ orderId: "o-1" }, { delay: "1h" })).toEqual({
      rejected: false,
      scheduled: true,
      aggregateType: "order",
      aggregateId: "o-1",
      executeAt: expect.any(String),
    });
  });

  it("forgets a person when the unit commits, once however often the run names them", async () => {
    const { reaction, storage, unit, entries, accesses } = await setUp();
    await storage.personalKeys.add("c-1", "default", {
      key: "k",
      fingerprint: "f",
      kid: TEST_TENANT_KID,
    });
    await reaction.forget("c-1");
    await reaction.forget("c-1");
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await forgottenEvents(storage)).toEqual([]);
    expect(accesses).toEqual([]);
    await unit.commit();

    // Recorded once the run committed, naming no one, with the handler that asked.
    expect(accesses).toEqual([
      {
        operation: "forget",
        detail: {
          eventId: (await forgottenEvents(storage))[0]?.id,
          reason: "requested",
          whole: true,
          categories: ["default"],
          retained: [],
          expired: [],
          cancelledCommands: 0,
          removedDeadLetters: 0,
          recipients: 0,
          handler: "notifyCustomer",
        },
        actor: undefined,
        persons: [],
        personCount: 1,
        outcome: "ok",
        error: undefined,
      },
    ]);

    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    const [forgotten, ...more] = await forgottenEvents(storage);
    expect(more).toEqual([]);
    expect(forgotten).toMatchObject({
      aggregateType: "bounda",
      aggregateId: "c-1",
      person: "c-1",
      payload: {
        personId: "c-1",
        reason: "requested",
        whole: true,
        categories: ["default"],
        retained: [],
        expired: [],
        cancelledCommands: [],
        removedDeadLetters: [],
      },
      metadata: { correlationId: "req-1", causationId: "evt-1", depth: 5, system: true },
    });
    expect(entries).toContainEqual({
      level: "info",
      message: "personal data forgotten",
      fields: {
        personId: "c-1",
        reason: "requested",
        whole: true,
        categories: ["default"],
        retained: [],
        expired: [],
        destroyedKeys: 1,
        cancelledCommands: 0,
        removedDeadLetters: 0,
      },
    });
  });

  it("records the forgetting's intention in the ledger just before the commit's transaction", async () => {
    const { harness, unit, reaction, recorded, keysAtRecord } = await withLedger();
    await harness.storage.personalKeys.add("c-1", "default", {
      key: "k",
      fingerprint: "f-1",
      kid: TEST_TENANT_KID,
    });
    await reaction.forget("c-1");
    expect(recorded).toEqual([]);
    await unit.commit();
    expect(keysAtRecord).toEqual([{ key: "k", fingerprint: "f-1", kid: TEST_TENANT_KID }]);
    const [forgotten] = await forgottenEvents(harness.storage);
    expect(recorded).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: forgotten?.id,
        forgottenAt: forgotten?.timestamp,
        reason: "requested",
        fingerprints: ["f-1"],
        committed: false,
        waitsForLift: true,
      },
    ]);
  });

  it("names in the forgetting's intention the actor its run reacts under, as its event does", async () => {
    const { harness, unit, reaction, recorded } = await withLedger(personalCategories, "officer-1");
    await reaction.forget("c-1");
    await unit.commit();
    const [forgotten] = await forgottenEvents(harness.storage);
    expect(forgotten?.metadata.actor).toBe("officer-1");
    expect(recorded.map(({ actor }) => actor)).toEqual(["officer-1"]);
  });

  it("forgets after an objection, ending what an earlier forgetting kept that it reaches, apart from a request", async () => {
    const census = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          census: {
            basis: "public-task",
            retention: "1y",
            purposes: ["Count them"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      },
      retention: null,
    });
    const { harness, unit, reaction, recorded } = await withLedger(census);
    await harness.storage.personalKeys.add("c-1", "census", {
      key: "k",
      fingerprint: "f-1",
      kid: TEST_TENANT_KID,
    });
    await harness.storage.personalKeys.retain("c-1", "f-1", {
      since: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    });
    await reaction.forget("c-1", { categories: ["census"], objection: true });
    await reaction.forget("c-1", { categories: ["census"] });
    await unit.commit();
    expect(recorded.map(({ reason, fingerprints }) => [reason, fingerprints])).toEqual([
      ["objection", ["f-1"]],
      ["requested", []],
    ]);
    expect(await harness.storage.personalKeys.list("c-1")).toEqual([]);
    expect((await forgottenEvents(harness.storage)).map(({ payload }) => payload)).toMatchObject([
      { reason: "objection", categories: ["census"], retained: [] },
      { reason: "requested", categories: ["census"], retained: [] },
    ]);
  });

  it("forgets a key given to the person after the intention too, in the same commit", async () => {
    const { harness, unit, reaction, recorded } = await withLedger();
    await reaction.forget("c-1");
    unit.beforeCommit(async () => {
      await harness.storage.personalKeys.add("c-1", "default", {
        key: "k",
        fingerprint: "f-2",
        kid: TEST_TENANT_KID,
      });
    });
    await unit.commit();
    expect(recorded.map(({ fingerprints }) => fingerprints)).toEqual([[]]);
    expect(await harness.storage.personalKeys.get("c-1", "default")).toBeNull();
    const [forgotten] = await forgottenEvents(harness.storage);
    expect(forgotten).toMatchObject({
      id: recorded[0]?.eventId,
      timestamp: recorded[0]?.forgottenAt,
      payload: { reason: "requested", fingerprints: ["f-2"] },
    });
  });

  it("answers nothing more for a forgetting a reconciliation committed under the intention's id", async () => {
    const { harness, unit, reaction, entries, accesses } = await withLedger();
    await reaction.forget("c-1");
    unit.beforeCommit(async () => {
      await harness.storage.eventStore.append({
        aggregateType: "bounda",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "bounda",
            aggregateId: "c-1",
            version: 1,
            type: "PersonalDataForgotten",
            id: "id-1",
            payload: {
              personId: "c-1",
              reason: "requested",
              whole: true,
              categories: ["default"],
              retained: [],
              expired: [],
              cancelledCommands: [],
              removedDeadLetters: [],
            },
          }),
        ],
      });
    });
    await unit.commit();
    expect((await forgottenEvents(harness.storage)).map(({ id }) => id)).toEqual(["id-1"]);
    expect(entries.map(({ message }) => message)).not.toContain("personal data forgotten");
    // The forgetting asked for is done, by the reconciliation: recorded as the one it holds.
    expect(accesses).toMatchObject([
      {
        operation: "forget",
        detail: { eventId: "id-1", handler: "notifyCustomer" },
        outcome: "ok",
      },
    ]);
  });

  it("forgets nobody for a unit that never commits, and records nothing", async () => {
    const { reaction, storage, accesses } = await setUp();
    await storage.personalKeys.add("c-1", "default", {
      key: "k",
      fingerprint: "f",
      kid: TEST_TENANT_KID,
    });
    await reaction.forget("c-1");
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await forgottenEvents(storage)).toEqual([]);
    expect(accesses).toEqual([]);
  });

  it("forgets the categories asked for apart from the person as a whole, once each", async () => {
    const { reaction, storage, unit } = await setUp();
    await reaction.forget("c-1", { categories: ["default"] });
    await reaction.forget("c-1", { categories: ["default"] });
    await reaction.forget("c-1");
    await unit.commit();
    expect((await forgottenEvents(storage)).map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ whole: false, categories: ["default"] }),
      expect.objectContaining({ whole: true, categories: ["default"] }),
    ]);
  });

  it("commits a forgetting whose record fails, and rejects a refusal whose record fails with the record's error", async () => {
    const harness = await createKernelHarness({ registry: orderRegistry });
    const unit = createUnitOfWork({ storage: harness.storage });
    const ids = createSequentialIdGenerator();
    const reaction = createReactionCommands({
      recipients: NO_RECIPIENTS,
      aggregates: harness.aggregates,
      pipeline: harness.pipeline,
      context,
      idempotencyKey: "key-1",
      within: unit,
      logger: createRecordingLogger().logger,
      ids,
      clock: harness.clock,
      intentions: withoutLedger({ ids, clock: harness.clock }),
      maxChainDepth: 5,
      personalCategories,
      batchSize: 10,
      handler: "notifyCustomer",
      recordAccess: async () => {
        throw new Error("audit sink down");
      },
    });
    await expect(reaction.forget("")).rejects.toThrow("audit sink down");
    await reaction.forget("c-1");
    await unit.commit();
    expect(await forgottenEvents(harness.storage)).toHaveLength(1);
  });

  it("refuses a category the app does not have before the unit commits", async () => {
    const { reaction } = await setUp();
    await expect(
      reaction.forget("c-1", { categories: ["profile"] as unknown as ["default"] }),
    ).rejects.toThrow('forget names categories the app does not have: "profile"');
  });

  it("refuses to forget an empty id, and once the run is abandoned or has finished", async () => {
    const { reaction, accesses } = await setUp();
    await expect(reaction.forget("")).rejects.toThrow(
      new ValidationError("forget needs the id of the person", [
        { path: ["personId"], message: "Expected a non-empty string" },
      ]),
    );
    await reaction.decided();
    await expect(reaction.forget("c-1")).rejects.toMatchObject({
      name: "ReactionFinishedError",
      command: "forget",
      message: "forget was called after its run had finished: call it while the handler runs",
    });
    // Each refusal is recorded, naming no one, with what it was refused with.
    expect(accesses).toEqual([
      expect.objectContaining({
        operation: "forget",
        detail: null,
        persons: [],
        personCount: 0,
        outcome: "refused",
        error: expect.objectContaining({ code: "VALIDATION_FAILED" }),
      }),
      expect.objectContaining({
        outcome: "refused",
        error: expect.objectContaining({ name: "ReactionFinishedError" }),
      }),
    ]);

    const harness = await setUp();
    const deepIds = createSequentialIdGenerator();
    const deep = createReactionCommands({
      recipients: NO_RECIPIENTS,
      aggregates: harness.aggregates,
      pipeline: harness.pipeline,
      context: { ...context, depth: 5 },
      idempotencyKey: "key-2",
      within: harness.unit,
      logger: createRecordingLogger().logger,
      ids: deepIds,
      clock: harness.clock,
      intentions: withoutLedger({ ids: deepIds, clock: harness.clock }),
      maxChainDepth: 5,
      personalCategories,
      batchSize: 10,
      handler: "notifyCustomer",
      recordAccess: async () => undefined,
    });
    await expect(deep.forget("c-1")).rejects.toMatchObject({
      code: "CHAIN_DEPTH_EXCEEDED",
      depth: 6,
      maxDepth: 5,
    });

    const abandoned = (await setUp()).reaction;
    abandoned.abandon(new Error("boom"));
    await expect(abandoned.forget("c-1")).rejects.toThrow(ReactionAbandonedError);
  });
});
