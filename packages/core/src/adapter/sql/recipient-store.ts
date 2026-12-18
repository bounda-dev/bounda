import type { RecipientTransfer } from "../../modules/recipient.ts";
import {
  afterRename,
  type DeclaredRecipient,
  type Disclosure,
  declaredAfter,
  type ForgottenRecipient,
  type ForgottenRecipientStatus,
  mergedDeclaration,
  type ReceivedCategories,
  type RecipientStore,
  recipientKey,
  renames,
  type StoredDisclosure,
} from "../storage/recipient-store.ts";
import { storedTransferOf, transferText } from "../storage/recipient-transfer.ts";
import type { SqlDialect } from "./dialect.ts";
import { byteOrder } from "./order.ts";
import type { SqlExecutor } from "./sql-table.ts";

export interface CreateSqlRecipientStoreArgs {
  readonly db: SqlExecutor;
  /**
   * All three already quoted.
   */
  readonly disclosures: string;
  readonly recipients: string;
  readonly forgotten: string;
  readonly dialect: Pick<SqlDialect, "placeholder" | "name">;
}

export interface CreateSqlRecipientStoreFunction {
  (args: CreateSqlRecipientStoreArgs): RecipientStore;
}

const DISCLOSURE_COLUMNS = `"person", "port", "implementation", "recipient", "kind", "country", "category", "first_at", "last_at", "transfer"`;

const DISCLOSURE_KEY = `"person", "port", "implementation", "recipient", "kind", "country", "transfer", "category"`;

// A person's disclosures in the order the memory store lists them: the transfers to one recipient
// of one category from the first.
const disclosureOrder = (byCode: string): string =>
  `"port"${byCode}, "implementation"${byCode}, "recipient"${byCode}, "category"${byCode}, "first_at", "kind"${byCode}, "country"${byCode}, "transfer"${byCode}`;

// `none` is what the column holds for no transfer.
const transferOfColumn = (
  value: unknown,
  none: null | "",
  row: Readonly<Record<string, unknown>>,
): RecipientTransfer | null => {
  if (value === none) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    // Left undefined, which no transfer is.
  }
  const transfer = storedTransferOf(parsed);
  if (transfer === null || transfer === undefined) {
    throw new Error(
      `The recipient store holds a transfer to ${String(row.recipient)} of ${String(row.port)} it cannot read`,
    );
  }
  return transfer;
};

const storedDisclosure = (row: Readonly<Record<string, unknown>>): StoredDisclosure => ({
  person: String(row.person),
  port: String(row.port),
  implementation: String(row.implementation),
  recipient: String(row.recipient),
  kind: String(row.kind),
  country: String(row.country),
  transfer: transferOfColumn(row.transfer, "", row),
  category: String(row.category),
  firstAt: String(row.first_at),
  lastAt: String(row.last_at),
});

const DECLARED_COLUMNS = `"port", "implementation", "categories", "presumed_through", "caught_up_through", "declared_at"`;

// The implementation is part of the key, which holds no null: `''` stands for none.
const declaredRecipient = (row: Readonly<Record<string, unknown>>): DeclaredRecipient => ({
  port: String(row.port),
  implementation: row.implementation === "" ? null : String(row.implementation),
  categories: JSON.parse(String(row.categories)) as readonly string[],
  presumedThrough: Number(row.presumed_through),
  caughtUpThrough: Number(row.caught_up_through),
  declaredAt: String(row.declared_at),
});

const FORGOTTEN_COLUMNS = `"port", "implementation", "recipient", "kind", "country", "status", "category", "persons", "transfer"`;

const FORGOTTEN_KEY = `"port", "implementation", "recipient", "kind", "country", "transfer", "status", "category"`;

// A count's transfer and category are part of its key, which holds no null: `''` stands for none.
const forgottenRecipient = (row: Readonly<Record<string, unknown>>): ForgottenRecipient => ({
  port: String(row.port),
  implementation: String(row.implementation),
  recipient: String(row.recipient),
  kind: String(row.kind),
  country: String(row.country),
  transfer: transferOfColumn(row.transfer, "", row),
  status: String(row.status) as ForgottenRecipientStatus,
  category: row.category === "" ? null : String(row.category),
  persons: Number(row.persons),
});

// Within the hundred parameters a Durable Object's SQLite binds to one statement.
const PERSONS_PER_STATEMENT = 90;

