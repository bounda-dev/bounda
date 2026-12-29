import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  ReadModelRestoringError,
  RebuildSupersededError,
  TenantFrozenError,
} from "../../contracts/errors.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import {
  type FilledFrom,
  type ProjectionTarget,
  projectionSubscriberName,
  redactedFromMark,
  sealedFromPrefix,
  tableMark,
} from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import {
  type ClearSealed,
  clearSealedIn,
  type RecordClearSealedArgs,
  recordClearSealed,
  sealsOfTable,
  tableSeals,
} from "./clear-seals.ts";
import { givenKnownMark, givenPrefix, givesOthers } from "./given-to-others.ts";
import { projectsAny } from "./projected-events.ts";
import type { RebuildReadModelResult } from "./rebuild.ts";
import { freshMark, type Seals, sealsUnder } from "./seal-marks.ts";
import type { Serving } from "./serving.ts";
import { unsourcedThrough } from "./sourced-columns.ts";

// Rows of the stream's checkpoints, per type as stored: the position of the last redaction a
// settled scrub reached, and the mark of the last seal for good of what an event of it held; and
// the mark of the last settling, a scrub settled or such a seal.
const SETTLED_TYPE_PREFIX = "read-models:scrub-settled:";
const SEALED_TYPE_PREFIX = "read-models:sealed-for-good:";
const LAST_SETTLED = "read-models:last-settled";

export interface StreamSealsFunction {
  (checkpoints: Pick<CheckpointStore, "list">): Promise<Seals>;
}

// Those the stream's checkpoints hold, as a table keeps the ones it was filled after.
export const streamSeals: StreamSealsFunction = async (checkpoints) => {
  const rows = await checkpoints.list();
  return tableSeals(sealsUnder(rows, SEALED_TYPE_PREFIX), clearSealedIn(rows));
};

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

export interface RecordSealedClearFunction {
  (args: RecordClearSealedArgs): Promise<void>;
}

// Of values the events held in the clear, sealed under a key someone holds.
export const recordSealedClear: RecordSealedClearFunction = async (args) => {
  await args.checkpoints.set(LAST_SETTLED, await recordClearSealed(args));
};

export interface Settled {
  // Per type under its current name, the position of the last redaction a settled scrub reached.
  readonly scrubbed: ReadonlyMap<string, number>;
  // Per type as stored.
  readonly sealed: Seals;
  readonly clear: ClearSealed;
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
  return { scrubbed, sealed: sealsUnder(rows, SEALED_TYPE_PREFIX), clear: clearSealedIn(rows) };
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
  const { forGood } = sealsOfTable(from.sealed);
  const differ = [...new Set([...settled.sealed.keys(), ...forGood.keys()])].filter(
    (stored) =>
      settled.sealed.get(stored) !== forGood.get(stored) &&
      projects(qualifiedUnderCurrentName(aggregates, stored)),
  );
  if (differ.some((stored) => settled.sealed.has(stored))) return "sealed";
  return differ.length > 0 ? "restored" : null;
};

interface CopiedClearArgs {
  readonly readModel: Pick<ProjectionTarget, "projectionsByEvent">;
  readonly settled: Pick<Settled, "clear">;
  readonly from: Filled;
  readonly aggregates: AggregatesRuntime;
}

// What the table may hold of values its events gave in the clear, sealed since it started to fill:
// how far the backfill is to go before its rebuild reads them all sealed, and whether a forgetting
// since may have missed a copy, or one before kept what a seal reached, which no reader is shown. `null` for one that holds none in the row of someone else.
const copiedClear = ({
  readModel,
  settled: { clear },
  from,
  aggregates,
}: CopiedClearArgs): {
  readonly through: number;
  readonly missed: boolean;
} | null => {
  const filledAfter = sealsOfTable(from.sealed);
  const types = [...clear.marks]
    .filter(([stored, mark]) => filledAfter.clear.get(stored) !== mark)
    .map(([stored]) => stored)
    .filter((stored) => {
      const type = qualifiedUnderCurrentName(aggregates, stored);
      return (
        (readModel.projectionsByEvent[type]?.length ?? 0) > 0 &&
        from.givesOthers(type, clear.through(stored))
      );
    });
  if (types.length === 0) return null;
  return {
    through: Math.max(...types.map(clear.through)),
    missed: types.some(
      (type) =>
        clear.forgottenSince(type, from.position) ||
        clear.kept.get(type) !== filledAfter.kept.get(type),
    ),
  };
};

// Per read model, the mark of its table in place when a read started.
export interface TableMarks extends ReadonlyMap<string, number> {}

