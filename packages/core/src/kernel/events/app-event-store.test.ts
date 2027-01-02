import { describe, expect, it } from "vitest";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { Snapshot } from "../../adapter/storage/snapshot-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { memory } from "../../memory/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { gdpr } from "../laws/gdpr.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { decidedOn } from "../personal-data/redacted-states.ts";
import { createPersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import {
  choosePorts,
  defaultPorts,
  orderAggregateEntry,
  testMaster,
  testTenantKeys,
  testWrapping,
} from "../test-support.ts";
import { type AppStorage, appStorage } from "./app-event-store.ts";

const setUp = async () => {
  const unwrapped: string[] = [];
  const written = await memory().createStorage();
  const wrapping = createPersonalKeyWrapping({
    tenantKeys: {
      ...testTenantKeys,
      keyOf: async (kid) => {
        unwrapped.push(kid);
        return testTenantKeys.keyOf(kid);
      },
    },
    master: testMaster,
    clock: createFixedClock(),
  });
  const storage = appStorage({
    categories: buildPersonalCategories({ module: undefined, retention: null }),
    stored: storedTypesOf([]),
    storage: written,
    aggregates: buildAggregates({ registry: { aggregates: {}, readModels: {} }, ports: {} }),
    processes: { byName: {} },
    wrapping,
  });
  await storage.personalKeys.create("c-1", DEFAULT_PERSONAL_CATEGORY);
  const stored = await written.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
  if (stored === null) throw new Error("no key stored");
  // A read that started before a removal, as a projection's, keeps the key again.
  const readMeanwhile = () => wrapping.over(written.personalKeys).open("c-1", stored);
  return { unwrapped, written, storage, stored, readMeanwhile };
};

const snapshotOf = (aggregateId: string): Snapshot => ({
  aggregateType: "order",
  aggregateId,
  version: 1,
  fingerprint: "fp",
  state: "{}",
  persons: [],
});

describe("appStorage", () => {
  it("keeps snapshots as the adapter stores them, and nothing to seal answers with, without keys", async () => {
    const { written, storage } = await setUp();
    expect(storage.atRest).toBeNull();
    await storage.snapshotStore.put(snapshotOf("1"));
    await storage.transact(({ snapshotStore }) => snapshotStore.put(snapshotOf("2")));
    for (const id of ["1", "2"]) {
      const stream = { aggregateType: "order", aggregateId: id };
      expect(await written.snapshotStore.get(stream)).toEqual(snapshotOf(id));
    }
  });

  it("seals what a write is checked for before the transaction opens, which waits for no key", async () => {
    const steps: string[] = [];
    const written = await memory().createStorage();
    const noted = (step: string) => async () => {
      steps.push(step);
      return { $sealed: { kid: "k", iv: "iv", data: step } };
    };
    const storage = appStorage({
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      stored: storedTypesOf([]),
      storage: {
        ...written,
        transact: (work) => {
          steps.push("transaction");
          return written.transact(work);
        },
      },
      aggregates: buildAggregates({ registry: { aggregates: {}, readModels: {} }, ports: {} }),
      processes: { byName: {} },
      wrapping: testWrapping(),
      atRest: { seal: noted("sealed") } as unknown as NonNullable<AppStorage["atRest"]>,
    });
    await storage.snapshotStore.put(decidedOn(snapshotOf("1"), { persons: ["c-1"], since: 0 }));
    expect(steps).toEqual(["sealed", "transaction"]);
  });

  it("drops a key a transaction removes once it commits, even one kept again meanwhile", async () => {
    const { unwrapped, written, storage, stored, readMeanwhile } = await setUp();
    expect(unwrapped).toHaveLength(0);
    await storage.transact(async (transaction) => {
      await transaction.personalKeys.remove("c-1", stored.fingerprint);
      await readMeanwhile();
    });
    expect(unwrapped).toHaveLength(1);
    // The row put back, as a restore would: unwrapped again, so the cache had let it go.
    await written.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, stored);
    await storage.personalKeys.held("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(unwrapped).toHaveLength(2);
  });

  it("keeps a key whose removal did not commit", async () => {
    const { unwrapped, storage, stored, readMeanwhile } = await setUp();
    await expect(
      storage.transact(async (transaction) => {
        await transaction.personalKeys.remove("c-1", stored.fingerprint);
        await readMeanwhile();
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(await storage.personalKeys.held("c-1", DEFAULT_PERSONAL_CATEGORY)).not.toBeNull();
    expect(unwrapped).toHaveLength(1);
  });

  it("hands a transaction's reads each event in its current shape and under its current name", async () => {
    const order = orderAggregateEntry();
    // `orderPlaced` was `OrderCreated`, whose version 1 took `sum` where it takes `total` now.
    const registry = stamped({
      aggregates: {
        order: {
          ...order,
          upcasts: {
            orderPlaced: {
              formerly: ["OrderCreated"],
              upcasts: [(payload: { readonly sum: number }) => ({ total: payload.sum })],
            },
          },
        },
      },
      readModels: {},
    } satisfies HandBuiltRegistry);
    const config = resolveConfig(
      { storage: memory(), ports: defaultPorts(registry) },
      [gdpr],
      null,
    );
    const written = await memory().createStorage();
    const held = [
      ["o-1", "OrderPlaced"],
      ["o-2", "OrderCreated"],
    ] as const;
    for (const [aggregateId, type] of held) {
      await written.eventStore.append({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [
          {
            id: aggregateId,
            aggregateType: "order",
            aggregateId,
            version: 1,
            type,
            payload: { sum: 10 },
            timestamp: "2026-01-01T00:00:00.000Z",
            metadata: {
              correlationId: "c",
              causationId: "c",
              depth: 0,
              schemaVersion: 1,
              system: false,
            },
            person: null,
          },
        ],
      });
    }
    const storage = appStorage({
      categories: buildPersonalCategories({ module: undefined, retention: null }),
      stored: storedTypesOf(await written.eventStore.types()),
      storage: written,
      aggregates: buildAggregates({ registry, ports: choosePorts(registry, config) }),
      processes: { byName: {} },
      wrapping: testWrapping(),
    });
    const read = await storage.transact(async (transaction) =>
      Promise.all(
        held.map(async ([aggregateId]) =>
          (await transaction.eventStore.load({ aggregateType: "order", aggregateId })).events.map(
            ({ type, payload, metadata }) => [type, metadata.schemaVersion, payload],
          ),
        ),
      ),
    );
    expect(read).toEqual([
      [["OrderPlaced", 2, { total: 10 }]],
      [["OrderPlaced", 2, { total: 10 }]],
    ]);
  });
});
