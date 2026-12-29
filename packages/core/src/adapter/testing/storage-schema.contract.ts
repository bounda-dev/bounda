import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  StorageSchemaTooNewError,
  TenantFrozenError,
} from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createApp } from "../../kernel/app.ts";
import type { TenantExportPart } from "../../kernel/personal-data/tenant-export.ts";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import type { Adapter, Storage } from "../adapter.ts";
import {
  forgetLedgerFenceTableFor,
  forgetLedgerMarksStatement,
  forgetLedgerMarksTableFor,
} from "../sql/forget-ledger.ts";
import { quoteIdentifier, storageTableNameFor } from "../sql/identifiers.ts";
import { schemaMigrationsTableFor, schemaMigrationsTableStatement } from "../sql/migrations.ts";
import { DOCUMENTED_TABLES, SQLITE_ONLY_TABLES } from "./documented-tables.ts";
import { earlierRowsFor, expectEarlierRowsTakenIn } from "./earlier-rows.ts";
import { EARLIER_SCHEMAS, type EarlierVersion, earlierTablesFor } from "./earlier-schemas.ts";
import {
  pendingEvent,
  testCommand,
  testContext,
  testDeadLetter,
  testMetadata,
  testPersonalKey,
} from "./fixtures.ts";
import { contractFields } from "./table.contract.ts";

/**
 * A database for one case: `adapter` opens it under `prefix`, and `execute` runs a statement on
 * it outside the adapter.
 */
export interface StorageSchemaTarget {
  readonly adapter: Adapter;
  readonly prefix: string;
  readonly execute: (statement: string) => Promise<readonly Record<string, unknown>[]>;
}

export interface StorageSchemaContractArgs {
  // A new database, or a new prefix in one, on every call.
  readonly create: () => Promise<StorageSchemaTarget>;
  readonly dialect: "sqlite" | "postgresql";
  // Whether storages opening at once can be awaited together; not inside a Durable Object.
  readonly concurrent?: boolean;
}

export interface StorageSchemaContractFunction {
  (args: StorageSchemaContractArgs): void;
}

// What a new database holds: every migration of every scope the storage migrates, one row each.
const LATEST = [
  { scope: "checkpoints", version: 1 },
  { scope: "checkpoints", version: 2 },
  { scope: "checkpoints", version: 3 },
  { scope: "checkpoints", version: 4 },
  { scope: "checkpoints", version: 5 },
  { scope: "checkpoints", version: 6 },
  { scope: "storage", version: 1 },
  { scope: "storage", version: 2 },
  { scope: "storage", version: 3 },
  { scope: "storage", version: 4 },
  { scope: "storage", version: 5 },
  { scope: "storage", version: 6 },
  { scope: "storage", version: 7 },
  { scope: "storage", version: 8 },
  { scope: "storage", version: 9 },
  { scope: "storage", version: 10 },
  { scope: "storage", version: 11 },
  { scope: "storage", version: 12 },
  { scope: "storage", version: 13 },
  { scope: "storage", version: 14 },
];

const CHECKPOINTS_LATEST = 6;
const FORGET_LEDGER_LATEST = 24;

// Each storage takes one the other does without: PostgreSQL's, the indexes that compare text by
// bytes, as SQLite's do; SQLite's, the triggers that index its rows by person.
const STORAGE_LATEST: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 25,
  postgresql: 25,
};

// The storage migration that adds the counts of forgotten persons by recipient.
const FORGOTTEN_COUNTS: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 12,
  postgresql: 13,
};
// The one that makes the disclosures and the counts again, to name the implementation.
const KEPT_IMPLEMENTATIONS: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 21,
  postgresql: 22,
};
// The one that makes the recipients declared again, each by its implementation.
const DECLARED_IMPLEMENTATIONS: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 22,
  postgresql: 23,
};
// The one that catalogues the event types.
const CATALOGUED: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 15,
  postgresql: 16,
};
// The one that marks the kinds that opened a stream, adds the marks of event types and names the
// instance of each process letter.
const OPENINGS: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 16,
  postgresql: 17,
};
// The one that adds the names of lineages.
const LINEAGE: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 17,
  postgresql: 18,
};
// The one that adds the schema version of scheduled commands and letters.
const COMMAND_VERSIONS: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 18,
  postgresql: 19,
};
// The one that keys each restriction by the change that made it.
const RESTRICTIONS_BY_CHANGE: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 19,
  postgresql: 20,
};
// The one that adds the personal data declaration the database accepted.
const ACCEPTED_DECLARATION: Readonly<Record<StorageSchemaContractArgs["dialect"], number>> = {
  sqlite: 20,
  postgresql: 21,
};

const latestOf = (dialect: StorageSchemaContractArgs["dialect"]) => [
  ...LATEST,
  ...Array.from({ length: STORAGE_LATEST[dialect] - 14 }, (_, index) => ({
    scope: "storage",
    version: 15 + index,
  })),
];

// A fence raised under the forget ledger's empty name or DEFAULT_TENANT, `day` its since in 2026-01.
interface LegacyFence {
  readonly state: "frozen" | "forgotten";
  readonly day: number;
}

const sinceOn = (day: number): string => `2026-01-0${day}T00:00:00.000Z`;

const versionsOf = async ({ execute, prefix }: StorageSchemaTarget) =>
  (
    await execute(
      `SELECT "scope", "version", "applied_at" FROM ${schemaMigrationsTableFor(prefix)} ORDER BY "scope", "version"`,
    )
  ).map(({ scope, version, applied_at }) => ({
    scope: String(scope),
    version: Number(version),
    appliedAt: String(applied_at),
  }));

const opened = async <T>(adapter: Adapter, work: (storage: Storage) => Promise<T>): Promise<T> => {
  const storage = await adapter.createStorage();
  try {
    return await work(storage);
  } finally {
    await storage.close();
  }
};

/**
 * The shape of a prefix's tables, the prefix taken out of every name so two prefixes compare:
 * columns with their type, nullability and primary key, then indexes and triggers as the engine
 * keeps their definition. Defaults count on PostgreSQL only: SQLite cannot drop the one a column
 * added to an existing table needs where a new table has none.
 */
const shapeOf = async (
  { execute, prefix }: StorageSchemaTarget,
  dialect: StorageSchemaContractArgs["dialect"],
): Promise<readonly string[]> => {
  const local = (text: unknown): string => String(text).replaceAll(prefix, "<prefix>");
  if (dialect === "sqlite") {
    const objects = await execute(
      `SELECT "type", "name", "sql" FROM sqlite_master WHERE substr("name", 1, ${prefix.length}) = '${prefix}' ORDER BY "type", "name"`,
    );
    const shape: string[] = [];
    for (const object of objects) {
      if (object.type === "table") {
        const columns = await execute(`PRAGMA table_info("${String(object.name)}")`);
        for (const column of columns) {
          shape.push(
            `column ${local(object.name)}.${String(column.name)} ${String(column.type)} notnull=${String(column.notnull)} pk=${String(column.pk)}`,
          );
        }
      } else {
        shape.push(`${String(object.type)} ${local(object.name)} ${local(object.sql)}`);
      }
    }
    return shape.sort();
  }
  const columns = await execute(
    `SELECT "table_name", "column_name", "data_type", "is_nullable", "column_default" FROM information_schema.columns WHERE "table_schema" = current_schema() AND starts_with("table_name", '${prefix}')`,
  );
  const indexes = await execute(
    `SELECT "indexname", "indexdef" FROM pg_indexes WHERE "schemaname" = current_schema() AND starts_with("tablename", '${prefix}')`,
  );
  return [
    ...columns.map(
      (column) =>
        `column ${local(column.table_name)}.${String(column.column_name)} ${String(column.data_type)} nullable=${String(column.is_nullable)} default=${local(column.column_default)}`,
    ),
    ...indexes.map((index) => `index ${local(index.indexname)} ${local(index.indexdef)}`),
  ].sort();
};

// How earlier versions keyed a disclosure and a count, before either named the implementation: with
// the safeguard alone, and with the transfer.
const EARLIER_RECIPIENT_KEYS = {
  safeguard: "before they kept the transfer",
  transfer: "before they kept the implementation",
} as const;

// The storage's disclosures and counts as one of those versions left them, with a row each.
const keptWithoutImplementation = async (
  target: StorageSchemaTarget,
  key: keyof typeof EARLIER_RECIPIENT_KEYS,
): Promise<void> => {
  const disclosures = recipientTableOf(target, "disclosures");
  const forgotten = recipientTableOf(target, "forgottenRecipients");
  for (const statement of [
    `DROP TABLE ${disclosures}`,
    `DROP TABLE ${forgotten}`,
    `CREATE TABLE ${disclosures} ("person" TEXT NOT NULL, "port" TEXT NOT NULL, "recipient" TEXT NOT NULL, "kind" TEXT NOT NULL, "country" TEXT NOT NULL, "${key}" TEXT NOT NULL, "category" TEXT NOT NULL, "first_at" TEXT NOT NULL, "last_at" TEXT NOT NULL, PRIMARY KEY ("person", "port", "recipient", "kind", "country", "${key}", "category"))`,
    `CREATE TABLE ${forgotten} ("port" TEXT NOT NULL, "recipient" TEXT NOT NULL, "kind" TEXT NOT NULL, "country" TEXT NOT NULL, "${key}" TEXT NOT NULL, "status" TEXT NOT NULL, "category" TEXT NOT NULL, "persons" BIGINT NOT NULL, PRIMARY KEY ("port", "recipient", "kind", "country", "${key}", "status", "category"))`,
    `INSERT INTO ${disclosures} ("person", "port", "recipient", "kind", "country", "${key}", "category", "first_at", "last_at") VALUES ('c-1', 'customer.mailer', 'Mailchimp', 'processor', 'FR', '', 'contact', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z')`,
    `INSERT INTO ${forgotten} ("port", "recipient", "kind", "country", "${key}", "status", "category", "persons") VALUES ('customer.mailer', 'Mailchimp', 'processor', 'FR', '', 'disclosed', '', 2)`,
  ]) {
    await target.execute(statement);
  }
};

