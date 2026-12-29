import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, EphemeralKeys } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnreconciledError, RestoreUnreconciledError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type LogFields, type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type {
  PersonalDataForgottenEvent,
  PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { RECONCILED_UNPROJECTED } from "../app/unprojected.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { PERSONAL_DATA_ACCESSED } from "../personal-data/access.ts";
import { createEphemeralKeys } from "../personal-data/ephemeral-keys.ts";
import { defineForgetLedger } from "../personal-data/forget-ledger.ts";
import { TENANT_CHECK_INTERVAL_MS } from "../personal-data/forgotten-tenant.ts";
import { HOLD_MAX_MS } from "../personal-data/hold.ts";
import { FORGET_LEDGER_GRACE_MS, FORGET_LEDGER_RESTORED } from "../personal-data/reconciliation.ts";
import { ROTATION_CHECK_INTERVAL_MS } from "../personal-data/rotation.ts";
import type { TenantExportPart } from "../personal-data/tenant-export.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { advanceUntilWaiting, ledgerFor } from "../test-support.ts";
import { GENERATION_INTERVAL_MS, RESTORE_DECLARING, RESTORES_FOUND } from "./restores.ts";

const START = new Date("2026-04-01T00:00:00.000Z");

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

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.email()) }),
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
  readModels: {},
} as unknown as Registry);

type Copy = ReadonlyMap<string, readonly Record<string, SQLInputValue>[]>;

// The Bounda tables as they are now, and putting them back while the app runs: what restoring a
// backup in place does to the instances still connected.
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
        `INSERT OR IGNORE INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
    }
  }
  db.exec("COMMIT");
};

interface Logged {
  readonly level: string;
  readonly message: string;
  readonly fields?: LogFields | undefined;
}

const recordingLogger = (): Logger & { readonly logged: Logged[] } => {
  const logged: Logged[] = [];
  const at = (level: string) => (message: string, fields?: LogFields) => {
    logged.push({ level, message, fields });
  };
  return { logged, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

let started = 0;

// The keys of each database, the same for every app the test starts over it, by its file.
const keysOf = new Map<unknown, EphemeralKeys>();
const keysFor = (adapter: { readonly options: unknown }): EphemeralKeys => {
  const { path } = adapter.options as { readonly path: string };
  const database = path === ":memory:" ? adapter : path;
  const known = keysOf.get(database);
  if (known !== undefined) return known;
  const created = createEphemeralKeys();
  keysOf.set(database, created);
  return created;
};

const start = async (args: {
  readonly adapter: ReturnType<typeof createNodeSqliteAdapter>["adapter"];
  readonly runtime?: RuntimeConfig;
  readonly env?: Record<string, string>;
  readonly logger?: Logger;
  readonly now?: Date;
  readonly registry?: Registry;
}): Promise<{ app: BoundaApp<Registry>; clock: ReturnType<typeof createFixedClock> }> => {
  started += 1;
  const clock = createFixedClock(args.now ?? START);
  const { keyWrapper, tenantKeys } = keysFor(args.adapter);
  const app = await createApp<Registry>({
    registry: args.registry ?? registry,
    config: {
      storage: args.adapter,
      runtime: {
        ...args.runtime,
        personalData: {
          keyWrapper,
          tenantKeys,
          forgetLedger: { store: ledgerFor(args.adapter) },
          ...args.runtime?.personalData,
        },
      },
    },
    env: args.env ?? {},
    ids: createSequentialIdGenerator({ prefix: `app-${started}` }),
    clock,
    logger: args.logger ?? silentLogger,
  });
  stops.push(() => app.stop());
  return { app, clock };
};

const register = async (app: BoundaApp<Registry>, customerId: string): Promise<void> => {
  await app.commands.registerCustomer?.({ customerId, email: `${customerId}@example.com` });
};

const keyRows = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT "person", "kid", "held_until", "attempts" FROM "bounda_personal_keys" ORDER BY "person"`,
    )
    .all() as { person: string; kid: string | null; held_until: string | null; attempts: number }[];

