import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ReadModelRestoringError, RebuildSupersededError } from "../../contracts/errors.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import {
  type FilledFrom,
  type ProjectionTarget,
  projectionSubscriberName,
  redactedFromMark,
  settledFromMark,
} from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import type { Serving } from "./serving.ts";

// Rows of the stream's checkpoints, per type as stored: the position of the last redaction a
// settled scrub reached, and the count of settlings once the backfill last sealed for good what an
// event of it held; and how many settlings, scrubs settled or such seals, there were.
const SETTLED_TYPE_PREFIX = "read-models:scrub-settled:";
const SEALED_TYPE_PREFIX = "read-models:sealed-for-good:";
const SETTLED_COUNT = "read-models:scrubs-settled";

export interface SettledCountFunction {
  (checkpoints: Pick<CheckpointStore, "get">): Promise<number>;
}

// From the stream's checkpoints.
export const settledCount: SettledCountFunction = (checkpoints) => checkpoints.get(SETTLED_COUNT);

const raise = async (
  store: Pick<CheckpointStore, "get" | "compareAndSet">,
  row: string,
  position: number,
): Promise<void> => {
  for (;;) {
    const held = await store.get(row);
    if (held >= position || (await store.compareAndSet(row, held, position))) return;
  }
};

export interface RecordSettledArgs {
  // The stream's, in the transaction that decides the scrub.
  readonly checkpoints: CheckpointStore;
  readonly position: number;
  // As the scrub names them.
  readonly types: readonly string[];
}

export interface RecordSettledFunction {
  (args: RecordSettledArgs): Promise<void>;
}

export const recordSettled: RecordSettledFunction = async ({ checkpoints, position, types }) => {
  for (const type of types) await raise(checkpoints, `${SETTLED_TYPE_PREFIX}${type}`, position);
  await checkpoints.set(SETTLED_COUNT, (await checkpoints.get(SETTLED_COUNT)) + 1);
};

export interface RecordSealedForGoodArgs {
  // The stream's, in the transaction that seals the values for good.
  readonly checkpoints: CheckpointStore;
  // As the events are stored.
  readonly types: readonly string[];
}

export interface RecordSealedForGoodFunction {
  (args: RecordSealedForGoodArgs): Promise<void>;
}

// A count rather than a position: sealing appends no event, so a table that started to fill at the
// same position before the seal and one after are told apart by the settlings counted by then.
export const recordSealedForGood: RecordSealedForGoodFunction = async ({ checkpoints, types }) => {
  const count = (await checkpoints.get(SETTLED_COUNT)) + 1;
  await checkpoints.set(SETTLED_COUNT, count);
  for (const type of types) await checkpoints.set(`${SEALED_TYPE_PREFIX}${type}`, count);
};

export interface Settled {
  // Per type, the position of the last redaction a settled scrub reached.
  readonly scrubbed: ReadonlyMap<string, number>;
  // Per type, the settlings counted once the backfill last sealed for good what an event held.
  readonly sealed: ReadonlyMap<string, number>;
}

export interface SettledTypesFunction {
  (checkpoints: Pick<CheckpointStore, "list">, aggregates: AggregatesRuntime): Promise<Settled>;
}

// From the stream's checkpoints, under the current name of each type, since a scrub scheduled
// before a rename names its types as they were stored, as an event sealed before one is.
export const settledTypes: SettledTypesFunction = async (checkpoints, aggregates) => {
  const scrubbed = new Map<string, number>();
  const sealed = new Map<string, number>();
  const kinds = [
    [SETTLED_TYPE_PREFIX, scrubbed],
    [SEALED_TYPE_PREFIX, sealed],
  ] as const;
  for (const { subscriber, position } of await checkpoints.list()) {
    for (const [prefix, types] of kinds) {
      if (!subscriber.startsWith(prefix)) continue;
      const type = qualifiedUnderCurrentName(aggregates, subscriber.slice(prefix.length));
      types.set(type, Math.max(types.get(type) ?? 0, position));
    }
  }
  return { scrubbed, sealed };
};

// What a table with no record of when it started to fill counts as.
export const FILLED_FROM_START: FilledFrom = { position: 0, settled: 0 };

export interface LeftBehindArgs {
  readonly readModel: Pick<ProjectionTarget, "projectionsByEvent">;
  readonly settled: Settled;
  // When the table started to fill.
  readonly from: FilledFrom;
}

export interface LeftBehindFunction {
  (args: LeftBehindArgs): "redacted" | "sealed" | null;
}

// Why the table may hold what it derived from a value made unreadable since it started to fill, or
// `null`: an old value a redaction settled since took away, whatever code settled it, the old
// values having gone with the scrub; or a value the backfill sealed for good since.
export const leftBehind: LeftBehindFunction = ({ readModel, settled, from }) => {
  const projects = (type: string): boolean => (readModel.projectionsByEvent[type]?.length ?? 0) > 0;
  if ([...settled.scrubbed].some(([type, at]) => at > from.position && projects(type))) {
    return "redacted";
  }
  if ([...settled.sealed].some(([type, count]) => count > from.settled && projects(type))) {
    return "sealed";
  }
  return null;
};

// What this code does about the scrubs settled while it did not serve its read models, as when an
// instance of it comes back after its row lapsed, and about the values the backfill sealed for
// good, which wait for no code: it rebuilds each read model left holding what was made unreadable
// before it serves it.
export interface SettledScrubs {
  // Before the read models named are read: rejects, serving nothing, with
  // `ReadModelRestoringError` while one left behind is not rebuilt after a slice of its rebuild,
  // and with the rebuild's error when it fails.
  pass(names: readonly string[]): Promise<void>;
  // A slice of such a rebuild, on a pass of the worker, which also finds those a seal left behind
  // while this instance served them.
  step(): Promise<void>;
  // After the database went back to a copy.
  restored(): void;
  // After this instance's backfill sealed values for good, whose rebuilds its reads wait for.
  sealed(): void;
}

