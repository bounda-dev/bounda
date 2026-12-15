import { describe, expect, it, vi } from "vitest";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ReadModelRestoringError, RebuildSupersededError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import {
  createSettledScrubs,
  recordSealedForGood,
  recordSettled,
  settledCount,
  settledTypes,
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

describe("recordSettled", () => {
  it("keeps per type the last redaction settled, and counts the scrubs", async () => {
    const stream = await checkpoints();
    await recordSettled({
      checkpoints: stream,
      position: 7,
      types: ["customer.AddressSet", "loyalty.PointsSet"],
    });
    await recordSettled({ checkpoints: stream, position: 5, types: ["customer.AddressSet"] });
    expect(await rows(stream)).toEqual({
      "read-models:scrub-settled:customer.AddressSet": 7,
      "read-models:scrub-settled:loyalty.PointsSet": 7,
      "read-models:scrubs-settled": 2,
    });
  });
});

describe("recordSealedForGood", () => {
  it("keeps per type the settlings counted with the last seal, counting it as one", async () => {
    const stream = await checkpoints();
    await recordSealedForGood({
      checkpoints: stream,
      types: ["customer.AddressSet", "loyalty.PointsSet"],
    });
    await recordSettled({ checkpoints: stream, position: 5, types: ["customer.AddressSet"] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    expect(await rows(stream)).toEqual({
      "read-models:scrub-settled:customer.AddressSet": 5,
      "read-models:sealed-for-good:customer.AddressSet": 3,
      "read-models:sealed-for-good:loyalty.PointsSet": 1,
      "read-models:scrubs-settled": 3,
    });
  });
});

const readModel = (
  name: string,
  store: CheckpointStore,
  projects: readonly string[],
): ReadModelRuntime =>
  ({
    name,
    storage: { checkpointStore: store },
    projectionsByEvent: Object.fromEntries(projects.map((type) => [type, [{}]])),
  }) as unknown as ReadModelRuntime;

const NO_AGGREGATES = { byName: {} } as unknown as AggregatesRuntime;

type Rebuild = (
  name: string,
  options: { readonly maxEvents: number },
) => Promise<RebuildReadModelResult>;

interface GateArgs {
  readonly stream: CheckpointStore;
  readonly readModels: readonly ReadModelRuntime[];
  readonly aggregates?: AggregatesRuntime;
  readonly rebuild?: Rebuild;
  readonly served?: () => number | null;
}

// A rebuild that takes the table's place at once, the stream standing at 1000.
const done =
  (readModels: readonly ReadModelRuntime[], rebuilt: string[], stream: CheckpointStore): Rebuild =>
  async (name) => {
    rebuilt.push(name);
    const store = readModels.find((readModel) => readModel.name === name)?.storage
      .checkpointStore as CheckpointStore;
    await store.set(`read-model:redacted-from:${name}`, 1_000);
    await store.set(`read-model:settled-from:${name}`, await settledCount(stream));
    return { events: 0, position: 1_000, done: true };
  };

const gate = ({ stream, readModels, aggregates = NO_AGGREGATES, rebuild, served }: GateArgs) => {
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
    expect(await settledTypes(stream, NO_AGGREGATES)).toEqual({
      scrubbed: new Map([["customer.AddressSet", 7]]),
      sealed: new Map([["customer.NameSet", 2]]),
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

    // A seal of a type it projects, counted as the second settling, which no position orders.
    await recordSealedForGood({ checkpoints: stream, types: ["customer.NameSet"] });
    const filled = { "projection:lengths": 9, "read-model:redacted-from:lengths": 7 };
    expect(
      await passOn({ ...filled, "read-model:settled-from:lengths": 1 }, ["customer.NameSet"]),
    ).toEqual(["lengths"]);
    expect(await passOn(filled, ["customer.NameSet"])).toEqual(["lengths"]);
    expect(
      await passOn({ ...filled, "read-model:settled-from:lengths": 2 }, ["customer.NameSet"]),
    ).toEqual([]);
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
    // Only the count, once a read model was found past every scrub it counted.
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
        calls.push(options);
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

  it("rebuilds a slice on each step of the worker, and counts the scrubs passed once none is left behind", async () => {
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
        calls.push(options);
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
        calls.push(options);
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
    await set(stream, { "projection:lengths": 5, "read-model:settled-from:lengths": 0 });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
  });

  it("rebuilds a table that counted more settlings than the stream, as once the stream went back to a copy, whatever is settled after", async () => {
    const stream = await checkpoints();
    await set(stream, { "projection:lengths": 5, "read-model:settled-from:lengths": 2 });
    const lengths = readModel("lengths", stream, ["customer.AddressSet"]);
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async () => ({ events: 1, position: 1, done: false }),
    });
    await expect(settled.pass(["lengths"])).rejects.toThrow(
      new ReadModelRestoringError("lengths", "restored"),
    );

    // The settlings counted again from the copy reach the count the table held.
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await recordSealedForGood({ checkpoints: stream, types: ["customer.AddressSet"] });
    await expect(settled.pass(["lengths"])).rejects.toThrow(
      new ReadModelRestoringError("lengths", "sealed"),
    );
  });
});
