import { ConfigurationError } from "@bounda-dev/core";
import type { SchemaScopeName, SchemaVersion } from "@bounda-dev/core/adapter";
import {
  acceptedDeclarationTableStatement,
  eventMarksTableStatement,
  eventTypesTableStatement,
  fillEventTypesStatement,
  fillNamedCategoriesStatements,
  fillOpenedEventTypesStatement,
  fillPersonalCategoriesStatement,
  forgetLedgerActorStatement,
  forgetLedgerAppliedAgainStatement,
  forgetLedgerCategoriesStatement,
  forgetLedgerCommittedStatement,
  forgetLedgerDefaultTenantStatements,
  forgetLedgerDisclosureStatement,
  forgetLedgerFenceStatement,
  forgetLedgerFenceTableFor,
  forgetLedgerLandedStatements,
  forgetLedgerLatestSchema,
  forgetLedgerMarksStatement,
  forgetLedgerMarkTimeStatement,
  forgetLedgerPersonIndexStatement,
  forgetLedgerReachedStatement,
  forgetLedgerReasonStatements,
  forgetLedgerRedactionStatement,
  forgetLedgerRestrictionStatement,
  forgetLedgerStatements,
  forgottenRecipientsTableStatement,
  indexKeysTableStatement,
  instancesOfEarlierLetters,
  lineageNamesTableStatement,
  type MigrateSchemasArgs,
  markRetiredKeys,
  migrateSchemas,
  openedColumn,
  personalCategoriesTableStatement,
  postgresqlDialect,
  quoteIdentifier,
  readSchemaVersions,
  recipientTablesStatements,
  replaySchemas,
  resolvedAtOfEarlierLetters,
  SCHEMA_SCOPES,
  type SchemaScope,
  type SqlExecutor,
  type SqlTransaction,
  safeguardTransfers,
  schemaMigrationsTableFor,
  supersededKeysTableStatements,
  tenancyTableStatement,
  tenantFenceTableStatement,
  tenantFenceTokenStatement,
  tenantKeysTableStatement,
} from "@bounda-dev/core/adapter/sql";
import type { PostgresqlDatabase } from "./database.ts";
import {
  checkpointTableStatement,
  inSchema,
  latestStorageTablesStatements,
  personalKeysCategoryIndexStatements,
  readPersonsIndexStatement,
  restrictedPersonsTableStatements,
  restrictionStatements,
  type StorageTables,
  scanIndexStatements,
  statePersonIndexStatement,
  storageSchemaStatements,
  subscriberFailuresTableStatement,
} from "./schema.ts";

type StorageTable = Exclude<
  keyof StorageTables,
  "forgetLedger" | "appendLockKey" | "checkpointsLockKey" | "channel"
>;

interface AddedColumn {
  readonly table: StorageTable;
  readonly column: string;
  readonly definition: string;
}

// Every column a table gained after Bounda 0.2.0 created it, the oldest version whose tables the
// first migration takes in.
// The columns migration 9 adds: when a scheduled command was scheduled, and the person a process
// letter's instance state names. Rows stored before hold neither.
const NINTH_COLUMNS: readonly AddedColumn[] = [
  { table: "scheduledCommands", column: "scheduled_at", definition: "text" },
  { table: "deadLetters", column: "state_person", definition: "text" },
];

// The columns migration 11 adds: whom else the work behind a dead letter or a subscriber failure
// read data of. Rows stored before name nobody there.
const ELEVENTH_COLUMNS: readonly AddedColumn[] = [
  { table: "deadLetters", column: "read_persons", definition: "jsonb NOT NULL DEFAULT '[]'" },
  { table: "subscriberFailures", column: "read_persons", definition: "text NOT NULL DEFAULT '[]'" },
];

const ADDED_COLUMNS: readonly AddedColumn[] = [
  { table: "events", column: "person", definition: "text" },
  { table: "deadLetters", column: "person", definition: "text" },
  { table: "deadLetters", column: "error_name", definition: "text NOT NULL DEFAULT ''" },
  { table: "deadLetters", column: "error_code", definition: "text" },
  { table: "deadLetters", column: "resolved_at", definition: "text" },
  { table: "deadLetters", column: "persons", definition: "jsonb NOT NULL DEFAULT '[]'" },
  { table: "scheduledCommands", column: "persons", definition: "jsonb NOT NULL DEFAULT '[]'" },
  { table: "personalKeys", column: "kid", definition: "text" },
  { table: "personalKeys", column: "held_until", definition: "text" },
  { table: "personalKeys", column: "attempts", definition: "integer NOT NULL DEFAULT 0" },
  { table: "persons", column: "restricted_since", definition: "text" },
  { table: "persons", column: "position", definition: "bigint NOT NULL DEFAULT 0" },
  { table: "persons", column: "last_active_at", definition: "text" },
  { table: "persons", column: "forgotten_at", definition: "text" },
  { table: "persons", column: "held_until", definition: "text" },
  { table: "persons", column: "attempts", definition: "integer NOT NULL DEFAULT 0" },
  ...NINTH_COLUMNS,
  ...ELEVENTH_COLUMNS,
];

