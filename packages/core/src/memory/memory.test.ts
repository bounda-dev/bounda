import { describe, expect, it, vi } from "vitest";
import { isAdapter } from "../adapter/adapter.ts";
import { testKeyedPerson, testPersonalKey } from "../adapter/testing/fixtures.ts";
import {
  acceptedDeclarationStoreContract,
  accessLogContract,
  appReaderContract,
  type ContractRow,
  checkpointStoreContract,
  contractFields,
  copiedValuesContract,
  deadLetterRetentionContract,
  deadLetterStoreContract,
  eventStoreContract,
  forgetLedgerContract,
  idempotencyStoreContract,
  inboxLedgerContract,
  inspectionContract,
  keptProcessStateContract,
  keptValuesContract,
  pendingEvent,
  personalDataExportContract,
  personalKeyStoreContract,
  personStoreContract,
  type RestrictedRow,
  readModelRebuildContract,
  readModelTransactionContract,
  recipientStoreContract,
  restrictedFields,
  restrictedReadsContract,
  schedulerContract,
  snapshotStoreContract,
  storageTransactionContract,
  subscriberFailureRetentionContract,
  subscriberFailureStoreContract,
  tableContract,
  tenancyContract,
  tenantExportContract,
  tenantFenceContract,
  tenantKeyStoreContract,
  viewContract,
  withinTransactionContract,
} from "../adapter/testing/index.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { silentLogger } from "../contracts/logger.ts";
import { type FieldsRecord, fieldBuilder as f } from "../modules/view.ts";
import { createMemoryEventStore } from "./event-store.ts";
import { memory } from "./index.ts";

const storage = async () => memory().createStorage();

