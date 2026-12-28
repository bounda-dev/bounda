import type { Logger } from "../../contracts/logger.ts";
import { projectionSubscriberName, tableMark } from "../projection/runner.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { freshMark } from "./seal-marks.ts";

export interface EmptyUnprojectedArgs {
  readonly readModels: readonly Pick<ReadModelRuntime, "name" | "storage">[];
  readonly logger: Logger;
}

export interface EmptyUnprojectedFunction {
  (args: EmptyUnprojectedArgs): Promise<void>;
}

// Empties every read model that holds rows while its projection stands at the start: a table newer
// than the copy its database went back to, which `pg_restore --clean` leaves as it was. The first
// batch empties it too, but a projection the stream holds nothing for never delivers one.
export const emptyUnprojected: EmptyUnprojectedFunction = async ({ readModels, logger }) => {
  for (const { name, storage } of readModels) {
    const subscriber = projectionSubscriberName(name);
    if ((await storage.checkpointStore.get(subscriber)) !== 0) continue;
    if ((await storage.table.findMany({ limit: 1 })).length === 0) continue;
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
  }
};
