import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ConfigurationError } from "@bounda-dev/core";
import {
  type Adapter,
  type BringsForgetLedger,
  type EncryptedFile,
  type FileKey,
  type FileKeyAccess,
  placementOf,
  runtimeText,
} from "@bounda-dev/core/adapter";
import {
  DEFAULT_TABLE_PREFIX,
  quoteIdentifier,
  storageTableNameFor,
} from "@bounda-dev/core/adapter/sql";
import { createSqliteAdapter, SQLITE_BUSY_TIMEOUT_MS } from "@bounda-dev/core/adapter/sqlite";
import { type Client, createClient } from "@libsql/client";
import { closeConnectionsOnce } from "./close-once.ts";
import { openLibsqlCopy } from "./copy.ts";
import { createSqliteDatabase, type LibsqlConnection } from "./database.ts";
import { fileEncryptionOf, openFileToRead, prepareFile } from "./encryption.ts";
import { resolveSqliteOptions, type SqliteOptions } from "./options.ts";
import { pathOf, settleAtExit } from "./settle.ts";

/**
 * The adapter `sqlite(...)` returns: what `bounda.config.ts` holds under `storage` or
 * `readModels`.
 */
export type SqliteAdapter = Adapter<"sqlite", SqliteOptions>;

export interface SqliteFunction {
  // In memory, the database brings its forget ledger, as it brings its keys.
  (options: SqliteOptions & { readonly memory: true }): SqliteAdapter & BringsForgetLedger;
  (options: SqliteOptions): SqliteAdapter;
}

interface Connection extends LibsqlConnection {
  readonly client: Client;
  // Once it is closed, the process has nothing of it to settle as it exits.
  readonly forgetExit: () => void;
  uses: number;
}

// The file an adapter opened through the tenant's keys, and the encryption it still awaits.
interface Keyed {
  readonly path: string;
  readonly keys: FileKeyAccess;
  readonly under: FileKey | null;
  readonly inForce: FileKey;
  /**
   * The connection the file was opened on, which the adapter takes as its first.
   */
  readonly client: Client;
}

// The adapter over the database `options` name, opened under `encryptionKey` when given, and
// through the tenant's keys when `keyed` says so.
const libsqlAdapter = (
  options: SqliteOptions,
  opening: string | undefined,
  keyed: Keyed | null = null,
  reads = false,
): SqliteAdapter => {
  const opens: { key: string | undefined } = { key: opening };
  let handed: Client | null = keyed?.client ?? null;
  const { url, authToken, tablePrefix, medium } = resolveSqliteOptions(options);
  if (medium !== "remote") closeConnectionsOnce();
  let connection: Connection | null = null;

  // The path of the file `options` name, while there is none there.
  const missing = (): string | null => {
    const path = medium === "file" ? pathOf(url) : null;
    return path === null || existsSync(path) ? null : path;
  };
  const open = (): Connection => {
    if (connection === null) {
      if (!reads && "path" in options) mkdirSync(dirname(options.path), { recursive: true });
      // Opening a file that is not there creates it: one to be read is read as an empty database.
      const unmade = reads && missing() !== null;
      const client =
        handed ??
        createClient({
          url: unmade ? ":memory:" : url,
          ...(authToken === undefined ? {} : { authToken }),
          ...(medium === "file" ? { timeout: SQLITE_BUSY_TIMEOUT_MS } : {}),
          ...(opens.key === undefined || unmade ? {} : { encryptionKey: opens.key }),
        });
      handed = null;
      const opened = createSqliteDatabase(client, {
        local: medium !== "remote",
        wal: medium === "file" && !reads,
        reads,
      });
      const forgetExit =
        medium === "file" && !reads ? settleAtExit({ client, url, opens }) : () => undefined;
      connection = { ...opened, client, forgetExit, uses: 0 };
    }
    connection.uses += 1;
    return connection;
  };

  // The client closes once what it runs has settled, unless it was handed out again meanwhile.
  const release = async (): Promise<void> => {
    const releasing = connection;
    if (releasing === null) return;
    releasing.uses -= 1;
    if (releasing.uses > 0) return;
    await releasing.settled();
    await releasing.settleWal();
    if (releasing.uses > 0 || connection !== releasing) return;
    releasing.client.close();
    releasing.forgetExit();
    connection = null;
  };

  return createSqliteAdapter({
    name: "sqlite",
    options,
    placement: placementOf(options),
    tablePrefix,
    acquire: () => {
      const { db, raw } = open();
      return { db, raw };
    },
    release,
    reads,
    refuseMissing: () => {
      const path = missing();
      if (path === null) return;
      throw runtimeText(
        new ConfigurationError(
          `There is no database file at ${path}, and it was to be opened only to be read, which creates none: check that the configuration names the file the app uses, and start the app there first if it never ran`,
        ),
      );
    },
    // A database in memory is this adapter's alone: it is read through its own connection.
    ...(medium === "memory"
      ? {}
      : { readOnly: () => libsqlAdapter(options, opens.key, null, true) }),
    ephemeral: medium === "memory",
    ...("path" in options && options.encrypt !== false && keyed === null
      ? { encryptedFile: encryptedFileAt(options, reads) }
      : {}),
    // A copy of a file the tenant's keys encrypt is under the key in force when it was taken.
    ...(medium === "file"
      ? {
          openCopy: async (copy: string) =>
            openLibsqlCopy({
              copy,
              // A file in the clear has no key; one under the tenant's keys was opened under the key
              // in force, and a copy may be under an earlier one, or from before it was encrypted.
              keys:
                keyed === null
                  ? [null]
                  : [
                      keyed.inForce.key,
                      ...(await keyed.keys.previous()).map(({ key }) => key),
                      null,
                    ],
            }),
        }
      : {}),
    ...(keyed === null
      ? {}
      : {
          fileEncryption: fileEncryptionOf({
            path: keyed.path,
            database: databaseOf(keyed.path),
            keys: keyed.keys,
            under: keyed.under,
            inForce: keyed.inForce,
            // Through the adapter's own connection, the one left on the file once the app runs.
            alone: async (task) => {
              const { client, alone } = open();
              try {
                return await alone(() => task(client));
              } finally {
                await release();
              }
            },
            encrypted: (key) => {
              opens.key = key;
            },
          }),
        }),
  });
};

