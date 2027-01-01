import { describe, expect, it } from "vitest";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { ConcurrencyError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { AggregateLineage } from "../aggregate/runtime.ts";
import type { ProcessLineage } from "../process/build-processes.ts";
import { processAggregateType } from "../process/lifecycle.ts";
import { streamNamesOf, withLineage } from "./stream-lineage.ts";

const aggregate = (name: string, formerly: readonly string[] = []): AggregateLineage => ({
  name,
  identity: formerly[0] ?? name,
  formerly,
});

const process = (
  owner: AggregateLineage,
  key: string,
  formerly: readonly string[] = [],
): ProcessLineage => ({
  name: `${owner.name}.${key}`,
  aggregate: owner.name,
  key,
  identity: `${owner.identity}.${formerly[0] ?? key}`,
  formerly,
});

// `purchase` was `order`, then `sale`; its process `charge` was `payment`; `invoice` is retired,
// as is `purchase.refund`; `customer` was never renamed.
const purchase = aggregate("purchase", ["order", "sale"]);
const customer = aggregate("customer");
const names = streamNamesOf({
  aggregates: {
    byName: { purchase, order: purchase, sale: purchase, customer } as never,
    retiredAggregates: [aggregate("invoice", ["bill"])],
  },
  processes: {
    all: [process(purchase, "charge", ["payment"])],
    retired: [process(purchase, "refund")],
  },
});

const storageOf = async () => {
  const raw = await memory().createStorage();
  return { raw, storage: withLineage({ storage: raw, names }) };
};

describe("streamNamesOf", () => {
  it("names every stream by its aggregate's and process's names now, and stores it under their identities", () => {
    expect(names.identical).toBe(false);
    for (const name of ["purchase", "order", "sale"]) {
      expect([names.stored(name), names.current(name)]).toEqual(["order", "purchase"]);
    }
    expect([names.stored("bill"), names.current("bill")]).toEqual(["bill", "invoice"]);
    for (const name of ["purchase.charge", "order.payment", "sale.charge"]) {
      expect([
        names.stored(processAggregateType(name)),
        names.current(processAggregateType(name)),
      ]).toEqual([processAggregateType("order.payment"), processAggregateType("purchase.charge")]);
    }
    expect(names.current("customer")).toBe("customer");
    expect(names.current("shipment")).toBe("shipment");
    expect(names.current(processAggregateType("shipment.tracking"))).toBe(
      processAggregateType("shipment.tracking"),
    );
  });

  it("tells whose each stream is, a retired aggregate's processes retired with it", () => {
    expect(names.ownerOf("sale")).toEqual({ retired: false });
    expect(names.ownerOf("bill")).toEqual({ retired: true });
    expect(names.ownerOf(processAggregateType("order.payment"))).toEqual({ retired: false });
    expect(names.ownerOf(processAggregateType("purchase.refund"))).toEqual({ retired: true });
    expect(names.ownerOf(processAggregateType("invoice.reminder"))).toEqual({ retired: true });
    expect(names.ownerOf(processAggregateType("purchase.lost"))).toBeNull();
    expect(names.ownerOf("shipment")).toBeNull();
  });

  it("reads a process's key only within its own aggregate, and leaves a process stream it cannot read as it is", () => {
    // Built inside the test, where a mutant of how it is built reaches it.
    const local = streamNamesOf({
      aggregates: {
        byName: { purchase, order: purchase, customer } as never,
        retiredAggregates: [],
      },
      processes: { all: [process(purchase, "charge", ["payment"])], retired: [] },
    });
    const elsewhere = processAggregateType("customer.charge");
    expect([local.stored(elsewhere), local.current(elsewhere)]).toEqual([elsewhere, elsewhere]);
    expect(local.ownerOf(elsewhere)).toBeNull();
    const undotted = processAggregateType("purchases");
    expect([names.stored(undotted), names.current(undotted)]).toEqual([undotted, undotted]);
    expect([
      names.stored(processAggregateType("sale.lost")),
      names.current(processAggregateType("order.lost")),
    ]).toEqual([processAggregateType("order.lost"), processAggregateType("purchase.lost")]);
  });

  it("passes by a process of an aggregate the app no longer lists", () => {
    const local = streamNamesOf({
      aggregates: { byName: { customer } as never, retiredAggregates: [] },
      processes: { all: [process(purchase, "charge")], retired: [] },
    });
    const orphan = processAggregateType("purchase.charge");
    expect(local.stored(orphan)).toBe(orphan);
    expect(local.ownerOf(orphan)).toBeNull();
  });

  it("is not identical for a lineage renamed back, which keeps its name and reads its former ones", () => {
    const back = streamNamesOf({
      aggregates: {
        byName: { customer: { ...customer, formerly: ["client"] } } as never,
        retiredAggregates: [],
      },
      processes: { all: [], retired: [] },
    });
    expect(back.identical).toBe(false);
    expect(back.stored("client")).toBe("customer");
  });

  it("is identical while nothing was renamed", () => {
    const plain = streamNamesOf({
      aggregates: { byName: { customer } as never, retiredAggregates: [] },
      processes: { all: [process(customer, "welcome")], retired: [] },
    });
    expect(plain.identical).toBe(true);
  });
});

describe("withLineage", () => {
  it("leaves the storage as it is when nothing was renamed", async () => {
    const raw = await memory().createStorage();
    const plain = streamNamesOf({
      aggregates: { byName: { customer } as never, retiredAggregates: [] },
      processes: { all: [], retired: [] },
    });
    expect(withLineage({ storage: raw, names: plain })).toBe(raw);
  });

  it("appends under any name of a lineage to the one stream, kept under its identity and handed out under its name now", async () => {
    const { raw, storage } = await storageOf();
    const appended = await storage.eventStore.append({
      aggregateType: "sale",
      aggregateId: "p-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType: "sale", aggregateId: "p-1", version: 1 })],
    });
    expect(appended.events.map(({ aggregateType }) => aggregateType)).toEqual(["purchase"]);
    await storage.transact((transaction) =>
      transaction.eventStore.append({
        aggregateType: "purchase",
        aggregateId: "p-1",
        expectedVersion: 1,
        events: [pendingEvent({ aggregateType: "purchase", aggregateId: "p-1", version: 2 })],
      }),
    );
    expect(
      (await raw.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ aggregateType, version }) => [aggregateType, version],
      ),
    ).toEqual([
      ["order", 1],
      ["order", 2],
    ]);
    for (const name of ["order", "sale", "purchase"]) {
      const loaded = await storage.eventStore.load({ aggregateType: name, aggregateId: "p-1" });
      expect(loaded.version).toBe(2);
      expect(loaded.events.map(({ aggregateType }) => aggregateType)).toEqual([
        "purchase",
        "purchase",
      ]);
    }
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ aggregateType }) => aggregateType,
      ),
    ).toEqual(["purchase", "purchase"]);
    const skip = { kinds: [{ aggregateType: "purchase", type: "OrderPlaced" }], through: 10 };
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10, skip })).toEqual([]);
    expect(
      (await storage.eventStore.types()).map(
        ({ aggregateType, type }) => `${aggregateType}.${type}`,
      ),
    ).toEqual(["purchase.OrderPlaced"]);
    expect(
      (await raw.eventStore.types()).map(({ aggregateType, type }) => `${aggregateType}.${type}`),
    ).toEqual(["order.OrderPlaced"]);
  });

  it("refuses an append past the head of the stream under any of its names, naming the stream as the app does", async () => {
    const { storage } = await storageOf();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "p-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType: "order", aggregateId: "p-1", version: 1 })],
    });
    await expect(
      storage.eventStore.append({
        aggregateType: "purchase",
        aggregateId: "p-1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: "purchase", aggregateId: "p-1", version: 1 })],
      }),
    ).rejects.toThrow(
      new ConcurrencyError({ streamId: "purchase:p-1", expectedVersion: 0, actualVersion: 1 }),
    );
  });

  it("refuses a transaction whose stream another writer moved past by its commit, naming the stream as the app does", async () => {
    const { storage } = await storageOf();
    const charge = processAggregateType("purchase.charge");
    let staged = () => {};
    const appended = new Promise<void>((resolve) => {
      staged = resolve;
    });
    let commit = () => {};
    const committing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const later = storage.transact(async (transaction) => {
      await transaction.eventStore.append({
        aggregateType: charge,
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: charge, aggregateId: "c-1", version: 1 })],
      });
      staged();
      await committing;
    });
    await appended;
    const former = processAggregateType("order.payment");
    await storage.eventStore.append({
      aggregateType: former,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType: former, aggregateId: "c-1", version: 1 })],
    });
    commit();
    const refused = await later.catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ConcurrencyError);
    expect(refused).toMatchObject({ streamId: `${charge}:c-1`, expectedVersion: 0 });
  });

  it("refuses an append whose stream was forgotten since it was loaded, naming the stream as the app does", async () => {
    const raw = await memory().createStorage();
    const storage = withLineage({
      storage: {
        ...raw,
        eventStore: {
          ...raw.eventStore,
          append: async (args) => {
            throw new ForgottenSinceLoadError(args, "p-9");
          },
        },
      },
      names,
    });
    const refused = await storage.eventStore
      .append({
        aggregateType: "sale",
        aggregateId: "p-1",
        expectedVersion: 2,
        events: [pendingEvent({ aggregateType: "sale", aggregateId: "p-1", version: 3 })],
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ForgottenSinceLoadError);
    expect(refused).toMatchObject({ streamId: "purchase:p-1", personId: "p-9" });
  });

  it("rethrows as it is a conflict of a stream the transaction did not append, and one of a kind of its own", async () => {
    const { storage } = await storageOf();
    const conflict = new ConcurrencyError({
      streamId: "order:p-1",
      expectedVersion: 0,
      actualVersion: 1,
    });
    await expect(
      storage.transact(async () => {
        throw conflict;
      }),
    ).rejects.toBe(conflict);
    class Changed extends ConcurrencyError {}
    const changed = new Changed({ streamId: "order:p-1", expectedVersion: 0, actualVersion: 1 });
    await expect(
      storage.transact(async (transaction) => {
        await transaction.eventStore.append({
          aggregateType: "purchase",
          aggregateId: "p-1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateType: "purchase", aggregateId: "p-1", version: 1 })],
        });
        throw changed;
      }),
    ).rejects.toBe(changed);
  });

  it("loads many streams, and the marks of an event, under any of their names, and passes on what names no stream", async () => {
    const { raw, storage } = await storageOf();
    await storage.eventStore.append({
      aggregateType: "sale",
      aggregateId: "p-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType: "sale", aggregateId: "p-1", version: 1 })],
    });
    const many = await storage.eventStore.loadMany({
      aggregateType: "order",
      aggregateIds: ["p-1"],
    });
    expect(many.get("p-1")?.map(({ aggregateType }) => aggregateType)).toEqual(["purchase"]);
    expect(await storage.eventStore.firstPositions(["p-1"])).toEqual(
      await raw.eventStore.firstPositions(["p-1"]),
    );
    const at = "2026-06-01T00:00:00.000Z";
    await storage.eventStore.recordMarks({
      marks: [
        { aggregateType: "sale", type: "OrderPlaced", fingerprint: "f", marks: null },
        { aggregateType: "customer", type: "CustomerJoined", fingerprint: "g", marks: null },
      ],
      at,
    });
    await storage.eventStore.recordSealed({
      sets: [{ aggregateType: "purchase", type: "OrderPlaced", fingerprint: "f" }],
      through: 1,
    });
    expect(
      await storage.eventStore.marksOf({ aggregateType: "order", type: "OrderPlaced" }),
    ).toMatchObject([{ aggregateType: "purchase", fingerprint: "f", sealedThrough: 1 }]);
    expect(
      (await raw.eventStore.marksOf()).map(({ aggregateType }) => aggregateType).sort(),
    ).toEqual(["customer", "order"]);
  });

  it("keeps a process's instances, and a snapshot, under the identities of their lineages", async () => {
    const { raw, storage } = await storageOf();
    const charge = processAggregateType("purchase.charge");
    await storage.eventStore.append({
      aggregateType: charge,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType: charge, aggregateId: "c-1", version: 1 })],
    });
    expect(
      (
        await raw.eventStore.load({
          aggregateType: processAggregateType("order.payment"),
          aggregateId: "c-1",
        })
      ).version,
    ).toBe(1);
    await storage.snapshotStore.put({
      aggregateType: "purchase",
      aggregateId: "p-1",
      version: 4,
      fingerprint: "f",
      state: "{}",
      persons: [],
    });
    expect(
      await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "p-1" }),
    ).toMatchObject({
      aggregateType: "order",
      version: 4,
    });
    expect(
      await storage.snapshotStore.get({ aggregateType: "sale", aggregateId: "p-1" }),
    ).toMatchObject({
      aggregateType: "purchase",
      version: 4,
    });
    await storage.snapshotStore.remove({ aggregateType: "sale", aggregateId: "p-1" });
    expect(await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "p-1" })).toBeNull();
    const snapshot = (aggregateId: string, persons: readonly string[]) => ({
      aggregateType: "purchase",
      aggregateId,
      version: 1,
      fingerprint: "f",
      state: "{}",
      persons: persons.map((person) => ({ person, fingerprint: null })),
    });
    await storage.snapshotStore.put(snapshot("p-2", ["person-1"]));
    await storage.snapshotStore.put(snapshot("p-3", []));
    await storage.snapshotStore.forget("person-1");
    expect(await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "p-2" })).toBeNull();
    expect(
      await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "p-3" }),
    ).not.toBeNull();
    await storage.snapshotStore.clear();
    expect(await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "p-3" })).toBeNull();
  });
});
