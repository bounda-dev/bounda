import { beforeEach, describe, expect, it } from "vitest";
import {
  ConcurrencyError,
  DeadLetterSettledError,
  IdempotencyKeyTakenError,
  ScheduledClaimLostError,
} from "../../contracts/errors.ts";
import type { Storage, StorageTransaction } from "../adapter.ts";
import type { KeyedPerson } from "../storage/personal-key-store.ts";
import { DEFAULT_PERSONAL_CATEGORY as D } from "../storage/personal-key-store.ts";
import type { NewSubscriberFailure } from "../storage/subscriber-failure-store.ts";
import {
  testKeyedPerson as held,
  pendingEvent,
  testPersonalKey as stored,
  testAnswer,
  testCommand,
  testContext,
  testDeadLetter,
} from "./fixtures.ts";

// When a test resolves a letter.
const resolvedAt = new Date("2026-01-03T00:00:00.000Z");

const failure = (subscriber: string, eventId: string): NewSubscriberFailure => ({
  subscriber,
  position: 7,
  eventId,
  eventType: "OrderPlaced",
  person: null,
  errorName: "Error",
  errorMessage: `failed on ${eventId}`,
  failedAt: "2026-01-02T00:00:00.000Z",
});

export interface StorageTransactionContractArgs {
  readonly create: () => Promise<Storage>;
  /**
   * `false` skips the cases where a write outside a transaction waits on one the test holds open,
   * for a storage whose calls cannot wait on one another, as a Durable Object's called from outside.
   */
  readonly concurrent?: boolean;
}

export interface StorageTransactionContractFunction {
  (args: StorageTransactionContractArgs): void;
}

const now = new Date("2026-01-01T00:00:00.000Z");
const key = { handler: "order.p", eventId: "e1" };
const record = {
  key: "idem-1",
  answer: testAnswer("1"),
  expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  persons: [],
  now,
};

/**
 * The behaviour every `Storage.transact` must exhibit. Call it inside a `describe` of the
 * adapter's test file with a factory that returns fresh, empty storage.
 */
