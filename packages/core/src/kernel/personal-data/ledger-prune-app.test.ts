import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { testPersonalKey } from "../../adapter/testing/fixtures.ts";
import type { Config, ProjectConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { DurationInput } from "../../contracts/duration.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { OnPersonalDataAccessArgs, PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { createRecordingLogger, landedRowFor } from "../test-support.ts";
import { PERSONAL_DATA_ACCESSED } from "./access.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { forgetLedgerPruneLogOf, pruneTenantForgetLedger } from "./ledger-prune.ts";
import { listForgetLedgerTenants } from "./ledger-tenants.ts";
import { masterKey } from "./master-key.ts";
import { withdrawalOf } from "./redaction-withdrawal.ts";
import { listStrandedForgetLedgerEntries } from "./stranded.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const DAY = 24 * 60 * 60_000;
const START = new Date("2026-03-01T00:00:00.000Z");
const KEEP_FOR_MS = 30 * DAY;
const LATER = new Date(START.getTime() + KEEP_FOR_MS + 2 * DAY);

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ name: personal(z.string()) }),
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
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ name: command.payload.name })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const configOf = (
  storage: Adapter,
  store: ForgetLedgerSource,
  keepFor?: DurationInput,
): Config => ({
  storage,
  runtime: {
    personalData: {
      forgetLedger: keepFor === undefined ? { store } : { store, keepFor },
    },
  },
});

let starts = 0;

const start = async (config: Config, registered: Registry = registry) => {
  starts += 1;
  const app = await createApp({
    registry: registered,
    config,
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
  });
  stops.push(() => app.stop());
  return app;
};

const entry = (personId: string, eventId: string, at: Date): ForgetLedgerEntry => ({
  personId,
  categories: null,
  eventId,
  forgottenAt: at.toISOString(),
  reason: "requested",
});

const entriesOf = async (ledger: ForgetLedger): Promise<readonly string[]> =>
  (await ledger.read({ limit: 100 })).map(({ personId }) => personId);

