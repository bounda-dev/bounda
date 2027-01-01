import { describe, expect, it } from "vitest";
import { createStagedEventStore } from "../../adapter/staged-event-store.ts";
import type { EventStore, PendingEvent } from "../../adapter/storage/event-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError, SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext, Upcasts } from "../../modules/upcast.ts";
import { fieldBuilder } from "../../modules/view.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { gdpr } from "../laws/gdpr.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { choosePorts, defaultPorts, orderAggregateEntry } from "../test-support.ts";
import { contextOf, storedTypeOf } from "./as-stored.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { storedTypesOf } from "./stored-types.ts";
import { keepingUnread, markUnread, unreadOf } from "./unread.ts";
import { upcastPayload, withReadGuard, withUpcasting } from "./upcasting.ts";

interface PlacedV1 {
  readonly total: number;
}

interface PlacedV2 {
  readonly amount: number;
}

interface PlacedV3 {
  readonly money: { readonly amount: number; readonly currency: string };
}

const placedUpcasts = [
  (payload: PlacedV1): PlacedV2 => ({ amount: payload.total }),
  (payload: PlacedV2): PlacedV3 => ({ money: { amount: payload.amount, currency: "EUR" } }),
] satisfies Upcasts<PlacedV3>;

const order = orderAggregateEntry();

const registry = stamped({
  aggregates: {
    order: {
      ...order,
      events: {
        ...order.events,
        orderPlaced: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({
              money: notPersonal(z.object({ amount: z.number(), currency: z.string() })),
            }),
          evolve: ({
            state,
            event,
          }: {
            state: { total: number };
            event: { payload: PlacedV3 };
          }) => ({
            ...state,
            status: "placed" as const,
            total: event.payload.money.amount,
          }),
        },
      },
      upcasts: { orderPlaced: { upcasts: placedUpcasts } },
      retired: { orderNoteAdded: { retired: true } },
      commands: {
        ...order.commands,
        placeOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()), amount: z.number() }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { amount: number } };
              events: { orderPlaced: (payload: PlacedV3) => unknown };
            }) => [
              events.orderPlaced({ money: { amount: command.payload.amount, currency: "EUR" } }),
            ],
          },
        },
      },
    },
  },
  readModels: {},
} satisfies HandBuiltRegistry);

const config = resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null);
const aggregates = buildAggregates({
  registry,
  ports: choosePorts(registry, config),
});

const stored = (
  overrides: Partial<PendingEvent> & { readonly schemaVersion?: number; readonly system?: boolean },
): PendingEvent => ({
  id: overrides.id ?? "e1",
  aggregateType: overrides.aggregateType ?? "order",
  aggregateId: overrides.aggregateId ?? "o-1",
  version: overrides.version ?? 1,
  type: overrides.type ?? "OrderPlaced",
  payload: overrides.payload ?? { total: 10 },
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: {
    correlationId: "c",
    causationId: "c",
    depth: 0,
    schemaVersion: overrides.schemaVersion ?? 1,
    system: overrides.system ?? false,
  },
  person: overrides.person ?? null,
});

const context = {
  type: "OrderPlaced",
  aggregateId: "o-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  version: 4,
};

describe("upcastPayload", () => {
  it("hands every step the context of the event, and lets a step ignore it", () => {
    const seen: unknown[] = [];
    const steps = [
      (payload: { readonly n: number }, given: typeof context) => {
        seen.push(given);
        return { n: payload.n + 1 };
      },
      (payload: { readonly n: number }) => ({ n: payload.n * 2 }),
      (payload: { readonly n: number }, given: typeof context) => {
        seen.push(given);
        return { n: payload.n, version: given.version };
      },
    ];
    expect(upcastPayload(steps, 1, { n: 1 }, context)).toEqual({ n: 4, version: 4 });
    expect(seen).toEqual([context, context]);
  });

  it("runs the upcasts from the stored version on", () => {
    expect(upcastPayload(placedUpcasts, 1, { total: 10 }, context)).toEqual({
      money: { amount: 10, currency: "EUR" },
    });
    expect(upcastPayload(placedUpcasts, 2, { amount: 7 }, context)).toEqual({
      money: { amount: 7, currency: "EUR" },
    });
    expect(
      upcastPayload(placedUpcasts, 3, { money: { amount: 1, currency: "EUR" } }, context),
    ).toEqual({
      money: { amount: 1, currency: "EUR" },
    });
  });
});

