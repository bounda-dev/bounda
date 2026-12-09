import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEFAULT_PERSONAL_CATEGORY, fieldBuilder as f, silentLogger } from "@bounda-dev/core";
import type { AppendArgs, Storage, StorageTransaction } from "@bounda-dev/core/adapter";
import { contractFields, pendingEvent } from "@bounda-dev/core/adapter/testing";
import { describe, expect, it } from "vitest";
import { durableObjectAdapter } from "../src/adapter.ts";

interface Row {
  readonly orderId: string;
  readonly customerId: string;
  readonly status: string;
  readonly total: number;
}

const fresh = () => env.STORE.get(env.STORE.newUniqueId());
const SUBSCRIBER = "projection:orderSummary";
const order = (orderId: string): Row => ({
  orderId,
  customerId: "c-1",
  status: "placed",
  total: 1,
});

const openModel = (storage: DurableObjectState["storage"]) =>
  durableObjectAdapter({ storage, options: {} }).createReadModel<Row>({
    name: "orderSummary",
    fields: contractFields,
    logger: silentLogger,
  });

describe("read model tables in a Durable Object", () => {
  it("reopens a table unchanged, and indexes a field newly unique", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const adapter = durableObjectAdapter({ storage: state.storage, options: {} });
      const evolved: string[] = [];
      const logger = {
        ...silentLogger,
        info: (message: string) => {
          evolved.push(message);
        },
      };
      const open = (fields: typeof contractFields) =>
        adapter.createReadModel<Row>({ name: "orderSummary", fields, logger });
      const { table } = await open(contractFields);
      await table.upsert(order("1"));
      await table.upsert(order("2"));
      await open(contractFields);
      expect(evolved).toEqual([]);
      const unique = { ...contractFields, status: f.string().unique().notPersonal() };
      await expect(open(unique)).rejects.toThrow(/UNIQUE/);
      await table.update({ orderId: "1" }, { status: "one" });
      await open(unique);
      expect(evolved).toEqual(["read model table evolved"]);
    });
  });
});