describe("pruning a tenant's forget ledger with no app running", () => {
  it("records each prune in the access log, as whoever ran it, refused or failed included, naming no one", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const config = configOf(storage, ledgerAdapter, "30d");
    const app = await start(config);
    await app.forget("ana");
    await app.stop();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const accesses: PersonalDataAccess[] = [];
    const audited = {
      ...registry,
      audit: {
        onPersonalDataAccess: ({ access }: { access: PersonalDataAccess }) => {
          accesses.push(access);
        },
        onHostRejection: () => undefined,
      },
    } as Registry;
    const pruned = await pruneTenantForgetLedger({
      logger: silentLogger,
      registry: audited,
      config,
      now: LATER,
      actor: "ops-1",
    });
    expect(pruned).toMatchObject({ entries: 1, named: true });
    expect(await entriesOf(ledger)).toEqual([]);
    // Nothing left: recorded all the same, as a call.
    await pruneTenantForgetLedger({ logger: silentLogger, registry: audited, config, now: LATER });
    // An actor `as` refuses, named nowhere.
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: audited,
        config,
        now: LATER,
        actor: "",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    // Without keepFor, refused before anything opens.
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: audited,
        config: configOf(storage, ledgerAdapter),
        actor: "ops-1",
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    // A prune that fails once sent may have removed some: a forgotten tenant's ledger is pruned
    // past keepFor alone.
    await ledger.append([entry("bo", "e-bo", START)]);
    await ledger.fence.set({
      state: "forgotten",
      tenant: DEFAULT_TENANT,
      since: START.toISOString(),
    });
    const down = new Error("the ledger is down");
    const failing = configOf(
      storage,
      defineForgetLedger(async (args) => {
        const inner = await ledgerAdapter.createForgetLedger(args);
        return { ...inner, prune: () => Promise.reject(down) };
      }),
      "30d",
    );
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: audited,
        config: failing,
        now: LATER,
        actor: "ops-1",
      }),
    ).rejects.toBe(down);
    const record = (
      actor: string | null,
      outcome: string,
      detail: unknown,
      errorName: string | null = null,
    ) =>
      expect.objectContaining({
        operation: "pruneForgetLedger",
        actor,
        persons: [],
        personCount: 0,
        outcome,
        errorName,
        detail,
      });
    expect(accesses).toEqual([
      record("ops-1", "ok", {
        before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
        entries: 1,
        named: true,
        former: false,
      }),
      record(null, "ok", {
        before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
        entries: 0,
        named: true,
        former: false,
      }),
      record(null, "refused", null, "ValidationError"),
      record("ops-1", "refused", null, "ConfigurationError"),
      record("ops-1", "failed", null, "Error"),
    ]);
  });

  it("logs a record its hook fails to take at error, naming the hook's error without its text unless told", async () => {
    const ledgerAdapter = memory();
    const config = configOf(memory(), ledgerAdapter, "30d");
    const failing = {
      ...registry,
      audit: {
        onPersonalDataAccess: () => {
          throw new Error("sink at secret.example");
        },
        onHostRejection: () => undefined,
      },
    } as Registry;
    const unrecorded = async (errorText?: "include") => {
      const { logger, entries } = createRecordingLogger("include");
      await expect(
        pruneTenantForgetLedger({
          logger,
          registry: failing,
          config,
          now: LATER,
          ...(errorText === undefined ? {} : { errorText }),
        }),
      ).rejects.toThrow("sink at secret.example");
      return entries.filter(({ level }) => level === "error").map(({ fields }) => fields);
    };
    expect(await unrecorded()).toEqual([
      expect.not.objectContaining({ errorMessage: expect.anything() }),
    ]);
    expect(await unrecorded("include")).toEqual([
      expect.objectContaining({ errorMessage: "sink at secret.example" }),
    ]);
  });

  it("records what a ledger pruning itself removed, through forgetLedgerPruneLogOf, and refuses a registry without the hook", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const record = forgetLedgerPruneLogOf({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: (args: OnPersonalDataAccessArgs) => {
            received.push(args);
          },
          onHostRejection: () => undefined,
        },
      } as Registry,
      logger: silentLogger,
      clock: createFixedClock(LATER),
    });
    await record({ env: { E: "1" }, tenant: "acme", before: START.toISOString(), entries: 0 });
    await record({ env: { E: "1" }, tenant: "acme", before: START.toISOString(), entries: 2 });
    expect(received).toEqual([
      {
        env: { E: "1" },
        tenant: "acme",
        logger: expect.anything(),
        access: {
          operation: "pruneForgetLedger",
          actor: null,
          persons: [],
          personCount: 0,
          at: LATER.toISOString(),
          outcome: "ok",
          errorName: null,
          errorCode: null,
          restricted: null,
          detail: { before: START.toISOString(), entries: 2, named: true, former: false },
        },
      },
    ]);
    expect(() =>
      forgetLedgerPruneLogOf({
        registry: { ...registry, audit: {} } as unknown as Registry,
        logger: silentLogger,
      }),
    ).toThrow("bounda.audit.ts does not export onPersonalDataAccess");
  });

  it("refuses a registry whose bounda.audit.ts does not export onPersonalDataAccess, pruning nothing", async () => {
    const ledgerAdapter = memory();
    const config = configOf(memory(), ledgerAdapter, "30d");
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry("bo", "e-bo", START)]);
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: { ...registry, audit: {} } as unknown as Registry,
        config,
        now: LATER,
      }),
    ).rejects.toThrow(
      "bounda.audit.ts does not export onPersonalDataAccess, the function the access log goes to",
    );
    expect(await entriesOf(ledger)).toEqual(["bo"]);
  });

  it("keeps what the database has yet to apply until an app of the tenant applies it, then removes it", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const config = configOf(storage, ledgerAdapter, "30d");
    const first = await start(config);
    const commands = first.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "ana", name: "Ana" });
    await first.forget("ana");
    await first.runUntilIdle();
    await first.stop();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    // A forgetting the database lost, as a copy restored while the app was stopped did.
    await ledger.append([entry("cy", "lost-cy", new Date(START.getTime() - DAY))]);

    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: new Date(START.getTime() - DAY).toISOString(),
      entries: 0,
      unapplied: true,
      named: true,
      former: false,
      stranded: false,
    });
    expect(await entriesOf(ledger)).toEqual(["cy", "ana"]);

    await start(config).then((app) => app.stop());
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
      entries: 2,
      unapplied: false,
      named: true,
      former: false,
      stranded: false,
    });
    expect(await entriesOf(ledger)).toEqual([]);
  });

  it("keeps a forgetting the database lacks that landed after its reconciliation read entries timed after it", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const config = configOf(storage, ledgerAdapter, "30d");
    const first = await start(config);
    const commands = first.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "ana", name: "Ana" });
    await first.forget("ana");
    await first.runUntilIdle();
    await first.stop();
    // Its start reads the forgetting of Ana, timed after the one that lands next.
    await start(config).then((app) => app.stop());
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    // A forgetting the database lost, landed late, as a write given up for its timeout lands.
    await ledger.append([entry("cy", "lost-cy", new Date(START.getTime() - DAY))]);

    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({
      before: new Date(START.getTime() - DAY).toISOString(),
      unapplied: true,
    });
    expect(await entriesOf(ledger)).toEqual(["cy", "ana"]);
  });

  it("refuses to prune a ledger of your own without readLanded, pruning nothing", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const byTime = defineForgetLedger(async ({ tenant }) => {
      const { readLanded: _, ...ledger } = await ledgerAdapter.createForgetLedger({ tenant });
      return ledger as ForgetLedger;
    });
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry("cy", "lost-cy", new Date(START.getTime() - 40 * DAY))]);
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(storage, byTime, "30d"),
        now: LATER,
      }),
    ).rejects.toThrow(/has no readLanded/);
    expect(await entriesOf(ledger)).toEqual(["cy"]);
  });

  it("prunes past keepFor, without opening its database, a tenant forgotten while its ledger did not answer", async () => {
    const base = memory();
    let opened = 0;
    const storage: Adapter = {
      ...base,
      createStorage: async () => {
        opened += 1;
        return base.createStorage();
      },
    };
    const ledgerAdapter = memory();
    const inner = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const config = configOf(
      storage,
      defineForgetLedger(() => ({
        ...inner,
        fence: {
          read: inner.fence.read,
          set: async () => {
            throw new Error("the ledger is down");
          },
        },
      })),
      "30d",
    );
    const app = await start(config);
    await app.forgetTenant(DEFAULT_TENANT);
    await app.stop();
    expect((await inner.fence.read()).state).toBe("open");
    await inner.append([entry("ana", "e-ana", new Date(START.getTime() - DAY))]);
    opened = 0;
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
      entries: 1,
      unapplied: false,
      named: true,
      former: false,
      stranded: false,
    });
    expect(opened).toBe(0);
    expect(await entriesOf(inner)).toEqual([]);
  });

  it("asks the tenant key store whether the tenant was forgotten and which declarations it holds, and closes it each time", async () => {
    const closed: string[] = [];
    const store = createMemoryTenantKeyStore();
    const ledgerAdapter = memory();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry("ana", "e-ana", START)]);
    const config: Config = {
      storage: memory(),
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "PRUNE_KEY" }),
          tenantKeys: defineTenantKeyStore(() => ({
            ...store,
            close: async () => {
              closed.push("tenant keys");
            },
          })),
          forgetLedger: { store: ledgerAdapter, keepFor: "30d" },
        },
      },
    };
    const env = { PRUNE_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) };
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, env, now: LATER }),
    ).toMatchObject({
      unapplied: true,
    });
    expect(closed).toEqual(["tenant keys", "tenant keys"]);
  });

  it("keeps what a database without keys has not applied, with no tenant key store to ask", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-prune-"));
    try {
      const { adapter, db } = createNodeSqliteAdapter(join(directory, "store.db"));
      const ledgerAdapter = memory();
      const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.append([entry("ana", "e-ana", START)]);
      expect(
        await pruneTenantForgetLedger({
          logger: silentLogger,
          registry,
          config: configOf(adapter, ledgerAdapter, "30d"),
          now: LATER,
        }),
      ).toEqual({
        tenant: DEFAULT_TENANT,
        before: START.toISOString(),
        entries: 0,
        unapplied: true,
        named: true,
        former: false,
        stranded: false,
      });
      db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("prunes the tenant named, and leaves the others' entries", async () => {
    const ledgerAdapter = memory();
    const old = new Date(START.getTime() - DAY);
    for (const tenant of ["acme", "globex"]) {
      const ledger = await ledgerAdapter.createForgetLedger({ tenant });
      await ledger.append([entry(`${tenant}-p`, `${tenant}-e`, old)]);
      // Forgotten, so its database is never opened.
      await ledger.fence.set({ state: "forgotten", tenant, since: old.toISOString() });
    }
    const config = configOf(memory(), ledgerAdapter, "30d");
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        tenant: "acme",
        now: LATER,
      }),
    ).toMatchObject({
      tenant: "acme",
      unapplied: false,
    });
    expect(await entriesOf(await ledgerAdapter.createForgetLedger({ tenant: "acme" }))).toEqual([]);
    expect(await entriesOf(await ledgerAdapter.createForgetLedger({ tenant: "globex" }))).toEqual([
      "globex-p",
    ]);
  });

  it("leaves a database without Bounda's tables as it is, and keeps every entry", async () => {
    const { adapter } = createNodeSqliteAdapter(":memory:");
    const ledgerAdapter = memory();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry("ana", "e-ana", START)]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(adapter, ledgerAdapter, "30d"),
        now: LATER,
      }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: START.toISOString(),
      entries: 0,
      unapplied: true,
      named: true,
      former: false,
      stranded: false,
    });
    expect(await entriesOf(ledger)).toEqual(["ana"]);
    expect((await adapter.schemaVersions()).find(({ scope }) => scope === "storage")?.version).toBe(
      0,
    );
  });

  it("refuses without a forget ledger, without keepFor, or with one that expires its entries on its own", async () => {
    const { prune: _, ...expiring } = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const closed: string[] = [];
    const cases: readonly [Config, RegExp][] = [
      [{ storage: memory() }, /needs runtime\.personalData\.forgetLedger$/],
      [configOf(memory(), memory()), /needs runtime\.personalData\.forgetLedger\.keepFor/],
      [
        configOf(
          memory(),
          defineForgetLedger(() => ({
            ...expiring,
            close: async () => {
              closed.push("expiring");
            },
          })),
          "30d",
        ),
        /expires its entries on its own/,
      ],
      // One that holds nothing open.
      [
        configOf(
          memory(),
          defineForgetLedger(() => expiring),
          "30d",
        ),
        /expires its entries on its own/,
      ],
    ];
    for (const [config, message] of cases) {
      await expect(
        pruneTenantForgetLedger({ logger: silentLogger, registry, config }),
      ).rejects.toThrow(message);
      await expect(listForgetLedgerTenants({ config })).rejects.toThrow(message);
      await expect(
        pruneTenantForgetLedger({ logger: silentLogger, registry, config }),
      ).rejects.toBeInstanceOf(ConfigurationError);
    }
    expect(closed).toEqual(["expiring", "expiring", "expiring"]);
  });

  it("closes the database it opened and the ledger, once pruned", async () => {
    const closed: string[] = [];
    const base = memory();
    const storage: Adapter = {
      ...base,
      createStorage: async () => {
        const opened = await base.createStorage();
        return {
          ...opened,
          close: async () => {
            closed.push("storage");
            await opened.close();
          },
        };
      },
    };
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry("ana", "e-ana", START)]);
    const config = configOf(
      storage,
      defineForgetLedger(() => ({
        ...ledger,
        close: async () => {
          closed.push("ledger");
        },
      })),
      "30d",
    );
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({
      unapplied: true,
    });
    expect(closed).toEqual(["storage", "ledger"]);
    expect(await listForgetLedgerTenants({ config })).toEqual({
      tenants: [DEFAULT_TENANT],
      stores: [
        {
          store: config.runtime?.personalData?.forgetLedger?.store,
          through: DEFAULT_TENANT,
          tenants: [DEFAULT_TENANT],
          named: [DEFAULT_TENANT],
          former: [],
        },
      ],
      unreached: [],
    });
    expect(closed).toEqual(["storage", "ledger", "ledger"]);
  });
});

