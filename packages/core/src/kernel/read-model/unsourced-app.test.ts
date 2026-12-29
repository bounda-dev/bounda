import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { defineForgetLedger } from "../personal-data/forget-ledger.ts";
import { masterKey } from "../personal-data/master-key.ts";
import { defineTenantKeyStore } from "../personal-data/tenant-key-source.ts";

interface Row {
  readonly customerId: string;
  readonly name: string | null;
  readonly referrer: string | null;
}

type Fields = (args: FieldsArgs) => Readonly<Record<string, unknown>>;

const marked: Fields = ({ f }) => ({
  customerId: f.string().primaryKey().person(),
  name: f.string().optional().personal(),
  referrer: f.string().optional().personal(),
});

// Everyone's row holds the name of Ana, who referred them.
type Projected = "names" | "forgettings" | "nothing";

const registryOf = (fields: Fields, projected: Projected): Registry =>
  stamped({
    aggregates: {
      customer: {
        stateFingerprint: "unsourced",
        state: { initialState: {} },
        events: {
          customerNamed: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ name: personal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        commands: {
          nameCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { name: string } };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [events.customerNamed?.({ name: command.payload.name })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      people: {
        view: { fields },
        projections:
          projected === "names"
            ? {
                customer: {
                  customerNamed: {
                    project: async ({
                      event,
                      table,
                    }: {
                      event: { aggregateId: string; payload: { name: string | null } };
                      table: Table<Row>;
                    }) => {
                      const ana = await table.findOne({ customerId: "ana" });
                      await table.upsert({
                        customerId: event.aggregateId,
                        name: event.payload.name,
                        ...("referrer" in fieldsOf(fields) ? { referrer: ana?.name ?? null } : {}),
                      } as Row);
                    },
                  },
                },
              }
            : projected === "nothing"
              ? {}
              : { bounda: { personalDataForgotten: { project: async () => undefined } } },
        queries: {
          people: {
            handler: ({ table }: { table: Table<Row> }) =>
              table.findMany({ orderBy: { field: "customerId", direction: "asc" } }),
          },
        },
      },
    },
  } as unknown as Registry);

const fieldsOf = (fields: Fields): Readonly<Record<string, unknown>> => {
  const definition: unknown = new Proxy(() => definition, { get: () => definition });
  return fields({ f: definition } as unknown as FieldsArgs);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const world = () => {
  const { adapter, db } = createNodeSqliteAdapter();
  const keys = createMemoryTenantKeyStore();
  const ledgers = createMemoryForgetLedgers();
  const logged: string[] = [];
  const start = async ({
    fields = marked,
    projected = "names",
    batchSize = 100,
    storage = adapter,
  }: {
    readonly fields?: Fields;
    readonly projected?: Projected;
    readonly batchSize?: number;
    readonly storage?: Adapter;
  } = {}): Promise<BoundaApp> => {
    const app = await createApp({
      registry: registryOf(fields, projected),
      config: {
        storage,
        runtime: {
          dispatcher: { batchSize },
          personalData: {
            keyWrapper: masterKey({ from: "KEY" }),
            tenantKeys: defineTenantKeyStore(() => keys),
            forgetLedger: { store: defineForgetLedger(() => ledgers.ledgerOf("default")) },
          },
        },
      },
      env: { KEY: Buffer.alloc(32, 1).toString("base64") },
      logger: { ...silentLogger, info: (message) => logged.push(message) },
    });
    stops.push(() => app.stop());
    return app;
  };
  const name = async (app: BoundaApp, ...persons: readonly string[]): Promise<void> => {
    const commands = app.commands as unknown as Record<string, (payload: unknown) => unknown>;
    for (const person of persons) {
      await commands.nameCustomer?.({ customerId: person, name: `${person} Example` });
    }
    await app.runUntilIdle();
  };
  const people = (app: BoundaApp): Promise<readonly Row[]> =>
    (app.queries as unknown as { people: (payload: object) => Promise<readonly Row[]> }).people({});
  // As a version from before 0.9.0 left it.
  const dropSources = (): void => {
    for (const column of ["name", "referrer"]) {
      db.exec(`DROP INDEX bounda_rm_people_${column}__from_idx`);
      db.exec(`ALTER TABLE bounda_rm_people DROP COLUMN ${column}__from`);
    }
  };
  const mark = (): number =>
    Number(
      db
        .prepare("SELECT position FROM bounda_checkpoints WHERE subscriber = ?")
        .get(unsourcedMark("people"))?.position ?? 0,
    );
  const rebuilt = (): number => logged.filter((message) => message === "read model rebuilt").length;
  return { db, start, name, people, dropSources, mark, rebuilt };
};

const ana = { customerId: "ana", name: "ana Example" };
const row = (customerId: string) => ({
  customerId,
  name: `${customerId} Example`,
  referrer: ana.name,
});

describe("a table whose rows do not say whom they were copied from", () => {
  it("is rebuilt once, whatever starts on it later", async () => {
    const { start, name, people, dropSources, mark, rebuilt } = world();
    const former = await start();
    await name(former, "ana", "bob");
    await former.stop();
    dropSources();
    for (let starts = 0; starts < 2; starts += 1) {
      const app = await start();
      expect(await people(app)).toEqual([ana, row("bob")]);
      await app.runUntilIdle();
      expect(mark()).toBe(0);
      expect(rebuilt()).toBe(1);
      await app.stop();
    }
  });

  it("serves nothing until its rebuild is done, which goes on where a process that died left it", async () => {
    const { start, name, people, dropSources, mark, rebuilt } = world();
    const persons = Array.from({ length: 15 }, (_, index) => `p-${10 + index}`);
    const former = await start();
    await name(former, "ana", ...persons);
    await former.stop();
    dropSources();
    const first = await start({ batchSize: 1 });
    await expect(people(first)).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
      message: expect.stringContaining("before Bounda 0.9.0"),
    });
    await first.stop();
    expect(mark()).toBe(1);
    expect(rebuilt()).toBe(0);
    const next = await start({ batchSize: 1 });
    expect(await people(next)).toEqual([ana, ...persons.map(row)]);
    expect(mark()).toBe(0);
    expect(rebuilt()).toBe(1);
  });

  it("is rebuilt once by several instances that start on it at once", async () => {
    const { start, name, people, dropSources, mark, rebuilt } = world();
    const former = await start();
    await name(former, "ana", "bob");
    await former.stop();
    dropSources();
    const apps = await Promise.all([start(), start(), start()]);
    await Promise.all(apps.map((app) => app.runUntilIdle()));
    for (const app of apps) expect(await people(app)).toEqual([ana, row("bob")]);
    expect(mark()).toBe(0);
    expect(rebuilt()).toBe(1);
  });

  it.each(["nothing", "forgettings"] as const)(
    "keeps the rows the app writes itself when it projects %s",
    async (projected) => {
      const { db, start, people, dropSources, rebuilt } = world();
      const former = await start({ projected });
      await former.runUntilIdle();
      await former.stop();
      dropSources();
      db.exec("INSERT INTO bounda_rm_people (customer_id) VALUES ('bob')");
      const app = await start({ projected });
      await app.runUntilIdle();
      expect(await people(app)).toMatchObject([{ customerId: "bob" }]);
      expect(rebuilt()).toBe(0);
    },
  );

  it("refuses its reads while the tenant is frozen, and serves once it is not", async () => {
    const { start, name, people, dropSources } = world();
    const former = await start();
    await name(former, "ana", "bob");
    await former.freezeTenant("default");
    await former.stop();
    dropSources();
    const app = await start();
    await expect(people(app)).rejects.toMatchObject({ code: "READ_MODEL_RESTORING" });
    await expect(app.exportPersonalData("bob")).rejects.toMatchObject({
      code: "READ_MODEL_RESTORING",
    });
    await app.unfreezeTenant("default");
    expect(await people(app)).toEqual([ana, row("bob")]);
  });

  it("is filled from the start as any other when its projection had not begun", async () => {
    const { start, name, people, dropSources, mark, rebuilt } = world();
    const former = await start();
    await former.stop();
    dropSources();
    const app = await start();
    expect(mark()).toBe(1);
    await name(app, "ana", "bob");
    expect(await people(app)).toEqual([ana, row("bob")]);
    expect(mark()).toBe(0);
    expect(rebuilt()).toBe(0);
  });
});

describe("a deploy that changes what a read model marks", () => {
  const unmarked: Fields = ({ f }) => ({
    customerId: f.string().primaryKey().person(),
    name: f.string().optional().personal(),
    referrer: f.string().optional().notPersonal(),
  });
  const without: Fields = ({ f }) => ({
    customerId: f.string().primaryKey().person(),
    name: f.string().optional().personal(),
  });

  it.each([
    ["adds a personal column", without],
    ["marks a column it had", unmarked],
  ])("rebuilds nothing when it %s", async (_deploy, before) => {
    const { start, name, people, mark, rebuilt } = world();
    const former = await start({ fields: before });
    await name(former, "ana", "bob");
    await former.stop();
    const app = await start();
    await app.runUntilIdle();
    expect(await people(app)).toHaveLength(2);
    expect(mark()).toBe(0);
    expect(rebuilt()).toBe(0);
  });
});