describe("memory adapter", () => {
  it("reads nothing of what the reader of the global stream passes by, nor past where it stops", async () => {
    const { eventStore } = await memory().createStorage();
    for (const [index, type] of ["Placed", "Paid", "Paid", "Placed", "Placed"].entries()) {
      const aggregateId = `${index}`;
      await eventStore.append({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId, version: 1, type })],
      });
    }
    const skip = { kinds: [{ aggregateType: "order", type: "Paid" }], through: 4 };
    const read = async (limit: number) =>
      (await eventStore.readAll({ afterPosition: 0, limit, skip })).map(({ position }) => position);
    expect(await read(10)).toEqual([1, 4]);
    expect(await read(1)).toEqual([1]);
  });

  eventStoreContract({ create: storage });
  personalDataExportContract({ create: async () => memory() });
  tenantExportContract({ create: async () => memory() });
  checkpointStoreContract({ create: async () => (await storage()).checkpointStore });
  inboxLedgerContract({ create: async () => (await storage()).inboxLedger });
  deadLetterStoreContract({ create: storage });
  schedulerContract({ create: async () => (await storage()).scheduler });
  idempotencyStoreContract({ create: storage });
  snapshotStoreContract({ create: storage });
  storageTransactionContract({ create: storage });
  personalKeyStoreContract({ create: async () => storage() });
  personStoreContract({ create: async () => (await storage()).persons });
  recipientStoreContract({ create: storage });
  tenancyContract({ create: storage });
  tenantKeyStoreContract({ create: () => memory().createTenantKeyStore() });
  inspectionContract({ create: async () => memory() });
  subscriberFailureStoreContract({ create: storage });
  acceptedDeclarationStoreContract({ create: storage });
  appReaderContract({ create: async () => memory(), readsUnstarted: true });
  deadLetterRetentionContract({ create: async () => memory() });
  accessLogContract({ create: async () => memory() });
  withinTransactionContract({ create: async () => memory() });
  subscriberFailureRetentionContract({ create: async () => memory() });
  forgetLedgerContract({
    create: async () => {
      const adapter = memory();
      return (tenant) => adapter.createForgetLedger({ tenant });
    },
  });
  tenantFenceContract({ create: async () => memory() });
  tableContract({
    create: async () => {
      const model = await memory().createReadModel<ContractRow>({
        name: "order-summary",
        fields: contractFields,
        logger: silentLogger,
      });
      return model.table;
    },
  });
  viewContract({ create: async () => memory() });
  it("appends several batches in order, a stream's later batch on its earlier one, and notifies once", async () => {
    const positions: number[] = [];
    const store = createMemoryEventStore({ onAppend: (position) => positions.push(position) });
    const order = { aggregateType: "order", aggregateId: "1" };
    // Without checks, a store checks nobody an append names.
    const results = await store.commit({
      batches: [
        {
          ...order,
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
          persons: [{ person: "c-1", fingerprint: "a key nobody holds" }],
          touches: ["c-1"],
        },
        { ...order, expectedVersion: 1, events: [] },
        {
          ...order,
          expectedVersion: 1,
          events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
        },
      ],
    });
    expect(results.map((result) => result.version)).toEqual([1, 1, 2]);
    expect((await store.load(order)).events.map((event) => event.position)).toEqual([1, 2]);
    expect(positions).toEqual([2]);

    await expect(
      store.commit({
        batches: [
          {
            ...order,
            expectedVersion: 2,
            events: [pendingEvent({ aggregateId: "1", version: 3, type: "OrderArchived" })],
          },
          {
            ...order,
            expectedVersion: 2,
            events: [pendingEvent({ aggregateId: "1", version: 3 })],
          },
        ],
      }),
    ).rejects.toMatchObject({ streamId: "order:1", expectedVersion: 2, actualVersion: 3 });
    expect((await store.load(order)).version).toBe(2);
    expect(positions).toEqual([2]);
  });

  it("appends nothing and notifies nobody when JSON refuses a payload of a later batch", async () => {
    const positions: number[] = [];
    const store = createMemoryEventStore({ onAppend: (position) => positions.push(position) });
    await expect(
      store.commit({
        batches: [
          {
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          },
          {
            aggregateType: "order",
            aggregateId: "2",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "2", version: 1, payload: { total: 1n } })],
          },
        ],
      }),
    ).rejects.toThrow(TypeError);
    expect(await store.lastPosition()).toBe(0);
    expect((await store.load({ aggregateType: "order", aggregateId: "1" })).version).toBe(0);
    expect(positions).toEqual([]);
  });

  it.each([
    { refused: "its payload", reseal: { position: 1, payload: { total: 1n }, person: null } },
    {
      refused: "what it was rewritten from",
      reseal: {
        position: 1,
        payload: { total: 1 },
        person: null,
        from: { payload: { total: 1n }, schemaVersion: 1 },
      },
    },
  ])(
    "commits nothing and notifies nobody when JSON refuses, of an event it reseals after its batches, $refused",
    async ({ reseal }) => {
      const positions: number[] = [];
      const store = createMemoryEventStore({ onAppend: (position) => positions.push(position) });
      const placed = (aggregateId: string) => ({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId, version: 1 })],
      });
      await store.append(placed("1"));
      await expect(
        store.commit({
          batches: [placed("2")],
          reseals: [{ position: 2, payload: { total: 2 }, person: null }, reseal],
          lineages: [
            { names: [{ kind: "k", scope: "s", name: "n", identity: "n", role: "current" }] },
          ],
        }),
      ).rejects.toThrow(TypeError);
      expect(store.rows()).toHaveLength(1);
      expect(store.lineageRows()).toEqual([]);
      expect(positions).toEqual([1]);
      await store.append(placed("3"));
      expect(store.rows()).toMatchObject([
        { aggregateId: "1", position: 1 },
        { aggregateId: "3", position: 2 },
      ]);
      expect((await store.load({ aggregateType: "order", aggregateId: "2" })).version).toBe(0);
    },
  );

  it("commits a transaction whose events a listener throws on, and reports the error apart", async () => {
    const storage = await memory().createStorage();
    const reported: unknown[] = [];
    const queued = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((task) => {
      try {
        task();
      } catch (error) {
        reported.push(error);
      }
    });
    const placed = (aggregateId: string) => ({
      aggregateType: "order",
      aggregateId,
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId, version: 1 })],
    });
    try {
      await (storage.notifier as NonNullable<typeof storage.notifier>).subscribe(() => {
        throw new Error("deaf");
      });
      await storage.transact(async (tx) => {
        await tx.eventStore.append(placed("1"));
      });
      await storage.eventStore.append(placed("2"));
    } finally {
      queued.mockRestore();
    }
    expect(reported).toMatchObject([{ message: "deaf" }, { message: "deaf" }]);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ aggregateId, position }) => ({ aggregateId, position }),
      ),
    ).toEqual([
      { aggregateId: "1", position: 1 },
      { aggregateId: "2", position: 2 },
    ]);
  });

  it("notifies of a commit once what it reseals after its batches is written too", async () => {
    const payloads: unknown[] = [];
    const store = createMemoryEventStore({
      onAppend: () => payloads.push(store.rows().map((row) => Reflect.get(row, "payload"))),
    });
    await store.commit({
      batches: [
        {
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "1", version: 1 })],
        },
      ],
      reseals: [{ position: 1, payload: { total: 9 }, person: null }],
    });
    expect(payloads).toEqual([['{"total":9}']]);
  });

  it("says which payload has no JSON", async () => {
    await expect(
      createMemoryEventStore().append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [{ ...pendingEvent({ aggregateId: "1", version: 1 }), payload: undefined }],
      }),
    ).rejects.toMatchObject({ message: "undefined has no JSON to store" });
  });

  it("answers, inside a transaction, the positions its events commit with", async () => {
    const storage = await memory().createStorage();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    const inside = await storage.transact(async (tx) => {
      const order = await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 1,
        events: [2, 3].map((version) =>
          pendingEvent({ aggregateId: "1", version, type: "OrderPaid" }),
        ),
      });
      const payment = await tx.eventStore.append({
        aggregateType: "payment",
        aggregateId: "9",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: "payment", aggregateId: "9", version: 1 })],
      });
      expect(await tx.eventStore.lastPosition()).toBe(1);
      return [...order.events, ...payment.events].map((event) => event.position);
    });
    expect(inside).toEqual([2, 3, 4]);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        (event) => event.position,
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it("shows an event appended beside a transaction only once the transaction settles, in position order", async () => {
    const storage = await memory().createStorage();
    const heard: (number | undefined)[] = [];
    await (storage.notifier as NonNullable<typeof storage.notifier>).subscribe((position) => {
      heard.push(position);
    });
    const beside = (version: number) =>
      storage.eventStore.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: version - 1,
        events: [pendingEvent({ aggregateId: "2", version })],
      });
    const committing = Promise.withResolvers<void>();
    const transaction = storage.transact(async (tx) => {
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      await committing.promise;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect((await beside(1)).events.map((event) => event.position)).toEqual([2]);
    expect(await storage.eventStore.lastPosition()).toBe(0);
    expect(await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).toEqual([]);
    expect(heard).toEqual([]);
    committing.resolve();
    await transaction;
    expect(await storage.eventStore.lastPosition()).toBe(2);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map((event) => [
        event.position,
        event.aggregateId,
      ]),
    ).toEqual([
      [1, "1"],
      [2, "2"],
    ]);
    expect(heard).toEqual([2]);
    expect((await beside(2)).events.map((event) => event.position)).toEqual([3]);
    expect(heard).toEqual([2, 3]);
  });

  it("reads a person's events and their first position in position order, and only once every position before them is settled", async () => {
    const storage = await memory().createStorage();
    const placed = (aggregateId: string, version: number, person: string | null) =>
      pendingEvent({ aggregateId, version, person });
    const committing = Promise.withResolvers<void>();
    const transaction = storage.transact(async (tx) => {
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [placed("1", 1, "c-1")],
      });
      await committing.promise;
    });
    await new Promise((resolve) => setImmediate(resolve));
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "2",
      expectedVersion: 0,
      events: [placed("2", 1, "c-1"), placed("2", 2, null), placed("2", 3, "c-1")],
    });
    const read = () =>
      storage.eventStore.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 });
    expect(await read()).toEqual([]);
    expect(await storage.eventStore.firstPositions(["c-1"])).toEqual(new Map());
    committing.resolve();
    await transaction;
    expect((await read()).map((event) => [event.position, event.aggregateId])).toEqual([
      [1, "1"],
      [2, "2"],
      [4, "2"],
    ]);
    expect(await storage.eventStore.firstPositions(["c-1"])).toEqual(new Map([["c-1", 1]]));
  });

  it("gives back the positions of a transaction that fails: the tail when nothing came after, a gap readers skip otherwise", async () => {
    const storage = await memory().createStorage();
    const heard: (number | undefined)[] = [];
    await (storage.notifier as NonNullable<typeof storage.notifier>).subscribe((position) => {
      heard.push(position);
    });
    const failing = (beside?: () => Promise<unknown>) =>
      storage
        .transact(async (tx) => {
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          });
          await beside?.();
          throw new Error("boom");
        })
        .catch(() => undefined);
    await failing();
    expect(
      (
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "2",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "2", version: 1 })],
        })
      ).events.map((event) => event.position),
    ).toEqual([1]);
    expect(heard).toEqual([1]);

    await failing(async () => {
      await storage.eventStore.append({
        aggregateType: "order",
        aggregateId: "3",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "3", version: 1 })],
      });
      expect(await storage.eventStore.lastPosition()).toBe(1);
    });
    expect(await storage.eventStore.lastPosition()).toBe(3);
    expect(heard).toEqual([1, 3]);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map((event) => [
        event.position,
        event.aggregateId,
      ]),
    ).toEqual([
      [1, "2"],
      [3, "3"],
    ]);
    expect(await storage.eventStore.readAll({ afterPosition: 1, limit: 1 })).toMatchObject([
      { position: 3 },
    ]);
    expect(
      (
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "4",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "4", version: 1 })],
        })
      ).events.map((event) => event.position),
    ).toEqual([4]);
  });

  it("puts every store back when a write fails while a transaction is being applied", async () => {
    const storage = await memory().createStorage();
    const key = { handler: "order.p", eventId: "e1" };
    const now = new Date("2026-01-01T00:00:00.000Z");
    const context = { correlationId: "c", causationId: "c", depth: 0 };
    const letter = (id: string) => ({
      id,
      kind: "policy" as const,
      handler: "order.p",
      eventId: "e1",
      eventType: "OrderPlaced",
      aggregateType: "order",
      aggregateId: "1",
      errorType: "terminal" as const,
      person: null,
      errorName: "Error",
      errorMessage: "boom",
      attempts: 1,
      firstFailedAt: now.toISOString(),
      lastFailedAt: now.toISOString(),
    });
    // What was there before must survive the restore as it was.
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    await storage.scheduler.schedule({
      dedupeKey: "command:kept",
      command: { type: "Remind", aggregateId: "1", payload: {} },
      executeAt: now,
      scheduledAt: now,
      context,
    });
    await storage.deadLetterStore.add(letter("kept"));
    await storage.personalKeys.add("c-1", "default", testPersonalKey("1"));
    const answered = {
      key: "answered",
      answer: { sealed: true },
      expiresAt: "2026-01-02T00:00:00.000Z",
      persons: [testKeyedPerson("c-1", "1")],
    };
    await storage.idempotencyStore.put({ ...answered, now });
    await storage.inboxLedger.tryClaim({ ...key, now, leaseMs: 1_000 });
    storage.inboxLedger.complete = async () => {
      throw new Error("connection lost");
    };
    await expect(
      storage.transact(async (tx) => {
        await tx.eventStore.append({
          aggregateType: "order",
          aggregateId: "1",
          expectedVersion: 1,
          events: [pendingEvent({ aggregateId: "1", version: 2, type: "OrderPaid" })],
        });
        await tx.eventStore.append({
          aggregateType: "payment",
          aggregateId: "9",
          expectedVersion: 0,
          events: [
            pendingEvent({
              aggregateType: "payment",
              aggregateId: "9",
              version: 1,
              type: "PaymentRequested",
            }),
          ],
        });
        await tx.scheduler.schedule({
          dedupeKey: "command:lost",
          command: { type: "Remind", aggregateId: "1", payload: {} },
          executeAt: now,
          scheduledAt: now,
          context,
        });
        await tx.deadLetterStore.add(letter("lost"));
        await tx.idempotencyStore.put({
          key: "lost",
          answer: {
            outcome: { rejected: "Nope", message: "no", aggregateType: "order", aggregateId: "1" },
          },
          expiresAt: "2026-01-02T00:00:00.000Z",
          persons: [],
          now,
        });
        await tx.idempotencyStore.forget("c-1");
        await tx.inboxLedger.fail({ ...key, error: "boom" });
        await tx.inboxLedger.complete(key);
      }),
    ).rejects.toThrow("connection lost");
    expect(await storage.idempotencyStore.get({ key: "lost", now })).toBeNull();
    expect(await storage.idempotencyStore.get({ key: "answered", now })).toEqual(answered);
    expect(await storage.eventStore.lastPosition()).toBe(1);
    expect(
      (await storage.eventStore.load({ aggregateType: "order", aggregateId: "1" })).events.map(
        (event) => event.type,
      ),
    ).toEqual(["OrderPlaced"]);
    expect(await storage.eventStore.load({ aggregateType: "payment", aggregateId: "9" })).toEqual({
      events: [],
      version: 0,
    });
    expect((await storage.scheduler.list()).map((entry) => entry.dedupeKey)).toEqual([
      "command:kept",
    ]);
    expect((await storage.deadLetterStore.list()).map((entry) => entry.id)).toEqual(["kept"]);
    expect(await storage.inboxLedger.get(key)).toMatchObject({ status: "pending", attempts: 1 });
  });
  readModelRebuildContract({ create: async () => memory() });
  readModelTransactionContract({ create: async () => memory(), locking: "per-subscriber" });
  restrictedReadsContract({ create: async () => memory() });
  keptProcessStateContract({ create: async () => memory() });
  copiedValuesContract({ create: async () => memory() });
  keptValuesContract({ create: async () => ({ storage: memory() }), sql: false });

  it("runs no SQL, so renders no condition for it", async () => {
    const orders = await memory().createReadModel<RestrictedRow>({
      name: "orders",
      fields: restrictedFields,
      logger: silentLogger,
    });
    const noSql =
      'Read model "orders" uses the in-memory adapter, which runs no SQL. Use table.findOne / table.findMany in the repository, or configure a SQL adapter.';
    expect(() => orders.restricted.condition("unrestricted")).toThrow(
      new ConfigurationError(noSql),
    );
    await expect(orders.client.all("SELECT 1")).rejects.toThrow(new ConfigurationError(noSql));
    await expect(orders.client.get("SELECT 1")).rejects.toThrow(new ConfigurationError(noSql));
  });

  it("is a full adapter with one storage per instance, isolated from other instances", async () => {
    const adapter = memory();
    expect(isAdapter(adapter)).toBe(true);
    expect(adapter).toMatchObject({ kind: "bounda-adapter", name: "memory", options: {} });
    const first = await adapter.createStorage();
    const again = await adapter.createStorage();
    const second = await memory().createStorage();
    await first.checkpointStore.set("policies", 4);
    expect(await again.checkpointStore.get("policies")).toBe(4);
    expect(await second.checkpointStore.get("policies")).toBe(0);
    await first.close();
  });

  it("notifies every subscriber of an append with the last position, until they unsubscribe", async () => {
    const storage = await memory().createStorage();
    const heard: (number | undefined)[] = [];
    const stop = await (storage.notifier as NonNullable<typeof storage.notifier>).subscribe(
      (position) => {
        heard.push(position);
      },
    );
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 2,
      events: [],
    });
    expect(heard).toEqual([2]);
    await stop();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "2",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "2", version: 1 })],
    });
    expect(heard).toEqual([2]);
  });

  it("works as a bare event store, with nobody to notify", async () => {
    const store = createMemoryEventStore();
    await store.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    expect(await store.lastPosition()).toBe(1);
  });

  it("opens the same read model twice on the same rows", async () => {
    const adapter = memory();
    const first = await adapter.createReadModel<ContractRow>({
      name: "order-summary",
      fields: contractFields,
      logger: silentLogger,
    });
    const second = await adapter.createReadModel<ContractRow>({
      name: "order-summary",
      fields: contractFields,
      logger: silentLogger,
    });
    await first.table.insert({ orderId: "1", customerId: "c", status: "placed", total: 1 });
    expect(await second.table.count()).toBe(1);
  });

  it("evolves a live table once, and leaves it as it was when a field made unique has duplicates", async () => {
    const adapter = memory();
    const logs: unknown[] = [];
    const open = (fields: FieldsRecord) =>
      adapter.createReadModel<{ id: string; email: string }>({
        name: "people",
        fields,
        logger: { ...silentLogger, info: (message, data) => logs.push([message, data]) },
      });
    const plain = { id: f.string().primaryKey(), email: f.string() };
    const first = await open(plain);
    await first.table.insert({ id: "1", email: "ada@example.com" });
    await first.table.insert({ id: "2", email: "ada@example.com" });
    await expect(open({ ...plain, email: f.string().unique() })).rejects.toThrow(
      "UNIQUE constraint failed: people.email",
    );
    expect(await (await open(plain)).table.count()).toBe(2);
    expect(logs).toEqual([]);

    const indexed = { ...plain, email: f.string().index(), name: f.string().optional() };
    await open(indexed);
    await open(indexed);
    expect(logs).toEqual([
      ["read model table evolved", { readModel: "people", table: "bounda_rm_people", added: 2 }],
    ]);
  });

  it("changes a live table's columns only once the transactions under way on it have ended", async () => {
    const adapter = memory();
    const logs: unknown[] = [];
    const open = (fields: FieldsRecord) =>
      adapter.createReadModel<{ id: string; name?: string }>({
        name: "people",
        fields,
        logger: { ...silentLogger, info: (message, data) => logs.push([message, data]) },
      });
    const plain = { id: f.string().primaryKey() };
    const model = await open(plain);
    let written = (): void => {};
    let fail = (): void => {};
    const wrote = new Promise<void>((resolve) => {
      written = resolve;
    });
    const failing = model.transact({
      subscriber: "projection:people",
      wait: true,
      work: async ({ table }) => {
        await table.insert({ id: "1" });
        written();
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        throw new Error("projection failed");
      },
    });
    await wrote;
    await open(plain);
    const named = { ...plain, name: f.string().optional() };
    let opened = 0;
    const opening = [open(named), open(named)].map((next) =>
      next.then((evolved) => {
        opened += 1;
        return evolved;
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened).toBe(0);
    fail();
    await expect(failing).rejects.toThrow("projection failed");
    const [evolved] = await Promise.all(opening);
    expect(await evolved?.table.count()).toBe(0);
    expect(logs).toEqual([
      ["read model table evolved", { readModel: "people", table: "bounda_rm_people", added: 1 }],
    ]);
  });

  it("refuses SQL through its read client and points at table instead", async () => {
    const model = await memory().createReadModel({
      name: "order-summary",
      fields: contractFields,
      logger: silentLogger,
    });
    await expect(model.client.get("SELECT 1")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(model.client.all("SELECT 1")).rejects.toThrow(/table\.findOne/);
    expect(model.client.raw).toBe(model.table);
  });

  it("requires a primary key in the view", async () => {
    await expect(
      memory().createReadModel({
        name: "no-key",
        fields: { total: f.number() },
        logger: silentLogger,
      }),
    ).rejects.toThrow('Read model "no-key" declares no primary key field');
  });

  it("keeps each row in its place through an update, a new key included, as SQLite keeps its rowid", async () => {
    const { table } = await memory().createReadModel<{ id: string; name?: string }>({
      name: "people",
      fields: { id: f.string().primaryKey(), name: f.string().optional() },
      logger: silentLogger,
    });
    for (const id of ["1", "2", "3"]) await table.insert({ id });
    await table.update({ id: "1" }, { name: "Ada" });
    await table.update({ id: "2" }, { id: "0" });
    expect((await table.findMany()).map(({ id }) => id)).toEqual(["1", "0", "3"]);
  });

  it("orders by SQLite's rules: no value first, text by code point", async () => {
    const { table } = await memory().createReadModel<{ id: string; name?: string }>({
      name: "people",
      fields: { id: f.string().primaryKey(), name: f.string().optional() },
      logger: silentLogger,
    });
    for (const [id, name] of [
      ["1", "\u{1F600}"],
      ["2", "！"],
      ["3", undefined],
      ["4", "b"],
    ]) {
      await table.insert(name === undefined ? { id: String(id) } : { id: String(id), name });
    }
    const names = async (direction: "asc" | "desc") =>
      (await table.findMany({ orderBy: { field: "name", direction } })).map(({ id }) => id);
    expect(await names("asc")).toEqual(["3", "4", "2", "1"]);
    expect(await names("desc")).toEqual(["1", "2", "4", "3"]);
  });

  it("names the constraint a write breaks, as SQLite does", async () => {
    const { table } = await memory().createReadModel<{ id: string; email: string }>({
      name: "people",
      fields: { id: f.string().primaryKey(), email: f.string().unique() },
      logger: silentLogger,
    });
    await table.insert({ id: "1", email: "ada@example.com" });
    await table.insert({ id: "2", email: "grace@example.com" });
    await expect(table.insert({ id: "3", email: "ada@example.com" })).rejects.toMatchObject({
      message: "UNIQUE constraint failed: people.email",
    });
    await expect(table.insert({ id: "3" } as never)).rejects.toMatchObject({
      message: "NOT NULL constraint failed: people.email",
    });
    await expect(table.update({ id: "1" }, { id: "2" })).rejects.toMatchObject({
      message: "UNIQUE constraint failed: people.id",
    });
  });

  it("orders numbers by value, below none when descending", async () => {
    const { table } = await memory().createReadModel<{ id: string; total?: number }>({
      name: "totals",
      fields: { id: f.string().primaryKey(), total: f.number().optional() },
      logger: silentLogger,
    });
    for (const [id, total] of [
      ["1", 5],
      ["2", -3],
      ["3", undefined],
      ["4", 0],
    ] as const) {
      await table.insert(total === undefined ? { id } : { id, total });
    }
    const ids = async (direction: "asc" | "desc") =>
      (await table.findMany({ orderBy: { field: "total", direction } })).map(({ id }) => id);
    expect(await ids("asc")).toEqual(["3", "2", "4", "1"]);
    expect(await ids("desc")).toEqual(["1", "4", "2", "3"]);
  });

  describe("the memory adapter's recipients, as inspected", () => {
    it("shows every disclosure and declared recipient as the SQL adapters' tables hold them", async () => {
      const adapter = memory();
      const storage = await adapter.createStorage();
      const disclosure = {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        laws: { gdpr: { kind: "processor", transfer: null } } as const,
        country: "US",
        category: "contact",
      };
      await storage.recipients.disclose(
        [
          { ...disclosure, person: "c-2" },
          { ...disclosure, person: "c-1" },
        ],
        "2026-03-01T00:00:00.000Z",
      );
      await storage.recipients.declare(
        [
          { port: "order.sms", implementation: "mailchimp", categories: ["contact"] },
          {
            port: "customer.mailer",
            implementation: "mailchimp",
            categories: ["contact", "profile"],
          },
        ],
        3,
        "2026-03-01T00:00:00.000Z",
      );
      const tables = await adapter.inspect();
      expect(tables.find(({ store }) => store === "disclosures")?.rows).toEqual(
        ["c-1", "c-2"].map((person) => ({
          person,
          ...disclosure,
          laws: JSON.stringify(disclosure.laws),
          first_at: "2026-03-01T00:00:00.000Z",
          last_at: "2026-03-01T00:00:00.000Z",
        })),
      );
      expect(tables.find(({ store }) => store === "recipients")?.rows).toEqual([
        {
          port: "customer.mailer",
          implementation: "mailchimp",
          categories: JSON.stringify(["contact", "profile"]),
          presumed_through: 3,
          caught_up_through: 0,
          declared_at: "2026-03-01T00:00:00.000Z",
        },
        {
          port: "order.sms",
          implementation: "mailchimp",
          categories: JSON.stringify(["contact"]),
          presumed_through: 3,
          caught_up_through: 0,
          declared_at: "2026-03-01T00:00:00.000Z",
        },
      ]);
    });
  });

  describe("the memory adapter's event marks, as inspected", () => {
    it("shows a set that marks nothing as null, as the SQL adapters hold it, and reads it back so", async () => {
      const adapter = memory();
      const storage = await adapter.createStorage();
      const nothing = { aggregateType: "order", type: "OrderPaid", fingerprint: "n", marks: null };
      await storage.eventStore.recordMarks({ marks: [nothing], at: "2026-03-01T00:00:00.000Z" });
      const tables = await adapter.inspect();
      expect(tables.find(({ store }) => store === "eventMarks")?.rows).toMatchObject([
        { fingerprint: "n", marks: null },
      ]);
      expect(await storage.eventStore.marksOf()).toMatchObject([{ fingerprint: "n", marks: null }]);
    });

    it("numbers the sets from 1 in the order first recorded, as the SQL adapters' sequence does", async () => {
      const adapter = memory();
      const storage = await adapter.createStorage();
      const marks = { person: "customerId", fields: ["email"], categories: { email: "contact" } };
      const set = (type: string, fingerprint: string) => ({
        aggregateType: "order",
        type,
        fingerprint,
        marks,
      });
      const T1 = "2026-03-01T00:00:00.000Z";
      const T2 = "2026-03-02T00:00:00.000Z";
      await storage.eventStore.recordMarks({ marks: [set("OrderPlaced", "b")], at: T1 });
      await storage.eventStore.recordMarks({
        marks: [set("OrderPlaced", "a"), set("OrderPaid", "x")],
        at: T2,
      });
      const row = (type: string, fingerprint: string, seq: number, firstSeenAt: string) => ({
        aggregate_type: "order",
        type,
        fingerprint,
        marks: JSON.stringify(marks),
        seq,
        first_seen_at: firstSeenAt,
        sealed_through: null,
        begins: false,
      });
      const tables = await adapter.inspect();
      expect(tables.find(({ store }) => store === "eventMarks")?.rows).toEqual([
        row("OrderPaid", "x", 2, T2),
        row("OrderPlaced", "a", 3, T2),
        row("OrderPlaced", "b", 1, T1),
      ]);
    });
  });
});

describe("memory()'s location", () => {
  it("declares where the process keeps its data when told, and nothing otherwise", () => {
    expect(memory({ location: "eu" }).location).toBe("eu");
    expect(memory()).not.toHaveProperty("location");
  });
});

describe("what memory() shows of its tenant", () => {
  it("names the tenancy row by its scope and each tenant's key by its tenant", async () => {
    const adapter = memory();
    const opened = await adapter.createStorage();
    const tablesOf = async () => {
      const tables = await adapter.inspect();
      return Object.fromEntries(
        tables
          .filter(({ store }) => store === "tenancy" || store === "tenantKeys")
          .map(({ store, key, rows }) => [store, { key, rows }]),
      );
    };
    expect(await tablesOf()).toEqual({
      tenancy: { key: ["scope"], rows: [] },
      tenantKeys: { key: ["tenant"], rows: [] },
    });
    await opened.tenancy.bind({ tenant: "acme", store: "s-1", boundAt: "2026-01-01T00:00:00Z" });
    expect((await tablesOf()).tenancy).toEqual({
      key: ["scope"],
      rows: [
        {
          scope: "app",
          tenant: "acme",
          store: "s-1",
          bound_at: "2026-01-01T00:00:00Z",
          forgotten_at: null,
        },
      ],
    });
    await opened.close();
  });
});