type Commands = Record<string, (payload: { customerId: string; name: string }) => Promise<unknown>>;

const register = async (app: Awaited<ReturnType<typeof start>>, ...persons: string[]) => {
  for (const person of persons) {
    await (app.commands as unknown as Commands).registerCustomer?.({
      customerId: person,
      name: person,
    });
  }
  await app.runUntilIdle();
};

const intention = (
  personId: string,
  eventId: string,
  at: Date,
  extra: Partial<ForgetLedgerEntry> = {},
): ForgetLedgerEntry => ({ ...entry(personId, eventId, at), committed: false, ...extra });

describe("pruning, with the app's registry, the intentions only the app decides", () => {
  it("removes a redaction's intention once it would make no field unreadable, and keeps it while it would", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const config = configOf(storage, ledgerAdapter, "30d");
    const app = await start(config);
    await register(app, "ana");
    const [registered] = await app.events.read({ limit: 1 });
    if (registered === undefined) throw new Error("ana registered");
    const target = {
      id: registered.id,
      aggregateType: "customer",
      aggregateId: "ana",
      type: "CustomerRegistered",
      fields: ["name"],
    };
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    // A redaction whose commit never happened, and that would still seal ana's name.
    await ledger.append([
      intention("ana", "redaction-ana", START, { redaction: { events: [target] } }),
    ]);
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({
      before: START.toISOString(),
      unapplied: true,
    });

    // Redacted since, the name reads as redacted: nothing is left for the intention to seal.
    await app.redact("ana", { events: [target] } as never);
    await app.runUntilIdle();
    await app.stop();
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({
      before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
      unapplied: false,
    });
    expect(await entriesOf(ledger)).toEqual([]);
  });

  it("removes a retention's intention whose person the retention would not have forgotten then, and keeps one whose person it would", async () => {
    for (const [idle, expected] of [
      [40, false],
      [50, true],
    ] as const) {
      const storage = memory();
      const ledgerAdapter = memory();
      const config: Config = {
        storage,
        runtime: {
          personalData: {
            retention: "45d",
            forgetLedger: { store: ledgerAdapter, keepFor: "30d" },
          },
        },
      };
      const app = await start(config);
      await register(app, "ana");
      await app.stop();
      const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      const asked = new Date(START.getTime() + idle * DAY);
      await ledger.append([intention("ana", "retention-ana", asked, { reason: "retention" })]);
      const now = new Date(asked.getTime() + 31 * DAY);
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now }),
      ).toMatchObject({
        unapplied: expected,
      });
    }
  });

  it("removes the intention of a process's forgetting a restriction refused, though the restriction was lifted since, and keeps one nothing refused", async () => {
    for (const [restricted, unapplied] of [
      [true, false],
      [false, true],
    ] as const) {
      const ledgerAdapter = memory();
      const config = configOf(memory(), ledgerAdapter, "30d");
      const app = await start(config);
      await register(app, "ana");
      if (restricted) {
        await app.restrict("ana", { ground: "legal-claims" });
        await app.unrestrict("ana", { notice: "given" });
      }
      await app.runUntilIdle();
      await app.stop();
      const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.append([intention("ana", "process-ana", START, { waitsForLift: true })]);
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
      ).toMatchObject({ unapplied });
    }
  });

  it("refuses a registry the app would refuse, once it opens the database", async () => {
    const ledgerAdapter = memory();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([intention("ana", "e-ana", START)]);
    const customer = registry.aggregates.customer;
    for (const [refused, message] of [
      [{ ...registry, aggregates: { ...registry.aggregates, other: customer } }, /defined in both/],
      [
        { ...registry, aggregates: { customer: { ...customer, stateFingerprint: "" } } },
        /Invalid registry/,
      ],
    ] as const) {
      await expect(
        pruneTenantForgetLedger({
          logger: silentLogger,
          registry: refused as Registry,
          config: configOf(memory(), ledgerAdapter, "30d"),
          now: LATER,
        }),
      ).rejects.toThrow(message);
    }
    expect(await entriesOf(ledger)).toEqual(["ana"]);
  });
});

