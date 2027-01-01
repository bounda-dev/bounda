/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { Table } from "../storage/table.ts";
import { type ContractRow, contractFields, tableContract } from "../testing/table.contract.ts";
import { type SqlTableBatch, withBatchedTable } from "./batched-table.ts";
import type { SqlTransaction } from "./database.ts";
import { postgresqlDialect, type SqlDialect, sqliteDialect } from "./dialect.ts";
import { columnsOf, createTableStatements } from "./read-model-schema.ts";
import { createSqlTable } from "./sql-table.ts";

interface Recording {
  readonly tx: SqlTransaction;
  readonly db: DatabaseSync;
  readonly statements: string[];
}

const open = (fields: FieldsRecord): Recording => {
  const db = new DatabaseSync(":memory:");
  const columns = columnsOf({ readModel: "rows", fields, dialect: sqliteDialect });
  for (const statement of createTableStatements({ table: "rows", columns })) db.exec(statement);
  const statements: string[] = [];
  const said = (sql: string): void => {
    statements.push((sql.match(/\b(?:SELECT|INSERT|UPDATE|DELETE)\b/) as RegExpMatchArray)[0]);
  };
  const tx: SqlTransaction = {
    raw: db,
    run: async (sql, params) => {
      said(sql);
      db.prepare(sql).run(...(params as SQLInputValue[]));
    },
    all: async (sql, params) => {
      said(sql);
      return db.prepare(sql).all(...(params as SQLInputValue[])) as Record<string, unknown>[];
    },
  };
  return { tx, db, statements };
};

interface Row {
  readonly id: string;
  readonly name?: string | undefined;
  readonly total: number;
  readonly tags?: readonly string[] | undefined;
  readonly at?: Date | undefined;
  readonly open?: boolean | undefined;
}

const fields = {
  id: f.string().primaryKey(),
  name: f.string().index().optional(),
  total: f.number(),
  tags: f.json<readonly string[]>().optional(),
  at: f.date().optional(),
  open: f.boolean().optional(),
};

const inBatch = <T>(
  { tx }: Pick<Recording, "tx">,
  work: (batch: SqlTableBatch<Row>) => Promise<T>,
): Promise<T> =>
  withBatchedTable<Row, T>(
    { readModel: "rows", table: "rows", fields, dialect: sqliteDialect, tx },
    work,
  );

const directly = ({ tx }: Pick<Recording, "tx">): Table<Row> =>
  createSqlTable<Row>({
    readModel: "rows",
    table: "rows",
    fields,
    dialect: sqliteDialect,
    executor: tx,
  });

const everyRow = (recording: Recording): Promise<readonly Row[]> =>
  directly(recording).findMany({ orderBy: { field: "id", direction: "asc" } });

// The batch's table, for a contract that takes one on its own.
const batchedContractTable = (): Promise<Table<ContractRow>> =>
  new Promise((resolve, reject) => {
    const { tx } = open(contractFields);
    withBatchedTable<ContractRow, void>(
      { readModel: "rows", table: "rows", fields: contractFields, dialect: sqliteDialect, tx },
      ({ table }) => {
        resolve(table);
        return new Promise(() => undefined);
      },
    ).catch(reject);
  });

