import { describe, expect, it } from "vitest";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import type { PlacedValuesArgs } from "./held-records.ts";
import { createYetNamed } from "./yet-named.ts";

const built = buildAggregates({
  registry: {
    aggregates: {
      order: {
        events: {
          orderPlaced: {
            payload: ({ z, personal, person }: EventPayloadArgs) =>
              z.object({ customerId: person(z.string()), note: personal(z.string()) }),
            evolve: () => ({}),
          },
          orderPaid: {
            payload: ({ z }: EventPayloadArgs) => z.object({ total: z.number() }),
            evolve: () => ({}),
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const command = (personal: object | null) => ({
  aggregate: {},
  command: { personal, schemaVersion: 2, upcasts: [(payload: object) => payload] },
});

const yetNamed = createYetNamed({
  aggregates: {
    ...built,
    commandLineage: new Map([
      ["Remind", command({ person: "customerId", fields: ["note"], categories: {} })],
      ["Close", command({ person: null, fields: ["note"], categories: {} })],
      ["Count", command(null)],
    ]),
  },
  processes: { byName: {} },
} as unknown as PlacedValuesArgs);

describe("an event that names nobody yet", () => {
  const isOf = (person: string, type: string, payload: unknown) =>
    yetNamed.event(
      { ...pendingEvent({ aggregateId: "o-1", version: 1, type, payload }), position: 1 },
      person,
    );

  it("is of whom its marks name, and of nobody where it marks nothing or names no one", () => {
    const placed = { customerId: "c-1", note: "ring" };
    expect(isOf("c-1", "OrderPlaced", placed)).toBe(true);
    expect(isOf("c-2", "OrderPlaced", placed)).toBe(false);
    expect(isOf("c-1", "OrderPlaced", { note: "ring" })).toBe(false);
    expect(isOf("c-1", "OrderPaid", { total: 1 })).toBe(false);
  });
});

describe("a stored command that names nobody yet", () => {
  const isOf = (person: string, type: string, payload: unknown, schemaVersion = 2) => {
    const at = "2026-06-01T00:00:00.000Z";
    const entry = {
      dedupeKey: "command:1",
      schemaVersion,
      scheduledAt: at,
      executeAt: at,
      command: { type, aggregateId: "o-1", payload },
    } as unknown as ScheduledCommand;
    const letter = {
      kind: "scheduled",
      eventId: "command:1",
      eventType: type,
      aggregateId: "o-1",
      payload,
      schemaVersion,
      scheduledAt: at,
    } as unknown as StoredDeadLetter;
    const [scheduled, failed] = [
      yetNamed.scheduled(entry, person),
      yetNamed.letter(letter, person),
    ];
    expect(failed).toBe(scheduled);
    return scheduled;
  };

  it("is of whom its marks name, by its payload or its aggregate, and of nobody where it marks nothing", () => {
    const payload = { customerId: "c-1", note: "ring" };
    expect(isOf("c-1", "Remind", payload)).toBe(true);
    expect(isOf("c-2", "Remind", payload)).toBe(false);
    expect(isOf("o-1", "Close", payload)).toBe(true);
    expect(isOf("c-1", "Close", payload)).toBe(false);
    expect(isOf("c-1", "Count", payload)).toBe(false);
    expect(isOf("c-1", "Remind", null)).toBe(false);
  });

  it("may be anybody's in a shape this code does not read as its own, or of a command it does not know", () => {
    const payload = { customerId: "c-1", note: "ring" };
    expect(isOf("c-2", "Remind", payload, 1)).toBe(true);
    expect(isOf("c-2", "Count", payload, 3)).toBe(true);
    expect(isOf("c-2", "Gone", payload)).toBe(true);
  });
});
