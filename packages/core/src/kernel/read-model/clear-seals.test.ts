import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import {
  clearSealedIn,
  noteForgotten,
  recordClearSealed,
  sealsOfTable,
  tableSeals,
} from "./clear-seals.ts";

const TYPE = "customer.Referred";

const stream = async () => {
  const { checkpointStore } = await memory().createStorage();
  return {
    seal: (head: number, type = TYPE) =>
      recordClearSealed({ checkpoints: checkpointStore, types: [type], head }),
    sealKept: (head: number) =>
      recordClearSealed({
        checkpoints: checkpointStore,
        types: [TYPE],
        head,
        kept: new Set([TYPE]),
      }),
    forget: (position: number) => noteForgotten(checkpointStore, position),
    read: async () => clearSealedIn(await checkpointStore.list()),
  };
};

describe("clearSealedIn", () => {
  it("tells the last seal of each type and how far the stream went then", async () => {
    const { seal, read } = await stream();
    const first = await seal(3);
    const other = await seal(4, "customer.Moved");
    const last = await seal(7);
    expect(last).not.toBe(first);
    const { marks, through } = await read();
    expect(marks).toEqual(
      new Map([
        [TYPE, last],
        ["customer.Moved", other],
      ]),
    );
    expect([through(TYPE), through("customer.Moved"), through("customer.Unknown")]).toEqual([
      7, 4, 0,
    ]);
  });

  it("tells the furthest any of them went, whichever committed last", async () => {
    const { seal, forget, read } = await stream();
    await seal(6);
    await seal(5);
    await forget(6);
    const { through, forgottenSince } = await read();
    expect(through(TYPE)).toBe(6);
    expect(forgottenSince(TYPE, 0)).toBe(true);
  });

  it("tells a forgetting after the last seal, and none before it", async () => {
    const { seal, forget, read } = await stream();
    await forget(2);
    await seal(3);
    expect((await read()).forgottenSince(TYPE, 0)).toBe(false);
    await forget(4);
    expect((await read()).forgottenSince(TYPE, 0)).toBe(true);
  });

  it("goes on telling one between two seals of a table filled before the first alone", async () => {
    const { seal, forget, read } = await stream();
    await seal(3);
    await forget(4);
    await seal(6);
    const { forgottenSince } = await read();
    expect([forgottenSince(TYPE, 2), forgottenSince(TYPE, 3), forgottenSince(TYPE, 5)]).toEqual([
      true,
      true,
      false,
    ]);
    await seal(8);
    expect((await read()).forgottenSince(TYPE, 2)).toBe(true);
  });
});

describe("a seal of what a forgetting before it kept", () => {
  it("has a mark of its own, which no other seal of the type moves", async () => {
    const { seal, sealKept, read } = await stream();
    expect((await read()).kept).toEqual(new Map());
    const mark = await sealKept(3);
    await seal(3);
    const { kept, marks } = await read();
    expect(kept).toEqual(new Map([[TYPE, mark]]));
    expect(marks.get(TYPE)).not.toBe(mark);
  });
});

describe("sealsOfTable", () => {
  it("tells apart the seals of each kind a table keeps", () => {
    const forGood = new Map([[TYPE, 1]]);
    const marks = new Map([[TYPE, 2]]);
    const kept = new Map([[TYPE, 3]]);
    expect(sealsOfTable(tableSeals(forGood, { marks, kept }))).toEqual({
      forGood,
      clear: marks,
      kept,
    });
  });
});
