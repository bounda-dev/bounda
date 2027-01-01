import { beforeEach, describe, expect, it } from "vitest";
import { TenantForgottenError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { FieldsRecord } from "../../modules/view.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import type { Adapter, DropReadModelArgs, ReadModelRebuild } from "../adapter.ts";
import { rebuildFencing } from "../rebuild-fencing.ts";
import type { Checkpoint } from "../storage/checkpoint-store.ts";
import type { Table } from "../storage/table.ts";
import { pendingEvent } from "./fixtures.ts";
import type { AdapterContractArgs } from "./read-model-transaction.contract.ts";
import { type ContractRow, contractFields } from "./table.contract.ts";

/**
 * The shape the contract rebuilds `ContractRow` into: one field gone, one changed type, one new.
 */
export interface RebuiltRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly total: string;
  readonly lines: number;
}

/**
 * Field definitions matching `RebuiltRow`.
 */
export const rebuiltFields: FieldsRecord = {
  orderId: f.string().primaryKey(),
  customerId: f.string().index(),
  total: f.string(),
  lines: f.number(),
};

/**
 * What `readModelRebuildContract` needs from the harness.
 */
export interface ReadModelRebuildContractArgs extends AdapterContractArgs {}

export interface ReadModelRebuildContractFunction {
  (args: ReadModelRebuildContractArgs): void;
}

const NAME = "orderSummary";
const SUBSCRIBER = "projection:orderSummary";
const PROGRESS = "rebuild:orderSummary:0000000000000001";

const live = (orderId: string, total = 10): ContractRow => ({
  orderId,
  customerId: "c-1",
  status: "placed",
  total,
});

const rebuilt = (orderId: string, lines = 1): RebuiltRow => ({
  orderId,
  customerId: "c-1",
  total: "ten",
  lines,
});

const byId = { orderBy: { field: "orderId", direction: "asc" } } as const;

const withoutGenerations = (checkpoints: readonly Checkpoint[]): readonly Checkpoint[] =>
  checkpoints.filter(({ subscriber }) => subscriber !== rebuildFencing(NAME).generation);

/**
 * The behaviour every adapter's `rebuildReadModel` must exhibit.
 */