// What this code does about the scrubs settled while it did not serve its read models, as when an
// instance of it comes back after its row lapsed, and about the values the backfill sealed for
// good, which wait for no code: it rebuilds each read model left holding what was made unreadable
// before it serves it, and each whose rows do not say whom they were copied from, as those of a copy
// from before 0.9.0 or from before a column was marked, which no forgetting of that person reaches. A read model found past them all is
// judged again once the stream settles more, or its table is found filled otherwise, as when its
// database went back to a copy that no watch for a restore tells.
export interface SettledScrubs {
  // Before the read models named are read: rejects, serving nothing, with
  // `ReadModelRestoringError` while one left behind is not rebuilt after a slice of its rebuild,
  // and with the rebuild's error when it fails.
  pass(names: readonly string[]): Promise<void>;
  // Once they passed, before they are read: what `vouch` holds the read to.
  marks(names: readonly string[]): Promise<TableMarks>;
  // After the read models named were read: rejects with `ReadModelRestoringError` when one is left
  // behind, its table gone back since included, which the read may have served from; or when
  // another table took the place of the one in place before the read, as the rebuild of a copy
  // from before a seal does, which leaves the marks it is judged by as they were.
  vouch(names: readonly string[], marks: TableMarks): Promise<void>;
  // A slice of such a rebuild, on a pass of the worker, which also finds those a seal left behind
  // while this instance served them, and those whose table went back. One whose rebuild fails lets
  // the next have its slice, rejects then, and waits for the others from there.
  step(): Promise<void>;
  // Whether a `step` has work since the last: that one left behind another it had not come to, nor
  // failed to rebuild, or one was held back since, by a read refused or a frozen tenant.
  // One that waits for the backfill is no work until that is through.
  due(): Promise<boolean>;
  // Whether a slice of such a rebuild ended since the last call, a read's included: a write the
  // watch for a restore counts as activity, so a copy taken before it is found.
  wrote(): boolean;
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
    options: { readonly maxEvents: number; readonly needed: () => Promise<boolean> },
  ) => Promise<RebuildReadModelResult>;
  // The events of a slice, a read's as the worker's.
  readonly maxEvents: number;
  // The same for read models that share a database, whose checkpoints one list reads.
  readonly databaseOf: (readModel: string) => unknown;
  // Whether the backfill sealed every event up to a position as these marks say: a rebuild before
  // then projects events that name no one yet, whose values it could leave to nobody.
  readonly sealedUpTo: (position: number) => Promise<boolean>;
  readonly clock: Clock;
}

export interface CreateSettledScrubsFunction {
  (args: CreateSettledScrubsArgs): SettledScrubs;
}

interface Filled extends FilledFrom {
  // As `unsourcedMark` says of the whole table, or `sourcedMark` of a column this code marks.
  readonly unsourced: boolean;
  // As `unsourcedThrough` says of its columns; `null` too for a table all of whose rows are so.
  readonly copiedThrough: number | null;
  // What `givesOthers` goes by, as one text.
  readonly given: string;
  // As it says; never of one that keeps nothing personal.
  readonly givesOthers: ReturnType<typeof givesOthers>;
}

// When a read model's table started to fill, `null` while the projection has yet to start it.
type Table = Filled | null;

interface Passed {
  // The mark of the last settling when the read model was last found past them all.
  readonly settled: number;
  // It is past every scrub decided before then.
  readonly at: number;
  readonly table: Table;
}

interface Behind {
  readonly name: string;
  readonly reason: "restored" | "redacted" | "sealed" | "unsourced";
  // How far the backfill is to go before its rebuild, `null` for one that waits for none.
  readonly waitsFor: number | null;
  // Whether it is served until then, and until the rebuild is done: it shows nobody forgotten.
  readonly serves: boolean;
}

interface Found {
  readonly behind: readonly Behind[];
  // Those not to pass yet.
  readonly filling: ReadonlySet<string>;
}

interface Due {
  readonly settled: number;
  readonly readAt: number;
  readonly readModels: readonly ReadModelRuntime[];
  readonly tables: ReadonlyMap<string, Table>;
}

const tableOf = (
  rows: readonly Checkpoint[],
  { name, layout }: Pick<ReadModelRuntime, "name" | "layout">,
  aggregates: AggregatesRuntime,
): Table => {
  const at = (row: string): number =>
    rows.find(({ subscriber }) => subscriber === row)?.position ?? 0;
  if (at(projectionSubscriberName(name)) === 0) return null;
  const copiedThrough = unsourcedThrough(rows, layout);
  return {
    position: at(redactedFromMark(name)),
    sealed: sealsUnder(rows, sealedFromPrefix(name)),
    unsourced: at(unsourcedMark(name)) !== 0 || copiedThrough !== null,
    copiedThrough,
    given: JSON.stringify([
      at(givenKnownMark(name)),
      [...sealsUnder(rows, givenPrefix(name))].sort(),
    ]),
    givesOthers:
      layout.personal.length === 0
        ? () => false
        : givesOthers({ rows, readModel: name, aggregates }),
  };
};

