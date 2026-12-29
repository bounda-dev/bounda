import { rebuildFencing } from "../../adapter/rebuild-fencing.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import { digest } from "./fingerprint.ts";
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

// The value of a column some of whose copies may not say whom they are of. `position` is that of the
// last event known to have given one while it did not say it itself, `0` for none: a table filled
// again says it only once the backfill sealed that event.
export const unsourcedSince: UnsourcedSinceFunction = (position) => position + SOURCED + 1;

export interface UnsourcedThroughFunction {
  (rows: readonly Checkpoint[], layout: Columns): number | null;
}

// The last position `unsourcedSince` holds of the columns these marks know as personal; `null` when
// every copy in them says whom it is of.
export const unsourcedThrough: UnsourcedThroughFunction = (rows, { readModel, personal }) => {
  const own = new Set(personal.map(({ field }) => sourcedMark(readModel, field)));
  const held = rows
    .filter(({ subscriber, position }) => position > SOURCED && own.has(subscriber))
    .map(({ position }) => position - unsourcedSince(0));
  return held.length === 0 ? null : Math.max(...held);
};

export interface UnsettledColumnsFunction {
  (rows: readonly Checkpoint[], layout: Columns): readonly string[];
}

// The columns whose values from before the mark wait in the clear for the rebuild: none was settled,
// where one filled since by this code has only what an event gave it.
export const unsettledColumns: UnsettledColumnsFunction = (rows, { readModel, personal }) => {
  const held = new Map(rows.map(({ subscriber, position }) => [subscriber, position]));
  return personal
    .map(({ field }) => field)
    .filter((field) => held.get(sourcedMark(readModel, field)) === unsourcedSince(0));
};

export interface MarkedWithPrefixFunction {
  (readModel: string): string;
}

export const markedWithPrefix: MarkedWithPrefixFunction = (readModel) =>
  `read-model:marked-with:${readModel}:`;

export interface MarkedWithFunction {
  (readModel: string, field: string): string;
}

// The checkpoint row that holds, as `marksDigest` gives them, the marks of the deploy that marked a
// column after it held values. Beside the code before it, which writes events without those marks,
// what the projection copies of one is noted in that column as `unsourcedSince` words it. A column
// the code before marks too is left as it is: it would refuse the read model on that code as well.
export const markedWith: MarkedWithFunction = (readModel, field) =>
  `${markedWithPrefix(readModel)}${field}`;

export interface MarksDigestFunction {
  (marks: string | null): number;
}

// Of the marks the backfill walks for. Never 0, which a checkpoint never written reads as.
export const marksDigest: MarksDigestFunction = (marks) =>
  Number.parseInt(digest(marks ?? "").slice(0, 8), 16) || 1;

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
  // The last event it was filled from that did not say yet whom a value of it is of, `0` for none.
  readonly early: number;
}

export interface FilledRowsFunction {
  (args: FilledRowsArgs): Readonly<Record<string, number>>;
}

// What the rows say of a table this layout filled from the start.
export const filledRows: FilledRowsFunction = ({ rows, layout: { readModel, personal }, early }) =>
  Object.fromEntries([
    ...personal.map(({ field }) => [
      sourcedMark(readModel, field),
      early === 0 ? SOURCED : unsourcedSince(early),
    ]),
    ...otherColumns(rows, { readModel, personal }).map((field) => [
      sourcedMark(readModel, field),
      unsourcedSince(0),
    ]),
  ]);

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
  // The last of them that gives a value it does not say yet whom it is of, `0` for none.
  readonly early: number;
  // As `marksDigest` gives this code's.
  readonly marks: number;
}

export interface NoteBatchFunction {
  (args: NoteBatchArgs): Promise<void>;
}

// Before a batch is projected into a table another layout took: what it writes to a column only
// that layout marks does not say whom it is of, and a forgetting or a redaction it goes past did
// not reach that column, whether this layout has it or not. Nor does what an event of the code before
// gives say it in the columns `markedWith` tells.
export const noteBatch: NoteBatchFunction = async ({
  checkpointStore,
  layout,
  indexer,
  events,
  early,
  marks,
}) => {
  const { readModel } = layout;
  const settled = await checkpointStore.get(settledMark(readModel));
  const beside =
    settled !== 0 && settled !== layoutDigest({ layout, epoch: indexer?.epoch ?? null });
  if (!beside && early === 0) return;
  const rows = await checkpointStore.list();
  const erases = events.some((event) => isForgetting(event) || isRedaction(event));
  const missed = beside
    ? otherColumns(rows, layout).filter((field) => erases || field in layout.stored)
    : [];
  const held = new Map(rows.map(({ subscriber, position }) => [subscriber, position]));
  const given =
    early === 0
      ? []
      : layout.personal
          .map(({ field }) => field)
          .filter((field) => held.get(markedWith(readModel, field)) === marks);
  const raised = (field: string, position: number): readonly [string, number] => {
    const row = sourcedMark(readModel, field);
    return [row, Math.max(held.get(row) ?? 0, unsourcedSince(position))];
  };
  await setRows({
    checkpointStore,
    rows,
    wanted: Object.fromEntries([
      ...missed.map((field) => raised(field, 0)),
      ...given.map((field) => raised(field, early)),
    ]),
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
