import { describe, expect, it } from "vitest";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { witnessed } from "./outside-calls.ts";
import { type ContractRow, contractFields } from "./table.contract.ts";

const model = { name: "orderSummary", fields: contractFields, logger: silentLogger };

const rejection = (work: () => Promise<unknown>): Promise<unknown> =>
  work().then(
    () => undefined,
    (error: unknown) => error,
  );

describe("witnessed", () => {
  it("refuses, by its name, a call on the storage made inside one of its transactions, and lets through those on the transaction's stores", async () => {
    const { adapter, calls } = witnessed(memory());
    const storage = await adapter.createStorage();
    await storage.checkpointStore.set("a", 1);
    const refused = await rejection(() =>
      storage.transact(async (transaction) => {
        await transaction.checkpointStore.set("a", 2);
        return storage.checkpointStore.get("a");
      }),
    );
    expect(refused).toEqual(
      new Error(
        "adapter.createStorage().checkpointStore.get was called inside a transaction of its database, outside it",
      ),
    );
    expect(calls).toEqual(["adapter.createStorage().checkpointStore.get"]);
    expect(await storage.checkpointStore.get("a")).toBe(1);
    expect(
      await storage.transact(async (transaction) => {
        await transaction.checkpointStore.set("a", 3);
        return transaction.checkpointStore.get("a");
      }),
    ).toBe(3);
    expect(calls).toHaveLength(1);
  });

  it("refuses a call on anything else the adapter hands out, a transaction opened inside another too", async () => {
    const { adapter, calls } = witnessed(memory());
    const storage = await adapter.createStorage();
    const readModel = await adapter.createReadModel<ContractRow>(model);
    const inside = (call: () => Promise<unknown>) =>
      rejection(() =>
        readModel.transact({ subscriber: "projection:orderSummary", wait: true, work: call }),
      );
    expect(await inside(() => storage.forgotten().checkpointStore.get("a"))).toBeInstanceOf(Error);
    expect(await inside(() => readModel.table.count())).toBeInstanceOf(Error);
    expect(await inside(() => storage.transact(async () => undefined))).toBeInstanceOf(Error);
    expect(await inside(() => adapter.createStorage())).toBeInstanceOf(Error);
    expect(calls).toEqual([
      "adapter.createStorage().forgotten",
      "adapter.createReadModel().table.count",
      "adapter.createStorage().transact",
      "adapter.createStorage",
    ]);
  });

  it("lets through a call on another adapter's stores, and one made once the transaction ended though its work started it", async () => {
    const { adapter, calls } = witnessed(memory());
    const other = witnessed(memory());
    const storage = await adapter.createStorage();
    const elsewhere = await other.adapter.createStorage();
    let ended = (): void => {};
    const after = new Promise<void>((resolve) => {
      ended = resolve;
    });
    let later: Promise<number> = Promise.resolve(0);
    await storage.transact(async () => {
      await elsewhere.checkpointStore.set("a", 1);
      later = after.then(() => storage.checkpointStore.get("a"));
    });
    ended();
    expect(await later).toBe(0);
    expect(await elsewhere.checkpointStore.get("a")).toBe(1);
    expect([...calls, ...other.calls]).toEqual([]);
  });

  it("watches the transactions of a read model and of its rebuild as the storage's", async () => {
    const { adapter, calls } = witnessed(memory());
    const readModel = await adapter.createReadModel<ContractRow>(model);
    const rebuild = await adapter.rebuildReadModel<ContractRow>({ ...model, progress: "rebuild" });
    const taken = await readModel.transact({
      subscriber: "projection:orderSummary",
      wait: true,
      work: (transaction) => transaction.table.count(),
    });
    expect(taken).toEqual({ acquired: true, value: 0 });
    expect(await rebuild.transact((transaction) => transaction.table.count())).toBe(0);
    expect(await rejection(() => rebuild.transact(() => rebuild.table.count()))).toBeInstanceOf(
      Error,
    );
    await rebuild.abort();
    expect(calls).toEqual(["adapter.rebuildReadModel().table.count"]);
  });

  it("runs what it is given as the work of each transaction begins, after what its caller did before", async () => {
    const order: string[] = [];
    const { adapter } = witnessed(memory(), () => order.push("entering"));
    const storage = await adapter.createStorage();
    order.push("before");
    await storage.transact(async () => {
      order.push("work");
    });
    expect(order).toEqual(["before", "entering", "work"]);
  });

  it("hands on what is no port as it is", async () => {
    const plain = memory();
    const { adapter } = witnessed(plain);
    expect(adapter.kind).toBe(plain.kind);
    expect(adapter.name).toBe(plain.name);
    const storage = await adapter.createStorage();
    expect(await storage.checkpointStore.get("a")).toBe(0);
    expect(await storage.persons.get("c-1")).toBeNull();
    expect(await adapter.schemaVersions()).toEqual(await plain.schemaVersions());
  });
});
