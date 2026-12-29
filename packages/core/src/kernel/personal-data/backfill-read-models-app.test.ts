import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { DispatchResult } from "../../contracts/command.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { GENERATION_INTERVAL_MS } from "../shared/restores.ts";
import { ledgerFor } from "../test-support.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS } from "./backfill.ts";

const START = new Date("2026-05-01T00:00:00.000Z");

// What the `held` query waits for once it read, while a test holds it.
let holding: { readonly reached: () => void; readonly released: Promise<void> } | null = null;

const hold = (): { readonly reached: Promise<void>; readonly release: () => void } => {
  let reached = (): void => {};
  let release = (): void => {};
  holding = {
    reached: () => reached(),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  return {
    reached: new Promise<void>((resolve) => {
      reached = resolve;
    }),
    release: () => release(),
  };
};

interface DirectoryRow {
  readonly customerId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

interface Marks {
  readonly email: boolean;
  readonly phone: boolean;
}

// The fields the event marks personal besides the name, which it always does. A `plain` directory
// keeps them as any other column; a `clear` one marks the email personal in the clear and deletes
// the row of a person forgotten.
const registryOf = (marks: Marks, directory: "plain" | "clear"): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                email: marks.email ? personal(z.string()) : notPersonal(z.string()),
                phone: marks.phone ? personal(z.string()) : notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  name: notPersonal(z.string()),
                  email: notPersonal(z.string()),
                  phone: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { name: string; email: string; phone: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [
                events.customerRegistered?.({
                  name: command.payload.name,
                  email: command.payload.email,
                  phone: command.payload.phone,
                }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      directory: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            customerId: f.string().primaryKey().person(),
            name: f.string().optional().personal(),
            email:
              directory === "clear"
                ? f.string().optional().personal({ clear: true })
                : f.string().optional().notPersonal(),
            phone: f.string().optional().notPersonal(),
          }),
        },
        projections: {
          customer: {
            customerRegistered: {
              project: ({
                event,
                table,
              }: {
                event: {
                  aggregateId: string;
                  payload: { name: string | null; email: string | null; phone: string | null };
                };
                table: Table<DirectoryRow>;
              }) =>
                table.upsert({
                  customerId: event.aggregateId,
                  name: event.payload.name,
                  email: event.payload.email,
                  phone: event.payload.phone,
                }),
            },
          },
          ...(directory === "clear"
            ? {
                bounda: {
                  personalDataForgotten: {
                    project: ({
                      event,
                      table,
                    }: {
                      event: { payload: { personId: string } };
                      table: Table<DirectoryRow>;
                    }) => table.delete({ customerId: event.payload.personId }),
                  },
                },
              }
            : {}),
        },
        queries: {
          everyone: {
            handler: ({ table }: { table: Table<DirectoryRow> }) =>
              table.findMany({ orderBy: { field: "customerId", direction: "asc" } }),
          },
          held: {
            handler: async ({ table }: { table: Table<DirectoryRow> }) => {
              const rows = await table.findMany({
                orderBy: { field: "customerId", direction: "asc" },
              });
              const held = holding;
              holding = null;
              held?.reached();
              await held?.released;
              return rows;
            },
          },
        },
      },
    },
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

interface StartArgs {
  readonly storage: Adapter;
  readonly marks: Marks;
  // `null` for an app without it.
  readonly directory: "plain" | "clear" | null;
  // The directory's database, when it has one of its own.
  readonly own?: Adapter;
  readonly clock?: ReturnType<typeof createFixedClock>;
  readonly batchSize?: number;
}