const recipientTableOf = (
  { prefix }: StorageSchemaTarget,
  table: "disclosures" | "forgottenRecipients" | "recipients",
): string => `"${storageTableNameFor({ prefix, table })}"`;

// The columns of the disclosures and the counts in their order, which `shapeOf` leaves out.
const recipientColumnsOf = async (
  target: StorageSchemaTarget,
  dialect: StorageSchemaContractArgs["dialect"],
): Promise<readonly string[]> => {
  const columns: string[] = [];
  for (const table of ["disclosures", "forgottenRecipients"] as const) {
    const quoted = recipientTableOf(target, table);
    const rows = await target.execute(
      dialect === "sqlite"
        ? `PRAGMA table_info(${quoted})`
        : `SELECT "column_name" AS "name" FROM information_schema.columns WHERE "table_schema" = current_schema() AND "table_name" = '${quoted.slice(1, -1)}' ORDER BY "ordinal_position"`,
    );
    columns.push(`${table}: ${rows.map(({ name }) => String(name)).join(", ")}`);
  }
  return columns;
};

const createEarlier = async (
  target: StorageSchemaTarget,
  dialect: StorageSchemaContractArgs["dialect"],
  version: EarlierVersion,
): Promise<void> => {
  for (const statement of EARLIER_SCHEMAS[dialect][version](earlierTablesFor(target.prefix))) {
    await target.execute(statement);
  }
};

/**
 * What every adapter does with the versions of its own tables: a new database starts at the latest,
 * an unversioned one from a released version is taken in with what it holds, instances starting
 * together migrate it once, and a database a newer version migrated is refused untouched.
 */
