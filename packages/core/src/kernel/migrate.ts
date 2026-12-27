import { resolveConfig } from "../config/schema.ts";
import type { Config } from "../config/types.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { AppEnv } from "../register/index.ts";
import { lawsGiven } from "./laws/declared.ts";
import { withEncryptedFiles } from "./personal-data/encrypted-files.ts";
import { databasesOf, type SchemaStatus, schemaOf } from "./status.ts";
import { tenantIdOf } from "./tenant.ts";

export interface MigrateTablesArgs {
  readonly config: Config;
  /**
   * The environment the key wrapper and the tenant key store read, such as `process.env`: a
   * database file encrypted under the tenant's keys opens with them. Defaults to none.
   */
  readonly env?: AppEnv;
  /**
   * The tenant whose databases to migrate. Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * The privacy laws the app is under, as its `bounda.personal-data.ts` names them: each judges
   * where the configuration keeps every store, as the app's start does. Defaults to the GDPR alone,
   * as for an app without that file. Refused with `ConfigurationError` when it names none, a law
   * Bounda does not admit, or one twice.
   */
  readonly laws?: readonly PrivacyLaw[];
}

export interface MigrateTablesFunction {
  (args: MigrateTablesArgs): Promise<readonly SchemaStatus[]>;
}

/**
 * Brings Bounda's tables to the latest version of this release in every database the
 * configuration names, as an app starting there would, and resolves to the versions after, by
 * database: what `bounda migrate` runs before a deploy, so the instances that start find the
 * tables migrated. Each database migrates under its own lock, one after the other; one that
 * fails stops the rest. Rejects with `StorageSchemaTooNewError` for tables a newer release
 * migrated, writing nothing to that database. An adapter without tables, as `memory()`, has
 * nothing to migrate. A database file encrypted under the tenant's keys opens with them, and one
 * in the clear is encrypted first. Rejects with `ConfigurationError`, before anything is written,
 * for a configuration the app's start would refuse, a store kept where `laws` do not allow it
 * included.
 */
export const migrateTables: MigrateTablesFunction = ({ config, env = {}, tenant, laws }) =>
  withEncryptedFiles({
    config,
    ...(laws === undefined ? {} : { laws }),
    env,
    ...(tenant === undefined ? {} : { tenant }),
    work: async (keyed) => {
      const migrated: SchemaStatus[] = [];
      for (const database of databasesOf(
        resolveConfig(keyed, lawsGiven({ laws }), tenantIdOf(tenant)),
      )) {
        migrated.push(...schemaOf(database, await database.adapter.migrate(database.scopes)));
      }
      return migrated;
    },
  });