// Rows written before errors were named. A letter kept its text unencoded: it is named after the
// first line of its stack, `Error` without one, and its text encoded as `encodeErrorText` does.
// System events carried the text, which may quote a person, where they now name the error, and
// claims kept it in the clear as their last error.
const unquotedErrorsStatements = (tables: StorageTables): readonly string[] => [
  `UPDATE ${tables.deadLetters} SET "error_name" = coalesce(substring(split_part(coalesce("error_stack", ''), E'\\n', 1) from '^([A-Za-z_$][A-Za-z0-9_$]*)(?::|\\r?$)'), 'Error'), "error_message" = to_jsonb("error_message")::text, "error_stack" = to_jsonb("error_stack")::text`,
  // A table created now has no default there: every letter names its error.
  `ALTER TABLE ${tables.deadLetters} ALTER COLUMN "error_name" DROP DEFAULT`,
  `UPDATE ${tables.events} AS "failed" SET "payload" = ("payload" - 'error') || jsonb_build_object('errorName', coalesce((SELECT "error_name" FROM ${tables.deadLetters} WHERE "id" = "failed"."payload"->>'letterId'), 'Error')) WHERE "type" = 'ProcessFailed' AND starts_with("aggregate_type", 'process:') AND "payload"->'error' IS NOT NULL`,
  `UPDATE ${tables.events} SET "payload" = ("payload" - 'error') || '{"errorName":"Error"}'::jsonb WHERE "type" = 'ScheduledCommandFailed' AND ("metadata"->>'system')::boolean IS TRUE AND "payload"->'error' IS NOT NULL`,
  `UPDATE ${tables.inbox} SET "last_error" = NULL WHERE "last_error" IS NOT NULL`,
  `UPDATE ${tables.scheduledCommands} SET "last_error" = NULL WHERE "last_error" IS NOT NULL`,
];

// A forgetting recorded before it named its person and its reason, which could only be a request.
const earlierForgettingsStatements = (tables: StorageTables): readonly string[] => [
  `UPDATE ${tables.events} SET "person" = "aggregate_id" WHERE "aggregate_type" = 'bounda' AND "type" = 'PersonalDataForgotten' AND "person" IS NULL`,
  `UPDATE ${tables.events} SET "payload" = "payload" || '{"reason":"requested"}'::jsonb WHERE "aggregate_type" = 'bounda' AND "type" = 'PersonalDataForgotten' AND "payload"->'reason' IS NULL`,
];

const columnsOf = async (
  tx: SqlExecutor,
  schema: string,
  table: string,
): Promise<ReadonlySet<string>> =>
  new Set(
    (
      await tx.all(
        `SELECT "column_name" FROM information_schema.columns WHERE "table_schema" = $1 AND "table_name" = $2`,
        [schema, table.slice(1, -1)],
      )
    ).map((column) => String(column.column_name)),
  );

/**
 * The first migration: creates the storage tables, or takes in those an unversioned schema holds,
 * created by any version from 0.2.0 on, with the columns they lack and what those columns would
 * have held.
 */
