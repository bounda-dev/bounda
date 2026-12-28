import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { DispatchResult } from "../../contracts/command.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { createRecordingLogger } from "../test-support.ts";
import { STRANDED_GRACE_MS } from "./stranded-read-models.ts";

interface Row {
  readonly customerId: string;
  readonly label: string | null;
}

const labels = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      customerId: f.string().primaryKey().person(),
      label: f.string().optional().personal({ clear: true }),
    }),
  },
  projections: {
    customer: {
      customerRegistered: {
        project: ({
          event,
          table,
        }: {
          event: { aggregateId: string; payload: { name: string | null } };
          table: Table<Row>;
        }) => table.upsert({ customerId: event.aggregateId, label: event.payload.name }),
      },
    },
    bounda: {
      personalDataForgotten: {
        project: ({ event, table }: { event: PersonalDataForgottenEvent; table: Table<Row> }) =>
          table.update({ customerId: event.payload.personId }, { label: null }),
      },
    },
  },
  queries: {},
};

const registryWith = (readModels: readonly string[]): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ name: personal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { name: string } };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [events.customerRegistered?.({ name: command.payload.name })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: Object.fromEntries(readModels.map((name) => [name, labels])),
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const release = async (
  adapter: Adapter,
  clock: FixedClock,
  readModels: readonly string[],
): Promise<BoundaApp> => {
  const app = await createApp({
    registry: registryWith(readModels),
    config: { storage: adapter },
    clock,
  });
  stops.push(() => app.stop());
  await app.runUntilIdle();
  return app;
};

const register = async (app: BoundaApp, ...persons: readonly string[]): Promise<void> => {
  const commands = app.commands as unknown as {
    registerCustomer(payload: { customerId: string; name: string }): Promise<unknown>;
  };
  for (const customerId of persons) {
    await commands.registerCustomer({ customerId, name: `Name of ${customerId}` });
  }
  await app.runUntilIdle();
};

// What each read model's table holds, by its name.
const tablesOf = async (adapter: Adapter): Promise<Record<string, readonly unknown[]>> =>
  Object.fromEntries(
    (await adapter.inspect())
      .filter(({ store }) => store === "readModel")
      .map(({ name, rows }) => [name, rows.map((row) => row.label)]),
  );

describe.each([
  ["memory", (): Adapter => memory()],
  ["SQLite", (): Adapter => createNodeSqliteAdapter().adapter],
] as const)("a read model the app no longer declares, on %s", (_, create) => {
  it.each([
    ["renamed", ["people"], { bounda_rm_people: [null] }],
    ["deleted", [], {}],
  ] as const)("%s, keeps nobody forgotten since", async (_, readModels, left) => {
    const adapter = create();
    const clock = createFixedClock();
    await register(await release(adapter, clock, ["directory"]), "ana");
    const app = await release(adapter, clock, readModels);
    clock.advance(STRANDED_GRACE_MS);
    await app.runUntilIdle();
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory", ["Name of ana"]);

    await app.forget("ana");
    await app.runUntilIdle();
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory", ["Name of ana"]);
    const due = clock.now().getTime() + STRANDED_GRACE_MS;
    expect((await app.nextDueAt())?.getTime()).toBeLessThanOrEqual(due);
    clock.advance(STRANDED_GRACE_MS);
    await app.runUntilIdle();
    expect(await tablesOf(adapter)).toEqual(left);
  });

  // Every quarter of an hour for `hours`, a pass of each app.
  const runBoth = async (clock: FixedClock, hours: number, ...apps: readonly BoundaApp[]) => {
    for (let quarter = 0; quarter < 4 * hours; quarter += 1) {
      clock.advance(STRANDED_GRACE_MS / 4);
      for (const app of apps) await app.runUntilIdle();
    }
  };

  it("goes on being read by the code before, as long as it runs", async () => {
    const adapter = create();
    const clock = createFixedClock();
    const older = await release(adapter, clock, ["directory"]);
    await register(older, "ana", "bob");
    const newer = await release(adapter, clock, ["people"]);
    await newer.forget("ana");
    await newer.runUntilIdle();
    await runBoth(clock, 3, older, newer);
    expect(await tablesOf(adapter)).toEqual({
      bounda_rm_directory: [null, "Name of bob"],
      bounda_rm_people: [null, "Name of bob"],
    });
  });

  it.each(["web", "worker"])(
    "stays while a %s of the next code fills it, which the code before does not declare",
    async (role) => {
      const adapter = create();
      const clock = createFixedClock();
      const older = await release(adapter, clock, ["people"]);
      await register(older, "ana", "bob");
      await older.forget("ana");
      await older.runUntilIdle();
      clock.advance(2 * STRANDED_GRACE_MS);
      const newer = await createApp({
        registry: registryWith(["people", "directory"]),
        config: { storage: adapter },
        clock,
      });
      stops.push(() => newer.stop());
      const pass = () => (role === "web" ? newer.catchUpReadModels() : newer.runUntilIdle());
      // Stopped short of the forgetting, as a slow fill is.
      const { checkpointStore } = await adapter.createStorage();
      await pass();
      await checkpointStore.set("projection:directory", 1);
      for (let quarter = 0; quarter < 12; quarter += 1) {
        clock.advance(STRANDED_GRACE_MS / 4);
        await register(older, `later-${quarter}`);
        await checkpointStore.set("projection:directory", 1);
        await pass();
        await checkpointStore.set("projection:directory", 1);
      }
      expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory");
    },
  );

  it("is not taken from under the code before when it is rolled back to within the hour", async () => {
    const adapter = create();
    const clock = createFixedClock();
    await register(await release(adapter, clock, ["directory"]), "ana", "bob");
    const newer = await release(adapter, clock, ["people"]);
    await newer.forget("ana");
    await newer.runUntilIdle();
    clock.advance(STRANDED_GRACE_MS);
    const older = await createApp({
      registry: registryWith(["directory"]),
      config: { storage: adapter },
      clock,
    });
    stops.push(() => older.stop());
    await newer.runUntilIdle();
    await older.runUntilIdle();
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory", [null, "Name of bob"]);
  });

  it("is filled again from the events when the code that declares it comes back", async () => {
    const adapter = create();
    const clock = createFixedClock();
    await register(await release(adapter, clock, ["directory"]), "ana", "bob");
    const newer = await release(adapter, clock, ["people"]);
    await newer.forget("ana");
    await newer.runUntilIdle();
    clock.advance(STRANDED_GRACE_MS);
    await newer.runUntilIdle();
    expect(await tablesOf(adapter)).not.toHaveProperty("bounda_rm_directory");
    await release(adapter, clock, ["directory"]);
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory", [null, "Name of bob"]);
  });

  it("stays for an instance never started that only waits for what it dispatched", async () => {
    const adapter = create();
    const clock = createFixedClock();
    const older = await release(adapter, clock, ["directory"]);
    const { checkpointStore } = await adapter.createStorage();
    const claim = "read-models:claimed:rm_directory";
    clock.advance(STRANDED_GRACE_MS);
    await checkpointStore.set(claim, clock.now().getTime());
    const commands = older.commands as unknown as {
      registerCustomer(payload: { customerId: string; name: string }): Promise<DispatchResult>;
    };
    const through = await commands.registerCustomer({ customerId: "ana", name: "Ana" });
    await older.catchUpReadModels({ through });
    expect(await checkpointStore.get(claim)).toBe(0);
  });

  it("is left alone, with nothing to report, by one that waits while the tenant is frozen", async () => {
    const adapter = create();
    const clock = createFixedClock();
    const { logger, entries } = createRecordingLogger();
    const older = await createApp({
      registry: registryWith(["directory"]),
      config: { storage: adapter },
      clock,
      logger,
    });
    stops.push(() => older.stop());
    const commands = older.commands as unknown as {
      registerCustomer(payload: { customerId: string; name: string }): Promise<DispatchResult>;
    };
    const through = await commands.registerCustomer({ customerId: "ana", name: "Ana" });
    const { checkpointStore } = await adapter.createStorage();
    const claim = "read-models:claimed:rm_directory";
    clock.advance(STRANDED_GRACE_MS);
    await checkpointStore.set(claim, clock.now().getTime());
    await older.freezeTenant("default");
    await older.catchUpReadModels({ through }).catch(() => undefined);
    expect(await checkpointStore.get(claim)).toBe(clock.now().getTime());
    expect(entries.map(({ message }) => message)).not.toContain(
      "what other code claimed of the read models could not be withdrawn",
    );
  });

  it("goes at once with its tenant", async () => {
    const adapter = create();
    const clock = createFixedClock();
    await register(await release(adapter, clock, ["directory"]), "ana");
    const app = await release(adapter, clock, ["people"]);
    await app.forgetTenant("default", { despiteLegalObligations: true });
    expect(await tablesOf(adapter)).toEqual({ bounda_rm_people: [] });
  });

  it("goes at once with its tenant, and the code that declares it still settles the forgetting", async () => {
    const adapter = create();
    const clock = createFixedClock();
    const older = await release(adapter, clock, ["directory"]);
    await register(older, "ana");
    const newer = await release(adapter, clock, ["people"]);
    await newer.forgetTenant("default", { despiteLegalObligations: true });
    clock.advance(STRANDED_GRACE_MS);
    await older.runUntilIdle().catch(() => undefined);
    await older.runUntilIdle();
    expect(await tablesOf(adapter)).toEqual({ bounda_rm_directory: [] });
  });

  it("stays through a freeze longer than the hour while code that declares it runs", async () => {
    const adapter = create();
    const clock = createFixedClock();
    const older = await release(adapter, clock, ["directory"]);
    await register(older, "ana");
    const newer = await release(adapter, clock, ["people"]);
    await newer.forget("ana");
    await newer.runUntilIdle();
    await newer.freezeTenant("default");
    await runBoth(clock, 2, older, newer);
    await newer.unfreezeTenant("default");
    await newer.runUntilIdle();
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory");
    await runBoth(clock, 1, older, newer);
    expect(await tablesOf(adapter)).toHaveProperty("bounda_rm_directory", [null]);
  });
});
