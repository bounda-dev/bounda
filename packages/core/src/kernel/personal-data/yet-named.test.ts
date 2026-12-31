import { describe, expect, it } from "vitest";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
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
  command: {
    personal,
    schemaVersion: 2,
    upcasts: [
      ({ customer, ...rest }: { customer?: string }) => {
        if (customer === "unread") throw new Error("unread");
        return { ...rest, ...(customer !== undefined && { customerId: customer }) };
      },
    ],
  },
});

const declared = {
  aggregates: {
    ...built,
    commandLineage: new Map([
      ["Remind", command({ person: "customerId", fields: ["note"], categories: {} })],
      ["Close", command({ person: null, fields: ["note"], categories: {} })],
      ["Count", command(null)],
    ]),
  },
  processes: { byName: {} },
} as unknown as PlacedValuesArgs;

const yetNamed = createYetNamed(declared);

const ASKED = "2026-06-01T00:00:00.000Z";

const stored = (position: number, of: Partial<StoredEvent> & Pick<StoredEvent, "type">) => ({
  ...pendingEvent({ aggregateId: "o-1", version: 1, type: of.type, payload: of.payload }),
  timestamp: "2026-06-02T00:00:00.000Z",
  id: `e-${position}`,
  position,
  ...of,
});

const storeOf = (events: StoredEvent[]) => {
  let read = 0;
  return {
    events,
    read: () => read,
    lastPosition: async () => events.at(-1)?.position ?? 0,
    readAll: async ({ afterPosition, limit }: { afterPosition: number; limit: number }) => {
      const page = events.filter(({ position }) => position > afterPosition).slice(0, limit);
      read += page.length;
      return page;
    },
  };
};

const placed = (customerId: string) => ({ customerId, note: "ring" });

describe("whether an event that is or may be the person's was written since", () => {
  const isSince = (person: string, of: Partial<StoredEvent> & Pick<StoredEvent, "type">) =>
    createYetNamed(declared).isWrittenSince(storeOf([stored(1, of)]), person, ASKED, 10);

  it("goes by whom it names, or whom its marks do, and by one that marks nothing where it holds their id", async () => {
    const event = { type: "OrderPlaced", payload: placed("c-1") };
    expect(await isSince("c-1", event)).toBe(true);
    expect(await isSince("c-2", event)).toBe(false);
    expect(await isSince("c-1", { ...event, timestamp: ASKED })).toBe(false);
    expect(await isSince("c-2", { ...event, person: "c-2" })).toBe(true);
    expect(await isSince("c-1", { ...event, person: "c-2" })).toBe(false);
    expect(await isSince("c-1", { type: "OrderPlaced", payload: { note: "ring" } })).toBe(false);
    expect(await isSince("c-1", { type: "OrderPaid", payload: { total: 1 } })).toBe(false);
    const unmarked = { type: "OrderPaid", payload: { by: { id: "c-1" }, no: null } };
    expect(await isSince("c-1", unmarked)).toBe(true);
    expect(await isSince("o-1", unmarked)).toBe(true);
    expect(await isSince("by", unmarked)).toBe(true);
    expect(await isSince("0", { ...unmarked, payload: { items: ["a"] } })).toBe(false);
    expect(await isSince("c-2", unmarked)).toBe(false);
    expect(await isSince("c-1", { ...unmarked, timestamp: ASKED })).toBe(false);
  });

  it("takes any that names nobody as anybody's where nothing tells what the code declares", async () => {
    const store = storeOf([stored(1, { type: "OrderPaid", payload: { total: 1 } })]);
    expect(await createYetNamed(null).isWrittenSince(store, "c-1", ASKED, 10)).toBe(true);
  });

  it("takes one its upcasts throw on as anybody's", async () => {
    const throwing = {
      ...declared,
      aggregates: new Proxy(declared.aggregates, {
        get: () => {
          throw new Error("unread");
        },
      }),
    };
    const store = storeOf([stored(1, { type: "OrderPlaced", payload: { note: "ring" } })]);
    expect(await createYetNamed(throwing).isWrittenSince(store, "c-9", ASKED, 10)).toBe(true);
  });

  it("reads back to the first written before, each event once, and what was written meanwhile", async () => {
    const before = "2026-05-01T00:00:00.000Z";
    const store = storeOf(
      Array.from({ length: 40 }, (_, at) =>
        stored(at + 1, {
          type: "OrderPlaced",
          payload: placed(at === 22 ? "c-1" : "c-2"),
          ...(at < 20 && { timestamp: before }),
        }),
      ),
    );
    const yet = createYetNamed(declared);
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(true);
    expect(await yet.isWrittenSince(store, "c-3", ASKED, 5)).toBe(false);
    expect(store.read()).toBeLessThan(40);
    store.events.push(stored(41, { type: "OrderPlaced", payload: placed("c-3") }));
    expect(await yet.isWrittenSince(store, "c-3", ASKED, 5)).toBe(true);
  });

  it("reads again a database that went back", async () => {
    const store = storeOf([
      stored(1, { type: "OrderPlaced", payload: placed("c-2") }),
      stored(2, { type: "OrderPlaced", payload: placed("c-1") }),
    ]);
    const yet = createYetNamed(declared);
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(true);
    store.events.splice(1, 1, {
      ...stored(2, { type: "OrderPlaced", payload: placed("c-2") }),
      id: "other",
    });
    expect(await yet.isWrittenSince(store, "c-1", ASKED, 5)).toBe(false);
    store.events.pop();
    expect(await yet.isWrittenSince(store, "c-2", ASKED, 5)).toBe(true);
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

  it("is of whom its marks name, by its payload or its aggregate, and of whom it holds the id of where it marks nothing", () => {
    const payload = { customerId: "c-1", note: "ring" };
    expect(isOf("c-1", "Remind", payload)).toBe(true);
    expect(isOf("c-2", "Remind", payload)).toBe(false);
    expect(isOf("o-1", "Close", payload)).toBe(true);
    expect(isOf("c-1", "Close", payload)).toBe(false);
    expect(isOf("c-1", "Count", payload)).toBe(true);
    expect(isOf("o-1", "Count", payload)).toBe(true);
    expect(isOf("c-2", "Count", payload)).toBe(false);
    expect(isOf("c-1", "Remind", null)).toBe(false);
  });

  it("is of whom it names in its current shape", () => {
    expect(isOf("c-1", "Remind", { customer: "c-1", note: "ring" }, 1)).toBe(true);
    expect(isOf("c-2", "Remind", { customer: "c-1", note: "ring" }, 1)).toBe(false);
  });

  it("may be anybody's where its upcasts throw, in a shape newer than this code's, or of a command it does not know", () => {
    const payload = { customerId: "c-1", note: "ring" };
    expect(isOf("c-2", "Remind", { customer: "unread" }, 1)).toBe(true);
    expect(isOf("c-2", "Count", payload, 3)).toBe(true);
    expect(isOf("c-2", "Gone", payload)).toBe(true);
  });
});
