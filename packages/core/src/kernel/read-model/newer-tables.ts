import type { Adapter } from "../../adapter/adapter.ts";
import type { Logger } from "../../contracts/logger.ts";
import { projectionSubscriberName, tableMark } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { openedMark, takeTable } from "./newer-table.ts";
import { freshMark } from "./seal-marks.ts";

type Taken = Pick<ReadModelRuntime, "name" | "storage" | "projectionsByEvent">;

export interface TakeTablesArgs {
  readonly readModels: readonly Taken[];
  readonly logger: Logger;
}

export interface TakeTablesFunction {
  (args: TakeTablesArgs): Promise<void>;
}

// `takeTable` for every read model whose database does not say its table was opened. The first
// batch of its projection does it too, but one the stream holds nothing for never delivers any.
export const takeTables: TakeTablesFunction = async ({ readModels, logger }) => {
  for (const readModel of readModels) {
    const { name, storage } = readModel;
    if ((await storage.checkpointStore.get(openedMark(name))) !== 0) continue;
    const subscriber = projectionSubscriberName(name);
    const taken = await storage.transact({
      subscriber,
      wait: true,
      work: async (transaction) => {
        const { checkpointStore } = transaction;
        const position = await checkpointStore.get(subscriber);
        const emptied = await takeTable({ readModel, transaction, position });
        if (emptied) await checkpointStore.set(tableMark(name), freshMark());
        return emptied;
      },
    });
    if (taken.acquired && taken.value) {
      logger.warn(
        "a read model's table is newer than the copy its database went back to: it is projected again from the start",
        { readModel: name },
      );
    }
  }
};

export interface SettleNewerTablesArgs {
  readonly readModels: readonly (Taken & Pick<ReadModelRuntime, "layout">)[];
  readonly adapterOf: (readModel: string) => Pick<Adapter, "createReadModel">;
  readonly logger: Logger;
}

export interface SettleNewerTablesFunction {
  (args: SettleNewerTablesArgs): Promise<void>;
}

// For a database restored under the app, whose tables were opened before: one newer than the copy
// is gone where the restore drops it, as SQLite's does, and is opened again. A read model that
// fails holds back no other, and rejects at the end.
export const settleNewerTables: SettleNewerTablesFunction = async ({
  readModels,
  adapterOf,
  logger,
}) => {
  const failures: unknown[] = [];
  for (const readModel of readModels) {
    const { name, layout } = readModel;
    try {
      const opened = await adapterOf(name).createReadModel({
        name,
        fields: layout.stored,
        logger,
      });
      await opened.close();
      await takeTables({ readModels: [readModel], logger });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
};
