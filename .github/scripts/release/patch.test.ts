import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migratedByAPatch, stepsOf } from "./patch.ts";

const root = new URL("../../../", import.meta.url);
const file = (before: number, now: number) => ({ path: "a/migrations.ts", before, now });

describe("the migrations of a file", () => {
  it("are counted in every set of tables, on one line or several", () => {
    const source = `
      migrations: [
        { version: 1, migrate: (tx) => create(tx) },
        {
          version: 2,
          migrate: (tx) => add(tx),
        },
      ],
      migrations: [{ version: 1, migrate: (tx) => create(tx) }],
      const version: number = 3;`;
    expect(stepsOf(source)).toBe(3);
  });

  it("are found in each adapter that has its own", () => {
    for (const path of ["core/src/adapter/sqlite", "postgresql/src"]) {
      const source = readFileSync(new URL(`packages/${path}/migrations.ts`, root), "utf8");
      expect(stepsOf(source)).toBeGreaterThan(20);
    }
    expect(globSync("packages/*/src/**/migrations.ts", { cwd: root })).toHaveLength(3);
  });
});

describe("a patch", () => {
  it.each(["0.9.1", "0.10.12", "0.9.1-next.0"])(
    "such as %s names the files that migrate tables",
    (next) => {
      const files = [file(2, 3), { path: "b/migrations.ts", before: 4, now: 4 }];
      expect(migratedByAPatch({ next, files })).toEqual(["a/migrations.ts"]);
    },
  );

  it("may leave the tables as they are", () => {
    expect(migratedByAPatch({ next: "0.9.2", files: [file(3, 3)] })).toEqual([]);
  });

  it.each(["0.10.0", "1.0.0", "0.10.0-next.1"])("is not what %s is", (next) => {
    expect(migratedByAPatch({ next, files: [file(2, 3)] })).toEqual([]);
  });
});
