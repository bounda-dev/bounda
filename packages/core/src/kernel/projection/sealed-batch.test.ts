import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import { PartialBatchError } from "../dispatch/delivery.ts";
import { createDisposableKey, type PersonalKey } from "../personal-data/crypto.ts";
import { readersOf, readUnder } from "../personal-data/reads.ts";
import type { ProjectionRuntime, ReadModelRuntime } from "../read-model/build-read-models.ts";
import { sealedLayoutOf } from "../read-model/sealed-rows.ts";
import { KeysMissingError } from "../read-model/sealing-keys.ts";
import { SOURCED, sourcedMark, unsourcedSince } from "../read-model/sourced-columns.ts";
import { tracer } from "../telemetry.ts";
import { eachPerson } from "../test-support.ts";
import { batchPersons, createProjectionSubscriber, projectBatch, withKeys } from "./runner.ts";

const fields: FieldsRecord = {
  customerId: f.string().primaryKey().person(),
  email: f.string().optional().personal(),
};

const event = (type: string, aggregateType = "customer", payload: object = {}): StoredEvent => ({
  id: `e-${type}`,
  aggregateType,
  aggregateId: "ana",
  version: 1,
  position: 1,
  type,
  payload: { personId: "ana", categories: ["default"], retained: [], expired: [], ...payload },
  person: "ana",
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
});

const projecting = (project: ProjectionRuntime["project"]) => ({
  name: "customers",
  projectionsByEvent: {
    "customer.CustomerRegistered": [
      {
        key: "customer.customerRegistered",
        aggregate: "customer",
        on: ["CustomerRegistered"],
        project,
      },
    ],
  },
});

const setUp = async (viewFields: FieldsRecord = fields) => {
  const layout = sealedLayoutOf({ readModel: "customers", fields: viewFields });
  const storage = await memory().createReadModel<Record<string, unknown>>({
    name: "customers",
    fields: layout.stored,
    logger: silentLogger,
  });
  return { layout, storage };
};

const budget = { clock: createFixedClock(), maxMs: 60_000 };

