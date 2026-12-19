import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import { createTestApp } from "../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../testing/stamped.ts";
import { createApp } from "./app.ts";
import { masterKey } from "./personal-data/master-key.ts";
import { ON_DISK_TIMEOUT_MS } from "./test-support.ts";

const registry = stamped({
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      contact: {
        holds: ["identifiers"],
        basis: "consent",
        retention: "1y",
        purposes: ["Send the newsletter"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      stateFingerprint: "customer",
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              name: personal(z.string()),
              email: personal(z.string(), { category: "contact" }),
            }),
          evolve: ({ event }: { event: { payload: object } }) => event.payload,
        },
      },
      commands: {
        register: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { customerId: string } };
              events: { customerRegistered: (payload: unknown) => unknown };
            }) => {
              const { customerId } = command.payload;
              return [
                events.customerRegistered({ name: customerId, email: `${customerId}@example.com` }),
              ];
            },
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as const satisfies HandBuiltRegistry);

const runtime = { overrides: { customer: { snapshot: { every: 2 } } } };

const ADAPTERS = [
  ["memory", () => memory()],
  ["node:sqlite", () => createNodeSqliteAdapter().adapter],
] as const;

describe("a person with personal data in several categories", () => {
  it.each(ADAPTERS)(
    "sends a command again once its key expired, before the key is purged, on %s",
    async (_, adapter) => {
      const { app, clock } = await createTestApp({
        registry,
        adapter: adapter(),
        config: { runtime: { commands: { idempotencyKeyLifetime: "1h" } } },
      });
      const register = () =>
        app.commands.register({ customerId: "c-1" }, { idempotencyKey: "req-1" });
      expect(await register()).toMatchObject({ version: 1 });
      expect(await register()).toMatchObject({ version: 1 });
      clock.advance(3_600_000);
      expect(await register()).toMatchObject({ version: 2 });
      expect(await register()).toMatchObject({ version: 2 });
    },
  );

  it.each(ADAPTERS)("is snapshotted again and again, on %s", async (_, adapter) => {
    const { app } = await createTestApp({ registry, adapter: adapter(), config: { runtime } });
    for (let version = 1; version <= 6; version += 1) {
      await app.commands.register({ customerId: "c-1" });
      await app.runUntilIdle();
    }
    expect(await app.subscriberFailures.list()).toEqual([]);
    expect(await app.getLag()).toMatchObject({ maxLag: 0 });
  });
});

type Database = ReturnType<typeof createNodeSqliteAdapter>["db"];

const triggersOf = (db: Database) =>
  db
    .prepare(`SELECT "name", "sql" FROM sqlite_master WHERE "type" = 'trigger' ORDER BY "name"`)
    .all();

const snapshotsOf = (db: Database) =>
  db
    .prepare(`SELECT "aggregate_id", "version" FROM "bounda_snapshots" ORDER BY "aggregate_id"`)
    .all()
    .map((row) => `${row.aggregate_id}@${row.version}`);

// The database as Bounda 0.7.0 left it, as far as its triggers go: theirs read the same but for the
// `DISTINCT`, and no migration had replaced them.
const asLeftBy070 = (db: Database): void => {
  const repeating = triggersOf(db).filter(({ sql }) => String(sql).includes("SELECT DISTINCT"));
  expect(repeating).toHaveLength(8);
  for (const { name, sql } of repeating) {
    db.exec(`DROP TRIGGER "${name}"; ${String(sql).replace("SELECT DISTINCT", "SELECT")}`);
  }
  db.exec(`DELETE FROM "bounda_migrations" WHERE "scope" = 'storage' AND "version" >= 23`);
};

describe("a database whose snapshots Bounda 0.7.0 left failing", {
  timeout: ON_DISK_TIMEOUT_MS,
}, () => {
  it("has the snapshots it missed written by the first pass, and the failure resolved", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "bounda-several-categories-")), "app.db");
    const [ledger, keys] = [memory(), memory()];
    const start = async () => {
      const { adapter, db } = createNodeSqliteAdapter(path);
      const app = await createApp({
        registry,
        config: {
          storage: adapter,
          runtime: {
            ...runtime,
            personalData: {
              forgetLedger: { store: ledger },
              keyWrapper: masterKey({ from: "MASTER_KEY" }),
              tenantKeys: keys,
            },
          },
        },
        env: { MASTER_KEY: Buffer.alloc(32, 7).toString("base64") },
        logger: silentLogger,
      });
      const registerTwice = async (customerId: string): Promise<void> => {
        await app.commands.register({ customerId });
        await app.commands.register({ customerId });
      };
      return { app, db, registerTwice };
    };

    const before = await start();
    const triggers = triggersOf(before.db);
    await before.registerTwice("c-1");
    await before.app.runUntilIdle();
    asLeftBy070(before.db);
    await before.registerTwice("c-1");
    await before.registerTwice("c-2");
    await before.app.runUntilIdle();
    expect(snapshotsOf(before.db)).toEqual(["c-1@2"]);
    expect(await before.app.subscriberFailures.list()).toMatchObject([
      { subscriber: "snapshot:customer", resolvedAt: null },
    ]);
    await before.app.stop();

    const { app, db } = await start();
    expect(triggersOf(db)).toEqual(triggers);
    await app.runUntilIdle();
    expect(snapshotsOf(db)).toEqual(["c-1@4", "c-2@2"]);
    expect(await app.subscriberFailures.list()).toMatchObject([
      { subscriber: "snapshot:customer", resolvedAt: expect.any(String) },
    ]);
    await app.forget("c-1");
    expect(snapshotsOf(db)).toEqual(["c-2@2"]);
    await app.stop();
  });
});
