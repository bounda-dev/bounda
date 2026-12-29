import type { AppDataLocationOptions } from "@bounda-dev/core/adapter";
import { DEFAULT_TABLE_PREFIX } from "@bounda-dev/core/adapter/sql";

export type PostgresqlLocation =
  | { readonly url: string }
  | {
      readonly host: string;
      readonly port?: number;
      readonly database: string;
      readonly user: string;
      readonly password?: string;
      readonly ssl?: boolean;
    };

/**
 * Options of `postgresql(...)`: where the server is, the jurisdiction it keeps its data in, and
 * where and how Bounda keeps its tables.
 */
export type PostgresqlOptions = PostgresqlLocation &
  AppDataLocationOptions & {
    /**
     * Holds every Bounda table, and is created when missing. Defaults to `public`.
     */
    readonly schema?: string;
    /**
     * Put in front of every table name. Defaults to `bounda_`.
     */
    readonly tablePrefix?: string;
    /**
     * The size of the pool. Defaults to 10.
     */
    readonly maxConnections?: number;
  };

export interface ResolvedPostgresqlOptions {
  readonly url?: string;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly ssl?: boolean;
  readonly schema: string;
  readonly isSchemaNamed: boolean;
  readonly tablePrefix: string;
  readonly maxConnections: number;
}

export interface ResolvePostgresqlOptionsFunction {
  (options: PostgresqlOptions): ResolvedPostgresqlOptions;
}

const DEFAULT_SCHEMA: string = "public";
const DEFAULT_MAX_CONNECTIONS: number = 10;

export const resolvePostgresqlOptions: ResolvePostgresqlOptionsFunction = (options) => {
  const common = {
    schema: options.schema ?? DEFAULT_SCHEMA,
    isSchemaNamed: options.schema !== undefined,
    tablePrefix: options.tablePrefix ?? DEFAULT_TABLE_PREFIX,
    maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
  };
  if ("url" in options) return { url: options.url, ...common };
  return {
    host: options.host,
    database: options.database,
    user: options.user,
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.password === undefined ? {} : { password: options.password }),
    ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
    ...common,
  };
};