describe("projectBatch with sealed fields", () => {
  it("rejects with the persons it lacks keys for, whatever the projection throws around it, and runs again once they are fetched", async () => {
    const { layout, storage } = await setUp();
    const key: PersonalKey = await createDisposableKey();
    const fetched: string[][] = [];
    const run = (transaction: Parameters<typeof projectBatch>[0]["transaction"], keys: never) =>
      projectBatch({
        tracer,
        readModel: projecting(async ({ table }) => {
          await (table as { upsert(row: object): Promise<void> }).upsert({
            customerId: "ana",
            email: "a@x",
          });
        }),
        events: [event("CustomerRegistered")],
        transaction,
        sealing: { layout, keys, indexer: null },
        logger: silentLogger,
        errorText: "omit",
        budget,
      });
    const done = await withKeys({
      redactions: async () => [],
      keys: eachPerson(async (person) => {
        fetched.push([person]);
        return [{ category: "default", key, retainedSince: null }];
      }),
      events: [event("CustomerRegistered")],
      run: (keys) =>
        storage
          .transact({
            subscriber: "s",
            wait: true,
            work: (transaction) => run(transaction, keys as never),
          })
          .then((outcome) => (outcome.acquired ? outcome.value : 0)),
    });
    expect(done).toBe(1);
    expect(fetched).toEqual([["ana"]]);
    const missing = await storage
      .transact({
        subscriber: "s",
        wait: true,
        work: (transaction) =>
          run(transaction, {
            forWrite: () => Promise.reject(new KeysMissingError(["bo"])),
            forOpen: () => Promise.reject(new KeysMissingError(["bo"])),
            kept: async () => false,
          } as never),
      })
      .catch((error: unknown) => error);
    expect(missing).toEqual(new KeysMissingError(["bo"]));
    expect(missing).toBeInstanceOf(KeysMissingError);
  });

  it("empties what a forgetting destroyed before the read model's own projections, and rejects with the events done when it cannot", async () => {
    const { layout, storage } = await setUp();
    const keys = {
      forWrite: () => createDisposableKey(),
      forCopy: () => createDisposableKey(),
      inPlaceOf: () => createDisposableKey(),
      forOpen: async () => null,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    await storage.table.upsert({ customerId: "ana", email: "x", email__key: "f-1" });
    await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: { name: "customers", projectionsByEvent: {} },
          events: [
            event("PersonalDataForgotten", "bounda", { fingerprints: ["f-1"], email__index: 1 }),
          ],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
        }),
    });
    const failing = {
      ...storage.table,
      update: () => Promise.reject(new Error("down")),
    };
    const error = await projectBatch({
      tracer,
      readModel: { name: "customers", projectionsByEvent: {} },
      events: [
        event("Other", "customer"),
        event("PersonalDataForgotten", "bounda", { fingerprints: ["f-1"] }),
      ],
      transaction: { table: failing, client: storage.client, unsettled: async () => [] },
      sealing: { layout, keys, indexer: null },
      logger: silentLogger,
      errorText: "omit",
      budget,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PartialBatchError);
    expect((error as PartialBatchError).done).toBe(1);
    const plain = await setUp({ id: f.string().primaryKey() });
    await expect(
      projectBatch({
        tracer,
        readModel: { name: "customers", projectionsByEvent: {} },
        events: [event("PersonalDataForgotten", "bounda")],
        transaction: { table: failing, client: plain.storage.client, unsettled: async () => [] },
        sealing: { layout: plain.layout, keys, indexer: null },
        logger: silentLogger,
        errorText: "omit",
        budget,
      }),
    ).resolves.toBe(1);
  });

  it("settles what the driver wrote only after a projection took it, and only in a read model with personal fields", async () => {
    const asked: string[] = [];
    const keys = {
      forWrite: () => createDisposableKey(),
      forCopy: () => createDisposableKey(),
      inPlaceOf: () => createDisposableKey(),
      forOpen: async () => null,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    for (const [viewFields, takes, expected] of [
      [fields, true, ["unsettled"]],
      [fields, false, []],
      [{ id: f.string().primaryKey() }, true, []],
    ] as const) {
      asked.length = 0;
      const { layout, storage } = await setUp(viewFields);
      await projectBatch({
        tracer,
        readModel: projecting(async ({ client }) => {
          if (takes) void (client as { raw: unknown }).raw;
        }),
        events: [event("CustomerRegistered")],
        transaction: {
          table: storage.table,
          client: storage.client,
          unsettled: async () => {
            asked.push("unsettled");
            return [];
          },
        },
        sealing: { layout, keys, indexer: null },
        logger: silentLogger,
        errorText: "omit",
        budget,
      });
      expect(asked).toEqual(expected);
    }
  });
});

