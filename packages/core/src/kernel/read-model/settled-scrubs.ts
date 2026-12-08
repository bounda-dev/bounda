import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ReadModelRestoringError, RebuildSupersededError } from "../../contracts/errors.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import {
  type ProjectionTarget,
  projectionSubscriberName,
  redactedFromMark,
} from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import type { Serving } from "./serving.ts";

// Rows of the stream's checkpoints: per type a settled scrub's redaction reached, as stored, the
// position of the last; and how many scrubs were settled.
const SETTLED_TYPE_PREFIX = "read-models:scrub-settled:";
const SETTLED_COUNT = "read-models:scrubs-settled";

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

export interface SettledTypesFunction {
  (
    checkpoints: Pick<CheckpointStore, "list">,
    aggregates: AggregatesRuntime,
  ): Promise<ReadonlyMap<string, number>>;
}

// From the stream's checkpoints, under the current name of each type, since a scrub scheduled
// before a rename names its types as they were stored.
export const settledTypes: SettledTypesFunction = async (checkpoints, aggregates) => {
  const types = new Map<string, number>();
  for (const { subscriber, position } of await checkpoints.list()) {
    if (!subscriber.startsWith(SETTLED_TYPE_PREFIX)) continue;
    const type = qualifiedUnderCurrentName(
      aggregates,
      subscriber.slice(SETTLED_TYPE_PREFIX.length),
    );
    types.set(type, Math.max(types.get(type) ?? 0, position));
  }
  return types;
};

export interface LeftBehindArgs {
  readonly readModel: Pick<ProjectionTarget, "projectionsByEvent">;
  readonly settled: ReadonlyMap<string, number>;
  // Where the stream stood when the table started to fill, as `redactedFromMark` keeps it.
  readonly from: number;
}

export interface LeftBehindFunction {
  (args: LeftBehindArgs): boolean;
}

// Whether the table may hold what it derived from an old value that a redaction settled since it
// started to fill took away: whatever code settled it, the old values went with the scrub.
export const leftBehind: LeftBehindFunction = ({ readModel, settled, from }) =>
  [...settled].some(
    ([type, position]) => position > from && (readModel.projectionsByEvent[type]?.length ?? 0) > 0,
  );

// What this code does about the scrubs settled while it did not serve its read models, as when an
// instance of it comes back after its row lapsed: it rebuilds each read model such a scrub left
// holding what the redaction took away before it serves it.
export interface SettledScrubs {
  // Before the read models named are read: rejects, serving nothing, with
  // `ReadModelRestoringError` while one such a scrub left behind is not rebuilt after a slice of
  // its rebuild, and with the rebuild's error when it fails.
  pass(names: readonly string[]): Promise<void>;
  // A slice of such a rebuild, on a pass of the worker.
  step(): Promise<void>;
  // After the database went back to a copy.
  restored(): void;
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
  // How many scrubs were settled when the read model was last found past them all.
  readonly count: number;
  // It is past every scrub decided before then.
  readonly at: number;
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

  const due = async (among: readonly ReadModelRuntime[]): Promise<Due | null> => {
    // A scrub decided while this instance renewed its row waited for this code.
    const since = serving.servedSince(clock.now().getTime());
    const open = among.filter(({ name }) => since === null || passedAt(name) < since);
    if (open.length === 0) return null;
    const readAt = clock.now().getTime();
    const count = await checkpointStore.get(SETTLED_COUNT);
    const unpassed = open.filter(({ name }) => passed.get(name)?.count !== count);
    for (const { name } of open) if (passed.get(name)?.count === count) pass(name, count, readAt);
    return unpassed.length === 0 ? null : { count, readAt, readModels: unpassed };
  };

  const passedAll = ({ count, readAt, readModels: done }: Due): void => {
    for (const { name } of done) pass(name, count, readAt);
  };

  // A table the projection has yet to start holds nothing.
  const firstBehind = async (among: readonly ReadModelRuntime[]): Promise<string | null> => {
    const settled = await settledTypes(checkpointStore, aggregates);
    for (const readModel of among) {
      if (!leftBehind({ readModel, settled, from: 0 })) continue;
      const checkpoints = readModel.storage.checkpointStore;
      if ((await checkpoints.get(projectionSubscriberName(readModel.name))) === 0) continue;
      const from = await checkpoints.get(redactedFromMark(readModel.name));
      if (leftBehind({ readModel, settled, from })) return readModel.name;
    }
    return null;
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
      const pending = await due(readModels.filter(({ name }) => names.includes(name)));
      if (pending === null) return;
      let behind = await firstBehind(pending.readModels);
      if (behind !== null && !slicing && (await slice(behind))) {
        behind = await firstBehind(pending.readModels);
      }
      if (behind !== null) throw new ReadModelRestoringError(behind, "redacted");
      passedAll(pending);
    },
    step: async () => {
      if (slicing) return;
      const pending = await due(readModels);
      if (pending === null) return;
      const behind = await firstBehind(pending.readModels);
      if (behind === null) passedAll(pending);
      else if (!slicing) await slice(behind);
    },
    restored: () => {
      passed.clear();
    },
  };
};