describe("pruning, and listing what is stranded, by the categories the database recorded", () => {
  const registered = async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const config = configOf(storage, ledgerAdapter, "30d");
    const app = await start(config);
    await register(app, "ana");
    await app.stop();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    return { storage, ledgerAdapter, config, ledger };
  };

  it("keeps an intention that names a category only newer code declares, which only that code tells applied", async () => {
    const { config, ledger } = await registered();
    await ledger.append([intention("ana", "profile-ana", START, { categories: ["profile"] })]);
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({ before: START.toISOString(), unapplied: true });
    expect(await entriesOf(ledger)).toEqual(["ana"]);
  });

  it("lists as stranded an entry that names a category only newer code declares, before where the reconciliation reads", async () => {
    const { storage, config, ledger } = await registered();
    const lost = { ...entry("ana", "lost-ana", START), categories: ["profile"] };
    await ledger.append([lost]);
    const landed = (await ledger.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await (await storage.createStorage()).checkpointStore.set(
      await landedRowFor(ledger),
      landed + 1,
    );
    expect(await listStrandedForgetLedgerEntries({ config, registry, now: LATER })).toEqual({
      tenant: DEFAULT_TENANT,
      entries: [lost],
      unreached: [],
    });
  });

  it("refuses a database that recorded keys in a category the registry neither declares nor retires, as the start does, pruning and listing nothing", async () => {
    const { storage, config, ledger } = await registered();
    await ledger.append([intention("ana", "e-ana", START)]);
    await (await storage.createStorage()).personalKeys.add(
      "ana",
      "legacy",
      testPersonalKey("legacy"),
    );
    const refusal =
      'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "legacy"';
    await expect(
      pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).rejects.toThrow(refusal);
    await expect(listStrandedForgetLedgerEntries({ config, registry, now: LATER })).rejects.toThrow(
      refusal,
    );
    expect(await entriesOf(ledger)).toEqual(["ana"]);
    // Retired, its whole declaration kept, it is pruned as the app reconciles it.
    const retiring = {
      ...registry,
      personalData: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          legacy: {
            basis: "consent",
            retention: "1y",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
            retired: true,
          },
        },
      },
    } as unknown as Registry;
    await expect(
      pruneTenantForgetLedger({ logger: silentLogger, registry: retiring, config, now: LATER }),
    ).resolves.toMatchObject({ tenant: DEFAULT_TENANT });
  });
});

describe("pruning a tenant's entries in a store its configuration no longer names", () => {
  // An app that wrote to `before`, whose configuration now names `now`.
  const moved = async () => {
    const storage = memory();
    const before = memory();
    const now = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob");
    await app.forget("ana");
    await app.runUntilIdle();
    await app.stop();
    return {
      before,
      now,
      storage,
      config: configOf(storage, now, "30d"),
      left: await before.createForgetLedger({ tenant: DEFAULT_TENANT }),
      named: await now.createForgetLedger({ tenant: DEFAULT_TENANT }),
    };
  };

  it("keeps what its database lacks, though its cursor read past it, and says no app reads it there once something would apply it", async () => {
    const { before, config, left } = await moved();
    // Lost by a copy restored once the ledger moved, older than what the database reads again: cy
    // holds no key, so nothing applies it, and the store keeps it for what it proves.
    const lost = entry("cy", "lost-cy", new Date(START.getTime() - DAY));
    await left.append([lost]);
    const kept = {
      tenant: DEFAULT_TENANT,
      before: lost.forgottenAt,
      unapplied: true,
      named: false,
      former: false,
    };
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toEqual({
      ...kept,
      entries: 0,
      stranded: false,
    });
    expect(await entriesOf(left)).toEqual(["cy", "ana"]);
    // bob still holds his key: his forgetting, lost the same way, is applied by no app.
    await left.append([entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2))]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toEqual({
      ...kept,
      entries: 0,
      stranded: true,
    });
    expect(await entriesOf(left)).toEqual(["cy", "bob", "ana"]);
    // Where the database reads it, the same store prunes it as read past.
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(memory(), before, "30d"),
        now: LATER,
      }),
    ).toMatchObject({ named: true });
  });

  it("removes what its database holds, and keeps what it lacks, stranded only while the ledger it names lacks it where its reconciliation reads", async () => {
    const { before, now, storage, config, left, named } = await moved();
    // bob's forgetting, lost by a copy restored once the ledger moved.
    const lost = entry("bob", "lost-bob", new Date(START.getTime() + 60 * 60_000));
    await left.append([lost]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: lost.forgottenAt,
      entries: 1,
      unapplied: true,
      named: false,
      former: false,
      stranded: true,
    });
    expect(await entriesOf(left)).toEqual(["bob"]);
    await named.append([lost]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ unapplied: true, named: false, stranded: false });
    // A database without Bounda's tables reads all the ledger it names.
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(memory(), now, "30d"),
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ unapplied: true, named: false, stranded: false });
    // Landed before where its reconciliation reads, as a copy restored after it read past it.
    const landed = (await named.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    const database = await storage.createStorage();
    const row = await landedRowFor(named);
    const read = await database.checkpointStore.get(row);
    await database.checkpointStore.set(row, landed + 1);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ unapplied: true, named: false, stranded: true });
    await database.checkpointStore.set(row, read);

    // Once applied, it goes.
    await start(config).then((app) => app.stop());
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toEqual({
      tenant: DEFAULT_TENANT,
      before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
      entries: 1,
      unapplied: false,
      named: false,
      former: false,
      stranded: false,
    });
    expect(await entriesOf(left)).toEqual([]);
  });

  it("prunes as named a store given by a definition whose ledgers tell the one the configuration names, and apart one whose ledgers tell another", async () => {
    const ledgers = memory();
    const of = (adapter: Adapter) =>
      defineForgetLedger(({ tenant }) => adapter.createForgetLedger({ tenant }));
    const pruned = (named: ForgetLedgerSource, store: ForgetLedgerSource) =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(memory(), named, "30d"),
        store,
        now: LATER,
      });
    expect(await pruned(ledgers, of(ledgers))).toMatchObject({ named: true });
    expect(await pruned(of(ledgers), of(ledgers))).toMatchObject({ named: true });
    expect(await pruned(of(ledgers), of(memory()))).toMatchObject({ named: false });
  });

  it("closes the ledger the configuration names once it has opened it, and tells nothing stranded where nothing is older than keepFor", async () => {
    const ledgers = memory();
    let closed = 0;
    const named = defineForgetLedger(async ({ tenant }) => ({
      ...(await ledgers.createForgetLedger({ tenant })),
      close: async () => {
        closed += 1;
      },
    }));
    const left = memory();
    // Younger than keepFor, of a person nobody holds a key of.
    await (await left.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      entry("bob", "young-bob", new Date(LATER.getTime() - DAY)),
    ]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: configOf(memory(), named, "30d"),
        store: left,
        now: LATER,
      }),
    ).toMatchObject({ unapplied: false, named: false, stranded: false });
    expect(closed).toBe(1);
  });

  it("prunes as named the store the configuration names, given by another definition of the same database", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-prune-"));
    try {
      const path = join(directory, "ledger.db");
      const first = createNodeSqliteAdapter(path);
      const second = createNodeSqliteAdapter(path);
      try {
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config: configOf(memory(), first.adapter, "30d"),
            store: second.adapter,
            now: LATER,
          }),
        ).toMatchObject({ named: true });
      } finally {
        // An open file cannot be removed on Windows.
        first.db.close();
        second.db.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses, pruning nothing, when the ledger the configuration names cannot be read", async () => {
    const { before, left } = await moved();
    await left.append([entry("cy", "lost-cy", new Date(START.getTime() - DAY))]);
    const config = configOf(
      memory(),
      defineForgetLedger(() => {
        throw new Error("the ledger is gone");
      }),
      "30d",
    );
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).rejects.toThrow("the ledger is gone");
    expect(await entriesOf(left)).toEqual(["cy", "ana"]);
  });
});