describe("projectBatch with a raw write", () => {
  it("follows a copy of what the driver wrote in the clear earlier in the same batch", async () => {
    const { layout, storage } = await setUp({
      customerId: f.string().primaryKey().person(),
      phone: f.string().optional().personal({ clear: true }),
    });
    const [ana, bo] = [await createDisposableKey(), await createDisposableKey()];
    const keyOf = async (person: string | null) => (person === "bo" ? bo : ana);
    const keys = {
      forWrite: keyOf,
      forCopy: keyOf,
      inPlaceOf: keyOf,
      forOpen: keyOf,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    type Rows = Pick<typeof storage.table, "findOne" | "upsert">;
    let first = true;
    await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: projecting(async ({ table, client }) => {
            const { raw } = client as unknown as { readonly raw: Rows };
            const rows = table as unknown as Rows;
            if (first) await raw.upsert({ customerId: "ana", phone: "555-0101" });
            else {
              const row = await rows.findOne({ customerId: "ana" });
              await rows.upsert({ customerId: "bo", phone: row?.phone });
            }
            first = false;
          }),
          events: [event("CustomerRegistered"), event("CustomerRegistered")],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
        }),
    });
    expect(await storage.table.findOne({ customerId: "bo" })).toMatchObject({
      phone__key: bo.fingerprint,
      phone__from: `${ana.fingerprint} "ana"`,
    });
  });

  it.each([
    [["phone"], null],
    [[], "sealed"],
  ])("seals no column that waits for a rebuild, of %j", async (awaits: readonly string[], key) => {
    const { layout, storage } = await setUp({
      customerId: f.string().primaryKey().person(),
      phone: f.string().optional().personal({ clear: true }),
    });
    const ana = await createDisposableKey();
    const keyOf = async () => ana;
    const keys = {
      forWrite: keyOf,
      forCopy: keyOf,
      inPlaceOf: keyOf,
      forOpen: keyOf,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    await storage.table.upsert({ customerId: "ana", phone: "555-0101" });
    await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: projecting(async ({ client }) => {
            void (client as unknown as { readonly raw: unknown }).raw;
          }),
          events: [event("CustomerRegistered")],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
          awaiting: async () => awaits,
        }),
    });
    expect((await storage.table.findOne({ customerId: "ana" }))?.phone__key ?? null).toBe(
      key === null ? null : ana.fingerprint,
    );
  });

  it("follows a copy the driver wrote and the projection read back, and from there to the row of a third", async () => {
    const { layout, storage } = await setUp({
      customerId: f.string().primaryKey().person(),
      phone: f.string().optional().personal({ clear: true }),
    });
    const held = new Map<string, Promise<PersonalKey>>();
    const keyOf = (person: string | null) => {
      const known = held.get(person ?? "") ?? createDisposableKey();
      held.set(person ?? "", known);
      return known;
    };
    const keys = {
      forWrite: keyOf,
      forCopy: keyOf,
      inPlaceOf: keyOf,
      forOpen: keyOf,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    const ana = (await keyOf("ana")).fingerprint;
    await storage.table.upsert({ customerId: "ana", phone: "555-0101", phone__key: ana });
    type Rows = Pick<typeof storage.table, "findOne" | "upsert">;
    let first = true;
    await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: projecting(async ({ table, client }) => {
            const { raw } = client as unknown as { readonly raw: Rows };
            const rows = table as unknown as Rows;
            if (first) {
              const row = await rows.findOne({ customerId: "ana" });
              await raw.upsert({ customerId: "bo", phone: row?.phone });
              await rows.findOne({ customerId: "bo" });
            } else {
              const row = await rows.findOne({ customerId: "bo" });
              await rows.upsert({ customerId: "cy", phone: row?.phone });
            }
            first = false;
          }),
          events: [event("CustomerRegistered"), event("CustomerRegistered")],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
        }),
    });
    const fromOf = async (customerId: string) =>
      (await storage.table.findOne({ customerId }))?.phone__from;
    expect(await fromOf("bo")).toBe(`${ana} "ana"`);
    expect(await fromOf("cy")).toContain(`"person":"ana","fingerprint":"${ana}"`);
    expect(await fromOf("cy")).toContain('"person":"bo"');
  });

  it.each([
    [
      "with its primary key",
      "SELECT id, customer_id, city, tags FROM bounda_rm_cards WHERE id = ?",
    ],
    ["without it", "SELECT customer_id, city, tags FROM bounda_rm_cards WHERE id = ?"],
    ["with every column", "SELECT * FROM bounda_rm_cards WHERE id = ?"],
  ])("follows a copy of a copy that the projection's own SQL read %s", async (_, sql) => {
    const layout = sealedLayoutOf({
      readModel: "cards",
      fields: {
        id: f.string().primaryKey(),
        customerId: f.string().person(),
        city: f.string().optional().personal({ clear: true }),
        tags: f.json().optional().personal({ clear: true }),
      },
    });
    const storage = await createNodeSqliteAdapter().adapter.createReadModel<
      Record<string, unknown>
    >({ name: "cards", fields: layout.stored, logger: silentLogger });
    const [ana, bo, cy] = [
      await createDisposableKey(),
      await createDisposableKey(),
      await createDisposableKey(),
    ];
    const keyOf = async (person: string | null) =>
      person === "bo" ? bo : person === "cy" ? cy : ana;
    const keys = {
      forWrite: keyOf,
      forCopy: keyOf,
      inPlaceOf: keyOf,
      forOpen: keyOf,
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    const from = `${ana.fingerprint} "ana"`;
    await storage.table.insert({
      id: "copy",
      customerId: "bo",
      city: "Lima",
      city__key: bo.fingerprint,
      city__from: from,
      tags: { b: 1, a: ["x"] },
      tags__key: bo.fingerprint,
    });
    await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: {
            ...projecting(async ({ table, client }) => {
              const row = await (
                client as { get(sql: string, params: unknown[]): Promise<Record<string, unknown>> }
              ).get(sql, ["copy"]);
              await (table as unknown as typeof storage.table).insert({
                id: "next",
                customerId: "cy",
                city: row.city,
                tags: row.tags,
              });
            }),
            name: "cards",
          },
          events: [event("CustomerRegistered")],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
        }),
    });
    const next = await storage.table.findOne({ id: "next" });
    expect(next?.city__from).toContain(`"person":"ana","fingerprint":"${ana.fingerprint}"`);
    expect(next?.city__from).toContain(`"person":"bo","fingerprint":"${bo.fingerprint}"`);
    expect(next?.tags__from).toBe(`${bo.fingerprint} "bo"`);
  });

  it("clears what the driver copied of a person to someone else's row before their forgetting in the same batch", async () => {
    const { layout, storage } = await setUp({
      customerId: f.string().primaryKey().person(),
      phone: f.string().optional().personal({ clear: true }),
    });
    const bo = await createDisposableKey();
    const keys = {
      forWrite: async () => bo,
      forCopy: async () => bo,
      inPlaceOf: async () => bo,
      forOpen: async (person: string) => (person === "bo" ? bo : null),
      kept: async () => false,
      categoryOf: async () => null,
      keptAsMuch: async () => true,
    };
    await storage.table.upsert({ customerId: "ana", phone: "555-0101", phone__key: "f-1" });
    const outcome = await storage.transact({
      subscriber: "s",
      wait: true,
      work: (transaction) =>
        projectBatch({
          tracer,
          readModel: projecting(async ({ table, client }) => {
            type Rows = Pick<typeof storage.table, "findOne" | "upsert">;
            const row = await (table as unknown as Rows).findOne({ customerId: "ana" });
            const { raw } = client as unknown as { readonly raw: Rows };
            await raw.upsert({ customerId: "bo", phone: row?.phone });
          }),
          events: [
            event("CustomerRegistered"),
            event("PersonalDataForgotten", "bounda", { fingerprints: ["f-1"] }),
          ],
          transaction,
          sealing: { layout, keys, indexer: null },
          logger: silentLogger,
          errorText: "omit",
          budget,
        }),
    });
    expect(outcome).toMatchObject({ acquired: true, value: 2 });
    const row = await storage.table.findOne({ customerId: "bo" });
    expect(row).toMatchObject({ phone__key: "forgotten" });
    expect(row?.phone ?? null).toBeNull();
  });
});

