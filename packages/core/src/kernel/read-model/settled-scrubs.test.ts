import { describe, expect, it, vi } from "vitest";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ReadModelRestoringError,
  RebuildSupersededError,
  TenantFrozenError,
} from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { sealedFromPrefix } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { noteForgotten } from "./clear-seals.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import { freshMark, setSeals } from "./seal-marks.ts";
import { sealedLayoutOf } from "./sealed-rows.ts";
import {
  createSettledScrubs,
  recordSealedClear,
  recordSealedForGood,
  recordSettled,
  settledTypes,
  streamSeals,
} from "./settled-scrubs.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

const checkpoints = async (): Promise<CheckpointStore> =>
  (await memory().createStorage()).checkpointStore;

const rows = async (store: CheckpointStore): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await store.list()).map(({ subscriber, position }) => [subscriber, position]),
  );

const set = async (store: CheckpointStore, values: Record<string, number>): Promise<void> => {
  for (const [row, position] of Object.entries(values)) await store.set(row, position);
};

const LAST_SETTLED = "read-models:last-settled";

describe("recordSettled", () => {
  it("keeps per type the last redaction settled, and marks each settling anew", async () => {
    const stream = await checkpoints();
    await recordSettled({
      checkpoints: stream,
      position: 7,
      types: ["customer.AddressSet", "loyalty.PointsSet"],
    });
    const first = await stream.get(LAST_SETTLED);
    await recordSettled({ checkpoints: stream, position: 5, types: ["customer.AddressSet"] });
    const last = await stream.get(LAST_SETTLED);
    expect(await rows(stream)).toEqual({
      "read-models:scrub-settled:customer.AddressSet": 7,
      "read-models:scrub-settled:loyalty.PointsSet": 7,
      [LAST_SETTLED]: last,
    });
    expect(first).toBeGreaterThan(0);
    expect(last).toBeGreaterThan(0);
    expect(last).not.toBe(first);
  });
});

describe("recordSealedForGood", () => {
  it("keeps per type the mark of its last seal, which marks the settling", async () => {
    const stream = await checkpoints();
    await recordSealedForGood({
      checkpoints: stream,
      types: ["customer.AddressSet", "loyalty.PointsSet"],
    });
    const first = await stream.get(LAST_SETTLED);
    await recordSettled({ checkpoints: stream, position: 5, types: ["customer.AddressSet"] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    const last = await stream.get(LAST_SETTLED);
    expect(await rows(stream)).toEqual({
      "read-models:scrub-settled:customer.AddressSet": 5,
      "read-models:sealed-for-good:customer.AddressSet": last,
      "read-models:sealed-for-good:loyalty.PointsSet": first,
      [LAST_SETTLED]: last,
    });
    expect(first).toBeGreaterThan(0);
    expect(last).not.toBe(first);
  });
});

const readModel = (
  name: string,
  store: CheckpointStore,
  projects: readonly string[],
): ReadModelRuntime =>
  ({
    name,
    layout: sealedLayoutOf({
      readModel: name,
      fields: { customerId: f.string().primaryKey().person(), note: f.string().personal() },
    }),
    storage: { checkpointStore: store },
    projectionsByEvent: Object.fromEntries(projects.map((type) => [type, [{}]])),
  }) as unknown as ReadModelRuntime;

const NO_AGGREGATES = { byName: {} } as unknown as AggregatesRuntime;

type Rebuild = (
  name: string,
  options: { readonly maxEvents: number; readonly needed: () => Promise<boolean> },
) => Promise<RebuildReadModelResult>;

interface GateArgs {
  readonly stream: CheckpointStore;
  readonly readModels: readonly ReadModelRuntime[];
  readonly aggregates?: AggregatesRuntime;
  readonly rebuild?: Rebuild;
  readonly served?: () => number | null;
  readonly sealedUpTo?: (position: number) => Promise<boolean>;
}

// A rebuild that takes the table's place at once, the stream standing at 1000.
const done =
  (readModels: readonly ReadModelRuntime[], rebuilt: string[], stream: CheckpointStore): Rebuild =>
  async (name) => {
    rebuilt.push(name);
    const store = readModels.find((readModel) => readModel.name === name)?.storage
      .checkpointStore as CheckpointStore;
    await store.set(`read-model:redacted-from:${name}`, 1_000);
    await setSeals(store, `read-model:sealed-from:${name}:`, await streamSeals(stream));
    await store.set(`read-model:table:${name}`, freshMark());
    return { events: 0, position: 1_000, done: true };
  };

const gate = ({
  stream,
  readModels,
  aggregates = NO_AGGREGATES,
  rebuild,
  served,
  sealedUpTo = async () => true,
}: GateArgs) => {
  const clock = createFixedClock(START);
  const rebuilt: string[] = [];
  let reads = 0;
  let lists = 0;
  const counted: CheckpointStore = {
    ...stream,
    get: (row) => {
      reads += 1;
      return stream.get(row);
    },
    list: () => {
      lists += 1;
      return stream.list();
    },
  };
  const settled = createSettledScrubs({
    checkpointStore: counted,
    readModels,
    aggregates,
    serving: { servedSince: served ?? (() => null) },
    rebuild: rebuild ?? done(readModels, rebuilt, stream),
    maxEvents: 10,
    databaseOf: (name) =>
      readModels.find((readModel) => readModel.name === name)?.storage.checkpointStore,
    sealedUpTo,
    clock,
  });
  return { settled, rebuilt, clock, reads: () => reads, lists: () => lists };
};

const settle = (stream: CheckpointStore, position: number, types: readonly string[]) =>
  recordSettled({ checkpoints: stream, position, types });

// A stream where a scrub of a redaction that reached the address was settled, and the lengths,
// whose table holds no record of where it started to fill, projected from the address.
const leftBehind = async () => {
  const stream = await checkpoints();
  await set(stream, { "projection:lengths": 5 });
  await settle(stream, 7, ["customer.AddressSet"]);
  return { stream, lengths: readModel("lengths", stream, ["customer.AddressSet"]) };
};

describe("settledTypes", () => {
  it("reads, among the stream's checkpoints, only those of the scrubs settled and the seals", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5, "runtime:generation": 2 });
    await settle(stream, 7, ["customer.AddressSet"]);
    await recordSealedForGood({ checkpoints: stream, types: ["customer.NameSet"] });
    const { clear, ...rest } = await settledTypes(stream, NO_AGGREGATES);
    expect(clear.marks).toEqual(new Map());
    expect(rest).toEqual({
      scrubbed: new Map([["customer.AddressSet", 7]]),
      sealed: new Map([
        ["customer.NameSet", await stream.get("read-models:sealed-for-good:customer.NameSet")],
      ]),
    });
  });
});