// The name the tenant's record keeps a file's keys under: its path as given, with `/`.
const databaseOf = (path: string): string => path.replaceAll("\\", "/");

const tenancyOf = ({ tablePrefix = DEFAULT_TABLE_PREFIX }: SqliteOptions): string =>
  quoteIdentifier(storageTableNameFor({ prefix: tablePrefix, table: "tenancy" }));

// A tenant whose file keys are gone: the file opens no more, and the app runs on nothing.
const overNothing = ({ tablePrefix }: SqliteOptions): SqliteAdapter =>
  libsqlAdapter({ memory: true, ...(tablePrefix === undefined ? {} : { tablePrefix }) }, undefined);

const encryptedFileAt = (
  options: SqliteOptions & { readonly path: string },
  reads: boolean,
): EncryptedFile => ({
  database: databaseOf(options.path),
  open: async ({ keys, logger }) => {
    if (reads) {
      const { path } = options;
      const file = await openFileToRead({ path, keys, tenancy: tenancyOf(options) });
      if ("gone" in file) return overNothing(options);
      if ("missing" in file) return libsqlAdapter(options, undefined, null, true);
      return libsqlAdapter(options, file.under?.key, { path, keys, ...file }, true);
    }
    mkdirSync(dirname(options.path), { recursive: true });
    const prepared = await prepareFile({
      path: options.path,
      keys,
      logger,
      tenancy: tenancyOf(options),
    });
    if ("gone" in prepared) return overNothing(options);
    return libsqlAdapter(options, prepared.under?.key, {
      path: options.path,
      keys,
      under: prepared.under,
      inForce: prepared.inForce,
      client: prepared.client,
    });
  },
});

/**
 * SQLite storage through libSQL: a local file (`{ path }`, its directory is created), memory
 * (`{ memory: true }`) or a libSQL server such as Turso (`{ url, authToken }`). Storage and read
 * models opened from the same adapter share one connection, closed when the last of them closes.
 * A file is kept in WAL mode, and a statement on it waits a few seconds for another process's
 * write before failing. In an app with a key wrapper and a tenant key store, a file is encrypted
 * under a key of its tenant's own unless `encrypt: false`: one in the clear is encrypted when the
 * app starts with the file to itself, and from then on only the app, or a tool that reads the
 * tenant's keys as `withEncryptedFiles` does, opens it.
 */
export const sqlite: SqliteFunction = (options: SqliteOptions) =>
  // Typed by the overloads: in memory, `createSqliteAdapter` gives it the ledger they say.
  libsqlAdapter(options, undefined) as SqliteAdapter & BringsForgetLedger;

export type { SqliteOptions } from "./options.ts";