describe("projectBatch with a raw read", () => {
  it("notes on what a projection throws whom rawReadOf named, under the key a value of theirs goes under", async () => {
    const { layout, storage } = await setUp();
    const inForce = await createDisposableKey();
    const kept = { ...(await createDisposableKey()), retained: true };
    const keys = {
      forWrite: async (_person: string, category: string) =>
        category === "invoices" ? kept : inForce,
      forOpen: async () => null,
      kept: async () => false,
    };
    const failure = new Error("cannot list them");
    const rejected = await storage
      .transact({
        subscriber: "s",
        wait: true,
        work: (transaction) =>
          projectBatch({
            tracer,
            readModel: projecting(async ({ client }) => {
              await (
                client as { rawReadOf(persons: unknown, options?: object): Promise<void> }
              ).rawReadOf(["bea", "cai"], { categories: ["default", "invoices"] });
              throw failure;
            }),
            events: [event("CustomerRegistered")],
            transaction,
            sealing: { layout, keys: keys as never, indexer: null },
            logger: silentLogger,
            errorText: "omit",
            budget,
          }),
      })
      .catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(PartialBatchError);
    expect(readUnder({ person: "bea", error: failure })).toEqual([
      { person: "bea", fingerprint: inForce.fingerprint },
      { person: "bea", fingerprint: kept.fingerprint, retained: true },
    ]);
    expect(readersOf(failure, [])).toEqual(["bea", "cai"]);
  });
});

