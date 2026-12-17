import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { marksPersonalFields } from "../personal-data/marks.ts";
import type { RetentionDueFunction } from "../personal-data/reconciliation.ts";
import {
  appRetentionDue,
  createRetentionSweep,
  type RetentionSweep,
  retains,
} from "../personal-data/retention.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";

export interface CreateRetentionArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly written: GuardedStorage;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly intentions: ForgetIntentions;
  readonly wrapping: Pick<PersonalKeyWrapping, "drop">;
  readonly recordAccess: RecordAccess;
  readonly declarationCurrent: () => Promise<void>;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface Retention {
  // Whether a category's retention counts from each person's last activity.
  readonly recordsActivity: boolean;
  readonly retention: RetentionSweep | undefined;
  readonly retentionDue: RetentionDueFunction;
}

export interface CreateRetentionFunction {
  (args: CreateRetentionArgs): Retention;
}

export const createRetention: CreateRetentionFunction = ({
  aggregates,
  processes: processDefinitions,
  written,
  categories: personalCategories,
  recipients,
  intentions,
  wrapping,
  recordAccess,
  declarationCurrent,
  config,
  ids,
  clock,
  logger,
}) => {
  // Without a retention the sweep still ends what a forgetting kept that no erasure exemption
  // keeps any more, which only an app that marks personal fields can hold.
  const recordsActivity = retains(personalCategories);
  const retention =
    recordsActivity || marksPersonalFields({ aggregates, processes: processDefinitions })
      ? createRetentionSweep({
          storage: written,
          intentions,
          categories: personalCategories,
          recipients,
          ids,
          clock,
          logger,
          concurrencyRetries: config.runtime.commands.concurrencyRetries,
          batchSize: config.runtime.dispatcher.batchSize,
          forgotten: wrapping.drop,
          recordAccess,
          declarationCurrent,
        })
      : undefined;
  const retentionDue = appRetentionDue({
    categories: personalCategories,
    batchSize: config.runtime.dispatcher.batchSize,
    checkpoints: written.checkpointStore,
  });
  return { recordsActivity, retention, retentionDue };
};