describe("withBatchedTable", () => {
  tableContract({ create: batchedContractTable });

  it("writes what many calls wrote in one statement of each kind", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "old", total: 1 });
    await directly(recording).upsert({ id: "gone", total: 1 });
    await directly(recording).upsert({ id: "kept", total: 1 });
    recording.statements.length = 0;
    await inBatch(recording, async ({ table }) => {
      await table.upsert({ id: "a", total: 1 });
      await table.update({ id: "a" }, { name: "first" });
      await table.update({ id: "a" }, { total: 2 });
      await table.upsert({ id: "b", total: 3 });
      await table.insert({ id: "c", total: 4 });
      await table.insert({ id: "kept", total: 5 });
      await table.update({ id: "old" }, { total: 6 });
      await table.update({ id: "old" }, { name: "renamed" });
      await table.update({ id: "nobody" }, { total: 7, name: "none" });
      await table.delete({ id: "gone" });
      expect(recording.statements).toEqual([]);
    });
    expect(recording.statements).toEqual(["INSERT", "INSERT", "UPDATE", "DELETE"]);
    expect(await everyRow(recording)).toEqual([
      { id: "a", name: "first", total: 2 },
      { id: "b", total: 3 },
      { id: "c", total: 4 },
      { id: "kept", total: 1 },
      { id: "old", name: "renamed", total: 6 },
    ]);
  });

  it("reads a row once, and answers from it what the batch writes after", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "a", total: 1, at: new Date(0), tags: ["x"] });
    recording.statements.length = 0;
    await inBatch(recording, async ({ table }) => {
      for (let count = 0; count < 5; count += 1) {
        const known = await table.findOne({ id: "a" });
        await table.upsert({ ...(known as Row), total: (known?.total ?? 0) + 1 });
        const fresh = await table.findOne({ id: "b" });
        await table.upsert({ id: "b", total: (fresh?.total ?? 0) + 1 });
      }
      await table.delete({ id: "b" });
      expect(await table.findOne({ id: "b" })).toBeNull();
      await table.update({ id: "b" }, { total: 9 });
      await table.insert({ id: "b", total: 10 });
    });
    expect(recording.statements).toEqual(["SELECT", "SELECT", "INSERT"]);
    expect(await everyRow(recording)).toEqual([
      { id: "a", total: 6, at: new Date(0), tags: ["x"] },
      { id: "b", total: 10 },
    ]);
  });

  it("writes nothing for rows it only read", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "a", total: 1 });
    recording.statements.length = 0;
    await inBatch(recording, async ({ table }) => {
      await table.findOne({ id: "a" });
      await table.findOne({ id: "b" });
      await table.update({ id: "a" }, {});
    });
    expect(recording.statements).toEqual(["SELECT", "SELECT"]);
  });

  it("keeps what it was given, whatever becomes of the objects", async () => {
    const recording = open(fields);
    await inBatch(recording, async ({ table }) => {
      const tags = ["x"];
      const at = new Date(1_000);
      await table.upsert({ id: "a", total: 1, tags, at });
      tags.push("y");
      at.setTime(0);
      const read = await table.findOne({ id: "a" });
      expect(read).toEqual({ id: "a", total: 1, tags: ["x"], at: new Date(1_000) });
      read?.at?.setTime(0);
      expect((await table.findOne({ id: "a" }))?.at).toEqual(new Date(1_000));
    });
    expect(await everyRow(recording)).toEqual([
      { id: "a", total: 1, tags: ["x"], at: new Date(1_000) },
    ]);
  });

  it("fails the call that wrote what the table refuses, which may be caught", async () => {
    const recording = open(fields);
    await inBatch(recording, async ({ table }) => {
      await table.upsert({ id: "a", total: 1 });
      await expect(table.upsert({ id: "b" } as Row)).rejects.toThrow(/NOT NULL/);
      await expect(
        table.update({ id: "a" }, { total: null } as unknown as Partial<Row>),
      ).rejects.toThrow(/NOT NULL/);
      await expect(table.update({ id: "a" }, { other: 1 } as Partial<Row>)).rejects.toThrow(
        ConfigurationError,
      );
      await table.upsert({ id: "c", total: 3 });
    });
    expect((await everyRow(recording)).map(({ id }) => id)).toEqual(["a", "c"]);
  });

  it("fails every call after a statement the database failed, and the batch, though one is caught", async () => {
    const recording = open(fields);
    const lost = new Error("connection lost");
    const tx: SqlTransaction = { ...recording.tx, run: () => Promise.reject(lost) };
    await expect(
      inBatch({ tx }, async ({ table }) => {
        await table.upsert({ id: "a", total: 1 });
        await expect(table.count()).rejects.toBe(lost);
        for (const call of [
          () => table.upsert({ id: "b", total: 1 }),
          () => table.findOne({ id: "b" }),
          () => table.findMany(),
        ]) {
          await expect(call()).rejects.toBe(lost);
        }
      }),
    ).rejects.toBe(lost);
  });

  it("sends nothing more once the work throws", async () => {
    const recording = open(fields);
    const error = new Error("of the projection");
    await expect(
      inBatch(recording, async ({ table }) => {
        await table.upsert({ id: "a", total: 1 });
        throw error;
      }),
    ).rejects.toBe(error);
    expect(recording.statements).toEqual([]);
  });

  it("sends what it holds before the app's own SQL, and holds nothing back after the driver is taken", async () => {
    const recording = open(fields);
    await inBatch(recording, async ({ table, client, executor }) => {
      await table.upsert({ id: "a", total: 1 });
      expect(await client.get('SELECT * FROM "rows"')).toEqual({ id: "a", total: 1 });
      await table.update({ id: "a" }, { total: 2 });
      expect(await executor.all('SELECT "total" FROM "rows"', [])).toEqual([{ total: 2 }]);
      await table.update({ id: "a" }, { total: 3 });
      await executor.run('UPDATE "rows" SET "total" = "total" * 2', []);
      expect((await table.findOne({ id: "a" }))?.total).toBe(6);
      await table.update({ id: "a" }, { total: 7 });
      const raw = client.raw as DatabaseSync;
      const total = (): unknown => raw.prepare('SELECT "total" FROM "rows"').get()?.total;
      expect(total()).toBe(7);
      await table.update({ id: "a" }, { total: 8 });
      expect(total()).toBe(8);
      raw.exec('UPDATE "rows" SET "total" = 9');
      expect((await table.findOne({ id: "a" }))?.total).toBe(9);
    });
  });

  it("writes rows of a table with a unique field one by one, in order", async () => {
    const unique = { id: f.string().primaryKey(), seat: f.number().unique() };
    const { tx, db, statements } = open(unique);
    await withBatchedTable<{ id: string; seat: number }, void>(
      { readModel: "rows", table: "rows", fields: unique, dialect: sqliteDialect, tx },
      async ({ table }) => {
        await table.upsert({ id: "a", seat: 1 });
        await table.upsert({ id: "b", seat: 2 });
        await table.update({ id: "a" }, { seat: 3 });
        await table.update({ id: "b" }, { seat: 1 });
      },
    );
    expect(statements).toHaveLength(4);
    expect(db.prepare('SELECT "seat" FROM "rows" ORDER BY "id"').all()).toEqual([
      { seat: 3 },
      { seat: 1 },
    ]);
  });

  it("holds so many rows and no more, within the parameters a statement takes", async () => {
    const recording = open(fields);
    const bound: number[] = [];
    const tx: SqlTransaction = {
      ...recording.tx,
      run: (sql, params) => {
        bound.push(params.length);
        return recording.tx.run(sql, params);
      },
    };
    await inBatch({ tx }, async ({ table }) => {
      for (let row = 0; row < 999; row += 1) await table.upsert({ id: `${row}`, total: row });
      expect(bound).toEqual([]);
      await table.upsert({ id: "999", total: 999 });
      expect(bound.length).toBeGreaterThan(0);
      expect(Math.max(...bound)).toBeLessThanOrEqual(100);
    });
    expect(await directly(recording).count()).toBe(1_000);
  });

  it("gives the calls made without waiting the order they were made in", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "a", total: 1 });
    await inBatch(recording, async ({ table }) => {
      const [, , , read] = await Promise.all([
        table.insert({ id: "a", total: 2 }),
        table.update({ id: "a" }, { name: "x" }),
        table.upsert({ id: "b", total: 3 }),
        table.findOne({ id: "a" }),
        table.update({ id: "a" }, { total: 4 }),
        table.upsert({ id: "a", total: 5 }),
      ]);
      expect(read).toEqual({ id: "a", name: "x", total: 1 });
      expect(await table.findOne({ id: "a" })).toEqual({ id: "a", total: 5 });
    });
    expect(await everyRow(recording)).toEqual([
      { id: "a", total: 5 },
      { id: "b", total: 3 },
    ]);
  });

  it("tells PostgreSQL the type of every value, and reads a row that holds JSON from it", async () => {
    const statements: string[] = [];
    const tx: SqlTransaction = {
      raw: null,
      run: async (sql) => void statements.push(sql),
      all: async (sql) => {
        statements.push(sql);
        return [];
      },
    };
    const dialect: SqlDialect = postgresqlDialect;
    const json = { id: f.string().primaryKey(), tags: f.json<readonly string[]>().optional() };
    await withBatchedTable<{ id: string; tags?: readonly string[] }, void>(
      { readModel: "rows", table: "rows", fields: json, dialect, tx },
      async ({ table }) => {
        await table.upsert({ id: "a", tags: ["x"] });
        await table.update({ id: "b" }, { tags: ["y"] });
        await table.findOne({ id: "a" });
      },
    );
    expect(statements).toEqual([
      'INSERT INTO "rows" ("id", "tags") VALUES ($1::text, $2::jsonb) ON CONFLICT ("id") DO UPDATE SET "tags" = excluded."tags"',
      'WITH "given" ("key", "value_0") AS (VALUES ($1::text, $2::jsonb)) UPDATE "rows" SET "tags" = "given"."value_0" FROM "given" WHERE "rows"."id" = "given"."key"',
      'SELECT "id", "tags" FROM "rows" WHERE "id" = $1 LIMIT $2',
    ]);
  });

  it("finds rows by their key few to a statement on PostgreSQL, and inserts many", async () => {
    const bound: number[] = [];
    const tx: SqlTransaction = {
      raw: null,
      run: async (_, params) => void bound.push(params.length),
      all: async () => [],
    };
    const wide = { id: f.string().primaryKey(), total: f.number() };
    await withBatchedTable<{ id: string; total: number }, void>(
      { readModel: "rows", table: "rows", fields: wide, dialect: postgresqlDialect, tx },
      async ({ table }) => {
        for (let row = 0; row < 150; row += 1) {
          await table.upsert({ id: `new-${row}`, total: row });
          await table.update({ id: `old-${row}` }, { total: row });
          await table.delete({ id: `gone-${row}` });
        }
      },
    );
    expect(bound).toEqual([300, 200, 100, 100, 50]);
  });

  it("writes of a row it read only what changed, so what the app's own SQL stored stays", async () => {
    const recording = open(fields);
    recording.db.exec(`INSERT INTO "rows" ("id", "total", "at") VALUES ('a', 1, '2027-01-01')`);
    await inBatch(recording, async ({ table }) => {
      await table.findOne({ id: "a" });
      await table.update({ id: "a" }, { total: 2 });
      await table.update({ id: "a" }, { name: "x" });
      expect(await table.findOne({ id: "a" })).toEqual({
        id: "a",
        name: "x",
        total: 2,
        at: new Date("2027-01-01"),
      });
    });
    expect(recording.db.prepare('SELECT "total", "name", "at" FROM "rows"').get()).toEqual({
      total: 2,
      name: "x",
      at: "2027-01-01",
    });
  });

  it("holds no more text than it has room for", async () => {
    const recording = open(fields);
    await inBatch(recording, async ({ table }) => {
      const tags = ["x".repeat(400_000)];
      await table.upsert({ id: "a", total: 1, tags });
      await table.update({ id: "b" }, { tags });
      expect(recording.statements).toEqual([]);
      await table.insert({ id: "c", total: 1, tags });
      expect(recording.statements).toEqual(["INSERT", "INSERT", "UPDATE"]);
      await table.upsert({ id: "d", total: 1, tags });
      expect(recording.statements).toHaveLength(3);
    });
  });

  it("hands a call made once the work has ended to the driver, and keeps none of it", async () => {
    const recording = open(fields);
    let table: Table<Row> | undefined;
    await inBatch(recording, async (given) => {
      table = given.table;
    });
    await table?.upsert({ id: "late", total: 1 });
    expect(recording.statements).toEqual(["INSERT"]);
  });

  it("writes nothing of a work that failed, whatever is called after", async () => {
    const recording = open(fields);
    const failed = new Error("of the projection");
    let late: Parameters<Parameters<typeof inBatch>[1]>[0] | undefined;
    await expect(
      inBatch(recording, async (given) => {
        late = given;
        await given.table.upsert({ id: "held", total: 1 });
        throw failed;
      }),
    ).rejects.toBe(failed);
    await expect(late?.table.upsert({ id: "late", total: 1 })).rejects.toBe(failed);
    await expect(late?.table.findOne({ id: "held" })).rejects.toBe(failed);
    await expect(late?.executor.all("SELECT 1", [])).rejects.toBe(failed);
    expect(late?.client.raw).toBeDefined();
    expect(recording.statements).toEqual([]);
  });

  it("reads once a row that is not there, and one it was asked for twice", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "a", total: 1 });
    recording.statements.length = 0;
    await inBatch(recording, async ({ table }) => {
      for (let time = 0; time < 3; time += 1) {
        expect(await table.findOne({ id: "a" })).toEqual({ id: "a", total: 1 });
        expect(await table.findOne({ id: "b" })).toBeNull();
      }
      await table.update({ id: "a" }, { name: "x" });
      expect(await table.findOne({ id: "a" })).toEqual({ id: "a", name: "x", total: 1 });
    });
    expect(recording.statements).toEqual(["SELECT", "SELECT", "UPDATE"]);
  });

  it("does not keep a row it read while the batch wrote it", async () => {
    const recording = open(fields);
    await directly(recording).upsert({ id: "a", total: 1 });
    await inBatch(recording, async ({ table }) => {
      const [before] = await Promise.all([
        table.findOne({ id: "a" }),
        table.update({ total: 1 }, { total: 2 }),
      ]);
      expect(before).toEqual({ id: "a", total: 1 });
      expect(await table.findOne({ id: "a" })).toEqual({ id: "a", total: 2 });
    });
    await inBatch(recording, async ({ table }) => {
      await Promise.all([table.findOne({ id: "a" }), table.upsert({ id: "a", total: 3 })]);
      expect(await table.findOne({ id: "a" })).toEqual({ id: "a", total: 3 });
    });
    expect(await everyRow(recording)).toEqual([{ id: "a", total: 3 }]);
  });

  it("keeps no row it read past the text it has room for", async () => {
    const recording = open(fields);
    const tags = ["x".repeat(600_000)];
    await directly(recording).upsert({ id: "a", total: 1, tags });
    await directly(recording).upsert({ id: "b", total: 1, tags });
    recording.statements.length = 0;
    await inBatch(recording, async ({ table }) => {
      for (const id of ["a", "b", "a", "b"]) await table.findOne({ id });
    });
    expect(recording.statements).toEqual(["SELECT", "SELECT", "SELECT"]);
  });

  it.each([
    ["a number", f.number().primaryKey(), 1, []],
    ["a date", f.date().primaryKey(), new Date(0), ["INSERT"]],
  ])("holds the rows of a table whose key is %s, or does not", async (_, id, key, statements) => {
    const keyed = { id, total: f.number() };
    const recording = open(keyed);
    await withBatchedTable<{ id: unknown; total: number }, void>(
      { readModel: "rows", table: "rows", fields: keyed, dialect: sqliteDialect, tx: recording.tx },
      async ({ table }) => {
        await table.upsert({ id: key, total: 1 });
        expect(recording.statements).toEqual(statements);
        expect(await table.findOne({ id: key })).toEqual({ id: key, total: 1 });
      },
    );
  });

  it("answers from what it holds on PostgreSQL too, where no column is JSON", async () => {
    const statements: string[] = [];
    const tx: SqlTransaction = {
      raw: null,
      run: async (sql) => void statements.push(sql),
      all: async (sql) => {
        statements.push(sql);
        return [];
      },
    };
    const plain = { id: f.string().primaryKey(), total: f.number() };
    await withBatchedTable<{ id: string; total: number }, void>(
      { readModel: "rows", table: "rows", fields: plain, dialect: postgresqlDialect, tx },
      async ({ table }) => {
        await table.upsert({ id: "a", total: 1 });
        expect(await table.findOne({ id: "a" })).toEqual({ id: "a", total: 1 });
        expect(statements).toEqual([]);
      },
    );
  });

  it("fails every call once PostgreSQL refused a statement of its transaction", async () => {
    const refused = new Error("null value in column");
    const tx: SqlTransaction = {
      raw: null,
      run: async () => {
        throw refused;
      },
      all: async () => [],
    };
    await expect(
      withBatchedTable<Row, void>(
        { readModel: "rows", table: "rows", fields, dialect: postgresqlDialect, tx },
        async ({ table }) => {
          await expect(table.upsert({ id: "a" } as Row)).rejects.toBe(refused);
          await expect(table.upsert({ id: "b", total: 1 })).rejects.toBe(refused);
        },
      ),
    ).rejects.toBe(refused);
  });

  it("writes at once an indexed value too long for an index of PostgreSQL", async () => {
    const statements: string[] = [];
    const tx: SqlTransaction = {
      raw: null,
      run: async (sql) => void statements.push(sql),
      all: async () => [],
    };
    const indexed = { id: f.string().primaryKey(), tags: f.json<readonly string[]>().index() };
    await withBatchedTable<{ id: string; tags: readonly string[] }, void>(
      { readModel: "rows", table: "rows", fields: indexed, dialect: postgresqlDialect, tx },
      async ({ table }) => {
        await table.upsert({ id: "a", tags: ["x"] });
        await table.upsert({ id: "x".repeat(501), tags: [] });
        expect(statements).toHaveLength(2);
        await table.upsert({ id: "b", tags: ["x".repeat(600)] });
        expect(statements).toHaveLength(3);
      },
    );
  });

  // A linear congruential generator, so a failure names the seed that repeats it.
  const random = (seed: number) => {
    let state = seed;
    return (below: number): number => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
  };

  const VALUES: { readonly [Field in keyof Row]-?: readonly unknown[] } = {
    id: ["a", "b", "c", "d", "\ud800", "e\u0000f"],
    name: ["x", "", "\ud800", "x\u0000y", "é".repeat(600), undefined, null],
    total: [0, -0, 1.5, 1e300, Number.NaN, null, undefined],
    tags: [[], ["x"], ["\u0000"], Number.NaN, new Date(Number.NaN), undefined, null],
    at: [new Date(0), new Date("2027-01-01T00:00:00.001Z"), new Date(Number.NaN), undefined, null],
    open: [true, false, undefined, null],
  };

  it("leaves and answers what the table would on its own, whatever the calls", async () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      const pick = <Value>(values: readonly Value[]): Value => values[next(values.length)] as Value;
      // Mostly what the table takes, so the batch has something to hold.
      const valueFor = (field: keyof Row): unknown => pick(VALUES[field].slice(0, next(6) + 1));
      const some = (): Partial<Row> =>
        Object.fromEntries(
          (["name", "total", "tags", "at", "open"] as const)
            .filter(() => next(3) > 0)
            .map((field) => [field, valueFor(field)]),
        );
      const calls = Array.from({ length: 30 }, () => {
        const id = valueFor("id") as string;
        const row = { total: 1, ...some(), id } as Row;
        const patch = some();
        const condition = pick([{ id }, { id }, { id }, { name: "x" }, { id, total: 0 }]);
        return pick<(table: Table<Row>) => Promise<unknown>>([
          (table) => table.upsert(row),
          (table) => table.insert(row),
          (table) => table.insert(row),
          (table) => table.update(condition, patch),
          (table) => table.update(condition, patch),
          (table) => table.delete(condition),
          (table) => table.findOne({ id }),
          (table) => table.findOne({ id }),
          ...(next(4) === 0
            ? [
                (table: Table<Row>) => table.count(),
                (table: Table<Row>) =>
                  table.findMany({ orderBy: { field: "id", direction: "asc" } }),
              ]
            : []),
        ]);
      });
      const answersOf = async (table: Table<Row>): Promise<readonly unknown[]> => {
        const answers: unknown[] = [];
        for (const call of calls) {
          try {
            answers.push(await call(table));
          } catch (error) {
            answers.push(String(error));
          }
        }
        return answers;
      };
      const expected = open(fields);
      const batched = open(fields);
      const answers = await answersOf(directly(expected));
      expect(await inBatch(batched, ({ table }) => answersOf(table)), `seed ${seed}`).toEqual(
        answers,
      );
      expect(await everyRow(batched), `seed ${seed}`).toEqual(await everyRow(expected));
    }
  });
});
