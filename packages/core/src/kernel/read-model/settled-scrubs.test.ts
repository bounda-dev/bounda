import { describe, expect, it, vi } from "vitest";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { RebuildSupersededError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import { createSettledScrubs, markUnredacted, recordSettled } from "./settled-scrubs.ts";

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

describe("markUnredacted", () => {
  it("marks, in each database, every read model and every rebuild started before it that has yet to project the redaction", async () => {
    const stream = await checkpoints();
    const own = await checkpoints();
    await set(stream, {
      "projection:lengths": 5,
      "projection:names": 9,
      "rebuild:lengths:fp": 3,
      "read-model:rebuild-started:lengths": 4,
      "rebuild:names:fp": 2,
      "read-model:rebuild-started:names": 8,
    });
    await set(own, { "projection:totals": 6, "read-model:unredacted:totals": 10 });

    await markUnredacted({ stores: [stream, own], position: 7 });
    expect(await rows(stream)).toMatchObject({
      "read-model:unredacted:lengths": 7,
      "read-model:shadow-unredacted:lengths": 7,
    });
    expect(Object.keys(await rows(stream))).not.toContain("read-model:unredacted:names");
    expect(Object.keys(await rows(stream))).not.toContain("read-model:shadow-unredacted:names");
    expect(await rows(own)).toEqual({ "projection:totals": 6, "read-model:unredacted:totals": 10 });
  });
});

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
  options?: { readonly maxEvents?: number },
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
  (readModels: readonly ReadModelRuntime[], rebuilt: string[]): Rebuild =>
  async (name) => {
    rebuilt.push(name);
    const store = readModels.find((readModel) => readModel.name === name)?.storage
      .checkpointStore as CheckpointStore;
    await store.set(`read-model:rebuilt:${name}`, 1_000);
    return { events: 0, position: 1_000, done: true };
  };

const gate = ({ stream, readModels, aggregates = NO_AGGREGATES, rebuild, served }: GateArgs) => {
  const clock = createFixedClock(START);
  const rebuilt: string[] = [];
  let reads = 0;
  const counted: CheckpointStore = {
    ...stream,
    get: (row) => {
      reads += 1;
      return stream.get(row);
    },
  };
  const settled = createSettledScrubs({
    checkpointStore: counted,
    readModels,
    aggregates,
    serving: { servedSince: served ?? (() => null) },
    rebuild: rebuild ?? done(readModels, rebuilt),
    clock,
  });
  return { settled, rebuilt, clock, reads: () => reads };
};

const settle = (stream: CheckpointStore, position: number, types: readonly string[]) =>
  recordSettled({ checkpoints: stream, position, types });

// A stream where a scrub of a redaction that reached the address was settled while the lengths
// had yet to project it.
const leftBehind = async () => {
  const stream = await checkpoints();
  await set(stream, { "read-model:unredacted:lengths": 7 });
  await settle(stream, 7, ["customer.AddressSet"]);
  return { stream, lengths: readModel("lengths", stream, ["customer.AddressSet"]) };
};

describe("createSettledScrubs", () => {
  it("rebuilds before a read, once per count of scrubs settled, each read model left behind a redaction that reached a type it projects", async () => {
    const { stream, lengths } = await leftBehind();
    await set(stream, { "read-model:unredacted:names": 7, "projection:lengths": 5 });
    const names = readModel("names", stream, ["customer.NameSet"]);
    const { settled, rebuilt } = gate({ stream, readModels: [lengths, names] });
    await settled.pass(["names"]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);

    // Rebuilt since, it is past it; the other still holds a mark newer than its last rebuild, and
    // a type it projects was settled since.
    await settle(stream, 9, ["customer.AddressSet", "customer.NameSet"]);
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths", "names"]);
  });

  it("rebuilds a read model that projected past a redaction it derives from without a rebuild since", async () => {
    const stream = await checkpoints();
    await settle(stream, 7, ["customer.AddressSet"]);
    const passOn = async (values: Record<string, number>): Promise<readonly string[]> => {
      const store = await checkpoints();
      await set(store, values);
      const { settled, rebuilt } = gate({
        stream,
        readModels: [readModel("lengths", store, ["customer.AddressSet"])],
      });
      await settled.pass(["lengths"]);
      return rebuilt;
    };
    expect(await passOn({ "projection:lengths": 7, "read-model:rebuilt:lengths": 6 })).toEqual([
      "lengths",
    ]);
    expect(await passOn({ "projection:lengths": 9, "read-model:rebuilt:lengths": 7 })).toEqual([]);
    expect(await passOn({ "projection:lengths": 6 })).toEqual([]);
  });

  it("reads the types a scrub named before a rename under their current names", async () => {
    const stream = await checkpoints();
    await set(stream, { "read-model:unredacted:lengths": 7 });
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
    const { settled, clock, reads } = gate({
      stream,
      readModels: [readModel("lengths", stream, [])],
      served: () => since,
    });
    await settled.pass(["totals"]);
    expect(reads()).toBe(0);
    const none = gate({ stream, readModels: [] });
    await none.settled.pass([]);
    await none.settled.step(10);
    expect(none.reads()).toBe(0);

    await settled.pass(["lengths"]);
    expect(reads()).toBe(1);
    clock.advance(1_000);
    await settled.pass(["lengths"]);
    await settled.step(10);
    expect(reads()).toBe(1);

    since = clock.now().getTime();
    await settled.pass(["lengths"]);
    expect(reads()).toBe(2);
    since = null;
    await settled.pass(["lengths"]);
    expect(reads()).toBe(3);

    since = START.getTime();
    settled.restored();
    await settled.pass(["lengths"]);
    expect(reads()).toBe(4);
  });

  it("goes on before a read with a rebuild another instance took over, and with one that paused, until it is done", async () => {
    const { stream, lengths } = await leftBehind();
    const results: (() => RebuildReadModelResult)[] = [
      () => {
        throw new RebuildSupersededError("lengths");
      },
      () => ({ events: 1, position: 3, done: false }),
    ];
    const calls: unknown[] = [];
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push(options);
        const next = results.shift();
        return next === undefined ? done([lengths], rebuilt)(name) : next();
      },
    });
    await settled.pass(["lengths"]);
    expect(calls).toEqual([{}, {}, {}]);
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
    const { settled, reads } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push(options);
        const next = results.shift();
        return next === undefined ? done([lengths], rebuilt)(name) : next();
      },
    });
    for (let step = 0; step < 3; step += 1) await settled.step(10);
    expect(calls).toEqual([{ maxEvents: 10 }, { maxEvents: 10 }, { maxEvents: 10 }]);
    expect(rebuilt).toEqual(["lengths"]);
    await settled.step(10);
    await settled.pass(["lengths"]);
    expect(calls).toHaveLength(3);
    expect(reads()).toBe(5);
  });

  it("leaves the read models to a pass under way, and a read waits for the step under way", async () => {
    const { stream, lengths } = await leftBehind();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: unknown[] = [];
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        calls.push(options);
        await held;
        return done([lengths], rebuilt)(name);
      },
    });
    const reading = settled.pass(["lengths"]);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await settled.step(10);
    expect(calls).toEqual([{}]);
    release();
    await reading;

    // A step under way slices the next one; the read rebuilds the rest once it is over.
    await settle(stream, 9, ["customer.AddressSet"]);
    await set(stream, { "read-model:unredacted:lengths": 9, "read-model:rebuilt:lengths": 0 });
    let resume = (): void => undefined;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let first = true;
    const sliced: unknown[] = [];
    const next = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name, options) => {
        sliced.push(options);
        if (!first) return done([lengths], rebuilt)(name);
        first = false;
        await paused;
        return { events: 10, position: 500, done: false };
      },
    });
    const stepping = next.settled.step(10);
    await vi.waitFor(() => expect(sliced).toHaveLength(1));
    const later = next.settled.pass(["lengths"]);
    resume();
    await Promise.all([stepping, later]);
    expect(sliced).toEqual([{ maxEvents: 10 }, {}]);
    expect(rebuilt).toEqual(["lengths", "lengths"]);
  });

  it("rejects, serving nothing, while a rebuild it needs fails, and tries it again on the next read", async () => {
    const { stream, lengths } = await leftBehind();
    let failing = true;
    const rebuilt: string[] = [];
    const { settled } = gate({
      stream,
      readModels: [lengths],
      rebuild: async (name) => {
        if (failing) throw new Error("projection failed");
        return done([lengths], rebuilt)(name);
      },
    });
    await expect(settled.pass(["lengths"])).rejects.toThrow("projection failed");
    await expect(settled.step(10)).rejects.toThrow("projection failed");
    failing = false;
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
      "read-model:unredacted:lengths": 150,
      "read-model:rebuilt:lengths": 0,
    });
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths"]);
    settled.restored();
    await settled.pass(["lengths"]);
    expect(rebuilt).toEqual(["lengths", "lengths"]);
  });
});