export const storageTransactionContract: StorageTransactionContractFunction = ({
  create,
  concurrent = true,
}) => {
  describe("storage transaction contract", () => {
    let storage: Storage;
    let claimId: string;

    beforeEach(async () => {
      storage = await create();
      const claimed = await storage.inboxLedger.tryClaim({ ...key, now, leaseMs: 1_000 });
      expect(claimed).toBeTypeOf("string");
      claimId = claimed ?? "";
    });

    const everything = (fail: boolean) =>
      storage.transact(async (tx) => {
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        });
        await tx.eventStore.append({
          aggregateType: "payment",
          aggregateId: "9",
          expectedVersion: 0,
          events: [
            pendingEvent({
              aggregateType: "payment",
              aggregateId: "9",
              version: 1,
              type: "PaymentRequested",
            }),
          ],
        });
        await tx.scheduler.schedule({
          dedupeKey: "command:c1",
          command: testCommand("1"),
          executeAt: new Date(now.getTime() + 60_000),
          scheduledAt: new Date(now.getTime() + 60_000),
          context: testContext,
        });
        expect(await tx.deadLetterStore.add(testDeadLetter("dl-1"))).toEqual({
          ...testDeadLetter("dl-1"),
          status: "failed",
        });
        await tx.inboxLedger.complete(key);
        await tx.idempotencyStore.put(record);
        if (fail) throw new Error("boom");
      });

    const nothingWritten = async (): Promise<void> => {
      expect(await storage.eventStore.lastPosition()).toBe(0);
      expect(await storage.scheduler.list()).toEqual([]);
      expect(await storage.deadLetterStore.count()).toBe(0);
      expect((await storage.inboxLedger.get(key))?.status).toBe("pending");
      expect(await storage.idempotencyStore.get({ key: record.key, now })).toBeNull();
    };

    it("writes the events of several streams, the claim, the scheduler entry, the dead letter and the idempotency record together", async () => {
      await everything(false);
      const all = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
      expect(all.map((event) => event.aggregateType)).toEqual(["order", "payment"]);
      expect(all.map((event) => event.position)).toEqual([1, 2]);
      expect((await storage.scheduler.list()).map((entry) => entry.dedupeKey)).toEqual([
        "command:c1",
      ]);
      expect(await storage.deadLetterStore.count()).toBe(1);
      expect((await storage.inboxLedger.get(key))?.status).toBe("succeeded");
      expect(await storage.idempotencyStore.get({ key: record.key, now })).toMatchObject({
        answer: record.answer,
      });
    });

    it("writes nothing when the idempotency key it records is already taken", async () => {
      await storage.idempotencyStore.put({ ...record, answer: testAnswer("first") });
      await expect(
        storage.transact(async (tx) => {
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          });
          await tx.inboxLedger.complete(key);
          await tx.idempotencyStore.put(record);
        }),
      ).rejects.toBeInstanceOf(IdempotencyKeyTakenError);
      expect(await storage.eventStore.lastPosition()).toBe(0);
      expect((await storage.inboxLedger.get(key))?.status).toBe("pending");
      expect(await storage.idempotencyStore.get({ key: record.key, now })).toMatchObject({
        answer: testAnswer("first"),
      });
    });

    it("writes nothing when the work throws", async () => {
      await expect(everything(true)).rejects.toThrow("boom");
      await nothingWritten();
    });

    it("writes nothing when a stream moved past the version an append expected", async () => {
      await expect(
        storage.transact(async (tx) => {
          await tx.inboxLedger.complete(key);
          await tx.personalKeys.add("c-9", D, stored("9"));
          await tx.scheduler.schedule({
            dedupeKey: "command:c1",
            command: testCommand("1"),
            executeAt: new Date(now.getTime() + 60_000),
            scheduledAt: new Date(now.getTime() + 60_000),
            context: testContext,
          });
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 1,
            events: [pendingEvent({ aggregateId: "1", version: 2 })],
          });
        }),
      ).rejects.toBeInstanceOf(ConcurrencyError);
      await nothingWritten();
      expect(await storage.personalKeys.get("c-9", D)).toBeNull();
    });

    it("writes nothing when a reseal after its appends has no JSON, and appends past it as if it never ran", async () => {
      const order = (aggregateId: string) => ({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId, version: 1 })],
      });
      await storage.eventStore.append(order("1"));
      await expect(
        storage.transact(async (tx) => {
          await tx.eventStore.append(order("2"));
          await tx.eventStore.reseal([{ position: 1, payload: { total: 1n }, person: null }]);
        }),
      ).rejects.toThrow();
      const read = async () =>
        (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
          ({ aggregateId, payload }) => ({ aggregateId, payload }),
        );
      const first = { aggregateId: "1", payload: { total: 1 } };
      expect(await read()).toEqual([first]);
      expect(await storage.eventStore.load({ aggregateType: "order", aggregateId: "2" })).toEqual({
        events: [],
        version: 0,
      });

      await storage.eventStore.append({
        ...order("3"),
        events: [pendingEvent({ aggregateId: "3", version: 1, payload: { total: 3 } })],
      });
      expect(await read()).toEqual([first, { aggregateId: "3", payload: { total: 3 } }]);
      expect(
        (await storage.eventStore.load({ aggregateType: "order", aggregateId: "2" })).version,
      ).toBe(0);
    });

    it("writes nothing when the scheduler entry it settles was claimed again", async () => {
      await storage.scheduler.schedule({
        dedupeKey: "command:c1",
        command: testCommand("1"),
        executeAt: now,
        scheduledAt: now,
        context: testContext,
      });
      const [stale] = await storage.scheduler.claimDue({ now, limit: 1, leaseMs: 1_000 });
      const later = new Date(now.getTime() + 1_001);
      expect(
        await storage.scheduler.claimDue({ now: later, limit: 1, leaseMs: 1_000 }),
      ).toHaveLength(1);
      if (stale === undefined) throw new Error("nothing claimed");
      await expect(
        storage.transact(async (tx) => {
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          });
          await tx.inboxLedger.complete(key);
          await tx.scheduler.complete(stale);
        }),
      ).rejects.toBeInstanceOf(ScheduledClaimLostError);
      expect(await storage.eventStore.lastPosition()).toBe(0);
      expect((await storage.inboxLedger.get(key))?.status).toBe("pending");
      expect(await storage.scheduler.list()).toMatchObject([
        { dedupeKey: "command:c1", attempts: 1 },
      ]);
    });

    it("writes nothing when the dead letter it settles was settled first", async () => {
      await storage.deadLetterStore.add(testDeadLetter("d1"));
      await storage.deadLetterStore.updateStatus("d1", "discarded", resolvedAt);
      await expect(
        storage.transact(async (tx) => {
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          });
          await tx.deadLetterStore.updateStatus("d1", "retried", resolvedAt);
        }),
      ).rejects.toBeInstanceOf(DeadLetterSettledError);
      expect(await storage.eventStore.lastPosition()).toBe(0);
      expect((await storage.deadLetterStore.get("d1"))?.status).toBe("discarded");
    });

    it("keeps what a concurrent transaction wrote when it rolls back", async () => {
      await storage.deadLetterStore.add(testDeadLetter("d1"));
      const retry = (dedupeKey: string) =>
        storage.transact(async (tx) => {
          await tx.scheduler.schedule({
            dedupeKey,
            command: testCommand("1"),
            executeAt: new Date(now.getTime() + 60_000),
            scheduledAt: new Date(now.getTime() + 60_000),
            context: testContext,
          });
          await tx.deadLetterStore.updateStatus("d1", "retried", resolvedAt);
        });
      const outcomes = await Promise.allSettled([retry("command:a"), retry("command:b")]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
        reason: expect.any(DeadLetterSettledError),
      });
      expect((await storage.deadLetterStore.get("d1"))?.status).toBe("retried");
      expect(await storage.scheduler.list()).toHaveLength(1);
    });

    it("lets a transaction through that a concurrent one held up and then rolled back", async () => {
      await storage.deadLetterStore.add(testDeadLetter("d1"));
      const outcomes = await Promise.allSettled([
        storage.transact(async (tx) => {
          await tx.deadLetterStore.updateStatus("d1", "retried", resolvedAt);
          await tx.scheduler.complete({ dedupeKey: "unclaimed", revision: 0, claimId: "lost" });
        }),
        storage.transact(async (tx) => {
          await tx.deadLetterStore.updateStatus("d1", "discarded", resolvedAt);
        }),
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "fulfilled"]);
      expect((await storage.deadLetterStore.get("d1"))?.status).toBe("discarded");
    });

    it("lets the work read the events it appended", async () => {
      await storage.transact(async (tx) => {
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        });
        const loaded = await tx.eventStore.load({ aggregateType: "order", aggregateId: "1" });
        expect(loaded.version).toBe(1);
        expect(loaded.events.map((event) => event.version)).toEqual([1]);
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: loaded.version,
          events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
        });
      });
      const loaded = await storage.eventStore.load({ aggregateType: "order", aggregateId: "1" });
      expect(loaded.events.map((event) => [event.version, event.position])).toEqual([
        [1, 1],
        [2, 2],
      ]);
    });

    it("records the category of the keys it adds with the rest, or not at all", async () => {
      await expect(
        storage.transact(async (transaction) => {
          await transaction.personalKeys.add("c-1", "invoices", stored("i"));
          await transaction.personalKeys.add("c-2", "invoices", stored("j"));
          expect(await transaction.personalKeys.recordedCategories()).toEqual(["invoices"]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.recordedCategories()).toEqual([]);
      await storage.transact((transaction) =>
        transaction.personalKeys.add("c-1", "invoices", stored("i")),
      );
      expect(await storage.personalKeys.recordedCategories()).toEqual(["invoices"]);
      await expect(
        storage.transact(async (transaction) => {
          await transaction.personalKeys.add("c-2", "invoices", stored("j"));
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.recordedCategories()).toEqual(["invoices"]);
    });

    it("records the categories it is told to with the rest, or not at all", async () => {
      await expect(
        storage.transact(async (transaction) => {
          await transaction.personalKeys.recordCategories(["marketing", "profile"]);
          expect(await transaction.personalKeys.recordedCategories()).toEqual([
            "marketing",
            "profile",
          ]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.recordedCategories()).toEqual([]);
      await storage.transact((transaction) =>
        transaction.personalKeys.recordCategories(["marketing"]),
      );
      await expect(
        storage.transact(async (transaction) => {
          await transaction.personalKeys.recordCategories(["marketing", "profile"]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.recordedCategories()).toEqual(["marketing"]);
    });

    it("writes checkpoints with the rest, or not at all", async () => {
      await storage.checkpointStore.set("lease", 5);
      await storage.checkpointStore.set("gone", 2);
      const write = (fail: boolean) =>
        storage.transact(async (transaction) => {
          expect(await transaction.checkpointStore.compareAndSet("lease", 5, 9)).toBe(true);
          expect(await transaction.checkpointStore.compareAndSet("lease", 5, 7)).toBe(false);
          await transaction.checkpointStore.set("other", 3);
          await transaction.checkpointStore.remove("gone");
          if (fail) throw new Error("boom");
        });
      const rows = () =>
        Promise.all(["lease", "other", "gone"].map((row) => storage.checkpointStore.get(row)));
      await expect(write(true)).rejects.toThrow("boom");
      expect(await rows()).toEqual([5, 0, 2]);
      await write(false);
      expect(await rows()).toEqual([9, 3, 0]);
    });

    it("records, resolves, reseals and removes subscriber failures with the rest, or not at all", async () => {
      await storage.subscriberFailures.record(failure("projection:kept", "e-1"));
      await storage.subscriberFailures.record(failure("projection:resolved", "e-2"));
      await storage.subscriberFailures.record(failure("projection:resealed", "e-3"));
      const gone = await storage.subscriberFailures.get("projection:kept");
      if (gone === null) throw new Error("the failure was not recorded");
      const write = (fail: boolean) =>
        storage.transact(async (transaction) => {
          await transaction.subscriberFailures.record(failure("projection:new", "e-4"));
          // Read back as committed or as written, depending on the adapter, but read.
          const read = await transaction.subscriberFailures.get("projection:new");
          expect(read === null || read.eventId === "e-4").toBe(true);
          expect(Array.isArray(await transaction.subscriberFailures.list())).toBe(true);
          await transaction.subscriberFailures.resolve("projection:resolved", resolvedAt);
          await transaction.subscriberFailures.reseal("projection:resealed", {
            eventId: "e-3",
            errorMessage: "sealed again",
          });
          expect(await transaction.subscriberFailures.remove(gone, [])).toBe(true);
          if (fail) throw new Error("boom");
        });
      const kept = async () =>
        (await storage.subscriberFailures.list()).map(
          ({ subscriber, eventId, errorMessage, resolvedAt: resolved }) => [
            subscriber,
            eventId,
            errorMessage,
            resolved,
          ],
        );
      const before = await kept();
      await expect(write(true)).rejects.toThrow("boom");
      expect(await kept()).toEqual(before);
      await write(false);
      expect(await kept()).toEqual([
        ["projection:new", "e-4", "failed on e-4", null],
        ["projection:resealed", "e-3", "sealed again", null],
        ["projection:resolved", "e-2", "failed on e-2", resolvedAt.toISOString()],
      ]);
    });

    it("clears subscriber failures with the rest, or not at all", async () => {
      await storage.subscriberFailures.record(failure("projection:a", "e-1"));
      await storage.subscriberFailures.record(failure("projection:b", "e-2"));
      const clear = (fail: boolean) =>
        storage.transact(async (transaction) => {
          await transaction.subscriberFailures.clear();
          if (fail) throw new Error("boom");
        });
      await expect(clear(true)).rejects.toThrow("boom");
      expect((await storage.subscriberFailures.list()).map(({ subscriber }) => subscriber)).toEqual(
        ["projection:a", "projection:b"],
      );
      await clear(false);
      expect(await storage.subscriberFailures.list()).toEqual([]);
    });

    it.skipIf(!concurrent)(
      "keeps the subscriber failure a write outside it recorded meanwhile when it rolls back",
      async () => {
        let outside: Promise<unknown> = Promise.resolve();
        await expect(
          storage.transact(async (transaction) => {
            await transaction.subscriberFailures.record(failure("projection:a", "e-1"));
            outside = storage.subscriberFailures.record(failure("projection:b", "e-2"));
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        await outside;
        expect(await storage.subscriberFailures.get("projection:a")).toBeNull();
        expect(await storage.subscriberFailures.get("projection:b")).toMatchObject({
          eventId: "e-2",
        });
      },
    );

    it.skipIf(!concurrent)(
      "runs one transaction at a time: a checkpoint the work reads is written by no other until it ends",
      async () => {
        await storage.checkpointStore.set("lease", 5);
        let entered = (): void => {};
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let go = (): void => {};
        const gate = new Promise<void>((resolve) => {
          go = resolve;
        });
        const first = storage.transact(async (transaction) => {
          const before = await transaction.checkpointStore.get("lease");
          entered();
          await gate;
          return [before, await transaction.checkpointStore.get("lease")];
        });
        await inside;
        const second = storage.transact((transaction) =>
          transaction.checkpointStore.compareAndSet("lease", 5, 9),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        go();
        expect(await first).toEqual([5, 5]);
        expect(await second).toBe(true);
        expect(await storage.checkpointStore.get("lease")).toBe(9);
      },
    );

    it.skipIf(!concurrent)(
      "keeps the category a write outside it recorded meanwhile when it rolls back",
      async () => {
        let outside: Promise<unknown> = Promise.resolve();
        await expect(
          storage.transact(async (transaction) => {
            await transaction.personalKeys.add("c-1", "invoices", stored("i"));
            outside = storage.personalKeys.add("c-2", "invoices", stored("j"));
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        await outside;
        expect(await storage.personalKeys.recordedCategories()).toEqual(["invoices"]);
        expect((await storage.personalKeys.list("c-2")).map(({ category }) => category)).toEqual([
          "invoices",
        ]);
        expect(await storage.personalKeys.list("c-1")).toEqual([]);
      },
    );

    it("releases a claim with the rest, or not at all", async () => {
      await expect(
        storage.transact(async (tx) => {
          await tx.inboxLedger.release({
            ...key,
            claimId,
            error: "SchemaAheadError (SCHEMA_AHEAD)",
          });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.inboxLedger.get(key)).toMatchObject({ status: "pending", attempts: 1 });
      await storage.transact((tx) =>
        tx.inboxLedger.release({ ...key, claimId, error: "SchemaAheadError (SCHEMA_AHEAD)" }),
      );
      expect(await storage.inboxLedger.get(key)).toMatchObject({
        status: "failed",
        attempts: 0,
        lastError: "SchemaAheadError (SCHEMA_AHEAD)",
      });
    });

    it("adds and removes personal keys with the rest, or not at all", async () => {
      await storage.personalKeys.add("c-1", D, stored("1"));
      const work = async (tx: StorageTransaction) => {
        expect(await tx.personalKeys.remove("c-1", "f-1")).toBe(true);
        expect(await tx.personalKeys.add("c-2", D, stored("2"))).toEqual(stored("2"));
        expect(await tx.personalKeys.get("c-2", D)).toEqual(stored("2"));
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        });
      };
      await expect(
        storage.transact(async (tx) => {
          await work(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.get("c-1", D)).toEqual(stored("1"));
      expect(await storage.personalKeys.get("c-2", D)).toBeNull();
      expect(await storage.eventStore.lastPosition()).toBe(0);
      await storage.transact(work);
      expect(await storage.personalKeys.get("c-1", D)).toBeNull();
      expect(await storage.personalKeys.get("c-2", D)).toEqual(stored("2"));
      expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toHaveLength(1);
    });

    it("supersedes, removes and destroys keys a reseal replaced with the rest, or not at all", async () => {
      const at = "2026-03-01T00:00:00.000Z";
      await storage.personalKeys.add("c-1", D, stored("1"));
      await storage.personalKeys.add("c-2", D, stored("2"));
      await storage.transact(async (tx) => {
        await tx.personalKeys.supersede("c-2", stored("2"), { ...stored("2b"), at });
      });
      const states = async () => ({
        c1: await storage.personalKeys.get("c-1", D),
        c2: await storage.personalKeys.get("c-2", D),
        old1: (await storage.personalKeys.find("c-1", "f-1"))?.successor ?? null,
        old2: (await storage.personalKeys.find("c-2", "f-2"))?.successor ?? null,
        superseded: await storage.personalKeys.countSuperseded(),
        predecessors: await storage.personalKeys.predecessors("c-2", ["f-2b"]),
      });
      const before = await states();
      expect(before).toEqual({
        c1: stored("1"),
        c2: stored("2b"),
        old1: null,
        old2: "f-2b",
        superseded: 1,
        predecessors: ["f-2"],
      });
      const work = async (tx: StorageTransaction) => {
        expect(await tx.personalKeys.supersede("c-1", stored("1"), { ...stored("1b"), at })).toBe(
          true,
        );
        expect(await tx.personalKeys.remove("c-2", "f-2b")).toBe(true);
        expect(await tx.personalKeys.destroySuperseded()).toBe(1);
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        });
      };
      await expect(
        storage.transact(async (tx) => {
          await work(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await states()).toEqual(before);
      await storage.transact(work);
      expect(await states()).toEqual({
        c1: stored("1b"),
        c2: null,
        old1: null,
        old2: null,
        superseded: 0,
        predecessors: [],
      });
      expect(await storage.personalKeys.predecessors("c-1", ["f-1b"])).toEqual(["f-1"]);
    });

    it("destroys the keys a reseal replaced with the rest, or not at all", async () => {
      const at = "2026-03-01T00:00:00.000Z";
      await storage.personalKeys.add("c-1", D, stored("1"));
      await storage.transact((tx) =>
        tx.personalKeys.supersede("c-1", stored("1"), { ...stored("1b"), at }),
      );
      await expect(
        storage.transact(async (tx) => {
          expect(await tx.personalKeys.countSuperseded()).toBe(1);
          expect(await tx.personalKeys.destroySuperseded()).toBe(1);
          expect(await tx.personalKeys.countSuperseded()).toBe(0);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect((await storage.personalKeys.find("c-1", "f-1"))?.key).toEqual(stored("1"));
      expect(await storage.personalKeys.countSuperseded()).toBe(1);
      await storage.transact(async (tx) => {
        await tx.personalKeys.destroySuperseded();
      });
      expect(await storage.personalKeys.find("c-1", "f-1")).toBeNull();
    });

    it("restricts and unrestricts a person with the rest, or not at all", async () => {
      const work = async (tx: StorageTransaction) => {
        expect(
          await tx.persons.restrict("c-1", {
            ground: "accuracy-contested",
            categories: null,
            since: now,
            by: "r-1",
          }),
        ).toBe(true);
        expect(await tx.persons.get("c-1")).toMatchObject({
          person: "c-1",
          restrictedSince: now.toISOString(),
        });
        await tx.eventStore.append({
          aggregateType: "bounda",
          aggregateId: "c-1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateType: "bounda", aggregateId: "c-1", version: 1 })],
        });
      };
      await expect(
        storage.transact(async (tx) => {
          await work(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.persons.get("c-1")).toBeNull();
      expect(await storage.persons.restrictions("c-1")).toEqual([]);
      expect(await storage.eventStore.lastPosition()).toBe(0);
      await storage.transact(work);
      expect((await storage.persons.get("c-1"))?.restrictedSince).toBe(now.toISOString());
      await expect(
        storage.transact(async (tx) => {
          expect(await tx.persons.unrestrict("c-1", await tx.persons.restrictions("c-1"))).toEqual([
            "accuracy-contested",
          ]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect((await storage.persons.get("c-1"))?.restrictedSince).toBe(now.toISOString());
      expect(await storage.persons.restrictions("c-1")).toHaveLength(1);
      await storage.transact(async (tx) => {
        expect(await tx.persons.unrestrict("c-1", await tx.persons.restrictions("c-1"))).toEqual([
          "accuracy-contested",
        ]);
      });
      expect(await storage.persons.restrictions("c-1")).toEqual([]);
      expect(await storage.persons.get("c-1")).toMatchObject({
        person: "c-1",
        restrictedSince: null,
      });
    });

    it("records a person's activity with the rest, or not at all", async () => {
      const activity = {
        person: "c-1",
        position: 3,
        lastActiveAt: now.toISOString(),
        forgottenAt: null,
      };
      await expect(
        storage.transact(async (tx) => {
          await tx.persons.record(activity);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.persons.get("c-1")).toBeNull();
      await storage.transact(async (tx) => {
        await tx.persons.record(activity);
      });
      expect(await storage.persons.listIdle({ limit: 10 })).toEqual([
        {
          person: "c-1",
          restrictedSince: null,
          lastActiveAt: now.toISOString(),
          position: 3,
          forgottenAt: null,
          hold: null,
        },
      ]);
    });

    it("lists every person and every holder of a key through a transaction, as committed", async () => {
      await storage.personalKeys.add("c-1", D, stored("1"));
      await storage.persons.record({
        person: "c-2",
        position: 1,
        lastActiveAt: now.toISOString(),
        forgottenAt: null,
      });
      await storage.transact(async (tx) => {
        expect(await tx.personalKeys.persons({ limit: 10 })).toEqual(["c-1"]);
        expect((await tx.persons.scan({ limit: 10 })).map(({ person }) => person)).toEqual(["c-2"]);
      });
    });

    it("holds a person and a key with the rest, or not at all", async () => {
      const key = stored("1");
      await storage.personalKeys.add("c-1", D, key);
      await storage.persons.record({
        person: "c-1",
        position: 1,
        lastActiveAt: now.toISOString(),
        forgottenAt: null,
      });
      const hold = { until: new Date(now.getTime() + 30_000).toISOString(), attempts: 1 };
      await expect(
        storage.transact(async (tx) => {
          await tx.persons.hold("c-1", now.toISOString(), hold);
          await tx.personalKeys.hold("c-1", key, hold);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect((await storage.persons.get("c-1"))?.hold).toBeNull();
      expect(await storage.personalKeys.listWrappedUnder({ kids: [null], limit: 10 })).toEqual([
        { person: "c-1", category: D, key, hold: null },
      ]);
      await storage.transact(async (tx) => {
        await tx.persons.hold("c-1", now.toISOString(), hold);
        await tx.personalKeys.hold("c-1", key, hold);
        expect(await tx.persons.nextHoldEnd(now)).toEqual(new Date(hold.until));
        expect(await tx.personalKeys.nextHoldEnd({ kids: [null], after: now })).toEqual(
          new Date(hold.until),
        );
        expect(await tx.persons.listIdle({ releasedBy: now, limit: 10 })).toEqual([]);
        expect(
          await tx.personalKeys.listWrappedUnder({ kids: [null], releasedBy: now, limit: 10 }),
        ).toEqual([]);
      });
      expect((await storage.persons.get("c-1"))?.hold).toEqual(hold);
      expect(await storage.personalKeys.listWrappedUnder({ kids: [null], limit: 10 })).toEqual([
        { person: "c-1", category: D, key, hold },
      ]);
    });

    it("forgets a person's snapshots and erases their remembered answers with their key", async () => {
      await storage.personalKeys.add("c-1", D, stored("1"));
      await storage.personalKeys.add("c-2", D, stored("2"));
      const snapshot = (aggregateId: string, persons: readonly KeyedPerson[]) => ({
        aggregateType: "customer",
        aggregateId,
        version: 1,
        fingerprint: "fp",
        state: "[]",
        persons,
      });
      await storage.snapshotStore.put(snapshot("c-1", [held("c-1", "1")]));
      await storage.snapshotStore.put(snapshot("c-2", [held("c-2", "2")]));
      const remembered = {
        key: "req-1",
        answer: testAnswer("req-1"),
        expiresAt: "2026-01-02T00:00:00.000Z",
        persons: [held("c-1", "1")],
        now,
      };
      await storage.idempotencyStore.put(remembered);
      await storage.transact(async (tx) => {
        await tx.personalKeys.remove("c-1", "f-1");
        await tx.snapshotStore.forget("c-1");
        await tx.idempotencyStore.forget("c-1");
      });
      expect((await storage.idempotencyStore.get({ key: "req-1", now }))?.answer).toBeNull();
      expect(await storage.personalKeys.get("c-1", D)).toBeNull();
      expect(await storage.snapshotStore.get(snapshot("c-1", []))).toBeNull();
      expect(await storage.snapshotStore.get(snapshot("c-2", []))).toEqual(
        snapshot("c-2", [held("c-2", "2")]),
      );
    });

    it("cancels a person's scheduled commands and removes their dead letters with the rest, or not at all", async () => {
      const schedule = (dedupeKey: string, person: string) =>
        storage.scheduler.schedule({
          dedupeKey,
          command: testCommand(person),
          executeAt: new Date(now.getTime() + 60_000),
          scheduledAt: new Date(now.getTime() + 60_000),
          context: testContext,
          persons: [held(person, "1")],
        });
      await schedule("command:c1", "c-1");
      await schedule("command:c2", "c-2");
      await storage.deadLetterStore.add({ ...testDeadLetter("d1"), persons: [held("c-1", "1")] });
      await storage.deadLetterStore.add({ ...testDeadLetter("d2"), persons: [held("c-2", "1")] });
      const forget = (tx: StorageTransaction) =>
        Promise.all([tx.scheduler.forget("c-1"), tx.deadLetterStore.forget("c-1")]);
      await expect(
        storage.transact(async (tx) => {
          await forget(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.scheduler.list()).toHaveLength(2);
      expect(await storage.deadLetterStore.count()).toBe(2);
      const [cancelled, removed] = await storage.transact(forget);
      expect(cancelled.map((entry) => entry.dedupeKey)).toEqual(["command:c1"]);
      expect(removed.map((letter) => letter.id)).toEqual(["d1"]);
      expect((await storage.scheduler.list()).map((entry) => entry.dedupeKey)).toEqual([
        "command:c2",
      ]);
      expect((await storage.deadLetterStore.list()).map((letter) => letter.id)).toEqual(["d2"]);
    });

    it("commits events naming a person the same transaction forgets or restricts after appending them", async () => {
      await storage.personalKeys.add("c-1", D, stored("one"));
      await storage.transact(async (tx) => {
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
          persons: [held("c-1", "one")],
          touches: ["c-1"],
        });
        await tx.personalKeys.remove("c-1", "f-one");
        await tx.persons.restrict("c-1", {
          ground: "accuracy-contested",
          categories: null,
          since: now,
          by: "r-2",
        });
      });
      expect(await storage.eventStore.lastPosition()).toBe(1);
      expect(await storage.personalKeys.get("c-1", D)).toBeNull();
      expect((await storage.persons.get("c-1"))?.restrictedSince).not.toBeNull();
    });

    it("forgets the scheduled commands and dead letters of a person that the same transaction wrote", async () => {
      const schedule = (tx: StorageTransaction, dedupeKey: string, person: string) =>
        tx.scheduler.schedule({
          dedupeKey,
          command: testCommand(person),
          executeAt: new Date(now.getTime() + 60_000),
          scheduledAt: new Date(now.getTime() + 60_000),
          context: testContext,
          persons: [held(person, "1")],
        });
      await schedule(storage, "command:c1", "c-1");
      await storage.deadLetterStore.add({ ...testDeadLetter("d1"), persons: [held("c-1", "1")] });
      await storage.deadLetterStore.updateStatus("d1", "discarded", resolvedAt);
      const [cancelled, removed, again] = await storage.transact(async (tx) => {
        await schedule(tx, "command:c1", "c-1");
        await schedule(tx, "command:c1b", "c-1");
        await schedule(tx, "command:c1c", "c-1");
        await tx.scheduler.cancel("command:c1c");
        await schedule(tx, "command:c2", "c-2");
        await tx.deadLetterStore.add({ ...testDeadLetter("d1"), persons: [held("c-1", "1")] });
        await tx.deadLetterStore.add({ ...testDeadLetter("d1b"), persons: [held("c-1", "1")] });
        await tx.deadLetterStore.add({ ...testDeadLetter("d1c"), persons: [held("c-1", "1")] });
        await tx.deadLetterStore.remove("d1c");
        await tx.deadLetterStore.add({ ...testDeadLetter("d2"), persons: [held("c-2", "1")] });
        const forgotten = [
          await tx.scheduler.forget("c-1"),
          await tx.deadLetterStore.forget("c-1"),
        ] as const;
        return [
          ...forgotten,
          [await tx.scheduler.forget("c-1"), await tx.deadLetterStore.forget("c-1")],
        ] as const;
      });
      expect([...cancelled].sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey))).toMatchObject([
        {
          dedupeKey: "command:c1",
          command: testCommand("c-1"),
          attempts: 0,
          persons: [held("c-1", "1")],
        },
        {
          dedupeKey: "command:c1b",
          command: testCommand("c-1"),
          attempts: 0,
          persons: [held("c-1", "1")],
        },
      ]);
      expect(cancelled).toHaveLength(2);
      expect(removed.map(({ id, status }) => [id, status]).sort()).toEqual([
        ["d1", "discarded"],
        ["d1b", "failed"],
      ]);
      expect(again).toEqual([[], []]);
      expect((await storage.scheduler.list()).map((entry) => entry.dedupeKey)).toEqual([
        "command:c2",
      ]);
      expect((await storage.deadLetterStore.list()).map((letter) => letter.id)).toEqual(["d2"]);
    });

    it("leaves no dead letter of a person behind when a forget races the worker giving up their command", async () => {
      await storage.scheduler.schedule({
        dedupeKey: "command:c1",
        command: testCommand("c-1"),
        executeAt: now,
        scheduledAt: now,
        context: testContext,
        persons: [held("c-1", "1")],
      });
      const [claim] = await storage.scheduler.claimDue({ now, limit: 1, leaseMs: 60_000 });
      if (claim === undefined) throw new Error("nothing claimed");
      const [givenUp, forgotten] = await Promise.allSettled([
        storage.transact(async (tx) => {
          await tx.deadLetterStore.add({ ...testDeadLetter("d1"), persons: [held("c-1", "1")] });
          await tx.scheduler.fail({ claim, error: "boom" });
        }),
        storage.transact(async (tx) => ({
          cancelled: await tx.scheduler.forget("c-1"),
          removed: await tx.deadLetterStore.forget("c-1"),
        })),
      ]);
      if (forgotten.status === "rejected") throw forgotten.reason;
      if (givenUp.status === "fulfilled") {
        expect(forgotten.value.removed.map((letter) => letter.id)).toEqual(["d1"]);
      } else {
        expect(givenUp.reason).toBeInstanceOf(ScheduledClaimLostError);
        expect(forgotten.value.cancelled.map((entry) => entry.dedupeKey)).toEqual(["command:c1"]);
      }
      expect(await storage.deadLetterStore.count()).toBe(0);
      expect(await storage.scheduler.list()).toEqual([]);
    });

    it("reseals events, scheduled commands and dead letters with a key it adds, or not at all", async () => {
      await storage.eventStore.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: "customer",
            aggregateId: "c-1",
            version: 1,
            type: "CustomerRegistered",
            payload: { email: "a" },
          }),
        ],
      });
      await storage.scheduler.schedule({
        dedupeKey: "command:c1",
        command: testCommand("c-1", { email: "a" }),
        executeAt: new Date(now.getTime() + 60_000),
        scheduledAt: new Date(now.getTime() + 60_000),
        context: testContext,
      });
      await storage.deadLetterStore.add(testDeadLetter("d1"));
      const sealed = { $personal: { person: "c-1", key: "f-1", iv: "iv", data: "data" } };
      const reseal = async (tx: StorageTransaction) => {
        await tx.personalKeys.add("c-1", D, stored("1"));
        await tx.eventStore.reseal([{ position: 1, payload: { email: sealed }, person: "c-1" }]);
        await tx.scheduler.reseal({
          dedupeKey: "command:c1",
          from: { email: "a" },
          payload: { email: sealed },
          persons: [held("c-1", "1")],
        });
        await tx.deadLetterStore.reseal("d1", { person: "c-1", errorMessage: sealed });
      };
      await expect(
        storage.transact(async (tx) => {
          await reseal(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await storage.personalKeys.get("c-1", D)).toBeNull();
      expect(
        await storage.eventStore.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 }),
      ).toEqual([]);
      expect((await storage.scheduler.list())[0]?.command.payload).toEqual({ email: "a" });
      expect(await storage.deadLetterStore.get("d1")).toMatchObject({
        person: null,
        errorMessage: "boom",
      });

      await storage.transact(reseal);
      expect(await storage.personalKeys.get("c-1", D)).toEqual(stored("1"));
      const [event] = await storage.eventStore.readByPerson({
        person: "c-1",
        afterPosition: 0,
        limit: 10,
      });
      expect(event?.payload).toEqual({ email: sealed });
      expect((await storage.scheduler.listByPerson({ person: "c-1" }))[0]?.command.payload).toEqual(
        {
          email: sealed,
        },
      );
      expect(await storage.deadLetterStore.get("d1")).toMatchObject({
        person: "c-1",
        errorMessage: sealed,
      });
    });

    it("changes and removes dead letters with the rest, or not at all", async () => {
      await storage.deadLetterStore.add(testDeadLetter("d1"));
      await storage.deadLetterStore.add(testDeadLetter("d2"));
      const settle = async (tx: StorageTransaction) => {
        await tx.deadLetterStore.updateStatus("d1", "retried", resolvedAt);
        await tx.deadLetterStore.remove("d2");
      };
      await expect(
        storage.transact(async (tx) => {
          await settle(tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect((await storage.deadLetterStore.get("d1"))?.status).toBe("failed");
      expect(await storage.deadLetterStore.count()).toBe(2);
      await storage.transact(settle);
      expect((await storage.deadLetterStore.get("d1"))?.status).toBe("retried");
      expect(await storage.deadLetterStore.get("d2")).toBeNull();
    });
  });
};