const adoptStorageTables = async (
  tx: SqlTransaction,
  schema: string,
  tables: StorageTables,
): Promise<void> => {
  if ((await columnsOf(tx, schema, tables.inbox)).has("subscriber")) {
    throw new ConfigurationError(
      `The Bounda tables of schema "${schema}" were created by a version before 0.2.0, which already had to be created again from 0.2.0 on; create them again`,
    );
  }
  const added = new Set<AddedColumn>();
  for (const name of new Set(ADDED_COLUMNS.map(({ table }) => table))) {
    const existing = await columnsOf(tx, schema, tables[name]);
    if (existing.size === 0) continue;
    for (const column of ADDED_COLUMNS) {
      if (column.table !== name || existing.has(column.column)) continue;
      await tx.run(
        `ALTER TABLE ${tables[name]} ADD COLUMN "${column.column}" ${column.definition}`,
        [],
      );
      added.add(column);
    }
  }
  const gained = (table: StorageTable, name: string): boolean =>
    [...added].some(({ table: of, column }) => of === table && column === name);
  if (gained("deadLetters", "error_name")) {
    for (const statement of unquotedErrorsStatements(tables)) await tx.run(statement, []);
  }
  if (gained("deadLetters", "resolved_at")) {
    await tx.run(resolvedAtOfEarlierLetters(tables.deadLetters), []);
  }
  if ((await columnsOf(tx, schema, tables.events)).size > 0) {
    for (const statement of earlierForgettingsStatements(tables)) await tx.run(statement, []);
  }
  // Superseded by the listing index.
  await tx.run(
    `DROP INDEX IF EXISTS ${quoteIdentifier(`${tables.deadLetters.slice(1, -1)}_status_idx`)}`,
    [],
  );
  for (const statement of storageSchemaStatements(tables)) await tx.run(statement, []);
};

/**
 * The third migration: a key per person and category instead of one per person, each named by
 * its fingerprint, with the person's last activity on it and whether a forgetting kept it under a
 * legal obligation. Every key there was is the person's key in the default category, last active
 * when the person was, unless they were forgotten after that, when the key came later. Every
 * forgetting recorded before forgot the person as a whole, in the default category.
 */
const adoptCategories = async (
  tx: SqlTransaction,
  schema: string,
  tables: StorageTables,
): Promise<void> => {
  const keys = tables.personalKeys;
  const forgettings = `UPDATE ${tables.events} SET "payload" = "payload" || '{"categories":["default"],"retained":[],"whole":true}'::jsonb WHERE "aggregate_type" = 'bounda' AND "type" = 'PersonalDataForgotten' AND "payload"->'categories' IS NULL`;
  // A schema migrated before, whose versions were lost, has the keys as this leaves them.
  if ((await columnsOf(tx, schema, keys)).has("category")) {
    await tx.run(forgettings, []);
    return;
  }
  // The primary key on the person alone, under whatever name the schema gave it.
  const primaries = await tx.all(
    `SELECT "constraint_name" FROM information_schema.table_constraints WHERE "table_schema" = $1 AND "table_name" = $2 AND "constraint_type" = 'PRIMARY KEY'`,
    [schema, keys.slice(1, -1)],
  );
  const statements = [
    `ALTER TABLE ${keys} ADD COLUMN "category" text NOT NULL DEFAULT 'default', ADD COLUMN "last_active_at" text, ADD COLUMN "retained_since" text, ADD COLUMN "forget_held_until" text, ADD COLUMN "forget_attempts" integer NOT NULL DEFAULT 0`,
    `ALTER TABLE ${keys} ALTER COLUMN "category" DROP DEFAULT`,
    ...primaries.map(
      ({ constraint_name: name }) =>
        `ALTER TABLE ${keys} DROP CONSTRAINT ${quoteIdentifier(String(name))}`,
    ),
    `ALTER TABLE ${keys} ADD PRIMARY KEY ("person", "fingerprint")`,
    `UPDATE ${keys} AS "k" SET "last_active_at" = "p"."last_active_at" FROM ${tables.persons} AS "p" WHERE "p"."person" = "k"."person" AND "p"."forgotten_at" IS NULL`,
    ...personalKeysCategoryIndexStatements(tables),
    forgettings,
  ];
  for (const statement of statements) await tx.run(statement, []);
};

/**
 * The fourteenth migration: disclosures and the counts of forgotten persons keep the transfer each
 * rested on, in place of the safeguard alone. Dropping the safeguard drops the counts' primary key,
 * which takes the transfer in its place.
 */