describe("createProjectionSubscriber", () => {
  it("reacts to a forgetting only for a read model with personal fields", async () => {
    const forgotten = "bounda.PersonalDataForgotten";
    for (const [viewFields, reacts] of [
      [fields, true],
      [{ id: f.string().primaryKey() }, false],
    ] as const) {
      const { layout, storage } = await setUp(viewFields);
      const subscriber = createProjectionSubscriber({
        aggregates: { byName: {} },
        tracer,
        readModel: {
          name: "customers",
          fields: viewFields,
          layout,
          storage,
          projectionsByEvent: {},
          personalData: null,
          queries: {},
        } as ReadModelRuntime,
        sealing: { keys: eachPerson(() => []), indexer: null, redactions: async () => [] },
        reached: null,
        stream: { lastPosition: async () => 0 },
        sealed: async () => new Map(),
        logger: silentLogger,
        errorText: "omit",
        budget,
      });
      expect(subscriber.reactsTo?.(forgotten)).toBe(reacts);
      expect(subscriber.reactsTo?.("customer.CustomerRegistered")).toBe(false);
    }
  });

  it("records, with the batch that starts the table, where the stream stood and the seals for good it held before it was read, and with no other", async () => {
    const viewFields = { customerId: f.string().primaryKey() };
    const { layout, storage } = await setUp(viewFields);
    const steps: string[] = [];
    let head = 7;
    let seals = new Map([["customer.CustomerRegistered", 2]]);
    const subscriber = createProjectionSubscriber({
      aggregates: { byName: {} },
      tracer,
      readModel: {
        ...projecting(async ({ event, table }) => {
          await (table as { upsert(row: object): Promise<void> }).upsert({
            customerId: (event as StoredEvent).aggregateId,
          });
        }),
        fields: viewFields,
        layout,
        storage,
        personalData: null,
        queries: {},
      } as unknown as ReadModelRuntime,
      sealing: { keys: eachPerson(() => []), indexer: null, redactions: async () => [] },
      reached: null,
      stream: {
        lastPosition: async () => {
          steps.push("head");
          return head;
        },
      },
      sealed: async () => {
        steps.push("sealed");
        return seals;
      },
      logger: silentLogger,
      errorText: "omit",
      budget,
    });
    const registered = (position: number): StoredEvent => ({
      ...event("CustomerRegistered"),
      id: `e-${position}`,
      position,
    });
    const deliver = (events: readonly StoredEvent[]) =>
      subscriber.deliver({
        read: async (afterPosition) => {
          steps.push(`read after ${afterPosition}`);
          return { events };
        },
        batchSize: 10,
        wait: true,
      });
    const from = async () => [
      await storage.checkpointStore.get("read-model:redacted-from:customers"),
      await storage.checkpointStore.get(
        "read-model:sealed-from:customers:customer.CustomerRegistered",
      ),
    ];

    expect(await deliver([registered(1), registered(2)])).toEqual({ outcome: "advanced" });
    expect(steps).toEqual(["head", "sealed", "read after 0"]);
    expect(await from()).toEqual([7, 2]);

    head = 9;
    seals = new Map([["customer.CustomerRegistered", 3]]);
    expect(await deliver([registered(3)])).toEqual({ outcome: "advanced" });
    expect(steps).toEqual(["head", "sealed", "read after 0", "read after 2"]);
    expect(await from()).toEqual([7, 2]);
  });

  it.each([
    ["is left for the rebuild to fill", "customer", false],
    ["is sealed when the read model projects nothing a rebuild would fill it from", "bounda", true],
  ])("a column marked later, beside what the driver wrote, %s", async (_, aggregateType, seals) => {
    const viewFields = {
      customerId: f.string().primaryKey().person(),
      phone: f.string().optional().personal({ clear: true }),
      email: f.string().optional().personal({ clear: true }),
    };
    const { layout, storage } = await setUp(viewFields);
    const key = await createDisposableKey();
    await storage.table.upsert({ customerId: "ana", phone: "555-0101" });
    await storage.table.upsert({ customerId: "bo", email: "bo@x" });
    await storage.checkpointStore.set("projection:customers", 1);
    await storage.checkpointStore.set(sourcedMark("customers", "phone"), unsourcedSince(0));
    await storage.checkpointStore.set(sourcedMark("customers", "email"), SOURCED);
    const written = { ...event("Written", aggregateType), position: 2 };
    const [projection] = projecting(async ({ client }) => {
      void (client as { readonly raw: unknown }).raw;
    }).projectionsByEvent["customer.CustomerRegistered"] as readonly object[];
    const subscriber = createProjectionSubscriber({
      aggregates: { byName: {} },
      tracer,
      readModel: {
        name: "customers",
        projectionsByEvent: { [`${aggregateType}.Written`]: [projection] },
        fields: viewFields,
        layout,
        storage,
        personalData: null,
        queries: {},
      } as unknown as ReadModelRuntime,
      sealing: {
        keys: eachPerson(() => [{ category: "default", key, retainedSince: null }]),
        indexer: null,
        redactions: async () => [],
      },
      reached: null,
      stream: { lastPosition: async () => 2 },
      sealed: async () => new Map(),
      logger: silentLogger,
      errorText: "omit",
      budget,
    });
    await subscriber.deliver({
      read: async () => ({ events: [written] }),
      batchSize: 10,
      wait: true,
    });
    const keyOf = async (customerId: string, field: string) =>
      (await storage.table.findOne({ customerId }))?.[`${field}__key`] ?? null;
    expect(await keyOf("ana", "phone")).toBe(seals ? key.fingerprint : null);
    expect(await keyOf("bo", "email")).toBe(key.fingerprint);
  });
});

