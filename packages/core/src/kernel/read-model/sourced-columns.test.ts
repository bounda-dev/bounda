import { describe, expect, it } from "vitest";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import { sealedLayoutOf } from "./sealed-rows.ts";
import { layoutDigest, settledMark } from "./sealed-settle.ts";
import {
  markedWith,
  marksDigest,
  noteBatch,
  SOURCED,
  setRows,
  sourcedMark,
  supersedeRebuilds,
  unsourcedSince,
} from "./sourced-columns.ts";

const layout = sealedLayoutOf({
  readModel: "people",
  fields: {
    customerId: f.string().primaryKey().person(),
    name: f.string().optional().personal(),
    referrer: f.string().optional().personal(),
    city: f.string().optional().notPersonal(),
  },
});
const digest = layoutDigest({ layout });
const MARKS = marksDigest("these");
const event = (type: string, aggregateType = "customer"): StoredEvent =>
  ({ type, aggregateType, aggregateId: "ana", position: 7, payload: {} }) as unknown as StoredEvent;

const setUp = async (held: Readonly<Record<string, number>>) => {
  const { checkpointStore } = await memory().createStorage();
  for (const [row, position] of Object.entries(held)) await checkpointStore.set(row, position);
  const writes: string[] = [];
  const counted: CheckpointStore = {
    ...checkpointStore,
    set: async (row, position) => {
      writes.push(row);
      await checkpointStore.set(row, position);
    },
  };
  const note = (args: { readonly early?: number; readonly event?: StoredEvent }) =>
    noteBatch({
      checkpointStore: counted,
      layout,
      indexer: null,
      events: [args.event ?? event("Registered")],
      early: args.early ?? 0,
      marks: MARKS,
    });
  const at = (field: string) => checkpointStore.get(sourcedMark("people", field));
  return { store: counted, note, at, writes };
};

describe("noteBatch", () => {
  const others = {
    [sourcedMark("people", "name")]: SOURCED,
    [sourcedMark("people", "city")]: SOURCED,
    [sourcedMark("people", "gone")]: SOURCED,
  };

  it("notes nothing in a table this layout took, or that none did", async () => {
    for (const settled of [digest, 0]) {
      const { note, writes } = await setUp({ ...others, [settledMark("people")]: settled });
      await note({});
      await note({ early: 7 });
      expect(writes).toEqual([]);
    }
  });

  it("notes, in a table another layout took, the columns it writes that only that one marks", async () => {
    const { note, at } = await setUp({ ...others, [settledMark("people")]: digest + 1 });
    await note({});
    expect([await at("name"), await at("city"), await at("gone")]).toEqual([
      SOURCED,
      unsourcedSince(0),
      SOURCED,
    ]);
  });

  it("notes the columns it does not write either when it goes past a forgetting", async () => {
    const { note, at } = await setUp({ ...others, [settledMark("people")]: digest + 1 });
    await note({ event: event("PersonalDataForgotten", "bounda") });
    expect(await at("gone")).toBe(unsourcedSince(0));
    expect(await at("name")).toBe(SOURCED);
  });

  it("notes an event in the clear in the columns the deploy of these marks marked, and never lowers what it holds", async () => {
    const { note, at } = await setUp({
      ...others,
      [settledMark("people")]: digest,
      [sourcedMark("people", "referrer")]: SOURCED,
      [markedWith("people", "referrer")]: MARKS,
      [markedWith("people", "name")]: marksDigest("others"),
    });
    await note({ early: 7 });
    expect(await at("referrer")).toBe(unsourcedSince(7));
    await note({ early: 3 });
    expect(await at("referrer")).toBe(unsourcedSince(7));
    expect(await at("name")).toBe(SOURCED);
  });
});

describe("setRows", () => {
  it("writes only the rows that change", async () => {
    const { store, writes } = await setUp({ a: 1, b: 1 });
    await setRows({
      checkpointStore: store,
      rows: await store.list(),
      wanted: { a: 1, b: 2, c: 3 },
    });
    expect(writes).toEqual(["b", "c"]);
  });
});

describe("supersedeRebuilds", () => {
  it("raises the generation past the one a rebuild that takes over meanwhile set", async () => {
    const { store } = await setUp({ "rebuilding:people": 4 });
    let raced = false;
    await supersedeRebuilds(
      {
        get: store.get,
        compareAndSet: async (row, expected, position) => {
          if (!raced) {
            raced = true;
            await store.set(row, 5);
          }
          return store.compareAndSet(row, expected, position);
        },
      },
      "people",
    );
    expect(await store.get("rebuilding:people")).toBe(6);
  });
});
