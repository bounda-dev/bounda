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
  readonly email: string | null;
}

// Before the marks the email is nobody's, and the directory keeps it as any other column; after,
// it marks it personal in the clear and deletes the row of a person forgotten from then on.
const registryOf = (marked: boolean): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({ email: marked ? personal(z.email()) : notPersonal(z.email()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.email()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [events.customerRegistered?.({ email: command.payload.email })],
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
          fields: ({ f }: FieldsArgs) =>
            marked
              ? {
                  customerId: f.string().primaryKey().person(),
                  email: f.string().optional().personal({ clear: true }),
                }
              : {
                  customerId: f.string().primaryKey().notPersonal(),
                  email: f.string().optional().notPersonal(),
                },
        },
        projections: {
          customer: {
            customerRegistered: {
              project: ({
                event,
                table,
              }: {
                event: { aggregateId: string; payload: { email: string | null } };
                table: Table<DirectoryRow>;
              }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
            },
          },
          ...(marked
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

const start = async (adapter: Adapter, marked: boolean) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(marked),
    config: {
      storage: adapter,
      runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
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

// The directory's columns change with the marks, which the memory adapter keeps as they were.
describe("a field marked after a person was forgotten, on SQLite", () => {
  it("leaves no read model serving what the backfill sealed for good", async () => {
    const adapter = createNodeSqliteAdapter().adapter;
    const before = await start(adapter, false);
    await before.commands.registerCustomer?.({ customerId: "c-1", email: "ada@example.com" });
    await before.app.forget("c-1");
    await before.commands.registerCustomer?.({ customerId: "c-2", email: "grace@example.com" });
    await before.app.forget("c-2");
    await before.commands.registerCustomer?.({ customerId: "c-2", email: "grace@again.example" });
    await before.app.runUntilIdle();
    expect(await before.queries.everyone?.()).toEqual([
      { customerId: "c-1", email: "ada@example.com" },
      { customerId: "c-2", email: "grace@again.example" },
    ]);
    await before.app.stop();

    const after = await start(adapter, true);
    await after.app.runUntilIdle();

    expect(await after.queries.everyone?.()).toEqual([
      { customerId: "c-2", email: "grace@again.example" },
    ]);
    const tables = JSON.stringify(await adapter.inspect());
    expect(tables).not.toContain("ada@example.com");
  });
});
