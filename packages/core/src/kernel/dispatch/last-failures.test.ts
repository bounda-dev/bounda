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
import { createLastFailures } from "./last-failures.ts";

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
  const failing = {
    ...storage.subscriberFailures,
    record: () => Promise.reject(new Error("store is down")),
    resolve: () => Promise.reject(new Error("store is down")),
  };
  const lastFailures = createLastFailures({
    store: failing,
    eventStore: storage.eventStore,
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
      store: storage.subscriberFailures,
      eventStore: storage.eventStore,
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
      store: storage.subscriberFailures,
      eventStore: storage.eventStore,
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
});
