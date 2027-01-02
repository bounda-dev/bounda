import { describe, expect, it } from "vitest";
import { ConfigurationError, ReadOnlyError } from "../../contracts/errors.ts";
import type { SqlDatabase } from "./database.ts";
import {
  checkSchemasCurrent,
  readModelToRead,
  readOnlyDatabase,
  rowsAsDeclared,
} from "./read-only.ts";

const ROW = { id: 1 };
const db: SqlDatabase = {
  all: async () => [ROW],
  run: async () => undefined,
  write: async (work) => work({ all: db.all, run: db.run, raw: null }),
} as SqlDatabase;

describe("readOnlyDatabase", () => {
  it.each(["SELECT 1", " with x as (select 1) select * from x", "PRAGMA table_info(t)"])(
    "reads through %s",
    async (sql) => {
      expect(await readOnlyDatabase(db).all(sql, [])).toEqual([ROW]);
    },
  );

  it("refuses every write, one that returns rows too", async () => {
    const reads = readOnlyDatabase(db);
    for (const write of [
      () => reads.all("INSERT INTO t VALUES (1) RETURNING id", []),
      () => reads.run("DELETE FROM t", []),
      () => reads.write(async () => undefined),
    ]) {
      await expect(write()).rejects.toBeInstanceOf(ReadOnlyError);
    }
  });
});

describe("the tables an app opened only to be read finds", () => {
  const scope = (version: number) => [{ scope: "checkpoints", version, latest: 3 }];

  it("are read in this version, and refused in an older one or when there are none", () => {
    expect(() => checkSchemasCurrent(scope(3))).not.toThrow();
    expect(() => checkSchemasCurrent(scope(2))).toThrow(/are in version 2.*in version 3/);
    expect(() => checkSchemasCurrent(scope(0))).toThrow(
      /has none of Bounda's "checkpoints" tables/,
    );
  });

  it("read as empty for a read model no app created yet, and are refused in an older version", async () => {
    expect(await readModelToRead(db, scope(3)).all("SELECT 1", [])).toEqual([ROW]);
    expect(await readModelToRead(db, scope(0)).all("SELECT 1", [])).toEqual([]);
    expect(() => readModelToRead(db, scope(1))).toThrow(ConfigurationError);
  });
});

describe("rowsAsDeclared", () => {
  const over = (...answers: readonly (readonly string[] | Error)[]) => {
    const left = [...answers];
    const rows = rowsAsDeclared({
      readModel: "notes",
      db,
      statements: async () => {
        const answer = left.shift();
        if (answer === undefined) throw new Error("asked again");
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    return () => rows.all("SELECT 1", []);
  };

  it("reads the rows of a table as declared, looked at once", async () => {
    const read = over([]);
    expect(await read()).toEqual([ROW]);
    expect(await read()).toEqual([ROW]);
  });

  it("refuses them while the table lacks a field, or needs a rebuild, and no longer", async () => {
    const read = over(["ALTER TABLE"], new ConfigurationError("needs a rebuild"), []);
    await expect(read()).rejects.toThrow(/Read model "notes": its table does not have the fields/);
    await expect(read()).rejects.toThrow(/Read model "notes": its table does not have the fields/);
    expect(await read()).toEqual([ROW]);
  });

  it("tells a failure of the database as it is, and looks again after it", async () => {
    const read = over(new Error("connection lost"), []);
    await expect(read()).rejects.toThrow("connection lost");
    expect(await read()).toEqual([ROW]);
  });
});
