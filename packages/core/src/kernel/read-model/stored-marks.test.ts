import { describe, expect, it } from "vitest";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import { sealedLayoutOf } from "./sealed-rows.ts";
import { withStoredMarks } from "./stored-marks.ts";

const layout = sealedLayoutOf({
  readModel: "cards",
  fields: {
    id: f.string().primaryKey(),
    customerId: f.string().person(),
    note: f.string().optional().personal(),
    city: f.string().optional().personal({ clear: true }),
  },
});

const setUp = async () => {
  const { table } = await memory().createReadModel<Record<string, unknown>>({
    name: "cards",
    fields: layout.stored,
    logger: silentLogger,
  });
  const row = (id: string, customerId: string, city: string, from?: string) =>
    table.insert({ id, customerId, city, city__key: `${customerId}-key`, city__from: from });
  await row("1", "bo", "Lima", 'a-1 "ana"');
  await row("2", "bo", "Quito");
  await row("3", "cy", "Lima");
  const asked: unknown[] = [];
  const marked = (rows: readonly Record<string, unknown>[]) =>
    withStoredMarks({
      layout,
      table: {
        findMany: (args) => {
          asked.push(args?.where);
          return table.findMany(args);
        },
      },
      rows,
    });
  return { asked, marked };
};

describe("withStoredMarks", () => {
  it("gives a value in the clear the key and the source its row has, by its primary key or by what it shows", async () => {
    const { marked } = await setUp();
    const copy = { city__key: "bo-key", city__from: 'a-1 "ana"' };
    const rows = [
      { id: "1", customerId: "bo", city: "Lima" },
      { id: "2", customerId: "bo", city: "Quito", city__key: "bo-key" },
      { customerId: "bo", city: "Lima" },
      { id: null, customerId: "cy", city: "Lima" },
    ];
    const own = (key: string) => ({ city__key: key, city__from: null });
    expect(await marked(rows)).toEqual([
      { ...rows[0], ...copy },
      { ...rows[1], ...own("bo-key") },
      { ...rows[2], ...copy },
      { ...rows[3], ...own("cy-key") },
    ]);
  });

  it("asks nothing for what a statement marked itself or shows no value in the clear, and leaves what is in no row", async () => {
    const { asked, marked } = await setUp();
    const rows = [
      { id: "1", customerId: "bo", city: "Lima", city__key: "k", city__from: null },
      { id: "1", customerId: "bo", city: null, note: "sealed" },
      { id: "1", city: "Lima" },
      { total: 3 },
    ];
    expect(await marked(rows)).toEqual(rows);
    expect(asked).toEqual([]);
    const strange = [{ id: "9", customerId: "bo", city: "Lima" }];
    expect(await marked(strange)).toEqual(strange);
    expect(asked).toEqual([{ id: { in: ["9"] } }]);
  });

  it("asks for many rows a statement at a time, and once for each", async () => {
    const { asked, marked } = await setUp();
    const ids = Array.from({ length: 95 }, (_, index) => `x-${index}`);
    await marked([...ids, ...ids].map((id) => ({ id, customerId: "bo", city: "Lima" })));
    expect(asked.map((where) => (where as { id: { in: unknown[] } }).id.in.length)).toEqual([
      90, 5,
    ]);
  });
});