const keepTransfers = async (
  tx: SqlTransaction,
  schema: string,
  tables: StorageTables,
): Promise<void> => {
  const kept = [
    { table: tables.disclosures, none: null, key: null },
    {
      table: tables.forgottenRecipients,
      none: "",
      key: `"port", "recipient", "kind", "country", "transfer", "status", "category"`,
    },
  ] as const;
  for (const { table, none, key } of kept) {
    // A table created by this version's sixth or thirteenth migration holds the transfer already.
    if (!(await columnsOf(tx, schema, table)).has("safeguard")) continue;
    const transfers = await safeguardTransfers(tx, table, none);
    const statements =
      none === null
        ? [`ALTER TABLE ${table} ADD COLUMN "transfer" text`]
        : [
            `ALTER TABLE ${table} ADD COLUMN "transfer" text NOT NULL DEFAULT ''`,
            `ALTER TABLE ${table} ALTER COLUMN "transfer" DROP DEFAULT`,
          ];
    for (const statement of statements) await tx.run(statement, []);
    for (const { country, safeguard, text } of transfers) {
      await tx.run(
        `UPDATE ${table} SET "transfer" = $1 WHERE "country" = $2 AND "safeguard" = $3`,
        [text, country, safeguard],
      );
    }
    await tx.run(`ALTER TABLE ${table} DROP COLUMN "safeguard"`, []);
    if (key !== null) await tx.run(`ALTER TABLE ${table} ADD PRIMARY KEY (${key})`, []);
  }
};

/**
 * The fifteenth migration: a disclosure is told apart by the recipient's identity and the transfer
 * too, so a later one under another keeps a row of its own. Its primary key takes them in, and no
 * transfer is `''` there, where it was `NULL`.
 */
const keyDisclosuresByTransfer = async (
  tx: SqlTransaction,
  schema: string,
  { disclosures }: StorageTables,
): Promise<void> => {
  const table = disclosures.slice(1, -1);
  const nullable = await tx.all(
    `SELECT "is_nullable" FROM information_schema.columns WHERE "table_schema" = $1 AND "table_name" = $2 AND "column_name" = 'transfer' AND "is_nullable" = 'YES'`,
    [schema, table],
  );
  // A table this version created is keyed so already.
  if (nullable.length === 0) return;
  const primary = await tx.all(
    `SELECT "constraint_name" FROM information_schema.table_constraints WHERE "table_schema" = $1 AND "table_name" = $2 AND "constraint_type" = 'PRIMARY KEY'`,
    [schema, table],
  );
  // The primary key makes the transfer NOT NULL.
  const statements = [
    `UPDATE ${disclosures} SET "transfer" = '' WHERE "transfer" IS NULL`,
    ...primary.map(
      ({ constraint_name }) =>
        `ALTER TABLE ${disclosures} DROP CONSTRAINT ${quoteIdentifier(String(constraint_name))}`,
    ),
    `ALTER TABLE ${disclosures} ADD PRIMARY KEY ("person", "port", "recipient", "kind", "country", "transfer", "category")`,
  ];
  for (const statement of statements) await tx.run(statement, []);
};

// The twentieth migration: a restriction is told apart by the change that made it too, empty for
// those made before.
const keyRestrictionsByChange = async (
  tx: SqlTransaction,
  schema: string,
  { restrictions }: StorageTables,
): Promise<void> => {
  const table = restrictions.slice(1, -1);
  const keyed = await tx.all(
    `SELECT 1 FROM information_schema.columns WHERE "table_schema" = $1 AND "table_name" = $2 AND "column_name" = 'by'`,
    [schema, table],
  );
  // A table this version created is keyed so already.
  if (keyed.length > 0) return;
  const primary = await tx.all(
    `SELECT "constraint_name" FROM information_schema.table_constraints WHERE "table_schema" = $1 AND "table_name" = $2 AND "constraint_type" = 'PRIMARY KEY'`,
    [schema, table],
  );
  const statements = [
    `ALTER TABLE ${restrictions} ADD COLUMN "by" text NOT NULL DEFAULT ''`,
    `ALTER TABLE ${restrictions} ALTER COLUMN "by" DROP DEFAULT`,
    ...primary.map(
      ({ constraint_name }) =>
        `ALTER TABLE ${restrictions} DROP CONSTRAINT ${quoteIdentifier(String(constraint_name))}`,
    ),
    `ALTER TABLE ${restrictions} ADD PRIMARY KEY ("person", "ground", "category", "by")`,
  ];
  for (const statement of statements) await tx.run(statement, []);
};

/**
 * The sixteenth migration: the catalogues of event types and of personal categories, filled with
 * every kind of event and every category of key the store already holds.
 */
const catalogue = async (tx: SqlTransaction, tables: StorageTables): Promise<void> => {
  await tx.run(
    eventTypesTableStatement({ dialect: postgresqlDialect, table: tables.eventTypes }),
    [],
  );
  await tx.run(
    fillEventTypesStatement({
      table: tables.eventTypes,
      events: tables.events,
      schemaVersion: `("metadata"->>'schemaVersion')::integer`,
    }),
    [],
  );
  await tx.run(
    personalCategoriesTableStatement({
      dialect: postgresqlDialect,
      table: tables.personalCategories,
    }),
    [],
  );
  await tx.run(
    fillPersonalCategoriesStatement({
      table: tables.personalCategories,
      keys: tables.personalKeys,
    }),
    [],
  );
};