describe("the keys of a batch", () => {
  it("names the person a forgetting in the batch is about, and the persons its events were opened for", () => {
    expect(
      batchPersons([event("PersonalDataForgotten", "bounda"), event("Other", "customer")]),
    ).toEqual(["ana"]);
    expect(batchPersons([event("Other", "customer")])).toEqual([]);
  });

  it("rejects with the person whose kept keys a forgetting needs, and the batch's", async () => {
    const { layout, storage } = await setUp();
    const error = await projectBatch({
      tracer,
      readModel: { name: "customers", projectionsByEvent: {} },
      events: [
        event("PersonalDataForgotten", "bounda", { retained: ["default"], fingerprints: ["f-1"] }),
      ],
      transaction: { table: storage.table, client: storage.client, unsettled: async () => [] },
      sealing: {
        layout,
        keys: {
          forWrite: () => createDisposableKey(),
          forCopy: () => createDisposableKey(),
          inPlaceOf: () => createDisposableKey(),
          forOpen: async () => null,
          kept: async () => false,
          categoryOf: () => Promise.reject(new KeysMissingError(["bo"])),
          keptAsMuch: async () => true,
        },
        indexer: null,
      },
      logger: silentLogger,
      errorText: "omit",
      budget,
    }).catch((caught: unknown) => caught);
    expect(error).toEqual(new KeysMissingError(["bo", "ana"]));
  });

  it("hands its work a ring that never fetches on its own, and runs it again once what it lacked is fetched", async () => {
    const asked: string[][] = [];
    let runs = 0;
    const opened = await withKeys({
      redactions: async () => [],
      keys: {
        predecessors: async () => [],
        discarded: () => createDisposableKey(),
        heldAllOf: async (persons) => {
          asked.push([...persons]);
          return new Map();
        },
        forgettingsOf: async () => new Map(),
        keptAsMuch: () => Promise.reject(new Error("not asked")),
      },
      events: [],
      run: async (keys) => {
        runs += 1;
        return keys.forOpen("zed", "f");
      },
    });
    expect(opened).toBeNull();
    expect(runs).toBe(2);
    expect(asked).toEqual([["zed"]]);
  });
});