/**
 * `RecipientStore` on the SQL SQLite and PostgreSQL both speak. A disclosure is inserted with
 * `ON CONFLICT DO NOTHING` first, so two writers recording the same one tell which of them added
 * it, and its last time moved forward after.
 */
export const createSqlRecipientStore: CreateSqlRecipientStoreFunction = ({
  db,
  disclosures,
  recipients,
  forgotten,
  dialect,
}) => {
  const p = dialect.placeholder;
  const byCode = byteOrder(dialect);
  const inDisclosureOrder = disclosureOrder(byCode);
  const declared = async (): Promise<readonly DeclaredRecipient[]> =>
    (
      await db.all(
        `SELECT ${DECLARED_COLUMNS} FROM ${recipients} ORDER BY "port"${byCode}, "implementation"${byCode}`,
        [],
      )
    ).map(declaredRecipient);
  return {
    disclose: async (rows, at) => {
      const added: Disclosure[] = [];
      for (const row of rows) {
        const inserted = await db.all(
          `INSERT INTO ${disclosures} (${DISCLOSURE_COLUMNS}) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}) ON CONFLICT (${DISCLOSURE_KEY}) DO NOTHING RETURNING "person"`,
          [
            row.person,
            row.port,
            row.implementation,
            row.recipient,
            row.kind,
            row.country,
            row.category,
            at,
            at,
            transferText(row.transfer) ?? "",
          ],
        );
        if (inserted.length === 1) {
          added.push(row);
          continue;
        }
        await db.run(
          `UPDATE ${disclosures} SET "last_at" = ${p(1)} WHERE "person" = ${p(2)} AND "port" = ${p(3)} AND "implementation" = ${p(4)} AND "recipient" = ${p(5)} AND "kind" = ${p(6)} AND "country" = ${p(7)} AND "transfer" = ${p(8)} AND "category" = ${p(9)} AND "last_at" < ${p(10)}`,
          [
            at,
            row.person,
            row.port,
            row.implementation,
            row.recipient,
            row.kind,
            row.country,
            transferText(row.transfer) ?? "",
            row.category,
            at,
          ],
        );
      }
      return added;
    },
    disclosuresOfMany: async (persons) => {
      const listed = new Map<string, StoredDisclosure[]>();
      const distinct = [...new Set(persons)];
      for (let start = 0; start < distinct.length; start += PERSONS_PER_STATEMENT) {
        const chunk = distinct.slice(start, start + PERSONS_PER_STATEMENT);
        const rows = await db.all(
          `SELECT ${DISCLOSURE_COLUMNS} FROM ${disclosures} WHERE "person" IN (${chunk.map((_, index) => p(index + 1)).join(", ")}) ORDER BY "person"${byCode}, ${inDisclosureOrder}`,
          chunk,
        );
        for (const row of rows) {
          const disclosure = storedDisclosure(row);
          listed.set(disclosure.person, [...(listed.get(disclosure.person) ?? []), disclosure]);
        }
      }
      return listed;
    },
    disclosures: async (person) =>
      (
        await db.all(
          `SELECT ${DISCLOSURE_COLUMNS} FROM ${disclosures} WHERE "person" = ${p(1)} ORDER BY ${inDisclosureOrder}`,
          [person],
        )
      ).map(storedDisclosure),
    forget: async (person, categories) => {
      if (categories === null) {
        await db.run(`DELETE FROM ${disclosures} WHERE "person" = ${p(1)}`, [person]);
        return;
      }
      for (const category of categories) {
        await db.run(
          `DELETE FROM ${disclosures} WHERE "person" = ${p(1)} AND "category" = ${p(2)}`,
          [person, category],
        );
      }
    },
    declare: async (ports, position, at) => {
      const held = await declared();
      for (const port of ports) {
        const row = declaredAfter({ held, declared: port, position, at });
        if (row === null) continue;
        const categories = JSON.stringify(row.categories);
        await db.run(
          `INSERT INTO ${recipients} (${DECLARED_COLUMNS}) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}) ON CONFLICT ("port", "implementation") DO UPDATE SET "categories" = ${p(7)}`,
          [
            row.port,
            row.implementation ?? "",
            categories,
            row.presumedThrough,
            row.caughtUpThrough,
            row.declaredAt,
            categories,
          ],
        );
      }
      return declared();
    },
    declared,
    presumeThrough: async (position) => {
      await db.run(
        `UPDATE ${recipients} SET "presumed_through" = ${p(1)} WHERE "presumed_through" < ${p(2)} AND "implementation" <> ''`,
        [position, position],
      );
    },
    rename: async (rename) => {
      const { from, to } = rename;
      const later = (column: string, table: string) =>
        `CASE WHEN excluded."${column}" > ${table}."${column}" THEN excluded."${column}" ELSE ${table}."${column}" END`;
      const earlier = (column: string, table: string) =>
        `CASE WHEN excluded."${column}" < ${table}."${column}" THEN excluded."${column}" ELSE ${table}."${column}" END`;
      // The implementation a moved row is kept under: a whole port's keep theirs.
      const target = to.implementation === undefined ? [to.port] : [to.port, to.implementation];
      const kept = to.implementation === undefined ? `"implementation"` : p(2);
      const source =
        from.implementation === undefined ? [from.port] : [from.port, from.implementation];
      const moved = (first: number) =>
        `"port" = ${p(first)}${from.implementation === undefined ? "" : ` AND "implementation" = ${p(first + 1)}`}`;
      await db.run(
        `INSERT INTO ${disclosures} (${DISCLOSURE_COLUMNS}) SELECT "person", ${p(1)}, ${kept}, "recipient", "kind", "country", "category", "first_at", "last_at", "transfer" FROM ${disclosures} WHERE ${moved(target.length + 1)} ON CONFLICT (${DISCLOSURE_KEY}) DO UPDATE SET "first_at" = ${earlier("first_at", disclosures)}, "last_at" = ${later("last_at", disclosures)}`,
        [...target, ...source],
      );
      await db.run(`DELETE FROM ${disclosures} WHERE ${moved(1)}`, source);
      const rows = await declared();
      for (const former of rows.filter((row) => renames(rename, row))) {
        const successor = afterRename(rename, former);
        const here = [former.port, former.implementation ?? ""];
        const there = [successor.port, successor.implementation ?? ""];
        const held = rows.find(
          ({ port, implementation }) =>
            port === successor.port && implementation === successor.implementation,
        );
        if (held === undefined) {
          await db.run(
            `UPDATE ${recipients} SET "port" = ${p(1)}, "implementation" = ${p(2)} WHERE "port" = ${p(3)} AND "implementation" = ${p(4)}`,
            [...there, ...here],
          );
          continue;
        }
        const merged = mergedDeclaration(former, held);
        if (merged === null) continue;
        // Never back: a `presumeThrough` outside the append lock, or a `caughtUp`, may have moved
        // the row forward since it was read.
        const forward = (column: string, held: string, merged: string) =>
          `CASE WHEN "${column}" > ${held} THEN "${column}" ELSE ${merged} END`;
        await db.run(
          `UPDATE ${recipients} SET "categories" = ${p(1)}, "presumed_through" = ${forward("presumed_through", p(2), p(3))}, "caught_up_through" = ${forward("caught_up_through", p(4), p(5))} WHERE "port" = ${p(6)} AND "implementation" = ${p(7)}`,
          [
            JSON.stringify(merged.categories),
            merged.presumedThrough,
            merged.presumedThrough,
            merged.caughtUpThrough,
            merged.caughtUpThrough,
            ...there,
          ],
        );
        await db.run(
          `DELETE FROM ${recipients} WHERE "port" = ${p(1)} AND "implementation" = ${p(2)}`,
          here,
        );
      }
      await db.run(
        `INSERT INTO ${forgotten} (${FORGOTTEN_COLUMNS}) SELECT ${p(1)}, ${kept}, "recipient", "kind", "country", "status", "category", "persons", "transfer" FROM ${forgotten} WHERE ${moved(target.length + 1)} ON CONFLICT (${FORGOTTEN_KEY}) DO UPDATE SET "persons" = ${forgotten}."persons" + excluded."persons"`,
        [...target, ...source],
      );
      await db.run(`DELETE FROM ${forgotten} WHERE ${moved(1)}`, source);
    },
    caughtUp: async ({ port, implementation }, position) => {
      await db.run(
        `UPDATE ${recipients} SET "caught_up_through" = ${p(1)} WHERE "port" = ${p(2)} AND "implementation" = ${p(3)} AND "caught_up_through" < ${p(4)}`,
        [position, port, implementation, position],
      );
    },
    summary: async () =>
      (
        await db.all(
          `SELECT "port", "implementation", COUNT(DISTINCT "person") AS "persons" FROM ${disclosures} GROUP BY "port", "implementation" ORDER BY "port"${byCode}, "implementation"${byCode}`,
          [],
        )
      ).map((row) => ({
        port: String(row.port),
        implementation: String(row.implementation),
        persons: Number(row.persons),
      })),
    countForgotten: async (counts) => {
      for (const counted of counts) {
        await db.run(
          `INSERT INTO ${forgotten} (${FORGOTTEN_COLUMNS}) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}) ON CONFLICT (${FORGOTTEN_KEY}) DO UPDATE SET "persons" = ${forgotten}."persons" + excluded."persons"`,
          [
            counted.port,
            counted.implementation,
            counted.recipient,
            counted.kind,
            counted.country,
            counted.status,
            counted.category ?? "",
            counted.persons,
            transferText(counted.transfer) ?? "",
          ],
        );
      }
    },
    forgottenCounts: async () =>
      (await db.all(`SELECT ${FORGOTTEN_COLUMNS} FROM ${forgotten}`, [])).map(forgottenRecipient),
    received: async () => {
      const received = new Map<string, ReceivedCategories>();
      for (const row of await db.all(
        `SELECT "port", "implementation", "category" FROM ${disclosures} GROUP BY "port", "implementation", "category" ORDER BY "port"${byCode}, "implementation"${byCode}, "category"${byCode}`,
        [],
      )) {
        const address = { port: String(row.port), implementation: String(row.implementation) };
        const key = recipientKey(address);
        received.set(key, {
          ...address,
          categories: [...(received.get(key)?.categories ?? []), String(row.category)],
        });
      }
      return [...received.values()];
    },
    // The limit is written out: a Durable Object's SQLite binds a number as a real, which LIMIT
    // refuses.
    personsOf: async ({ port, implementation, after, limit }) =>
      (
        await db.all(
          `SELECT "person" FROM ${disclosures} WHERE "port" = ${p(1)} AND "implementation" = ${p(2)}${after === null ? "" : ` AND "person"${byCode} > ${p(3)}`} GROUP BY "person" ORDER BY "person"${byCode} LIMIT ${Math.max(0, Math.trunc(limit))}`,
          after === null ? [port, implementation] : [port, implementation, after],
        )
      ).map((row) => String(row.person)),
  };
};