describe("pruning beside a storage only its host opens", () => {
  it("refuses, and closes the ledger", async () => {
    const closed: string[] = [];
    const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
    const config: Config = {
      storage: { kind: "bounda-adapter", name: "host-only", options: {} } as unknown as Adapter,
      runtime: {
        personalData: {
          forgetLedger: {
            store: defineForgetLedger(() => ({
              ...ledger,
              close: async () => {
                closed.push("ledger");
              },
            })),
            keepFor: "30d",
          },
        },
      },
    };
    await expect(
      pruneTenantForgetLedger({ logger: silentLogger, registry, config }),
    ).rejects.toThrow(/opened only by its host/);
    expect(closed).toEqual(["ledger"]);
  });
});

describe("the entries of a tenant no app applies", () => {
  const withReason = (
    base: ForgetLedgerEntry,
    reason: ForgetLedgerEntry["reason"],
  ): ForgetLedgerEntry => ({ ...base, reason });

  it("lists, each once, those in a store its configuration no longer names, and in the one it names from before where it reads", async () => {
    const storage = memory();
    const before = memory();
    const older = memory();
    const now = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob", "cy");
    await app.forget("ana");
    await app.runUntilIdle();
    await app.stop();
    // Its start reads ana's forgetting, which moves the database's cursor to it.
    await (await start(configOf(storage, before, "30d"))).stop();
    const lostBob = entry("bob", "lost-bob", new Date(START.getTime() + 60_000));
    const lostCy = entry("cy", "lost-cy", new Date(START.getTime() - DAY));
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    await left.append([
      lostBob,
      // Nobody holds a key it names, and the retention decides its own again.
      entry("zed", "lost-zed", START),
      withReason(entry("cy", "retained-cy", START), "retention"),
    ]);
    // Each once, the one the ledger the configuration names holds too.
    await (await older.createForgetLedger({ tenant: DEFAULT_TENANT })).append([lostBob, lostCy]);
    // Landed before where the database's reconciliation reads the ledger it names.
    const named = await now.createForgetLedger({ tenant: DEFAULT_TENANT });
    await named.append([lostCy]);
    const landed = (await named.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await (await storage.createStorage()).checkpointStore.set(
      await landedRowFor(named),
      landed + 1,
    );
    const project: ProjectConfig = ({ tenant }) =>
      tenant === "holder"
        ? configOf(memory(), before)
        : tenant === "elder"
          ? configOf(memory(), older)
          : configOf(storage, now, "30d");
    expect(
      await listStrandedForgetLedgerEntries({
        config: project,
        registry,
        tenants: ["holder", "elder"],
        now: LATER,
      }),
    ).toEqual({ tenant: DEFAULT_TENANT, entries: [lostCy, lostBob], unreached: [] });
    // Not reached, a store no configuration names holds nothing that is listed.
    expect(
      (await listStrandedForgetLedgerEntries({ config: project, registry, now: LATER })).entries,
    ).toEqual([lostCy]);
  });

  it("reads a former ledger whole for what its database lacks, whatever row the database keeps of it or of the ledger it names, and prunes it as a store left behind", async () => {
    const storage = memory();
    const before = memory();
    const now = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob");
    await app.forget("ana");
    await app.runUntilIdle();
    await app.stop();
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    const named = await now.createForgetLedger({ tenant: DEFAULT_TENANT });
    // bob's forgetting, lost by a copy restored once the ledger moved: written to the store left
    // behind, before where the database's row of that store says it read, and the row it keeps of
    // the ledger it names now past everything.
    const lost = entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2));
    await left.append([lost]);
    const checkpoints = (await storage.createStorage()).checkpointStore;
    const landedLeft = (await left.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await checkpoints.set(await landedRowFor(left), landedLeft + 1);
    await named.append([entry("cy", "named-cy", START)]);
    await checkpoints.set(await landedRowFor(named), Number.MAX_SAFE_INTEGER);
    const config: Config = {
      storage,
      runtime: {
        personalData: {
          forgetLedger: { store: now, keepFor: "30d" },
          formerForgetLedgers: [before],
        },
      },
    };
    expect(await listStrandedForgetLedgerEntries({ config, registry, now: LATER })).toEqual({
      tenant: DEFAULT_TENANT,
      entries: [lost],
      unreached: [],
    });
    const { stores } = await listForgetLedgerTenants({ config });
    const former = stores.find(({ former: naming }) => naming.includes(DEFAULT_TENANT));
    expect(former?.store).toBe(before);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ named: false, former: true, unapplied: true, stranded: true });
    // The prune stops short at what the database lacks, and keeps what came after it.
    expect(await entriesOf(left)).toEqual(["bob", "ana"]);
  });

  it("lists nothing of a former ledger past the row the database keeps of it, which the app's reconciliation reads, nor calls it stranded, and the next start applies it", async () => {
    const storage = memory();
    const before = memory();
    const now = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob");
    await app.forget("ana");
    await app.runUntilIdle();
    await app.stop();
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    // bob's forgetting, lost by a copy restored once the ledger moved, landed past the row.
    const lost = entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2));
    await left.append([lost]);
    const checkpoints = (await storage.createStorage()).checkpointStore;
    const [, lastLanded] = (await left.readLanded?.({ limit: 10 })) ?? [];
    expect(await checkpoints.get(await landedRowFor(left))).toBeLessThan(lastLanded?.landed ?? 0);
    const config: Config = {
      storage,
      runtime: {
        personalData: {
          forgetLedger: { store: now, keepFor: "30d" },
          formerForgetLedgers: [before],
        },
      },
    };
    expect(
      (await listStrandedForgetLedgerEntries({ config, registry, now: LATER })).entries,
    ).toEqual([]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ named: false, former: true, unapplied: true, stranded: false });
    // Named nowhere among the former ones, it is stranded.
    const unnamed: Config = {
      storage,
      runtime: { personalData: { forgetLedger: { store: now, keepFor: "30d" } } },
    };
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config: unnamed,
        store: before,
        now: LATER,
      }),
    ).toMatchObject({ named: false, former: false, unapplied: true, stranded: true });
    const next = await start(config);
    expect(
      (await next.events.read({ limit: 100 }))
        .filter(({ type }) => type === "PersonalDataForgotten")
        .map(({ id }) => id),
    ).toContain("lost-bob");
  });

  it("tells a store its configuration names among its former ones by the storeId it opens, though the walk gave it as another definition", async () => {
    const storage = memory();
    const before = memory();
    const now = memory();
    // Each resolution of a project's configuration defines its stores anew.
    const formerOf = () =>
      defineForgetLedger(({ tenant }) => before.createForgetLedger({ tenant }));
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob");
    await app.forget("ana");
    await app.runUntilIdle();
    await app.stop();
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    await left.append([entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2))]);
    const config: Config = {
      storage,
      runtime: {
        personalData: {
          forgetLedger: { store: now, keepFor: "30d" },
          formerForgetLedgers: [formerOf()],
        },
      },
    };
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry,
        config,
        store: formerOf(),
        now: LATER,
      }),
    ).toMatchObject({ named: false, former: true, unapplied: true, stranded: false });
  });

  it("lists every entry a database without Bounda's tables lacks that the ledger it names does not hold, and names a tenant it could not reach", async () => {
    const left = memory();
    const lost = entry("bob", "lost-bob", START);
    await (await left.createForgetLedger({ tenant: "acme" })).append([
      lost,
      withReason(entry("cy", "retained-cy", START), "retention"),
    ]);
    const broken = new Error("no configuration for broken");
    const project: ProjectConfig = ({ tenant }) => {
      if (tenant === "broken") throw broken;
      return tenant === "holder"
        ? configOf(memory(), left)
        : configOf(createNodeSqliteAdapter(":memory:").adapter, memory());
    };
    expect(
      await listStrandedForgetLedgerEntries({
        config: project,
        registry,
        tenant: "acme",
        tenants: ["holder", "broken"],
      }),
    ).toEqual({
      tenant: "acme",
      entries: [lost],
      unreached: [{ tenant: "broken", error: broken }],
    });
  });

  it("lists the entries of a store another tenant's configuration names among its former ones, which the tenant's own does not, and none of one its own names for a database without tables, which reads it from the first", async () => {
    const left = memory();
    const lost = entry("bob", "lost-bob", START);
    await (await left.createForgetLedger({ tenant: "acme" })).append([lost]);
    const withFormer = (config: Config): Config => ({
      ...config,
      runtime: {
        ...config.runtime,
        personalData: { ...config.runtime?.personalData, formerForgetLedgers: [left] },
      },
    });
    const storage = createNodeSqliteAdapter(":memory:").adapter;
    const others: ProjectConfig = ({ tenant }) =>
      tenant === "holder" ? withFormer(configOf(memory(), memory())) : configOf(storage, memory());
    expect(
      (
        await listStrandedForgetLedgerEntries({
          config: others,
          registry,
          tenant: "acme",
          tenants: ["holder"],
        })
      ).entries,
    ).toEqual([lost]);
    const own: ProjectConfig = () => withFormer(configOf(storage, memory()));
    expect(
      (await listStrandedForgetLedgerEntries({ config: own, registry, tenant: "acme" })).entries,
    ).toEqual([]);
  });

  it("reaches a store through the tenants the stores list, one that cannot list them read all the same, each opened with the tenant's keepFor", async () => {
    const storage = memory();
    const before = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "bob");
    await app.stop();
    const lost = entry("bob", "lost-bob", START);
    // Lists none of its tenants.
    const opened: (number | undefined)[] = [];
    let closed = 0;
    const close = async () => {
      closed += 1;
    };
    const unlisted = defineForgetLedger(async ({ tenant, keepForMs }) => {
      opened.push(keepForMs);
      const { tenants: _, ...ledger } = await before.createForgetLedger({ tenant });
      return { ...ledger, close };
    });
    await (await before.createForgetLedger({ tenant: DEFAULT_TENANT })).append([lost]);
    const shared = memory();
    const now = defineForgetLedger(async ({ tenant }) => ({
      ...(await shared.createForgetLedger({ tenant })),
      close,
    }));
    // The ledger the default tenant names lists holder, whose configuration names the old store.
    await (await shared.createForgetLedger({ tenant: "holder" })).append([entry("x", "x", START)]);
    const project: ProjectConfig = ({ tenant }) => {
      if (tenant === "holder") return configOf(memory(), unlisted, "30d");
      if (tenant !== DEFAULT_TENANT) throw new Error(`no configuration for ${tenant}`);
      return configOf(storage, now, "30d");
    };
    expect(
      await listStrandedForgetLedgerEntries({ config: project, registry, now: LATER }),
    ).toEqual({ tenant: DEFAULT_TENANT, entries: [lost], unreached: [] });
    expect(opened).toEqual([KEEP_FOR_MS, KEEP_FOR_MS]);
    // Every ledger it opened, closed: two to reach the stores, two to read them.
    expect(closed).toBe(4);
  });

  it("lists, with no ledger in force, the entries of a former ledger from before where the reconciliation reads it, which the app applies again by hand", async () => {
    const storage = memory();
    const before = memory();
    const app = await start(configOf(storage, before, "30d"));
    await register(app, "ana", "bob");
    await app.stop();
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    // bob's forgetting, landed before where the database's row of the store says it read.
    const lost = entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2));
    await left.append([lost]);
    const checkpoints = (await storage.createStorage()).checkpointStore;
    const landed = (await left.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await checkpoints.set(await landedRowFor(left), landed + 1);
    const config: Config = {
      storage,
      runtime: { personalData: { formerForgetLedgers: [before] } },
    };
    const { entries } = await listStrandedForgetLedgerEntries({ config, registry, now: LATER });
    expect(entries).toEqual([lost]);
    const formersOnly = await start(config);
    expect(await formersOnly.applyAgain(entries)).toEqual([
      { personId: "bob", eventId: "lost-bob", kind: "forgetting", outcome: "applied" },
    ]);
    expect(
      (await listStrandedForgetLedgerEntries({ config, registry, now: LATER })).entries,
    ).toEqual([]);
  });

  it("finds nothing to apply by hand, with no ledger at all, in a redaction's intention, looking for its withdrawal in no ledger", async () => {
    const app = await createApp({
      registry: { aggregates: {}, readModels: {} } as never,
      config: { storage: memory() },
      clock: createFixedClock(START),
    });
    stops.push(() => app.stop());
    const intention: ForgetLedgerEntry = {
      ...entry("ana", "by-hand", new Date(START.getTime() - DAY / 2)),
      redaction: {
        events: [
          {
            id: "e-1",
            aggregateType: "customer",
            aggregateId: "ana",
            type: "CustomerRegistered",
            fields: ["name"],
          },
        ],
      },
      committed: false,
    };

    expect(await app.applyAgain([intention])).toEqual([
      { personId: "ana", eventId: "by-hand", kind: "redaction", outcome: "inapplicable" },
    ]);
  });

  it("applies nothing by hand of a redaction's intention listed alone whose withdrawal a store the ledger moved away from keeps", async () => {
    const storage = memory();
    const before = memory();
    const app = await start({
      storage,
      runtime: { personalData: { formerForgetLedgers: [before] } },
    });
    await register(app, "ana");
    const [registered] = await app.events.read({ limit: 10 });
    if (registered === undefined) throw new Error("not registered");
    const intention: ForgetLedgerEntry = {
      ...entry("ana", "moved-away", new Date(START.getTime() - DAY / 2)),
      redaction: {
        events: [
          {
            id: registered.id,
            aggregateType: registered.aggregateType,
            aggregateId: registered.aggregateId,
            type: registered.type,
            fields: ["name"],
          },
        ],
      },
      committed: false,
    };
    await (await before.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      intention,
      { ...withdrawalOf(intention), committed: false },
    ]);

    expect(await app.applyAgain([intention])).toEqual([
      { personId: "ana", eventId: "moved-away", kind: "redaction", outcome: "inapplicable" },
    ]);
  });

  it("applies by hand, with the storage's ledger in force, a redaction's intention its list holds no withdrawal of", async () => {
    const app = await start({
      storage: memory(),
      runtime: { personalData: { formerForgetLedgers: [memory()] } },
    });
    await register(app, "ana");
    const [registered] = await app.events.read({ limit: 10 });
    if (registered === undefined) throw new Error("not registered");
    const intention: ForgetLedgerEntry = {
      ...entry("ana", "by-hand", new Date(START.getTime() - DAY / 2)),
      redaction: {
        events: [
          {
            id: registered.id,
            aggregateType: registered.aggregateType,
            aggregateId: registered.aggregateId,
            type: registered.type,
            fields: ["name"],
          },
        ],
      },
      committed: false,
    };

    expect(await app.applyAgain([intention])).toEqual([
      { personId: "ana", eventId: "by-hand", kind: "redaction", outcome: "applied" },
    ]);
  });

  it("lists nothing the reconciliation reads in the ledger in force, past its cursor, nor calls the ledger in force a former one though the configuration names its store again among them", async () => {
    const storage = memory();
    const now = memory();
    const app = await start(configOf(storage, now, "30d"));
    await register(app, "bob");
    await app.stop();
    const named = await now.createForgetLedger({ tenant: DEFAULT_TENANT });
    // Landed past the cursor, which the next start reads.
    const lost = entry("bob", "lost-bob", new Date(START.getTime() - DAY / 2));
    await named.append([lost]);
    const again = defineForgetLedger(({ tenant }) => now.createForgetLedger({ tenant }));
    const config: Config = {
      storage,
      runtime: {
        personalData: {
          forgetLedger: { store: now, keepFor: "30d" },
          formerForgetLedgers: [again],
        },
      },
    };
    expect(
      (await listStrandedForgetLedgerEntries({ config, registry, now: LATER })).entries,
    ).toEqual([]);
    expect(
      await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: LATER }),
    ).toMatchObject({ named: true, former: false });
  });

  it("refuses a configuration without a forget ledger, and a storage only its host opens", async () => {
    await expect(
      listStrandedForgetLedgerEntries({ config: { storage: memory() }, registry }),
    ).rejects.toThrow(
      "Listing stranded entries needs runtime.personalData.forgetLedger or formerForgetLedgers",
    );
    const hosted = {
      kind: "bounda-adapter",
      name: "cloudflare",
      options: {},
    } as unknown as Adapter;
    await expect(
      listStrandedForgetLedgerEntries({ config: configOf(hosted, memory()), registry }),
    ).rejects.toThrow(/opened only by its host/);
  });
});

