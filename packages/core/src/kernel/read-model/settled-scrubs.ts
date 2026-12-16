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
  sealedFromPrefix,
} from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import { freshMark, type Seals, sealsUnder } from "./seal-marks.ts";
import type { Serving } from "./serving.ts";

// Rows of the stream's checkpoints, per type as stored: the position of the last redaction a
// settled scrub reached, and the mark of the last seal for good of what an event of it held; and
// the mark of the last settling, a scrub settled or such a seal.
const SETTLED_TYPE_PREFIX = "read-models:scrub-settled:";
const SEALED_TYPE_PREFIX = "read-models:sealed-for-good:";
const LAST_SETTLED = "read-models:last-settled";

export interface SealedForGoodFunction {
  (checkpoints: Pick<CheckpointStore, "list">): Promise<Seals>;
}

// From the stream's checkpoints.
export const sealedForGood: SealedForGoodFunction = async (checkpoints) =>
  sealsUnder(await checkpoints.list(), SEALED_TYPE_PREFIX);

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
  await checkpoints.set(LAST_SETTLED, freshMark());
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

// Marks rather than a count of seals: sealing appends no event, so a table that started to fill at
// the same position before the seal and one after are told apart by the seals they were filled
// after; and the stream back at a copy would count the seals made again from there as it counted
// those made after the copy.
export const recordSealedForGood: RecordSealedForGoodFunction = async ({ checkpoints, types }) => {
  const mark = freshMark();
  await checkpoints.set(LAST_SETTLED, mark);
  for (const type of types) await checkpoints.set(`${SEALED_TYPE_PREFIX}${type}`, mark);
};

export interface Settled {
  // Per type under its current name, the position of the last redaction a settled scrub reached.
  readonly scrubbed: ReadonlyMap<string, number>;
  // Per type as stored.
  readonly sealed: Seals;
}

export interface SettledTypesFunction {
  (checkpoints: Pick<CheckpointStore, "list">, aggregates: AggregatesRuntime): Promise<Settled>;
}

// From the stream's checkpoints. A scrub scheduled before a rename names its types as they were
// stored.
export const settledTypes: SettledTypesFunction = async (checkpoints, aggregates) => {
  const rows = await checkpoints.list();
  const scrubbed = new Map<string, number>();
  for (const { subscriber, position } of rows) {
    if (!subscriber.startsWith(SETTLED_TYPE_PREFIX)) continue;
    const type = qualifiedUnderCurrentName(
      aggregates,
      subscriber.slice(SETTLED_TYPE_PREFIX.length),
    );
    scrubbed.set(type, Math.max(scrubbed.get(type) ?? 0, position));
  }
  return { scrubbed, sealed: sealsUnder(rows, SEALED_TYPE_PREFIX) };
};

// What a table with no record of when it started to fill counts as.
export const FILLED_FROM_START: FilledFrom = { position: 0, sealed: new Map() };

export interface LeftBehindArgs {
  readonly readModel: Pick<ProjectionTarget, "projectionsByEvent">;
  readonly settled: Settled;
  // When the table started to fill.
  readonly from: FilledFrom;
  readonly aggregates: AggregatesRuntime;
}

export interface LeftBehindFunction {
  (args: LeftBehindArgs): "redacted" | "sealed" | "restored" | null;
}

// Why the table may hold what it derived from a value made unreadable since it started to fill, or
// `null`: an old value a redaction settled since took away, whatever code settled it, the old
// values having gone with the scrub; or a value the backfill sealed for good since, or again on a
// copy of the stream. Or why it holds sealed what the stream holds in the clear: the stream went
// back to a copy from before the seal.
export const leftBehind: LeftBehindFunction = ({ readModel, settled, from, aggregates }) => {
  const projects = (type: string): boolean => (readModel.projectionsByEvent[type]?.length ?? 0) > 0;
  if ([...settled.scrubbed].some(([type, at]) => at > from.position && projects(type))) {
    return "redacted";
  }
  const differ = [...new Set([...settled.sealed.keys(), ...from.sealed.keys()])].filter(
    (stored) =>
      settled.sealed.get(stored) !== from.sealed.get(stored) &&
      projects(qualifiedUnderCurrentName(aggregates, stored)),
  );
  if (differ.some((stored) => settled.sealed.has(stored))) return "sealed";
  return differ.length > 0 ? "restored" : null;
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
  // The mark of the last settling when the read model was last found past them all.
  readonly settled: number;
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
  readonly settled: number;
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

  const pass = (name: string, settled: number, at: number): void => {
    passed.set(name, { settled, at: Math.max(passedAt(name), at) });
  };

  // `every` reads the last settling whatever this instance served: a scrub decided while it renewed
  // its row waited for this code, but a seal waits for none.
  const due = async (among: readonly ReadModelRuntime[], every: boolean): Promise<Due | null> => {
    const since = every ? null : serving.servedSince(clock.now().getTime());
    const open = among.filter(({ name }) => since === null || passedAt(name) < since);
    if (open.length === 0) return null;
    const readAt = clock.now().getTime();
    const settled = await checkpointStore.get(LAST_SETTLED);
    const unpassed = open.filter(({ name }) => passed.get(name)?.settled !== settled);
    for (const { name } of open) {
      if (passed.get(name)?.settled === settled) pass(name, settled, readAt);
    }
    return unpassed.length === 0 ? null : { settled, readAt, readModels: unpassed };
  };

  const passedAll = (
    { settled, readAt, readModels: done }: Due,
    filling: Found["filling"],
  ): void => {
    for (const { name } of done) if (!filling.has(name)) pass(name, settled, readAt);
  };

  // A table the projection has yet to start holds nothing, but may be filling from what it read
  // before the last settling: one that projects what was settled is not passed.
  const firstBehind = async ({ readModels: among }: Due): Promise<Found> => {
    const settled = await settledTypes(checkpointStore, aggregates);
    const filling = new Set<string>();
    for (const readModel of among) {
      const { name } = readModel;
      const checkpoints = readModel.storage.checkpointStore;
      if ((await checkpoints.get(projectionSubscriberName(name))) === 0) {
        if (leftBehind({ readModel, settled, from: FILLED_FROM_START, aggregates }) !== null) {
          filling.add(name);
        }
        continue;
      }
      const from = {
        position: await checkpoints.get(redactedFromMark(name)),
        sealed: sealsUnder(await checkpoints.list(), sealedFromPrefix(name)),
      };
      const reason = leftBehind({ readModel, settled, from, aggregates });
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
