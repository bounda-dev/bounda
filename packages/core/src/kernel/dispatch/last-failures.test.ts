import { describe, expect, it } from "vitest";
import { testMetadata } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import {
  createRecordingLogger,
  retiredNote,
  retiredNoteMarks,
  retiredNoteRegistry,
  testWrapping,
} from "../test-support.ts";
import { createLastFailures, FILE_ATTEMPTS } from "./last-failures.ts";

const event: StoredEvent = {
  id: "e-1",
  aggregateType: "order",
  aggregateId: "o-1",
  version: 1,
  position: 4,
  type: "OrderPlaced",
  payload: {},
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: testMetadata,
  person: null,
};

const setUp = async () => {
  const storage = await memory().createStorage();
  const { logger, entries } = createRecordingLogger("omit");
  const keys = testWrapping().over(storage.personalKeys);
  const lastFailures = createLastFailures({
    storage: {
      ...storage,
      subscriberFailures: {
        ...storage.subscriberFailures,
        resolve: () => Promise.reject(new Error("store is down")),
      },
      transact: () => Promise.reject(new Error("store is down")),
    },
    aggregates: buildAggregates({ registry: { aggregates: {}, readModels: {} }, ports: {} }),
    keys,
    logger,
  });
  return { lastFailures, entries };
};

describe("createLastFailures", () => {
  it("logs a failure it could not record or resolve, and never rejects", async () => {
    const { lastFailures, entries } = await setUp();
    const at = new Date("2026-01-01T00:00:00.000Z");
    await lastFailures.record({ subscriber: "projection:x", event, error: new Error("boom"), at });
    await lastFailures.resolve("projection:x", at);
    expect(entries).toEqual([
      {
        level: "error",
        message: "subscriber failure could not be recorded",
        fields: expect.objectContaining({ subscriber: "projection:x", errorName: "Error" }),
      },
      {
        level: "error",
        message: "subscriber failure could not be marked resolved",
        fields: expect.objectContaining({ subscriber: "projection:x", errorName: "Error" }),
      },
    ]);
  });

  it("keeps the text in the clear when the marks name nobody, whoever the store names", async () => {
    const storage = await memory().createStorage();
    const lastFailures = createLastFailures({
      storage,
      aggregates: buildAggregates({ registry: { aggregates: {}, readModels: {} }, ports: {} }),
      keys: testWrapping().over(storage.personalKeys),
      logger: createRecordingLogger("omit").logger,
    });
    await lastFailures.record({
      subscriber: "projection:x",
      event: { ...event, person: "c-9" },
      error: new Error("cannot total 5"),
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(await storage.subscriberFailures.get("projection:x")).toMatchObject({
      person: null,
      errorMessage: "cannot total 5",
    });
  });

  it("names a retired type's failure by the sets the store holds when it records it, not those the start read", async () => {
    const storage = await memory().createStorage();
    const { started, moved } = await retiredNoteMarks(
      storage.eventStore,
      buildAggregates({ registry: retiredNoteRegistry, ports: {} }),
    );
    const lastFailures = createLastFailures({
      storage,
      aggregates: started,
      keys: testWrapping().over(storage.personalKeys),
      logger: createRecordingLogger("omit").logger,
    });
    await moved();
    await lastFailures.record({
      subscriber: "projection:x",
      event: retiredNote,
      error: new Error("cannot read the note"),
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(await storage.subscriberFailures.get("projection:x")).toMatchObject({ person: "o-1" });
  });

  it("files a retired type's failure for whom the sets name when it is filed, though a walk sealed them after they were read", async () => {
    const storage = await memory().createStorage();
    const { started, moved } = await retiredNoteMarks(
      storage.eventStore,
      buildAggregates({ registry: retiredNoteRegistry, ports: {} }),
    );
    // A walk of other code seals the order's set right after the first read, before the write.
    let reads = 0;
    const lastFailures = createLastFailures({
      storage: {
        ...storage,
        eventStore: {
          ...storage.eventStore,
          marksOf: async () => {
            const marks = await storage.eventStore.marksOf();
            reads += 1;
            if (reads === 1) await moved();
            return marks;
          },
        },
      },
      aggregates: started,
      keys: testWrapping().over(storage.personalKeys),
      logger: createRecordingLogger("omit").logger,
    });
    await lastFailures.record({
      subscriber: "projection:x",
      event: retiredNote,
      error: new Error("cannot read the note about a-1"),
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    const failure = await storage.subscriberFailures.get("projection:x");
    expect(failure).toMatchObject({ person: "o-1" });
    expect(failure?.errorMessage).not.toBe("cannot read the note about a-1");
    expect(reads).toBe(2);
  });

  it("logs a failure as not recorded, rather than hold the dispatcher, while the sets it is sealed by keep moving under it", async () => {
    const storage = await memory().createStorage();
    const { started, moved } = await retiredNoteMarks(
      storage.eventStore,
      buildAggregates({ registry: retiredNoteRegistry, ports: {} }),
    );
    // Read before a walk sealed them, every time, while each transaction reads them after.
    const before = await storage.eventStore.marksOf();
    await moved();
    const { logger, entries } = createRecordingLogger();
    let transactions = 0;
    const lastFailures = createLastFailures({
      storage: {
        ...storage,
        eventStore: { ...storage.eventStore, marksOf: async () => before },
        transact: (work) => {
          transactions += 1;
          return storage.transact(work);
        },
      },
      aggregates: started,
      keys: testWrapping().over(storage.personalKeys),
      logger,
    });
    await lastFailures.record({
      subscriber: "projection:x",
      event: retiredNote,
      error: new Error("cannot read the note about a-1"),
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(await storage.subscriberFailures.get("projection:x")).toBeNull();
    expect(transactions).toBe(FILE_ATTEMPTS);
    expect(entries).toEqual([
      {
        level: "error",
        message: "subscriber failure could not be recorded",
        fields: expect.objectContaining({
          subscriber: "projection:x",
          errorMessage: `whom the event ${retiredNote.id} names moved each of the ${FILE_ATTEMPTS} times its failure was filed`,
        }),
      },
    ]);
  });

  it("keeps no failure a transaction that fails after filing it", async () => {
    const storage = await memory().createStorage();
    const { logger, entries } = createRecordingLogger("omit");
    const lastFailures = createLastFailures({
      storage: {
        ...storage,
        transact: (work) =>
          storage.transact(async (transaction) => {
            await work(transaction);
            throw new Error("commit failed");
          }),
      },
      aggregates: buildAggregates({ registry: { aggregates: {}, readModels: {} }, ports: {} }),
      keys: testWrapping().over(storage.personalKeys),
      logger,
    });
    await lastFailures.record({
      subscriber: "projection:x",
      event,
      error: new Error("boom"),
      at: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(await storage.subscriberFailures.get("projection:x")).toBeNull();
    expect(entries.map(({ message }) => message)).toEqual([
      "subscriber failure could not be recorded",
    ]);
  });
});