export const storageSchemaContract: StorageSchemaContractFunction = ({
  create,
  dialect,
  concurrent = true,
}) => {
  describe("storage schema contract", () => {
    it("starts a new database at the latest version of every scope", async () => {
      const target = await create();
      await opened(target.adapter, async () => undefined);
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("creates the tables the docs list, with a forget ledger and a tenant key store beside them, and no other", async () => {
      const target = await create();
      await opened(target.adapter, async () => undefined);
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await ledger.read({ limit: 1 });
      } finally {
        await ledger.close?.();
      }
      const keys = await target.adapter.createTenantKeyStore();
      try {
        await keys.get("t-1");
      } finally {
        await keys.close?.();
      }
      const tables = await target.execute(
        dialect === "sqlite"
          ? `SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND substr("name", 1, ${target.prefix.length}) = '${target.prefix}'`
          : `SELECT "table_name" AS "name" FROM information_schema.tables WHERE "table_schema" = current_schema() AND starts_with("table_name", '${target.prefix}')`,
      );
      expect(tables.map(({ name }) => String(name).slice(target.prefix.length)).sort()).toEqual(
        DOCUMENTED_TABLES.filter(
          (table) => dialect === "sqlite" || !SQLITE_ONLY_TABLES.includes(table),
        ).sort(),
      );
    });

    it("opens a database at the latest version without migrating it again", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 7));
      const before = await versionsOf(target);
      const shape = await shapeOf(target, dialect);
      expect(
        await opened(target.adapter, (storage) => storage.checkpointStore.get("projection:x")),
      ).toBe(7);
      expect(await versionsOf(target)).toEqual(before);
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("reads the version of every scope without migrating, and migrates only the scopes asked", async () => {
      const target = await create();
      const versions = await target.adapter.schemaVersions();
      expect(versions).toEqual([
        { scope: "storage", version: 0, latest: STORAGE_LATEST[dialect] },
        { scope: "checkpoints", version: 0, latest: CHECKPOINTS_LATEST },
        { scope: "forget-ledger", version: 0, latest: FORGET_LEDGER_LATEST },
        { scope: "tenant-keys", version: 0, latest: 2 },
      ]);
      expect(await shapeOf(target, dialect)).toEqual([]);
      expect(await target.adapter.migrate(["checkpoints"])).toEqual([
        { scope: "storage", version: 0, latest: STORAGE_LATEST[dialect] },
        { scope: "checkpoints", version: CHECKPOINTS_LATEST, latest: CHECKPOINTS_LATEST },
        { scope: "forget-ledger", version: 0, latest: FORGET_LEDGER_LATEST },
        { scope: "tenant-keys", version: 0, latest: 2 },
      ]);
      expect(await target.adapter.migrate(["storage", "forget-ledger", "tenant-keys"])).toEqual([
        { scope: "storage", version: STORAGE_LATEST[dialect], latest: STORAGE_LATEST[dialect] },
        { scope: "checkpoints", version: CHECKPOINTS_LATEST, latest: CHECKPOINTS_LATEST },
        { scope: "forget-ledger", version: FORGET_LEDGER_LATEST, latest: FORGET_LEDGER_LATEST },
        { scope: "tenant-keys", version: 2, latest: 2 },
      ]);
      const shape = await shapeOf(target, dialect);
      await opened(target.adapter, async () => undefined);
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("refuses to migrate a scope a newer version migrated, writing nothing", async () => {
      const target = await create();
      const table = schemaMigrationsTableFor(target.prefix);
      await target.execute(schemaMigrationsTableStatement(table));
      await target.execute(
        `INSERT INTO ${table} ("scope", "version", "applied_at") VALUES ('checkpoints', 999, '2099-01-01T00:00:00.000Z')`,
      );
      const shape = await shapeOf(target, dialect);
      await expect(target.adapter.migrate(["storage", "checkpoints"])).rejects.toMatchObject({
        code: "STORAGE_SCHEMA_TOO_NEW",
        scope: "checkpoints",
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      expect(await target.adapter.schemaVersions()).toContainEqual({
        scope: "checkpoints",
        version: 999,
        latest: CHECKPOINTS_LATEST,
      });
    });

    it.skipIf(!concurrent)("migrates once when instances start together", async () => {
      const target = await create();
      const storages = await Promise.all([1, 2, 3].map(() => target.adapter.createStorage()));
      try {
        for (const storage of storages) expect(await storage.eventStore.lastPosition()).toBe(0);
      } finally {
        await Promise.all(storages.map((storage) => storage.close()));
      }
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("refuses a database a newer version migrated, and leaves it as it was", async () => {
      const target = await create();
      const table = schemaMigrationsTableFor(target.prefix);
      await target.execute(schemaMigrationsTableStatement(table));
      await target.execute(
        `INSERT INTO ${table} ("scope", "version", "applied_at") VALUES ('storage', 999, '2099-01-01T00:00:00.000Z')`,
      );
      const shape = await shapeOf(target, dialect);
      const refused = target.adapter.createStorage();
      await expect(refused).rejects.toBeInstanceOf(StorageSchemaTooNewError);
      await expect(refused).rejects.toMatchObject({
        code: "STORAGE_SCHEMA_TOO_NEW",
        scope: "storage",
        version: 999,
        supported: STORAGE_LATEST[dialect],
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    for (const version of ["0.2.0", "0.3.0"] as const) {
      it(`takes in the tables of Bounda ${version} with what they hold, as a new database has them`, async () => {
        const fresh = await create();
        await opened(fresh.adapter, async () => undefined);
        const target = await create();
        await createEarlier(target, dialect, version);
        const tables = earlierTablesFor(target.prefix);
        for (const statement of earlierRowsFor(version, tables)) await target.execute(statement);
        await opened(target.adapter, (storage) =>
          expectEarlierRowsTakenIn({ storage, version, execute: target.execute, tables }),
        );
        expect(await shapeOf(target, dialect)).toEqual(await shapeOf(fresh, dialect));
        expect(
          (await versionsOf(target)).map(({ scope, version: at }) => ({ scope, version: at })),
        ).toEqual(latestOf(dialect));
      });
    }

    it("takes in the restrictions recorded before they had a ground, as of the person as a whole on the first ground of article 18(1)", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.persons.restrict("c-1", {
          ground: "objection-pending",
          categories: null,
          since: new Date("2026-01-01T00:00:00.000Z"),
          by: "r-1",
        });
        await storage.eventStore.append({
          aggregateType: "bounda",
          aggregateId: "c-1",
          expectedVersion: 0,
          events: (
            ["ProcessingRestricted", "ProcessingRestrictionLifted", "ProcessingRestricted"] as const
          ).map((type, index) => ({
            id: `r-${index + 1}`,
            aggregateType: "bounda",
            aggregateId: "c-1",
            version: index + 1,
            type,
            payload: { personId: "c-1" },
            timestamp: `2026-01-0${index + 1}T00:00:00.000Z`,
            metadata: {
              correlationId: "c",
              causationId: "c",
              depth: 0,
              schemaVersion: 1,
              system: true,
            },
            person: "c-1",
          })),
        });
      });
      const shape = await shapeOf(target, dialect);
      await target.execute(
        `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table: "restrictions" })}"`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 4`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.persons.restrictions("c-1")).toEqual([
          {
            ground: "accuracy-contested",
            category: null,
            since: "2026-01-01T00:00:00.000Z",
            by: "",
          },
        ]);
        const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
        expect(events.map(({ payload }) => payload)).toEqual([
          {
            personId: "c-1",
            ground: "accuracy-contested",
            categories: null,
            restrictions: [
              {
                ground: "accuracy-contested",
                categories: null,
                since: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
          {
            personId: "c-1",
            grounds: ["accuracy-contested"],
            categories: null,
            restrictions: [],
          },
          {
            personId: "c-1",
            ground: "accuracy-contested",
            categories: null,
            restrictions: [
              {
                ground: "accuracy-contested",
                categories: null,
                since: "2026-01-03T00:00:00.000Z",
              },
            ],
          },
        ]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("takes in scheduled commands stored before their time was recorded, and letters before they named the state's person", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.scheduler.schedule({
          dedupeKey: "k-1",
          command: testCommand("1"),
          executeAt: new Date("2026-01-02T00:00:00.000Z"),
          scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
          context: testContext,
        });
        await storage.deadLetterStore.add(testDeadLetter("d-1"));
      });
      const shape = await shapeOf(target, dialect);
      const table = (name: "scheduledCommands" | "deadLetters") =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      await target.execute(
        `DROP INDEX "${storageTableNameFor({ prefix: target.prefix, table: "deadLetters" })}_state_person_idx"`,
      );
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "state_person"`);
      await target.execute(`ALTER TABLE ${table("scheduledCommands")} DROP COLUMN "scheduled_at"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 9`,
      );
      await opened(target.adapter, async (storage) => {
        const entry = await storage.scheduler.get("k-1");
        expect(entry).toMatchObject({ dedupeKey: "k-1" });
        expect(entry).not.toHaveProperty("scheduledAt");
        const letter = await storage.deadLetterStore.get("d-1");
        expect(letter).toMatchObject({ id: "d-1" });
        expect(letter).not.toHaveProperty("statePerson");
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("adds, at migration 10, the table of the keys a reseal superseded, keeping everything else", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
      const shape = await shapeOf(target, dialect);
      await target.execute(
        `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table: "supersededKeys" })}"`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 10`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(await storage.personalKeys.countSuperseded()).toBe(0);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("catalogues, at its own version, every kind of event and every category of key the store already holds, each kind at the schema version it was written in", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.checkpointStore.set("projection:x", 3);
        const placed = pendingEvent({ aggregateId: "o-1", version: 1 });
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [
            placed,
            {
              ...pendingEvent({ aggregateId: "o-1", version: 2 }),
              metadata: { ...testMetadata, schemaVersion: 2 },
            },
            pendingEvent({ aggregateId: "o-1", version: 3, type: "OrderShipped" }),
          ],
        });
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-2",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "o-2", version: 1 })],
        });
        await storage.personalKeys.add("c-1", "invoices", testPersonalKey("i"));
        await storage.personalKeys.add("c-1", "contact", testPersonalKey("c"));
        await storage.personalKeys.add("c-2", "contact", testPersonalKey("d"));
      });
      const shape = await shapeOf(target, dialect);
      for (const table of ["eventTypes", "personalCategories"]) {
        await target.execute(
          `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table })}"`,
        );
      }
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${CATALOGUED[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(
          (await storage.eventStore.types())
            .map(
              ({ aggregateType, type, schemaVersion }) =>
                `${aggregateType}.${type}@${schemaVersion}`,
            )
            .sort(),
        ).toEqual(["order.OrderPlaced@1", "order.OrderPlaced@2", "order.OrderShipped@1"]);
        expect(await storage.personalKeys.recordedCategories()).toEqual(["contact", "invoices"]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("marks, at its own version, each kind of event that opened a stream, adds the table of marks, and names the instance of each process letter its process recorded failing in", async () => {
      const target = await create();
      const failure = { eventId: "e-1", errorName: "Error", letterId: "dl-1" };
      const failed = {
        ...pendingEvent({
          aggregateType: "process:order.payment",
          aggregateId: "i-1",
          version: 1,
          type: "ProcessFailed",
          payload: failure,
        }),
        metadata: { ...testMetadata, system: true },
      };
      await opened(target.adapter, async (storage) => {
        await storage.checkpointStore.set("projection:x", 3);
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [
            pendingEvent({ aggregateId: "o-1", version: 1 }),
            {
              ...pendingEvent({ aggregateId: "o-1", version: 2 }),
              metadata: { ...testMetadata, schemaVersion: 2 },
            },
            pendingEvent({ aggregateId: "o-1", version: 3, type: "OrderShipped" }),
            pendingEvent({ aggregateId: "o-1", version: 4, type: "OrderPaid" }),
          ],
        });
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-2",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "o-2", version: 1, type: "OrderShipped" })],
        });
        // Opened by the first event the runtime did not write, after its own.
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-3",
          expectedVersion: 0,
          events: [
            {
              ...pendingEvent({ aggregateId: "o-3", version: 1, type: "ScheduledCommandFailed" }),
              metadata: { ...testMetadata, system: true },
            },
            {
              ...pendingEvent({ aggregateId: "o-3", version: 2, type: "ScheduledCommandFailed" }),
              metadata: { ...testMetadata, system: true },
            },
            pendingEvent({ aggregateId: "o-3", version: 3, type: "OrderCancelled" }),
            pendingEvent({ aggregateId: "o-3", version: 4, type: "OrderNoted" }),
          ],
        });
        await storage.eventStore.append({
          aggregateType: "process:order.payment",
          aggregateId: "i-1",
          expectedVersion: 0,
          events: [failed],
        });
        // Names a letter of another process.
        await storage.eventStore.append({
          aggregateType: "process:order.payment",
          aggregateId: "i-2",
          expectedVersion: 0,
          events: [
            {
              ...failed,
              id: "failed-2",
              aggregateId: "i-2",
              payload: { ...failure, letterId: "dl-2" },
            },
          ],
        });
        const processLetter = {
          ...testDeadLetter("dl-1"),
          kind: "process" as const,
          handler: "order.payment",
        };
        await storage.deadLetterStore.add(processLetter);
        // A letter of another process, one no `ProcessFailed` names, and a policy's.
        await storage.deadLetterStore.add({
          ...processLetter,
          id: "dl-2",
          handler: "order.refund",
        });
        await storage.deadLetterStore.add({ ...processLetter, id: "dl-3" });
        await storage.deadLetterStore.add(testDeadLetter("dl-4"));
      });
      const shape = await shapeOf(target, dialect);
      // As the version before left the tables.
      const table = (name: string) =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      await target.execute(`DROP TABLE ${table("eventMarks")}`);
      await target.execute(`ALTER TABLE ${table("eventTypes")} DROP COLUMN "opened"`);
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "instance_id"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${OPENINGS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(
          (await storage.eventStore.types())
            .map(
              ({ aggregateType, type, schemaVersion, opened: opening }) =>
                `${aggregateType}.${type}@${schemaVersion}${opening ? " opened" : ""}`,
            )
            .sort(),
        ).toEqual([
          "order.OrderCancelled@1 opened",
          "order.OrderNoted@1",
          "order.OrderPaid@1",
          "order.OrderPlaced@1 opened",
          "order.OrderPlaced@2",
          "order.OrderShipped@1 opened",
          "order.ScheduledCommandFailed@1 opened",
          "process:order.payment.ProcessFailed@1 opened",
        ]);
        expect(await storage.deadLetterStore.get("dl-1")).toMatchObject({ instanceId: "i-1" });
        for (const id of ["dl-2", "dl-3", "dl-4"]) {
          expect(await storage.deadLetterStore.get(id), id).not.toHaveProperty("instanceId");
        }
        expect(
          await storage.eventStore.marksOf({ aggregateType: "order", type: "OrderPlaced" }),
        ).toEqual([]);
        await storage.eventStore.recordMarks({
          marks: [{ aggregateType: "order", type: "OrderPlaced", fingerprint: "f", marks: null }],
          at: "2026-01-01T00:00:00.000Z",
        });
        expect(
          await storage.eventStore.marksOf({ aggregateType: "order", type: "OrderPlaced" }),
        ).toHaveLength(1);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("adds, at its own version, the table of the declaration it accepted, empty, keeping everything else", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
      const shape = await shapeOf(target, dialect);
      // As the version before left the tables.
      await target.execute(
        `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table: "acceptedDeclaration" })}"`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${ACCEPTED_DECLARATION[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(await storage.acceptedDeclaration.get()).toBeNull();
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("adds, at its own version, the table of the names of lineages, empty, keeping everything else", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.checkpointStore.set("projection:x", 3);
        await storage.eventStore.append({
          aggregateType: "order",
          aggregateId: "o-1",
          expectedVersion: 0,
          events: [pendingEvent({ aggregateId: "o-1", version: 1 })],
        });
      });
      const shape = await shapeOf(target, dialect);
      // As the version before left the tables.
      await target.execute(
        `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table: "lineageNames" })}"`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${LINEAGE[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(await storage.eventStore.lastPosition()).toBe(1);
        expect(await storage.eventStore.lineageNames()).toEqual([]);
        const name = {
          kind: "event",
          scope: "order",
          name: "OrderPlaced",
          identity: "OrderPlaced",
          role: "current",
        } as const;
        await storage.eventStore.recordLineage({ names: [name] });
        expect(await storage.eventStore.lineageNames()).toEqual([name]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("adds, at its own version, the schema version of scheduled commands and letters: 1 for a command stored before, none for a letter filed before", async () => {
      const target = await create();
      const scheduled = {
        command: testCommand("1"),
        executeAt: new Date("2026-01-02T00:00:00.000Z"),
        scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
        context: testContext,
      };
      const letter = {
        ...testDeadLetter("d-1"),
        kind: "scheduled",
        payload: { total: 1 },
      } as const;
      await opened(target.adapter, async (storage) => {
        await storage.scheduler.schedule({ ...scheduled, dedupeKey: "k-1" });
        await storage.deadLetterStore.add(letter);
      });
      const shape = await shapeOf(target, dialect);
      const table = (name: "scheduledCommands" | "deadLetters") =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      // As the version before left the tables.
      await target.execute(
        `ALTER TABLE ${table("scheduledCommands")} DROP COLUMN "schema_version"`,
      );
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "schema_version"`);
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "scheduled_at"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${COMMAND_VERSIONS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.scheduler.get("k-1")).toMatchObject({
          dedupeKey: "k-1",
          schemaVersion: 1,
        });
        const before = await storage.deadLetterStore.get("d-1");
        expect(before).toMatchObject({ id: "d-1", payload: { total: 1 } });
        expect(before).not.toHaveProperty("schemaVersion");
        expect(before).not.toHaveProperty("scheduledAt");
        await storage.scheduler.schedule({ ...scheduled, dedupeKey: "k-2", schemaVersion: 3 });
        expect(await storage.scheduler.get("k-2")).toMatchObject({ schemaVersion: 3 });
        await storage.deadLetterStore.add({
          ...letter,
          id: "d-2",
          schemaVersion: 3,
          scheduledAt: "2026-01-01T00:00:00.000Z",
        });
        expect(await storage.deadLetterStore.get("d-2")).toMatchObject({
          schemaVersion: 3,
          scheduledAt: "2026-01-01T00:00:00.000Z",
        });
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("keys each restriction, at its own version, by the change that made it, none for those made before", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.persons.restrict("c-1", {
          ground: "legal-claims",
          categories: null,
          since: new Date("2026-01-01T00:00:00.000Z"),
          by: "r-1",
        });
      });
      const shape = await shapeOf(target, dialect);
      const table = `"${storageTableNameFor({ prefix: target.prefix, table: "restrictions" })}"`;
      // As the version before left the table.
      await target.execute(`DROP TABLE ${table}`);
      await target.execute(
        `CREATE TABLE ${table} ("person" TEXT NOT NULL, "ground" TEXT NOT NULL, "category" TEXT NOT NULL, "since" TEXT NOT NULL, PRIMARY KEY ("person", "ground", "category"))${dialect === "sqlite" ? " WITHOUT ROWID" : ""}`,
      );
      await target.execute(
        `INSERT INTO ${table} ("person", "ground", "category", "since") VALUES ('c-1', 'objection-pending', 'marketing', '2026-01-01T00:00:00.000Z'), ('c-1', 'legal-claims', '', '2026-01-02T00:00:00.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${RESTRICTIONS_BY_CHANGE[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(
          await storage.persons.restrict("c-1", {
            ground: "objection-pending",
            categories: ["marketing", "profile"],
            since: new Date("2026-01-03T00:00:00.000Z"),
            by: "r-2",
          }),
        ).toBe(true);
        expect(await storage.persons.restrictions("c-1")).toEqual([
          {
            ground: "objection-pending",
            category: "marketing",
            since: "2026-01-01T00:00:00.000Z",
            by: "",
          },
          { ground: "legal-claims", category: null, since: "2026-01-02T00:00:00.000Z", by: "" },
          {
            ground: "objection-pending",
            category: "marketing",
            since: "2026-01-03T00:00:00.000Z",
            by: "r-2",
          },
          {
            ground: "objection-pending",
            category: "profile",
            since: "2026-01-03T00:00:00.000Z",
            by: "r-2",
          },
        ]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual(
        latestOf(dialect),
      );
    });

    it("records in the catalogue, at the version that marks openings, every category the runtime's events, restrictions, disclosures, declared recipients and forgotten counts name", async () => {
      const target = await create();
      const runtime = (aggregateId: string, type: string, payload: unknown) => ({
        ...pendingEvent({ aggregateType: "bounda", aggregateId, version: 1, type, payload }),
        id: `${type}-${aggregateId}`,
        metadata: { ...testMetadata, system: true },
      });
      await opened(target.adapter, async (storage) => {
        for (const event of [
          runtime("c-1", "ProcessingRestricted", {
            personId: "c-1",
            ground: "accuracy-contested",
            categories: ["listed"],
            restrictions: [
              { ground: "accuracy-contested", categories: ["nested"] },
              { categories: null },
            ],
            recipients: [
              {
                port: "crm",
                implementation: "mailchimp",
                categories: ["told"],
                retained: ["kept"],
              },
            ],
          }),
          runtime("c-2", "PersonalDataForgotten", { retained: ["retained"], expired: ["expired"] }),
          runtime("c-4", "ProcessingRestrictionLiftAnnounced", {
            personId: "c-4",
            grounds: ["objection-pending"],
            categories: null,
            liftsAt: "2026-02-01T00:00:00.000Z",
            lifts: [{ by: "r-4", ground: "objection-pending", category: "announced" }],
            replaces: [],
          }),
          runtime("c-5", "ProcessingRestrictionLifted", {
            personId: "c-5",
            grounds: ["objection-pending", "legal-claims"],
            categories: null,
            lifts: [
              { by: "r-5", ground: "objection-pending", category: "lifted" },
              { by: "r-6", ground: "legal-claims", category: null },
            ],
            restrictions: [],
          }),
          // Neither a kind of the runtime's that names categories, nor the runtime's aggregate.
          runtime("c-3", "ScheduledCommandFailed", { categories: ["not-runtime-naming"] }),
          {
            ...pendingEvent({ aggregateId: "o-1", version: 1, payload: { categories: ["app"] } }),
            id: "app-event",
          },
        ]) {
          await storage.eventStore.append({
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            expectedVersion: 0,
            events: [event],
          });
        }
        const since = new Date("2026-01-01T00:00:00.000Z");
        await storage.persons.restrict("c-1", {
          ground: "accuracy-contested",
          categories: ["restricted"],
          since,
          by: "r-2",
        });
        await storage.persons.restrict("c-2", {
          ground: "accuracy-contested",
          categories: null,
          since,
          by: "r-3",
        });
        const recipient = {
          port: "crm",
          implementation: "acme",
          recipient: "Acme",
          laws: { gdpr: { kind: "processor", transfer: null } } as const,
          country: "ES",
        };
        await storage.recipients.disclose(
          [{ person: "c-1", ...recipient, category: "disclosed" }],
          "2026-01-01T00:00:00.000Z",
        );
        await storage.recipients.declare(
          [{ port: "mailer", implementation: "mailchimp", categories: ["declared"] }],
          0,
          "2026-01-01T00:00:00.000Z",
        );
        await storage.recipients.countForgotten([
          { ...recipient, status: "disclosed", category: "counted", persons: 2 },
          { ...recipient, status: "disclosed", category: null, persons: 3 },
        ]);
      });
      const shape = await shapeOf(target, dialect);
      // As the version before left the tables, where none of those writes recorded its categories.
      const table = (name: string) =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      await target.execute(`DELETE FROM ${table("personalCategories")}`);
      await target.execute(`DROP TABLE ${table("eventMarks")}`);
      await target.execute(`ALTER TABLE ${table("eventTypes")} DROP COLUMN "opened"`);
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "instance_id"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${OPENINGS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.personalKeys.recordedCategories()).toEqual([
          "announced",
          "counted",
          "declared",
          "disclosed",
          "expired",
          "kept",
          "lifted",
          "listed",
          "nested",
          "restricted",
          "retained",
          "told",
        ]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("records in the catalogue, at the version that marks openings, every category the entries of a forget ledger in the same database name", async () => {
      const target = await create();
      await opened(target.adapter, async () => undefined);
      const forgottenAt = "2026-01-01T00:00:00.000Z";
      const ledger = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      try {
        await ledger.append([
          {
            personId: "c-1",
            eventId: "e-1",
            forgottenAt,
            categories: ["forgotten"],
            reason: "requested",
          },
          {
            personId: "c-1",
            eventId: "e-2",
            forgottenAt,
            categories: null,
            reason: "requested",
            restriction: {
              type: "ProcessingRestricted",
              payload: {
                personId: "c-1",
                ground: "accuracy-contested",
                categories: ["listed"],
                callsOff: [],
                restrictions: [
                  { ground: "accuracy-contested", categories: ["nested"], since: forgottenAt },
                  { ground: "accuracy-contested", categories: null, since: forgottenAt },
                ],
                recipients: [
                  {
                    port: "crm",
                    implementation: "mailchimp",
                    categories: ["told"],
                    retained: ["kept"],
                    presumed: false,
                  },
                ],
              },
            },
          },
          {
            personId: "c-1",
            eventId: "e-3",
            forgottenAt,
            categories: null,
            reason: "requested",
            disclosure: {
              port: "crm",
              implementation: "acme",
              recipient: "Acme",
              laws: { gdpr: { kind: "processor", transfer: null } },
              country: "ES",
              category: "disclosed",
            },
          },
          {
            personId: "c-1",
            eventId: "e-5",
            forgottenAt,
            categories: null,
            reason: "requested",
            restriction: {
              type: "ProcessingRestrictionLifted",
              payload: {
                personId: "c-1",
                grounds: ["objection-pending", "legal-claims"],
                categories: null,
                lifts: [
                  { by: "r-1", ground: "objection-pending", category: "lifted" },
                  { by: "r-2", ground: "legal-claims", category: null },
                ],
                restrictions: [],
              },
            },
          },
          {
            personId: "c-1",
            eventId: "e-4",
            forgottenAt,
            categories: null,
            reason: "requested",
            redaction: {
              events: [
                {
                  id: "o-1",
                  aggregateType: "order",
                  aggregateId: "o-1",
                  type: "OrderPlaced",
                  fields: ["address"],
                },
              ],
            },
          },
        ]);
      } finally {
        await ledger.close?.();
      }
      // As the version before left the storage's tables, where no entry recorded its categories.
      const table = (name: string) =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      await target.execute(`DELETE FROM ${table("personalCategories")}`);
      await target.execute(`DROP TABLE ${table("eventMarks")}`);
      await target.execute(`ALTER TABLE ${table("eventTypes")} DROP COLUMN "opened"`);
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "instance_id"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${OPENINGS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.personalKeys.recordedCategories()).toEqual([
          "disclosed",
          "forgotten",
          "kept",
          "lifted",
          "listed",
          "nested",
          "told",
        ]);
      });
    });

    it("records in the catalogue, at the version that marks openings, what a forget ledger in the same database names in the columns its own version has", async () => {
      const target = await create();
      await opened(target.adapter, async () => undefined);
      const ledger = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      try {
        await ledger.append([
          {
            personId: "c-1",
            eventId: "e-1",
            forgottenAt: "2026-01-01T00:00:00.000Z",
            categories: ["forgotten"],
            reason: "requested",
          },
        ]);
      } finally {
        await ledger.close?.();
      }
      // A ledger the storage's migration meets before its own, at a version before it kept
      // restrictions and disclosures.
      const table = (name: string) =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      await target.execute(`ALTER TABLE ${table("forgetLedger")} DROP COLUMN "restriction"`);
      await target.execute(`ALTER TABLE ${table("forgetLedger")} DROP COLUMN "disclosure"`);
      await target.execute(`DELETE FROM ${table("personalCategories")}`);
      await target.execute(`DROP TABLE ${table("eventMarks")}`);
      await target.execute(`ALTER TABLE ${table("eventTypes")} DROP COLUMN "opened"`);
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "instance_id"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${OPENINGS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.personalKeys.recordedCategories()).toEqual(["forgotten"]);
      });
    });

    it("adds, at its own version, the table of the forgotten persons each recipient was listed with, keeping everything else", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
      const shape = await shapeOf(target, dialect);
      await target.execute(
        `DROP TABLE "${storageTableNameFor({ prefix: target.prefix, table: "forgottenRecipients" })}"`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${FORGOTTEN_COUNTS[dialect]}`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(await storage.recipients.forgottenCounts()).toEqual([]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    for (const [key, when] of Object.entries(EARLIER_RECIPIENT_KEYS)) {
      it(`makes the disclosures and the counts again, empty, at the version that keeps the implementation, of a database from ${when}`, async () => {
        const target = await create();
        await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
        const shape = await shapeOf(target, dialect);
        const order = await recipientColumnsOf(target, dialect);
        await keptWithoutImplementation(target, key as keyof typeof EARLIER_RECIPIENT_KEYS);
        await target.execute(
          `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${
            key === "safeguard" ? FORGOTTEN_COUNTS[dialect] + 1 : KEPT_IMPLEMENTATIONS[dialect]
          }`,
        );
        const disclosure = {
          person: "c-1",
          port: "customer.mailer",
          implementation: "mailchimp",
          recipient: "Mailchimp",
          laws: { gdpr: { kind: "processor", transfer: null } } as const,
          country: "FR",
          category: "contact",
        };
        await opened(target.adapter, async (storage) => {
          expect(await storage.checkpointStore.get("projection:x")).toBe(3);
          expect(await storage.recipients.disclosures("c-1")).toEqual([]);
          expect(await storage.recipients.forgottenCounts()).toEqual([]);
          expect(
            await storage.recipients.disclose([disclosure], "2026-01-02T00:00:00.000Z"),
          ).toEqual([disclosure]);
        });
        expect(await shapeOf(target, dialect)).toEqual(shape);
        expect(await recipientColumnsOf(target, dialect)).toEqual(order);
        // A later start leaves what was disclosed since.
        await opened(target.adapter, async (storage) => {
          expect(await storage.recipients.disclosures("c-1")).toHaveLength(1);
        });
      });
    }

    it("makes the recipients declared again, empty, at the version that declares the implementation, of a database that declared ports alone", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
      const shape = await shapeOf(target, dialect);
      const recipients = recipientTableOf(target, "recipients");
      await target.execute(`DROP TABLE ${recipients}`);
      await target.execute(
        `CREATE TABLE ${recipients} ("port" TEXT NOT NULL PRIMARY KEY, "categories" TEXT NOT NULL, "presumed_through" BIGINT NOT NULL, "caught_up_through" BIGINT NOT NULL, "declared_at" TEXT NOT NULL)`,
      );
      await target.execute(
        `INSERT INTO ${recipients} VALUES ('customer.mailer', '["contact"]', 4, 4, '2026-01-01T00:00:00.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= ${DECLARED_IMPLEMENTATIONS[dialect]}`,
      );
      const declared = [
        { port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] },
      ];
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
        expect(await storage.recipients.declared()).toEqual([]);
        await storage.recipients.declare(declared, 7, "2026-01-02T00:00:00.000Z");
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
      // A later start leaves what was declared since.
      await opened(target.adapter, async (storage) => {
        expect(await storage.recipients.declared()).toMatchObject([
          { ...declared[0], presumedThrough: 7 },
        ]);
      });
    });

    it("reads a disclosure and a count kept with a field of a partial decision it does not know beside those it does", async () => {
      const target = await create();
      const adequacy = { safeguard: "adequacy", article: "45", regime: "US" };
      const decision = { decision: "d", celex: "c", covers: "o", condition: "n" };
      const under = (partialAdequacy: object) => ({
        gdpr: { kind: "processor", transfer: { ...adequacy, partialAdequacy } },
      });
      const before = JSON.stringify(under({ scope: "s", ...decision }));
      const laws = under(decision);
      await opened(target.adapter, async (storage) => {
        await target.execute(
          `INSERT INTO ${recipientTableOf(target, "disclosures")} ("person", "port", "implementation", "recipient", "country", "category", "first_at", "last_at", "laws") VALUES ('c-1', 'customer.mailer', 'mailchimp', 'Mailchimp', 'US', 'contact', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', '${before}')`,
        );
        await target.execute(
          `INSERT INTO ${recipientTableOf(target, "forgottenRecipients")} ("port", "implementation", "recipient", "country", "status", "category", "persons", "laws") VALUES ('customer.mailer', 'mailchimp', 'Mailchimp', 'US', 'disclosed', '', 1, '${before}')`,
        );
        expect(await storage.recipients.disclosures("c-1")).toEqual([
          expect.objectContaining({ laws }),
        ]);
        expect(await storage.recipients.forgottenCounts()).toEqual([
          expect.objectContaining({ laws }),
        ]);
      });
    });

    it("fails the read of a disclosure or count whose laws it cannot read, never reading one as a law that said nothing", async () => {
      const target = await create();
      const disclosures = recipientTableOf(target, "disclosures");
      const forgotten = recipientTableOf(target, "forgottenRecipients");
      await opened(target.adapter, async (storage) => {
        for (const laws of [
          "not json",
          "null",
          "[]",
          '{"gdpr":null}',
          '{"gdpr":{"kind":"processor"}}',
          '{"gdpr":{"kind":"processor","transfer":{"safeguard":"adequacy"}}}',
          '{"gdpr":{"kind":"anyone","transfer":null}}',
          '{"elsewhere":{"kind":"processor","transfer":null}}',
        ]) {
          await target.execute(
            `INSERT INTO ${disclosures} ("person", "port", "implementation", "recipient", "country", "category", "first_at", "last_at", "laws") VALUES ('c-1', 'customer.mailer', 'mailchimp', 'Mailchimp', 'US', 'contact', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', '${laws}')`,
          );
          await expect(storage.recipients.disclosures("c-1"), laws).rejects.toThrow(
            "The recipient store holds laws of Mailchimp of customer.mailer it cannot read",
          );
          await expect(storage.recipients.disclosuresOfMany(["c-1"]), laws).rejects.toThrow(
            "it cannot read",
          );
          await target.execute(`DELETE FROM ${disclosures}`);
          await target.execute(
            `INSERT INTO ${forgotten} ("port", "implementation", "recipient", "country", "status", "category", "persons", "laws") VALUES ('customer.mailer', 'mailchimp', 'Mailchimp', 'US', 'disclosed', '', 1, '${laws}')`,
          );
          await expect(storage.recipients.forgottenCounts(), laws).rejects.toThrow(
            "The recipient store holds laws of Mailchimp of customer.mailer it cannot read",
          );
          await target.execute(`DELETE FROM ${forgotten}`);
        }
      });
    });

    it("removes, at the fifth version of the checkpoints, the handled restore's position, which its one row names now", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.checkpointStore.set("runtime:restore-handled-at", 7);
        await storage.checkpointStore.set("runtime:restore-handled", 11);
        await storage.checkpointStore.set("projection:x", 3);
      });
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'checkpoints' AND "version" >= 5`,
      );
      await opened(target.adapter, async (storage) => {
        expect(await storage.checkpointStore.get("runtime:restore-handled-at")).toBe(0);
        expect(await storage.checkpointStore.get("runtime:restore-handled")).toBe(11);
        expect(await storage.checkpointStore.get("projection:x")).toBe(3);
      });
      expect(
        (await versionsOf(target)).filter(({ scope }) => scope === "checkpoints"),
      ).toHaveLength(CHECKPOINTS_LATEST);
    });

    it("adds, at migration 11, whom else a letter's and a failure's work read, naming nobody there before", async () => {
      const target = await create();
      await opened(target.adapter, async (storage) => {
        await storage.deadLetterStore.add({ ...testDeadLetter("d-1"), person: "ana" });
        await storage.subscriberFailures.record({
          subscriber: "orders",
          position: 1,
          eventId: "e-1",
          eventType: "OrderPlaced",
          person: "ana",
          errorName: "Error",
          errorMessage: "boom",
          failedAt: "2026-01-01T00:00:00.000Z",
        });
      });
      const shape = await shapeOf(target, dialect);
      const table = (name: "subscriberFailures" | "deadLetters") =>
        `"${storageTableNameFor({ prefix: target.prefix, table: name })}"`;
      const named = (name: "personRows" | "deadLetters") =>
        storageTableNameFor({ prefix: target.prefix, table: name });
      if (dialect === "sqlite") {
        for (const event of ["insert", "update", "delete"]) {
          await target.execute(`DROP TRIGGER "${named("personRows")}_dead_letter_reads_${event}"`);
        }
      } else {
        await target.execute(`DROP INDEX "${named("deadLetters")}_read_persons_idx"`);
      }
      await target.execute(`ALTER TABLE ${table("deadLetters")} DROP COLUMN "read_persons"`);
      await target.execute(`ALTER TABLE ${table("subscriberFailures")} DROP COLUMN "read_persons"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 11`,
      );
      await opened(target.adapter, async (storage) => {
        const letter = await storage.deadLetterStore.get("d-1");
        expect(letter).toMatchObject({ id: "d-1", person: "ana" });
        expect(letter).not.toHaveProperty("readPersons");
        expect(await storage.subscriberFailures.get("orders")).not.toHaveProperty("readPersons");
        await storage.deadLetterStore.add({ ...testDeadLetter("d-2"), readPersons: ["bea"] });
        expect(
          (await storage.deadLetterStore.listByPerson({ person: "bea" })).map(({ id }) => id),
        ).toEqual(["d-2"]);
      });
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("takes in a database the current tables were created in before they were versioned", async () => {
      const target = await create();
      await opened(target.adapter, (storage) => storage.checkpointStore.set("projection:x", 3));
      const shape = await shapeOf(target, dialect);
      await target.execute(`DROP TABLE ${schemaMigrationsTableFor(target.prefix)}`);
      expect(
        await opened(target.adapter, (storage) => storage.checkpointStore.get("projection:x")),
      ).toBe(3);
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("converts only what a table lacks, from a database between releases", async () => {
      const fresh = await create();
      await opened(fresh.adapter, async () => undefined);
      const target = await create();
      const letter = {
        ...testDeadLetter("dl-1"),
        errorMessage: '"already" encoded',
        errorStack: "Error: x\n    at f",
        lastFailedAt: "2026-01-02T00:00:00.000Z",
      };
      const claim = { handler: "order.notify", eventId: "e-1" };
      await opened(target.adapter, async (storage) => {
        await storage.deadLetterStore.add(letter);
        await storage.deadLetterStore.updateStatus("dl-1", "discarded", new Date("2026-03-01"));
        await storage.inboxLedger.tryClaim({ ...claim, now: new Date(), leaseMs: 1_000 });
        await storage.inboxLedger.fail({ ...claim, error: "ValidationError" });
      });
      const { deadLetters } = earlierTablesFor(target.prefix);
      await target.execute(`DROP TABLE ${schemaMigrationsTableFor(target.prefix)}`);
      await target.execute(`DROP INDEX "${deadLetters.slice(1, -1)}_resolved_idx"`);
      await target.execute(`ALTER TABLE ${deadLetters} DROP COLUMN "resolved_at"`);
      await opened(target.adapter, async (storage) => {
        expect(await storage.deadLetterStore.get("dl-1")).toEqual({
          ...letter,
          status: "discarded",
          resolvedAt: "2026-01-02T00:00:00.000Z",
        });
        expect(await storage.inboxLedger.get(claim)).toMatchObject({
          lastError: "ValidationError",
        });
      });
      expect(await shapeOf(target, dialect)).toEqual(await shapeOf(fresh, dialect));
    });

    it("refuses tables older than 0.2.0, which had to be created again since", async () => {
      const target = await create();
      const { inbox } = earlierTablesFor(target.prefix);
      await target.execute(
        `CREATE TABLE ${inbox} ("subscriber" TEXT NOT NULL, "event_id" TEXT NOT NULL, PRIMARY KEY ("subscriber", "event_id"))`,
      );
      const shape = await shapeOf(target, dialect);
      const refused = target.adapter.createStorage();
      await expect(refused).rejects.toBeInstanceOf(ConfigurationError);
      await expect(refused).rejects.toThrow(/before 0\.2\.0/);
      expect(await shapeOf(target, dialect)).toEqual(shape);
    });

    it("versions a forget ledger's table in its own scope where the ledger lives", async () => {
      const target = await create();
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await ledger.append([
          {
            personId: "p-1",
            eventId: "e-1",
            forgottenAt: "2026-01-01T00:00:00.000Z",
            categories: null,
            reason: "requested",
          },
        ]);
      } finally {
        await ledger.close?.();
      }
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual([
        { scope: "forget-ledger", version: 1 },
        { scope: "forget-ledger", version: 2 },
        { scope: "forget-ledger", version: 3 },
        { scope: "forget-ledger", version: 4 },
        { scope: "forget-ledger", version: 5 },
        { scope: "forget-ledger", version: 6 },
        { scope: "forget-ledger", version: 7 },
        { scope: "forget-ledger", version: 8 },
        { scope: "forget-ledger", version: 9 },
        { scope: "forget-ledger", version: 10 },
        { scope: "forget-ledger", version: 11 },
        { scope: "forget-ledger", version: 12 },
        { scope: "forget-ledger", version: 13 },
        { scope: "forget-ledger", version: 14 },
        { scope: "forget-ledger", version: 15 },
        { scope: "forget-ledger", version: 16 },
        { scope: "forget-ledger", version: 17 },
        { scope: "forget-ledger", version: 18 },
        { scope: "forget-ledger", version: 19 },
        { scope: "forget-ledger", version: 20 },
        { scope: "forget-ledger", version: 21 },
        { scope: "forget-ledger", version: 22 },
        { scope: "forget-ledger", version: 23 },
        { scope: "forget-ledger", version: 24 },
      ]);
    });

    it("moves what an app that names no tenant kept under the empty name to DEFAULT_TENANT, one of each", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const marks = forgetLedgerMarksTableFor(table);
      const fence = forgetLedgerFenceTableFor(table);
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      // As a release before the ninth version left them: the app that names no tenant under "",
      // and `bounda export-tenant default` under DEFAULT_TENANT, both of the same tenant.
      const entryRow = (tenant: string, eventId: string) =>
        `('${tenant}', '${eventId}', 'p-${eventId}', '2026-01-01T00:00:0${eventId.slice(-1)}.000Z')`;
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ${[
          entryRow("", "e-1"),
          entryRow("", "e-2"),
          entryRow(DEFAULT_TENANT, "e-2"),
          entryRow(DEFAULT_TENANT, "e-3"),
          entryRow("t-1", "e-4"),
        ].join(", ")}`,
      );
      await target.execute(
        `INSERT INTO ${marks} ("tenant", "name", "value") VALUES ('', 'restore', 5), ('', 'reconciled', 3), ('${DEFAULT_TENANT}', 'restore', 2), ('${DEFAULT_TENANT}', 'flushed', 7)`,
      );
      await target.execute(
        `INSERT INTO ${fence} ("scope", "tenant", "state", "since") VALUES ('', '${DEFAULT_TENANT}', 'frozen', '2026-01-01T00:00:00.000Z'), ('${DEFAULT_TENANT}', '${DEFAULT_TENANT}', 'frozen', '2026-01-02T00:00:00.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 9`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      try {
        expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual([
          "e-1",
          "e-2",
          "e-3",
        ]);
        const epoch = "1970-01-01T00:00:00.000Z";
        expect([
          await ledger.readMark("restore"),
          await ledger.readMark("reconciled"),
          await ledger.readMark("flushed"),
        ]).toEqual([
          [{ value: 5, raisedAt: epoch }],
          [{ value: 3, raisedAt: epoch }],
          [{ value: 7, raisedAt: epoch }],
        ]);
        expect(await ledger.fence.read()).toEqual({
          state: "frozen",
          tenant: DEFAULT_TENANT,
          since: "2026-01-01T00:00:00.000Z",
        });
      } finally {
        await ledger.close?.();
      }
      const left = await target.execute(
        `SELECT "tenant" FROM ${table} WHERE "tenant" = '' UNION ALL SELECT "tenant" FROM ${marks} WHERE "tenant" = '' UNION ALL SELECT "scope" FROM ${fence} WHERE "scope" = ''`,
      );
      expect(left).toEqual([]);
      expect(
        (await target.execute(`SELECT "event_id" FROM ${table} WHERE "tenant" = 't-1'`)).map(
          ({ event_id }) => event_id,
        ),
      ).toEqual(["e-4"]);
    });

    it("reads every entry written before the tenth version as committed, and keeps telling intentions apart after", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      // As a release before the tenth version left them: no column, and an entry per forgetting.
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "committed"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 10`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await ledger.append([
          {
            personId: "p-2",
            eventId: "e-2",
            forgottenAt: "2026-01-01T00:00:02.000Z",
            categories: null,
            reason: "requested",
            committed: false,
          },
        ]);
        expect(
          (await ledger.read({ limit: 10 })).map(({ eventId, committed }) => ({
            eventId,
            committed,
          })),
        ).toEqual([
          { eventId: "e-1", committed: undefined },
          { eventId: "e-2", committed: false },
        ]);
      } finally {
        await ledger.close?.();
      }
    });

    it("keeps where the database stood when an intention was written from the eleventh version, and nothing for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "reached"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at", "committed") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z', 0)`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 11`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const intention = {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          categories: null,
          reason: "requested" as const,
          committed: false as const,
          reached: { position: 9_007_199_254_740_000, generation: 3 },
        };
        await ledger.append([intention]);
        // Committed later, it keeps where the database stood.
        const { committed: _, reached: __, ...copied } = intention;
        await ledger.append([copied]);
        expect(await ledger.read({ limit: 10 })).toEqual([
          {
            personId: "p-1",
            eventId: "e-1",
            forgottenAt: "2026-01-01T00:00:01.000Z",
            categories: null,
            reason: "requested",
            committed: false,
          },
          { ...copied, reached: intention.reached },
        ]);
      } finally {
        await ledger.close?.();
      }
    });

    it("keeps the entry a record of a hand application applied from the fifteenth version, nothing for an entry before, and refuses one it cannot read", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "applied_again"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 15`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const record = {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          categories: null,
          reason: "requested" as const,
          appliedAgain: { eventId: "e-0", forgottenAt: "2025-12-01T00:00:00.000Z" },
        };
        await ledger.append([record]);
        expect(await ledger.read({ limit: 10 })).toEqual([
          {
            personId: "p-1",
            eventId: "e-1",
            forgottenAt: "2026-01-01T00:00:01.000Z",
            categories: null,
            reason: "requested",
          },
          record,
        ]);
      } finally {
        await ledger.close?.();
      }
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at", "applied_again") VALUES ('t-2', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z', '{"eventId":7}')`,
      );
      const other = await target.adapter.createForgetLedger({ tenant: "t-2" });
      try {
        await expect(other.read({ limit: 10 })).rejects.toThrow(
          "The forget ledger's entry e-1 records an application it cannot read",
        );
      } finally {
        await other.close?.();
      }
    });

    it("keeps what moves had ended under a forgetting's keys from the twentieth version, none for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "ended_moves"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 20`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const before = {
          personId: "p-1",
          eventId: "e-1",
          forgottenAt: "2026-01-01T00:00:01.000Z",
          categories: null,
          reason: "requested" as const,
        };
        const since = {
          ...before,
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          endedMoves: [
            { acceptedAt: "2025-12-01T00:00:00.000Z", category: "contact", records: ["e-0"] },
          ],
        };
        await ledger.append([since]);
        expect(await ledger.read({ limit: 10 })).toEqual([before, since]);
      } finally {
        await ledger.close?.();
      }
    });

    it("keeps that a forgetting waits for a lift from the twenty-second version, and nothing for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "waits_for_lift"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 22`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const before = {
          personId: "p-1",
          eventId: "e-1",
          forgottenAt: "2026-01-01T00:00:01.000Z",
          categories: null,
          reason: "requested" as const,
        };
        const since = {
          ...before,
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          committed: false as const,
          waitsForLift: true as const,
        };
        await ledger.append([since]);
        expect(await ledger.read({ limit: 10 })).toEqual([before, since]);
      } finally {
        await ledger.close?.();
      }
    });

    it("keeps what a forgetting did from the twenty-third version, and nothing for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "outcome"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 23`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const before = {
          personId: "p-1",
          eventId: "e-1",
          forgottenAt: "2026-01-01T00:00:01.000Z",
          categories: null,
          reason: "requested" as const,
        };
        const since = {
          ...before,
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          outcome: { forgotten: ["contact"], retained: ["orders"] },
        };
        await ledger.append([since]);
        expect(await ledger.read({ limit: 10 })).toEqual([before, since]);
      } finally {
        await ledger.close?.();
      }
    });

    it("keeps where what a forgetting's keys sealed was before from the twenty-fourth version, and nothing for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "origins"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 24`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const before = {
          personId: "p-1",
          eventId: "e-1",
          forgottenAt: "2026-01-01T00:00:01.000Z",
          categories: null,
          reason: "requested" as const,
        };
        const since = {
          ...before,
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          origins: [
            { category: "contact", field: "event:order.Placed:address", from: [null, "f-0"] },
          ],
        };
        await ledger.append([since]);
        expect(await ledger.read({ limit: 10 })).toEqual([before, since]);
      } finally {
        await ledger.close?.();
      }
    });

    it("adds, at migration 24, what moves ended under each key, nothing for a key made before", async () => {
      const target = await create();
      const keys = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "personalKeys" }),
      );
      const old = await target.adapter.createStorage();
      await old.personalKeys.add("p-1", "profile", testPersonalKey("1"));
      await old.close?.();
      await target.execute(`ALTER TABLE ${keys} DROP COLUMN "ended_moves"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 24`,
      );
      const { personalKeys, close } = await target.adapter.createStorage();
      try {
        const kept = {
          category: "profile",
          key: testPersonalKey("1"),
          retainedSince: null,
          lastActiveAt: null,
        };
        expect(await personalKeys.list("p-1")).toEqual([kept]);
        await personalKeys.noteEnded("p-1", "f-1", [
          { acceptedAt: "2025-12-01T00:00:00.000Z", category: "contact", records: ["e-0"] },
        ]);
        expect(await personalKeys.list("p-1")).toEqual([
          {
            ...kept,
            endedMoves: [
              { acceptedAt: "2025-12-01T00:00:00.000Z", category: "contact", records: ["e-0"] },
            ],
          },
        ]);
      } finally {
        await close?.();
      }
    });

    it("adds, at migration 25, where what each key seals was before, nothing for a key made before", async () => {
      const target = await create();
      const keys = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "personalKeys" }),
      );
      const old = await target.adapter.createStorage();
      await old.personalKeys.add("p-1", "profile", testPersonalKey("1"));
      await old.close?.();
      await target.execute(`ALTER TABLE ${keys} DROP COLUMN "origins"`);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'storage' AND "version" >= 25`,
      );
      const { personalKeys, close } = await target.adapter.createStorage();
      try {
        const kept = {
          category: "profile",
          key: testPersonalKey("1"),
          retainedSince: null,
          lastActiveAt: null,
        };
        expect(await personalKeys.list("p-1")).toEqual([kept]);
        await personalKeys.noteOrigins("p-1", "f-1", [
          { category: "profile", field: "event:order.Placed:address", from: [null, "f-0"] },
        ]);
        expect(await personalKeys.list("p-1")).toEqual([
          {
            ...kept,
            origins: [
              { category: "profile", field: "event:order.Placed:address", from: [null, "f-0"] },
            ],
          },
        ]);
      } finally {
        await close?.();
      }
    });

    it("keeps who asked for a change of restrictions from the eighteenth version, and nobody for an entry before", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      await target.execute(`ALTER TABLE ${table} DROP COLUMN "actor"`);
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('t-1', 'e-1', 'p-1', '2026-01-01T00:00:01.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 18`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const asked = {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: "2026-01-01T00:00:02.000Z",
          categories: null,
          reason: "requested" as const,
          restriction: {
            type: "ProcessingRestricted" as const,
            payload: {
              personId: "p-2",
              ground: "accuracy-contested" as const,
              categories: null,
              callsOff: [],
              restrictions: [],
            },
          },
          actor: "ops-ana",
          committed: false as const,
        };
        await ledger.append([asked]);
        expect(await ledger.read({ limit: 10 })).toEqual([
          {
            personId: "p-1",
            eventId: "e-1",
            forgottenAt: "2026-01-01T00:00:01.000Z",
            categories: null,
            reason: "requested",
          },
          asked,
        ]);
      } finally {
        await ledger.close?.();
      }
    });

    it("reads a mark raised before the twelfth version as raised at the epoch, and keeps every value with each time it was raised after", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const marks = forgetLedgerMarksTableFor(table);
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      // As the second version created it, a value per tenant and name.
      await target.execute(`DROP TABLE ${marks}`);
      await target.execute(forgetLedgerMarksStatement(table));
      await target.execute(
        `INSERT INTO ${marks} ("tenant", "name", "value") VALUES ('t-1', 'restore', 4)`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 12`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        expect(await ledger.readMark("restore")).toEqual([
          { value: 4, raisedAt: "1970-01-01T00:00:00.000Z" },
        ]);
        await ledger.raiseMark("restore", { value: 5, raisedAt: "2026-01-01T00:00:05.000Z" });
        await ledger.raiseMark("restore", { value: 5, raisedAt: "2026-01-01T00:00:06.000Z" });
        expect(await ledger.readMark("restore")).toEqual([
          { value: 5, raisedAt: "2026-01-01T00:00:05.000Z" },
          { value: 5, raisedAt: "2026-01-01T00:00:06.000Z" },
          { value: 4, raisedAt: "1970-01-01T00:00:00.000Z" },
        ]);
      } finally {
        await ledger.close?.();
      }
    });

    it("reads a mark raised before the twenty-first version as saying nothing of what a walk ended, and keeps it so", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const marks = forgetLedgerMarksTableFor(table);
      const raised = { value: 4, raisedAt: "2026-01-01T00:00:05.000Z" };
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.raiseMark("walked", raised);
      } finally {
        await migrated.close?.();
      }
      for (const column of ["ended", "ended_own"]) {
        await target.execute(`ALTER TABLE ${marks} DROP COLUMN "${column}"`);
      }
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 21`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        expect(await ledger.readMark("walked")).toEqual([raised]);
        await ledger.raiseMark("walked", { ...raised, ended: 5 });
        expect(await ledger.readMark("walked")).toEqual([raised]);
        const told = { ...raised, value: 5, ended: 5, endedOwn: true } as const;
        await ledger.raiseMark("walked", told);
        expect(await ledger.readMark("walked")).toEqual([told, raised]);
      } finally {
        await ledger.close?.();
      }
    });

    it("leaves every disclosure as it was kept across the thirteenth version, and refuses one written before disclosures kept the laws, which nothing derives any more", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const migrated = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        await migrated.read({ limit: 1 });
      } finally {
        await migrated.close?.();
      }
      const identity = {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
      };
      const scc = {
        safeguard: "standard-contractual-clauses",
        article: "46(2)(c)",
        regime: "US",
        partialAdequacy: null,
      } as const;
      const legacy = JSON.stringify({
        ...identity,
        kind: "processor",
        country: "US",
        transfer: scc,
        category: "contact",
      });
      // Kept with another regime than the lists give now: it stays as it was kept.
      const kept = {
        ...identity,
        country: "US",
        laws: { gdpr: { kind: "processor", transfer: { ...scc, regime: "EEA" } } },
        category: "a",
      };
      const within = { gdpr: { kind: "processor", transfer: null } };
      const insert = (rows: readonly (readonly [string, string, string | null])[]) =>
        target.execute(
          `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at", "disclosure") VALUES ${rows
            .map(
              ([tenant, eventId, disclosure]) =>
                `('${tenant}', '${eventId}', 'p-1', '2026-01-01T00:00:01.000Z', ${disclosure === null ? "NULL" : `'${disclosure}'`})`,
            )
            .join(", ")}`,
        );
      const text = JSON.stringify(kept);
      await insert([
        ["t-1", "e-1", JSON.stringify({ ...kept, laws: within, country: "FR" })],
        ["t-1", "e-2", text],
        ["t-1", "e-3", null],
        ["t-2", "e-1", legacy],
        ["t-3", "e-1", JSON.stringify({ ...identity, country: "US", category: 1 })],
        ["t-3", "e-2", "not json"],
      ]);
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 13`,
      );
      const ledger = await target.adapter.createForgetLedger({ tenant: "t-1" });
      try {
        const entry = (eventId: string) => ({
          personId: "p-1",
          eventId,
          forgottenAt: "2026-01-01T00:00:01.000Z",
          categories: null,
          reason: "requested",
        });
        expect(await ledger.read({ limit: 10 })).toEqual([
          { ...entry("e-1"), disclosure: { ...kept, country: "FR", laws: within } },
          { ...entry("e-2"), disclosure: kept },
          entry("e-3"),
        ]);
        // What the migration found it leaves as it was, whatever it held.
        const rows = await target.execute(
          `SELECT "tenant", "disclosure" FROM ${table} WHERE "tenant" <> 't-1' ORDER BY "tenant", "event_id"`,
        );
        expect(rows.map(({ disclosure }) => disclosure)).toEqual([
          legacy,
          JSON.stringify({ ...identity, country: "US", category: 1 }),
          "not json",
        ]);
      } finally {
        await ledger.close?.();
      }
      for (const tenant of ["t-2", "t-3"]) {
        const other = await target.adapter.createForgetLedger({ tenant });
        try {
          await expect(other.read({ limit: 10 })).rejects.toThrow(
            "The forget ledger's entry e-1 holds a disclosure it cannot read",
          );
        } finally {
          await other.close?.();
        }
      }
    });

    it("removes every disclosure written before disclosures kept the implementation, at the nineteenth version, and leaves every other entry, one it cannot read included", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      const read = async (tenant: string) => {
        const ledger = await target.adapter.createForgetLedger({ tenant });
        try {
          return (await ledger.read({ limit: 10 })).map(({ eventId }) => eventId);
        } finally {
          await ledger.close?.();
        }
      };
      await read("t-1");
      const before = {
        port: "customer.mailer",
        // Escaped as JSON keeps it, so it is no key.
        recipient: 'Mailchimp, "implementation": none',
        kind: "processor",
        country: "FR",
        transfer: null,
        category: "contact",
      };
      const { transfer: _, ...older } = before;
      const current = {
        port: before.port,
        implementation: "mailchimp",
        recipient: before.recipient,
        country: before.country,
        laws: { gdpr: { kind: before.kind, transfer: before.transfer } },
        category: before.category,
      };
      const rows: readonly (readonly [string, string, string | null])[] = [
        ["t-1", "e-1", JSON.stringify(before)],
        ["t-1", "e-2", JSON.stringify(current)],
        ["t-1", "e-3", JSON.stringify(older)],
        ["t-1", "e-4", null],
        ["t-2", "e-1", JSON.stringify(before)],
        ["t-3", "e-1", "not json"],
        ["t-4", "e-1", JSON.stringify({ ...current, implementation: 1 })],
      ];
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at", "disclosure") VALUES ${rows
          .map(
            ([tenant, eventId, disclosure]) =>
              `('${tenant}', '${eventId}', 'p-1', '2026-01-01T00:00:01.000Z', ${disclosure === null ? "NULL" : `'${disclosure}'`})`,
          )
          .join(", ")}`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 19`,
      );
      expect(await read("t-1")).toEqual(["e-2", "e-4"]);
      expect(await read("t-2")).toEqual([]);
      await expect(read("t-3")).rejects.toThrow();
      await expect(read("t-4")).rejects.toThrow(
        "The forget ledger's entry e-1 holds a disclosure it cannot read",
      );
    });

    // An open fence is no row; of two raised, the ninth version keeps the forgotten one, or of the
    // same state the earlier, under DEFAULT_TENANT.
    const frozenOn = (day: number): LegacyFence => ({ state: "frozen", day });
    const forgottenOn = (day: number): LegacyFence => ({ state: "forgotten", day });
    const fencePairs: readonly (readonly [
      string,
      LegacyFence | null,
      LegacyFence | null,
      LegacyFence | null,
    ])[] = [
      ["both open", null, null, null],
      ["frozen under the empty name, open under DEFAULT_TENANT", frozenOn(1), null, frozenOn(1)],
      [
        "forgotten under the empty name, open under DEFAULT_TENANT",
        forgottenOn(1),
        null,
        forgottenOn(1),
      ],
      ["open under the empty name, frozen under DEFAULT_TENANT", null, frozenOn(1), frozenOn(1)],
      [
        "open under the empty name, forgotten under DEFAULT_TENANT",
        null,
        forgottenOn(1),
        forgottenOn(1),
      ],
      ["both frozen, the empty name's earlier", frozenOn(1), frozenOn(2), frozenOn(1)],
      ["both frozen, DEFAULT_TENANT's earlier", frozenOn(2), frozenOn(1), frozenOn(1)],
      ["both frozen at once", frozenOn(1), frozenOn(1), frozenOn(1)],
      [
        "frozen under the empty name, forgotten under DEFAULT_TENANT",
        frozenOn(1),
        forgottenOn(2),
        forgottenOn(2),
      ],
      [
        "forgotten under the empty name, frozen under DEFAULT_TENANT",
        forgottenOn(2),
        frozenOn(1),
        forgottenOn(2),
      ],
      ["both forgotten, the empty name's earlier", forgottenOn(1), forgottenOn(2), forgottenOn(1)],
      ["both forgotten, DEFAULT_TENANT's earlier", forgottenOn(2), forgottenOn(1), forgottenOn(1)],
    ];
    it.each(fencePairs)(
      "keeps one fence of the tenant through the ninth version: %s",
      async (_, legacy, named, kept) => {
        const target = await create();
        const table = quoteIdentifier(
          storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
        );
        const fence = forgetLedgerFenceTableFor(table);
        const migrated = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
        try {
          await migrated.read({ limit: 1 });
        } finally {
          await migrated.close?.();
        }
        for (const [scope, raised] of [
          ["", legacy],
          [DEFAULT_TENANT, named],
        ] as const) {
          if (raised === null) continue;
          await target.execute(
            `INSERT INTO ${fence} ("scope", "tenant", "state", "since") VALUES ('${scope}', '${scope}', '${raised.state}', '${sinceOn(raised.day)}')`,
          );
        }
        await target.execute(
          `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 9`,
        );
        const ledger = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
        try {
          expect(await ledger.fence.read()).toEqual(
            kept === null
              ? { state: "open" }
              : { state: kept.state, tenant: DEFAULT_TENANT, since: sinceOn(kept.day) },
          );
        } finally {
          await ledger.close?.();
        }
        expect(await target.execute(`SELECT "scope" FROM ${fence}`)).toEqual(
          kept === null ? [] : [{ scope: DEFAULT_TENANT }],
        );
      },
    );

    it("keeps a tenant frozen through the ninth version when only DEFAULT_TENANT's fence was raised", async () => {
      const target = await create();
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: target.prefix, table: "forgetLedger" }),
      );
      // The database's fence and the tenant's keys in memory, the ledger in this database.
      const storage = memory();
      const boot = (tenant?: string) =>
        createApp({
          registry: { aggregates: {}, readModels: {} } as unknown as Registry,
          config: {
            storage,
            runtime: { personalData: { forgetLedger: { store: target.adapter } } },
          },
          clock: createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
          ...(tenant === undefined ? {} : { tenant }),
        });
      // What `bounda freeze-tenant default` raised over a release that kept the app that names no
      // tenant, and its entry, under the empty name.
      const named = await boot(DEFAULT_TENANT);
      await named.freezeTenant(DEFAULT_TENANT);
      await named.stop();
      await target.execute(
        `INSERT INTO ${table} ("tenant", "event_id", "person", "forgotten_at") VALUES ('', 'e-1', 'ana', '2026-01-01T00:00:00.000Z')`,
      );
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'forget-ledger' AND "version" >= 9`,
      );
      const unnamed = await boot();
      try {
        const parts: TenantExportPart[] = [];
        for await (const part of await unnamed.exportTenant(DEFAULT_TENANT)) parts.push(part);
        expect(
          parts.flatMap((part) => (part.kind === "forgetLedgerEntry" ? [part.entry.eventId] : [])),
        ).toEqual(["e-1"]);
        const ledger = await target.adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
        try {
          await expect(
            ledger.append([
              {
                personId: "bo",
                eventId: "e-2",
                forgottenAt: "2026-03-01T00:00:00.000Z",
                categories: null,
                reason: "requested",
              },
            ]),
          ).rejects.toBeInstanceOf(TenantFrozenError);
          expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual(["e-1"]);
        } finally {
          await ledger.close?.();
        }
      } finally {
        await unnamed.stop();
      }
    });

    it("versions a tenant key store's table in a database of its own, once it is first used", async () => {
      const target = await create();
      const store = await target.adapter.createTenantKeyStore();
      try {
        expect(await versionsOf(target).catch(() => [])).toEqual([]);
        expect(await store.get("acme")).toBeNull();
      } finally {
        await store.close?.();
      }
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual([
        { scope: "tenant-keys", version: 1 },
        { scope: "tenant-keys", version: 2 },
      ]);
    });

    it("takes a tenant key store's table from its first version, its records as they were, to the second, which a Bounda that keeps no retired keys refuses", async () => {
      const target = await create();
      const record = {
        store: "s-1",
        keys: [
          {
            kid: "t-1",
            fingerprint: "fp",
            key: "wrapped",
            wrappedBy: "m-1",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        forgotten: null,
      };
      const first = await target.adapter.createTenantKeyStore();
      try {
        expect(await first.put("acme", record, null)).toBe(true);
      } finally {
        await first.close?.();
      }
      // As the first version left it.
      await target.execute(
        `DELETE FROM ${schemaMigrationsTableFor(target.prefix)} WHERE "scope" = 'tenant-keys' AND "version" = 2`,
      );
      const migrated = await target.adapter.createTenantKeyStore();
      try {
        expect(await migrated.get("acme")).toEqual({ ...record, revision: 1 });
      } finally {
        await migrated.close?.();
      }
      expect(
        (await versionsOf(target))
          .filter(({ scope }) => scope === "tenant-keys")
          .map(({ version }) => version),
      ).toEqual([1, 2]);
      expect(await target.adapter.schemaVersions()).toContainEqual({
        scope: "tenant-keys",
        version: 2,
        latest: 2,
      });
    });

    it("versions the checkpoints of read models in a database of their own", async () => {
      const target = await create();
      const readModel = await target.adapter.createReadModel({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
      });
      await readModel.close();
      expect((await versionsOf(target)).map(({ scope, version }) => ({ scope, version }))).toEqual([
        { scope: "checkpoints", version: 1 },
        { scope: "checkpoints", version: 2 },
        { scope: "checkpoints", version: 3 },
        { scope: "checkpoints", version: 4 },
        { scope: "checkpoints", version: 5 },
        { scope: "checkpoints", version: 6 },
      ]);
    });
  });
};
