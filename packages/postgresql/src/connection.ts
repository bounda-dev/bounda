import { ConfigurationError } from "@bounda-dev/core";
import { quoteIdentifier, readOnlyDatabase } from "@bounda-dev/core/adapter/sql";
import postgres, { type Sql } from "postgres";
import { createPostgresqlDatabase, type PostgresqlDatabase } from "./database.ts";
import type { ResolvedPostgresqlOptions } from "./options.ts";

export interface PostgresqlPool {
  readonly sql: Sql;
  readonly db: PostgresqlDatabase;
}

export interface PostgresqlConnection {
  /**
   * The pool, once the server is known to resolve table names in the schema.
   */
  readonly ready: () => Promise<PostgresqlPool>;
  /**
   * The database of `ready`, for a store that connects only when it is first used.
   */
  readonly db: PostgresqlDatabase;
  readonly close: () => Promise<void>;
}

export interface ConnectPostgresqlFunction {
  (
    options: ResolvedPostgresqlOptions,
    opening?: { readonly reads?: boolean },
  ): PostgresqlConnection;
}

// How PostgreSQL (feature_not_supported) and what stands before it (protocol_violation) refuse a
// startup parameter.
const REFUSED_PARAMETER: ReadonlySet<string> = new Set(["0A000", "08P01"]);

// What a URL's query names wins over the driver's own settings, so its `options` leave the URL to
// be sent together with the schema's.
const withoutOptions = (url: string): { readonly url: string; readonly given: string | null } => {
  const [address = "", ...query] = url.split("?");
  const params = new URLSearchParams(query.join("?"));
  const given = params.get("options");
  if (given === null) return { url, given };
  params.delete("options");
  return { url: `${address}?${params}`, given };
};

/**
 * A pool whose tables are those of `schema`. Statements name their tables without it, so nothing
 * runs before the server has said where they land: some proxies drop the `search_path` parameter
 * in silence, and every schema would share the tables of the default one. There it is asked for in
 * `options`, second because other proxies refuse a connection that brings them.
 */
export const connectPostgresql: ConnectPostgresqlFunction = (
  { url, schema, isSchemaNamed, tablePrefix: _, maxConnections, ...parts },
  { reads = false } = {},
) => {
  // Refuses, before anything connects, a name `search_path` would read as another: one with capitals
  // is folded to lower case, which may be a schema that exists.
  quoteIdentifier(schema);
  const poolOf = (parameters: Readonly<Record<string, string>>, at = url): Sql => {
    const settings = {
      max: maxConnections,
      connection: parameters,
      onnotice: () => undefined,
    };
    return at === undefined ? postgres({ ...parts, ...settings }) : postgres(at, settings);
  };
  const poolWithOptions = (): Sql => {
    const path = `-c search_path=${schema}`;
    if (url === undefined) return poolOf({ options: path });
    const { url: at, given } = withoutOptions(url);
    return poolOf({ options: given === null ? path : `${given} ${path}` }, at);
  };
  const end = (sql: Sql): Promise<void> => sql.end({ timeout: 5 });

  const first = poolOf({ search_path: schema });
  const pools = new Set([first]);
  let closed = false;

  const refusal = (at: string | null, cause?: unknown): ConfigurationError =>
    new ConfigurationError(
      `The connection to PostgreSQL uses ${at === null ? "no schema" : `schema "${at}"`} instead of "${schema}": the server, or a connection pooler before it, ignores the schema a connection asks for, or the URL or the role names another. Bounda does not start, so that no table of "${schema}" lands elsewhere. Connect to the server directly and leave \`search_path\` out of the URL; if your tables are in another schema, name it in \`schema\``,
      cause === undefined ? undefined : { cause },
    );

  // The schema `sql` would use instead, or undefined when it is the one asked for. A schema still
  // to be created is none yet, and only the setting tells it was asked for.
  const elsewhere = async (sql: Sql): Promise<{ readonly at: string | null } | undefined> => {
    const [row] = await sql.unsafe<{ at: string | null; path: string }[]>(
      `SELECT current_schema() AS "at", current_setting('search_path') AS "path"`,
    );
    const at = row?.at ?? null;
    const asked = row?.path.split(",")[0]?.trim().replaceAll('"', "");
    const isOurs = at === schema || (at === null && asked === schema);
    return isOurs ? undefined : { at };
  };

  const settle = async (): Promise<Sql> => {
    const missed = await elsewhere(first);
    // A pool closed meanwhile answers for itself, and opens no other.
    if (missed === undefined || closed) return first;
    // An app that names no schema and is in another chose it by other means, and has its tables there.
    if (!isSchemaNamed && missed.at !== null) throw refusal(missed.at);
    const second = poolWithOptions();
    pools.add(second);
    try {
      const again = await elsewhere(second);
      if (again !== undefined) throw refusal(again.at);
    } catch (error) {
      pools.delete(second);
      await end(second);
      throw error instanceof postgres.PostgresError && REFUSED_PARAMETER.has(error.code)
        ? refusal(missed.at, error)
        : error;
    }
    pools.delete(first);
    await end(first);
    return second;
  };

  let settled: Promise<PostgresqlPool> | undefined;
  const ready = (): Promise<PostgresqlPool> => {
    settled ??= settle().then(
      (sql) => {
        const db = createPostgresqlDatabase(sql, { reads });
        return { sql, db: reads ? readOnlyDatabase(db) : db };
      },
      (error: unknown) => {
        settled = undefined;
        throw error;
      },
    );
    return settled;
  };

  return {
    ready,
    db: {
      run: async (statement, params) => (await ready()).db.run(statement, params),
      all: async (statement, params) => (await ready()).db.all(statement, params),
      write: async (work) => (await ready()).db.write(work),
    },
    close: async () => {
      closed = true;
      await Promise.all([...pools].map(end));
    },
  };
};
