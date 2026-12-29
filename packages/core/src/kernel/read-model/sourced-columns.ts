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
// holds in it says whom it is of: `SOURCED`, or `UNSOURCED` once code that does not mark the column
// wrote to the table, before the mark or beside the code that marks it, as in a rolling deploy. No
// forgetting reaches a copy that does not say it. One row per column, since two deploys that run at
// once need not mark the same ones, and none waits for a column it does not mark.
export const sourcedMark: SourcedMarkFunction = (readModel, field) =>
  `${sourcedPrefix(readModel)}${field}`;

export const SOURCED = 1;
export const UNSOURCED = 2;

export interface HoldsUnsourcedFunction {
  (rows: readonly Checkpoint[], layout: Columns): boolean;
}

// Whether a column these marks know as personal holds values that may not say whom they are of.
export const holdsUnsourced: HoldsUnsourcedFunction = (rows, { readModel, personal }) => {
  const own = new Set(personal.map(({ field }) => sourcedMark(readModel, field)));
  return rows.some(({ subscriber, position }) => position === UNSOURCED && own.has(subscriber));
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

export interface FilledRowsFunction {
  (rows: readonly Checkpoint[], layout: Columns): Readonly<Record<string, number>>;
}

// What the rows say of a table this layout filled from the start.
export const filledRows: FilledRowsFunction = (rows, layout) => ({
  ...Object.fromEntries(
    layout.personal.map(({ field }) => [sourcedMark(layout.readModel, field), SOURCED]),
  ),
  ...Object.fromEntries(
    otherColumns(rows, layout).map((field) => [sourcedMark(layout.readModel, field), UNSOURCED]),
  ),
});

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
      missed.map((field) => [sourcedMark(layout.readModel, field), UNSOURCED]),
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