export interface ForgottenRecipientsTableStatementFunction {
  (table: string): string;
}

// The counts of forgotten persons by recipient, which migration 12 of SQLite's storage tables and
// 13 of PostgreSQL's add.
export const forgottenRecipientsTableStatement: ForgottenRecipientsTableStatementFunction = (
  table,
) => `CREATE TABLE IF NOT EXISTS ${table} (
    "port" TEXT NOT NULL,
    "implementation" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "persons" BIGINT NOT NULL,
    "transfer" TEXT NOT NULL,
    PRIMARY KEY ("port", "implementation", "recipient", "kind", "country", "transfer", "status", "category")
  )`;

export interface DisclosuresTableStatementFunction {
  (table: string): string;
}

// The primary key leads with the person, which `disclosures` and `forget` read by, and holds the
// recipient's identity and the transfer, so each transfer is a disclosure of its own; no transfer is
// `''` there.
export const disclosuresTableStatement: DisclosuresTableStatementFunction = (
  table,
) => `CREATE TABLE IF NOT EXISTS ${table} (
    "person" TEXT NOT NULL,
    "port" TEXT NOT NULL,
    "implementation" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "first_at" TEXT NOT NULL,
    "last_at" TEXT NOT NULL,
    "transfer" TEXT NOT NULL,
    PRIMARY KEY ("person", "port", "implementation", "recipient", "kind", "country", "transfer", "category")
  )`;

export interface RecipientsTableStatementFunction {
  (table: string): string;
}

// As this version keeps it, by port and implementation: the migration that added them makes the
// table again.
export const recipientsTableStatement: RecipientsTableStatementFunction = (table) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "port" TEXT NOT NULL,
    "implementation" TEXT NOT NULL,
    "categories" TEXT NOT NULL,
    "presumed_through" BIGINT NOT NULL,
    "caught_up_through" BIGINT NOT NULL,
    "declared_at" TEXT NOT NULL,
    PRIMARY KEY ("port", "implementation")
  )`;

export interface RecipientTablesStatementsFunction {
  (tables: { readonly disclosures: string; readonly recipients: string }): readonly string[];
}

// Migration 6 of the storage tables, on both engines.
export const recipientTablesStatements: RecipientTablesStatementsFunction = ({
  disclosures,
  recipients,
}) => [disclosuresTableStatement(disclosures), recipientsTableStatement(recipients)];