const start = async ({ storage, marks, directory, own, clock, batchSize }: StartArgs) => {
  starts += 1;
  const app = await createApp({
    registry:
      directory === null
        ? { ...registryOf(marks, "plain"), readModels: {} }
        : registryOf(marks, directory),
    config: {
      storage,
      ...(own === undefined ? {} : { readModels: { directory: own } }),
      runtime: {
        personalData: { forgetLedger: { store: ledgerFor(storage) } },
        ...(batchSize === undefined ? {} : { dispatcher: { batchSize } }),
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: clock ?? createFixedClock(START),
  });
  stops.push(() => app.stop());
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  const queries = app.queries as unknown as Record<string, () => Promise<readonly DirectoryRow[]>>;
  return { app, commands, queries };
};

const UNMARKED: Marks = { email: false, phone: false };

interface Copy {
  // Tables first.
  readonly schema: readonly string[];
  readonly rows: ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;
}

const tablesOf = (db: DatabaseSync): readonly string[] =>
  (
    db
      .prepare(`SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`)
      .all() as { name: string }[]
  ).map(({ name }) => name);

const copyOf = (db: DatabaseSync): Copy => ({
  schema: (
    db
      .prepare(
        `SELECT "sql" FROM sqlite_master WHERE "name" LIKE 'bounda_%' AND "sql" IS NOT NULL ORDER BY "type" <> 'table'`,
      )
      .all() as { sql: string }[]
  ).map(({ sql }) => sql),
  rows: new Map(
    tablesOf(db).map((name) => [
      name,
      db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, SQLInputValue>[],
    ]),
  ),
});

// As the file put back: a table the copy lacks, a rebuild's shadow say, is gone.
const restore = (db: DatabaseSync, copy: Copy): void => {
  db.exec("BEGIN IMMEDIATE");
  for (const table of tablesOf(db)) db.exec(`DROP TABLE "${table}"`);
  for (const statement of copy.schema) db.exec(statement);
  for (const [table, rows] of copy.rows) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  db.exec("COMMIT");
};

// `others` registered before them, so the backfill seals near the end of the stream.
const forgottenBeforeMarks = async (storage: Adapter, own?: Adapter, others = 0): Promise<void> => {
  const before = await start({
    storage,
    marks: UNMARKED,
    directory: "plain",
    ...(own === undefined ? {} : { own }),
  });
  for (let other = 0; other < others; other += 1) {
    await before.commands.registerCustomer?.({
      customerId: `o-${String(other).padStart(2, "0")}`,
      name: "Other",
      email: `other-${other}@example.com`,
      phone: "000",
    });
  }
  await before.commands.registerCustomer?.({
    customerId: "c-1",
    name: "Ada",
    email: "ada@example.com",
    phone: "111",
  });
  await before.app.forget("c-1");
  await before.commands.registerCustomer?.({
    customerId: "c-2",
    name: "Grace",
    email: "grace@example.com",
    phone: "222",
  });
  await before.app.forget("c-2");
  await before.commands.registerCustomer?.({
    customerId: "c-2",
    name: "Grace",
    email: "grace@again.example",
    phone: "333",
  });
  await before.app.runUntilIdle();
  expect(
    (await before.queries.everyone?.())?.filter(({ customerId }) => customerId.startsWith("c-")),
  ).toEqual([
    { customerId: "c-1", email: "ada@example.com", phone: "111" },
    { customerId: "c-2", name: "Grace", email: "grace@again.example", phone: "333" },
  ]);
  await before.app.stop();
};

const MARKED: Marks = { email: true, phone: false };

// The directory once the backfill sealed Ada's email for good and the directory was rebuilt.
const SEALED = [
  { customerId: "c-1", phone: "111" },
  { customerId: "c-2", name: "Grace", email: "grace@again.example", phone: "333" },
];

// The directory's columns change with the marks, which the memory adapter keeps as they were.
describe("a field marked after a person was forgotten, on SQLite", () => {
  it("leaves no read model serving what the backfill sealed for good", async () => {
    const { adapter } = createNodeSqliteAdapter();
    await forgottenBeforeMarks(adapter);

    const clock = createFixedClock(START);
    const after = await start({ storage: adapter, marks: MARKED, directory: "clear", clock });
    await after.app.runUntilIdle();
    // The code before may still run until then, and its table waits for the events it may write.
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await after.app.runUntilIdle();

    expect(await after.queries.everyone?.()).toEqual([
      { customerId: "c-2", name: "Grace", email: "grace@again.example", phone: "333" },
    ]);
    const tables = JSON.stringify(await adapter.inspect());
    expect(tables).not.toContain("ada@example.com");
  });

  // A pass of the worker looks for read models left behind before the backfill walks.
  it("serves none of it on the sealing instance before its worker passes again", async () => {
    const { adapter } = createNodeSqliteAdapter();
    await forgottenBeforeMarks(adapter);
    const checkpoints = (await adapter.createStorage()).checkpointStore;

    const clock = createFixedClock(START);
    const after = await start({ storage: adapter, marks: MARKED, directory: "clear", clock });
    for (let pass = 0; (await checkpoints.get("read-models:last-settled")) === 0; pass += 1) {
      expect(pass).toBeLessThan(20);
      await after.app.runUntilIdle({ maxPasses: 1 });
    }

    await expect(after.queries.everyone?.()).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
    });
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await after.app.runUntilIdle();
    expect(await after.queries.everyone?.()).toEqual([
      { customerId: "c-2", name: "Grace", email: "grace@again.example", phone: "333" },
    ]);
  });

  // Sealing appends no event: the stream back at a copy from before a seal still holds every
  // event the directory's own database projected, and is sealed again from there.
  it("leaves none of it served once the stream went back to a copy from before an earlier seal", async () => {
    const stream = createNodeSqliteAdapter();
    const { adapter: own } = createNodeSqliteAdapter();
    await forgottenBeforeMarks(stream.adapter, own);
    const copy = copyOf(stream.db);

    const phone = await start({
      storage: stream.adapter,
      own,
      marks: { email: false, phone: true },
      directory: "plain",
    });
    await phone.app.runUntilIdle();
    expect(JSON.stringify(await phone.queries.everyone?.())).not.toContain("111");
    await phone.app.stop();
    restore(stream.db, copy);

    const clock = createFixedClock(START);
    const both = await start({
      storage: stream.adapter,
      own,
      marks: { email: true, phone: true },
      directory: "plain",
      clock,
    });
    await both.app.runUntilIdle();
    clock.advance(BACKFILL_FOLLOW_INTERVAL_MS);
    await both.app.runUntilIdle();

    expect(JSON.stringify(await both.queries.everyone?.())).not.toContain("ada@example.com");
  });

  // A seal made again from the copy takes a mark the directory's table was not filled after, so
  // as many seals as before do not pass it, whoever made them: as code without the read model, in
  // a rolling deploy, or an instance whose step ran just before the stream went back and whose
  // sweep runs after.
  it.each([
    ["an instance started since", false],
    ["an instance that served it before", true],
  ])(
    "leaves none of it served on %s once code without the read model sealed as often from the copy",
    async (_, before) => {
      const stream = createNodeSqliteAdapter();
      const { adapter: own } = createNodeSqliteAdapter();
      await forgottenBeforeMarks(stream.adapter, own);
      const copy = copyOf(stream.db);
      const checkpoints = (await stream.adapter.createStorage()).checkpointStore;

      const phone = await start({
        storage: stream.adapter,
        own,
        marks: { email: false, phone: true },
        directory: "plain",
      });
      await phone.app.runUntilIdle();
      expect(JSON.stringify(await phone.queries.everyone?.())).toContain("ada@example.com");
      await phone.app.stop();
      const both = () =>
        start({
          storage: stream.adapter,
          own,
          marks: { email: true, phone: true },
          directory: "plain",
        });
      // Before its backfill runs, the email is not sealed yet.
      const serving = before ? await both() : null;
      if (serving !== null) {
        expect(JSON.stringify(await serving.queries.everyone?.())).toContain("ada@example.com");
      }
      restore(stream.db, copy);

      const without = await start({
        storage: stream.adapter,
        marks: { email: true, phone: true },
        directory: null,
      });
      await without.app.runUntilIdle();
      await without.app.stop();
      expect(
        (await checkpoints.list()).filter(({ subscriber }) =>
          subscriber.startsWith("read-models:sealed-for-good:"),
        ),
      ).toHaveLength(1);

      const reading = serving ?? (await both());
      const served = await reading.queries.everyone?.().catch((error: unknown) => error);
      await reading.app.runUntilIdle();

      expect(JSON.stringify(served)).not.toContain("ada@example.com");
      expect(JSON.stringify(await reading.queries.everyone?.())).not.toContain("ada@example.com");
    },
  );

  // Sealing appends no event, and neither does the rebuild after it: a copy of the directory's
  // database from before the seal stands at the same checkpoint as the table rebuilt since, but
  // was filled before the seal.
  it.each([
    ["no event appended since", false],
    ["an event appended since", true],
  ])(
    "leaves none of it served on the instance that served the directory once its own database alone went back to a copy from before the seal, %s",
    async (_, appended) => {
      const stream = createNodeSqliteAdapter();
      const own = createNodeSqliteAdapter();
      await forgottenBeforeMarks(stream.adapter, own.adapter);
      const copy = copyOf(own.db);

      const after = await start({
        storage: stream.adapter,
        own: own.adapter,
        marks: MARKED,
        directory: "plain",
      });
      await after.app.runUntilIdle();
      expect(await after.queries.everyone?.()).toEqual(SEALED);
      const lin = { customerId: "c-3", name: "Lin", email: "lin@example.com", phone: "444" };
      if (appended) {
        await after.commands.registerCustomer?.(lin);
        await after.app.runUntilIdle();
      }
      restore(own.db, copy);

      const served = await after.queries.everyone?.().catch((error: unknown) => error);
      await after.app.runUntilIdle();

      expect(served).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "directory" });
      expect(await after.queries.everyone?.()).toEqual(appended ? [...SEALED, lin] : SEALED);
    },
  );

  // A copy of the database taken while the rebuild after the seal ran, once nothing else wrote,
  // holds the table as it was before the seal under the stream's own counter of restores.
  it.each([
    ["at once", false],
    ["once the counter of restores moved past the rebuild", true],
  ])(
    "leaves none of it served once the database went back under the running app to a copy taken while the rebuild after the seal ran, restored %s",
    async (_, later) => {
      const { adapter, db } = createNodeSqliteAdapter();
      // The rebuild takes a few passes, and ends after the backfill's last.
      await forgottenBeforeMarks(adapter, undefined, 30);
      const checkpoints = (await adapter.createStorage()).checkpointStore;
      const rebuilding = async (): Promise<boolean> =>
        (await checkpoints.list()).some(({ subscriber }) =>
          subscriber.startsWith("rebuild:directory:"),
        );
      const clock = createFixedClock(START);
      const after = await start({
        storage: adapter,
        marks: MARKED,
        directory: "plain",
        clock,
        batchSize: 1,
      });
      // A pass whose worker did nothing it counts, its slice of the rebuild aside, ends the
      // backfill.
      let copy: Copy | null = null;
      for (let pass = 0; copy === null; pass += 1) {
        expect(pass).toBeLessThan(100);
        clock.advance(GENERATION_INTERVAL_MS);
        const { idle } = await after.app.runUntilIdle({ maxPasses: 1 });
        if (idle && (await rebuilding())) copy = copyOf(db);
      }
      for (let pass = 0; await rebuilding(); pass += 1) {
        expect(pass).toBeLessThan(10);
        await after.app.runUntilIdle({ maxPasses: 1 });
      }
      const ours = async () =>
        (await after.queries.everyone?.())?.filter(({ customerId }) => customerId.startsWith("c-"));
      expect(await ours()).toEqual(SEALED);
      if (later) {
        clock.advance(GENERATION_INTERVAL_MS);
        await after.app.runUntilIdle({ maxPasses: 1 });
      }
      restore(db, copy);

      const served = await after.queries.everyone?.().catch((error: unknown) => error);
      await after.app.runUntilIdle();

      expect(served).toMatchObject({
        code: later ? "RESTORE_UNRECONCILED" : "READ_MODEL_RESTORING",
      });
      expect(await ours()).toEqual(SEALED);
      expect((await after.app.status()).restoresFound).toBe(later ? 1 : 0);
    },
  );

  type Started = Awaited<ReturnType<typeof start>>;

  // Neither the seal nor the rebuild after it appends an event: the copy rebuilt again while a
  // read of it was under way stands at the checkpoint, and with the seals, of the table rebuilt
  // before, which the instance found past them all.
  it.each<[string, (reading: Started, other: Started) => Promise<unknown>]>([
    ["its worker", (reading) => reading.app.runUntilIdle()],
    [
      "its next reads",
      async (reading) => {
        await expect(reading.queries.everyone?.()).rejects.toMatchObject({
          code: "READ_MODEL_RESTORING",
        });
        expect(await reading.queries.everyone?.()).toEqual(SEALED);
      },
    ],
    ["another instance", (_, other) => other.app.runUntilIdle()],
  ])(
    "refuses a read of the directory's own database gone back to a copy from before the seal, once %s rebuilt it before the read answered",
    async (_, rebuild) => {
      const stream = createNodeSqliteAdapter();
      const own = createNodeSqliteAdapter();
      await forgottenBeforeMarks(stream.adapter, own.adapter);
      const copy = copyOf(own.db);
      const instance = () =>
        start({ storage: stream.adapter, own: own.adapter, marks: MARKED, directory: "plain" });
      const reading = await instance();
      await reading.app.runUntilIdle();
      const other = await instance();
      await other.app.runUntilIdle();
      expect(await reading.queries.everyone?.()).toEqual(SEALED);
      expect(await other.queries.everyone?.()).toEqual(SEALED);
      restore(own.db, copy);

      const { reached, release } = hold();
      const served = reading.queries.held?.().catch((error: unknown) => error);
      await reached;
      await rebuild(reading, other);
      release();

      expect(await served).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "directory" });
      expect(await reading.queries.everyone?.()).toEqual(SEALED);
    },
  );

  it("serves a read under way while another instance appended and projected", async () => {
    const stream = createNodeSqliteAdapter();
    const own = createNodeSqliteAdapter();
    await forgottenBeforeMarks(stream.adapter, own.adapter);
    const instance = () =>
      start({ storage: stream.adapter, own: own.adapter, marks: MARKED, directory: "plain" });
    const reading = await instance();
    await reading.app.runUntilIdle();
    const writing = await instance();
    await writing.app.runUntilIdle();

    const { reached, release } = hold();
    const served = reading.queries.held?.();
    await reached;
    await writing.commands.registerCustomer?.(LIN);
    await writing.app.runUntilIdle();
    await reading.app.runUntilIdle();
    release();

    expect(await served).toEqual(SEALED);
  });
});

