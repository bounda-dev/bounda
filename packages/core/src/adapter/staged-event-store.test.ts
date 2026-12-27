import { describe, expect, it } from "vitest";
import { ConcurrencyError } from "../contracts/errors.ts";
import { createMemoryEventStore } from "../memory/event-store.ts";
import { createStagedEventStore } from "./staged-event-store.ts";
import type { EventStore, LineageRole } from "./storage/event-store.ts";
import { testKeyedPerson as held, pendingEvent } from "./testing/fixtures.ts";

const order = { aggregateType: "order", aggregateId: "1" };
const customer = { aggregateType: "customer", aggregateId: "1" };

const setUp = async () => {
  const base = createMemoryEventStore();
  await base.append({
    ...order,
    expectedVersion: 0,
    events: [pendingEvent({ aggregateId: "1", version: 1 })],
  });
  await base.append({
    ...customer,
    expectedVersion: 0,
    events: [
      pendingEvent({
        aggregateType: "customer",
        aggregateId: "1",
        version: 1,
        type: "CustomerRegistered",
      }),
    ],
  });
  return { base, staged: createStagedEventStore(base) };
};

describe("createStagedEventStore", () => {
  it("adds to the base store's kinds those its appends and reseals stage, none for a reseal that gives no version or of a position the base does not hold", async () => {
    const { base, staged } = await setUp();
    const kinds = async (store: Pick<EventStore, "types">) =>
      (await store.types())
        .map(
          ({ aggregateType, type, schemaVersion }) => `${aggregateType}.${type}@${schemaVersion}`,
        )
        .sort();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    await staged.reseal([
      { position: 1, payload: {}, person: null, schemaVersion: 2 },
      { position: 2, payload: {}, person: null },
      { position: 0, payload: {}, person: null, schemaVersion: 3 },
      { position: 9, payload: {}, person: null, schemaVersion: 4 },
    ]);
    expect(await kinds(staged)).toEqual([
      "customer.CustomerRegistered@1",
      "order.OrderPaid@1",
      "order.OrderPlaced@1",
      "order.OrderPlaced@2",
    ]);
    expect(await kinds(base)).toEqual(["customer.CustomerRegistered@1", "order.OrderPlaced@1"]);
  });

  it("stages a reseal given what it read only while the base holds the event as read, answering the positions it left", async () => {
    const { base, staged } = await setUp();
    const [placed, registered] = await base.readAll({ afterPosition: 0, limit: 10 });
    const as = (payload: unknown, schemaVersion = 1) => ({ payload, schemaVersion });
    expect(
      await staged.reseal([
        { position: 1, payload: { sealed: 1 }, person: null, from: as(placed?.payload) },
        { position: 2, payload: { sealed: 2 }, person: null, from: as(registered?.payload, 2) },
        { position: 1, payload: { sealed: 3 }, person: null, from: as({ other: true }) },
        { position: 3, payload: { sealed: 4 }, person: null, from: as({}) },
        { position: 9, payload: { sealed: 5 }, person: null },
      ]),
    ).toEqual([2, 1, 3]);
    expect(staged.reseals().map(({ payload }) => payload)).toEqual([{ sealed: 1 }, { sealed: 5 }]);
  });

  it("reads a person's events, their first position and many streams from the base store alone, as it reads the global stream", async () => {
    const { base, staged } = await setUp();
    await base.append({
      ...customer,
      expectedVersion: 1,
      events: [pendingEvent({ ...customer, version: 2, type: "CustomerMoved", person: "c-1" })],
    });
    await staged.append({
      ...customer,
      expectedVersion: 2,
      events: [pendingEvent({ ...customer, version: 3, type: "CustomerMoved", person: "c-1" })],
    });
    const read = await staged.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 });
    expect(read.map((event) => [event.version, event.position])).toEqual([[2, 3]]);
    expect(await staged.firstPositions(["c-1"])).toEqual(new Map([["c-1", 3]]));
    expect(
      (await staged.loadMany({ aggregateType: "customer", aggregateIds: ["1"] }))
        .get("1")
        ?.map((event) => event.version),
    ).toEqual([1, 2]);
  });

  it("reports the keys the base store's load opened, and none it was not given", async () => {
    const { base } = await setUp();
    const opened = [{ person: "c-1", fingerprint: "f-1" }];
    const opening = createStagedEventStore({
      ...base,
      load: async (args) => ({ ...(await base.load(args)), opened }),
    });
    expect((await opening.load(order)).opened).toBe(opened);
    expect(await createStagedEventStore(base).load(order)).not.toHaveProperty("opened");
  });

  it("loads one stream: the base store's events plus what was staged for it, at the version both make", async () => {
    const { staged } = await setUp();
    const before = await staged.load(order);
    expect(before.events.map((event) => [event.aggregateType, event.version])).toEqual([
      ["order", 1],
    ]);
    expect(before.version).toBe(1);

    const appended = await staged.append({
      ...order,
      expectedVersion: before.version,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    expect(appended).toMatchObject({ version: 2, events: [{ type: "OrderPaid", position: 0 }] });
    const after = await staged.load(order);
    expect(after.events.map((event) => [event.type, event.version])).toEqual([
      ["OrderPlaced", 1],
      ["OrderPaid", 2],
    ]);
    expect(after.version).toBe(2);
    expect((await staged.load(customer)).events.map((event) => event.type)).toEqual([
      "CustomerRegistered",
    ]);
  });

  it("loads from a version onwards, staged events included", async () => {
    const { staged } = await setUp();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [
        pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" }),
        pendingEvent({ aggregateId: "1", version: 3, type: "OrderArchived" }),
      ],
    });
    const loaded = await staged.load({ ...order, fromVersion: 3 });
    expect(loaded.events.map((event) => event.version)).toEqual([3]);
    expect(loaded.version).toBe(3);
  });

  it("loads a window of versions across the base store's events and the staged ones", async () => {
    const { base, staged } = await setUp();
    await base.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    await staged.append({
      ...order,
      expectedVersion: 2,
      events: [
        pendingEvent({ aggregateId: "1", version: 3, type: "OrderShipped" }),
        pendingEvent({ aggregateId: "1", version: 4, type: "OrderArchived" }),
      ],
    });
    const window = async (fromVersion: number, toVersion: number) => {
      const loaded = await staged.load({ ...order, fromVersion, toVersion });
      return [loaded.events.map((event) => event.version), loaded.version];
    };
    expect(await window(1, 1)).toEqual([[1], 4]);
    expect(await window(2, 3)).toEqual([[2, 3], 4]);
    expect(await window(4, 9)).toEqual([[4], 4]);
  });

  it("keeps the view at the version it first met a stream at, however the base store moves", async () => {
    const { base, staged } = await setUp();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    await base.append({
      ...order,
      expectedVersion: 1,
      events: [
        pendingEvent({ aggregateId: "1", version: 2, type: "OrderCancelled", id: "theirs" }),
      ],
    });
    const loaded = await staged.load(order);
    expect(loaded.events.map((event) => event.type)).toEqual(["OrderPlaced", "OrderPaid"]);
    expect(loaded.version).toBe(2);
    expect(staged.batches()).toEqual([expect.objectContaining({ ...order, expectedVersion: 1 })]);
  });

  it("remembers a stream from its first load, so an append after the base moved still stages at that version", async () => {
    const { base, staged } = await setUp();
    const loaded = await staged.load(order);
    await base.append({
      ...order,
      expectedVersion: 1,
      events: [
        pendingEvent({ aggregateId: "1", version: 2, type: "OrderCancelled", id: "theirs" }),
      ],
    });
    await staged.append({
      ...order,
      expectedVersion: loaded.version,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    expect(staged.batches()).toEqual([expect.objectContaining({ ...order, expectedVersion: 1 })]);
  });

  it("rejects an append at the wrong version with the stream and both versions", async () => {
    const { staged } = await setUp();
    const stale = await staged
      .append({
        ...order,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      })
      .catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(ConcurrencyError);
    expect(stale).toMatchObject({ streamId: "order:1", expectedVersion: 0, actualVersion: 1 });
    expect(staged.batches()).toEqual([]);
  });

  it("hands out one batch per stream written, expecting the base version, without positions", async () => {
    const { staged } = await setUp();
    await staged.load(customer);
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    await staged.append({
      ...order,
      expectedVersion: 2,
      events: [pendingEvent({ aggregateId: "1", version: 3, type: "OrderArchived" })],
    });
    const fresh = { aggregateType: "payment", aggregateId: "9" };
    await staged.append({
      ...fresh,
      expectedVersion: 0,
      events: [pendingEvent({ ...fresh, version: 1, type: "PaymentRequested" })],
    });
    const batches = staged.batches();
    expect(batches.map((batch) => [batch.aggregateType, batch.expectedVersion])).toEqual([
      ["order", 1],
      ["payment", 0],
    ]);
    expect(batches[0]?.events.map((event) => event.type)).toEqual(["OrderPaid", "OrderArchived"]);
    expect(batches.flatMap((batch) => batch.events.map((event) => "position" in event))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("hands out with each batch every person its appends were decided on and touch", async () => {
    const { staged } = await setUp();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
      persons: [held("c-1", "1"), held("c-3", null)],
      touches: ["c-1"],
    });
    await staged.append({
      ...order,
      expectedVersion: 2,
      events: [pendingEvent({ aggregateId: "1", version: 3, type: "OrderArchived" })],
      persons: [held("c-2", "2"), held("c-1", "1"), held("c-1", "again"), held("c-3", null)],
      touches: ["c-2", "c-1"],
    });
    const fresh = { aggregateType: "payment", aggregateId: "9" };
    await staged.append({
      ...fresh,
      expectedVersion: 0,
      events: [pendingEvent({ ...fresh, version: 1, type: "PaymentRequested" })],
    });
    expect(staged.batches().map((batch) => batch.persons)).toEqual([
      [held("c-1", "1"), held("c-3", null), held("c-2", "2"), held("c-1", "again")],
      [],
    ]);
    expect(staged.batches().map((batch) => batch.touches)).toEqual([["c-1", "c-2"], []]);
  });

  it("reads the global stream and single events from the base store alone", async () => {
    const { staged } = await setUp();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
    });
    expect(await staged.lastPosition()).toBe(2);
    expect(
      (await staged.readAll({ afterPosition: 0, limit: 10 })).map((event) => event.position),
    ).toEqual([1, 2]);
    expect(await staged.readOne({ ...order, eventId: "order-1-1" })).toMatchObject({
      version: 1,
      position: 1,
    });
    expect(await staged.readOne({ ...order, eventId: "order-1-2" })).toBeNull();
  });

  it("carries the keys sealed under, what moved and the basis of a stream's appends to its batch, no basis once two named different ones", async () => {
    const { staged } = await setUp();
    const event = (version: number) => pendingEvent({ aggregateId: "1", version });
    const card = { value: "4111", sealedIn: ["cards", "contact"] };
    const phone = { value: "600", sealedIn: ["offers", "contact"] };
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [event(2)],
      seals: [held("c-1", "f-1"), held("c-1", "f-1")],
      moved: [card],
      basis: "consent",
    });
    await staged.append({
      ...order,
      expectedVersion: 2,
      events: [event(3)],
      moved: [phone],
      basis: "consent",
    });
    await staged.append({
      ...customer,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateType: "customer", aggregateId: "1", version: 2 })],
      basis: "legal-claims",
    });
    await staged.append({
      ...customer,
      expectedVersion: 2,
      events: [pendingEvent({ aggregateType: "customer", aggregateId: "1", version: 3 })],
    });
    const [orders, customers] = staged.batches();
    expect(orders).toMatchObject({
      seals: [held("c-1", "f-1")],
      moved: [card, phone],
      basis: "consent",
    });
    expect(customers).toMatchObject({ seals: [] });
    expect(customers).not.toHaveProperty("basis");
    expect(customers).not.toHaveProperty("moved");
  });

  it("adds to the base store's sets of marks each one staged it holds none of, once, as first staged, of the aggregate type and type asked alone", async () => {
    const { base, staged } = await setUp();
    const marks = { person: "customerId", fields: ["email"], categories: { email: "contact" } };
    const set = (type: string, fingerprint: string, aggregateType = "order") => ({
      aggregateType,
      type,
      fingerprint,
      marks,
    });
    const T1 = "2026-01-01T00:00:00.000Z";
    const T2 = "2026-01-02T00:00:00.000Z";
    const T3 = "2026-01-03T00:00:00.000Z";
    await base.recordMarks({ marks: [set("OrderPlaced", "a")], at: T1 });
    await staged.recordMarks({
      marks: [set("OrderPlaced", "a"), set("OrderPlaced", "b"), set("OrderPaid", "x")],
      at: T2,
    });
    await staged.recordMarks({
      marks: [
        set("OrderPlaced", "b"),
        { ...set("OrderPlaced", "c"), begins: true },
        set("OrderPlaced", "z", "customer"),
        { ...set("OrderPlaced", "a"), begins: true },
      ],
      at: T3,
    });
    // A set staged with begins raises it on the one recorded, as recordMarks will at commit.
    expect(await staged.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
      { ...set("OrderPlaced", "a"), begins: true, firstSeenAt: T1, sealedThrough: null },
      { ...set("OrderPlaced", "b"), begins: false, firstSeenAt: T2, sealedThrough: null },
      { ...set("OrderPlaced", "c"), begins: true, firstSeenAt: T3, sealedThrough: null },
    ]);
    expect(await base.marksOf({ aggregateType: "order", type: "OrderPlaced" })).toEqual([
      { ...set("OrderPlaced", "a"), begins: false, firstSeenAt: T1, sealedThrough: null },
    ]);
    expect(
      (await staged.marksOf()).map(
        ({ aggregateType, type, fingerprint }) => `${aggregateType}.${type}:${fingerprint}`,
      ),
    ).toEqual([
      "order.OrderPlaced:a",
      "order.OrderPaid:x",
      "order.OrderPlaced:b",
      "customer.OrderPlaced:z",
      "order.OrderPlaced:c",
    ]);
    expect(await base.marksOf()).toHaveLength(1);
  });

  it("shows each name of a lineage as staged last over the base store's, and hands out what to record, the base store kept as it was", async () => {
    const { base, staged } = await setUp();
    const named = (name: string, identity: string, role: LineageRole, scope = "order") => ({
      kind: "event",
      scope,
      name,
      identity,
      role,
    });
    await base.recordLineage({
      names: [
        named("OrderCreated", "OrderCreated", "current"),
        named("OrderPaid", "OrderPaid", "current"),
      ],
    });
    const first = {
      names: [
        named("OrderPlaced", "OrderCreated", "current"),
        named("OrderCreated", "OrderCreated", "merged"),
      ],
    };
    const second = {
      names: [
        named("OrderCreated", "OrderCreated", "former"),
        named("OrderPlaced", "OrderPlaced", "current", "customer"),
      ],
    };
    await staged.recordLineage(first);
    await staged.recordLineage(second);
    const lineageIn = async (store: EventStore) =>
      (await store.lineageNames())
        .map(({ scope, name, identity, role }) => `${scope}.${name} ${identity} ${role}`)
        .sort();
    expect(await lineageIn(staged)).toEqual([
      "customer.OrderPlaced OrderPlaced current",
      "order.OrderCreated OrderCreated former",
      "order.OrderPaid OrderPaid current",
      "order.OrderPlaced OrderCreated current",
    ]);
    expect(await lineageIn(base)).toEqual([
      "order.OrderCreated OrderCreated current",
      "order.OrderPaid OrderPaid current",
    ]);
    expect(staged.lineages()).toEqual([first, second]);
  });

  it("names no basis for a stream whose first append named none, whatever the later ones say", async () => {
    const { staged } = await setUp();
    await staged.append({
      ...order,
      expectedVersion: 1,
      events: [pendingEvent({ aggregateId: "1", version: 2 })],
    });
    await staged.append({
      ...order,
      expectedVersion: 2,
      events: [pendingEvent({ aggregateId: "1", version: 3 })],
      basis: "consent",
    });
    expect(staged.batches()[0]).not.toHaveProperty("basis");
  });
});