describe("a database restored while the app runs", () => {
  it("has the rotation start over at once, without the holds the copy brought back", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const before = await start({ adapter });
    await register(before.app, "c-1");
    await register(before.app, "c-2");
    await before.app.stop();

    const logger = recordingLogger();
    const { app, clock } = await start({ adapter, logger });
    const [oldKid] = keyRows(db).map(({ kid }) => kid);
    await app.rotateTenantKey();
    // A key that failed to rewrap for a while: held for long, with its attempts counted.
    db.prepare(
      `UPDATE "bounda_personal_keys" SET "held_until" = ?, "attempts" = 9 WHERE "person" = 'c-2'`,
    ).run(new Date(START.getTime() + HOLD_MAX_MS).toISOString());
    await app.runUntilIdle();
    // The backup: c-1 rewrapped, c-2 still under the old version and held.
    const copy = copyOf(db);
    db.prepare(
      `UPDATE "bounda_personal_keys" SET "held_until" = NULL WHERE "person" = 'c-2'`,
    ).run();
    clock.advance(ROTATION_CHECK_INTERVAL_MS);
    await app.runUntilIdle();
    const newKid = keyRows(db)[0]?.kid;
    expect(newKid).not.toBe(oldKid);
    expect(keyRows(db).map(({ kid }) => kid)).toEqual([newKid, newKid]);
    expect(await app.nextDueAt()).toBeNull();

    restore(db, copy);
    expect(keyRows(db)[1]).toMatchObject({ kid: oldKid, attempts: 9 });
    await app.runUntilIdle();
    expect(keyRows(db)).toEqual([
      { person: "c-1", kid: newKid, held_until: null, attempts: 0 },
      { person: "c-2", kid: newKid, held_until: null, attempts: 0 },
    ]);
    expect(logger.logged).toContainEqual({
      level: "warn",
      message: "the database went back to an earlier copy; background jobs start over",
      fields: { first: true },
    });
    expect(await app.status()).toMatchObject({ restoresFound: 1 });
  });

  it("is taken before a freeze, which settles it with the ledger first", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const logger = recordingLogger();
    const { app } = await start({ adapter, logger });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(db);
    await register(app, "c-2");
    await app.runUntilIdle();
    restore(db, copy);
    await app.freezeTenant("default");
    expect(await app.status()).toMatchObject({ restoresFound: 1, frozenTenant: { whole: true } });
  });

  it("is reconciled by a freeze asked again as soon as one failed with the ledger, so the frozen tenant answers", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    let down = false;
    const flaky = defineForgetLedger(async () => {
      const inner = await memoryLedger.createForgetLedger({ tenant: DEFAULT_TENANT });
      const read = <Result>(run: () => Promise<Result>): Promise<Result> =>
        down ? Promise.reject(new Error("ledger is down")) : run();
      return {
        ...inner,
        read: (args) => read(() => inner.read(args)),
        readLanded: (args) => read(() => inner.readLanded(args)),
      };
    });
    const memoryLedger = memory();
    const { app } = await start({
      adapter,
      runtime: { personalData: { forgetLedger: { store: flaky } } },
    });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(db);
    await app.forget("c-1");
    await app.runUntilIdle();
    restore(db, copy);
    down = true;
    await expect(app.freezeTenant("default")).rejects.toThrow();
    down = false;
    await app.freezeTenant("default");
    expect(await app.status()).toMatchObject({ restoresFound: 1, frozenTenant: { whole: true } });
    // Neither refused as unreconciled: it is only frozen.
    await expect(register(app, "c-2")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
    const events: StoredEvent[] = [];
    for await (const part of await app.exportTenant("default")) {
      if (part.kind === "event") events.push(part.event as StoredEvent);
    }
    expect(events.map(({ type }) => type)).toContain("PersonalDataForgotten");
  });

  it("leaves a freeze another instance made as it is, though it waits for the ledger itself", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const ledgerAdapter = memory();
    let down = false;
    const storeOf = (failing: boolean) =>
      defineForgetLedger(async () => {
        const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
        const read = <Result>(run: () => Promise<Result>): Promise<Result> =>
          failing && down ? Promise.reject(new Error("ledger is down")) : run();
        return {
          ...inner,
          read: (args) => read(() => inner.read(args)),
          readLanded: (args) => read(() => inner.readLanded(args)),
        };
      });
    const on = (failing: boolean) =>
      start({
        adapter,
        runtime: { personalData: { forgetLedger: { store: storeOf(failing) } } },
      });
    const { app: waiting } = await on(true);
    const { app: other } = await on(false);
    await register(waiting, "c-1");
    await waiting.runUntilIdle();
    const copy = copyOf(db);
    await waiting.forget("c-1");
    await waiting.runUntilIdle();
    restore(db, copy);
    down = true;
    await expect(waiting.freezeTenant("default")).rejects.toThrow();
    down = false;
    const { frozenAt } = await other.freezeTenant("default");
    expect(await waiting.freezeTenant("default")).toMatchObject({ frozenAt });
    // Its own restore settled against the frozen database, which holds all the ledger tells.
    const events: StoredEvent[] = [];
    for await (const part of await waiting.exportTenant("default")) {
      if (part.kind === "event") events.push(part.event as StoredEvent);
    }
    expect(events.map(({ type }) => type)).toContain("PersonalDataForgotten");
  });

  it("moves the generation after a pass that wrote no event, as a key rewrapped, and not while idle", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const before = await start({ adapter });
    await register(before.app, "c-1");
    await before.app.stop();
    const { app, clock } = await start({ adapter });
    await app.rotateTenantKey();
    const generation = () =>
      (
        db
          .prepare(
            `SELECT "position" FROM "bounda_checkpoints" WHERE "subscriber" = 'runtime:generation'`,
          )
          .get() as { position: number } | undefined
      )?.position ?? 0;
    await app.runUntilIdle({ maxPasses: 1 });
    const rewrapped = generation();
    clock.advance(GENERATION_INTERVAL_MS);
    await app.runUntilIdle({ maxPasses: 1 });
    expect(generation()).toBe(rewrapped + 1);
    clock.advance(GENERATION_INTERVAL_MS);
    await app.runUntilIdle({ maxPasses: 1 });
    clock.advance(GENERATION_INTERVAL_MS);
    await app.runUntilIdle({ maxPasses: 1 });
    expect(generation()).toBe(rewrapped + 1);
  });

  it("forgets again at once whom the copy brings back, without waiting for the periodic reconciliation", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const ledger = memory();
    const { app, clock } = await start({
      adapter,
      runtime: { personalData: { forgetLedger: { store: ledger, reconcileEvery: "1h" } } },
    });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(db);
    clock.advance(GENERATION_INTERVAL_MS);
    await app.forget("c-1");
    await app.runUntilIdle();
    restore(db, copy);
    expect(db.prepare(`SELECT count(*) AS "keys" FROM "bounda_personal_keys"`).get()).toEqual({
      keys: 1,
    });
    await app.runUntilIdle();
    expect(db.prepare(`SELECT count(*) AS "keys" FROM "bounda_personal_keys"`).get()).toEqual({
      keys: 0,
    });
    const reasons = (await app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => (event.payload as PersonalDataForgottenPayload).reason);
    expect(reasons).toEqual(["requested"]);
    // Found once, though the reconciliation of the same pass forgot someone again.
    expect((await app.status()).restoresFound).toBe(1);
  });

  it("tells every running instance, the first that found it once", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "bounda-restore-")), "store.db");
    const one = createNodeSqliteAdapter(file);
    const other = createNodeSqliteAdapter(file);
    const firstLogger = recordingLogger();
    const otherLogger = recordingLogger();
    const first = await start({ adapter: one.adapter, logger: firstLogger });
    const second = await start({ adapter: other.adapter, logger: otherLogger });
    await first.app.runUntilIdle();
    await second.app.runUntilIdle();
    const copy = copyOf(one.db);
    // What the copy undoes: activity after it, which moves the generation.
    await register(first.app, "c-1");
    first.clock.advance(GENERATION_INTERVAL_MS);
    second.clock.advance(GENERATION_INTERVAL_MS);
    await first.app.runUntilIdle();
    await second.app.runUntilIdle();
    restore(one.db, copy);
    await first.app.runUntilIdle();
    await second.app.runUntilIdle();
    const restarts = (logger: { readonly logged: Logged[] }) =>
      logger.logged.filter(
        ({ message }) =>
          message === "the database went back to an earlier copy; background jobs start over",
      );
    expect(restarts(firstLogger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect(restarts(otherLogger).map(({ fields }) => fields)).toEqual([{ first: false }]);
    expect((await second.app.status()).restoresFound).toBe(1);
  });
});

