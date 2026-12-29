import { describe, expect, it } from "vitest";
import { pendingEvent, testMetadata } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createMemoryCheckpointStore } from "../../memory/checkpoint-store.ts";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import {
  dropWaitsRows,
  heldBackEvents,
  holdsBack,
  waitingIntentionOf,
  waitsRowOf,
} from "./redaction-waits.ts";

const INTENTION = { eventId: "r-1", forgottenAt: "2026-03-01T00:00:00.000Z" };

// `customer.ContactSet` at version 3, its address personal, and the state of the customer's
// onboarding at version 2, its address personal too.
const aggregates = buildAggregates({
  registry: {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactSet: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ address: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        upcasts: {
          contactSet: {
            upcasts: [(payload: unknown) => payload, (payload: unknown) => payload],
          },
        },
        commands: {},
        policies: {},
        processes: {
          onboarding: {
            module: {
              config: () => ({ startedBy: [] }),
              state: ({ z, personal }: ProcessStateArgs) =>
                z.object({ address: personal(z.string()).nullable().default(null) }),
            },
            handlers: {},
            stateUpcasts: { upcasts: [(state: unknown) => state] },
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const stored = (schemaVersion: number, aggregateType = "customer"): StoredEvent => ({
  ...pendingEvent({
    aggregateType,
    aggregateId: "c-1",
    version: 1,
    type: "ContactSet",
    payload: { address: "Bilbao" },
  }),
  id: "e-1",
  person: "c-1",
  position: 1,
  metadata: { ...testMetadata, schemaVersion },
});

const target = (naming: Partial<Pick<RedactedEvent, "schemaVersion" | "current">>) => ({
  id: "e-1",
  aggregateType: "customer",
  aggregateId: "c-1",
  type: "ContactSet",
  fields: ["address"],
  ...naming,
});

describe("the rows by which a redaction that waits holds the backfill off", () => {
  it("names the intention a row of its own holds, and none of any other row", () => {
    expect(waitingIntentionOf(waitsRowOf(INTENTION, "e-1"))).toEqual(INTENTION);
    for (const row of [
      `redaction-other:${JSON.stringify([INTENTION.forgottenAt, INTENTION.eventId, "e-1"])}`,
      "redaction-waits:not a list",
      "redaction-waits:{}",
      `redaction-waits:${JSON.stringify([INTENTION.forgottenAt, INTENTION.eventId])}`,
      `redaction-waits:${JSON.stringify([1, INTENTION.eventId, "e-1"])}`,
      `redaction-waits:${JSON.stringify([INTENTION.forgottenAt, 1, "e-1"])}`,
    ]) {
      expect(waitingIntentionOf(row), row).toBeNull();
    }
  });

  it("names the events they hold back, but for the intentions given", () => {
    const rows = [
      { subscriber: waitsRowOf(INTENTION, "o-1"), position: 1 },
      { subscriber: waitsRowOf({ ...INTENTION, eventId: "r-2" }, "o-2"), position: 2 },
      { subscriber: "redaction-waits:[]", position: 3 },
      { subscriber: "projection:o-3", position: 3 },
    ];
    expect([...heldBackEvents(rows, new Set())]).toEqual(["o-1", "o-2"]);
    expect([...heldBackEvents(rows, new Set(["r-1"]))]).toEqual(["o-2"]);
  });

  it("drops the rows of the targets it holds back, and writes nothing for the others", async () => {
    const store = createMemoryCheckpointStore();
    await store.set(waitsRowOf(INTENTION, "e-1"), 1);
    const removed: string[] = [];
    await dropWaitsRows({
      checkpoints: {
        get: store.get,
        remove: async (row) => {
          removed.push(row);
          await store.remove(row);
        },
      },
      intention: INTENTION,
      targets: [{ id: "e-1" }, { id: "e-2" }],
    });
    expect(removed).toEqual([waitsRowOf(INTENTION, "e-1")]);
    expect(await store.list()).toEqual([]);
  });

  it("holds the backfill off an event the walk would write past the version the target names its fields in", () => {
    const holds = (event: StoredEvent, naming: Parameters<typeof target>[0]) =>
      holdsBack({ aggregates, target: target(naming), event });
    expect(holds(stored(1), { schemaVersion: 1 })).toBe(true);
    expect(holds(stored(1), { schemaVersion: 3 })).toBe(false);
    expect(holds(stored(1), {})).toBe(false);
    // `current` names them once the event is stored at its version, by code that reads that far.
    expect(holds(stored(1), { schemaVersion: 1, current: { schemaVersion: 3, fields: [] } })).toBe(
      false,
    );
    expect(holds(stored(1), { schemaVersion: 1, current: { schemaVersion: 4, fields: [] } })).toBe(
      true,
    );
    // Stored in its current shape, or of a type this code does not know, it is never rewritten.
    expect(holds(stored(3), { schemaVersion: 1 })).toBe(false);
    expect(holds(stored(1, "gift"), { schemaVersion: 1 })).toBe(false);
  });

  it("holds it off a process's lifecycle event the walk would write past the version of the state the target names its fields in", () => {
    const onboarding = "process:customer.onboarding";
    const lifecycle = (schemaVersion: number): StoredEvent => ({
      ...stored(schemaVersion, onboarding),
      type: "ProcessHandled",
      payload: { state: { address: "Bilbao" }, eventId: "e-0", eventType: "ContactSet" },
      metadata: { ...testMetadata, schemaVersion, system: true },
    });
    const holds = (event: StoredEvent, schemaVersion: number) =>
      holdsBack({
        aggregates,
        target: { ...target({ schemaVersion }), aggregateType: onboarding, type: "ProcessHandled" },
        event,
      });
    expect(holds(lifecycle(1), 1)).toBe(true);
    expect(holds(lifecycle(1), 2)).toBe(false);
    expect(holds(lifecycle(2), 1)).toBe(false);
  });
});