/**
 * The seventeenth migration: the catalogue says which kinds of event opened a stream, from the
 * events that opened one the store holds; the marks event types had get their table, which only an
 * app that starts can fill, since only it knows them; each process letter names the instance it
 * failed in, from the `ProcessFailed` that names the letter; and the catalogue of personal
 * categories names every category a write the store holds, or a forget ledger in the same database,
 * names without a key, as such writes record theirs now.
 */
const keepOpeningsMarksAndInstances = async (
  tx: SqlTransaction,
  schema: string,
  tables: StorageTables,
): Promise<void> => {
  if (!(await columnsOf(tx, schema, tables.eventTypes)).has("opened")) {
    await tx.run(
      `ALTER TABLE ${tables.eventTypes} ADD COLUMN ${openedColumn(postgresqlDialect)}`,
      [],
    );
  }
  await tx.run(
    fillOpenedEventTypesStatement({
      dialect: postgresqlDialect,
      table: tables.eventTypes,
      events: tables.events,
      schemaVersion: `("metadata"->>'schemaVersion')::integer`,
    }),
    [],
  );
  await tx.run(
    eventMarksTableStatement({ dialect: postgresqlDialect, table: tables.eventMarks }),
    [],
  );
  if (!(await columnsOf(tx, schema, tables.deadLetters)).has("instance_id")) {
    await tx.run(`ALTER TABLE ${tables.deadLetters} ADD COLUMN "instance_id" text`, []);
  }
  await tx.run(
    instancesOfEarlierLetters({
      deadLetters: tables.deadLetters,
      events: tables.events,
      letterId: `"payload"->>'letterId'`,
    }),
    [],
  );
  for (const statement of fillNamedCategoriesStatements({
    dialect: postgresqlDialect,
    table: tables.personalCategories,
    events: tables.events,
    restrictions: tables.restrictions,
    disclosures: tables.disclosures,
    recipients: tables.recipients,
    forgottenRecipients: tables.forgottenRecipients,
    forgetLedger: {
      table: tables.forgetLedger,
      columns: await columnsOf(tx, schema, tables.forgetLedger),
    },
  })) {
    await tx.run(statement, []);
  }
};

export interface PostgresqlStorageScopeArgs {
  readonly schema: string;
  readonly tables: StorageTables;
}

export interface PostgresqlStorageScopeFunction {
  (args: PostgresqlStorageScopeArgs): SchemaScope;
}