describe("withUpcasting", () => {
  it("upcasts what load, loadMany, readOne, readAll and readByPerson return and leaves writes and positions alone", async () => {
    const raw = (await memory().createStorage()).eventStore;
    const store = withUpcasting({ eventStore: raw, aggregates, stored: storedTypesOf([]) });
    const appended = await store.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        stored({ id: "e1", version: 1, payload: { total: 10 }, schemaVersion: 1, person: "c-1" }),
        stored({ id: "e2", version: 2, type: "OrderPaid", payload: { method: "card" } }),
      ],
    });
    expect(appended.events.map((event) => event.payload)).toEqual([
      { total: 10 },
      { method: "card" },
    ]);
    expect(
      (await raw.load({ aggregateType: "order", aggregateId: "o-1" })).events[0]?.payload,
    ).toEqual({ total: 10 });

    const loaded = await store.load({ aggregateType: "order", aggregateId: "o-1" });
    expect(loaded.version).toBe(2);
    expect(loaded.events.map((event) => [event.payload, event.metadata.schemaVersion])).toEqual([
      [{ money: { amount: 10, currency: "EUR" } }, 3],
      [{ method: "card" }, 1],
    ]);
    expect(loaded.events[0]?.person).toBe("c-1");
    expect(
      (await store.readAll({ afterPosition: 0, limit: 10 })).map((event) => event.payload),
    ).toEqual([{ money: { amount: 10, currency: "EUR" } }, { method: "card" }]);
    const stream = { aggregateType: "order", aggregateId: "o-1" };
    expect((await store.readOne({ ...stream, eventId: "e1" }))?.payload).toEqual({
      money: { amount: 10, currency: "EUR" },
    });
    expect(await store.readOne({ ...stream, eventId: "e3" })).toBeNull();
    expect(
      (await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 })).map((event) => [
        event.position,
        event.payload,
      ]),
    ).toEqual([[1, { money: { amount: 10, currency: "EUR" } }]]);
    expect(await store.firstPositions(["c-1", "c-2"])).toEqual(new Map([["c-1", 1]]));
    expect(
      [...(await store.loadMany({ aggregateType: "order", aggregateIds: ["o-1", "o-9"] }))].map(
        ([id, events]) => [id, events.map((event) => event.payload)],
      ),
    ).toEqual([["o-1", [{ money: { amount: 10, currency: "EUR" } }, { method: "card" }]]]);
    expect(await store.lastPosition()).toBe(2);
    await store.reseal([{ position: 2, payload: { method: "cash" }, person: "c-2" }]);
    expect((await raw.readOne({ ...stream, eventId: "e2" }))?.payload).toEqual({ method: "cash" });
    const marked = { aggregateType: "order", type: "OrderNoted", fingerprint: "f-1", marks: null };
    await store.recordMarks({ marks: [marked], at: "2026-01-01T00:00:00.000Z" });
    await store.recordSealed({ sets: [marked], through: 2 });
    expect(await raw.marksOf()).toMatchObject([{ ...marked, sealedThrough: 2 }]);
    const lineage = {
      kind: "event",
      scope: "order",
      name: "OrderNoted",
      identity: "OrderNoted",
      role: "current",
    } as const;
    await store.recordLineage({ names: [lineage] });
    expect(await store.lineageNames()).toEqual([lineage]);
    expect(await raw.lineageNames()).toEqual([lineage]);
  });

  it("hands an upcast the type, aggregate id, timestamp and version of the event it reads, frozen, and nothing else", async () => {
    const contexts: unknown[] = [];
    const spying = buildAggregates({
      registry: {
        ...registry,
        aggregates: {
          order: {
            ...registry.aggregates.order,
            upcasts: {
              orderPlaced: {
                upcasts: [
                  (payload: PlacedV1, given: unknown) => {
                    contexts.push(given);
                    return { amount: payload.total };
                  },
                  (payload: PlacedV2): PlacedV3 => ({
                    money: { amount: payload.amount, currency: "EUR" },
                  }),
                ],
              },
            },
          },
        },
      } as unknown as Registry,
      ports: choosePorts(registry, config),
    });
    const raw = (await memory().createStorage()).eventStore;
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-4",
      expectedVersion: 0,
      events: [stored({ id: "v1", aggregateId: "o-4", person: "c-1" })],
    });
    const store = withUpcasting({ eventStore: raw, aggregates: spying, stored: storedTypesOf([]) });
    await store.load({ aggregateType: "order", aggregateId: "o-4" });
    expect(contexts).toStrictEqual([
      {
        type: "OrderPlaced",
        aggregateId: "o-4",
        timestamp: "2026-01-01T00:00:00.000Z",
        version: 1,
      },
    ]);
    // So no step changes what the next one is handed.
    expect(Object.isFrozen(contexts[0])).toBe(true);
  });

  const opened = async (held: readonly Parameters<typeof stored>[0][] = []) => {
    const raw = (await memory().createStorage()).eventStore;
    for (const [index, event] of held.entries()) {
      await raw.append({
        aggregateType: event.aggregateType ?? "order",
        aggregateId: event.aggregateId ?? `o-${index}`,
        expectedVersion: 0,
        events: [stored({ id: `held-${index}`, aggregateId: `o-${index}`, ...event })],
      });
    }
    return { raw, start: storedTypesOf(await raw.types()) };
  };

  const everyRead = (store: EventStore, aggregateId: string) => [
    () => store.load({ aggregateType: "order", aggregateId }),
    () => store.readOne({ aggregateType: "order", aggregateId, eventId: "ahead" }),
    () => store.readAll({ afterPosition: 0, limit: 10 }),
    () => store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 }),
    () => store.loadMany({ aggregateType: "order", aggregateIds: [aggregateId] }),
  ];

  it("rejects every read of an event written in a schema version past the one this code reads with SCHEMA_AHEAD", async () => {
    const { raw, start } = await opened();
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({ id: "ahead", aggregateId: "o-9", schemaVersion: 4, person: "c-1", payload: {} }),
      ],
    });
    const [kept] = await store.readByPerson(
      keepingUnread({ person: "c-1", afterPosition: 0, limit: 10 }),
    );
    expect(kept).toMatchObject({ id: "ahead", payload: {} });
    expect(unreadOf(kept as StoredEvent)).toMatchObject({ error: { code: "SCHEMA_AHEAD" } });
    for (const read of everyRead(store, "o-9")) {
      const error = await read().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(SchemaAheadError);
      expect(error).toMatchObject({
        code: "SCHEMA_AHEAD",
        eventId: "ahead",
        aggregateType: "order",
        aggregateId: "o-9",
        type: "OrderPlaced",
        position: 1,
        schemaVersion: 4,
        known: 3,
      });
    }
    expect(await store.firstPositions(["c-1"])).toEqual(new Map([["c-1", 1]]));
    expect(await store.lastPosition()).toBe(1);
  });

  it("rejects an event of a version past the one this code reads even when the start saw its kind", async () => {
    const { raw, start } = await opened([{ schemaVersion: 4, payload: {} }]);
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await expect(store.readAll({ afterPosition: 0, limit: 10 })).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      schemaVersion: 4,
      known: 3,
    });
  });

  it("rejects an event of a kind this code has no module for, written after the start, with SCHEMA_AHEAD", async () => {
    const { raw, start } = await opened();
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [stored({ id: "ahead", aggregateId: "o-9", type: "OrderShipped", person: "c-1" })],
    });
    for (const read of everyRead(store, "o-9")) {
      await expect(read()).rejects.toMatchObject({
        code: "SCHEMA_AHEAD",
        type: "OrderShipped",
        schemaVersion: 1,
        known: null,
      });
    }
  });

  it("rejects an event of a kind this code has no module for whatever schema version it names, the first included", async () => {
    const { raw, start } = await opened();
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [stored({ id: "zero", aggregateId: "o-9", type: "OrderShipped", schemaVersion: 0 })],
    });
    await expect(store.readAll({ afterPosition: 0, limit: 10 })).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      eventId: "zero",
      schemaVersion: 0,
      known: null,
    });
  });

  it("reads an event of a kind the catalogue held at the start that no module reads as stored", async () => {
    const { raw, start } = await opened([
      { type: "OrderShipped", payload: { carrier: "post" } },
      { aggregateType: "customer", type: "CustomerRegistered", payload: { name: "Ada" } },
    ]);
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    expect(
      (await store.readAll({ afterPosition: 0, limit: 10 })).map((event) => [
        event.type,
        event.payload,
      ]),
    ).toEqual([
      ["OrderShipped", { carrier: "post" }],
      ["CustomerRegistered", { name: "Ada" }],
    ]);
  });

  it("reads a retired type as stored in whatever schema version wrote it, though the start never saw it, as withReadGuard does", async () => {
    const { raw, start } = await opened();
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({ id: "ahead", aggregateId: "o-9", type: "OrderNoteAdded", person: "c-1" }),
        stored({
          id: "later",
          aggregateId: "o-9",
          version: 2,
          type: "OrderNoteAdded",
          schemaVersion: 7,
          person: "c-1",
          payload: { note: "ring" },
        }),
      ],
    });
    const shape = (event: StoredEvent | null) => [
      event?.id,
      event?.metadata.schemaVersion,
      event?.payload,
    ];
    const both = [
      ["ahead", 1, { total: 10 }],
      ["later", 7, { note: "ring" }],
    ];
    for (const guard of [withUpcasting, withReadGuard]) {
      const store = guard({ eventStore: raw, aggregates, stored: start });
      const stream = { aggregateType: "order", aggregateId: "o-9" };
      expect((await store.load(stream)).events.map(shape)).toEqual(both);
      expect(shape(await store.readOne({ ...stream, eventId: "later" }))).toEqual(both[1]);
      expect((await store.readAll({ afterPosition: 0, limit: 10 })).map(shape)).toEqual(both);
      expect(
        (await store.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 })).map(shape),
      ).toEqual(both);
      expect(
        [...(await store.loadMany({ aggregateType: "order", aggregateIds: ["o-9"] })).values()]
          .flat()
          .map(shape),
      ).toEqual(both);
      expect((await store.readReadable({ afterPosition: 0, limit: 10 })).events.map(shape)).toEqual(
        both,
      );
    }
  });

  it("rejects with a configuration error an event this code cannot read whose kind no Bounda writer recorded, though one near it did", async () => {
    const { raw, start } = await opened();
    // Kinds that each differ from the event's in one part alone.
    const near = [
      { aggregateType: "customer", type: "OrderPlaced", schemaVersion: 4, opened: false },
      { aggregateType: "order", type: "OrderShipped", schemaVersion: 4, opened: false },
      { aggregateType: "order", type: "OrderPlaced", schemaVersion: 3, opened: false },
    ];
    const foreign: EventStore = { ...raw, types: async () => near };
    const store = withUpcasting({ eventStore: foreign, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [stored({ id: "foreign", aggregateId: "o-9", schemaVersion: 4, payload: {} })],
    });
    const error = await store.readAll({ afterPosition: 0, limit: 10 }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(await store.types()).toEqual(near);
    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as Error).message).toBe(
      "Event foreign (order.OrderPlaced of order:o-9, position 1) was written with schema version 4, which this code does not read, and the store's catalogue of event types does not hold its kind: no Bounda writer wrote it. Find what wrote it outside Bounda",
    );
  });

  it("reads the readable events before the first one it cannot read, and tells which one and why", async () => {
    const { raw, start } = await opened([{ payload: { total: 1 } }]);
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({ id: "ahead", aggregateId: "o-9", schemaVersion: 4, payload: { cents: 1 } }),
        stored({ id: "after", aggregateId: "o-9", version: 2, type: "OrderPaid", payload: {} }),
      ],
    });
    const read = await store.readReadable({ afterPosition: 0, limit: 10 });
    expect(read.events.map((event) => [event.id, event.payload])).toEqual([
      ["held-0", { money: { amount: 1, currency: "EUR" } }],
    ]);
    expect(read.unreadable?.event).toMatchObject({
      id: "ahead",
      payload: { cents: 1 },
      metadata: { schemaVersion: 4 },
    });
    expect(read.unreadable?.error).toMatchObject({ code: "SCHEMA_AHEAD", position: 2 });
    expect(await store.readReadable({ afterPosition: 1, limit: 10 })).toMatchObject({
      events: [],
      unreadable: { event: { id: "ahead" } },
    });
    expect(await store.readReadable({ afterPosition: 2, limit: 10 })).toEqual({
      events: [expect.objectContaining({ id: "after" })],
    });
    await expect(store.readAll({ afterPosition: 0, limit: 10 })).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
    });
  });

  it("refuses the runtime's own events, and those of a process, in a version past the runtime's", async () => {
    const { raw, start } = await opened();
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    const system = { system: true, payload: {} };
    await raw.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        stored({
          ...system,
          id: "forgotten",
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          type: PERSONAL_DATA_FORGOTTEN_EVENT,
          schemaVersion: 2,
        }),
      ],
    });
    await expect(
      store.load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: "c-1" }),
    ).rejects.toMatchObject({ code: "SCHEMA_AHEAD", known: 1, schemaVersion: 2 });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({
          ...system,
          id: "failed",
          aggregateId: "o-9",
          type: SCHEDULED_COMMAND_FAILED_EVENT,
          schemaVersion: 2,
        }),
      ],
    });
    await expect(store.load({ aggregateType: "order", aggregateId: "o-9" })).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      known: 1,
    });
  });

  it("hands out as read, never a copy, an event in its current shape and name, of the app or of the runtime", async () => {
    const raw = (await memory().createStorage()).eventStore;
    const events: readonly StoredEvent[] = [
      { ...stored({ type: "OrderPaid", payload: { method: "card" } }), position: 1 },
      {
        ...stored({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          type: PERSONAL_DATA_FORGOTTEN_EVENT,
          payload: { personId: "c-1" },
          system: true,
        }),
        position: 2,
      },
    ];
    for (const event of events) {
      const store = withUpcasting({
        eventStore: { ...raw, readOne: async () => event },
        aggregates,
        stored: storedTypesOf([]),
      });
      const { aggregateType, aggregateId, id } = event;
      expect(await store.readOne({ aggregateType, aggregateId, eventId: id })).toBe(event);
    }
  });

  it("reads the runtime's own events, and a scheduled command's failure, in the runtime's version", async () => {
    const { raw, start } = await opened();
    const store = withUpcasting({ eventStore: raw, aggregates, stored: start });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({
          system: true,
          id: "failed",
          aggregateId: "o-9",
          type: SCHEDULED_COMMAND_FAILED_EVENT,
          payload: { total: 1 },
        }),
      ],
    });
    expect(
      (await store.load({ aggregateType: "order", aggregateId: "o-9" })).events[0]?.payload,
    ).toEqual({ total: 1 });
  });

  it("hands out what the upcasts make of an event as they make it, though it is no record", async () => {
    const listed = buildAggregates({
      registry: {
        aggregates: {
          order: {
            state: { initialState: {} },
            events: {
              orderListed: {
                payload: ({ z, notPersonal }: EventPayloadArgs) =>
                  z.object({ items: notPersonal(z.array(z.string())) }),
                evolve: ({ state }: { readonly state: object }) => state,
              },
            },
            upcasts: {
              orderListed: { upcasts: [({ items }: { items: readonly string[] }) => items] },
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
    const raw = (await memory().createStorage()).eventStore;
    const store = withUpcasting({ eventStore: raw, aggregates: listed, stored: storedTypesOf([]) });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [stored({ type: "OrderListed", payload: { items: ["tea"] } })],
    });

    expect(
      (await store.load({ aggregateType: "order", aggregateId: "o-1" })).events[0]?.payload,
    ).toEqual(["tea"]);
  });
});

describe("an event a store below could not open", () => {
  it("is not upcast: a load fails with what kept it from being read", async () => {
    const raw = (await memory().createStorage()).eventStore;
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [stored({})],
    });
    const error = new Error("does not open");
    const store = withUpcasting({
      eventStore: {
        ...raw,
        load: async (args) => {
          const loaded = await raw.load(args);
          for (const event of loaded.events) markUnread(event, { error });
          return loaded;
        },
      },
      aggregates,
      stored: storedTypesOf([]),
    });
    await expect(store.load({ aggregateType: "order", aggregateId: "o-1" })).rejects.toBe(error);
  });
});