describe("a restore the passes find under the running app", () => {
  const state = { directoryDown: false, ledgerDown: false };
  // The customers' emails, removed when one is forgotten, which a test makes fail.
  const withDirectory = stamped({
    ...registry,
    readModels: {
      directory: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            customerId: f.string().primaryKey().person(),
            email: f.string().personal(),
          }),
        },
        projections: {
          customer: {
            customerRegistered: {
              project: ({
                event,
                table,
              }: {
                event: StoredEvent<"CustomerRegistered", { email: string | null }>;
                table: Table<{ customerId: string; email: string | null }>;
              }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
            },
          },
          bounda: {
            personalDataForgotten: {
              project: async ({
                event,
                table,
              }: {
                event: PersonalDataForgottenEvent;
                table: Table<{ customerId: string; email: string | null }>;
              }) => {
                if (state.directoryDown) throw new Error("the directory is down");
                await table.delete({ customerId: event.payload.personId });
              },
            },
          },
        },
        queries: {
          held: {
            handler: async ({
              table,
            }: {
              table: Table<{ customerId: string; email: string | null }>;
            }) => {
              const rows = await table.findMany({});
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

  // c-1 registered and copied, then forgotten, and the copy put back under the running app.
  const restoredUnder = async () => {
    state.directoryDown = false;
    state.ledgerDown = false;
    const store = createNodeSqliteAdapter(
      join(mkdtempSync(join(tmpdir(), "bounda-passes-")), "store.db"),
    );
    const ledgerAdapter = memory();
    const flaky = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      const down = () => Promise.reject(new Error("ledger is down"));
      return {
        ...inner,
        read: (args) => (state.ledgerDown ? down() : inner.read(args)),
        readLanded: (args) =>
          state.ledgerDown ? down() : (inner.readLanded?.(args) ?? Promise.resolve([])),
      };
    });
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: flaky } } };
    const { app, clock } = await start({
      adapter: store.adapter,
      runtime,
      registry: withDirectory,
    });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(store.db);
    await app.forget("c-1");
    await app.runUntilIdle();
    restore(store.db, copy);
    return { app, clock };
  };

  it("serves the read after the pass that reconciled it and delivered what that committed", async () => {
    const { app } = await restoredUnder();
    await app.runUntilIdle();
    expect((await app.exportPersonalData("nobody")).events).toEqual([]);
  });

  it("is not settled by a pass while the ledger cannot be read, whose reads are refused", async () => {
    const { app } = await restoredUnder();
    state.ledgerDown = true;
    await app.runUntilIdle();
    await expect(app.exportPersonalData("nobody")).rejects.toMatchObject({
      code: "RESTORE_UNRECONCILED",
      cause: { message: "ledger is down" },
    });
  });

  it("counts the failures of a read model that kept failing from the first again", async () => {
    state.directoryDown = false;
    state.ledgerDown = false;
    const { adapter, db } = createNodeSqliteAdapter();
    const { app } = await start({ adapter, registry: withDirectory });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(db);
    state.directoryDown = true;
    await app.forget("c-1");
    await app.runUntilIdle({ maxPasses: 3 });
    const failing = async () =>
      (await app.getLag()).subscribers.find(
        ({ subscriber }) => subscriber === "projection:directory",
      )?.failing;
    expect(await failing()).toMatchObject({ eventType: "PersonalDataForgotten", attempts: 2 });

    restore(db, copy);
    await app.runUntilIdle({ maxPasses: 1 });
    expect(await failing()).toMatchObject({ eventType: "PersonalDataForgotten", attempts: 1 });
  });

  const held = (app: BoundaApp<Registry>): Promise<unknown> =>
    (app.queries as unknown as Record<string, () => Promise<unknown>>).held?.() ??
    Promise.resolve(undefined);

  // The copy holds c-1's email, which reconciling it forgets again: a read under way then read
  // it before.
  it.each<[string, (app: BoundaApp<Registry>) => Promise<unknown>]>([
    ["a pass of the worker", (app) => app.runUntilIdle()],
    [
      "another read",
      async (app) => {
        await expect(app.exportPersonalData("nobody")).rejects.toMatchObject({
          code: "RESTORE_UNRECONCILED",
        });
        expect((await app.exportPersonalData("nobody")).events).toEqual([]);
      },
    ],
  ])("refuses a read under way while %s found and reconciled it", async (_, settle) => {
    const { app } = await restoredUnder();

    const { reached, release } = hold();
    const served = held(app).catch((error: unknown) => error);
    await reached;
    await settle(app);
    release();

    expect(await served).toMatchObject({ code: "RESTORE_UNRECONCILED" });
    expect(await held(app)).toEqual([]);
  });

  it("refuses a read that started while the ledger could not be read, though another read reconciled it before it answered", async () => {
    const { app } = await restoredUnder();
    state.ledgerDown = true;
    await app.runUntilIdle();

    const { reached, release } = hold();
    const served = held(app).catch((error: unknown) => error);
    await reached;
    state.ledgerDown = false;
    await expect(app.exportPersonalData("nobody")).rejects.toMatchObject({
      code: "RESTORE_UNRECONCILED",
    });
    expect((await app.exportPersonalData("nobody")).events).toEqual([]);
    release();

    expect(await served).toMatchObject({ code: "RESTORE_UNRECONCILED" });
    expect(await held(app)).toEqual([]);
  });

  it("is not settled by a pass while a read model has not delivered what reconciling it committed", async () => {
    const { app } = await restoredUnder();
    state.directoryDown = true;
    await app.runUntilIdle({ maxPasses: 3 });
    // The directory still holds c-1's row the copy brought back: nothing read is handed out.
    await expect(app.exportPersonalData("nobody")).rejects.toMatchObject({
      code: "RESTORE_UNRECONCILED",
    });
  });
});

describe("an app with a forget ledger's export", () => {
  const strictly = (batchSize: number): RuntimeConfig => ({
    dispatcher: { batchSize },
    personalData: { forgetLedger: { store: memory() } },
  });

  const accesses = (logger: ReturnType<typeof recordingLogger>) =>
    logger.logged
      .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
      .map(({ fields }) => [fields?.operation, fields?.outcome, fields?.errorCode]);

  it("checks for a restore once the header is read and once for each page it reads, not for every record", async () => {
    const { adapter } = createNodeSqliteAdapter();
    let checks = 0;
    const counted = {
      ...adapter,
      createStorage: async () => {
        const opened = await adapter.createStorage();
        return {
          ...opened,
          checkpointStore: {
            ...opened.checkpointStore,
            get: (subscriber: string) => {
              if (subscriber === "runtime:generation") checks += 1;
              return opened.checkpointStore.get(subscriber);
            },
          },
        };
      },
    };
    const { app } = await start({ adapter: counted, runtime: strictly(10) });
    for (let index = 0; index < 40; index += 1) await register(app, "c-1");
    checks = 0;
    const exported = await app.exportPersonalData("c-1");
    expect(exported.events).toHaveLength(40);
    expect(checks).toBe(5);
  });

  // c-1 holds five events, a page and a half of them, in the copy and after it; c-2 is forgotten
  // after the copy, which moves the generation the watch finds the restore by.
  const copiedBefore = async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const logger = recordingLogger();
    const { app, clock } = await start({ adapter, logger, runtime: strictly(2) });
    for (let index = 0; index < 5; index += 1) await register(app, "c-1");
    await register(app, "c-2");
    await app.runUntilIdle();
    const copy = copyOf(db);
    clock.advance(GENERATION_INTERVAL_MS);
    await app.forget("c-2");
    await app.runUntilIdle();
    logger.logged.length = 0;
    return { app, db, copy, logger };
  };

  it("refuses the header it read from a copy restored under it, recorded as failed", async () => {
    const { app, db, copy, logger } = await copiedBefore();
    restore(db, copy);
    await expect(app.streamPersonalData("c-1")).rejects.toBeInstanceOf(RestoreUnreconciledError);
    // The forgetting the copy lacked, committed again as the restore is found.
    expect(accesses(logger)).toEqual([
      ["reconciliation", "ok", null],
      ["exportPersonalData", "failed", "RESTORE_UNRECONCILED"],
    ]);
  });

  it("settles a copy restored under it before it freezes, so the export holds what the ledger says", async () => {
    const { app, db, copy, logger } = await copiedBefore();
    restore(db, copy);
    await app.freezeTenant("default");
    // Found and taken while the tenant still took writes.
    expect((await app.status()).restoresFound).toBe(1);
    expect(logger.logged.map(({ message }) => message)).toContain(
      "the database went back to an earlier copy; background jobs start over",
    );
    logger.logged.length = 0;
    const parts: TenantExportPart[] = [];
    for await (const part of await app.exportTenant("default")) parts.push(part);
    expect(parts.at(-1)?.kind).toBe("end");
    // The forgetting the copy lacked, committed again before the freeze.
    expect(
      parts.some(
        (part) =>
          part.kind === "event" &&
          part.event.type === "PersonalDataForgotten" &&
          part.event.aggregateId === "c-2",
      ),
    ).toBe(true);
    expect(accesses(logger)).toEqual([
      ["exportTenant", "started", null],
      ["exportTenant", "ok", null],
    ]);
  });

  it("refuses a page of a tenant export it read from a copy restored under it, recorded as failed", async () => {
    const { app, db, copy, logger } = await copiedBefore();
    await app.freezeTenant("default");
    logger.logged.length = 0;
    const parts = (await app.exportTenant("default"))[Symbol.asyncIterator]();
    expect((await parts.next()).value?.kind).toBe("header");
    restore(db, copy);
    await expect(parts.next()).rejects.toBeInstanceOf(RestoreUnreconciledError);
    expect(accesses(logger)).toEqual([
      ["exportTenant", "started", null],
      ["reconciliation", "ok", null],
      ["exportTenant", "failed", "RESTORE_UNRECONCILED"],
    ]);
  });

  it("refuses a page it read from a copy restored under it before handing any of it out, recorded as failed", async () => {
    const { app, db, copy, logger } = await copiedBefore();
    const parts = (await app.streamPersonalData("c-1"))[Symbol.asyncIterator]();
    const handed: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const { value } = await parts.next();
      handed.push((value as { kind: string }).kind);
    }
    restore(db, copy);
    await expect(parts.next()).rejects.toBeInstanceOf(RestoreUnreconciledError);
    expect(handed).toEqual(["header", "event", "event"]);
    expect(accesses(logger)).toEqual([
      ["exportPersonalData", "started", null],
      ["reconciliation", "ok", null],
      ["exportPersonalData", "failed", "RESTORE_UNRECONCILED"],
    ]);
  });
});

