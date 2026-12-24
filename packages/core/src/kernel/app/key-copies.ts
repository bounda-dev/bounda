import type { ResolvedConfig } from "../../config/types.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AppEnv } from "../../register/index.ts";
import type { RemoveKeyCopiesOptions } from "../app.ts";
import type { Law } from "../laws/law.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import {
  type AppProject,
  type RemovedStaleTenantKeys,
  removeKeyCopiesOf,
} from "../personal-data/tenant-key-stores.ts";

export interface CreateKeyCopiesArgs {
  readonly project: AppProject | undefined;
  readonly laws: readonly Law[];
  // As resolved before the tenant's keys opened its files.
  readonly config: ResolvedConfig;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly recordAccess: RecordAccess;
  readonly logger: Logger;
}

export interface KeyCopies {
  copiesRemoved(recorded: boolean, despiteForgetting?: boolean): Promise<RemovedStaleTenantKeys>;
  removeKeyCopies(options?: RemoveKeyCopiesOptions): Promise<RemovedStaleTenantKeys>;
}

export interface CreateKeyCopiesFunction {
  (args: CreateKeyCopiesArgs): KeyCopies;
}

export const createKeyCopies: CreateKeyCopiesFunction = ({
  project,
  laws,
  config: unkeyed,
  env,
  tenant: tenantId,
  recordAccess,
  logger,
}) => {
  // The tenant's app is the one writer of its record wherever a copy of it is: one removal at a
  // time.
  let removing: Promise<unknown> = Promise.resolve();
  // Recorded copy by copy, unless a forgetting counts them in its own record.
  const copiesRemoved = (
    recorded: boolean,
    despiteForgetting?: boolean,
  ): Promise<RemovedStaleTenantKeys> => {
    const removal = removing.then(async () => {
      const keyCopies = await removeKeyCopiesOf({
        project,
        laws,
        config: unkeyed,
        env,
        tenant: tenantId,
        recordAccess: recorded ? recordAccess : null,
        despiteForgetting,
      });
      if (keyCopies.refused.length + keyCopies.unreached.length > 0) {
        logger.error("copies of the tenant's key left", {
          tenant: tenantId,
          refused: keyCopies.refused.length,
          unreached: keyCopies.unreached.length,
        });
      }
      return keyCopies;
    });
    // Never rejects: what fails is in the result, and the logger swallows its own failures.
    removing = removal;
    return removal;
  };
  const removeKeyCopies = (options?: RemoveKeyCopiesOptions): Promise<RemovedStaleTenantKeys> =>
    copiesRemoved(true, options?.despiteForgetting === true);
  return { copiesRemoved, removeKeyCopies };
};