describe("withReadGuard", () => {
  it("returns every event as stored, never upcast, and refuses the same events as withUpcasting", async () => {
    const raw = (await memory().createStorage()).eventStore;
    const store = withReadGuard({ eventStore: raw, aggregates, stored: storedTypesOf([]) });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [stored({ id: "old", payload: { total: 10 } })],
    });
    expect((await store.readAll({ afterPosition: 0, limit: 10 }))[0]).toMatchObject({
      payload: { total: 10 },
      metadata: { schemaVersion: 1 },
    });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-2",
      expectedVersion: 0,
      events: [stored({ id: "ahead", aggregateId: "o-2", schemaVersion: 4 })],
    });
    await expect(store.load({ aggregateType: "order", aggregateId: "o-2" })).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
    });
  });
});

describe("the state a process's lifecycle event carries", () => {
  interface StateV1 {
    readonly amount: number;
  }
  interface StateV2 {
    readonly total: number;
  }
  interface StateV3 {
    readonly total: number;
    readonly currency: string;
  }

  const contexts: UpcastContext[] = [];
  const stateUpcasts = [
    (state: StateV1, given: UpcastContext): StateV2 => {
      contexts.push(given);
      return { total: state.amount };
    },
    (state: StateV2): StateV3 => ({ ...state, currency: "EUR" }),
  ] satisfies Upcasts<StateV3>;

  const process = (upcasts?: readonly unknown[]) => ({
    module: { config: () => ({ startedBy: [] }) },
    handlers: {},
    ...(upcasts === undefined ? {} : { stateUpcasts: { upcasts } }),
  });

  const withProcesses = buildAggregates({
    registry: {
      ...registry,
      aggregates: {
        order: {
          ...registry.aggregates.order,
          processes: { payment: process(stateUpcasts), reminder: process() },
        },
      },
    } as unknown as Registry,
    ports: choosePorts(registry, config),
  });

  const PAYMENT = "process:order.payment";

  const lifecycle = (
    type: string,
    version: number,
    schemaVersion: number,
    payload: object,
    aggregateType = PAYMENT,
  ): PendingEvent =>
    stored({
      id: `${aggregateType}-${version}`,
      aggregateType,
      aggregateId: "o-1",
      version,
      type,
      payload,
      schemaVersion,
      system: true,
    });

  const appended = async (events: readonly PendingEvent[]) => {
    const raw = (await memory().createStorage()).eventStore;
    for (const event of events) {
      const { aggregateType, aggregateId, version } = event;
      await raw.append({
        aggregateType,
        aggregateId,
        expectedVersion: version - 1,
        events: [event],
      });
    }
    return raw;
  };

  it("hands it out upcast from the version it was stored in, each step told the lifecycle event's context, under the state's version, and the rest of the event as stored", async () => {
    contexts.length = 0;
    const raw = await appended([
      lifecycle("ProcessStarted", 1, 1, { state: { amount: 5 }, eventId: "e-1", timeoutAt: "t" }),
      lifecycle("ProcessHandled", 2, 2, { state: { total: 6 }, eventId: "e-2", eventType: "X" }),
      lifecycle("ProcessDeadlineReached", 3, 3, {
        field: "due",
        at: "t",
        state: { total: 7, currency: "USD" },
      }),
      lifecycle("ProcessTimedOut", 4, 1, { state: { amount: 8 } }),
      lifecycle("ProcessCompleted", 5, 1, { eventId: "e-3" }),
    ]);
    const store = withUpcasting({
      eventStore: raw,
      aggregates: withProcesses,
      stored: storedTypesOf([]),
    });

    const { events } = await store.load({ aggregateType: PAYMENT, aggregateId: "o-1" });

    expect(
      events.map(({ type, payload, metadata }) => [type, payload, metadata.schemaVersion]),
    ).toEqual([
      [
        "ProcessStarted",
        { state: { total: 5, currency: "EUR" }, eventId: "e-1", timeoutAt: "t" },
        3,
      ],
      [
        "ProcessHandled",
        { state: { total: 6, currency: "EUR" }, eventId: "e-2", eventType: "X" },
        3,
      ],
      [
        "ProcessDeadlineReached",
        { field: "due", at: "t", state: { total: 7, currency: "USD" } },
        3,
      ],
      ["ProcessTimedOut", { state: { total: 8, currency: "EUR" } }, 3],
      ["ProcessCompleted", { eventId: "e-3" }, 1],
    ]);
    expect(contexts).toEqual([
      {
        type: "ProcessStarted",
        aggregateId: "o-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        version: 1,
      },
      {
        type: "ProcessTimedOut",
        aggregateId: "o-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        version: 4,
      },
    ]);
    // Through the guard of what writes in place, as stored.
    const asStored = withReadGuard({
      eventStore: raw,
      aggregates: withProcesses,
      stored: storedTypesOf([]),
    });
    expect(
      (await asStored.load({ aggregateType: PAYMENT, aggregateId: "o-1" })).events.map(
        ({ payload, metadata }) => [payload, metadata.schemaVersion],
      ),
    ).toEqual(
      (await raw.load({ aggregateType: PAYMENT, aggregateId: "o-1" })).events.map(
        ({ payload, metadata }) => [payload, metadata.schemaVersion],
      ),
    );
  });

  it("refuses a state past the version this code reads with SCHEMA_AHEAD, naming the state's version, and the rest of a lifecycle past the runtime's", async () => {
    const raw = await appended([
      lifecycle("ProcessStarted", 1, 3, { state: { total: 1, currency: "EUR" } }),
      lifecycle("ProcessHandled", 2, 4, { state: { total: 1, currency: "EUR" } }),
    ]);
    const store = withUpcasting({
      eventStore: raw,
      aggregates: withProcesses,
      stored: storedTypesOf([]),
    });
    await expect(store.load({ aggregateType: PAYMENT, aggregateId: "o-1" })).rejects.toThrow(
      new SchemaAheadError({
        eventId: `${PAYMENT}-2`,
        aggregateType: PAYMENT,
        aggregateId: "o-1",
        type: "ProcessHandled",
        position: 2,
        schemaVersion: 4,
        known: 3,
      }).message,
    );
    const reminder = await appended([
      lifecycle("ProcessStarted", 1, 2, { state: {} }, "process:order.reminder"),
      lifecycle("ProcessCompleted", 1, 2, {}, "process:order.gone"),
    ]);
    const guarded = withUpcasting({
      eventStore: reminder,
      aggregates: withProcesses,
      stored: storedTypesOf([]),
    });
    for (const aggregateType of ["process:order.reminder", "process:order.gone"]) {
      await expect(guarded.load({ aggregateType, aggregateId: "o-1" })).rejects.toMatchObject({
        code: "SCHEMA_AHEAD",
        known: 1,
        schemaVersion: 2,
      });
    }
  });

  it("rejects a state its upcast throws on with what it threw, to every load but one keepingUnread, which hands it out as stored and marked, through a unit's staged store too", async () => {
    const unreadable = new Error("the upcast cannot read this state");
    const throwing = buildAggregates({
      registry: {
        ...registry,
        aggregates: {
          order: {
            ...registry.aggregates.order,
            processes: {
              payment: process([
                () => {
                  throw unreadable;
                },
                (state: StateV2): StateV3 => ({ ...state, currency: "EUR" }),
              ]),
            },
          },
        },
      } as unknown as Registry,
      ports: choosePorts(registry, config),
    });
    const raw = await appended([
      {
        ...lifecycle("ProcessStarted", 1, 1, { state: { amount: 5 }, eventId: "e-1" }),
        person: "c-1",
      },
    ]);
    const store = withUpcasting({
      eventStore: raw,
      aggregates: throwing,
      stored: storedTypesOf([]),
    });
    const stream = { aggregateType: PAYMENT, aggregateId: "o-1" };

    await expect(store.load(stream)).rejects.toBe(unreadable);
    const byPerson = { person: "c-1", afterPosition: 0, limit: 10 };
    await expect(store.readByPerson(byPerson)).rejects.toBe(unreadable);
    const [read] = await store.readByPerson(keepingUnread(byPerson));
    expect(unreadOf(read as StoredEvent)).toEqual({ error: unreadable });
    for (const reader of [store, createStagedEventStore(store)]) {
      const [event] = (await reader.load(keepingUnread(stream))).events;
      expect(event?.payload).toEqual({ state: { amount: 5 }, eventId: "e-1" });
      expect(unreadOf(event as StoredEvent)).toEqual({ error: unreadable });
    }
  });

  it("reads one of a process the registry does not have as stored, whatever version wrote it, though the start never saw it", async () => {
    const gone = "process:order.gone";
    const raw = await appended([
      lifecycle("ProcessStarted", 1, 7, { state: { amount: 1 }, eventId: "e-1" }, gone),
    ]);
    for (const guard of [withUpcasting, withReadGuard]) {
      const store = guard({
        eventStore: raw,
        aggregates: withProcesses,
        stored: storedTypesOf([]),
      });
      expect(
        (await store.load({ aggregateType: gone, aggregateId: "o-1" })).events.map(
          ({ payload, metadata }) => [payload, metadata.schemaVersion],
        ),
      ).toEqual([[{ state: { amount: 1 }, eventId: "e-1" }, 7]]);
    }
  });
});

