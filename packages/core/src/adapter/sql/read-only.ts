import { ConfigurationError, ReadOnlyError } from "../../contracts/errors.ts";
import { runtimeText } from "../../kernel/shared/runtime-text.ts";
import type { SchemaVersion } from "../adapter.ts";
import type { SqlDatabase } from "./database.ts";
import { checkNotAhead } from "./migrations.ts";

const READS = /^\s*(?:select|with|pragma)\b/i;

export interface ReadOnlyDatabaseFunction {
  (db: SqlDatabase): SqlDatabase;
}

/**
 * `db`, refusing every write with `ReadOnlyError` before it reaches the engine, which refuses on
 * its own, or keeps nothing of, what gets past: a `WITH` that writes.
 */
export const readOnlyDatabase: ReadOnlyDatabaseFunction = (db) => {
  const refuse = async (): Promise<never> => {
    throw new ReadOnlyError("The database");
  };
  return {
    all: (sql, params) => (READS.test(sql) ? db.all(sql, params) : refuse()),
    run: refuse,
    write: refuse,
  };
};

export interface CheckSchemasCurrentFunction {
  (versions: readonly SchemaVersion[]): void;
}

/**
 * What opening to read does where opening to write migrates: refuses tables that are not as this
 * version of Bounda reads them.
 */
export const checkSchemasCurrent: CheckSchemasCurrentFunction = (versions) => {
  for (const schema of versions) {
    checkNotAhead(schema);
    const { scope, version, latest } = schema;
    if (version === latest) continue;
    throw runtimeText(
      new ConfigurationError(
        version === 0
          ? `The database has none of Bounda's "${scope}" tables, and it was opened only to be read, which creates none: check that the configuration names the database the app uses, and start the app there first if it never ran`
          : `The database's "${scope}" tables are in version ${version}, and this version of Bounda reads them in version ${latest}. It was opened only to be read, which migrates nothing: use the version of Bounda that is deployed, or deploy this one, or run bounda migrate`,
      ),
    );
  }
};

export interface ReadModelToReadFunction {
  (db: SqlDatabase, versions: readonly SchemaVersion[]): SqlDatabase;
}

/**
 * The database of a read model opened only to be read. One no app has created Bounda's tables in, as
 * that of a read model not deployed yet, reads as empty: its rows are refused as not as declared,
 * and the rest of the app opens. Judged once, as it opens: an app that creates them later is seen by
 * what opens after it.
 */
export const readModelToRead: ReadModelToReadFunction = (db, versions) => {
  if (versions.every(({ version }) => version === 0)) return { ...db, all: async () => [] };
  checkSchemasCurrent(versions);
  return db;
};

export interface NotAsDeclaredFunction {
  (readModel: string): ConfigurationError;
}

export const notAsDeclared: NotAsDeclaredFunction = (readModel) =>
  runtimeText(
    new ConfigurationError(
      `Read model "${readModel}": its table does not have the fields this code declares, and it was opened only to be read, which changes none. Run this with the code that is deployed, or deploy this code first`,
    ),
  );

export interface RowsAsDeclaredArgs {
  readonly readModel: string;
  readonly db: SqlDatabase;
  /**
   * What would bring the table to the fields declared; throws when only a rebuild would.
   */
  readonly statements: () => Promise<readonly string[]>;
}

export interface RowsAsDeclaredFunction {
  (args: RowsAsDeclaredArgs): SqlDatabase;
}

/**
 * The rows of a read model opened only to be read: each read is refused while its table is not
 * as the code declares it, as with a field added and not deployed yet. Opening it is not, so what
 * reads no row of it, such as the dead letters, goes on.
 */
export const rowsAsDeclared: RowsAsDeclaredFunction = ({ readModel, db, statements }) => {
  let declared: Promise<void> | undefined;
  const check = async (): Promise<void> => {
    const pending = await statements().catch((error: unknown) => {
      if (error instanceof ConfigurationError) return null;
      throw error;
    });
    if (pending?.length === 0) return;
    throw notAsDeclared(readModel);
  };
  return {
    ...db,
    all: async (sql, params) => {
      declared ??= check().catch((error: unknown) => {
        declared = undefined;
        throw error;
      });
      await declared;
      return db.all(sql, params);
    },
  };
};