describe("a database restored while the app was stopped", () => {
  const files = () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-cold-"));
    return {
      storage: join(directory, "store.db"),
      ledger: join(directory, "ledger.db"),
    };
  };

  const restarts = (logger: { readonly logged: Logged[] }) =>
    logger.logged.filter(
      ({ message }) =>
        message === "the database went back to an earlier copy; background jobs start over",
    );

  it("is found at start from the forget ledger's mark, which clears the copy's holds and forgets again", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledger = createNodeSqliteAdapter(paths.ledger).adapter;
    const runtime: RuntimeConfig = {
      personalData: { forgetLedger: { store: ledger }, retention: "3650d" },
    };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    await before.app.runUntilIdle();
    // The copy: c-1 registered, and a person held for long after failures.
    store.db
      .prepare(
        `INSERT INTO "bounda_persons" ("person", "position", "last_active_at", "held_until", "attempts") VALUES ('c-9', 1, ?, ?, 7)`,
      )
      .run(START.toISOString(), new Date(START.getTime() + HOLD_MAX_MS).toISOString());
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    before.clock.advance(GENERATION_INTERVAL_MS);
    await before.app.runUntilIdle();
    await before.app.stop();
    restore(store.db, copy);

    const logger = recordingLogger();
    const after = await start({ adapter: store.adapter, runtime, logger });
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect(
      store.db
        .prepare(`SELECT "held_until", "attempts" FROM "bounda_persons" WHERE "person" = 'c-9'`)
        .get(),
    ).toEqual({ held_until: null, attempts: 0 });
    const reasons = (await after.app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => (event.payload as PersonalDataForgottenPayload).reason);
    expect(reasons).toEqual(["requested"]);
    expect((await after.app.status()).restoresFound).toBe(1);
    await after.app.stop();
    const again = recordingLogger();
    await start({ adapter: store.adapter, runtime, logger: again });
    expect(restarts(again)).toEqual([]);
  });

  // A copy restored while the app was stopped, and a ledger whose reads a test makes fail.
  const restoredWhileStopped = async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    let down = false;
    const flaky = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return {
        ...inner,
        read: async (args) => {
          if (down) throw new Error("ledger is down");
          return inner.read(args);
        },
        readLanded: async (args) => {
          if (down) throw new Error("ledger is down");
          return (await inner.readLanded?.(args)) ?? [];
        },
      };
    });
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: flaky } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    await before.app.runUntilIdle();
    const copy = copyOf(store.db);
    await register(before.app, "c-2");
    before.clock.advance(GENERATION_INTERVAL_MS);
    await before.app.runUntilIdle();
    await before.app.stop();
    restore(store.db, copy);
    const row = () =>
      Number(
        store.db
          .prepare(`SELECT "position" FROM "bounda_checkpoints" WHERE "subscriber" = ?`)
          .get(FORGET_LEDGER_RESTORED)?.position ?? 0,
      );
    const takeLedger = (away: boolean): void => {
      down = away;
    };
    return { store, ledgerAdapter, runtime, row, takeLedger };
  };

  // Found by a start whose ledger reads fail.
  const foundByAFailedStart = async () => {
    const { takeLedger, ...restored } = await restoredWhileStopped();
    takeLedger(true);
    await expect(
      start({ adapter: restored.store.adapter, runtime: restored.runtime }),
    ).rejects.toThrow(ForgetLedgerUnreconciledError);
    takeLedger(false);
    return restored;
  };

  it("is reconciled as after a restore by the start after one that found it and could not read the ledger", async () => {
    const { store, ledgerAdapter, runtime, row } = await foundByAFailedStart();
    expect(row()).toBeGreaterThan(0);
    // An intention the copy lost the commit of, younger than the grace a forgetting still
    // committing is given: after a restore, nothing is committing it.
    await (await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "019a6b1e-0000-7000-8000-000000000001",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    const logger = recordingLogger();
    const after = await start({ adapter: store.adapter, runtime, logger });
    expect(restarts(logger)).toEqual([]);
    const forgotten = (await after.app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.aggregateId);
    expect(forgotten).toEqual(["c-1"]);
    expect(row()).toBe(0);
    expect((await after.app.status()).restoresFound).toBe(1);
  });

  it("is reconciled as after a restore once a tenant frozen at the next start thaws", async () => {
    const { store, ledgerAdapter, runtime, row } = await foundByAFailedStart();
    const storage = await store.adapter.createStorage();
    await storage.fence.set({
      state: "frozen",
      tenant: DEFAULT_TENANT,
      since: START.toISOString(),
    });
    await storage.close();
    await (await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "019a6b1e-0000-7000-8000-000000000002",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    const { app } = await start({ adapter: store.adapter, runtime });
    expect(row()).toBeGreaterThan(0);
    await app.unfreezeTenant(DEFAULT_TENANT);
    await app.runUntilIdle();
    const forgotten = (await app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.aggregateId);
    expect(forgotten).toEqual(["c-1"]);
    expect(row()).toBe(0);
  });

  it("keeps the row while the thaw cannot read the ledger, and gives a young entry its grace at a thaw no failed start preceded", async () => {
    const { store, row } = await foundByAFailedStart();
    const freeze = async (adapter: Adapter) => {
      const storage = await adapter.createStorage();
      await storage.fence.set({
        state: "frozen",
        tenant: DEFAULT_TENANT,
        since: START.toISOString(),
      });
      await storage.close();
    };
    await freeze(store.adapter);
    const failing: RuntimeConfig = {
      personalData: {
        forgetLedger: {
          store: defineForgetLedger(async () => {
            const down = () => Promise.reject(new Error("ledger is down"));
            return {
              append: down,
              read: down,
              readLanded: down,
              readMark: async () => [],
              raiseMark: async () => undefined,
              clear: async () => true,
              fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
            };
          }),
        },
      },
    };
    const logger = recordingLogger();
    const { app: down } = await start({ adapter: store.adapter, runtime: failing, logger });
    await down.unfreezeTenant(DEFAULT_TENANT).catch(() => undefined);
    await down.runUntilIdle().catch(() => undefined);
    expect(row()).toBeGreaterThan(0);
    await down.stop();

    // Another database, frozen at a start no failed start preceded.
    const other = createNodeSqliteAdapter(
      join(mkdtempSync(join(tmpdir(), "bounda-thaw-")), "store.db"),
    );
    const ledgerAdapter = memory();
    const plain: RuntimeConfig = { personalData: { forgetLedger: { store: ledgerAdapter } } };
    const first = await start({ adapter: other.adapter, runtime: plain });
    await register(first.app, "c-1");
    await first.app.runUntilIdle();
    await first.app.stop();
    await freeze(other.adapter);
    await (await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "019a6b1e-0000-7000-8000-000000000003",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    const { app } = await start({ adapter: other.adapter, runtime: plain });
    await app.unfreezeTenant(DEFAULT_TENANT);
    await app.runUntilIdle();
    // Young, it may be a forgetting still committing: left for its grace.
    expect(
      (await app.events.read({ limit: 100 })).filter(
        (event) => event.type === "PersonalDataForgotten",
      ),
    ).toEqual([]);
  });

  it("thaws a tenant of an app with no ledger, frozen at the start, without a failure", async () => {
    const adapter = createNodeSqliteAdapter(
      join(mkdtempSync(join(tmpdir(), "bounda-thaw-plain-")), "store.db"),
    ).adapter;
    const storage = await adapter.createStorage();
    await storage.fence.set({
      state: "frozen",
      tenant: DEFAULT_TENANT,
      since: START.toISOString(),
    });
    await storage.close();
    const logger = recordingLogger();
    const app = await createApp({
      registry: { aggregates: {}, readModels: {} },
      config: { storage: adapter },
      clock: createFixedClock(START),
      logger,
    });
    stops.push(() => app.stop());
    await app.unfreezeTenant(DEFAULT_TENANT);
    await app.runUntilIdle();
    expect(logger.logged.filter(({ level }) => level === "error")).toEqual([]);
  });

  it("is counted by no start that could not keep that it waits, and by the first check that can", async () => {
    const { store, runtime, row } = await restoredWhileStopped();
    const refused = new Error("the database takes no write");
    let refusing = true;
    const adapter: Adapter = {
      ...store.adapter,
      createStorage: async () => {
        const opened = await store.adapter.createStorage();
        return {
          ...opened,
          checkpointStore: {
            ...opened.checkpointStore,
            compareAndSet: (name, expected, position) =>
              refusing && name === FORGET_LEDGER_RESTORED
                ? Promise.reject(refused)
                : opened.checkpointStore.compareAndSet(name, expected, position),
          },
        };
      },
    };
    const logger = recordingLogger();
    const { app, clock } = await start({ adapter, runtime, logger });
    expect(restarts(logger)).toEqual([]);
    expect((await app.status()).restoresFound).toBe(0);
    refusing = false;
    clock.advance(GENERATION_INTERVAL_MS);
    await app.runUntilIdle();
    expect(restarts(logger)).toHaveLength(1);
    expect(row()).toBe(0);
    expect((await app.status()).restoresFound).toBe(1);
  });

  it("found while running with the ledger away has the next start read the ledger whole, wherever the database says it was read to", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    let down = false;
    const flaky = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      const read = <Result>(run: () => Promise<Result>): Promise<Result> =>
        down ? Promise.reject(new Error("ledger is down")) : run();
      return {
        ...inner,
        read: (args) => read(() => inner.read(args)),
        readLanded: (args) => read(() => inner.readLanded(args)),
      };
    });
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: flaky } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    await before.app.runUntilIdle();
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const last = (await ledger.readLanded({ limit: 100 })).at(-1)?.landed ?? 0;
    expect(last).toBeGreaterThan(0);
    restore(store.db, copy);
    // What a reconciliation that had begun before the restore keeps once it ends, after it.
    store.db
      .prepare(
        `UPDATE "bounda_checkpoints" SET "position" = ? WHERE "subscriber" LIKE 'forget-ledger:landed%'`,
      )
      .run(last);
    down = true;
    before.clock.advance(GENERATION_INTERVAL_MS);
    await before.app.runUntilIdle();
    const kept = () =>
      Number(
        store.db
          .prepare(`SELECT "position" FROM "bounda_checkpoints" WHERE "subscriber" = ?`)
          .get(FORGET_LEDGER_RESTORED)?.position ?? 0,
      );
    expect(kept()).toBeGreaterThan(0);
    await before.app.stop();
    down = false;
    const after = await start({ adapter: store.adapter, runtime });
    const forgotten = (await after.app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.aggregateId);
    expect(forgotten).toEqual(["c-1"]);
    expect(kept()).toBe(0);
  });

  it("is found from a forgetting the ledger holds and the copy does not, though the mark reads stale", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    // A ledger whose mark always reads as never raised, as one whose marks were lost: only the
    // entries can tell the restore.
    const stale = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return {
        append: (entries) => inner.append(entries),
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
      };
    });
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: stale } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    const logger = recordingLogger();
    // A restore takes longer than the grace a reconciliation gives a forgetting still committing.
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter: store.adapter, runtime, logger, now });
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect((await after.app.status()).restoresFound).toBe(1);
    expect((await after.app.getLag()).forgetLedger).toEqual({ reconciled: true });
  });

  const forgettingsOf = async (app: BoundaApp<Registry>, person: string) =>
    (await app.events.read({ limit: 100 })).filter(
      ({ type, aggregateId }) => type === "PersonalDataForgotten" && aggregateId === person,
    );

  // A ledger that takes intentions but not, while `refusing`, a committed copy, and whose mark
  // always reads as never raised: what a ledger down from a commit on leaves of it.
  const downAtCommit = (path: string) => {
    const state = { refusing: true };
    const ledgerAdapter = createNodeSqliteAdapter(path).adapter;
    const store = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return {
        append: async (entries) => {
          if (state.refusing && entries.some(({ committed }) => committed !== false)) {
            throw new Error("the ledger is down");
          }
          await inner.append(entries);
        },
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
      };
    });
    return { state, store, ledgerAdapter };
  };

  it("is found from an intention written past what the copy holds, though its commit never reached the ledger", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const { store: ledger } = downAtCommit(paths.ledger);
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledger } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await register(before.app, "c-2");
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    const logger = recordingLogger();
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter: store.adapter, runtime, logger, now });
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect((await after.app.status()).restoresFound).toBe(1);
    expect(await forgettingsOf(after.app, "c-1")).toHaveLength(1);
  });

  it("counts no restore of a database that holds where an intention was written, though its commit never reached the ledger", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const { store: ledger } = downAtCommit(paths.ledger);
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledger } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.stop();
    // The copy holds the newest event the intention saw: a commit that failed leaves the same.
    restore(store.db, copy);
    const logger = recordingLogger();
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter: store.adapter, runtime, logger, now });
    expect(restarts(logger)).toEqual([]);
    expect((await after.app.status()).restoresFound).toBe(0);
    expect(await forgettingsOf(after.app, "c-1")).toHaveLength(1);
  });

  it("counts once a restore of a copy older than a restore counted before, from the intentions written since", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const { store: ledger } = downAtCommit(paths.ledger);
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledger } } };
    const first = await start({ adapter: store.adapter, runtime });
    await register(first.app, "c-1");
    const copy = copyOf(store.db);
    await first.app.stop();
    // A restore counted, then a forgetting whose intention keeps where the database stood since.
    restore(store.db, copy);
    const counted = await start({ adapter: store.adapter, runtime });
    expect(await counted.app.restored()).toEqual({ counted: true });
    // Of a person the copy does not hold, so applying it again writes nothing past the copy.
    await register(counted.app, "c-2");
    await counted.app.forget("c-2");
    await counted.app.stop();
    // The same copy again: it holds fewer restores than the intention's database had counted.
    restore(store.db, copy);
    const later = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter: store.adapter, runtime, now: later });
    await after.app.runUntilIdle();
    const found = (await after.app.status()).restoresFound;
    // Counted past the copy's own count, which knew of no restore.
    expect(found).toBe(1);
    await after.app.stop();
    // Read again, the intention tells that restore no more.
    const next = await start({
      adapter: store.adapter,
      runtime,
      now: new Date(later.getTime() + FORGET_LEDGER_GRACE_MS),
    });
    await next.app.runUntilIdle();
    expect((await next.app.status()).restoresFound).toBe(1);
    await next.app.stop();
  });

  it("appends again, by its stop, a commit the ledger did not take, ahead of the stream's copy", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const { state, store: ledger, ledgerAdapter } = downAtCommit(paths.ledger);
    const runtime: RuntimeConfig = {
      role: "web",
      personalData: { forgetLedger: { store: ledger } },
    };
    const { app } = await start({ adapter: store.adapter, runtime });
    await register(app, "c-1");
    await app.forget("c-1");
    const entries = async () => {
      const read = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      try {
        return (await read.read({ limit: 10 })).map(({ committed }) => committed);
      } finally {
        await read.close?.();
      }
    };
    expect(await entries()).toEqual([false]);
    state.refusing = false;
    await app.stop();
    expect(await entries()).toEqual([undefined]);
  });

  it("joins the restore another instance counted while it started, from a forgetting the ledger holds and the copy does not", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    const stale = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return { ...inner, readMark: async () => [] };
    });
    let counting = false;
    // Another instance counts the restore right after this one's start read the count.
    const adapter: typeof store.adapter = {
      ...store.adapter,
      createStorage: async (...args) => {
        const storage = await store.adapter.createStorage(...args);
        const { checkpointStore } = storage;
        return {
          ...storage,
          checkpointStore: {
            ...checkpointStore,
            get: async (name) => {
              if (counting && name === RESTORE_DECLARING) {
                counting = false;
                const found = await checkpointStore.get(RESTORES_FOUND);
                await checkpointStore.compareAndSet(RESTORES_FOUND, found, found + 1);
              }
              return checkpointStore.get(name);
            },
          },
        };
      },
    };
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: stale } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    counting = true;
    const logger = recordingLogger();
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter, runtime, logger, now });
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: false }]);
    expect((await after.app.status()).restoresFound).toBe(1);
  });

  it("is found once a tenant frozen at start thaws, from a forgetting the ledger holds and the copy does not", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    const stale = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return { ...inner, readMark: async () => [] };
    });
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: stale } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    const storage = await store.adapter.createStorage();
    await storage.fence.set({ state: "frozen", tenant: "default", since: START.toISOString() });
    const logger = recordingLogger();
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter: store.adapter, runtime, logger, now });
    await after.app.runUntilIdle();
    expect(restarts(logger)).toEqual([]);
    expect((await after.app.status()).restoresFound).toBe(0);
    await storage.fence.set({ state: "open" });
    after.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await after.app.runUntilIdle();
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect((await after.app.status()).restoresFound).toBe(1);
    const reasons = (await after.app.events.read({ limit: 100 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => (event.payload as PersonalDataForgottenPayload).reason);
    expect(reasons).toEqual(["requested"]);
  });

  it("is found once a tenant frozen at start thaws, from the forget ledger's mark, and counted once", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledger = createNodeSqliteAdapter(paths.ledger).adapter;
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledger } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    await before.app.runUntilIdle();
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    before.clock.advance(GENERATION_INTERVAL_MS);
    await before.app.runUntilIdle();
    await before.app.stop();
    restore(store.db, copy);
    const storage = await store.adapter.createStorage();
    await storage.fence.set({ state: "frozen", tenant: "default", since: START.toISOString() });
    const logger = recordingLogger();
    const after = await start({ adapter: store.adapter, runtime, logger });
    await storage.fence.set({ state: "open" });
    after.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await after.app.runUntilIdle();
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect((await after.app.status()).restoresFound).toBe(1);
  });

  it("finds no restore once a tenant frozen at start thaws on the database it held", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledger = createNodeSqliteAdapter(paths.ledger).adapter;
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledger } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    await before.app.freezeTenant("default");
    await before.app.stop();
    const logger = recordingLogger();
    const after = await start({ adapter: store.adapter, runtime, logger });
    await after.app.unfreezeTenant("default");
    await after.app.runUntilIdle();
    expect(restarts(logger)).toEqual([]);
    expect((await after.app.status()).restoresFound).toBe(0);
  });

  it("leaves what a frozen start deferred for the next pass when it fails, and delivers meanwhile", async () => {
    const paths = files();
    const store = createNodeSqliteAdapter(paths.storage);
    const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
    const stale = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return { ...inner, readMark: async () => [] };
    });
    let failing = false;
    // Counting the restore fails while `failing`, before it changes anything.
    const adapter: typeof store.adapter = {
      ...store.adapter,
      createStorage: async (...args) => {
        const storage = await store.adapter.createStorage(...args);
        const { checkpointStore } = storage;
        return {
          ...storage,
          checkpointStore: {
            ...checkpointStore,
            compareAndSet: (name, expected, next) => {
              if (failing && name === RESTORES_FOUND) throw new Error("database down");
              return checkpointStore.compareAndSet(name, expected, next);
            },
          },
        };
      },
    };
    const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: stale } } };
    const before = await start({ adapter: store.adapter, runtime });
    await register(before.app, "c-1");
    const copy = copyOf(store.db);
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    const storage = await store.adapter.createStorage();
    await storage.fence.set({ state: "frozen", tenant: "default", since: START.toISOString() });
    const logger = recordingLogger();
    const now = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const after = await start({ adapter, runtime, logger, now });
    await storage.fence.set({ state: "open" });
    after.clock.advance(TENANT_CHECK_INTERVAL_MS);
    failing = true;
    await register(after.app, "c-2");
    await after.app.runUntilIdle();
    const failed = () =>
      logger.logged.filter(
        ({ message }) =>
          message === "what the start left for the tenant to thaw could not be done yet",
      );
    expect(failed().length).toBeGreaterThan(0);
    expect(failed()[0]?.fields).toEqual({ errorName: "Error" });
    expect((await after.app.getLag()).maxLag).toBe(0);
    expect(restarts(logger)).toEqual([]);
    failing = false;
    await after.app.runUntilIdle();
    expect(restarts(logger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect((await after.app.status()).restoresFound).toBe(1);
    const logged = failed().length;
    await after.app.runUntilIdle();
    expect(failed()).toHaveLength(logged);
  });

  it.each([
    ["committed", 1],
    ["an intention", 0],
  ] as const)(
    "declares at a freeze the restore a forgetting the ledger holds as %s and the database lost tells",
    async (kind, found) => {
      const paths = files();
      const store = createNodeSqliteAdapter(paths.storage);
      const ledgerAdapter = createNodeSqliteAdapter(paths.ledger).adapter;
      const runtime: RuntimeConfig = { personalData: { forgetLedger: { store: ledgerAdapter } } };
      const { app } = await start({ adapter: store.adapter, runtime });
      await register(app, "c-1");
      const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.append([
        {
          personId: "c-1",
          categories: null,
          eventId: "019a6b1e-0000-7000-8000-0000000000c1",
          forgottenAt: START.toISOString(),
          reason: "requested",
          ...(kind === "committed" ? {} : { committed: false as const }),
        },
      ]);
      await ledger.close?.();
      await app.freezeTenant(DEFAULT_TENANT);
      expect((await app.status()).restoresFound).toBe(found);
      expect(
        (await app.events.read({ limit: 100 })).filter(
          (event) => event.type === "PersonalDataForgotten",
        ),
      ).toHaveLength(1);
    },
  );

  it("is declared by bounda restored, which every running instance learns", async () => {
    const path = files().storage;
    const one = createNodeSqliteAdapter(path);
    const runningLogger = recordingLogger();
    const runtime: RuntimeConfig = { personalData: { retention: "3650d" } };
    const running = await start({
      adapter: createNodeSqliteAdapter(path).adapter,
      runtime,
      logger: runningLogger,
    });
    await running.app.runUntilIdle();
    one.db
      .prepare(
        `INSERT INTO "bounda_persons" ("person", "position", "last_active_at", "held_until", "attempts") VALUES ('c-9', 1, ?, ?, 7)`,
      )
      .run(START.toISOString(), new Date(START.getTime() + HOLD_MAX_MS).toISOString());
    const operatorLogger = recordingLogger();
    const operator = await start({ adapter: one.adapter, runtime, logger: operatorLogger });
    await operator.app.restored();
    expect(restarts(operatorLogger).map(({ fields }) => fields)).toEqual([{ first: true }]);
    expect(
      one.db
        .prepare(`SELECT "held_until", "attempts" FROM "bounda_persons" WHERE "person" = 'c-9'`)
        .get(),
    ).toEqual({ held_until: null, attempts: 0 });
    await running.app.runUntilIdle();
    expect(restarts(runningLogger).map(({ fields }) => fields)).toEqual([{ first: false }]);
    expect((await running.app.status()).restoresFound).toBe(1);
    // Declared again, it counts nothing, and starts nothing over: a hold since stays.
    one.db
      .prepare(
        `UPDATE "bounda_persons" SET "held_until" = ?, "attempts" = 3 WHERE "person" = 'c-9'`,
      )
      .run(new Date(START.getTime() + HOLD_MAX_MS).toISOString());
    expect(await operator.app.restored()).toEqual({ counted: false });
    expect(restarts(operatorLogger)).toHaveLength(1);
    expect(
      one.db.prepare(`SELECT "attempts" FROM "bounda_persons" WHERE "person" = 'c-9'`).get(),
    ).toEqual({ attempts: 3 });
    await running.app.runUntilIdle();
    expect(restarts(runningLogger)).toHaveLength(1);
  });
});

