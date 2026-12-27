import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { Snapshot } from "../../adapter/storage/snapshot-store.ts";
import {
  testKeyedPerson as held,
  pendingEvent,
  testPersonalKey,
} from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { SnapshotError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { gdpr } from "../laws/gdpr.ts";
import { fenceOf } from "../personal-data/fences.ts";
import { NO_STORED_MARKS } from "../personal-data/stored-marks.ts";
import { ATTRIBUTES, METRICS } from "../telemetry.ts";
import { type FakeTelemetry, installFakeTelemetry } from "../telemetry-fake.ts";
import { choosePorts, createRecordingLogger, orderAggregate } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { createAggregateLoader } from "./load-aggregate.ts";
import { serializeFold } from "./snapshot-codec.ts";

let telemetry: FakeTelemetry | undefined;

afterEach(() => {
  telemetry?.restore();
  telemetry = undefined;
});

interface SetUpArgs {
  readonly every?: number;
  readonly verify?: number;
  readonly strict?: boolean;
  readonly snapshots?: boolean;
  readonly fenced?: boolean;
}

const stream = { aggregateType: "order", aggregateId: "1" };
const paid = { status: "paid", total: 10 };

const setUp = async ({
  every = 2,
  verify = 0,
  strict = false,
  snapshots = true,
  fenced = false,
}: SetUpArgs = {}) => {
  telemetry = installFakeTelemetry();
  const evolves = {
    placed: vi.fn(orderAggregate.events.orderPlaced.evolve),
    paid: vi.fn(orderAggregate.events.orderPaid.evolve),
    archived: vi.fn(orderAggregate.events.orderArchived.evolve),
  };
  const registry: Registry = {
    aggregates: {
      order: {
        ...orderAggregate,
        stateFingerprint: "fp",
        events: {
          orderPlaced: { ...orderAggregate.events.orderPlaced, evolve: evolves.placed },
          orderPaid: { ...orderAggregate.events.orderPaid, evolve: evolves.paid },
          orderArchived: { evolve: evolves.archived },
          orderSigned: {
            payload: ({ z, personal, person }: EventPayloadArgs) =>
              z.object({ customerId: person(z.string()), signature: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
      },
    },
    readModels: {},
  };
  const adapter = memory();
  const config = resolveConfig(
    {
      storage: adapter,
      ports: { order: { notifier: "silent" } },
      runtime: snapshots ? { overrides: { order: { snapshot: { every, verify } } } } : {},
    },
    [gdpr],
    null,
  );
  const aggregate = buildAggregates({ registry, ports: choosePorts(registry, config), config })
    .byName.order;
  if (aggregate === undefined) throw new Error("no order aggregate");
  const storage = await adapter.createStorage();
  const snapshotStore = {
    get: vi.fn(storage.snapshotStore.get),
    put: vi.fn(storage.snapshotStore.put),
    remove: vi.fn(storage.snapshotStore.remove),
    forget: vi.fn(storage.snapshotStore.forget),
    clear: vi.fn(storage.snapshotStore.clear),
  };
  const { logger, entries } = createRecordingLogger();
  const loader = createAggregateLoader({
    storedMarks: NO_STORED_MARKS,
    snapshotStore,
    logger,
    strict,
    fenced,
  });
  const append = async (...events: readonly (readonly [number, string, unknown])[]) => {
    await storage.eventStore.append({
      ...stream,
      expectedVersion: (events[0]?.[0] ?? 1) - 1,
      events: events.map(([version, type, payload]) =>
        pendingEvent({ aggregateId: "1", version, type, payload }),
      ),
    });
  };
  await append([1, "OrderPlaced", { total: 10 }], [2, "OrderPaid", { method: "card" }]);
  const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
    ...stream,
    version: 2,
    fingerprint: "fp:1",
    state: serializeFold({ state: paid, created: true, opened: true, openedWithout: null }),
    persons: [],
    ...overrides,
  });
  const load = (eventStore: EventStore = storage.eventStore) =>
    loader.load({ aggregate, aggregateId: "1", eventStore });
  const outcomes = () =>
    (telemetry?.counts ?? [])
      .filter((count) => count.metric === METRICS.snapshots)
      .map((count) => count.attributes[ATTRIBUTES.outcome]);
  const folds = () =>
    (telemetry?.counts ?? [])
      .filter((count) => count.metric === METRICS.foldEvents)
      .map((count) => {
        expect(count.attributes).toEqual({ [ATTRIBUTES.aggregateType]: "order" });
        return count.value;
      });
  return { storage, snapshotStore, evolves, entries, append, snapshot, load, outcomes, folds };
};

describe("createAggregateLoader", () => {
  it("stamps the persons a snapshot names with the head read before it, only when fenced", async () => {
    const fencedSetUp = await setUp({ fenced: true });
    const named = held("c-1", "1");
    await fencedSetUp.storage.personalKeys.add(
      "c-1",
      DEFAULT_PERSONAL_CATEGORY,
      testPersonalKey("1"),
    );
    await fencedSetUp.storage.snapshotStore.put(fencedSetUp.snapshot({ persons: [named] }));
    const { persons } = await fencedSetUp.load();
    expect(persons.map((person) => fenceOf(person))).toEqual([2]);
    const plain = await setUp();
    await plain.storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, testPersonalKey("1"));
    await plain.storage.snapshotStore.put(plain.snapshot({ persons: [held("c-1", "1")] }));
    expect((await plain.load()).persons.map((person) => fenceOf(person))).toEqual([undefined]);
    const missing = await setUp({ fenced: true });
    expect((await missing.load()).persons).toEqual([]);
  });

  it("folds an aggregate without snapshots from its first event, asking no store", async () => {
    const { snapshotStore, load, outcomes, folds } = await setUp({ snapshots: false });
    expect(await load()).toEqual({
      folded: { state: paid, created: true, opened: true, openedWithout: null },
      version: 2,
      persons: [],
      snapshot: null,
      foldedEvents: 2,
    });
    expect(snapshotStore.get).not.toHaveBeenCalled();
    expect(outcomes()).toEqual([]);
    expect(folds()).toEqual([2]);
    expect(telemetry?.instruments).toContainEqual({
      metric: METRICS.foldEvents,
      description: "Events folded into an aggregate's state per load, by aggregate type",
      unit: "{event}",
    });
  });

  it("folds from the first event while a stream has no snapshot", async () => {
    const { load, outcomes, evolves, folds } = await setUp();
    expect(await load()).toMatchObject({
      folded: { state: paid },
      version: 2,
      snapshot: { outcome: "missing", version: null },
      foldedEvents: 2,
    });
    expect(evolves.placed).toHaveBeenCalledTimes(1);
    expect(outcomes()).toEqual(["missing"]);
    expect(folds()).toEqual([2]);
    expect(telemetry?.counts[0]?.attributes).toEqual({
      [ATTRIBUTES.aggregateType]: "order",
      [ATTRIBUTES.outcome]: "missing",
    });
    expect(telemetry?.instruments).toContainEqual({
      metric: METRICS.snapshots,
      description: "Loads of an aggregate with snapshots, by what its snapshot was worth",
      unit: "{load}",
    });
  });

  it("loads from the snapshot only the events after it", async () => {
    const { storage, snapshot, append, load, outcomes, evolves, folds } = await setUp();
    await storage.snapshotStore.put(snapshot());
    await append([3, "OrderArchived", {}]);
    expect(await load()).toEqual({
      folded: { state: paid, created: true, opened: true, openedWithout: null },
      version: 3,
      persons: [],
      snapshot: { outcome: "used", version: 2 },
      foldedEvents: 1,
    });
    expect(folds()).toEqual([1]);
    expect(evolves.placed).not.toHaveBeenCalled();
    expect(evolves.paid).not.toHaveBeenCalled();
    expect(evolves.archived).toHaveBeenCalledTimes(1);
    expect(outcomes()).toEqual(["used"]);
  });

  it("names whose personal data the state holds, with the key its load opened it with", async () => {
    const { storage, snapshot, append, load } = await setUp();
    await storage.personalKeys.add("c-0", DEFAULT_PERSONAL_CATEGORY, testPersonalKey("0"));
    await storage.snapshotStore.put(snapshot({ persons: [held("c-0", "0")] }));
    await append(
      [3, "OrderSigned", { customerId: "c-1", signature: "Ana" }],
      [4, "OrderSigned", { customerId: "c-2", signature: "Bo" }],
    );
    const opening: EventStore = {
      ...storage.eventStore,
      load: async (args) => ({
        ...(await storage.eventStore.load(args)),
        opened: [held("c-1", "1")],
      }),
    };
    expect((await load(opening)).persons).toEqual([
      held("c-0", "0"),
      held("c-1", "1"),
      held("c-2", null),
    ]);
    await storage.snapshotStore.remove(stream);
    expect((await load(opening)).persons).toEqual([held("c-1", "1"), held("c-2", null)]);
  });

  it("ignores, but keeps, a snapshot taken by other code", async () => {
    const { storage, snapshot, load, outcomes, evolves } = await setUp();
    await storage.snapshotStore.put(snapshot({ fingerprint: "fp:2" }));
    expect(await load()).toMatchObject({
      folded: { state: paid },
      version: 2,
      snapshot: { outcome: "stale", version: null },
      foldedEvents: 2,
    });
    expect(evolves.placed).toHaveBeenCalledTimes(1);
    expect(outcomes()).toEqual(["stale"]);
    expect(await storage.snapshotStore.get(stream)).toEqual(snapshot({ fingerprint: "fp:2" }));
  });

  it("drops a snapshot it cannot read and folds from the first event", async () => {
    const { storage, snapshot, load, outcomes, entries } = await setUp();
    await storage.snapshotStore.put(snapshot({ state: "[1]" }));
    expect(await load()).toMatchObject({
      folded: { state: paid },
      version: 2,
      snapshot: { outcome: "unreadable", version: null },
      foldedEvents: 2,
    });
    expect(outcomes()).toEqual(["unreadable"]);
    expect(await storage.snapshotStore.get(stream)).toBeNull();
    expect(entries).toEqual([
      {
        level: "warn",
        message: "snapshot could not be read; the stream is folded from its first event",
        fields: expect.objectContaining({
          ...stream,
          version: 2,
          errorMessage: "not a serialized fold",
        }),
      },
    ]);
  });

  it("counts what a snapshot was worth even when the load then fails", async () => {
    const { storage, snapshot, load, outcomes, folds } = await setUp();
    await storage.snapshotStore.put(snapshot({ state: "[1]" }));
    const failing: EventStore = {
      ...storage.eventStore,
      load: async () => {
        throw new Error("store down");
      },
    };
    await expect(load(failing)).rejects.toThrow("store down");
    expect(outcomes()).toEqual(["unreadable"]);
    expect(folds()).toEqual([]);
  });

  it("drops a snapshot past the stream's head and folds from the first event", async () => {
    const { storage, snapshot, load, outcomes, entries } = await setUp();
    await storage.snapshotStore.put(snapshot({ version: 5 }));
    expect(await load()).toMatchObject({
      folded: { state: paid },
      version: 2,
      snapshot: { outcome: "ahead", version: null },
      foldedEvents: 2,
    });
    expect(outcomes()).toEqual(["ahead"]);
    expect(await storage.snapshotStore.get(stream)).toBeNull();
    expect(entries).toEqual([
      {
        level: "warn",
        message: "snapshot is past the stream's head; the stream is folded from its first event",
        fields: { ...stream, version: 5, head: 2 },
      },
    ]);
  });

  it("checks the share of loads `verify` asks for against the whole stream", async () => {
    const { storage, snapshot, load, outcomes, folds } = await setUp({ verify: 0.5 });
    await storage.snapshotStore.put(snapshot());
    for (let turn = 0; turn < 4; turn += 1) {
      expect(await load()).toMatchObject({ folded: { state: paid }, version: 2, foldedEvents: 0 });
    }
    expect(outcomes()).toEqual(["used", "verified", "used", "verified"]);
    expect(folds()).toEqual([0, 0, 0, 0]);
  });

  it("checks every load in strict mode", async () => {
    const { storage, snapshot, load, outcomes } = await setUp({ strict: true });
    await storage.snapshotStore.put(snapshot());
    await load();
    await load();
    expect(outcomes()).toEqual(["verified", "verified"]);
  });

  it("checks against the stream as it was loaded, not as it moved since", async () => {
    const { storage, snapshot, append, load, outcomes } = await setUp({ verify: 1 });
    await storage.snapshotStore.put(snapshot());
    let moved = false;
    const moving: EventStore = {
      ...storage.eventStore,
      load: async (args) => {
        if (args.fromVersion === undefined && !moved) {
          moved = true;
          await append([3, "OrderPlaced", { total: 99 }]);
        }
        return storage.eventStore.load(args);
      },
    };
    expect(await load(moving)).toEqual({
      folded: { state: paid, created: true, opened: true, openedWithout: null },
      version: 2,
      persons: [],
      snapshot: { outcome: "verified", version: 2 },
      foldedEvents: 0,
    });
    expect(outcomes()).toEqual(["verified"]);
  });

  it("drops a snapshot that folds to another state and answers with the stream's", async () => {
    const { storage, snapshot, append, load, outcomes, entries, evolves, folds } = await setUp({
      verify: 1,
    });
    await storage.snapshotStore.put(
      snapshot({
        state: serializeFold({
          state: { ...paid, total: 99 },
          created: true,
          opened: true,
          openedWithout: null,
        }),
      }),
    );
    await append([3, "OrderArchived", {}]);
    expect(await load()).toEqual({
      folded: { state: paid, created: true, opened: true, openedWithout: null },
      version: 3,
      persons: [],
      snapshot: { outcome: "mismatch", version: null },
      foldedEvents: 3,
    });
    expect(evolves.placed).toHaveBeenCalledTimes(1);
    expect(outcomes()).toEqual(["mismatch"]);
    expect(folds()).toEqual([3]);
    expect(await storage.snapshotStore.get(stream)).toBeNull();
    expect(entries).toEqual([
      {
        level: "error",
        message: "snapshot folds to a state that differs from the stream; dropped",
        fields: { ...stream, version: 2, head: 3 },
      },
    ]);
  });

  it("throws on a snapshot that folds to another state in strict mode", async () => {
    const { storage, snapshot, load, outcomes, entries } = await setUp({ strict: true });
    await storage.snapshotStore.put(
      snapshot({
        state: serializeFold({
          state: paid,
          created: true,
          opened: true,
          openedWithout: "OrderPlaced",
        }),
      }),
    );
    await expect(load()).rejects.toThrow(
      new SnapshotError(
        "Snapshot of order:1 at version 2 folds to a state at version 2 that differs from the stream's; the fold is not a function of the events alone",
      ),
    );
    expect(outcomes()).toEqual(["mismatch"]);
    expect(entries).toEqual([]);
    expect(await storage.snapshotStore.get(stream)).not.toBeNull();
  });
});