export const postgresqlStorageScope: PostgresqlStorageScopeFunction = ({ schema, tables }) => ({
  scope: SCHEMA_SCOPES.storage,
  latest: {
    tables: [
      tables.events,
      tables.inbox,
      tables.deadLetters,
      tables.scheduledCommands,
      tables.idempotencyKeys,
      tables.personalKeys,
      tables.persons,
      tables.snapshots,
      tables.subscriberFailures,
      tables.restrictions,
      tables.indexKeys,
      tables.disclosures,
      tables.recipients,
      tables.forgottenRecipients,
      tables.tenancy,
      tables.supersededKeys,
      tables.eventTypes,
      tables.personalCategories,
      tables.eventMarks,
      tables.lineageNames,
      tables.acceptedDeclaration,
    ],
    statements: [
      ...latestStorageTablesStatements(tables),
      indexKeysTableStatement(tables.indexKeys),
      ...recipientTablesStatements(tables),
      forgottenRecipientsTableStatement(tables.forgottenRecipients),
      tenancyTableStatement(tables.tenancy),
      ...supersededKeysTableStatements(tables.supersededKeys),
      eventTypesTableStatement({ dialect: postgresqlDialect, table: tables.eventTypes }),
      personalCategoriesTableStatement({
        dialect: postgresqlDialect,
        table: tables.personalCategories,
      }),
      eventMarksTableStatement({ dialect: postgresqlDialect, table: tables.eventMarks }),
      lineageNamesTableStatement({ dialect: postgresqlDialect, table: tables.lineageNames }),
      acceptedDeclarationTableStatement(tables.acceptedDeclaration),
    ],
  },
  migrations: [
    { version: 1, migrate: (tx) => adoptStorageTables(tx, schema, tables) },
    {
      version: 2,
      migrate: (tx) => tx.run(subscriberFailuresTableStatement(tables.subscriberFailures), []),
    },
    { version: 3, migrate: (tx) => adoptCategories(tx, schema, tables) },
    {
      version: 4,
      migrate: async (tx) => {
        for (const statement of restrictionStatements(tables)) await tx.run(statement, []);
      },
    },
    { version: 5, migrate: (tx) => tx.run(indexKeysTableStatement(tables.indexKeys), []) },
    {
      version: 6,
      migrate: async (tx) => {
        for (const statement of recipientTablesStatements(tables)) await tx.run(statement, []);
      },
    },
    {
      version: 7,
      migrate: async (tx) => {
        await tx.run(tenancyTableStatement(tables.tenancy), []);
        // Snapshots and remembered rejections are sealed at rest from now on. Those kept in the clear
        // go: a snapshot is only a cache, and a rejection sent again is decided again; a stored
        // result holds ids alone, and stays until it expires.
        await tx.run(`DELETE FROM ${tables.snapshots}`, []);
        await tx.run(
          `DELETE FROM ${tables.idempotencyKeys} WHERE jsonb_typeof("outcome"->'rejected') = 'string'`,
          [],
        );
      },
    },
    {
      version: 8,
      migrate: async (tx) => {
        // An answer is sealed whole from now on, the command's fingerprint inside it. One kept
        // before takes its fingerprint in, and is read as it was until it expires.
        if (!(await columnsOf(tx, schema, tables.idempotencyKeys)).has("fingerprint")) return;
        await tx.run(
          `UPDATE ${tables.idempotencyKeys} SET "outcome" = jsonb_build_object('fingerprint', "fingerprint", 'outcome', "outcome")`,
          [],
        );
        await tx.run(`ALTER TABLE ${tables.idempotencyKeys} DROP COLUMN "fingerprint"`, []);
      },
    },
    {
      version: 9,
      migrate: async (tx) => {
        for (const { table, column, definition } of NINTH_COLUMNS) {
          if ((await columnsOf(tx, schema, tables[table])).has(column)) continue;
          await tx.run(`ALTER TABLE ${tables[table]} ADD COLUMN "${column}" ${definition}`, []);
        }
        await tx.run(statePersonIndexStatement(tables), []);
      },
    },
    {
      version: 10,
      migrate: async (tx) => {
        for (const statement of supersededKeysTableStatements(tables.supersededKeys)) {
          await tx.run(statement, []);
        }
      },
    },
    {
      version: 11,
      migrate: async (tx) => {
        for (const { table, column, definition } of ELEVENTH_COLUMNS) {
          if ((await columnsOf(tx, schema, tables[table])).has(column)) continue;
          await tx.run(`ALTER TABLE ${tables[table]} ADD COLUMN "${column}" ${definition}`, []);
        }
        await tx.run(readPersonsIndexStatement(tables), []);
      },
    },
    {
      version: 12,
      migrate: async (tx) => {
        for (const statement of scanIndexStatements(tables)) await tx.run(statement, []);
      },
    },
    {
      version: 13,
      migrate: (tx) => tx.run(forgottenRecipientsTableStatement(tables.forgottenRecipients), []),
    },
    { version: 14, migrate: (tx) => keepTransfers(tx, schema, tables) },
    { version: 15, migrate: (tx) => keyDisclosuresByTransfer(tx, schema, tables) },
    { version: 16, migrate: (tx) => catalogue(tx, tables) },
    { version: 17, migrate: (tx) => keepOpeningsMarksAndInstances(tx, schema, tables) },
    // Empty: only an app that starts knows the lineages of its names.
    {
      version: 18,
      migrate: (tx) =>
        tx.run(
          lineageNamesTableStatement({ dialect: postgresqlDialect, table: tables.lineageNames }),
          [],
        ),
    },
    // The schema version of a scheduled command's payload, 1 for those stored before, and that of a
    // scheduled letter's with when its command was scheduled, none for letters filed before.
    {
      version: 19,
      migrate: async (tx) => {
        await tx.run(
          `ALTER TABLE ${tables.scheduledCommands} ADD COLUMN IF NOT EXISTS "schema_version" integer NOT NULL DEFAULT 1`,
          [],
        );
        await tx.run(
          `ALTER TABLE ${tables.deadLetters} ADD COLUMN IF NOT EXISTS "schema_version" integer, ADD COLUMN IF NOT EXISTS "scheduled_at" text`,
          [],
        );
      },
    },
    { version: 20, migrate: (tx) => keyRestrictionsByChange(tx, schema, tables) },
    {
      version: 21,
      migrate: (tx) => tx.run(acceptedDeclarationTableStatement(tables.acceptedDeclaration), []),
    },
  ],
});