describe("createSettledScrubs", () => {
  it("rebuilds before a read, once per count of scrubs settled, each read model it reads left behind a redaction that reached a type it projects, and no other", async () => {
    const { stream, lengths } = await leftBehind();
    await set(stream, { "projection:names": 3, "read-model:redacted-from:names": 8 });
    const names = readModel("names", stream, ["customer.NameSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths, names] });
    await settled.pass(["names"]);
    expect(rebuilt).toEqual([]);
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.pass(["lengths", "names"]);
    expect(rebuilt).toEqual(["lengths"]);

    // Rebuilt since, it is past it; the other started to fill before a redaction of a type it
    // projects settled since.
    await settle(stream, 9, ["customer.AddressSet", "customer.NameSet"]);
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.pass(["names"]);
    expect(rebuilt).toEqual(["lengths", "names"]);
  });

  it("tells from the read model's own database whether its table started to fill before a redaction of a type it projects settled", async () => {
    const stream = await checkpoints();
    await settle(stream, 7, ["customer.AddressSet"]);
    const passOn = async (
      values: Record<string, number>,
      projects: readonly string[] = ["customer.AddressSet"],
    ): Promise<readonly string[]> => {
      const store = await checkpoints();
      await set(store, values);
      const { settled, rebuilt } = gate({
        stream,
        readModels: [readModel("lengths", store, projects)],
      });
      await settled.pass(["lengths"]);
      return rebuilt;
    };
    expect(
      await passOn({ "projection:lengths": 9, "read-model:redacted-from:lengths": 6 }),
    ).toEqual(["lengths"]);
    // A table with no record counts as filled from the start of the stream.
    expect(await passOn({ "projection:lengths": 3 })).toEqual(["lengths"]);
    expect(
      await passOn({ "projection:lengths": 9, "read-model:redacted-from:lengths": 7 }),
    ).toEqual([]);
    // Filled from the start after the scrub settled, as a read model added since.
    expect(
      await passOn({ "projection:lengths": 9, "read-model:redacted-from:lengths": 8 }),
    ).toEqual([]);
    // A table the projection has yet to start holds nothing.
    expect(await passOn({})).toEqual([]);
    expect(await passOn({ "projection:lengths": 9 }, ["customer.NameSet"])).toEqual([]);

    // A seal of a type it projects, which no position orders: a table filled after it holds its
    // mark.
    await recordSealedForGood({ checkpoints: stream, types: ["customer.NameSet"] });
    const mark = await stream.get("read-models:sealed-for-good:customer.NameSet");
    const filled = { "projection:lengths": 9, "read-model:redacted-from:lengths": 7 };
    const sealedFrom = "read-model:sealed-from:lengths:customer.NameSet";
    expect(await passOn(filled, ["customer.NameSet"])).toEqual(["lengths"]);
    expect(await passOn({ ...filled, [sealedFrom]: mark + 1 }, ["customer.NameSet"])).toEqual([
      "lengths",
    ]);
    expect(await passOn({ ...filled, [sealedFrom]: mark }, ["customer.NameSet"])).toEqual([]);
    expect(await passOn(filled)).toEqual([]);
  });

  it("reads the types a scrub named before a rename under their current names", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5 });
    await settle(stream, 7, ["customer.AddressChanged"]);
    const aggregates = {
      byName: { customer: { lineage: new Map([["AddressChanged", { type: "AddressSet" }]]) } },
    } as unknown as AggregatesRuntime;
    const { settled, rebuilt } = gate({
      stream,
      aggregates,
      readModels: [readModel("lengths", stream, ["customer.AddressSet"])],
    });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("reads nothing while this instance renewed its row since its last pass, nor for read models it does not scrub", async () => {
    const stream = await checkpoints();
    let since: number | null = START.getTime();
    const { settled, clock, reads, lists } = gate({
      stream,
      readModels: [readModel("lengths", stream, [])],
      served: () => since,
    });
    await settled.pass(["totals"]);
    expect(reads()).toBe(0);
    const none = gate({ stream, readModels: [] });
    await none.settled.pass([]);
    await none.settled.step();
    expect(none.reads()).toBe(0);

    await settled.pass(["lengths"]);
    expect(reads()).toBe(1);
    clock.advance(1_000);
    await settled.pass(["lengths"]);
    expect(reads()).toBe(1);

    since = clock.now().getTime();
    await settled.pass(["lengths"]);
    expect(reads()).toBe(2);
    await settled.pass(["lengths"]);
    expect(reads()).toBe(2);
    since = null;
    await settled.pass(["lengths"]);
    expect(reads()).toBe(3);
    // Only the last settling, once a read model was found past every one before it.
    expect(lists()).toBe(1);

    since = START.getTime();
    settled.restored();
    await settled.pass(["lengths"]);
    expect(reads()).toBe(4);
  });

  it("rebuilds a slice before a read, and refuses the read, serving nothing, until the rebuild is done", async () => {
    const { stream, lengths } = await leftBehind();
    const results: (() => RebuildReadModelResult)[] = [
      () => {
        throw new RebuildSupersededError("lengths");
      },
      () => ({ events: 10, position: 3, done: false }),
    ];
    const calls: unknown[] = [];
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push({ maxEvents: options.maxEvents });
        const next = results.shift();
        return next === undefined ? done([lengths], rebuilt, stream)(name, options) : next();
      },
    });
    for (let read = 0; read < 2; read += 1) {
      const refused = await settled.pass(["lengths"]).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ReadModelRestoringError);
      expect(refused).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "lengths" });
    }
    await settled.pass(["lengths"]);
    expect(calls).toEqual([{ maxEvents: 10 }, { maxEvents: 10 }, { maxEvents: 10 }]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("finds after a read, and on a step, a table gone back to one whose rows do not say whom they were copied from", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:names": 5 });
    const names = readModel("names", stream, ["customer.NameSet"]);
    const { settled, rebuilt } = gate({
      stream,
      readModels: [names],
      rebuild: async (name) => {
        rebuilt.push(name);
        await stream.set(unsourcedMark(name), 0);
        return { events: 0, position: 5, done: true };
      },
    });
    await settled.pass(["names"]);
    const marks = await settled.marks(["names"]);
    await settled.vouch(["names"], marks);
    await stream.set(unsourcedMark("names"), 1);
    await expect(settled.vouch(["names"], marks)).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
      message: expect.stringContaining("before Bounda 0.9.0"),
    });
    await settled.step();
    expect(rebuilt).toEqual(["names"]);
    await settled.vouch(["names"], marks);
  });

  it("spares a rebuild whose read model another instance rebuilt once it was judged", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:names": 5, [unsourcedMark("names")]: 1 });
    const asked: boolean[] = [];
    const { settled } = gate({
      stream,
      readModels: [readModel("names", stream, ["customer.NameSet"])],
      rebuild: async (_name, { needed }) => {
        asked.push(await needed());
        await stream.set(unsourcedMark("names"), 0);
        asked.push(await needed());
        return { events: 0, position: 5, done: true };
      },
    });
    await settled.pass(["names"]);
    expect(asked).toEqual([true, false]);
  });

  it("spares it though another read model is left behind still", async () => {
    const stream = await checkpoints();
    const names = ["names", "cities"];
    for (const name of names) {
      await set(stream, { [`projection:${name}`]: 5, [unsourcedMark(name)]: 1 });
    }
    const asked: boolean[] = [];
    const { settled } = gate({
      stream,
      readModels: names.map((name) => readModel(name, stream, ["customer.NameSet"])),
      rebuild: async (name, { needed }) => {
        await stream.set(unsourcedMark(name), 0);
        asked.push(await needed());
        return { events: 0, position: 5, done: true };
      },
    });
    await settled.step();
    expect(asked[0]).toBe(false);
  });

  it("leaves alone the rows without a source of a read model that projects none of the app's events, which no rebuild would fill", async () => {
    const stream = await checkpoints();
    const mark = async (name: string) =>
      set(stream, { [`projection:${name}`]: 5, [unsourcedMark(name)]: 1 });
    for (const name of ["none", "unprojected", "lifecycle", "both"]) await mark(name);
    const unprojected = {
      ...readModel("unprojected", stream, []),
      projectionsByEvent: { "customer.NameSet": [] },
    } as unknown as ReadModelRuntime;
    const { settled, rebuilt } = gate({
      stream,
      readModels: [
        readModel("none", stream, []),
        unprojected,
        readModel("lifecycle", stream, ["bounda.PersonForgotten"]),
        readModel("both", stream, ["bounda.PersonForgotten", "customer.NameSet"]),
      ],
      rebuild: async (name) => {
        rebuilt.push(name);
        await stream.set(unsourcedMark(name), 0);
        return { events: 0, position: 5, done: true };
      },
    });
    await settled.pass(["none", "unprojected", "lifecycle"]);
    expect(rebuilt).toEqual([]);
    await settled.pass(["both"]);
    expect(rebuilt).toEqual(["both"]);
  });

  // Rebuilds as `slices` says of each name, one after the other, and leaves the rest whole at once.
  const scripted = async (
    names: readonly string[],
    slices: Record<string, (Error | boolean)[]>,
  ) => {
    const stream = await checkpoints();
    const leave = async (name: string) =>
      set(stream, { [`projection:${name}`]: 5, [unsourcedMark(name)]: 1 });
    for (const name of names) await leave(name);
    const asked: string[] = [];
    const { settled } = gate({
      stream,
      readModels: names.map((name) => readModel(name, stream, ["customer.NameSet"])),
      rebuild: async (name) => {
        asked.push(name);
        const next = slices[name]?.shift() ?? true;
        if (next instanceof Error) throw next;
        if (next) await stream.set(unsourcedMark(name), 0);
        return { events: 1, position: 1, done: next };
      },
    });
    const step = () => settled.step().catch(() => undefined);
    return { settled, asked, leave, step };
  };

  it("tries the one that failed last after those that failed before", async () => {
    const down = new Error("down");
    const { asked, step } = await scripted(["broken", "good"], {
      broken: [down, down, down],
      good: [down, false, true],
    });
    for (let steps = 0; steps < 3; steps += 1) await step();
    expect(asked).toEqual(["broken", "good", "broken", "good", "good"]);
  });

  it("takes one rebuilt since it failed as any other when it is left behind again", async () => {
    const { settled, asked, leave, step } = await scripted(["first", "second"], {
      first: [new Error("down")],
    });
    await step();
    await settled.pass(["first"]);
    await step();
    for (const name of ["first", "second"]) await leave(name);
    asked.length = 0;
    await step();
    expect(asked).toEqual(["first"]);
    expect(await settled.due()).toBe(true);
  });

  it("holds nothing against the read models a frozen tenant kept from being rebuilt, due once it thaws", async () => {
    const frozen = () => new TenantFrozenError("default", START.toISOString());
    const { settled, asked, step } = await scripted(["first", "second"], {
      first: [frozen(), frozen()],
    });
    await expect(settled.pass(["first"])).rejects.toBeInstanceOf(TenantFrozenError);
    expect(await settled.due()).toBe(true);
    await expect(settled.step()).rejects.toBeInstanceOf(TenantFrozenError);
    expect(asked).toEqual(["first", "first"]);
    expect(await settled.due()).toBe(true);
    await step();
    expect(asked).toEqual(["first", "first", "first"]);
    expect(await settled.due()).toBe(true);
  });

  it("has a step due once a read was refused, until it ran", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:names": 5, [unsourcedMark("names")]: 1 });
    const { settled } = gate({
      stream,
      readModels: [readModel("names", stream, ["customer.NameSet"])],
      rebuild: async () => {
        throw new RebuildSupersededError("names");
      },
    });
    expect(await settled.due()).toBe(false);
    await expect(settled.pass(["names"])).rejects.toBeInstanceOf(ReadModelRestoringError);
    expect(await settled.due()).toBe(true);
    await settled.step();
    expect(await settled.due()).toBe(false);
  });

  // What their events gave in the clear, sealed with the stream at the position given.
  const sealedClear = async (tables: Readonly<Record<string, number>>) => {
    const stream = await checkpoints();
    const readModels = Object.keys(tables).map((name) =>
      readModel(name, stream, [`customer.${name}`]),
    );
    for (const [name, head] of Object.entries(tables)) {
      await set(stream, { [`projection:${name}`]: 9 });
      await recordSealedClear({ checkpoints: stream, types: [`customer.${name}`], head });
    }
    return { stream, readModels };
  };

  it("serves one that copied what its events gave in the clear until its rebuild, on a step once the backfill is through", async () => {
    const { stream, readModels } = await sealedClear({ late: 8, soon: 4 });
    let through = 3;
    const { settled, rebuilt } = gate({
      stream,
      readModels,
      sealedUpTo: async (position) => position <= through,
    });
    const read = async () => {
      await settled.pass(["late", "soon"]);
      await settled.vouch(["late", "soon"], await settled.marks(["late", "soon"]));
    };
    await read();
    await settled.step();
    expect(await settled.due()).toBe(false);
    through = 4;
    expect(await settled.due()).toBe(true);
    await read();
    expect(rebuilt).toEqual([]);
    await settled.step();
    expect(rebuilt).toEqual(["soon"]);
    expect(await settled.due()).toBe(false);
    through = 8;
    await settled.step();
    expect(rebuilt).toEqual(["soon", "late"]);
    expect(await settled.due()).toBe(false);
    await read();
  });

  it("stops serving it once someone is forgotten after the seal, and waits for the backfill no more", async () => {
    const { stream, readModels } = await sealedClear({ late: 8 });
    const { settled, rebuilt } = gate({
      stream,
      readModels,
      sealedUpTo: async () => false,
      rebuild: async (name) => {
        rebuilt.push(name);
        return { events: 1, position: 1, done: false };
      },
    });
    const vouch = async () => settled.vouch(["late"], await settled.marks(["late"]));
    await noteForgotten(stream, 8);
    await settled.pass(["late"]);
    await vouch();
    await settled.step();
    expect(rebuilt).toEqual([]);
    await noteForgotten(stream, 9);
    await expect(vouch()).rejects.toBeInstanceOf(ReadModelRestoringError);
    await expect(settled.pass(["late"])).rejects.toBeInstanceOf(ReadModelRestoringError);
    await settled.step();
    expect(rebuilt).toEqual(["late", "late"]);
  });

  it("refuses one filled before a seal of what a forgetting kept, not one filled after it", async () => {
    const { stream, readModels } = await sealedClear({ late: 4 });
    const types = ["customer.late"];
    await recordSealedClear({ checkpoints: stream, types, head: 4, kept: new Set(types) });
    const { settled } = gate({ stream, readModels, sealedUpTo: async () => false });
    const vouch = async () => settled.vouch(["late"], await settled.marks(["late"]));
    await expect(vouch()).rejects.toBeInstanceOf(ReadModelRestoringError);
    await setSeals(stream, sealedFromPrefix("late"), await streamSeals(stream));
    await recordSealedClear({ checkpoints: stream, types, head: 4 });
    await vouch();
  });

  it("waits for the last of the seals of several types it projects", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:names": 9 });
    for (const [type, head] of [
      ["customer.first", 4],
      ["customer.last", 8],
    ] as const) {
      await recordSealedClear({ checkpoints: stream, types: [type], head });
    }
    let through = 4;
    const { settled, rebuilt } = gate({
      stream,
      readModels: [readModel("names", stream, ["customer.first", "customer.last"])],
      sealedUpTo: async (position) => position <= through,
    });
    await settled.step();
    expect(rebuilt).toEqual([]);
    through = 8;
    await settled.step();
    expect(rebuilt).toEqual(["names"]);
  });

  it("refuses one of several types when someone was forgotten after the seal of one of them", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:names": 9 });
    await recordSealedClear({ checkpoints: stream, types: ["customer.first"], head: 4 });
    await noteForgotten(stream, 5);
    await recordSealedClear({ checkpoints: stream, types: ["customer.last"], head: 6 });
    const { settled } = gate({
      stream,
      readModels: [readModel("names", stream, ["customer.first", "customer.last"])],
      sealedUpTo: async () => false,
    });
    await expect(settled.vouch(["names"], await settled.marks(["names"]))).rejects.toBeInstanceOf(
      ReadModelRestoringError,
    );
  });

  it("rebuilds those it refuses before those it serves meanwhile", async () => {
    const { stream, readModels } = await sealedClear({ late: 4, soon: 4 });
    await noteForgotten(stream, 5);
    await recordSealedClear({ checkpoints: stream, types: ["customer.late"], head: 6 });
    await set(stream, { "read-model:redacted-from:late": 5 });
    const { settled, rebuilt } = gate({ stream, readModels });
    await settled.step();
    expect(rebuilt).toEqual(["soon"]);
    await settled.step();
    expect(rebuilt).toEqual(["soon", "late"]);
  });

  it("judges again one found past every seal once it is told to give values to others", async () => {
    const { stream, readModels } = await sealedClear({ late: 4 });
    await set(stream, { "read-model:gives-known:late": 1 });
    const { settled, rebuilt } = gate({ stream, readModels });
    await settled.step();
    expect(rebuilt).toEqual([]);
    // By a batch that read the event before the seal and committed after.
    await set(stream, { "read-model:gives:late:others:customer.late": 1 });
    await settled.step();
    expect(rebuilt).toEqual(["late"]);
  });

  it("rebuilds none that holds nothing personal, or gave none of it to someone else's row", async () => {
    const { stream, readModels } = await sealedClear({ late: 8, soon: 4 });
    const [late, soon] = readModels as [ReadModelRuntime, ReadModelRuntime];
    await set(stream, { "read-model:gives-known:late": 1 });
    const { settled, rebuilt } = gate({
      stream,
      readModels: [late, { ...soon, layout: { ...soon.layout, personal: [] } }],
    });
    await settled.step();
    expect(rebuilt).toEqual([]);
  });

  it("goes on with the next on a step when one's rebuild fails, and says whether another is left", async () => {
    const stream = await checkpoints();
    const names = ["broken", "first", "second"];
    for (const name of names) {
      await set(stream, { [`projection:${name}`]: 5, [unsourcedMark(name)]: 1 });
    }
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: names.map((name) => readModel(name, stream, ["customer.NameSet"])),
      rebuild: async (name) => {
        if (name === "broken") throw new Error("its projection fails");
        rebuilt.push(name);
        await stream.set(unsourcedMark(name), 0);
        return { events: 0, position: 5, done: true };
      },
    });
    expect(await settled.due()).toBe(false);
    await expect(settled.step()).rejects.toThrow("its projection fails");
    expect(rebuilt).toEqual(["first"]);
    expect(await settled.due()).toBe(true);
    await settled.step();
    expect(rebuilt).toEqual(["first", "second"]);
    expect(await settled.due()).toBe(false);
    await expect(settled.step()).rejects.toThrow("its projection fails");
    expect(await settled.due()).toBe(false);
  });

  it("gives every slice to the others once one's rebuild failed, though it fails late", async () => {
    const stream = await checkpoints();
    for (const name of ["broken", "good"]) {
      await set(stream, { [`projection:${name}`]: 5, [unsourcedMark(name)]: 1 });
    }
    const sliced: string[] = [];
    const { settled } = gate({
      stream,
      readModels: ["broken", "good"].map((name) => readModel(name, stream, ["customer.NameSet"])),
      rebuild: async (name) => {
        sliced.push(name);
        const slices = sliced.filter((other) => other === name).length;
        if (name === "broken" && slices % 2 === 0) throw new Error("its projection fails");
        const done = name === "good" && slices === 3;
        if (done) await stream.set(unsourcedMark(name), 0);
        return { events: 1, position: slices, done };
      },
    });
    for (let step = 0; step < 5; step += 1) await settled.step().catch(() => undefined);
    expect(sliced).toEqual(["broken", "broken", "good", "good", "good", "broken"]);
  });

  it("rebuilds a slice on each step of the worker, and passes the last settling once none is left behind", async () => {
    const { stream, lengths } = await leftBehind();
    const results: (() => RebuildReadModelResult)[] = [
      () => {
        throw new RebuildSupersededError("lengths");
      },
      () => ({ events: 10, position: 3, done: false }),
    ];
    const calls: unknown[] = [];
    const rebuilt: string[] = [];
    const { settled, reads, lists } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push({ maxEvents: options.maxEvents });
        const next = results.shift();
        return next === undefined ? done([lengths], rebuilt, stream)(name, options) : next();
      },
    });
    for (let step = 0; step < 3; step += 1) await settled.step();
    expect(calls).toEqual([{ maxEvents: 10 }, { maxEvents: 10 }, { maxEvents: 10 }]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.step();
    await settled.pass(["lengths"]);
    expect(calls).toHaveLength(3);
    expect(reads()).toBe(5);
    // One per step; the read after it finds the read model past every scrub.
    expect(lists()).toBe(4);
  });

  it("runs one slice at a time: a step leaves the read models to a read's slice, and a read refuses one behind while a step's slice runs", async () => {
    const { stream, lengths } = await leftBehind();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: unknown[] = [];
    const rebuilt: string[] = [];
    const { settled, reads } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push({ maxEvents: options.maxEvents });
        await held;
        return done([lengths], rebuilt, stream)(name, options);
      },
    });
    // A step that started as the read did finds the read's slice under way once it would slice.
    const reading = settled.pass(["lengths"]);
    const alongside = settled.step();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await alongside;
    const read = reads();
    await settled.step();
    expect(calls).toHaveLength(1);
    expect(reads()).toBe(read);
    release();
    await reading;
    expect(rebuilt).toEqual(["lengths"]);

    await settle(stream, 9, ["customer.AddressSet"]);
    await set(stream, { "read-model:redacted-from:lengths": 0 });
    let resume = (): void => undefined;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sliced: unknown[] = [];
    const next = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        sliced.push(options);
        await paused;
        return done([lengths], rebuilt, stream)(name, options);
      },
    });
    const stepping = next.settled.step();
    await vi.waitFor(() => expect(sliced).toHaveLength(1));
    await expect(next.settled.pass(["lengths"])).rejects.toBeInstanceOf(ReadModelRestoringError);
    resume();
    await stepping;
    await next.settled.pass(["lengths"]);
    expect(sliced).toHaveLength(1);
    expect(rebuilt).toEqual(["lengths", "lengths"]);
  });

  it("refuses a read whose slice another instance's rebuild took over, though that one is done, and serves the next", async () => {
    const { stream, lengths } = await leftBehind();
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async () => {
        // The other instance put its table in place before this one stopped.
        await set(stream, { "read-model:redacted-from:lengths": 1_000 });
        throw new RebuildSupersededError("lengths");
      },
    });
    await expect(settled.pass(["lengths"])).rejects.toBeInstanceOf(ReadModelRestoringError);
    await settled.pass(["lengths"]);
  });

  it("rejects, serving nothing, while a rebuild it needs fails, and tries it again on the next read", async () => {
    const { stream, lengths } = await leftBehind();
    let failing = true;
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        if (failing) throw new Error("projection failed");
        return done([lengths], rebuilt, stream)(name, options);
      },
    });
    await expect(settled.pass(["lengths"])).rejects.toThrow("projection failed");
    await expect(settled.step()).rejects.toThrow("projection failed");
    failing = false;
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("finds on a step a read model a seal left behind while this instance served it, and refuses its reads until it is rebuilt", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5 });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const results: (() => RebuildReadModelResult)[] = [
      () => ({ events: 10, position: 3, done: false }),
      () => ({ events: 10, position: 6, done: false }),
    ];
    const rebuilt: string[] = [];
    const { settled, reads } = gate({
      stream,
      readModels: [lengths],
      served: () => START.getTime(),
      rebuild: async (name, options) => {
        const next = results.shift();
        return next === undefined ? done([lengths], rebuilt, stream)(name, options) : next();
      },
    });
    await settled.pass(["lengths"]);
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    // A read waits for nothing this instance served through.
    await settled.pass(["lengths"]);
    expect(reads()).toBe(1);

    await settled.step();
    expect(reads()).toBe(2);
    await expect(settled.pass(["lengths"])).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
      readModel: "lengths",
      message: expect.stringContaining("the backfill sealed for good"),
    });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.step();
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("refuses at once, once told this instance sealed values for good, the reads of a read model left behind", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5 });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const { settled, rebuilt } = gate({
      stream,
      readModels: [lengths],
      served: () => START.getTime(),
    });
    await settled.pass(["lengths"]);
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    settled.sealed();
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("passes every read model again after the database went back to a copy", async () => {
    const { stream, lengths } = await leftBehind();
    const { settled, rebuilt } = gate({ stream, readModels: [lengths] });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);

    // The copy holds a scrub this instance never counted, under the count it passed.
    await set(stream, {
      "read-models:scrub-settled:customer.AddressSet": 150,
      "read-model:redacted-from:lengths": 0,
    });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
    settled.restored();
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths", "lengths"]);
  });

  it("passes no table yet to fill that projects what was settled, which may be filling from what it read before", async () => {
    const stream = await checkpoints();
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual([]);

    // Its first batch, read before the seal, commits.
    await set(stream, { "projection:lengths": 5 });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("rebuilds a table filled after a seal the stream no longer holds, as once the stream went back to a copy", async () => {
    const stream = await checkpoints();
    await set(stream, {
      "projection:lengths": 5,
      "read-model:sealed-from:lengths:customer.AddressSet": 12,
    });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async () => ({ events: 1, position: 1, done: false }),
    });
    await expect(settled.pass(["lengths"])).rejects.toThrow(
      new ReadModelRestoringError("lengths", "restored"),
    );
  });

  // Sealing appends no event, and neither does the rebuild after it: the read model's database
  // back at a copy from before the seal stands at the checkpoint of the table rebuilt since.
  it("finds after a read, and on a step, a table that went back to one filled before a seal, though no settling came since", async () => {
    const stream = await checkpoints();
    const store = await checkpoints();
    await set(store, { "projection:lengths": 5 });
    const copy = await rows(store);
    const lengths = readModel("lengths", store, ["customer.AddressSet"]);
    const restore = async (): Promise<void> => {
      for (const { subscriber } of await store.list()) await store.remove(subscriber);
      await set(store, copy);
    };
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    const { settled, rebuilt } = gate({
      stream,
      readModels: [lengths],
      served: () => START.getTime(),
    });
    await settled.pass(["lengths"]);
    await settled.vouch(["lengths"], await settled.marks(["lengths"]));
    expect(rebuilt).toEqual(["lengths"]);

    await restore();
    // A read before it trusts what this instance found, reading nothing.
    await settled.pass(["lengths"]);
    await expect(settled.vouch(["lengths"], await settled.marks(["lengths"]))).rejects.toThrow(
      new ReadModelRestoringError("lengths", "sealed"),
    );
    expect(rebuilt).toEqual(["lengths"]);
    // The next read judges it before it reads.
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths", "lengths"]);

    await restore();
    await settled.step();
    expect(rebuilt).toEqual(["lengths", "lengths", "lengths"]);
    await settled.vouch(["lengths"], await settled.marks(["lengths"]));
    await settled.step();
    expect(rebuilt).toHaveLength(3);
  });

  it("passes again, rebuilding nothing, a table filled otherwise that is past every settling, as another instance's rebuild put in place", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5, "read-model:redacted-from:lengths": 8 });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    await settle(stream, 7, ["customer.AddressSet"]);
    const { settled, rebuilt, lists } = gate({ stream, readModels: [lengths] });
    await settled.step();
    await set(stream, { "read-model:redacted-from:lengths": 9 });
    await settled.vouch(["lengths"], await settled.marks(["lengths"]));
    await settled.step();
    expect(rebuilt).toEqual([]);
    // The stream's checkpoints are listed each time the table was found otherwise, and only then.
    await settled.step();
    expect(lists()).toBe(2);
  });

  it("judges again a table found to have started, stopped or changed its seals since it passed, though no settling came", async () => {
    const stream = await checkpoints();
    const store = await checkpoints();
    const lengths = readModel("lengths", store, ["customer.AddressSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths] });
    const mark = "read-model:sealed-from:lengths:customer.AddressSet";
    await settled.step();
    await settled.step();

    // Each time holding the mark of a seal the stream does not.
    await set(store, { "projection:lengths": 5, [mark]: 12 });
    await settled.step();
    expect(rebuilt).toEqual(["lengths"]);
    await settled.step();
    await set(store, { [mark]: 12 });
    await settled.step();
    expect(rebuilt).toEqual(["lengths", "lengths"]);

    await settled.step();
    await store.remove("projection:lengths");
    await settled.step();
    expect(rebuilt).toHaveLength(2);
  });

  it("judges again a table that holds another mark of a seal than the one it passed with", async () => {
    const stream = await checkpoints();
    const store = await checkpoints();
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    const sealed = await stream.get("read-models:sealed-for-good:customer.AddressSet");
    const mark = "read-model:sealed-from:lengths:customer.AddressSet";
    await set(store, { "projection:lengths": 5, [mark]: sealed });
    const lengths = readModel("lengths", store, ["customer.AddressSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths] });
    await settled.step();
    expect(rebuilt).toEqual([]);

    await store.set(mark, sealed + 1);
    await settled.step();
    expect(rebuilt).toEqual(["lengths"]);
  });

  // Neither the seal nor the rebuild after it appends an event: another instance's rebuild of a
  // copy from before a seal puts in place a table that stands at the marks it is judged by as the
  // one before the copy did.
  it("refuses after a read a table that took the place of the one in place before it, and passes the next read", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5, "projection:totals": 5 });
    const { settled } = gate({
      stream,
      readModels: [
        readModel("lengths", stream, ["customer.AddressSet"]),
        readModel("totals", stream, ["customer.AddressSet"]),
      ],
    });
    await settled.pass(["lengths"]);
    const marks = await settled.marks(["lengths"]);
    expect([...marks]).toEqual([["lengths", 0]]);
    await stream.set("read-model:table:lengths", freshMark());

    await expect(settled.vouch(["lengths"], marks)).rejects.toThrow(
      new ReadModelRestoringError("lengths", "replaced"),
    );
    await settled.pass(["lengths"]);
    await settled.vouch(["lengths"], await settled.marks(["lengths"]));
  });

  it("lists once on each step the checkpoints of the read models that share a database", async () => {
    const stream = await checkpoints();
    const shared = await checkpoints();
    await set(shared, { "projection:lengths": 5, "projection:totals": 5 });
    let lists = 0;
    const counted: CheckpointStore = {
      ...shared,
      list: () => {
        lists += 1;
        return shared.list();
      },
    };
    const { settled } = gate({
      stream,
      readModels: [
        readModel("lengths", counted, ["customer.AddressSet"]),
        readModel("totals", counted, ["customer.AddressSet"]),
      ],
    });
    await settled.step();
    await settled.step();
    expect(lists).toBe(2);
  });

  it("tells whether a slice of a rebuild ran since it was last asked, a read's or a step's", async () => {
    const { stream, lengths } = await leftBehind();
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async () => ({ events: 1, position: 1, done: false }),
    });
    await settled.step();
    expect(settled.wrote()).toBe(true);
    expect(settled.wrote()).toBe(false);
    await expect(settled.pass(["lengths"])).rejects.toBeInstanceOf(ReadModelRestoringError);
    expect(settled.wrote()).toBe(true);
    await expect(
      settled.vouch(["lengths"], await settled.marks(["lengths"])),
    ).rejects.toBeInstanceOf(ReadModelRestoringError);
    expect(settled.wrote()).toBe(false);
  });

  it("tells of a read's slice once it ended, not while it writes", async () => {
    const { stream, lengths } = await leftBehind();
    let writing = false;
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async () => {
        writing = true;
        await released;
        return { events: 1, position: 1, done: false };
      },
    });
    const read = settled.pass(["lengths"]).catch((error: unknown) => error);
    await vi.waitFor(() => expect(writing).toBe(true));
    expect(settled.wrote()).toBe(false);
    release();
    expect(await read).toBeInstanceOf(ReadModelRestoringError);
    expect(settled.wrote()).toBe(true);
  });

  // However many seals the copy makes again, none takes a mark the table was filled after: on the
  // instance that passed the table before the stream went back, as on any other.
  it("finds a table left behind by the seals made again on a copy of the stream, as many as it was filled after", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5 });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);

    await stream.remove("read-models:sealed-for-good:customer.AddressSet");
    await stream.remove(LAST_SETTLED);
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths", "lengths"]);
    const other = gate({ stream, readModels: [lengths] });
    await stream.remove("read-models:sealed-for-good:customer.AddressSet");
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await other.settled.pass(["lengths"]);
    expect(other.rebuilt).toEqual(["lengths"]);
  });
});
