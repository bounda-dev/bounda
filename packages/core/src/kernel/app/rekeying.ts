import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { RebuildReadModelOptions } from "../app.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { DatabaseKey } from "../personal-data/blind-index.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { createPersonalDataReseal, type PersonalDataReseal } from "../personal-data/reseal.ts";
import { createKeyRotation, type KeyRotation } from "../personal-data/rotation.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import { REDACTION_REBUILD_BATCHES, type RebuildReadModelResult } from "../read-model/rebuild.ts";
import { createResealReadModels } from "../read-model/reseal-read-models.ts";

export interface CreateRekeyingArgs {
  readonly hierarchy: KeyHierarchy | null;
  readonly databaseKey: DatabaseKey | null;
  readonly aggregates: Pick<AggregatesRuntime, "storedStream">;
  readonly written: GuardedStorage;
  readonly wrapping: PersonalKeyWrapping;
  readonly readModels: ReadModelsRuntime;
  readonly rebuild: (
    name: string,
    options?: RebuildReadModelOptions,
  ) => Promise<RebuildReadModelResult>;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly logger: Logger;
}

// `undefined` each in an app without a key hierarchy.
export interface Rekeying {
  readonly reseal: PersonalDataReseal | undefined;
  readonly rotation: KeyRotation | undefined;
}

export interface CreateRekeyingFunction {
  (args: CreateRekeyingArgs): Rekeying;
}

export const createRekeying: CreateRekeyingFunction = ({
  hierarchy,
  databaseKey,
  aggregates,
  written,
  wrapping,
  readModels,
  rebuild,
  recordAccess,
  config,
  clock,
  logger,
}) => {
  const reseal =
    hierarchy === null
      ? undefined
      : createPersonalDataReseal({
          storage: written,
          wrapping,
          tenantKeys: hierarchy.tenantKeys,
          databaseKey,
          aggregates,
          readModels: createResealReadModels({
            readModels: Object.values(readModels.byName),
            rebuild: (name, options) => rebuild(name, options),
            maxEvents: config.runtime.dispatcher.batchSize * REDACTION_REBUILD_BATCHES,
          }),
          batchSize: config.runtime.dispatcher.batchSize,
          clock,
          logger,
          recordAccess,
        });
  const rotation =
    hierarchy === null
      ? undefined
      : createKeyRotation({
          keys: written.personalKeys,
          indexKeys: written.indexKeys,
          checkpoints: written.checkpointStore,
          tenantKeys: hierarchy.tenantKeys,
          master: hierarchy.master,
          wrapping,
          reseal,
          clock,
          logger,
        });
  return { reseal, rotation };
};
