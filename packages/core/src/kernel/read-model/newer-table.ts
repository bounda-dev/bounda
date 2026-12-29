import type { ReadModelTransaction } from "../../adapter/adapter.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";

export interface OpenedMarkFunction {
  (readModel: string): string;
}

// The row, beside the checkpoints, that says the read model's table was opened in this database: a
// copy from before the table holds none, so a table found without it is newer than the copy.
export const openedMark: OpenedMarkFunction = (readModel) => `read-model:opened:${readModel}`;

export interface TakeTableArgs {
  readonly readModel: Pick<ReadModelRuntime, "name" | "projectionsByEvent">;
  readonly transaction: Pick<ReadModelTransaction, "table" | "checkpointStore">;
  // Where its projection stands.
  readonly position: number;
}

export interface TakeTableFunction {
  (args: TakeTableArgs): Promise<boolean>;
}

/**
 * Marks the table as opened. One newer than the copy its database went back to, which
 * `pg_restore --clean` leaves as it was, is emptied first: its projection, back at the start, fills
 * it again. Resolves whether it was. The rows of a read model without projections are the app's own
 * to write, and no stream would fill them again.
 */
export const takeTable: TakeTableFunction = async ({
  readModel: { name, projectionsByEvent },
  transaction: { table, checkpointStore },
  position,
}) => {
  if ((await checkpointStore.get(openedMark(name))) !== 0) return false;
  await checkpointStore.set(openedMark(name), 1);
  if (position !== 0 || Object.keys(projectionsByEvent).length === 0) return false;
  if ((await table.findMany({ limit: 1 })).length === 0) return false;
  await table.delete({});
  return true;
};
