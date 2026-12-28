import type { Adapter } from "../../adapter/adapter.ts";
import type { Logger } from "../../contracts/logger.ts";
import { isProjected, projectionSubscriberName, tableMark } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { freshMark } from "./seal-marks.ts";

type Unprojected = Pick<ReadModelRuntime, "name" | "storage" | "projectionsByEvent">;

const emptyOne = async ({ name, storage }: Unprojected, logger: Logger): Promise<void> => {
  const subscriber = projectionSubscriberName(name);
  if ((await storage.checkpointStore.get(subscriber)) !== 0) return;
  if ((await storage.table.findMany({ limit: 1 })).length === 0) return;
  const emptied = await storage.transact({
    subscriber,
    wait: true,
    work: async ({ table, checkpointStore }) => {
      // Another instance may have projected its first batch since.
      if ((await checkpointStore.get(subscriber)) !== 0) return false;
      await table.delete({});
      await checkpointStore.set(tableMark(name), freshMark());
      return true;
    },
  });
  if (emptied.acquired && emptied.value) {
    logger.warn(
      "a read model held rows its database says were never projected, as a table newer than a restored copy does: it is projected again from the start",
      { readModel: name },
    );
  }
};

export interface EmptyUnprojectedArgs {
  readonly readModels: readonly Unprojected[];
  readonly logger: Logger;
}

export interface EmptyUnprojectedFunction {
  (args: EmptyUnprojectedArgs): Promise<void>;
}

// Empties every read model that holds rows while its projection stands at the start: a table newer
// than the copy its database went back to, which `pg_restore --clean` leaves as it was. The first
// batch empties it too, but a projection the stream holds nothing for never delivers one.
export const emptyUnprojected: EmptyUnprojectedFunction = async ({ readModels, logger }) => {
  for (const readModel of readModels) {
    if (isProjected(readModel)) await emptyOne(readModel, logger);
  }
};

export interface SettleNewerTablesArgs {
  readonly readModels: readonly (Unprojected & Pick<ReadModelRuntime, "layout">)[];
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
      await emptyUnprojected({ readModels: [readModel], logger });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
};