describe("a tenant's entries in a store its definition opens only for another tenant", () => {
  // Two stores a definition picks between by tenant: beta's entries were in the first before it
  // moved to the second, where alpha's still are.
  const setUp = async ({
    forTenant = "same",
  }: {
    readonly forTenant?: "same" | "none" | "other";
  } = {}) => {
    const first = memory();
    const second = memory();
    const route = new Map<string, Adapter>([
      ["alpha", first],
      ["beta", second],
    ]);
    const sharded = defineForgetLedger(async ({ tenant }) => {
      const shard = route.get(tenant) ?? first;
      const ledger = await shard.createForgetLedger({ tenant });
      if (forTenant === "none") return ledger;
      const given = forTenant === "same" ? shard : second;
      return {
        ...ledger,
        forTenant: (other: string) => given.createForgetLedger({ tenant: other }),
      };
    });
    const storages = new Map<string, Adapter>([
      ["alpha", memory()],
      ["beta", memory()],
    ]);
    const project: ProjectConfig = ({ tenant }) =>
      configOf(storages.get(tenant) ?? memory(), sharded, "30d");
    const configFor = (tenant: string): Config =>
      configOf(storages.get(tenant) ?? memory(), sharded, "30d");
    for (const [tenant, person] of [
      ["alpha", "ana"],
      ["beta", "bob"],
    ] as const) {
      const app = await createApp({
        registry,
        config: configFor(tenant),
        tenant,
        ids: createSequentialIdGenerator({ prefix: `${tenant}-` }),
        clock: createFixedClock(START),
      });
      const commands = app.commands as unknown as Record<
        string,
        (payload: { customerId: string; name: string }) => Promise<unknown>
      >;
      await commands.registerCustomer?.({ customerId: person, name: person });
      await app.stop();
    }
    const lost = (person: string) =>
      entry(person, `lost-${person}`, new Date(START.getTime() - DAY));
    const betaInFirst = await first.createForgetLedger({ tenant: "beta" });
    await betaInFirst.append([lost("bob")]);
    const alphaInFirst = await first.createForgetLedger({ tenant: "alpha" });
    await alphaInFirst.append([lost("ana")]);
    return { sharded, project, configFor, betaInFirst, alphaInFirst, lost };
  };

  const listed = (project: ProjectConfig) =>
    listStrandedForgetLedgerEntries({
      config: project,
      registry,
      tenant: "beta",
      tenants: ["alpha"],
      now: LATER,
    });

  it("lists them through that tenant's ledger, applies them, and prunes them there, never another tenant's", async () => {
    const { sharded, project, configFor, betaInFirst, alphaInFirst, lost } = await setUp();
    expect(await listed(project)).toEqual({
      tenant: "beta",
      entries: [lost("bob")],
      unreached: [],
    });
    const { stores } = await listForgetLedgerTenants({
      config: project,
      tenant: "alpha",
      tenants: ["beta"],
    });
    expect(stores).toContainEqual({
      store: sharded,
      through: "alpha",
      tenants: ["alpha", "beta"],
      named: ["alpha"],
      former: [],
    });
    const prune = () =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        config: configFor("beta"),
        registry,
        tenant: "beta",
        store: sharded,
        through: "alpha",
        now: LATER,
      });
    expect(await prune()).toEqual({
      tenant: "beta",
      before: lost("bob").forgottenAt,
      entries: 0,
      unapplied: true,
      named: false,
      former: false,
      stranded: true,
    });

    const { logger, entries: logged } = createRecordingLogger();
    const app = await createApp({
      registry,
      config: configFor("beta"),
      tenant: "beta",
      ids: createSequentialIdGenerator({ prefix: "beta-again-" }),
      clock: createFixedClock(START),
      logger,
    });
    stops.push(() => app.stop());
    expect(
      (await app.applyAgain((await listed(project)).entries)).map(({ outcome }) => outcome),
    ).toEqual(["applied"]);
    await app.stop();
    // Recorded in the access log as any hand application is, naming no one.
    expect(
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "applyAgain"),
    ).toEqual([
      expect.objectContaining({
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: expect.objectContaining({ entries: 1, forgettings: 1 }),
      }),
    ]);
    expect((await listed(project)).entries).toEqual([]);
    expect(await prune()).toEqual({
      tenant: "beta",
      before: new Date(LATER.getTime() - KEEP_FOR_MS).toISOString(),
      entries: 1,
      unapplied: false,
      named: false,
      former: false,
      stranded: false,
    });
    expect(await entriesOf(betaInFirst)).toEqual([]);
    // Alpha's entries there, left as they were.
    expect(await entriesOf(alphaInFirst)).toEqual(["ana"]);
  });

  it("names, without listing it, a store whose ledger cannot open it for the tenant, or opens another", async () => {
    for (const [forTenant, message] of [
      [
        "none",
        "A forget ledger's store holds entries of beta that its configuration does not open for it: give that store's ledger forTenant()",
      ],
      [
        "other",
        "A forget ledger's forTenant() gave a ledger that does not tell the same store by its storeId",
      ],
    ] as const) {
      const { project, configFor, sharded } = await setUp({ forTenant });
      const { entries, unreached } = await listed(project);
      expect(entries).toEqual([]);
      expect(unreached).toEqual([
        {
          tenant: "alpha",
          error: expect.objectContaining({ name: "ConfigurationError", message }),
        },
      ]);
      await expect(
        pruneTenantForgetLedger({
          logger: silentLogger,
          config: configFor("beta"),
          registry,
          tenant: "beta",
          store: sharded,
          through: "alpha",
          now: LATER,
        }),
      ).rejects.toThrow(message);
    }
  });

  it("prunes the store the tenant's own definition opens for it as the one its configuration names, through itself unless told, and through no one without a store", async () => {
    const { sharded, configFor, betaInFirst } = await setUp();
    for (const args of [
      { store: sharded, through: "beta" },
      { store: sharded },
      // Without a store, the one the configuration names, whatever `through` says.
      { through: "alpha" },
    ]) {
      expect(
        await pruneTenantForgetLedger({
          logger: silentLogger,
          config: configFor("beta"),
          registry,
          tenant: "beta",
          ...args,
          now: LATER,
        }),
      ).toMatchObject({ named: true, stranded: false });
    }
    // The store it moved from, untouched.
    expect(await entriesOf(betaInFirst)).toEqual(["bob"]);
  });
});