export interface CreateSettledScrubsArgs {
  // The stream's.
  readonly checkpointStore: Pick<CheckpointStore, "get" | "list">;
  // Those a scrub passes, as `scrubbedReadModels` lists them.
  readonly readModels: readonly ReadModelRuntime[];
  readonly aggregates: AggregatesRuntime;
  readonly serving: Pick<Serving, "servedSince">;
  readonly rebuild: (
    name: string,
    options: { readonly maxEvents: number },
  ) => Promise<RebuildReadModelResult>;
  // The events of a slice, a read's as the worker's.
  readonly maxEvents: number;
  readonly clock: Clock;
}

export interface CreateSettledScrubsFunction {
  (args: CreateSettledScrubsArgs): SettledScrubs;
}

interface Passed {
  // How many settlings were counted when the read model was last found past them all.
  readonly count: number;
  // It is past every scrub decided before then.
  readonly at: number;
}

interface Behind {
  readonly name: string;
  readonly reason: "restored" | "redacted" | "sealed";
}

interface Found {
  readonly behind: Behind | null;
  // Those not to pass yet.
  readonly filling: ReadonlySet<string>;
}

interface Due {
  readonly count: number;
  readonly readAt: number;
  readonly readModels: readonly ReadModelRuntime[];
}

export const createSettledScrubs: CreateSettledScrubsFunction = ({
  checkpointStore,
  readModels,
  aggregates,
  serving,
  rebuild,
  maxEvents,
  clock,
}) => {
  const passed = new Map<string, Passed>();
  let slicing = false;

  const passedAt = (name: string): number => passed.get(name)?.at ?? Number.NEGATIVE_INFINITY;

  const pass = (name: string, count: number, at: number): void => {
    passed.set(name, { count, at: Math.max(passedAt(name), at) });
  };

  // `every` reads the count whatever this instance served: a scrub decided while it renewed its row
  // waited for this code, but a seal waits for none.
  const due = async (among: readonly ReadModelRuntime[], every: boolean): Promise<Due | null> => {
    const since = every ? null : serving.servedSince(clock.now().getTime());
    const open = among.filter(({ name }) => since === null || passedAt(name) < since);
    if (open.length === 0) return null;
    const readAt = clock.now().getTime();
    const count = await checkpointStore.get(SETTLED_COUNT);
    const unpassed = open.filter(({ name }) => passed.get(name)?.count !== count);
    for (const { name } of open) if (passed.get(name)?.count === count) pass(name, count, readAt);
    return unpassed.length === 0 ? null : { count, readAt, readModels: unpassed };
  };

  const passedAll = ({ count, readAt, readModels: done }: Due, filling: Found["filling"]): void => {
    for (const { name } of done) if (!filling.has(name)) pass(name, count, readAt);
  };

  // A table the projection has yet to start holds nothing, but may be filling from what it read
  // before the last settling: one that projects what was settled is not passed.
  const firstBehind = async ({ count, readModels: among }: Due): Promise<Found> => {
    const settled = await settledTypes(checkpointStore, aggregates);
    const filling = new Set<string>();
    for (const readModel of among) {
      const { name } = readModel;
      const projects = leftBehind({ readModel, settled, from: FILLED_FROM_START }) !== null;
      const checkpoints = readModel.storage.checkpointStore;
      if ((await checkpoints.get(projectionSubscriberName(name))) === 0) {
        if (projects) filling.add(name);
        continue;
      }
      const from = {
        position: await checkpoints.get(redactedFromMark(name)),
        settled: await checkpoints.get(settledFromMark(name)),
      };
      // Counted past the stream: the stream went back to a copy without it, and the settlings
      // counted again from there would not reach it, so it counts as filled before any.
      if (from.settled > count && from.settled > (await settledCount(checkpointStore))) {
        await checkpoints.compareAndSet(settledFromMark(name), from.settled, 0);
        return { behind: { name, reason: "restored" }, filling };
      }
      if (!projects) continue;
      const reason = leftBehind({ readModel, settled, from });
      if (reason !== null) return { behind: { name, reason }, filling };
    }
    return { behind: null, filling };
  };

  // `false` when another instance's rebuild took over, which this one carries on from where it
  // stood next time. Called only while `slicing` is false, which it sets before it awaits.
  const slice = async (name: string): Promise<boolean> => {
    slicing = true;
    try {
      return (await rebuild(name, { maxEvents })).done;
    } catch (error) {
      if (!(error instanceof RebuildSupersededError)) throw error;
      return false;
    } finally {
      slicing = false;
    }
  };

  return {
    pass: async (names) => {
      const pending = await due(
        readModels.filter(({ name }) => names.includes(name)),
        false,
      );
      if (pending === null) return;
      let found = await firstBehind(pending);
      if (found.behind !== null && !slicing && (await slice(found.behind.name))) {
        found = await firstBehind(pending);
      }
      const { behind, filling } = found;
      if (behind !== null) throw new ReadModelRestoringError(behind.name, behind.reason);
      passedAll(pending, filling);
    },
    step: async () => {
      if (slicing) return;
      const pending = await due(readModels, true);
      if (pending === null) return;
      const { behind, filling } = await firstBehind(pending);
      if (behind === null) {
        passedAll(pending, filling);
        return;
      }
      // Each read of them finds them so until the rebuild is done.
      for (const { name } of pending.readModels) passed.delete(name);
      if (!slicing) await slice(behind.name);
    },
    restored: () => {
      passed.clear();
    },
    sealed: () => {
      passed.clear();
    },
  };
};