const sameTable = (left: Table, right: Table): boolean =>
  left === null || right === null
    ? left === right
    : left.position === right.position &&
      left.unsourced === right.unsourced &&
      left.given === right.given &&
      left.sealed.size === right.sealed.size &&
      [...left.sealed].every(([type, mark]) => right.sealed.get(type) === mark);

export const createSettledScrubs: CreateSettledScrubsFunction = ({
  checkpointStore,
  readModels,
  aggregates,
  serving,
  rebuild,
  maxEvents,
  databaseOf,
  sealedUpTo,
  clock,
}) => {
  const passed = new Map<string, Passed>();
  let slicing = false;
  let sliced = false;
  let left = false;
  // How far the backfill is to go for the first that waits for it alone, `null` when none does.
  let waitsFor: number | null = null;
  // Those left behind whose rebuild failed, in the order they did, which wait for every other.
  const failed = new Set<string>();

  // Those whose rebuild can go on now.
  const rebuildable = async (behind: readonly Behind[]): Promise<readonly Behind[]> => {
    const can: Behind[] = [];
    for (const each of behind) {
      const { waitsFor: through } = each;
      if (through === null || (await sealedUpTo(through))) can.push(each);
      else waitsFor = Math.min(waitsFor ?? through, through);
    }
    return can;
  };

  // Those not served now, and those of them whose rebuild can go on.
  const refusedAmong = async (
    behind: readonly Behind[],
  ): Promise<{ readonly refused: readonly Behind[]; readonly ready: readonly Behind[] }> => {
    const refused = behind.filter(({ serves }) => !serves);
    return { refused, ready: await rebuildable(refused) };
  };

  const refuse = ({ name, reason }: Behind, waits = false): never => {
    if (!waits) left = true;
    throw new ReadModelRestoringError(name, reason);
  };

  const passedAt = (name: string): number => passed.get(name)?.at ?? Number.NEGATIVE_INFINITY;

  const marksOf = async (names: readonly string[]): Promise<TableMarks> =>
    new Map(
      await Promise.all(
        readModels
          .filter(({ name }) => names.includes(name))
          .map(
            async ({ name, storage }) =>
              [name, await storage.checkpointStore.get(tableMark(name))] as const,
          ),
      ),
    );

  const pass = (name: string, settled: number, at: number, table: Table): void => {
    passed.set(name, { settled, at: Math.max(passedAt(name), at), table });
  };

  const tablesOf = async (
    among: readonly ReadModelRuntime[],
  ): Promise<ReadonlyMap<string, Table>> => {
    const lists = new Map<unknown, Promise<readonly Checkpoint[]>>();
    const tables = new Map<string, Table>();
    for (const readModel of among) {
      const { name, storage } = readModel;
      const database = databaseOf(name);
      const rows = lists.get(database) ?? storage.checkpointStore.list();
      lists.set(database, rows);
      tables.set(name, tableOf(await rows, readModel, aggregates));
    }
    return tables;
  };

  // `fresh` reads the last settling whatever this instance served, and the tables: a scrub decided
  // while it renewed its row waited for this code, but a seal waits for none, and a table goes back
  // with its database.
  const due = async (among: readonly ReadModelRuntime[], fresh: boolean): Promise<Due | null> => {
    const since = fresh ? null : serving.servedSince(clock.now().getTime());
    const open = among.filter(({ name }) => since === null || passedAt(name) < since);
    if (open.length === 0) return null;
    const readAt = clock.now().getTime();
    const settled = await checkpointStore.get(LAST_SETTLED);
    const read = fresh ? await tablesOf(open) : null;
    const unpassed: ReadModelRuntime[] = [];
    for (const readModel of open) {
      const held = passed.get(readModel.name);
      const stands =
        held?.settled === settled &&
        (read === null || sameTable(held.table, read.get(readModel.name) ?? null));
      if (stands) pass(readModel.name, settled, readAt, held.table);
      else unpassed.push(readModel);
    }
    if (unpassed.length === 0) return null;
    return { settled, readAt, readModels: unpassed, tables: read ?? (await tablesOf(unpassed)) };
  };

  const passedAll = (
    { settled, readAt, readModels: done, tables }: Due,
    filling: Found["filling"],
  ): void => {
    for (const { name } of done) {
      if (!filling.has(name)) pass(name, settled, readAt, tables.get(name) ?? null);
    }
  };

  // A table the projection has yet to start holds nothing, but may be filling from what it read
  // before the last settling: one that projects what was settled is not passed.
  const behindAmong = async ({
    readModels: among,
    tables,
  }: Pick<Due, "readModels" | "tables">): Promise<Found> => {
    const settled = await settledTypes(checkpointStore, aggregates);
    const filling = new Set<string>();
    const behind: Behind[] = [];
    for (const readModel of among) {
      const { name } = readModel;
      const from = tables.get(name) ?? null;
      if (from === null) {
        if (leftBehind({ readModel, settled, from: FILLED_FROM_START, aggregates }) !== null) {
          filling.add(name);
        }
        continue;
      }
      const reason =
        from.unsourced && projectsAny(readModel)
          ? "unsourced"
          : leftBehind({ readModel, settled, from, aggregates });
      if (reason !== null) {
        behind.push({ name, reason, waitsFor: from.copiedThrough, serves: false });
        continue;
      }
      const copied = projectsAny(readModel)
        ? copiedClear({ readModel, settled, from, aggregates })
        : null;
      if (copied === null) continue;
      const { through, missed } = copied;
      behind.push({
        name,
        reason: "unsourced",
        // One that may show someone forgotten is not left to wait: what is sealed after it leaves
        // another mark.
        waitsFor: missed ? null : through,
        serves: !missed,
      });
    }
    return { behind, filling };
  };

  // Passes them all unless one is left behind, which each read then finds so until it is rebuilt.
  const judge = async (pending: Due): Promise<readonly Behind[]> => {
    const { behind, filling } = await behindAmong(pending);
    if (behind.length === 0) passedAll(pending, filling);
    else for (const { name } of pending.readModels) passed.delete(name);
    return behind;
  };

  // Whether it is left behind still, read again: another instance may have rebuilt it since it was
  // judged, and a rebuild begun anew after that would do it twice, or leave its shadow for good.
  const needed = async (name: string): Promise<boolean> => {
    const own = readModels.filter((readModel) => readModel.name === name);
    const { behind } = await behindAmong({ readModels: own, tables: await tablesOf(own) });
    return behind.length > 0;
  };

  // `false` when another instance's rebuild took over, which this one carries on from where it
  // stood next time. Called only while `slicing` is false, which it sets before it awaits.
  const slice = async (name: string): Promise<boolean> => {
    slicing = true;
    try {
      return (await rebuild(name, { maxEvents, needed: () => needed(name) })).done;
    } catch (error) {
      if (error instanceof RebuildSupersededError) return false;
      if (error instanceof TenantFrozenError) left = true;
      throw error;
    } finally {
      slicing = false;
      // Once it wrote: a read's slice under way when the worker asks counts on its next pass.
      sliced = true;
    }
  };

  return {
    pass: async (names) => {
      const pending = await due(
        readModels.filter(({ name }) => names.includes(name)),
        false,
      );
      if (pending === null) return;
      let judged = pending;
      let found = await behindAmong(judged);
      let gated = await refusedAmong(found.behind);
      const [first] = gated.ready;
      if (first !== undefined && !slicing && (await slice(first.name))) {
        judged = { ...pending, tables: await tablesOf(pending.readModels) };
        found = await behindAmong(judged);
        gated = await refusedAmong(found.behind);
      }
      const [behind] = gated.refused;
      if (behind !== undefined) refuse(behind, !gated.ready.includes(behind));
      if (found.behind.length === 0) passedAll(judged, found.filling);
    },
    marks: marksOf,
    vouch: async (names, marks) => {
      const pending = await due(
        readModels.filter(({ name }) => names.includes(name)),
        true,
      );
      const behind =
        pending === null ? undefined : (await refusedAmong(await judge(pending))).refused[0];
      if (behind !== undefined) refuse(behind);
      for (const [name, mark] of await marksOf(names)) {
        if (marks.get(name) !== mark) throw new ReadModelRestoringError(name, "replaced");
      }
    },
    step: async () => {
      if (slicing) return;
      left = false;
      waitsFor = null;
      const pending = await due(readModels, true);
      if (pending === null) return;
      const behind = await rebuildable(await judge(pending));
      // Those refused before those served meanwhile.
      const names = behind
        .toSorted((left, right) => Number(left.serves) - Number(right.serves))
        .map(({ name }) => name);
      for (const name of [...failed]) if (!names.includes(name)) failed.delete(name);
      const ordered = [...names.filter((name) => !failed.has(name)), ...failed];
      const failures: unknown[] = [];
      for (const [index, name] of ordered.entries()) {
        if (slicing) return;
        try {
          await slice(name);
          left ||= ordered.slice(index + 1).some((other) => !failed.has(other));
          break;
        } catch (error) {
          if (error instanceof TenantFrozenError) throw error;
          failed.delete(name);
          failed.add(name);
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
    due: async () => left || (waitsFor !== null && (await sealedUpTo(waitsFor))),
    wrote: () => {
      const wrote = sliced;
      sliced = false;
      return wrote;
    },
    restored: () => {
      passed.clear();
    },
    sealed: () => {
      passed.clear();
    },
  };
};
