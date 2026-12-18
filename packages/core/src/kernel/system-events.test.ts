import { describe, expect, expectTypeOf, it } from "vitest";
import { pendingEvent } from "../adapter/testing/fixtures.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { ConcurrencyError } from "../contracts/errors.ts";
import { createSequentialIdGenerator } from "../contracts/ids.ts";
import { memory } from "../memory/index.ts";
import {
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../modules/bounda-events.ts";
import {
  type AppendSystemEventArgs,
  appendSystemEvent,
  RUNTIME_EVENT_TYPES,
} from "./system-events.ts";

const context = { correlationId: "corr", causationId: "cause", depth: 2 };

const setup = async () => {
  const storage = await memory().createStorage();
  const append = () =>
    appendSystemEvent({
      eventStore: storage.eventStore,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      aggregateType: "order",
      aggregateId: "o-1",
      type: SCHEDULED_COMMAND_FAILED_EVENT,
      payload: { commandType: "PayOrder", error: "boom", attempts: 3 },
      context,
      categories: null,
    });
  return { storage, append };
};

describe("appendSystemEvent", () => {
  it("appends at the end of the stream, marked as a system event", async () => {
    const { storage, append } = await setup();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "o-1", version })),
    });
    const appended = await append();
    expect(appended).toEqual({
      id: "id-1",
      aggregateType: "order",
      aggregateId: "o-1",
      version: 3,
      position: 3,
      type: "ScheduledCommandFailed",
      payload: { commandType: "PayOrder", error: "boom", attempts: 3 },
      timestamp: "2026-01-01T00:00:00.000Z",
      metadata: { ...context, schemaVersion: 1, system: true },
      person: null,
    });
    expect(SCHEDULED_COMMAND_FAILED_EVENT).toBe("ScheduledCommandFailed");
  });

  it("writes only a kind of event on the runtime's list, in the runtime's schema version", async () => {
    expectTypeOf<AppendSystemEventArgs["type"]>().toEqualTypeOf<
      (typeof RUNTIME_EVENT_TYPES)[number]
    >();
    // @ts-expect-error: an app's event is not the runtime's to write
    const other: AppendSystemEventArgs["type"] = "OrderPlaced";
    expect(RUNTIME_EVENT_TYPES).not.toContain(other);
    const { append } = await setup();
    const appended = await append();
    expect(RUNTIME_EVENT_TYPES).toContain(appended.type);
    expect(appended.metadata.schemaVersion).toBe(RUNTIME_SCHEMA_VERSION);
  });

  it("names the person it is given", async () => {
    const storage = await memory().createStorage();
    const appended = await appendSystemEvent({
      eventStore: storage.eventStore,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      aggregateType: "bounda",
      aggregateId: "c-1",
      type: "PersonalDataForgotten",
      payload: {},
      context,
      person: "c-1",
      categories: null,
    });
    expect(appended.person).toBe("c-1");
    expect(
      await storage.eventStore.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 }),
    ).toEqual([appended]);
  });

  it("records the categories its payload names before it appends it, where it is told to", async () => {
    const storage = await memory().createStorage();
    const append = (categories: typeof storage.personalKeys | null) =>
      appendSystemEvent({
        eventStore: storage.eventStore,
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(),
        aggregateType: "bounda",
        aggregateId: "c-1",
        type: "ProcessingRestricted",
        payload: {
          categories: ["marketing"],
          restrictions: [{ ground: "accuracy-contested", categories: ["profile", "marketing"] }],
          recipients: [
            {
              port: "crm",
              implementation: "mailchimp",
              categories: ["contact"],
              retained: ["invoices"],
            },
          ],
        },
        context,
        person: "c-1",
        categories,
      });
    await append(null);
    expect(await storage.personalKeys.recordedCategories()).toEqual([]);
    await append(storage.personalKeys);
    expect(await storage.personalKeys.recordedCategories()).toEqual([
      "contact",
      "invoices",
      "marketing",
      "profile",
    ]);
  });

  it("takes the id and timestamp set before it, when given", async () => {
    const storage = await memory().createStorage();
    const appended = await appendSystemEvent({
      eventStore: storage.eventStore,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      aggregateType: "bounda",
      aggregateId: "c-1",
      type: "PersonalDataForgotten",
      payload: {},
      context,
      identity: { id: "intended", timestamp: "2026-01-02T03:04:05.000Z" },
      categories: null,
    });
    expect(appended.id).toBe("intended");
    expect(appended.timestamp).toBe("2026-01-02T03:04:05.000Z");
  });

  it("lets a stream that moved fail, for the unit of work to run again", async () => {
    const { storage, append } = await setup();
    let appends = 0;
    storage.eventStore.append = async () => {
      appends += 1;
      throw new ConcurrencyError({ streamId: "order:o-1", expectedVersion: 0, actualVersion: 1 });
    };
    await expect(append()).rejects.toBeInstanceOf(ConcurrencyError);
    expect(appends).toBe(1);
  });

  it("reads only the version of the stream, not its events", async () => {
    const { storage, append } = await setup();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "o-1", version: 1 })],
    });
    const load = storage.eventStore.load.bind(storage.eventStore);
    const loaded: number[] = [];
    storage.eventStore.load = async (args) => {
      const result = await load(args);
      loaded.push(result.events.length);
      return result;
    };
    await expect(append()).resolves.toMatchObject({ version: 2 });
    expect(loaded).toEqual([0]);
  });
});