describe("events stored under a former name", () => {
  const contexts: UpcastContext[] = [];
  const renamed = {
    ...registry,
    aggregates: {
      order: {
        ...registry.aggregates.order,
        upcasts: {
          orderPlaced: {
            formerly: ["OrderCreated"],
            upcasts: [
              (payload: PlacedV1, context: UpcastContext): PlacedV2 => {
                contexts.push(context);
                return { amount: payload.total };
              },
              (payload: PlacedV2, context: UpcastContext): PlacedV3 => {
                contexts.push(context);
                return { money: { amount: payload.amount, currency: "EUR" } };
              },
            ],
          },
          orderNoteAdded: { formerly: ["OrderRemarked"] },
        },
      },
    },
  } as unknown as Registry;
  const lineage = buildAggregates({ registry: renamed, ports: choosePorts(registry, config) });

  // `OrderCreated` in versions 1 and 2, then `OrderPlaced` in 3, each its own stream.
  const history = async () => {
    const raw = (await memory().createStorage()).eventStore;
    const held = [
      stored({ id: "v1", aggregateId: "o-1", type: "OrderCreated", payload: { total: 10 } }),
      stored({
        id: "v2",
        aggregateId: "o-2",
        type: "OrderCreated",
        schemaVersion: 2,
        payload: { amount: 7 },
      }),
      stored({
        id: "v3",
        aggregateId: "o-3",
        schemaVersion: 3,
        payload: { money: { amount: 1, currency: "EUR" } },
      }),
    ];
    for (const event of held) {
      await raw.append({
        aggregateType: "order",
        aggregateId: event.aggregateId,
        expectedVersion: 0,
        events: [event],
      });
    }
    contexts.length = 0;
    return { raw, start: storedTypesOf(await raw.types()) };
  };

  it("reads one under its current name, upcast from the version it was stored in, and hands the chain the stored name", async () => {
    const { raw, start } = await history();
    const store = withUpcasting({ eventStore: raw, aggregates: lineage, stored: start });
    const read = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(
      read.map(({ id, type, payload, metadata }) => [id, type, metadata.schemaVersion, payload]),
    ).toEqual([
      ["v1", "OrderPlaced", 3, { money: { amount: 10, currency: "EUR" } }],
      ["v2", "OrderPlaced", 3, { money: { amount: 7, currency: "EUR" } }],
      ["v3", "OrderPlaced", 3, { money: { amount: 1, currency: "EUR" } }],
    ]);
    expect(contexts.map(({ type, aggregateId }) => [type, aggregateId])).toEqual([
      ["OrderCreated", "o-1"],
      ["OrderCreated", "o-1"],
      ["OrderCreated", "o-2"],
    ]);
    expect(read.map(storedTypeOf)).toEqual(["OrderCreated", "OrderCreated", "OrderPlaced"]);
    const stream = { aggregateType: "order", aggregateId: "o-1" };
    expect((await store.load(stream)).events.map((event) => event.type)).toEqual(["OrderPlaced"]);
    expect((await store.readOne({ ...stream, eventId: "v1" }))?.type).toBe("OrderPlaced");
    expect(
      [...(await store.loadMany({ aggregateType: "order", aggregateIds: ["o-2"] })).values()]
        .flat()
        .map((event) => event.type),
    ).toEqual(["OrderPlaced"]);
    expect(
      (await store.readReadable({ afterPosition: 0, limit: 10 })).events.map((event) => event.type),
    ).toEqual(["OrderPlaced", "OrderPlaced", "OrderPlaced"]);
    // The store as written, and its catalogue, keep the stored name.
    expect((await raw.readAll({ afterPosition: 0, limit: 10 })).map((event) => event.type)).toEqual(
      ["OrderCreated", "OrderCreated", "OrderPlaced"],
    );
    expect((await store.types()).map(({ type, schemaVersion }) => [type, schemaVersion])).toEqual([
      ["OrderCreated", 1],
      ["OrderCreated", 2],
      ["OrderPlaced", 3],
    ]);
  });

  it("gives an event read under its current name the context of the name it was stored under", async () => {
    const { raw, start } = await history();
    const [read] = await withReadGuard({
      eventStore: raw,
      aggregates: lineage,
      stored: start,
    }).readAll({ afterPosition: 0, limit: 1 });
    expect(read?.type).toBe("OrderPlaced");
    expect(contextOf(read as StoredEvent)).toEqual({
      type: "OrderCreated",
      aggregateId: "o-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      version: 1,
    });
  });

  it("renames one and nothing else through withReadGuard", async () => {
    const { raw, start } = await history();
    const store = withReadGuard({ eventStore: raw, aggregates: lineage, stored: start });
    const read = await store.readAll({ afterPosition: 0, limit: 10 });
    expect(
      read.map(({ id, type, payload, metadata }) => [id, type, metadata.schemaVersion, payload]),
    ).toEqual([
      ["v1", "OrderPlaced", 1, { total: 10 }],
      ["v2", "OrderPlaced", 2, { amount: 7 }],
      ["v3", "OrderPlaced", 3, { money: { amount: 1, currency: "EUR" } }],
    ]);
    expect(read.map(storedTypeOf)).toEqual(["OrderCreated", "OrderCreated", "OrderPlaced"]);
    expect(contexts).toEqual([]);
  });

  it("reads one of a retired event under the retired name, as stored, in either store", async () => {
    const raw = (await memory().createStorage()).eventStore;
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({
          id: "r1",
          aggregateId: "o-9",
          type: "OrderRemarked",
          schemaVersion: 5,
          payload: { note: "ring" },
        }),
      ],
    });
    for (const guard of [withUpcasting, withReadGuard]) {
      const store = guard({ eventStore: raw, aggregates: lineage, stored: storedTypesOf([]) });
      const [event] = await store.readAll({ afterPosition: 0, limit: 10 });
      expect([event?.type, event?.metadata.schemaVersion, event?.payload]).toEqual([
        "OrderNoteAdded",
        5,
        { note: "ring" },
      ]);
      expect(storedTypeOf(event as StoredEvent)).toBe("OrderRemarked");
    }
  });

  it("refuses one stored in a version past the chain as it refuses the current name", async () => {
    const { raw, start } = await history();
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-9",
      expectedVersion: 0,
      events: [
        stored({
          id: "ahead",
          aggregateId: "o-9",
          type: "OrderCreated",
          schemaVersion: 4,
          payload: {},
        }),
      ],
    });
    for (const guard of [withUpcasting, withReadGuard]) {
      const store = guard({ eventStore: raw, aggregates: lineage, stored: start });
      await expect(
        store.load({ aggregateType: "order", aggregateId: "o-9" }),
      ).rejects.toMatchObject({
        code: "SCHEMA_AHEAD",
        type: "OrderCreated",
        schemaVersion: 4,
        known: 3,
      });
    }
    const foreign: EventStore = { ...raw, types: async () => [] };
    await expect(
      withUpcasting({ eventStore: foreign, aggregates: lineage, stored: start }).load({
        aggregateType: "order",
        aggregateId: "o-9",
      }),
    ).rejects.toThrow(ConfigurationError);
  });

  it("hands a chain that merges two types the name each event was stored under, so it reads each apart", async () => {
    const merged = {
      ...registry,
      aggregates: {
        order: {
          ...registry.aggregates.order,
          events: {
            ...registry.aggregates.order.events,
            orderContactSet: { evolve: ({ state }: { state: object }) => state },
          },
          upcasts: {
            ...registry.aggregates.order.upcasts,
            orderContactSet: {
              formerly: ["OrderAddressSet"],
              merged: ["OrderPhoneSet"],
              upcasts: [
                (payload: { readonly value: string }, { type }: UpcastContext) =>
                  type === "OrderAddressSet"
                    ? { address: payload.value }
                    : { phone: payload.value },
              ],
            },
          },
        },
      },
    } as unknown as Registry;
    const raw = (await memory().createStorage()).eventStore;
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        stored({ id: "a", type: "OrderAddressSet", payload: { value: "1 Main St" } }),
        stored({ id: "p", version: 2, type: "OrderPhoneSet", payload: { value: "555" } }),
      ],
    });
    const store = withUpcasting({
      eventStore: raw,
      aggregates: buildAggregates({ registry: merged, ports: choosePorts(registry, config) }),
      stored: storedTypesOf(await raw.types()),
    });
    expect(
      (await store.load({ aggregateType: "order", aggregateId: "o-1" })).events.map(
        ({ type, payload }) => [type, payload],
      ),
    ).toEqual([
      ["OrderContactSet", { address: "1 Main St" }],
      ["OrderContactSet", { phone: "555" }],
    ]);
  });

  it("reads the types the runtime's own events copied under their current names, and leaves them as stored through withReadGuard", async () => {
    const raw = (await memory().createStorage()).eventStore;
    const redacted = {
      personId: "c-1",
      events: [
        {
          id: "v1",
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderCreated",
          fields: ["note"],
        },
        {
          id: "v3",
          aggregateType: "order",
          aggregateId: "o-3",
          type: "OrderPlaced",
          fields: ["note"],
        },
      ],
      categories: [],
      cancelledCommands: [],
      removedDeadLetters: [],
    };
    await raw.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        stored({
          id: "r",
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          type: PERSONAL_DATA_REDACTED_EVENT,
          payload: redacted,
        }),
      ],
    });
    const parked = {
      eventId: "v1",
      eventType: "OrderCreated",
      aggregateType: "order",
      aggregateId: "o-1",
    };
    await raw.append({
      aggregateType: "process:order.fulfilment",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        stored({
          id: "h",
          aggregateType: "process:order.fulfilment",
          type: "ProcessHandled",
          payload: { state: {}, eventId: "v1", eventType: "OrderCreated" },
        }),
        stored({
          id: "k",
          aggregateType: "process:order.fulfilment",
          version: 2,
          type: "ProcessEventParked",
          payload: parked,
        }),
      ],
    });
    const processes = {
      byName: {
        "order.fulfilment": {
          startedBy: new Set(["order.OrderPlaced"]),
          completedBy: new Set<string>(),
          handlers: {},
        },
      },
    } as unknown as Pick<ProcessesRuntime, "byName">;
    const start = storedTypesOf(await raw.types());
    const payloads = async (store: EventStore) =>
      (await store.readAll({ afterPosition: 0, limit: 10 })).map((event) => event.payload);
    expect(
      await payloads(
        withUpcasting({ eventStore: raw, aggregates: lineage, stored: start, processes }),
      ),
    ).toEqual([
      { ...redacted, events: [{ ...redacted.events[0], type: "OrderPlaced" }, redacted.events[1]] },
      { state: {}, eventId: "v1", eventType: "OrderPlaced" },
      { ...parked, eventType: "OrderPlaced" },
    ]);
    expect(
      await payloads(
        withReadGuard({ eventStore: raw, aggregates: lineage, stored: start, processes }),
      ),
    ).toEqual([redacted, { state: {}, eventId: "v1", eventType: "OrderCreated" }, parked]);
  });
});