const ADA = { customerId: "c-1", name: "Ada", email: "ada@example.com", phone: "111" };
const LIN = { customerId: "c-3", name: "Lin", email: "lin@example.com", phone: "444" };

// The directory keeps the email in the clear, and deletes the row of a person forgotten.
describe("a read under way of the directory's own database, on SQLite", () => {
  it("is refused once the database went back behind the stream, though projected back before the read answered", async () => {
    const stream = createNodeSqliteAdapter();
    const own = createNodeSqliteAdapter();
    const reading = await start({
      storage: stream.adapter,
      own: own.adapter,
      marks: UNMARKED,
      directory: "clear",
    });
    await reading.commands.registerCustomer?.(ADA);
    await reading.app.runUntilIdle();
    const copy = copyOf(own.db);
    await reading.app.forget("c-1");
    await reading.app.runUntilIdle();
    restore(own.db, copy);

    const { reached, release } = hold();
    const served = reading.queries.held?.().catch((error: unknown) => error);
    await reached;
    await reading.app.runUntilIdle();
    release();

    expect(await served).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "directory" });
    expect(await reading.queries.everyone?.()).toEqual([]);
  });

  it("is refused once the database held what another stream wrote, though emptied and projected again before the read answered", async () => {
    const elsewhere = createNodeSqliteAdapter();
    const elsewhereOwn = createNodeSqliteAdapter();
    const there = await start({
      storage: elsewhere.adapter,
      own: elsewhereOwn.adapter,
      marks: UNMARKED,
      directory: "clear",
    });
    await there.commands.registerCustomer?.(ADA);
    await there.app.runUntilIdle();
    const copy = copyOf(elsewhereOwn.db);
    const stream = createNodeSqliteAdapter();
    const own = createNodeSqliteAdapter();
    const reading = await start({
      storage: stream.adapter,
      own: own.adapter,
      marks: UNMARKED,
      directory: "clear",
    });
    await reading.commands.registerCustomer?.(LIN);
    await reading.app.runUntilIdle();
    restore(own.db, copy);

    const { reached, release } = hold();
    const served = reading.queries.held?.().catch((error: unknown) => error);
    await reached;
    await reading.app.runUntilIdle();
    release();

    expect(await served).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "directory" });
    expect(await reading.queries.everyone?.()).toEqual([LIN]);
  });

  type Instance = Awaited<ReturnType<typeof start>>;

  // The copy stands at the checkpoint, and with the table, it held before the forgetting: once
  // projected back, nothing the reading instance compares differs.
  it.each<[string, (reading: Instance, other: Instance) => Promise<unknown>]>([
    ["another instance's pass", (_, other) => other.app.runUntilIdle()],
    [
      "the reading instance's catch-up after a command, which compares nothing,",
      async (reading) => {
        const registered = (await reading.commands.registerCustomer?.(LIN)) as DispatchResult;
        await reading.app.catchUpReadModels({ through: registered });
      },
    ],
  ])(
    "is refused once the database went back behind the stream, though %s projected it back before the read answered",
    async (_, projectBack) => {
      const stream = createNodeSqliteAdapter();
      const own = createNodeSqliteAdapter();
      const instance = () =>
        start({ storage: stream.adapter, own: own.adapter, marks: UNMARKED, directory: "clear" });
      const reading = await instance();
      const other = await instance();
      await reading.commands.registerCustomer?.(ADA);
      await reading.app.runUntilIdle();
      await other.app.runUntilIdle();
      const copy = copyOf(own.db);
      await reading.app.forget("c-1");
      await reading.app.runUntilIdle();
      await other.app.runUntilIdle();
      expect(await reading.queries.everyone?.()).toEqual([]);
      restore(own.db, copy);

      const { reached, release } = hold();
      const served = reading.queries.held?.().catch((error: unknown) => error);
      await reached;
      await projectBack(reading, other);
      release();

      expect(await served).toMatchObject({ code: "READ_MODEL_RESTORING", readModel: "directory" });
      expect(
        (await reading.queries.everyone?.())?.some(({ customerId }) => customerId === "c-1"),
      ).toBe(false);
    },
  );

  it("refuses once a read that starts after another instance projected the database on from behind, before the reading instance compared it again", async () => {
    const stream = createNodeSqliteAdapter();
    const own = createNodeSqliteAdapter();
    const instance = () =>
      start({ storage: stream.adapter, own: own.adapter, marks: UNMARKED, directory: "clear" });
    const reading = await instance();
    const other = await instance();
    await reading.commands.registerCustomer?.(ADA);
    await reading.app.runUntilIdle();
    await other.app.runUntilIdle();
    const copy = copyOf(own.db);
    await reading.app.forget("c-1");
    await reading.app.runUntilIdle();
    await other.app.runUntilIdle();
    restore(own.db, copy);
    await other.app.runUntilIdle();

    await expect(reading.queries.everyone?.()).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
      readModel: "directory",
    });
    expect(await reading.queries.everyone?.()).toEqual([]);
  });
});
