import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { RETAINED_KEY_PREFIX } from "../../adapter/storage/sealed-fields.ts";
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
    born: f.date().optional().personal({ clear: true }),
    tags: f.json().optional().personal({ clear: true }),
  },
});

type Stored = Readonly<Record<string, unknown>>;

const setUp = async (more: readonly Stored[] = []) => {
  const { table } = await memory().createReadModel<Record<string, unknown>>({
    name: "cards",
    fields: layout.stored,
    logger: silentLogger,
  });
  const row = (id: string, customerId: string, city: string, marks: Stored = {}) => ({
    id,
    customerId,
    city,
    city__key: `${customerId}-key`,
    ...marks,
  });
  const all = [
    row("1", "bo", "Lima", { city__from: 'a-1 "ana"' }),
    row("2", "bo", "Quito"),
    row("3", "cy", "Lima"),
    ...more,
  ];
  for (const one of all) await table.insert(one);
  const asked: unknown[] = [];
  const marked = (rows: readonly Stored[]) =>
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

const own = (key: string) => ({ city__key: key, city__from: null });
const COPY = { city__key: "bo-key", city__from: 'a-1 "ana"' };

describe("withStoredMarks", () => {
  it("gives a value in the clear the key and the source its row has, by its primary key or by what it shows", async () => {
    const { marked } = await setUp();
    const rows = [
      { id: "1", customerId: "bo", city: "Lima" },
      { id: "2", customerId: "bo", city: "Quito", city__key: "bo-key" },
      { customerId: "bo", city: "Lima" },
      { id: null, customerId: "cy", city: "Lima" },
    ];
    expect(await marked(rows)).toEqual([
      { ...rows[0], ...COPY },
      { ...rows[1], ...own("bo-key") },
      { ...rows[2], ...COPY },
      { ...rows[3], ...own("cy-key") },
    ]);
  });

  it("finds a JSON value by itself", async () => {
    const { marked } = await setUp([
      { id: "4", customerId: "bo", tags: { a: 1, b: [2] }, tags__key: "k", tags__from: 'c-1 "cy"' },
    ]);
    const row = { customerId: "bo", tags: { a: 1, b: [2] } };
    expect(await marked([row])).toEqual([{ ...row, tags__key: "k", tags__from: 'c-1 "cy"' }]);
  });

  it("takes nothing of a row that holds something else than what is shown beside its primary key", async () => {
    const { marked } = await setUp();
    const shown = { id: "2", customerId: "bo", city: "Lima" };
    const made = { id: "2", customerId: "bo", city: "QUITO" };
    const joined = { id: "2", customerId: "cy", city: "Quito" };
    expect(await marked([shown, made, joined])).toEqual([{ ...shown, ...COPY }, made, joined]);
  });

  it("puts together what alike rows say: nobody else's once one is the person's own, and in force once one is", async () => {
    const { marked } = await setUp();
    const row = { customerId: "bo", city: "Lima" };
    const alike = async (...more: readonly Stored[]) => {
      const { marked: of } = await setUp(
        more.map((marks, index) => ({
          id: `${index + 4}`,
          customerId: "bo",
          city: "Lima",
          city__key: "bo-key",
          ...marks,
        })),
      );
      const [found] = await of([row]);
      return [found?.city__key, found?.city__from];
    };
    expect(await marked([row])).toEqual([{ ...row, ...COPY }]);
    const both =
      'several:[{"person":"ana","fingerprint":"a-1"},{"person":"cy","fingerprint":"c-1"}]';
    expect(await alike({ city__from: 'c-1 "cy"' }, { city__from: 'a-1 "ana"' })).toEqual([
      "bo-key",
      both,
    ]);
    expect(await alike({})).toEqual(["bo-key", null]);
    expect(await alike({ city__key: undefined, city__from: 'c-1 "cy"' })).toEqual([
      "bo-key",
      'a-1 "ana"',
    ]);
    const kept = `${RETAINED_KEY_PREFIX}old`;
    const { marked: ofGone } = await setUp([
      { id: "4", customerId: "dan", city: "Lima", city__key: kept },
      { id: "5", customerId: "dan", city: "Lima", city__key: "forgotten" },
    ]);
    const dan = { customerId: "dan", city: "Lima" };
    expect(await ofGone([dan])).toEqual([{ ...dan, ...own(kept) }]);
    expect(await alike({ city__key: kept, city__from: 'a-1 "ana"' })).toEqual([
      "bo-key",
      'a-1 "ana"',
    ]);
  });

  it("keeps the source a statement answered, but for one the driver wrote over since", async () => {
    const copy = { customerId: "bo", city: "Lima", city__from: 'a-1 "ana"' };
    const over = { customerId: "bo", city: "Quito", city__from: 'c-1 "cy"' };
    const { marked } = await setUp([
      { id: "4", customerId: "bo", city: "Lima", city__key: "bo-key" },
      { id: "5", ...over },
    ]);
    const joined = { id: "4", ...copy, city__from: 'd-1 "dan"' };
    const { id: _, ...unnamed } = joined;
    expect(await marked([copy, over, joined, unnamed])).toEqual([
      { ...copy, city__key: "bo-key" },
      { ...over, ...own("bo-key") },
      { ...joined, city__key: "bo-key" },
      { ...unnamed, city__key: "bo-key" },
    ]);
  });

  it("finds a date and JSON the driver wrote in another form, and passes over a date that is none", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const { table } = await adapter.createReadModel<Record<string, unknown>>({
      name: "cards",
      fields: layout.stored,
      logger: silentLogger,
    });
    db.exec(
      `INSERT INTO bounda_rm_cards (id, customer_id, born, born__key, tags, tags__key, tags__from) VALUES ('1', 'bo', '2024-01-01', 'k', '{ "a": 1 }', 'k', 'a-1 "ana"')`,
    );
    const row = { customerId: "bo", born: new Date("2024-01-01"), tags: { a: 1 } };
    const none = { customerId: "bo", born: new Date("none") };
    expect(await withStoredMarks({ layout, table, rows: [row, none] })).toEqual([
      { ...row, born__key: "k", born__from: null, tags__key: "k", tags__from: 'a-1 "ana"' },
      none,
    ]);
  });

  it("reads every alike row, a page at a time", async () => {
    const many = Array.from({ length: 1_001 }, (_, index) => ({
      id: `x-${String(index).padStart(4, "0")}`,
      customerId: "dan",
      city: "Lima",
      city__key: "dan-key",
      city__from: index === 1_000 ? 'c-1 "cy"' : 'a-1 "ana"',
    }));
    const { asked, marked } = await setUp(many);
    const [found] = await marked([{ customerId: "dan", city: "Lima" }]);
    expect(found?.city__from).toContain("cy");
    expect(asked).toHaveLength(2);
  });

  it("asks nothing for what a statement marked itself or shows no value in the clear, and leaves what is in no row", async () => {
    const { asked, marked } = await setUp();
    const rows = [
      { id: "1", customerId: "bo", city: "Lima", ...COPY },
      { id: "1", customerId: "bo", city: null, note: "sealed" },
      { id: "1", city: "Lima" },
      { total: 3 },
    ];
    expect(await marked(rows)).toEqual(rows);
    expect(asked).toEqual([]);
    const strange = [{ id: "9", customerId: "bo", city: "Lugo" }];
    expect(await marked(strange)).toEqual(strange);
  });

  it("asks for many rows a statement at a time, and once for each", async () => {
    const { asked, marked } = await setUp();
    const ids = Array.from({ length: 50 }, (_, index) => `x-${index}`);
    await marked([...ids, ...ids].map((id) => ({ id, customerId: "bo", city: "Lima" })));
    expect(
      asked.flatMap((where) => {
        const { id } = where as { id?: { in: unknown[] } };
        return id === undefined ? [] : [id.in.length];
      }),
    ).toEqual([45, 5]);
  });
});