describe("read model transactions in a Durable Object", () => {
  it("commits the rows and the checkpoint together and rolls both back on a throw", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const model = await openModel(state.storage);
      expect(
        await model.transact({
          subscriber: SUBSCRIBER,
          wait: false,
          work: async ({ table, checkpointStore }) => {
            await table.upsert(order("1"));
            await table.update({ orderId: "1" }, { total: 2 });
            expect(await table.findOne({ orderId: "1" })).toEqual({ ...order("1"), total: 2 });
            await table.update({ orderId: "1" }, { total: 1 });
            await checkpointStore.compareAndSet(SUBSCRIBER, 0, 1);
            expect(await checkpointStore.get(SUBSCRIBER)).toBe(1);
            return "kept";
          },
        }),
      ).toEqual({ acquired: true, value: "kept" });
      await expect(
        model.transact({
          subscriber: SUBSCRIBER,
          wait: false,
          work: async ({ table, checkpointStore, client }) => {
            await table.upsert(order("2"));
            await checkpointStore.compareAndSet(SUBSCRIBER, 1, 2);
            (client.raw as SqlStorage).exec(
              `UPDATE "bounda_rm_order_summary" SET "status" = 'paid' WHERE "order_id" = '1'`,
            );
            throw new Error("projection failed");
          },
        }),
      ).rejects.toThrow("projection failed");
      expect(await model.table.findMany()).toEqual([order("1")]);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(1);
    });
  });

  it("never runs two transactions of one subscriber at once", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const model = await openModel(state.storage);
      const steps: string[] = [];
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = model.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: async ({ table }) => {
          steps.push("first in");
          await table.upsert(order("1"));
          await held;
          steps.push("first out");
        },
      });
      const second = model.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: async ({ table }) => {
          steps.push("second in");
          expect(await table.findOne({ orderId: "1" })).toEqual(order("1"));
        },
      });
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      release();
      await Promise.all([first, second]);
      expect(steps).toEqual(["first in", "first out", "second in"]);
    });
  });

  it("lets a rebuild swap only once the projection batch in flight has committed", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const adapter = durableObjectAdapter({ storage: state.storage, options: {} });
      const model = await openModel(state.storage);
      const rebuild = await adapter.rebuildReadModel<Row>({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
        progress: "rebuild:orderSummary:1",
      });
      await rebuild.transact(async ({ table, checkpointStore }) => {
        await table.upsert({ ...order("1"), total: 99 });
        await checkpointStore.set("rebuild:orderSummary:1", 5);
      });
      const steps: string[] = [];
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const batch = model.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: async ({ table }) => {
          await table.upsert({ ...order("1"), total: 7 });
          await held;
          steps.push("batch done");
        },
      });
      const committing = rebuild
        .commit({ subscriber: SUBSCRIBER, position: 5 })
        .then(() => steps.push("committed"));
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      release();
      await Promise.all([batch, committing]);
      expect(steps).toEqual(["batch done", "committed"]);
      expect(await model.table.findMany()).toEqual([{ ...order("1"), total: 99 }]);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(5);
    });
  });

  it("lets a newer rebuild take over only once the older one's batch in flight has committed", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const adapter = durableObjectAdapter({ storage: state.storage, options: {} });
      const progress = "rebuild:orderSummary:1";
      const open = () =>
        adapter.rebuildReadModel<Row>({
          name: "orderSummary",
          fields: contractFields,
          logger: silentLogger,
          progress,
        });
      const older = await open();
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const batch = older.transact(async ({ table, checkpointStore }) => {
        await table.upsert(order("1"));
        await checkpointStore.set(progress, 1);
        await held;
      });
      const opening = open();
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      release();
      await batch;
      const newer = await opening;
      expect({ resumed: newer.resumed, position: newer.position }).toEqual({
        resumed: true,
        position: 1,
      });
      expect(await newer.table.findMany()).toEqual([order("1")]);
      await expect(older.transact(async () => {})).rejects.toMatchObject({
        code: "REBUILD_SUPERSEDED",
      });
    });
  });

  it("completes a batch while a timer is pending outside it", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const model = await openModel(state.storage);
      const fired: string[] = [];
      const timer = new Promise<void>((resolve) =>
        setTimeout(() => {
          fired.push("timer");
          resolve();
        }, 1),
      );
      await model.transact({
        subscriber: SUBSCRIBER,
        wait: false,
        work: async ({ table }) => {
          for (let index = 0; index < 200; index += 1) await table.upsert(order(`${index}`));
        },
      });
      await timer;
      expect({ fired, rows: await model.table.count() }).toEqual({ fired: ["timer"], rows: 200 });
    });
  });
});

describe("appends in a Durable Object", () => {
  const key = { key: "k-one", fingerprint: "f-one", kid: null };
  const appendNaming = (
    storage: Storage,
    names: Pick<AppendArgs, "persons" | "touches">,
  ): Promise<unknown> =>
    storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
      ...names,
    });

  // A transaction held open while another call appends: the event store contract's cases that
  // wait on one another, inside the object.
  const heldUp = async (
    write: (tx: StorageTransaction) => Promise<unknown>,
    names: Pick<AppendArgs, "persons" | "touches">,
  ): Promise<{ readonly refusal: unknown; readonly position: number }> =>
    runInDurableObject(fresh(), async (_instance, state) => {
      const storage = await durableObjectAdapter({
        storage: state.storage,
        options: {},
      }).createStorage();
      await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, key);
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const transaction = storage.transact(async (tx) => {
        await write(tx);
        await held;
      });
      const append = appendNaming(storage, names).catch((error: unknown) => error);
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      release();
      await transaction;
      return { refusal: await append, position: await storage.eventStore.lastPosition() };
    });

  it("refuses an append that a transaction restricting its person held up", async () => {
    const { refusal, position } = await heldUp(
      (tx) =>
        tx.persons.restrict("c-1", {
          ground: "accuracy-contested",
          categories: null,
          since: new Date(),
          by: "r-1",
        }),
      {
        touches: ["c-1"],
      },
    );
    expect(refusal).toMatchObject({ code: "PROCESSING_RESTRICTED", personId: "c-1" });
    expect(position).toBe(0);
  });

  it("refuses an append that a transaction forgetting its person held up", async () => {
    const { refusal, position } = await heldUp(
      (tx) => tx.personalKeys.remove("c-1", key.fingerprint),
      {
        persons: [{ person: "c-1", fingerprint: key.fingerprint }],
      },
    );
    expect(refusal).toMatchObject({ code: "CONCURRENCY_CONFLICT", personId: "c-1" });
    expect(position).toBe(0);
  });
});