describe("an instance in the web role", () => {
  // Emails kept in the clear, whose projection of a forgetting fails while `failing` says so.
  const withContacts = (failing: () => boolean): Registry =>
    stamped({
      ...registry,
      readModels: {
        contacts: {
          view: {
            fields: ({ f }: FieldsArgs) => ({
              customerId: f.string().primaryKey().person(),
              email: f.string().optional().personal({ clear: true }),
            }),
          },
          projections: {
            customer: {
              customerRegistered: {
                project: ({
                  event,
                  table,
                }: {
                  event: StoredEvent<"CustomerRegistered", { email: string | null }>;
                  table: Table<{ customerId: string; email: string | null }>;
                }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
              },
            },
            bounda: {
              personalDataForgotten: {
                project: async ({
                  event,
                  table,
                }: {
                  event: PersonalDataForgottenEvent;
                  table: Table<{ customerId: string }>;
                }) => {
                  if (failing()) throw new Error("the lock timed out");
                  await table.delete({ customerId: event.payload.personId });
                },
              },
            },
          },
          queries: {},
        },
      },
    } as unknown as Registry);
  const emailsIn = (db: DatabaseSync) =>
    db.prepare(`SELECT "email" FROM "bounda_rm_contacts"`).all();

  it("projects in the background whom its start forgot again and a projection that failed left shown", async () => {
    const store = createNodeSqliteAdapter(
      join(mkdtempSync(join(tmpdir(), "bounda-web-")), "store.db"),
    );
    let failures = 0;
    const args = {
      adapter: store.adapter,
      registry: withContacts(() => failures-- > 0),
      runtime: { role: "web", personalData: { forgetLedger: { store: memory() } } },
    } as const;
    const before = await start(args);
    await register(before.app, "c-1");
    await before.app.catchUpReadModels();
    const copy = copyOf(store.db);
    const shown = emailsIn(store.db);
    expect(shown).toEqual([{ email: "c-1@example.com" }]);
    await before.app.forget("c-1");
    await before.app.stop();
    restore(store.db, copy);
    failures = 1;
    const { app, clock } = await start(args);
    expect(emailsIn(store.db)).toEqual(shown);
    app.start();
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(emailsIn(store.db)).toEqual([]);
  });

  it("projects once the tenant thaws what a start that died before the freeze had forgotten again", async () => {
    const store = createNodeSqliteAdapter(
      join(mkdtempSync(join(tmpdir(), "bounda-web-")), "store.db"),
    );
    const args = {
      adapter: store.adapter,
      registry: withContacts(() => false),
      runtime: { role: "web", personalData: { forgetLedger: { store: memory() } } },
    } as const;
    const before = await start(args);
    await register(before.app, "c-1");
    await before.app.catchUpReadModels();
    const shown = emailsIn(store.db);
    const { position } = await before.app.forget("c-1");
    // As the start that died left it.
    const storage = await store.adapter.createStorage();
    await storage.checkpointStore.set(RECONCILED_UNPROJECTED, position);
    await before.app.freezeTenant(DEFAULT_TENANT);
    await before.app.stop();
    const { app, clock } = await start(args);
    app.start();
    expect(emailsIn(store.db)).toEqual(shown);
    await app.unfreezeTenant(DEFAULT_TENANT);
    await advanceUntilWaiting(clock, TENANT_CHECK_INTERVAL_MS);
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(emailsIn(store.db)).toEqual([]);
  });

  it("watches for a restore and forgets again at once whom the copy brings back", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-web-"));
    const store = createNodeSqliteAdapter(join(directory, "store.db"));
    const ledger = memory();
    const runtime: RuntimeConfig = {
      role: "web",
      personalData: { forgetLedger: { store: ledger } },
    };
    const logger = recordingLogger();
    const { app, clock } = await start({ adapter: store.adapter, runtime, logger });
    app.start();
    await register(app, "c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    const copy = copyOf(store.db);
    await app.forget("c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    restore(store.db, copy);
    expect(store.db.prepare(`SELECT count(*) AS "keys" FROM "bounda_personal_keys"`).get()).toEqual(
      {
        keys: 1,
      },
    );
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(store.db.prepare(`SELECT count(*) AS "keys" FROM "bounda_personal_keys"`).get()).toEqual(
      {
        keys: 0,
      },
    );
    expect(
      logger.logged.filter(
        ({ message }) =>
          message === "the database went back to an earlier copy; background jobs start over",
      ),
    ).toHaveLength(1);
    // Settled by the watch, which caught the read models up: the next read is served.
    expect((await app.exportPersonalData("nobody")).events).toEqual([]);
  });

  it("waits while the tenant is frozen, and finds the restore once it thaws", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-web-"));
    const store = createNodeSqliteAdapter(join(directory, "store.db"));
    const runtime: RuntimeConfig = {
      role: "web",
      personalData: { forgetLedger: { store: memory() } },
    };
    const logger = recordingLogger();
    const { app, clock } = await start({ adapter: store.adapter, runtime, logger });
    app.start();
    await register(app, "c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    const copy = copyOf(store.db);
    await app.forget("c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    const { frozenAt } = await app.freezeTenant("default");
    // Restored by hand: the copy brings its own fence, put back as the freeze left it.
    restore(store.db, copy);
    const storage = await store.adapter.createStorage();
    await storage.fence.set({ state: "frozen", tenant: "default", since: frozenAt });
    const keys = () =>
      store.db.prepare(`SELECT count(*) AS "keys" FROM "bounda_personal_keys"`).get();
    const restarts = () =>
      logger.logged.filter(
        ({ message }) =>
          message === "the database went back to an earlier copy; background jobs start over",
      );
    const quiet = logger.logged.length;
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(keys()).toEqual({ keys: 1 });
    // Nothing tried while frozen, the restore included.
    expect(logger.logged.slice(quiet)).toEqual([]);
    await app.unfreezeTenant("default");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(keys()).toEqual({ keys: 0 });
    expect(restarts()).toHaveLength(1);
  });

  it("logs a watch that failed, as on a freeze it could not read, and goes on watching", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-web-"));
    const store = createNodeSqliteAdapter(join(directory, "store.db"));
    let failing = false;
    const adapter: typeof store.adapter = {
      ...store.adapter,
      createStorage: async (...args) => {
        const storage = await store.adapter.createStorage(...args);
        return {
          ...storage,
          fence: {
            ...storage.fence,
            read: () =>
              failing ? Promise.reject(new Error("fence unreadable")) : storage.fence.read(),
          },
        };
      },
    };
    const logger = recordingLogger();
    const runtime: RuntimeConfig = {
      role: "web",
      personalData: { forgetLedger: { store: memory() } },
    };
    const { app, clock } = await start({ adapter, runtime, logger });
    app.start();
    await register(app, "c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    const copy = copyOf(store.db);
    await app.forget("c-1");
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    failing = true;
    const failed = () =>
      logger.logged.filter(
        ({ message }) => message === "the watch for a restore failed; it looks again later",
      );
    while (failed().length === 0) await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(failed()[0]).toEqual({
      level: "error",
      message: "the watch for a restore failed; it looks again later",
      fields: { errorName: "Error" },
    });
    restore(store.db, copy);
    failing = false;
    for (let tick = 0; tick < 3; tick += 1)
      await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(
      logger.logged.filter(
        ({ message }) =>
          message === "the database went back to an earlier copy; background jobs start over",
      ),
    ).toHaveLength(1);
  });

  it("arms no look once stopped, though one was under way", async () => {
    const { adapter } = createNodeSqliteAdapter();
    const { app, clock } = await start({ adapter, runtime: { role: "web" } });
    app.start();
    const waiting = clock.pending();
    clock.advance(GENERATION_INTERVAL_MS);
    await app.stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(clock.pending()).toBeLessThan(waiting);
  });
});

describe("a copy restored by hand under a frozen tenant", () => {
  const raised = (logger: { readonly logged: Logged[] }) =>
    logger.logged.filter(
      ({ message }) =>
        message ===
        "the tenant is frozen and a database's fence was open, as a copy restored by hand leaves it: raised again",
    );

  it("has its fence raised again by the next pass, which the next commit then meets", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const logger = recordingLogger();
    const { app } = await start({ adapter, logger });
    await register(app, "c-1");
    await app.runUntilIdle();
    const copy = copyOf(db);
    const { frozenAt } = await app.freezeTenant("default");
    restore(db, copy);
    expect(db.prepare(`SELECT count(*) AS "rows" FROM "bounda_tenant_fence"`).get()).toEqual({
      rows: 0,
    });
    await app.runUntilIdle();
    expect(raised(logger).map(({ fields }) => fields)).toEqual([
      { tenant: "default", frozenAt, databases: 1 },
    ]);
    await expect(register(app, "c-2")).rejects.toMatchObject({ code: "TENANT_FROZEN", frozenAt });
  });

  it("has the forget ledger's fence raised again with it, when a copy of the ledger was restored by hand too", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-ledger-"));
    const { adapter, db } = createNodeSqliteAdapter();
    const ledger = createNodeSqliteAdapter(join(directory, "ledger.db"));
    const logger = recordingLogger();
    const { app } = await start({
      adapter,
      logger,
      runtime: { personalData: { forgetLedger: { store: ledger.adapter } } },
    });
    await register(app, "c-1");
    await app.runUntilIdle();
    const [copy, ledgerCopy] = [copyOf(db), copyOf(ledger.db)];
    const { frozenAt } = await app.freezeTenant("default");
    expect((await app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
    restore(db, copy);
    restore(ledger.db, ledgerCopy);
    await app.runUntilIdle();
    expect(raised(logger)).toHaveLength(1);
    expect((await app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
  });

  it("has its fence raised again by an instance that runs no worker, at its next look", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-web-"));
    const store = createNodeSqliteAdapter(join(directory, "store.db"));
    const logger = recordingLogger();
    const { app, clock } = await start({
      adapter: store.adapter,
      runtime: { role: "web" },
      logger,
    });
    app.start();
    await register(app, "c-1");
    const copy = copyOf(store.db);
    const { frozenAt } = await app.freezeTenant("default");
    restore(store.db, copy);
    await advanceUntilWaiting(clock, GENERATION_INTERVAL_MS);
    expect(raised(logger)).toHaveLength(1);
    await expect(register(app, "c-2")).rejects.toMatchObject({ code: "TENANT_FROZEN", frozenAt });
  });

  it("has its fence raised again by a start on it, which then starts frozen", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const before = await start({ adapter });
    await register(before.app, "c-1");
    await before.app.runUntilIdle();
    const copy = copyOf(db);
    const { frozenAt } = await before.app.freezeTenant("default");
    await before.app.stop();
    restore(db, copy);
    const logger = recordingLogger();
    const after = await start({ adapter, logger });
    expect(raised(logger)).toHaveLength(1);
    expect((await after.app.status()).frozenTenant).toMatchObject({ frozenAt });
    await expect(register(after.app, "c-2")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
  });
});

describe("a command's check for a restore", () => {
  it("reads the forget ledger for one that concerns someone, and never for one that touches no personal data", async () => {
    const ledgerAdapter = memory();
    let calls = 0;
    const counted = defineForgetLedger(async () => {
      const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      return new Proxy(inner, {
        get: (target, name, receiver) => {
          calls += 1;
          return Reflect.get(target, name, receiver);
        },
      });
    });
    const shop = {
      state: { initialState: {} },
      events: {
        shopNamed: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ name: notPersonal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        nameShop: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ shopId: notPersonal(z.string()), name: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { name: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.shopNamed?.({ name: command.payload.name })],
          },
        },
      },
      policies: {},
      processes: {},
    };
    const { app } = await start({
      adapter: createNodeSqliteAdapter().adapter,
      runtime: { personalData: { forgetLedger: { store: counted } } },
      registry: stamped({
        aggregates: { ...registry.aggregates, shop },
        readModels: {},
      } as unknown as Registry),
    });
    await app.commands.nameShop?.({ shopId: "s-1", name: "one" });
    calls = 0;
    await app.commands.nameShop?.({ shopId: "s-1", name: "two" }, { idempotencyKey: "two" });
    await app.commands.nameShop?.({ shopId: "s-1", name: "two" }, { idempotencyKey: "two" });
    expect(calls).toBe(0);
    await register(app, "c-1");
    calls = 0;
    await app.commands.registerCustomer?.({ customerId: "c-1", email: "new@example.com" });
    expect(calls).toBeGreaterThan(0);
    await app.stop();
  });
});