export interface PostgresqlTenantKeysScopeFunction {
  (table: string): SchemaScope;
}

export const postgresqlTenantKeysScope: PostgresqlTenantKeysScopeFunction = (table) => ({
  scope: SCHEMA_SCOPES.tenantKeys,
  latest: { tables: [table], statements: [tenantKeysTableStatement(table)] },
  migrations: [
    { version: 1, migrate: (tx) => tx.run(tenantKeysTableStatement(table), []) },
    { version: 2, migrate: markRetiredKeys },
  ],
});

export interface PostgresqlCheckpointsScopeFunction {
  (
    tables: Pick<
      StorageTables,
      "checkpoints" | "restrictedPersons" | "restrictedPositions" | "tenantFence"
    >,
  ): SchemaScope;
}

export const postgresqlCheckpointsScope: PostgresqlCheckpointsScopeFunction = (tables) => ({
  scope: SCHEMA_SCOPES.checkpoints,
  latest: {
    tables: [
      tables.checkpoints,
      tables.restrictedPersons,
      tables.restrictedPositions,
      tables.tenantFence,
    ],
    statements: [
      checkpointTableStatement(tables.checkpoints),
      ...restrictedPersonsTableStatements(tables),
      tenantFenceTableStatement(tables.tenantFence),
    ],
  },
  migrations: [
    { version: 1, migrate: (tx) => tx.run(checkpointTableStatement(tables.checkpoints), []) },
    {
      version: 2,
      migrate: async (tx) => {
        for (const statement of restrictedPersonsTableStatements(tables))
          await tx.run(statement, []);
      },
    },
    // What a forgetting kept is told by the key fields of each row now, not by the copy.
    {
      version: 3,
      migrate: (tx) =>
        tx.run(`DELETE FROM ${tables.restrictedPersons} WHERE "source" = 'retained'`, []),
    },
    // Every database that holds the tenant's writes holds their fence.
    { version: 4, migrate: (tx) => tx.run(tenantFenceTableStatement(tables.tenantFence), []) },
    // The handled restore is one row now, whose hash names the position it was handled at.
    {
      version: 5,
      migrate: (tx) =>
        tx.run(
          `DELETE FROM ${tables.checkpoints} WHERE "subscriber" = 'runtime:restore-handled-at'`,
          [],
        ),
    },
    // Each fence keeps the token of the set that wrote it.
    {
      version: 6,
      migrate: (tx) => tx.run(tenantFenceTokenStatement(tables.tenantFence, postgresqlDialect), []),
    },
  ],
});

export interface PostgresqlForgetLedgerScopeFunction {
  (table: string): SchemaScope;
}

export const postgresqlForgetLedgerScope: PostgresqlForgetLedgerScopeFunction = (table) => ({
  scope: SCHEMA_SCOPES.forgetLedger,
  latest: forgetLedgerLatestSchema(table, postgresqlDialect),
  migrations: [
    {
      version: 1,
      migrate: async (tx) => {
        for (const statement of forgetLedgerStatements(table, postgresqlDialect)) {
          await tx.run(statement, []);
        }
      },
    },
    { version: 2, migrate: (tx) => tx.run(forgetLedgerMarksStatement(table), []) },
    {
      version: 3,
      migrate: async (tx) => {
        for (const statement of forgetLedgerReasonStatements(table)) await tx.run(statement, []);
      },
    },
    {
      version: 4,
      migrate: (tx) => tx.run(forgetLedgerCategoriesStatement(table, postgresqlDialect), []),
    },
    {
      version: 5,
      migrate: (tx) => tx.run(forgetLedgerRestrictionStatement(table, postgresqlDialect), []),
    },
    {
      version: 6,
      migrate: (tx) => tx.run(forgetLedgerRedactionStatement(table, postgresqlDialect), []),
    },
    {
      version: 7,
      migrate: (tx) => tx.run(forgetLedgerDisclosureStatement(table, postgresqlDialect), []),
    },
    { version: 8, migrate: (tx) => tx.run(forgetLedgerFenceStatement(table), []) },
    {
      version: 9,
      migrate: async (tx) => {
        for (const statement of forgetLedgerDefaultTenantStatements(table)) {
          await tx.run(statement, []);
        }
      },
    },
    {
      version: 10,
      migrate: (tx) => tx.run(forgetLedgerCommittedStatement(table, postgresqlDialect), []),
    },
    {
      version: 11,
      migrate: (tx) => tx.run(forgetLedgerReachedStatement(table, postgresqlDialect), []),
    },
    {
      version: 12,
      migrate: (tx) => tx.run(forgetLedgerMarkTimeStatement(table, postgresqlDialect), []),
    },
    // Kept for the numbering. It derived the transfer of a disclosure written before disclosures
    // kept one, which no ledger reads that way any more: an entry without its transfer is refused.
    { version: 13, migrate: async () => {} },
    {
      version: 14,
      migrate: async (tx) => {
        for (const statement of forgetLedgerLandedStatements(table, postgresqlDialect, {
          landed: false,
        })) {
          await tx.run(statement, []);
        }
      },
    },
    {
      version: 15,
      migrate: (tx) => tx.run(forgetLedgerAppliedAgainStatement(table, postgresqlDialect), []),
    },
    {
      version: 16,
      migrate: (tx) =>
        tx.run(tenantFenceTokenStatement(forgetLedgerFenceTableFor(table), postgresqlDialect), []),
    },
    { version: 17, migrate: (tx) => tx.run(forgetLedgerPersonIndexStatement(table), []) },
    {
      version: 18,
      migrate: (tx) => tx.run(forgetLedgerActorStatement(table, postgresqlDialect), []),
    },
  ],
});