// The app once `CustomerRegistered` is `CustomerJoined`.
const renamed = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerJoined: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ name: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      upcasts: { customerJoined: { formerly: ["CustomerRegistered"] } },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

// `renamed`, whose event also names the field anew.
const reshaped = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerJoined: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ fullName: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      upcasts: {
        customerJoined: {
          formerly: ["CustomerRegistered"],
          upcasts: [({ name }: { name: string }) => ({ fullName: name })],
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

describe("an entry that names an event as it was stored before a rename", () => {
  // ana registered under the name of then, and a redaction's intention, never committed, that
  // names her event that way.
  const written = async (config: Config) => {
    const app = await start(config);
    await register(app, "ana");
    const [registered] = await app.events.read({ limit: 1 });
    if (registered === undefined) throw new Error("ana registered");
    await app.stop();
    const target = {
      id: registered.id,
      aggregateType: "customer",
      aggregateId: "ana",
      type: "CustomerRegistered",
      fields: ["name"],
    };
    return {
      target,
      intention: intention("ana", "redaction-ana", START, { redaction: { events: [target] } }),
    };
  };

  it("is kept by a prune while it would seal the event, and listed as stranded under the name of now", async () => {
    const storage = memory();
    const before = memory();
    const now = memory();
    const { target, intention: asked } = await written(configOf(storage, before, "30d"));
    const left = await before.createForgetLedger({ tenant: DEFAULT_TENANT });
    await left.append([asked]);
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry: renamed,
        config: configOf(storage, before, "30d"),
        now: LATER,
      }),
    ).toMatchObject({ before: START.toISOString(), unapplied: true });
    expect(await entriesOf(left)).toEqual(["ana"]);

    // The ledger moved since: no app reads it where it was.
    const project: ProjectConfig = ({ tenant }) =>
      tenant === "holder" ? configOf(memory(), before) : configOf(storage, now, "30d");
    expect(
      (
        await listStrandedForgetLedgerEntries({
          config: project,
          registry: renamed,
          tenants: ["holder"],
          now: LATER,
        })
      ).entries,
    ).toEqual([{ ...asked, redaction: { events: [{ ...target, type: "CustomerJoined" }] } }]);
  });

  it("is listed as stranded under the name of now by a database without Bounda's tables", async () => {
    const left = memory();
    const target = {
      id: "e-ana",
      aggregateType: "customer",
      aggregateId: "ana",
      type: "CustomerRegistered",
      fields: ["name"],
    };
    const asked = intention("ana", "redaction-ana", START, { redaction: { events: [target] } });
    await (await left.createForgetLedger({ tenant: "acme" })).append([asked]);
    const project: ProjectConfig = ({ tenant }) =>
      tenant === "holder"
        ? configOf(memory(), left)
        : configOf(createNodeSqliteAdapter(":memory:").adapter, memory());
    expect(
      (
        await listStrandedForgetLedgerEntries({
          config: project,
          registry: renamed,
          tenant: "acme",
          tenants: ["holder"],
        })
      ).entries,
    ).toEqual([{ ...asked, redaction: { events: [{ ...target, type: "CustomerJoined" }] } }]);
  });

  it("is listed as stranded as the ledger keeps it, under the name of now, though the code of now reads its fields in another shape", async () => {
    const left = memory();
    const target = {
      id: "e-ana",
      aggregateType: "customer",
      aggregateId: "ana",
      type: "CustomerRegistered",
      fields: ["name"],
      schemaVersion: 1,
    };
    const asked = intention("ana", "redaction-ana", START, { redaction: { events: [target] } });
    await (await left.createForgetLedger({ tenant: "acme" })).append([asked]);
    const project: ProjectConfig = ({ tenant }) =>
      tenant === "holder"
        ? configOf(memory(), left)
        : configOf(createNodeSqliteAdapter(":memory:").adapter, memory());
    expect(
      (
        await listStrandedForgetLedgerEntries({
          config: project,
          registry: reshaped,
          tenant: "acme",
          tenants: ["holder"],
        })
      ).entries,
    ).toEqual([{ ...asked, redaction: { events: [{ ...target, type: "CustomerJoined" }] } }]);
  });

  it("is applied by hand", async () => {
    const config: Config = {
      storage: memory(),
      runtime: { personalData: { formerForgetLedgers: [memory()] } },
    };
    const { intention: asked } = await written(config);
    const app = await start(config, renamed);
    expect(await app.applyAgain([asked])).toEqual([
      { personId: "ana", eventId: "redaction-ana", kind: "redaction", outcome: "applied" },
    ]);
    const [joined] = (await app.exportPersonalData("ana")).events;
    expect(joined).toMatchObject({ type: "CustomerJoined", data: { name: null } });
  });
});