describe("an app over events stored with an older shape", () => {
  it("folds them, projects them, rebuilds from them and writes new ones with the current version", async () => {
    const adapter = memory();
    const raw = await adapter.createStorage();
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [stored({ id: "old", payload: { total: 42 }, schemaVersion: 1 })],
    });
    const seen: unknown[] = [];
    const appRegistry = stamped({
      ...registry,
      readModels: {
        totals: {
          view: {
            fields: ({ f }) => ({
              orderId: f.string().primaryKey().notPersonal(),
              amount: f.number(),
            }),
          },
          projections: {
            order: {
              orderPlaced: {
                project: async ({
                  event,
                  table,
                }: {
                  event: {
                    aggregateId: string;
                    payload: PlacedV3;
                    metadata: { schemaVersion: number };
                  };
                  table: { upsert: (row: object) => Promise<void> };
                }) => {
                  seen.push(event.metadata.schemaVersion);
                  await table.upsert({
                    orderId: event.aggregateId,
                    amount: event.payload.money.amount,
                  });
                },
              },
            },
          },
          queries: {},
        },
      },
    } satisfies HandBuiltRegistry);
    const app = await createApp({
      registry: appRegistry,
      config: { storage: adapter, ports: defaultPorts(appRegistry) },
    });
    await expect(app.commands.payOrder({ orderId: "o-1", method: "card" })).resolves.toMatchObject({
      version: 2,
    });
    await app.commands.placeOrder({ orderId: "o-2", amount: 5 });
    await app.runUntilIdle();

    const { events } = await raw.eventStore.load({ aggregateType: "order", aggregateId: "o-2" });
    expect(events[0]).toMatchObject({
      payload: { money: { amount: 5, currency: "EUR" } },
      metadata: { schemaVersion: 3 },
    });
    expect(seen).toEqual([3, 3]);
    const table = (
      await adapter.createReadModel<{ orderId: string; amount: number }>({
        name: "totals",
        fields: { orderId: fieldBuilder.string().primaryKey(), amount: fieldBuilder.number() },
        logger: silentLogger,
      })
    ).table;
    expect(await table.findMany({ orderBy: { field: "orderId", direction: "asc" } })).toEqual([
      { orderId: "o-1", amount: 42 },
      { orderId: "o-2", amount: 5 },
    ]);
    await app.stop();

    await table.delete({ orderId: "o-1" });
    expect(
      await rebuildReadModel({
        registry: appRegistry,
        config: { storage: adapter, ports: defaultPorts(appRegistry) },
        name: "totals",
      }),
    ).toMatchObject({ events: 2, position: 3 });
  });

  it("reads them from its global stream as they were stored, even one from newer code", async () => {
    const adapter = memory();
    const raw = await adapter.createStorage();
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [stored({ id: "old", payload: { total: 42 }, schemaVersion: 1 })],
    });
    const app = await createApp({
      registry,
      config: { storage: adapter, ports: defaultPorts(registry) },
    });
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-3",
      expectedVersion: 0,
      events: [
        stored({ id: "newer", aggregateId: "o-3", payload: { cents: 1 }, schemaVersion: 4 }),
      ],
    });
    await app.commands.placeOrder({ orderId: "o-2", amount: 5 });

    expect(
      (await app.events.read()).map((event) => [
        event.aggregateId,
        event.payload,
        event.metadata.schemaVersion,
      ]),
    ).toEqual([
      ["o-1", { total: 42 }, 1],
      ["o-3", { cents: 1 }, 4],
      ["o-2", { money: { amount: 5, currency: "EUR" } }, 3],
    ]);
    await app.stop();
  });
});
