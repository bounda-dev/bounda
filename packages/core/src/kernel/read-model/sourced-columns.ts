import { rebuildFencing } from "../../adapter/rebuild-fencing.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import { isForgetting } from "./sealed-forgetting.ts";
import { isRedaction } from "./sealed-redaction.ts";
import type { SealedLayout } from "./sealed-rows.ts";
import { layoutDigest, settledMark } from "./sealed-settle.ts";

type Columns = Pick<SealedLayout, "readModel" | "personal">;

export interface SourcedPrefixFunction {
  (readModel: string): string;
}

export const sourcedPrefix: SourcedPrefixFunction = (readModel) =>
  `read-model:sourced:${readModel}:`;

export interface SourcedMarkFunction {
  (readModel: string, field: string): string;
}

// The checkpoint row of a column some code marked personal, which says whether every value the table
// holds in it says whom it is of: `SOURCED`, or, as `unsourcedSince` words it, that it may not once
// code that does not mark the column wrote to the table, before the mark or beside the code that
// marks it, as in a rolling deploy. No forgetting reaches a copy that does not say it. One row per
// column, since two deploys that run at once need not mark the same ones, and none waits for a
// column it does not mark.
export const sourcedMark: SourcedMarkFunction = (readModel, field) =>
  `${sourcedPrefix(readModel)}${field}`;

export const SOURCED = 1;

export interface UnsourcedSinceFunction {
  (position: number): number;
}

// The value of a column whose copies came from events up to `position` of the stream: a table
// filled again tells whom they are of only once those events say it, which the backfill sees to.
export const unsourcedSince: UnsourcedSinceFunction = (position) => position + SOURCED + 1;

export interface UnsourcedThroughFunction {
  (rows: readonly Checkpoint[], layout: Columns): number | null;
}

// The last position any copy that may not say whom it is of came from, among the columns these
// marks know as personal; `null` when every one says it.
export const unsourcedThrough: UnsourcedThroughFunction = (rows, { readModel, personal }) => {
  const own = new Set(personal.map(({ field }) => sourcedMark(readModel, field)));
  const held = rows
    .filter(({ subscriber, position }) => position > SOURCED && own.has(subscriber))
    .map(({ position }) => position - unsourcedSince(0));
  return held.length === 0 ? null : Math.max(...held);
};

export interface OtherColumnsFunction {
  (rows: readonly Checkpoint[], layout: Columns): readonly string[];
}

// The columns other code marks personal and this layout does not.
export const otherColumns: OtherColumnsFunction = (rows, { readModel, personal }) => {
  const prefix = sourcedPrefix(readModel);
  const own = new Set(personal.map(({ field }) => field));
  return rows
    .filter(({ subscriber }) => subscriber.startsWith(prefix))
    .map(({ subscriber }) => subscriber.slice(prefix.length))
    .filter((field) => !own.has(field));
};

export interface FilledRowsArgs {
  readonly rows: readonly Checkpoint[];
  readonly layout: Columns;
  // The last event projected into the table.
  readonly through: number;
  // The columns filled from events that did not say yet whom their values are of.
  readonly early?: ReadonlySet<string>;
}

export interface FilledRowsFunction {
  (args: FilledRowsArgs): Readonly<Record<string, number>>;
}

// What the rows say of a table this layout filled from the start.
export const filledRows: FilledRowsFunction = ({ rows, layout, through, early }) => {
  const unsourced = unsourcedSince(through);
  return Object.fromEntries([
    ...layout.personal.map(({ field }) => [
      sourcedMark(layout.readModel, field),
      early?.has(field) ? unsourced : SOURCED,
    ]),
    ...otherColumns(rows, layout).map((field) => [sourcedMark(layout.readModel, field), unsourced]),
  ]);
};

export interface UnknownColumnsArgs {
  // Of the read model's own database.
  readonly rows: readonly Checkpoint[];
  readonly layout: Columns;
  // As this layout settles the table.
  readonly digest: number;
  // Where the table's projection stands.
  readonly projected: number;
}

export interface UnknownColumnsFunction {
  (args: UnknownColumnsArgs): ReadonlyMap<string, number>;
}

// The columns whose copies in the table in place may not say whom they are of, each with the last
// position they came from: those whose row says so, and those with no row in a table other code
// left, which no start of this one has gone through.
export const unknownColumns: UnknownColumnsFunction = ({ rows, layout, digest, projected }) => {
  const held = new Map(rows.map(({ subscriber, position }) => [subscriber, position]));
  const others = projected !== 0 && held.get(settledMark(layout.readModel)) !== digest;
  return new Map(
    layout.personal.flatMap(({ field }) => {
      const row = held.get(sourcedMark(layout.readModel, field)) ?? 0;
      if (row > SOURCED) return [[field, row - unsourcedSince(0)] as const];
      return row === 0 && others ? [[field, projected] as const] : [];
    }),
  );
};

export interface SetRowsArgs {
  readonly checkpointStore: Pick<CheckpointStore, "set">;
  // As the store holds them.
  readonly rows: readonly Checkpoint[];
  readonly wanted: Readonly<Record<string, number>>;
}

export interface SetRowsFunction {
  (args: SetRowsArgs): Promise<void>;
}

export const setRows: SetRowsFunction = async ({ checkpointStore, rows, wanted }) => {
  const held = new Map(rows.map(({ subscriber, position }) => [subscriber, position]));
  for (const [row, value] of Object.entries(wanted)) {
    if (held.get(row) !== value) await checkpointStore.set(row, value);
  }
};

export interface NoteBatchArgs {
  // Of the transaction that projects the batch.
  readonly checkpointStore: Pick<CheckpointStore, "get" | "set" | "list">;
  readonly layout: SealedLayout;
  readonly indexer: Pick<BlindIndexer, "epoch"> | null;
  readonly events: readonly StoredEvent[];
}

export interface NoteBatchFunction {
  (args: NoteBatchArgs): Promise<void>;
}

// Before a batch is projected into a table another layout took: what it writes to a column only
// that layout marks does not say whom it is of, and a forgetting or a redaction it goes past did
// not reach that column, whether this layout has it or not.
export const noteBatch: NoteBatchFunction = async ({
  checkpointStore,
  layout,
  indexer,
  events,
}) => {
  const settled = await checkpointStore.get(settledMark(layout.readModel));
  if (settled === 0 || settled === layoutDigest({ layout, epoch: indexer?.epoch ?? null })) return;
  const rows = await checkpointStore.list();
  const erases = events.some((event) => isForgetting(event) || isRedaction(event));
  const missed = otherColumns(rows, layout).filter((field) => erases || field in layout.stored);
  await setRows({
    checkpointStore,
    rows,
    wanted: Object.fromEntries(
      missed.map((field) => [
        sourcedMark(layout.readModel, field),
        unsourcedSince(events.at(-1)?.position ?? 0),
      ]),
    ),
  });
};

export interface SupersedeRebuildsFunction {
  (
    checkpointStore: Pick<CheckpointStore, "get" | "compareAndSet">,
    readModel: string,
  ): Promise<void>;
}

// Fences off every rebuild of the read model under way, as one that takes over does.
export const supersedeRebuilds: SupersedeRebuildsFunction = async (checkpointStore, readModel) => {
  const { generation } = rebuildFencing(readModel);
  for (;;) {
    const held = await checkpointStore.get(generation);
    if (await checkpointStore.compareAndSet(generation, held, held + 1)) return;
  }
};