// PostgreSQL's `undefined_table`.
const UNDEFINED_TABLE = "42P01";

export interface MigratePostgresqlArgs {
  readonly db: PostgresqlDatabase;
  readonly schema: string;
  readonly prefix: string;
  readonly scopes: readonly SchemaScope[];
}

export interface MigratePostgresqlFunction {
  (args: MigratePostgresqlArgs): Promise<void>;
}

const isUndefinedTable = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "code") === UNDEFINED_TABLE;

export interface ReadPostgresqlSchemaVersionsArgs {
  readonly db: PostgresqlDatabase;
  readonly prefix: string;
  readonly scopes: readonly SchemaScope[];
}

export interface ReadPostgresqlSchemaVersionsFunction {
  (args: ReadPostgresqlSchemaVersionsArgs): Promise<readonly SchemaVersion[]>;
}

// In the schema the connection's `search_path` names, where the adapter keeps its tables.
export const readPostgresqlSchemaVersions: ReadPostgresqlSchemaVersionsFunction = ({
  db,
  prefix,
  scopes,
}) =>
  readSchemaVersions({
    db,
    table: schemaMigrationsTableFor(prefix),
    scopes,
    isMissingTable: isUndefinedTable,
  });

export interface PostgresqlSchemaScopesForArgs {
  readonly schema: string;
  readonly tables: StorageTables;
}

export interface PostgresqlSchemaScopesForFunction {
  (args: PostgresqlSchemaScopesForArgs): Readonly<Record<SchemaScopeName, SchemaScope>>;
}

export const postgresqlSchemaScopesFor: PostgresqlSchemaScopesForFunction = ({
  schema,
  tables,
}) => ({
  storage: postgresqlStorageScope({ schema, tables }),
  checkpoints: postgresqlCheckpointsScope(tables),
  "forget-ledger": postgresqlForgetLedgerScope(tables.forgetLedger),
  "tenant-keys": postgresqlTenantKeysScope(tables.tenantKeys),
});

const postgresqlArgs = ({
  db,
  schema,
  prefix,
  scopes,
}: MigratePostgresqlArgs): MigrateSchemasArgs => ({
  db,
  dialect: postgresqlDialect,
  table: schemaMigrationsTableFor(prefix),
  scopes,
  locked: (work) => inSchema({ db, schema, work }),
  isMissingTable: isUndefinedTable,
  tablesIn: async (executor) =>
    new Set(
      (
        await executor.all(`SELECT "tablename" FROM pg_tables WHERE "schemaname" = $1`, [schema])
      ).map((row) => String(row.tablename)),
    ),
});

/**
 * `migrateSchemas` in a schema, under the schema's advisory lock, which the read models' changes
 * to their tables take too.
 */
export const migratePostgresql: MigratePostgresqlFunction = (args) =>
  migrateSchemas(postgresqlArgs(args));

// How a schema an earlier version left behind is brought forward, which the one-pass schema is
// compared against.
export const replayPostgresql: MigratePostgresqlFunction = (args) =>
  replaySchemas(postgresqlArgs(args));