export const readModelRebuildContract: ReadModelRebuildContractFunction = ({
  create,
  concurrent = true,
}) => {
  describe("read model rebuild contract", () => {
    let adapter: Adapter;

    beforeEach(async () => {
      adapter = await create();
    });

    const open = <Row extends object>(
      fields: FieldsRecord = contractFields,
      progress = PROGRESS,
    ): Promise<ReadModelRebuild<Row>> =>
      adapter.rebuildReadModel<Row>({ name: NAME, fields, logger: silentLogger, progress });

    const openLive = <Row extends object>(fields: FieldsRecord = contractFields) =>
      adapter.createReadModel<Row>({ name: NAME, fields, logger: silentLogger });

    const project = <Row extends object>(
      rebuild: ReadModelRebuild<Row>,
      rows: readonly Row[],
      position: number,
      progress = PROGRESS,
    ) =>
      rebuild.transact(async ({ table, checkpointStore }) => {
        for (const row of rows) await table.upsert(row);
        await checkpointStore.set(progress, position);
      });

    it("fills a shadow the live table does not see until commit, then swaps them", async () => {
      const before = await openLive<ContractRow>();
      await before.table.insert(live("1"));
      await before.table.insert(live("2"));

      const rebuild = await open<RebuiltRow>(rebuiltFields);
      expect({ resumed: rebuild.resumed, position: rebuild.position }).toEqual({
        resumed: false,
        position: 0,
      });
      await project(rebuild, [rebuilt("1"), rebuilt("3")], 2);
      expect(await rebuild.table.count()).toBe(2);
      expect(await before.table.findMany(byId)).toEqual([live("1"), live("2")]);

      await rebuild.commit({ subscriber: SUBSCRIBER, position: 2 });
      await before.close();
      const after = await openLive<RebuiltRow>(rebuiltFields);
      expect(await after.table.findMany(byId)).toEqual([rebuilt("1"), rebuilt("3")]);
      expect(await after.table.findMany({ where: { customerId: "c-1" } })).toHaveLength(2);
      expect(await after.checkpointStore.get(SUBSCRIBER)).toBe(2);
      expect(withoutGenerations(await after.checkpointStore.list())).toEqual([
        { subscriber: SUBSCRIBER, position: 2 },
      ]);
      await after.close();
    });

    it("answers and leaves, for the writes and reads of one transaction, what the live table does", async () => {
      const fields: FieldsRecord = {
        orderId: f.string().primaryKey(),
        status: f.string().index().optional(),
        total: f.number(),
        placedAt: f.date().optional(),
        paid: f.boolean().optional(),
        tags: f.json().optional(),
      };
      interface MixedRow {
        readonly orderId: string;
        readonly status?: string;
        readonly total: number;
        readonly placedAt?: Date;
        readonly paid?: boolean;
        readonly tags?: unknown;
      }
      const placedAt = new Date("2027-01-01T10:20:30.456Z");
      const mixed = async (table: Table<MixedRow>): Promise<readonly unknown[]> => {
        const answers: unknown[] = [];
        for (const orderId of ["1", "2", "3", "4"]) {
          await table.upsert({ orderId, total: 1.5, placedAt, paid: false, tags: { b: 1, a: [] } });
        }
        await table.update({ orderId: "1" }, { status: "paid", paid: true });
        answers.push(await table.findOne({ orderId: "1" }));
        await table.update({ orderId: "1" }, { total: 2 });
        await table.update({ orderId: "2" }, { total: 3, tags: ["x"], placedAt: new Date(0) });
        await table.update({ orderId: "3" }, { total: 4, status: "it's \\ \u{1f600}" });
        await table.delete({ orderId: "4" });
        await table.insert({ orderId: "4", total: 5 });
        await table.insert({ orderId: "1", total: 6 });
        await table.insert({ orderId: "5", total: 7 });
        await table.update({ orderId: "6" }, { total: 8 });
        answers.push(await table.findMany({ where: { total: { gt: 2 } }, ...byId }));
        await table.update({ orderId: "5" }, { paid: true });
        await table.update({ status: "paid" }, { status: "sent" });
        answers.push(await table.count({ status: "sent" }));
        await table.delete({ orderId: "3" });
        answers.push(await table.findOne({ orderId: "3" }), await table.findMany(byId));
        return answers;
      };
      const model = await openLive<MixedRow>(fields);
      const { table } = model;
      const expected = await mixed(table);
      const rebuild = await open<MixedRow>(fields);
      expect(await rebuild.transact((transaction) => mixed(transaction.table))).toEqual(expected);
      expect(await rebuild.table.findMany(byId)).toEqual(await table.findMany(byId));
      // Rows of an earlier transaction, which the writes change without reading them.
      const changed = async (target: Table<MixedRow>): Promise<void> => {
        await target.update({ orderId: "1" }, { paid: false, tags: { z: null } });
        await target.update({ orderId: "2" }, { paid: true, tags: [1] });
        await target.update({ orderId: "4" }, { status: "late", placedAt });
        await target.delete({ orderId: "5" });
      };
      await changed(table);
      await rebuild.transact((transaction) => changed(transaction.table));
      expect(await rebuild.table.findMany(byId)).toEqual(await table.findMany(byId));
      await rebuild.abort();
      await model.close();
    });

    it("shows the rebuilt rows through the live table when the fields did not change", async () => {
      const model = await openLive<ContractRow>();
      await model.table.insert(live("1", 10));
      const rebuild = await open<ContractRow>();
      await project(rebuild, [live("1", 99)], 1);
      await rebuild.commit({ subscriber: SUBSCRIBER, position: 1 });
      expect(await model.table.findOne({ orderId: "1" })).toEqual(live("1", 99));
      await model.table.upsert(live("4"));
      expect(await model.table.count()).toBe(2);
      await model.close();
    });

    it("sets the checkpoint to the rebuilt position whether the projections were ahead or behind", async () => {
      const model = await openLive<ContractRow>();
      for (const current of [40, 1]) {
        await model.checkpointStore.set(SUBSCRIBER, current);
        const rebuild = await open<ContractRow>();
        await project(rebuild, [live("1")], 3);
        await rebuild.commit({ subscriber: SUBSCRIBER, position: 3 });
        expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(3);
      }
      await model.close();
    });

    it.skipIf(!concurrent)("waits for a projection batch in flight before it swaps", async () => {
      const model = await openLive<ContractRow>();
      const rebuild = await open<ContractRow>();
      await project(rebuild, [live("1", 99)], 5);
      const steps: string[] = [];
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = (): void => {};
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const batch = model.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: async ({ table }) => {
          await table.upsert(live("1", 7));
          entered();
          await held;
          steps.push("batch done");
        },
      });
      await inside;
      const committing = rebuild
        .commit({ subscriber: SUBSCRIBER, position: 5 })
        .then(() => steps.push("committed"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await Promise.all([batch, committing]);
      expect(steps).toEqual(["batch done", "committed"]);
      expect(await model.table.findMany()).toEqual([live("1", 99)]);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(5);
      await model.close();
    });

    it("lets a newer rebuild take over and stops the older one from writing anything", async () => {
      const model = await openLive<ContractRow>();
      const older = await open<ContractRow>();
      await project(older, [live("1")], 1);
      const newer = await open<ContractRow>();
      expect({ resumed: newer.resumed, position: newer.position }).toEqual({
        resumed: true,
        position: 1,
      });
      const superseded = { code: "REBUILD_SUPERSEDED", readModel: NAME };
      await expect(project(older, [live("2")], 2)).rejects.toMatchObject(superseded);
      await expect(older.commit({ subscriber: SUBSCRIBER, position: 2 })).rejects.toMatchObject(
        superseded,
      );
      await older.abort();
      expect(await newer.table.findMany()).toEqual([live("1")]);
      await project(newer, [live("3")], 3);
      await newer.commit({ subscriber: SUBSCRIBER, position: 3 });
      expect(await model.table.findMany(byId)).toEqual([live("1"), live("3")]);
      expect(withoutGenerations(await model.checkpointStore.list())).toEqual([
        { subscriber: SUBSCRIBER, position: 3 },
      ]);
      await model.close();
    });

    it("never lets a rebuild it took over from write again, however many come after", async () => {
      const first = await open<ContractRow>();
      const second = await open<ContractRow>();
      await second.abort();
      const third = await open<ContractRow>();
      const superseded = { code: "REBUILD_SUPERSEDED" };
      await expect(project(first, [live("1")], 1)).rejects.toMatchObject(superseded);
      await expect(project(second, [live("2")], 2)).rejects.toMatchObject(superseded);
      await project(third, [live("3")], 3);
      await first.abort();
      expect(await third.table.findMany()).toEqual([live("3")]);
      await third.abort();
    });

    it("leaves a rebuild of another read model alone", async () => {
      const orders = await open<ContractRow>();
      const other = await adapter.rebuildReadModel<ContractRow>({
        name: "customerSummary",
        fields: contractFields,
        logger: silentLogger,
        progress: "rebuild:customerSummary:0000000000000001",
      });
      await project(orders, [live("1")], 1);
      await other.abort();
      await orders.abort();
    });

    it.skipIf(!concurrent)(
      "takes over only once the older rebuild's batch in flight has committed",
      async () => {
        const older = await open<ContractRow>();
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered = (): void => {};
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const batch = older.transact(async ({ table, checkpointStore }) => {
          await table.upsert(live("1"));
          await checkpointStore.set(PROGRESS, 1);
          entered();
          await held;
        });
        await inside;
        const opening = open<ContractRow>();
        await new Promise<void>((resolve) => setImmediate(resolve));
        release();
        await batch;
        const newer = await opening;
        expect({ resumed: newer.resumed, position: newer.position }).toEqual({
          resumed: true,
          position: 1,
        });
        expect(await newer.table.findMany()).toEqual([live("1")]);
        await older.abort();
        await newer.abort();
      },
    );

    it("rolls a shadow batch and its progress back together when the work throws", async () => {
      const rebuild = await open<ContractRow>();
      await project(rebuild, [live("1")], 1);
      await expect(
        rebuild.transact(async ({ table, checkpointStore }) => {
          await table.upsert(live("2"));
          await checkpointStore.set(PROGRESS, 2);
          throw new Error("projection failed");
        }),
      ).rejects.toThrow("projection failed");
      expect(await rebuild.table.findMany()).toEqual([live("1")]);
      expect(await rebuild.checkpointStore.get(PROGRESS)).toBe(1);
      await rebuild.abort();
    });

    it("keeps a paused shadow and its progress, and resumes it under the same progress", async () => {
      const model = await openLive<ContractRow>();
      await model.table.insert(live("1"));
      const first = await open<ContractRow>();
      await project(first, [live("2", 20)], 2);
      await first.pause();
      expect(await model.table.findMany()).toEqual([live("1")]);

      const second = await open<ContractRow>();
      expect({ resumed: second.resumed, position: second.position }).toEqual({
        resumed: true,
        position: 2,
      });
      expect(await second.table.findMany()).toEqual([live("2", 20)]);
      expect(await second.checkpointStore.get(PROGRESS)).toBe(2);
      await project(second, [live("3", 30)], 3);
      await second.commit({ subscriber: SUBSCRIBER, position: 3 });
      expect(await model.table.findMany(byId)).toEqual([live("2", 20), live("3", 30)]);

      const afterCommit = await open<ContractRow>();
      expect({ resumed: afterCommit.resumed, position: afterCommit.position }).toEqual({
        resumed: false,
        position: 0,
      });
      expect(await afterCommit.table.count()).toBe(0);
      await afterCommit.abort();
      await model.close();
    });

    it("starts from a fresh shadow when the progress is another's, its shadow is gone, or it was aborted", async () => {
      const paused = await open<ContractRow>();
      await project(paused, [live("1")], 1);
      await paused.pause();
      const other = await open<ContractRow>(
        contractFields,
        "rebuild:orderSummary:ffffffffffffffff",
      );
      expect({ resumed: other.resumed, position: other.position }).toEqual({
        resumed: false,
        position: 0,
      });
      expect(await other.table.count()).toBe(0);
      await other.abort();

      const gone = await open<ContractRow>();
      expect({ resumed: gone.resumed, position: gone.position }).toEqual({
        resumed: false,
        position: 0,
      });
      expect(await gone.table.count()).toBe(0);
      expect(await gone.checkpointStore.get(PROGRESS)).toBe(0);
      await project(gone, [live("3")], 3);
      await gone.abort();
      const model = await openLive<ContractRow>();
      expect(withoutGenerations(await model.checkpointStore.list())).toEqual([]);
      await model.close();

      const afterAbort = await open<ContractRow>();
      expect(afterAbort.resumed).toBe(false);
      expect(await afterAbort.table.count()).toBe(0);
      await afterAbort.abort();
    });

    it("starts from a fresh shadow when the paused one has other fields, as one an older version left", async () => {
      const older = await open<ContractRow>();
      await project(older, [live("1")], 1);
      await older.pause();
      const newer = await open<ContractRow & { readonly from: string | null }>({
        ...contractFields,
        from: f.string().optional(),
      });
      expect({ resumed: newer.resumed, position: newer.position }).toEqual({
        resumed: false,
        position: 0,
      });
      expect(await newer.table.count()).toBe(0);
      expect(await newer.checkpointStore.get(PROGRESS)).toBe(0);
      await project(newer, [{ ...live("2"), from: "c-2" }], 2);
      expect(await newer.table.findMany()).toEqual([{ ...live("2"), from: "c-2" }]);
      await newer.pause();
      const without = await open<ContractRow>();
      expect(without.resumed).toBe(false);
      await without.abort();
    });

    it("forgets every rebuild's progress of the read model with the shadow it replaces, so none resumes on the fresh one", async () => {
      const otherCode = "rebuild:orderSummary:ffffffffffffffff";
      const byDay = (progress: string) =>
        adapter.rebuildReadModel<ContractRow>({
          name: "orderSummaryByDay",
          fields: contractFields,
          logger: silentLogger,
          progress,
        });
      const dayProgress = "rebuild:orderSummaryByDay:0000000000000001";
      const days = await byDay(dayProgress);
      await project(days, [live("d")], 4, dayProgress);
      await days.pause();
      const older = await open<ContractRow>();
      await project(older, [live("1")], 1);
      await older.pause();

      const newer = await open<ContractRow>(contractFields, otherCode);
      expect(newer.resumed).toBe(false);
      expect(
        (await newer.checkpointStore.list()).filter(({ subscriber }) =>
          subscriber.startsWith("rebuild:orderSummary:"),
        ),
      ).toEqual([{ subscriber: otherCode, position: 0 }]);
      const again = await open<ContractRow>();
      expect({ resumed: again.resumed, position: again.position }).toEqual({
        resumed: false,
        position: 0,
      });
      expect(await again.table.count()).toBe(0);
      await expect(project(newer, [live("2")], 2, otherCode)).rejects.toMatchObject({
        code: "REBUILD_SUPERSEDED",
      });
      await again.abort();

      const resumedDays = await byDay(dayProgress);
      expect({ resumed: resumedDays.resumed, position: resumedDays.position }).toEqual({
        resumed: true,
        position: 4,
      });
      expect(await resumedDays.table.findMany()).toEqual([live("d")]);
      await resumedDays.abort();
    });

    it("leaves the live table alone on abort", async () => {
      const model = await openLive<ContractRow>();
      await model.table.insert(live("1"));
      const aborted = await open<ContractRow>();
      await project(aborted, [live("2")], 2);
      await aborted.abort();
      expect(await model.table.findMany()).toEqual([live("1")]);
      await model.close();
    });

    it("refuses to open a live table its fields no longer match, before the rebuild and after it", async () => {
      const needsRebuild = {
        code: "INVALID_CONFIGURATION",
        message: expect.stringMatching(/needs a rebuild: run `bounda rebuild orderSummary`$/),
      };
      const before = await openLive<ContractRow>();
      await before.table.insert(live("1"));
      await before.close();
      await expect(openLive(rebuiltFields)).rejects.toMatchObject(needsRebuild);

      const rebuild = await open<RebuiltRow>(rebuiltFields);
      await project(rebuild, [rebuilt("1")], 1);
      await rebuild.commit({ subscriber: SUBSCRIBER, position: 1 });
      await expect(openLive(contractFields)).rejects.toMatchObject(needsRebuild);
      const after = await openLive<RebuiltRow>(rebuiltFields);
      expect(await after.table.findMany(byId)).toEqual([rebuilt("1")]);
      await after.close();
    });

    it("opens a live table with a new field or a field made required without a rebuild, keeping its rows", async () => {
      const before = await openLive<ContractRow>();
      await before.table.insert(live("1"));
      await before.close();
      const after = await openLive<ContractRow & { readonly note?: string }>({
        ...contractFields,
        paidAt: f.date(),
        note: f.string(),
      });
      expect(await after.table.findMany(byId)).toEqual([live("1")]);
      const paid = { ...live("2"), paidAt: new Date("2026-01-02T03:04:05.000Z"), note: "gift" };
      await after.table.upsert(paid);
      expect(await after.table.findOne({ orderId: "2" })).toEqual(paid);
      await after.close();
    });

    it("creates the live table when the read model never had one, and can rebuild again", async () => {
      const first = await open<RebuiltRow>(rebuiltFields);
      await project(first, [rebuilt("1")], 1);
      await first.commit({ subscriber: SUBSCRIBER, position: 1 });
      const second = await open<RebuiltRow>(rebuiltFields);
      await project(second, [rebuilt("2")], 2);
      await second.commit({ subscriber: SUBSCRIBER, position: 2 });
      const model = await openLive<RebuiltRow>(rebuiltFields);
      expect(await model.table.findMany({ where: { customerId: "c-1" } })).toEqual([rebuilt("2")]);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(2);
      await model.close();
    });

    it("drops the table and the shadow of a read model, with what the decision wrote", async () => {
      const model = await openLive<ContractRow>();
      await model.table.insert(live("1"));
      await model.checkpointStore.set(SUBSCRIBER, 4);
      const paused = await open<ContractRow>();
      await project(paused, [live("2")], 2);
      await paused.pause();
      const drop = (decide: DropReadModelArgs["decide"], forgotten = false) =>
        adapter.dropReadModel({ name: NAME, subscriber: SUBSCRIBER, forgotten, decide });

      expect(await drop(async (store) => (await store.get(SUBSCRIBER)) !== 4)).toBe(false);
      const failed = drop(async (store) => {
        await store.remove(SUBSCRIBER);
        throw new Error("undecided");
      });
      await expect(failed).rejects.toThrow("undecided");
      expect(await model.table.findMany(byId)).toEqual([live("1")]);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(4);

      const since = "2026-03-01T00:00:00.000Z";
      await model.fence.set({ state: "forgotten", tenant: "acme", since });
      await expect(drop(async () => true)).rejects.toThrow(TenantForgottenError);
      expect(await model.table.count()).toBe(1);
      const dropped = await drop(async (store) => {
        await store.remove(SUBSCRIBER);
        return true;
      }, true);
      expect(dropped).toBe(true);
      expect(await model.checkpointStore.get(SUBSCRIBER)).toBe(0);
      await model.close();
      const tables = (await adapter.inspect()).filter(({ store }) => store === "readModel");
      expect(tables).toEqual([]);
    });

    it("keeps a read model named after a storage table apart from the storage", async () => {
      const storage = await adapter.createStorage();
      await storage.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
      for (const name of [
        "events",
        "checkpoints",
        "inbox",
        "deadLetters",
        "scheduledCommands",
        "snapshots",
      ]) {
        const model = await adapter.createReadModel<ContractRow>({
          name,
          fields: contractFields,
          logger: silentLogger,
        });
        await model.table.insert(live("1"));
        await model.close();
        const rebuild = await adapter.rebuildReadModel<RebuiltRow>({
          name,
          fields: rebuiltFields,
          logger: silentLogger,
          progress: `rebuild:${name}:0000000000000001`,
        });
        await rebuild.commit({ subscriber: `projection:${name}`, position: 1 });
      }
      expect(await storage.eventStore.lastPosition()).toBe(1);
      expect(
        (await storage.eventStore.load({ aggregateType: "order", aggregateId: "1" })).version,
      ).toBe(1);
      await storage.close();
    });
  });
};
