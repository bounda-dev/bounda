import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const START = new Date("2026-05-01T00:00:00.000Z");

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
}

const start = async ({ storage, marks, directory, own }: StartArgs) => {
  starts += 1;
  const app = await createApp({
    registry:
      directory === null
        ? { ...registryOf(marks, "plain"), readModels: {} }
        : registryOf(marks, directory),
    config: {
      storage,
      ...(own === undefined ? {} : { readModels: { directory: own } }),
      runtime: { personalData: { forgetLedger: { store: ledgerFor(storage) } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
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

type Copy = ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;

const copyOf = (db: DatabaseSync): Copy =>
  new Map(
    (
      db
        .prepare(
          `SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "name" LIKE 'bounda_%'`,
        )
        .all() as { name: string }[]
    ).map(({ name }) => [
      name,
      db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, SQLInputValue>[],
    ]),
  );

const restore = (db: DatabaseSync, copy: Copy): void => {
  db.exec("BEGIN IMMEDIATE");
  for (const table of copy.keys()) db.exec(`DELETE FROM "${table}"`);
  for (const [table, rows] of copy) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  db.exec("COMMIT");
};

const forgottenBeforeMarks = async (storage: Adapter, own?: Adapter): Promise<void> => {
  const before = await start({
    storage,
    marks: UNMARKED,
    directory: "plain",
    ...(own === undefined ? {} : { own }),
  });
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
  expect(await before.queries.everyone?.()).toEqual([
    { customerId: "c-1", email: "ada@example.com", phone: "111" },
    { customerId: "c-2", name: "Grace", email: "grace@again.example", phone: "333" },
  ]);
  await before.app.stop();
};

const MARKED: Marks = { email: true, phone: false };

// The directory's columns change with the marks, which the memory adapter keeps as they were.
describe("a field marked after a person was forgotten, on SQLite", () => {
  it("leaves no read model serving what the backfill sealed for good", async () => {
    const { adapter } = createNodeSqliteAdapter();
    await forgottenBeforeMarks(adapter);

    const after = await start({ storage: adapter, marks: MARKED, directory: "clear" });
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

    const after = await start({ storage: adapter, marks: MARKED, directory: "clear" });
    for (let pass = 0; (await checkpoints.get("read-models:last-settled")) === 0; pass += 1) {
      expect(pass).toBeLessThan(20);
      await after.app.runUntilIdle({ maxPasses: 1 });
    }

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

    const both = await start({
      storage: stream.adapter,
      own,
      marks: { email: true, phone: true },
      directory: "plain",
    });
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
});
