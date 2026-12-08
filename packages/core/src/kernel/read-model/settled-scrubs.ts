import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { RebuildSupersededError } from "../../contracts/errors.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { projectionSubscriberName } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import {
  type RebuildReadModelResult,
  rebuildProgressOf,
  rebuiltMark,
  shadowUnredactedMark,
  startedMark,
  unredactedMark,
} from "./rebuild.ts";
import type { Serving } from "./serving.ts";

// Rows of the stream's checkpoints: per type a settled scrub's redaction reached, as stored, the
// position of the last; and how many scrubs were settled.
const SETTLED_TYPE_PREFIX = "read-models:scrub-settled:";
const SETTLED_COUNT = "read-models:scrubs-settled";

const PROJECTION_PREFIX = projectionSubscriberName("");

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

export interface MarkUnredactedArgs {
  // The checkpoints of every database the read models live in, the stream's among them.
  readonly stores: readonly CheckpointStore[];
  readonly position: number;
}

export interface MarkUnredactedFunction {
  (args: MarkUnredactedArgs): Promise<void>;
}

// Before a scrub is settled, every read model of any code that has yet to project the redaction,
// and every rebuild under way that started before it and has yet to project it, keeps the old
// values once their scrub is gone. Code that marks them before it decides the scrub may mark one
// that is about to project it, which only costs a rebuild.
export const markUnredacted: MarkUnredactedFunction = async ({ stores, position }) => {
  for (const store of stores) {
    const listed = await store.list();
    const at = (row: string): number =>
      listed.find(({ subscriber }) => subscriber === row)?.position ?? 0;
    for (const { subscriber, position: stood } of listed) {
      if (stood >= position) continue;
      if (subscriber.startsWith(PROJECTION_PREFIX)) {
        await raise(store, unredactedMark(subscriber.slice(PROJECTION_PREFIX.length)), position);
      }
      const rebuilding = rebuildProgressOf(subscriber);
      if (rebuilding !== null && at(startedMark(rebuilding)) < position) {
        await raise(store, shadowUnredactedMark(rebuilding), position);
      }
    }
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

/**
 * What this code does about the scrubs settled while it did not serve its read models, as when an
 * instance of it comes back after its row lapsed: it rebuilds each read model such a scrub left
 * holding what the redaction took away before it serves it.
 */
export interface SettledScrubs {
  /**
   * Before the read models named are read: rebuilds whole each of this code's read models such a
   * scrub left behind. Rejects, serving nothing, when a rebuild it needs does.
   */
  pass(names: readonly string[]): Promise<void>;
  // A slice of `maxEvents` events of such a rebuild, on a pass of the worker.
  step(maxEvents: number): Promise<void>;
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
    options?: { readonly maxEvents?: number },
  ) => Promise<RebuildReadModelResult>;
  readonly clock: Clock;
}

export interface CreateSettledScrubsFunction {
  (args: CreateSettledScrubsArgs): SettledScrubs;
}

interface Due {
  // How many scrubs were settled, read at `readAt`.
  readonly count: number;
  readonly readAt: number;
}

export const createSettledScrubs: CreateSettledScrubsFunction = ({
  checkpointStore,
  readModels,
  aggregates,
  serving,
  rebuild,
  clock,
}) => {
  const scrubbed = new Set(readModels.map(({ name }) => name));
  // Every read model is past the scrubs counted in `passedCount`, and past every scrub decided
  // before `passedAt`.
  let passedCount = -1;
  let passedAt = Number.NEGATIVE_INFINITY;
  let passing: Promise<void> | null = null;

  // A scrub scheduled before a rename names its types as they were stored.
  const settledTypes = async (): Promise<ReadonlyMap<string, number>> => {
    const types = new Map<string, number>();
    for (const { subscriber, position } of await checkpointStore.list()) {
      if (!subscriber.startsWith(SETTLED_TYPE_PREFIX)) continue;
      const type = qualifiedUnderCurrentName(
        aggregates,
        subscriber.slice(SETTLED_TYPE_PREFIX.length),
      );
      types.set(type, Math.max(types.get(type) ?? 0, position));
    }
    return types;
  };

  // Whether the read model may hold what it derived from the old values of a redaction that
  // reached a type it projects, settled since it was last rebuilt: it had yet to project the
  // redaction when its scrub was settled, or projected it with no old value left to write over, or
  // was kept past it by code that does not derive from the type.
  const behind = async (
    { name, storage, projectionsByEvent }: ReadModelRuntime,
    types: ReadonlyMap<string, number>,
  ): Promise<boolean> => {
    const checkpoints = await storage.checkpointStore.list();
    const at = (row: string): number =>
      checkpoints.find(({ subscriber }) => subscriber === row)?.position ?? 0;
    const rebuilt = at(rebuiltMark(name));
    const left = at(unredactedMark(name)) > rebuilt;
    const projected = at(projectionSubscriberName(name));
    return [...types].some(
      ([type, position]) =>
        (projectionsByEvent[type]?.length ?? 0) > 0 &&
        position > rebuilt &&
        (left || projected >= position),
    );
  };

  const firstBehind = async (): Promise<string | null> => {
    const types = await settledTypes();
    for (const readModel of readModels) {
      if (await behind(readModel, types)) return readModel.name;
    }
    return null;
  };

  // `false` when another instance's rebuild took over, which this one carries on from where it
  // stood next time.
  const slice = async (name: string, maxEvents?: number): Promise<boolean> => {
    try {
      return (await rebuild(name, maxEvents === undefined ? {} : { maxEvents })).done;
    } catch (error) {
      if (!(error instanceof RebuildSupersededError)) throw error;
      return false;
    }
  };

  const due = async (): Promise<Due | null> => {
    // A scrub decided while this instance renewed its row waited for this code.
    const since = serving.servedSince(clock.now().getTime());
    if (since !== null && passedAt >= since) return null;
    const readAt = clock.now().getTime();
    const count = await checkpointStore.get(SETTLED_COUNT);
    if (count !== passedCount) return { count, readAt };
    passedAt = Math.max(passedAt, readAt);
    return null;
  };

  const passed = ({ count, readAt }: Due): void => {
    passedCount = count;
    passedAt = Math.max(passedAt, readAt);
  };

  const alone = (work: () => Promise<void>): Promise<void> => {
    passing ??= work().finally(() => {
      passing = null;
    });
    return passing;
  };

  return {
    pass: async (names) => {
      if (!names.some((name) => scrubbed.has(name))) return;
      for (let pending = await due(); pending !== null; pending = await due()) {
        const counted = pending;
        // One under way when this call came, a step of the worker's, may have passed fewer.
        await alone(async () => {
          for (let name = await firstBehind(); name !== null; name = await firstBehind()) {
            await slice(name);
          }
          passed(counted);
        });
      }
    },
    step: async (maxEvents) => {
      if (scrubbed.size === 0 || passing !== null) return;
      const pending = await due();
      if (pending === null) return;
      await alone(async () => {
        const name = await firstBehind();
        if (name === null) passed(pending);
        else await slice(name, maxEvents);
      });
    },
    restored: () => {
      passedCount = -1;
      passedAt = Number.NEGATIVE_INFINITY;
    },
  };
};
