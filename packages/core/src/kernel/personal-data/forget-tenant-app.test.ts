import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { testDeadLetter } from "../../adapter/testing/fixtures.ts";
import { configForTenant } from "../../config/define-config.ts";
import type { ProjectConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  TenantForgottenError,
  ValidationError,
} from "../../contracts/errors.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type {
  HostRejection,
  OnHostRejectionArgs,
  PersonalDataAccess,
} from "../../modules/audit.ts";
import type { PersonalDataForgottenEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, expectForgotten, expectTenantForgotten } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { HOST_REJECTED } from "../host-log.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { GENERATION_INTERVAL_MS, RESTORE_MARK } from "../shared/restores.ts";
import { createRecordingLogger } from "../test-support.ts";
import { PERSONAL_DATA_ACCESSED } from "./access.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { TENANT_CHECK_INTERVAL_MS } from "./forgotten-tenant.ts";
import { HOLD_MS } from "./hold.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "./wrapped-keys.ts";

interface CustomerRow {
  readonly customerId: string;
  readonly email: string | null;
  readonly contact: string | null;
}

type Builders = Readonly<Record<string, (payload?: unknown) => unknown>>;

const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "forget-tenant",
      state: { initialState: { email: null } },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string()),
              taxId: personal(z.string(), { category: "invoices" as never }),
              name: notPersonal(z.string()),
            }),
          evolve: ({ event }: { event: { payload: { email: string | null } } }) => ({
            email: event.payload.email,
          }),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: notPersonal(z.string()),
                taxId: notPersonal(z.string()),
                name: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string; taxId: string; name: string } };
              events: Builders;
            }) => [events.customerRegistered?.(command.payload)],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {
    customers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().optional().personal().index(),
          contact: f.string().optional().personal({ clear: true }),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              table: Table<CustomerRow>;
            }) => {
              await table.upsert({
                customerId: event.aggregateId,
                email: event.payload.email,
                contact: event.payload.email,
              });
            },
          },
        },
        bounda: {
          personalDataForgotten: {
            project: async ({
              event,
              table,
            }: {
              event: PersonalDataForgottenEvent;
              table: Table<CustomerRow>;
            }) => {
              await table.delete({ customerId: event.payload.personId });
            },
          },
        },
      },
      queries: {
        byEmail: {
          payload: ({ z }: PayloadArgs) => z.object({ email: z.string() }),
          repository: ({ table, email }: { table: Table<CustomerRow>; email: string }) =>
            table.findOne({ email }),
          handler: ({ repositoryData }: { repositoryData: CustomerRow | null }) => repositoryData,
        },
      },
    },
  },
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
} as unknown as Registry);

const snapshotted = { runtime: { overrides: { customer: { snapshot: { every: 1 } } } } };

// An app that declares no personal data, so it keeps no forget ledger and nothing of its work
// writes on its own, with a port whose implementation says when it is closed in `closed`.
const keylessWith = (closed: string[] = []): Registry =>
  stamped({
    aggregates: {
      counter: {
        events: {
          counted: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ by: notPersonal(z.number()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        commands: {},
        policies: {},
        processes: {},
        ports: {
          notifier: {
            smtp: {
              create: () => ({ [Symbol.asyncDispose]: async () => void closed.push("notifier") }),
            },
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);

interface Commands {
  readonly registerCustomer: (payload: {
    readonly customerId: string;
    readonly email: string;
    readonly taxId: string;
    readonly name: string;
  }) => Promise<unknown>;
}

const register = (app: Pick<BoundaApp, "commands">, customerId: string): Promise<unknown> =>
  (app.commands as unknown as Commands).registerCustomer({
    customerId,
    email: `${customerId}@example.com`,
    taxId: `tax-${customerId}`,
    name: `name of ${customerId}`,
  });

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const randomKey = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

describe("forgetTenant", () => {
  it("destroys the tenant's key, so nothing personal of it opens anywhere, and serves nothing more", async () => {
    const { app } = await createTestApp({ registry, config: snapshotted });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await register(app, "c-2");
    await app.runUntilIdle();
    const forgotten = await app.forgetTenant("default", { despiteLegalObligations: true });
    expect(forgotten).toEqual({
      tenant: "default",
      forgottenAt: expect.any(String),
      eventId: expect.any(String),
      keyCopies: { removed: [], refused: [], unreached: [] },
    });
    await expectTenantForgotten(app);
    await expect(register(app, "c-3")).rejects.toThrow(TenantForgottenError);
    await expect(app.exportPersonalData("c-1")).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
      tenant: "default",
      forgottenAt: forgotten.forgottenAt,
    });
    await expect(app.events.read()).rejects.toThrow(TenantForgottenError);
    await expect(app.exportTenant("default")).rejects.toThrow(TenantForgottenError);
    await expect(app.forget("c-1")).rejects.toThrow(TenantForgottenError);
    await expect(app.rotateTenantKey()).rejects.toThrow(TenantForgottenError);
    expect((await app.status()).tenant).toMatchObject({
      tenant: "default",
      forgottenAt: forgotten.forgottenAt,
      kid: null,
    });
    expect(await app.forgetTenant("default")).toEqual(forgotten);
    expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
  });

  it("empties a storage whose copies no key of the tenant's opens, once the recipients are told, and once only", async () => {
    const inner = memory();
    let discarded = 0;
    const adapter: Adapter = {
      ...inner,
      createStorage: async () => ({
        ...(await inner.createStorage()),
        discard: async () => {
          discarded += 1;
        },
      }),
    };
    const recording = createRecordingLogger();
    const app = await createApp({
      registry,
      config: { storage: adapter },
      logger: recording.logger,
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.forgetTenant("default", { despiteLegalObligations: true });
    expect(discarded).toBe(0);
    await app.runUntilIdle();
    expect(discarded).toBe(1);
    await app.runUntilIdle();
    expect(discarded).toBe(1);
    expect(recording.entries.map(({ message }) => message)).toContain(
      "tenant forgotten: its recipients are told, and its storage emptied",
    );
  });

  it("clears the forget ledger before it empties the storage, and tries both again after a clear that failed", async () => {
    const inner = memory();
    let discarded = 0;
    const adapter: Adapter = {
      ...inner,
      createStorage: async () => ({
        ...(await inner.createStorage()),
        discard: async () => {
          discarded += 1;
        },
      }),
    };
    const ledgers = memory();
    let clears = 0;
    const ledger = defineForgetLedger(async ({ tenant }) => {
      const kept = await ledgers.createForgetLedger({ tenant });
      return {
        ...kept,
        clear: async () => {
          clears += 1;
          if (clears === 1) throw new Error("ledger down");
          return kept.clear();
        },
      };
    });
    const clock = createFixedClock();
    const app = await createApp({
      registry,
      config: { storage: adapter, runtime: { personalData: { forgetLedger: { store: ledger } } } },
      clock,
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.forget("c-1");
    const kept = await ledgers.createForgetLedger({ tenant: DEFAULT_TENANT });
    expect(await kept.read({ limit: 10 })).toHaveLength(1);
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect([clears, discarded]).toEqual([1, 0]);
    expect(await app.nextDueAt()).toEqual(new Date(clock.now().getTime() + HOLD_MS));
    expect(await kept.read({ limit: 10 })).toHaveLength(1);
    // Told, but the database is still needed: a copy restored now would need the ledger.
    expect((await app.status()).forgottenTenant).toEqual({
      recipientsTold: true,
      forgetLedgerCleared: false,
      fileKeysDestroyed: true,
    });
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect([clears, discarded]).toEqual([2, 1]);
    expect(await kept.read({ limit: 10 })).toEqual([]);
    expect((await app.status()).forgottenTenant).toEqual({
      recipientsTold: true,
      forgetLedgerCleared: true,
      fileKeysDestroyed: true,
    });
    expect(await app.nextDueAt()).toBeNull();
  });

  it("clears what is left of a ledger cleared in part at the next pass, never in the same one", async () => {
    const ledgers = memory();
    const results = [false, true];
    let clears = 0;
    const ledger = defineForgetLedger(async ({ tenant }) => {
      const kept = await ledgers.createForgetLedger({ tenant });
      return {
        ...kept,
        clear: async () => {
          clears += 1;
          await kept.clear();
          return results.shift() ?? true;
        },
      };
    });
    const clock = createFixedClock();
    const app = await createApp({
      registry,
      config: { storage: memory(), runtime: { personalData: { forgetLedger: { store: ledger } } } },
      clock,
    });
    stops.push(() => app.stop());
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect(clears).toBe(1);
    expect(await app.nextDueAt()).toEqual(new Date(clock.now().getTime() + 1));
    clock.advance(1);
    await app.runUntilIdle();
    expect(clears).toBe(2);
    expect(await app.nextDueAt()).toBeNull();
  });

  it("raises the ledger's mark for an app without keys, which no forgetting of a tenant can reach", async () => {
    const keyless = stamped({
      aggregates: {
        counter: {
          events: {
            counted: {
              payload: ({ z, notPersonal }: EventPayloadArgs) =>
                z.object({ by: notPersonal(z.number()) }),
              evolve: ({ state }: { state: object }) => state,
            },
          },
          commands: {
            count: {
              module: {
                payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                  z.object({ counterId: notPersonal(z.string()) }),
                handler: ({ events }: { events: Builders }) => [events.counted?.({ by: 1 })],
              },
            },
          },
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry);
    const directory = mkdtempSync(join(tmpdir(), "bounda-keyless-ledger-"));
    const ledgers = memory();
    const app = await createApp({
      registry: keyless,
      config: {
        storage: createNodeSqliteAdapter(join(directory, "store.db")).adapter,
        runtime: { personalData: { forgetLedger: { store: ledgers } } },
      },
    });
    await (
      app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
    ).count?.({ counterId: "k-1" });
    await app.stop();
    const [raised] = await (await ledgers.createForgetLedger({ tenant: DEFAULT_TENANT })).readMark(
      RESTORE_MARK,
    );
    expect(raised?.value).toBeGreaterThan(0);
  });

  it("leaves the skeleton: the event of the forgetting, ids, types and the fields no schema marks", async () => {
    const adapter = memory();
    const { app } = await createTestApp({ registry, adapter });
    stops.push(() => app.stop());
    await register(app, "c-1");
    const storage = await adapter.createStorage();
    // A failure in the clear, which no key's destruction reaches, and no subscriber resolves now.
    await storage.subscriberFailures.record({
      subscriber: "projection:customers",
      position: 1,
      eventId: "e-1",
      eventType: "CustomerRegistered",
      person: null,
      errorName: "Error",
      errorMessage: "cannot project c-1@example.com",
      failedAt: "2026-01-01T00:00:00.000Z",
    });
    // Letters of the work the tenant gave up on, failed and resolved, whose text no key reaches.
    await storage.deadLetterStore.add({
      ...testDeadLetter("failed"),
      errorMessage: "c-1@example.com",
    });
    await storage.deadLetterStore.add(testDeadLetter("resolved"));
    await storage.deadLetterStore.updateStatus("resolved", "discarded", new Date());
    const { eventId } = await app.forgetTenant("default", { despiteLegalObligations: true });
    expect(await storage.subscriberFailures.list()).toEqual([]);
    expect(await storage.deadLetterStore.list()).toEqual([]);
    expect((await app.status()).subscriberFailureRetention).toBeNull();
    const events = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    expect(events.map(({ type, aggregateId }) => [type, aggregateId])).toEqual([
      ["CustomerRegistered", "c-1"],
      ["TenantForgotten", "default"],
    ]);
    expect(events[1]).toMatchObject({ id: eventId, aggregateType: "bounda" });
    // No recipient was disclosed anything: the event names none.
    expect(events[1]?.payload).toEqual({ tenant: "default", categories: ["default", "invoices"] });
    expect((events[0]?.payload as { name: string } | undefined)?.name).toBe("name of c-1");
    expect(await storage.tenancy.get()).toMatchObject({ tenant: "default" });
  });

  it("refuses another tenant's name, and keys a legal obligation keeps unless told, forgetting nothing", async () => {
    const { app } = await createTestApp({ registry });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await expect(app.forgetTenant("acme")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      message: "forgetTenant names tenant acme, and the app serves another",
    });
    const refused = await app.forgetTenant("default").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as Error).message).toContain("a legal obligation keeps (invoices)");
    expect((await app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
      email: "c-1@example.com",
    });
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await expectTenantForgotten(app);
  });

  it("records each call in the access log, naming no one: refused, then the forgetting, then the same forgetting again", async () => {
    const accesses: PersonalDataAccess[] = [];
    const { app } = await createTestApp({
      registry,
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await expect(app.forgetTenant("acme")).rejects.toThrow();
    await expect(app.forgetTenant("default")).rejects.toThrow("a legal obligation keeps");
    const forgotten = await app
      .as("ops-1")
      .forgetTenant("default", { despiteLegalObligations: true });
    await app.forgetTenant("default");
    const records = accesses
      .filter(({ operation }) => operation === "forgetTenant")
      .map(({ at: _at, ...access }) => access);
    const refused = {
      operation: "forgetTenant",
      actor: null,
      persons: [],
      personCount: 0,
      outcome: "refused",
      errorName: "ValidationError",
      errorCode: "VALIDATION_FAILED",
      restricted: null,
      detail: null,
    };
    const done = {
      ...refused,
      outcome: "ok",
      errorName: null,
      errorCode: null,
      detail: {
        eventId: forgotten.eventId,
        takenOver: false,
        keyCopies: { removed: 0, refused: 0, unreached: 0 },
      },
    };
    expect(records).toEqual([refused, refused, { ...done, actor: "ops-1" }, done]);
  });

  it("records a forgetting that failed once it destroyed the key as failed, and the call that settles it as ok", async () => {
    const adapter = memory();
    let failing = true;
    const flaky: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        const forgotten = storage.forgotten();
        return {
          ...storage,
          forgotten: () => ({
            ...forgotten,
            snapshotStore: {
              ...forgotten.snapshotStore,
              clear: async () => {
                if (failing) {
                  failing = false;
                  throw new Error("the database is busy");
                }
                await forgotten.snapshotStore.clear();
              },
            },
          }),
        };
      },
    };
    const accesses: PersonalDataAccess[] = [];
    const { app } = await createTestApp({
      registry,
      adapter: flaky,
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await expect(app.forgetTenant("default", { despiteLegalObligations: true })).rejects.toThrow(
      "the database is busy",
    );
    const settled = await app.forgetTenant("default");
    expect(
      accesses
        .filter(({ operation }) => operation === "forgetTenant")
        .map(({ outcome, errorName, detail }) => ({ outcome, errorName, detail })),
    ).toEqual([
      { outcome: "failed", errorName: "Error", detail: null },
      {
        outcome: "ok",
        errorName: null,
        detail: {
          eventId: settled.eventId,
          takenOver: false,
          keyCopies: { removed: 0, refused: 0, unreached: 0 },
        },
      },
    ]);
  });

  it("settles a forgetting cut short before the persons' keys went, though the call that settles it is not told of the keys a legal obligation keeps", async () => {
    const adapter = memory();
    let failing = true;
    const flaky: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        const forgotten = storage.forgotten();
        return {
          ...storage,
          forgotten: () => ({
            ...forgotten,
            personalKeys: {
              ...forgotten.personalKeys,
              clear: async () => {
                if (failing) {
                  failing = false;
                  throw new Error("the database is busy");
                }
                return forgotten.personalKeys.clear();
              },
            },
          }),
        };
      },
    };
    const { app } = await createTestApp({ registry, adapter: flaky });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await expect(app.forgetTenant("default", { despiteLegalObligations: true })).rejects.toThrow(
      "the database is busy",
    );
    await app.forgetTenant("default");
    await expectTenantForgotten(app);
  });

  it("settles the forgetting once, as the call's actor, and logs it from the call that wrote it alone", async () => {
    const adapter = memory();
    let settled = 0;
    const counting: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        const forgotten = storage.forgotten();
        return {
          ...storage,
          forgotten: () => ({
            ...forgotten,
            snapshotStore: {
              ...forgotten.snapshotStore,
              clear: async () => {
                settled += 1;
                await forgotten.snapshotStore.clear();
              },
            },
          }),
        };
      },
    };
    const recording = createRecordingLogger();
    const { app } = await createTestApp({ registry, adapter: counting, logger: recording.logger });
    stops.push(() => app.stop());
    await register(app, "c-1");
    const { eventId } = await app
      .as("dpo-1")
      .forgetTenant("default", { despiteLegalObligations: true });
    expect(settled).toBe(1);
    const logged = () => recording.entries.filter(({ message }) => message === "tenant forgotten");
    const forgotten = [
      { level: "warn", message: "tenant forgotten", fields: { tenant: "default", eventId } },
    ];
    expect(logged()).toEqual(forgotten);
    await app.forgetTenant("default");
    expect(logged()).toEqual(forgotten);
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 100,
    });
    expect(stored.find(({ type }) => type === "TenantForgotten")?.metadata.actor).toBe("dpo-1");
  });

  it("leaves the record its hook failed to take to the next pass, which takes it over as the call's actor", async () => {
    const accesses: PersonalDataAccess[] = [];
    let fails = true;
    const recording = createRecordingLogger();
    const { app, clock } = await createTestApp({
      registry,
      logger: recording.logger,
      onPersonalDataAccess: ({ access }) => {
        if (access.operation === "forgetTenant" && fails) {
          fails = false;
          throw new Error("sink down");
        }
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await expect(
      app.as("dpo-1").forgetTenant("default", { despiteLegalObligations: true }),
    ).rejects.toThrow("sink down");
    expect(recording.entries).toContainEqual(
      expect.objectContaining({ level: "error", message: "personal data access unrecorded" }),
    );
    const taken = () => accesses.filter(({ operation }) => operation === "forgetTenant");
    expect(taken()).toEqual([]);
    // Not before a hold has passed.
    await app.runUntilIdle();
    expect(taken()).toEqual([]);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(taken()).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        outcome: "ok",
        detail: expect.objectContaining({ takenOver: true }),
      }),
    ]);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(taken()).toHaveLength(1);
  });

  it("records the call, and has the record dropped once the store answers, when the tenant key store does not answer its claim", async () => {
    const accesses: PersonalDataAccess[] = [];
    const store = createMemoryTenantKeyStore();
    // Down for the one put that claims the record, after the forgetting.
    let down = false;
    let claimedOnce = false;
    const refusedClaims: string[] = [];
    const flaky: TenantKeyStore = {
      ...store,
      put: async (tenant, record, expected) => {
        if (down && record.forgotten?.unrecorded !== undefined) {
          down = false;
          refusedClaims.push(record.forgotten.unrecorded.claimedBy);
          throw new Error("the store is down");
        }
        const written = await store.put(tenant, record, expected);
        // Down for the claim that follows the forgetting's own write.
        if (record.keys.length === 0 && expected !== null && !claimedOnce) {
          claimedOnce = true;
          down = record.forgotten?.unrecorded !== undefined;
        }
        return written;
      },
    };
    const { app, clock } = await createTestApp({
      registry,
      config: {
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "KEY" }),
            tenantKeys: defineTenantKeyStore(() => flaky),
          },
        },
      },
      env: { KEY: randomKey() },
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.as("dpo-1").forgetTenant("default", { despiteLegalObligations: true });
    clock.advance(LEASE_MS);
    await app.runUntilIdle();
    expect(accesses.filter(({ operation }) => operation === "forgetTenant")).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        detail: expect.objectContaining({ takenOver: false }),
      }),
    ]);
    expect(refusedClaims).toHaveLength(1);
    expect((await store.get(DEFAULT_TENANT))?.forgotten?.unrecorded).toBeUndefined();
  });

  it("records a call that found the tenant forgotten by another as one more call, and takes nothing over", async () => {
    const adapter = memory();
    const open = async () => {
      const accesses: PersonalDataAccess[] = [];
      const { app, clock } = await createTestApp({
        registry,
        adapter,
        onPersonalDataAccess: ({ access }) => {
          accesses.push(access);
        },
      });
      stops.push(() => app.stop());
      return {
        app,
        clock,
        forgettings: () => accesses.filter(({ operation }) => operation === "forgetTenant"),
      };
    };
    const one = await open();
    const two = await open();
    await register(one.app, "c-1");
    const first = await one.app
      .as("dpo-1")
      .forgetTenant("default", { despiteLegalObligations: true });
    // The other has not read the forgetting yet, and writes its own.
    const second = await two.app
      .as("dpo-2")
      .forgetTenant("default", { despiteLegalObligations: true });
    expect(second.eventId).toBe(first.eventId);
    one.clock.advance(LEASE_MS);
    two.clock.advance(LEASE_MS);
    await Promise.all([one.app.runUntilIdle(), two.app.runUntilIdle()]);
    const takenOver = (access: PersonalDataAccess) =>
      (access.detail as { takenOver: boolean }).takenOver;
    expect(one.forgettings().map((access) => [access.actor, takenOver(access)])).toEqual([
      ["dpo-1", false],
    ]);
    expect(two.forgettings().map((access) => [access.actor, takenOver(access)])).toEqual([
      ["dpo-2", false],
    ]);
  });

  it("is seen by another instance within TENANT_CHECK_INTERVAL_MS, which opens nothing meanwhile", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    expect((await other.app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
      email: "c-1@example.com",
    });
    const { forgottenAt } = await one.app.forgetTenant("default", {
      despiteLegalObligations: true,
    });
    // The keys' rows are gone: what it kept of them in memory opens nothing.
    expect((await other.app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
      email: null,
    });
    other.clock.advance(TENANT_CHECK_INTERVAL_MS);
    // It names when the tenant was forgotten, not when this instance found out.
    await expect(other.app.exportPersonalData("c-1")).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
      forgottenAt,
    });
    await expect(register(other.app, "c-2")).rejects.toThrow(TenantForgottenError);
    expect(await other.app.forgetTenant("default")).toMatchObject({ tenant: "default" });
  });

  it("serves nothing more once a streamed export runs into the forgetting another instance made", async () => {
    const adapter = memory();
    let forgetting: TenantForgottenError | null = null;
    // A key operation that finds the tenant's key gone, as the next page's would.
    const meeting: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          deadLetterStore: {
            ...storage.deadLetterStore,
            listByPerson: async (args) => {
              const met = forgetting;
              forgetting = null;
              if (met !== null) throw met;
              return storage.deadLetterStore.listByPerson(args);
            },
          },
        };
      },
    };
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter: meeting });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    const parts = (await other.app.streamPersonalData("c-1"))[Symbol.asyncIterator]();
    expect((await parts.next()).value?.kind).toBe("header");
    const { forgottenAt } = await one.app.forgetTenant("default", {
      despiteLegalObligations: true,
    });
    const met = new TenantForgottenError("default", forgottenAt);
    forgetting = met;
    const rest = async () => {
      for (let next = await parts.next(); next.done !== true; next = await parts.next()) {
        // Every part read until then is handed out.
      }
    };
    await expect(rest()).rejects.toBe(met);
    // Within TENANT_CHECK_INTERVAL_MS, and without reading the binding again.
    await expect(other.app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
  });

  it("serves nothing more once a tenant export runs into the forgetting another instance made", async () => {
    const adapter = memory();
    let forgetting: TenantForgottenError | null = null;
    // A key operation that finds the tenant's key gone, as the next page's would.
    const meeting: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          deadLetterStore: {
            ...storage.deadLetterStore,
            scan: async (args) => {
              const met = forgetting;
              forgetting = null;
              if (met !== null) throw met;
              return storage.deadLetterStore.scan(args);
            },
          },
        };
      },
    };
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter: meeting });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await other.app.freezeTenant("default");
    const parts = (await other.app.exportTenant("default"))[Symbol.asyncIterator]();
    expect((await parts.next()).value?.kind).toBe("header");
    const { forgottenAt } = await one.app.forgetTenant("default", {
      despiteLegalObligations: true,
    });
    forgetting = new TenantForgottenError("default", forgottenAt);
    const rest = async () => {
      for (let next = await parts.next(); next.done !== true; next = await parts.next()) {
        // Every part read until then is handed out.
      }
    };
    // The fence the forgetting raised, or the key it destroyed, whichever the export meets first.
    await expect(rest()).rejects.toMatchObject({ code: "TENANT_FORGOTTEN", forgottenAt });
    // Within TENANT_CHECK_INTERVAL_MS, and without reading the binding again.
    await expect(other.app.exportTenant("default")).rejects.toThrow(TenantForgottenError);
  });

  it("refuses every call while it settles a forgetting it ran into, before it has read the forgetting, naming when it was made", async () => {
    const adapter = memory();
    const ledger = memory();
    const tenantKeys = createMemoryTenantKeyStore();
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    let read: Promise<void> = Promise.resolve();
    let release = (): void => undefined;
    // The other instance's reads of the tenant's key record, held once the forgetting is made.
    const held: TenantKeyStore = {
      ...tenantKeys,
      get: async (tenant) => {
        await read;
        return tenantKeys.get(tenant);
      },
    };
    const otherClock = createFixedClock();
    const start = async (store: TenantKeyStore, clock = createFixedClock()): Promise<BoundaApp> => {
      const app = await createApp({
        registry,
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => store),
              forgetLedger: { store: ledger },
            },
          },
        },
        env,
        clock,
      });
      stops.push(() => app.stop());
      return app;
    };
    const one = await start(tenantKeys);
    const other = await start(held, otherClock);
    stops.push(async () => release());
    await register(other, "c-1");
    const { forgottenAt } = await one.forgetTenant("default", { despiteLegalObligations: true });
    read = new Promise((resolve) => {
      release = resolve;
    });
    otherClock.set(new Date(otherClock.now().getTime() + 1_000));
    const forgotten = { code: "TENANT_FORGOTTEN", forgottenAt };
    // Within TENANT_CHECK_INTERVAL_MS: the write runs into the fence, and the instance sets out to
    // settle the forgetting, reading the record it is held on.
    await expect(register(other, "c-2")).rejects.toMatchObject(forgotten);
    await expect(register(other, "c-3")).rejects.toMatchObject(forgotten);
    await expect(other.exportPersonalData("c-1")).rejects.toMatchObject(forgotten);
  });

  it("names when the tenant was forgotten once another instance's forgetting is seen, though its key record cannot be read", async () => {
    const adapter = memory();
    const ledger = memory();
    const tenantKeys = createMemoryTenantKeyStore();
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    let unreadable = false;
    const failing: TenantKeyStore = {
      ...tenantKeys,
      get: async (tenant) => {
        if (unreadable) throw new Error("key store unreachable");
        return tenantKeys.get(tenant);
      },
    };
    const otherClock = createFixedClock();
    const start = async (store: TenantKeyStore, clock = createFixedClock()): Promise<BoundaApp> => {
      const app = await createApp({
        registry,
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => store),
              forgetLedger: { store: ledger },
            },
          },
        },
        env,
        clock,
      });
      stops.push(() => app.stop());
      return app;
    };
    const one = await start(tenantKeys);
    const other = await start(failing, otherClock);
    await register(other, "c-1");
    const { forgottenAt } = await one.forgetTenant("default", { despiteLegalObligations: true });
    unreadable = true;
    otherClock.advance(TENANT_CHECK_INTERVAL_MS);
    const forgotten = { code: "TENANT_FORGOTTEN", forgottenAt };
    await expect(other.exportPersonalData("c-1")).rejects.toMatchObject(forgotten);
    await expect(register(other, "c-2")).rejects.toMatchObject(forgotten);
  });

  it("is seen by another instance's pass before it runs anything, though nothing it runs writes", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry: keylessWith(), adapter });
    const other = await createTestApp({ registry: keylessWith(), adapter });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    const { forgottenAt } = await one.app.forgetTenant("default");
    await expect(other.app.runUntilIdle()).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
      forgottenAt,
    });
  });

  it("checks again at once on an instance whose clock was set back since it last checked", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await other.app.exportPersonalData("c-1");
    await one.app.forgetTenant("default", { despiteLegalObligations: true });
    other.clock.set(new Date(other.clock.now().getTime() - 1_000));
    await expect(other.app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
  });

  it("tries again to settle a forgetting another instance made when settling it here failed", async () => {
    const adapter = memory();
    let failing = true;
    const flaky: Adapter = {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        // What settles the forgetting writes through.
        const forgotten = storage.forgotten();
        return {
          ...storage,
          forgotten: () => ({
            ...forgotten,
            snapshotStore: {
              ...forgotten.snapshotStore,
              clear: async () => {
                if (failing) {
                  failing = false;
                  throw new Error("the database is busy");
                }
                await forgotten.snapshotStore.clear();
              },
            },
          }),
        };
      },
    };
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter: flaky });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.forgetTenant("default", { despiteLegalObligations: true });
    other.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await expect(other.app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    await new Promise((resolve) => setImmediate(resolve));
    expect(failing).toBe(false);
    // The failed attempt left nothing behind: the next finds the tenant forgotten and settles.
    other.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await expect(other.app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    expect((await other.app.runUntilIdle()).idle).toBe(true);
  });

  it("records nothing of what newer code declares as it starts on a restored copy of a forgotten tenant", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-forget-tenant-"));
    const file = join(directory, "store.db");
    const copy = join(directory, "copy.db");
    const tenantKeys = createMemoryTenantKeyStore();
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const ledger = memory();
    const start = async (adapter: Adapter, of: Registry): Promise<BoundaApp> => {
      const app = await createApp({
        registry: of,
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => tenantKeys),
              forgetLedger: { store: ledger },
            },
          },
        },
        env,
      });
      stops.push(() => app.stop());
      return app;
    };
    const first = createNodeSqliteAdapter(file);
    const before = await start(first.adapter, registry);
    await register(before, "c-1");
    await before.runUntilIdle();
    first.db.exec(`VACUUM INTO '${copy}'`);
    await before.forgetTenant("default", { despiteLegalObligations: true });
    await before.stop();
    first.db.close();
    copyFileSync(copy, file);

    const restored = createNodeSqliteAdapter(file);
    const held = async () => {
      const storage = await restored.adapter.createStorage();
      return [await storage.acceptedDeclaration.get(), await storage.eventStore.lineageNames()];
    };
    const then = await held();
    // A category and an event this code declares and the one before did not.
    const { customer } = registry.aggregates;
    await start(restored.adapter, {
      ...registry,
      personalData: {
        ...registry.personalData,
        categories: {
          ...registry.personalData?.categories,
          health: {
            basis: "consent",
            retention: "1y",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      },
      aggregates: {
        ...registry.aggregates,
        customer: {
          ...customer,
          events: { ...customer?.events, customerClosed: { evolve: () => ({}) } },
        },
      },
    } as unknown as Registry);
    expect(await held()).toEqual(then);
  });

  it("starts forgotten, serving nothing, and settles again a database restored from a copy", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-forget-tenant-"));
    const file = join(directory, "store.db");
    const copy = join(directory, "copy.db");
    const tenantKeys = createMemoryTenantKeyStore();
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const ledger = memory();
    const start = async (adapter: Adapter): Promise<BoundaApp> => {
      const app = await createApp({
        registry,
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => tenantKeys),
              forgetLedger: { store: ledger },
            },
          },
        },
        env,
        clock: createFixedClock(),
      });
      stops.push(() => app.stop());
      return app;
    };
    const first = createNodeSqliteAdapter(file);
    const before = await start(first.adapter);
    await register(before, "c-1");
    await before.runUntilIdle();
    first.db.exec(`VACUUM INTO '${copy}'`);
    const { eventId } = await before.forgetTenant("default", { despiteLegalObligations: true });
    await before.stop();

    // A copy from before the forgetting, put back: its keys are there, the tenant's is not.
    first.db.close();
    copyFileSync(copy, file);
    const restored = createNodeSqliteAdapter(file);
    // A notice of the forgetting a recipient was not told yet, and a letter of the tenant's work.
    const letters = (await restored.adapter.createStorage()).deadLetterStore;
    await letters.add({
      ...testDeadLetter("notice"),
      kind: "recipient",
      eventId,
      eventType: "TenantForgotten",
      aggregateType: "bounda",
      aggregateId: "default",
    });
    await letters.add(testDeadLetter("work"));
    const after = await start(restored.adapter);
    expect((await letters.list()).map(({ id }) => id)).toEqual(["notice"]);
    await expect(after.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    const events = await after.status().then(async () => {
      const storage = await restored.adapter.createStorage();
      return storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    });
    expect(events.map(({ id, type }) => [type, type === "TenantForgotten" ? id : null])).toEqual([
      ["CustomerRegistered", null],
      ["TenantForgotten", eventId],
    ]);
    await expectTenantForgotten(restored.adapter, {
      values: ["c-1@example.com", "tax-c-1"],
    });
  });

  it("starts forgotten, from its fence or its tenant key store alone, though its ledger names a category the app does not have in entries the database has yet to read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-forget-tenant-"));
    const file = join(directory, "store.db");
    const copy = join(directory, "copy.db");
    const tenantKeys = createMemoryTenantKeyStore();
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const start = async (adapter: Adapter, ledger: Adapter): Promise<BoundaApp> => {
      const app = await createApp({
        registry,
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => tenantKeys),
              forgetLedger: { store: ledger },
            },
          },
        },
        env,
        clock: createFixedClock(),
      });
      stops.push(() => app.stop());
      return app;
    };
    // A ledger holding what code that declared `loyalty` recorded before its commit.
    const naming = async (): Promise<Adapter> => {
      const ledger = memory();
      await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        {
          personId: "c-1",
          categories: ["loyalty"],
          eventId: "never-committed",
          forgottenAt: "2026-01-01T00:00:00.000Z",
          reason: "requested",
          committed: false,
        },
      ]);
      return ledger;
    };
    const first = createNodeSqliteAdapter(file);
    const before = await start(first.adapter, memory());
    await register(before, "c-1");
    await before.runUntilIdle();
    first.db.exec(`VACUUM INTO '${copy}'`);
    await before.forgetTenant("default", { despiteLegalObligations: true });
    await before.stop();

    // Its database's fence says so.
    const fenced = await start(first.adapter, await naming());
    await expect(fenced.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    await fenced.stop();
    // A copy from before the forgetting, put back: only the tenant key store says so.
    first.db.close();
    copyFileSync(copy, file);
    const restored = await start(createNodeSqliteAdapter(file).adapter, await naming());
    await expect(restored.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
  });

  it("starts forgotten in an app that declares no personal data and keeps no forget ledger, and its stop closes its ports", async () => {
    const closed: string[] = [];
    const adapter = memory();
    const before = await createApp({ registry: keylessWith(closed), config: { storage: adapter } });
    await before.forgetTenant("default");
    await before.stop();
    const after = await createApp({ registry: keylessWith(closed), config: { storage: adapter } });
    await expect(after.events.read()).rejects.toThrow(TenantForgottenError);
    await after.stop();
    expect(closed).toEqual(["notifier", "notifier"]);
  });

  it("forgets as a whole a tenant whose app had keys rotated, and the persons' forgettings before", async () => {
    const { app } = await createTestApp({ registry });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await register(app, "c-2");
    await app.forget("c-2");
    await expectForgotten(app, "c-2");
    await app.rotateTenantKey();
    await app.runUntilIdle();
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await expectTenantForgotten(app);
  });

  it("finds a tenant not forgotten, and names what is left", async () => {
    const adapter = memory();
    const { app } = await createTestApp({ registry, config: snapshotted, adapter });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.runUntilIdle();
    const storage = await adapter.createStorage();
    await storage.deadLetterStore.add(testDeadLetter("work"));
    // What tells a recipient of the forgetting is left.
    await storage.deadLetterStore.add({
      ...testDeadLetter("notice"),
      eventType: "TenantForgotten",
    });
    await storage.subscriberFailures.record({
      subscriber: "projection:customers",
      position: 1,
      eventId: "e-1",
      eventType: "CustomerRegistered",
      person: null,
      errorName: "Error",
      errorMessage: "boom",
      failedAt: "2026-01-01T00:00:00.000Z",
    });
    const error = await expectTenantForgotten(app).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ name: "TenantNotForgottenError" });
    expect((error as { problems: readonly string[] }).problems).toEqual(
      expect.arrayContaining([
        "the app still serves calls: forget the tenant with forgetTenant first",
        "tenant default is not marked forgotten in its database",
        "bounda_snapshots still holds 1 row(s)",
        "bounda_index_keys still holds 1 row(s)",
        expect.stringContaining("bounda_personal_keys still holds"),
        expect.stringContaining("the tenant key store still holds a version of default's key"),
        "bounda_dead_letters still holds 1 row(s) of the tenant's work",
        "bounda_subscriber_failures still holds 1 row(s) of the tenant's work",
      ]),
    );
    expect((error as { found: readonly unknown[] }).found.length).toBeGreaterThan(0);
  });
});

describe("forgetTenant in an app given the project", () => {
  it("removes every copy of the tenant's key a move left in a store its configuration no longer names, and tries those left again", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    let failing = true;
    // The store the tenant moved from, which refuses the first removal.
    const leaving: TenantKeyStore = {
      ...old,
      remove: async (tenant, expected) => {
        if (failing) throw new Error("store unavailable");
        return old.remove(tenant, expected);
      },
    };
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const keyWrapper = masterKey({ from: "BOUNDA_MASTER_KEY" });
    const [oldKeys, currentKeys] = [
      defineTenantKeyStore(() => leaving),
      defineTenantKeyStore(() => current),
    ];
    const adapter = memory();
    const project: ProjectConfig = ({ tenant }) => ({
      storage: tenant === DEFAULT_TENANT ? adapter : memory(),
      runtime: {
        personalData: { keyWrapper, tenantKeys: tenant === "globex" ? oldKeys : currentKeys },
      },
    });
    const { logger, entries } = createRecordingLogger();
    const start = async (): Promise<BoundaApp> => {
      const app = await createApp({
        registry,
        config: configForTenant({ config: project, tenant: DEFAULT_TENANT }),
        env,
        logger,
        clock: createFixedClock(),
        project: { config: project, tenants: async () => ["globex"] },
      });
      stops.push(() => app.stop());
      return app;
    };
    const copyKey = async (): Promise<void> => {
      const held = await current.get(DEFAULT_TENANT);
      if (held === null) throw new Error("no record");
      const { revision: _, ...record } = held;
      await old.put(DEFAULT_TENANT, record, null);
    };
    const app = await start();
    await register(app, "c-1");
    await app.runUntilIdle();
    await copyKey();
    const kid = (await current.get(DEFAULT_TENANT))?.keys[0]?.kid;

    const first = await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    expect(first.keyCopies.removed).toEqual([]);
    expect(
      first.keyCopies.refused.map(({ tenant, namedBy, error }) => [tenant, namedBy, String(error)]),
    ).toEqual([[DEFAULT_TENANT, "globex", "Error: store unavailable"]]);
    expect(entries).toContainEqual({
      level: "error",
      message: "copies of the tenant's key left",
      fields: { tenant: DEFAULT_TENANT, refused: 1, unreached: 0 },
    });
    expect((await old.get(DEFAULT_TENANT))?.keys.map(({ kid: each }) => each)).toEqual([kid]);

    failing = false;
    const again = await app.forgetTenant(DEFAULT_TENANT);
    expect(again).toEqual({
      ...first,
      keyCopies: {
        removed: [
          {
            tenant: DEFAULT_TENANT,
            namedBy: "globex",
            former: false,
            named: "forgotten",
            lost: { versions: [kid], files: [] },
            retired: { versions: [], files: [] },
            moved: false,
          },
        ],
        refused: [],
        unreached: [],
      },
    });
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    expect((await current.get(DEFAULT_TENANT))?.forgotten?.eventId).toBe(first.eventId);
    // Logged once: the second forgetting left nothing.
    expect(
      entries.filter(({ message }) => message === "copies of the tenant's key left"),
    ).toHaveLength(1);
    // Each call recorded with what it did of the copies, never one record a copy.
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => [fields?.operation, fields?.detail]),
    ).toEqual([
      [
        "forgetTenant",
        {
          eventId: first.eventId,
          takenOver: false,
          keyCopies: { removed: 0, refused: 1, unreached: 0 },
        },
      ],
      [
        "forgetTenant",
        {
          eventId: first.eventId,
          takenOver: false,
          keyCopies: { removed: 1, refused: 0, unreached: 0 },
        },
      ],
    ]);
    await app.stop();

    // A copy put back by hand meets an app started on the forgotten tenant.
    const held = await current.get(DEFAULT_TENANT);
    if (held === null) throw new Error("no record");
    const { revision: _, ...tombstone } = held;
    await old.put(DEFAULT_TENANT, { ...tombstone, keys: [] }, null);
    const restarted = await start();
    const third = await restarted.forgetTenant(DEFAULT_TENANT);
    expect(third.keyCopies.removed.map(({ named }) => named)).toEqual(["forgotten"]);
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
  });

  it("names the tenant unreached when the project's stores cannot be listed, the tenant forgotten all the same", async () => {
    const { logger, entries } = createRecordingLogger();
    const config = {
      storage: memory(),
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
          tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore),
        },
      },
    };
    const app = await createApp({
      registry,
      config,
      env: { BOUNDA_MASTER_KEY: randomKey() },
      logger,
      project: {
        config: () => {
          throw new Error("no configuration");
        },
      },
    });
    stops.push(() => app.stop());
    const { keyCopies } = await app.forgetTenant(DEFAULT_TENANT, {
      despiteLegalObligations: true,
    });
    expect(keyCopies).toEqual({
      removed: [],
      refused: [],
      unreached: [{ tenant: DEFAULT_TENANT, error: new Error("no configuration") }],
    });
    expect(entries).toContainEqual({
      level: "error",
      message: "copies of the tenant's key left",
      fields: { tenant: DEFAULT_TENANT, refused: 0, unreached: 1 },
    });
    await expect(register(app, "c-1")).rejects.toThrow(TenantForgottenError);
  });
});

describe("the copies of the tenant's key in the stores its own configuration names before", () => {
  // The store the tenant moved from, written by each tenant's own writer alone, as KV is.
  const world = () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const leaving: TenantKeyStore = { ...old, oneWriterPerTenant: true };
    const config = {
      storage: memory(),
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
          tenantKeys: defineTenantKeyStore(() => current),
          formerTenantKeys: [defineTenantKeyStore(() => leaving)],
        },
      },
    };
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const { logger, entries } = createRecordingLogger();
    const start = async (): Promise<BoundaApp> => {
      const app = await createApp({ registry, config, env, logger });
      stops.push(() => app.stop());
      return app;
    };
    // What a move by hand leaves: the record copied as it was.
    const copyKey = async (
      change: (keys: readonly unknown[]) => unknown[] = (keys) => [...keys],
    ) => {
      const held = await current.get(DEFAULT_TENANT);
      if (held === null) throw new Error("no record");
      const { revision: _, ...record } = held;
      await old.put(DEFAULT_TENANT, { ...record, keys: change(record.keys) as never }, null);
    };
    return { old, current, storage: config.storage, env, start, copyKey, entries };
  };

  it("are removed by the tenant's own app, the one writer of its record, once its own store holds the key", async () => {
    const { old, start, copyKey, entries } = world();
    const app = await start();
    await copyKey((keys) => [
      ...keys,
      { kid: "t-0", fingerprint: "other", key: "k", wrappedBy: "m", createdAt: "2026-01-01" },
    ]);
    // A version its own store neither holds nor retired: the copy stays.
    const refused = await app.removeKeyCopies();
    expect(refused.removed).toEqual([]);
    expect(refused.refused.map(({ tenant, namedBy, former }) => [tenant, namedBy, former])).toEqual(
      [[DEFAULT_TENANT, DEFAULT_TENANT, true]],
    );
    expect(String(refused.refused[0]?.error)).toContain("neither holds nor retired");
    expect(entries).toContainEqual({
      level: "error",
      message: "copies of the tenant's key left",
      fields: { tenant: DEFAULT_TENANT, refused: 1, unreached: 0 },
    });
    await old.remove(DEFAULT_TENANT, 1);
    await copyKey();
    const [removed, again] = await Promise.all([app.removeKeyCopies(), app.removeKeyCopies()]);
    expect(removed).toEqual({
      removed: [
        {
          tenant: DEFAULT_TENANT,
          namedBy: DEFAULT_TENANT,
          former: true,
          named: "holds",
          lost: { versions: [], files: [] },
          retired: { versions: [], files: [] },
          moved: false,
        },
      ],
      refused: [],
      unreached: [],
    });
    // One removal at a time: the second finds the copy gone.
    expect(again).toEqual({ removed: [], refused: [], unreached: [] });
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    // Each copy judged is recorded, as the runtime's work, naming no one.
    const judged = {
      namedBy: DEFAULT_TENANT,
      former: true,
      despiteLostKeys: false,
      despiteForgetting: false,
      moved: false,
    };
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "removeKeyCopies")
        .map((fields) => [fields?.actor, fields?.persons, fields?.outcome, fields?.detail]),
    ).toEqual([
      [null, [], "refused", { ...judged, named: null, lost: null, retired: null }],
      [
        null,
        [],
        "ok",
        {
          ...judged,
          named: "holds",
          lost: { versions: 0, files: 0 },
          retired: { versions: 0, files: 0 },
        },
      ],
    ]);
    await register(app, "c-1");
  });

  it("are removed when the tenant is forgotten, with no project, and when a forgotten tenant's app is asked", async () => {
    const { old, start, copyKey, entries } = world();
    const app = await start();
    await copyKey();
    const { keyCopies } = await app.forgetTenant(DEFAULT_TENANT, {
      despiteLegalObligations: true,
    });
    expect(keyCopies.removed.map(({ named, former }) => [named, former])).toEqual([
      ["forgotten", true],
    ]);
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    await app.stop();
    // A copy put back by hand meets an app started on the forgotten tenant.
    await copyKey();
    const restarted = await start();
    expect((await restarted.removeKeyCopies()).removed.map(({ named }) => named)).toEqual([
      "forgotten",
    ]);
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    // A forgotten tenant's app records forgetTenant as the live one does, the copies counted.
    await expect(restarted.forgetTenant("acme")).rejects.toThrow("serves another");
    // Its copies are counted in its own record, never recorded one by one.
    await copyKey();
    const again = await restarted.as("ops-1").forgetTenant(DEFAULT_TENANT);
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    const records = entries
      .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
      .map(({ fields }) => fields);
    expect(records.map((fields) => fields?.persons)).toEqual(records.map(() => []));
    expect(
      records.map((fields) => [fields?.operation, fields?.actor, fields?.outcome, fields?.detail]),
    ).toEqual([
      [
        "forgetTenant",
        null,
        "ok",
        { eventId: again.eventId, takenOver: false, keyCopies: expect.any(Object) },
      ],
      ["removeKeyCopies", null, "ok", expect.objectContaining({ named: "forgotten" })],
      ["forgetTenant", null, "refused", null],
      [
        "forgetTenant",
        "ops-1",
        "ok",
        {
          eventId: again.eventId,
          takenOver: false,
          keyCopies: { removed: 1, refused: 0, unreached: 0 },
        },
      ],
    ]);
  });

  it("are removed by the instance that takes over the record of a forgetting whose call died, counted in it", async () => {
    const { old, current, start, copyKey, entries } = world();
    const first = await start();
    await first.stop();
    await copyKey();
    // The call that forgot the tenant died once it destroyed the key, its claim run out.
    const held = await current.get(DEFAULT_TENANT);
    if (held === null) throw new Error("no record");
    const { revision, files: _, ...record } = held;
    await current.put(
      DEFAULT_TENANT,
      {
        ...record,
        keys: [],
        forgotten: {
          at: "2026-01-01T00:00:00.000Z",
          eventId: "e-dead",
          unrecorded: {
            actor: "dpo-1",
            claimedBy: "dead",
            claimedUntil: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      revision,
    );
    await start();
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => [fields?.operation, fields?.actor, fields?.detail]),
    ).toEqual([
      [
        "forgetTenant",
        "dpo-1",
        {
          eventId: "e-dead",
          takenOver: true,
          keyCopies: { removed: 1, refused: 0, unreached: 0 },
        },
      ],
    ]);
  });

  it("leave a copy of the tenant's forgetting while its own store holds a live record, unless told", async () => {
    const { old, start, copyKey, entries } = world();
    const app = await start();
    // Its forgetting, from before the tenant was made anew.
    await copyKey(() => []);
    const held = await old.get(DEFAULT_TENANT);
    if (held === null) throw new Error("no copy");
    const { revision, ...copy } = held;
    await old.put(
      DEFAULT_TENANT,
      { ...copy, forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-0" } },
      revision,
    );
    const kept = await app.removeKeyCopies();
    expect(kept.removed).toEqual([]);
    expect(String(kept.refused[0]?.error)).toContain("holds its forgetting");
    const removed = await app.removeKeyCopies({ despiteForgetting: true });
    expect(removed.removed.map(({ named }) => named)).toEqual(["anew"]);
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "removeKeyCopies")
        .map((fields) => [
          fields?.outcome,
          (fields?.detail as { despiteForgetting: boolean } | undefined)?.despiteForgetting,
        ]),
    ).toEqual([
      ["refused", false],
      ["ok", true],
    ]);
    await register(app, "c-1");
  });

  it("are not looked for without a former store, the own store opened no more", async () => {
    let opened = 0;
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => {
              opened += 1;
              return createMemoryTenantKeyStore();
            }),
          },
        },
      },
      env: { BOUNDA_MASTER_KEY: randomKey() },
    });
    stops.push(() => app.stop());
    expect(await app.removeKeyCopies()).toEqual({ removed: [], refused: [], unreached: [] });
    expect(opened).toBe(1);
  });

  it("name the tenant unreached when a former store cannot be opened, and go on with the others", async () => {
    const { old, current, storage, env, start, copyKey } = world();
    // Its record in the store in force: the start reads no former store.
    await (await start()).stop();
    const app = await createApp({
      registry,
      config: {
        storage,
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => current),
            formerTenantKeys: [
              defineTenantKeyStore(() => {
                throw new Error("store unavailable");
              }),
              defineTenantKeyStore(() => old),
            ],
          },
        },
      },
      env,
    });
    stops.push(() => app.stop());
    await copyKey();
    const copies = await app.removeKeyCopies();
    expect(copies.removed.map(({ tenant }) => tenant)).toEqual([DEFAULT_TENANT]);
    expect(copies.unreached).toEqual([
      { tenant: DEFAULT_TENANT, error: new Error("store unavailable") },
    ]);
  });
});

describe("the forgotten tenant's entries in the forget ledgers' stores left behind", () => {
  const entryOf = (personId: string) => ({
    personId,
    eventId: `${personId}-e`,
    categories: null,
    forgottenAt: "2026-02-01T00:00:00.000Z",
    reason: "requested" as const,
  });
  const clears = (entries: ReturnType<typeof createRecordingLogger>["entries"]) =>
    entries
      .filter(
        ({ message, fields }) =>
          message === PERSONAL_DATA_ACCESSED && fields?.operation === "clearForgetLedger",
      )
      .map(({ fields }) => [fields?.actor, fields?.persons, fields?.outcome, fields?.detail]);

  it("are cleared, its former stores' with no project, behind its fence, once the recipients are told, each clear recorded", async () => {
    const named = memory();
    const former = createMemoryForgetLedgers();
    let failing = true;
    const formerLedger = defineForgetLedger(({ tenant }) => {
      const kept = former.ledgerOf(tenant);
      return {
        ...kept,
        clear: async () => {
          if (failing) throw new Error("former ledger down");
          return kept.clear();
        },
      };
    });
    await former.ledgerOf(DEFAULT_TENANT).append([entryOf("c-0")]);
    await former.ledgerOf("globex").append([entryOf("g-0")]);
    const { logger, entries } = createRecordingLogger();
    const clock = createFixedClock();
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: { forgetLedger: { store: named }, formerForgetLedgers: [formerLedger] },
        },
      },
      clock,
      logger,
    });
    stops.push(() => app.stop());
    await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect(await former.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).toHaveLength(1);
    expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: false });
    expect(await app.nextDueAt()).toEqual(new Date(clock.now().getTime() + HOLD_MS));
    failing = false;
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(await former.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).toEqual([]);
    expect(await former.ledgerOf(DEFAULT_TENANT).fence.read()).toMatchObject({
      state: "forgotten",
      tenant: DEFAULT_TENANT,
    });
    // Another tenant's entries stay.
    expect(await former.ledgerOf("globex").read({ limit: 10 })).toEqual([entryOf("g-0")]);
    expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: true });
    expect(await app.nextDueAt()).toBeNull();
    // The ledger in force is cleared, and recorded, once: the retry clears the former store alone.
    expect(clears(entries)).toEqual([
      [null, [], "ok", { namedBy: DEFAULT_TENANT, former: false }],
      [null, [], "failed", null],
      [null, [], "ok", { namedBy: DEFAULT_TENANT, former: true }],
    ]);
  });

  it("are cleared from the former stores beside the ledger the storage brings, or the one in force, and never twice from the one in force defined again", async () => {
    const inForce = createMemoryForgetLedgers();
    // Two definitions of one store, told apart by its storeId once opened.
    const definedOver = () =>
      defineForgetLedger(({ tenant }) => ({ ...inForce.ledgerOf(tenant), storeId: "in-force" }));
    const named = definedOver();
    for (const forgetLedger of [undefined, { store: named }]) {
      // A store of its own each time: the first forgetting fenced the tenant out of its own.
      const former = createMemoryForgetLedgers();
      const formerLedger = defineForgetLedger(({ tenant }) => former.ledgerOf(tenant));
      await former.ledgerOf(DEFAULT_TENANT).append([entryOf("c-0")]);
      const { logger, entries } = createRecordingLogger();
      const app = await createApp({
        registry,
        config: {
          storage: memory(),
          runtime: {
            personalData: {
              ...(forgetLedger === undefined ? {} : { forgetLedger }),
              formerForgetLedgers:
                forgetLedger === undefined ? [formerLedger] : [definedOver(), formerLedger],
            },
          },
        },
        clock: createFixedClock(),
        logger,
      });
      stops.push(() => app.stop());
      await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
      expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: false });
      await app.runUntilIdle();
      expect(await former.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).toEqual([]);
      expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: true });
      // Without one named, memory() brings the ledger in force.
      expect(clears(entries)).toEqual([
        [null, [], "ok", { namedBy: DEFAULT_TENANT, former: false }],
        [null, [], "ok", { namedBy: DEFAULT_TENANT, former: true }],
      ]);
      await app.stop();
    }
  });

  it("are cleared, with the project, in the store another tenant's configuration names, which held them from before the move", async () => {
    const left = memory();
    const kept = await left.createForgetLedger({ tenant: DEFAULT_TENANT });
    await kept.append([entryOf("c-0")]);
    const project: ProjectConfig = ({ tenant }) => ({
      storage: memory(),
      runtime: {
        personalData: { forgetLedger: { store: tenant === "globex" ? left : memory() } },
      },
    });
    const { logger, entries } = createRecordingLogger();
    const app = await createApp({
      registry,
      config: configForTenant({ config: project, tenant: DEFAULT_TENANT }),
      clock: createFixedClock(),
      logger,
      project: { config: project, tenants: ["globex"] },
    });
    stops.push(() => app.stop());
    await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect(await kept.read({ limit: 10 })).toEqual([]);
    expect(clears(entries)).toEqual([
      [null, [], "ok", { namedBy: DEFAULT_TENANT, former: false }],
      [null, [], "ok", { namedBy: "globex", former: false }],
    ]);
    expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: true });
  });

  it("says nothing of a ledger's clear for an app that declares no personal data and names none, in force or former", async () => {
    const app = await createApp({
      registry: { aggregates: {}, readModels: {} },
      config: { storage: memory() },
    });
    stops.push(() => app.stop());
    await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect((await app.status()).forgottenTenant).toMatchObject({ forgetLedgerCleared: null });
  });
});

describe("the only record of the tenant's key in a store its own configuration names before", () => {
  type ByEmail = (payload: { readonly email: string }) => Promise<unknown>;

  const moved = async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const leaving: TenantKeyStore = { ...old, oneWriterPerTenant: true };
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const { logger, entries } = createRecordingLogger();
    const adapter = memory();
    const configOf = (formerTenantKeys: readonly ReturnType<typeof defineTenantKeyStore>[]) => ({
      storage: adapter,
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
          tenantKeys: defineTenantKeyStore(() => current),
          formerTenantKeys,
        },
      },
    });
    const start = async (formers = [defineTenantKeyStore(() => leaving)]): Promise<BoundaApp> => {
      const app = await createApp({ registry, config: configOf(formers), env, logger });
      stops.push(() => app.stop());
      return app;
    };
    const first = await start([]);
    await register(first, "c-1");
    await first.runUntilIdle();
    await first.stop();
    // A move by hand that never copied the record: the store the tenant left holds it alone.
    const held = await current.get(DEFAULT_TENANT);
    if (held === null) throw new Error("no record");
    const { revision, ...record } = held;
    await old.put(DEFAULT_TENANT, record, null);
    await current.remove(DEFAULT_TENANT, revision);
    return { old, current, record, start, entries };
  };

  it("moves into the store in force when the tenant's app starts, its data opening with the same key, and is recorded", async () => {
    const { old, current, record, start, entries } = await moved();
    const app = await start();
    expect(
      await (app.queries as unknown as { byEmail: ByEmail }).byEmail({ email: "c-1@example.com" }),
    ).toMatchObject({ customerId: "c-1", email: "c-1@example.com" });
    expect(await current.get(DEFAULT_TENANT)).toEqual({ ...record, revision: 1 });
    expect(await old.get(DEFAULT_TENANT)).toBeNull();
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "removeKeyCopies")
        .map((fields) => [fields?.actor, fields?.outcome, fields?.detail]),
    ).toEqual([
      [
        null,
        "ok",
        {
          namedBy: DEFAULT_TENANT,
          former: true,
          despiteLostKeys: false,
          despiteForgetting: false,
          moved: true,
          named: "holds",
          lost: { versions: 0, files: 0 },
          retired: { versions: 0, files: 0 },
        },
      ],
    ]);
    await register(app, "c-2");
  });

  it("refuses the start while a former store cannot be read or the copies hold different keys, making no key anew", async () => {
    const { old, current, record, start } = await moved();
    const down = defineTenantKeyStore(() => {
      throw new Error("store unavailable");
    });
    const refusal = await start([down, defineTenantKeyStore(() => old)]).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ConfigurationError);
    expect(String(refusal)).toBe(
      "ConfigurationError: The tenant key store holds no key for tenant default, and a store runtime.personalData.formerTenantKeys names may hold it, which could not be moved there, as the error's cause says",
    );
    expect((refusal as Error).cause).toEqual(new Error("store unavailable"));
    // Another lineage of keys in a second former store: neither is taken for the other.
    const other = createMemoryTenantKeyStore();
    await other.put(
      DEFAULT_TENANT,
      { ...record, keys: record.keys.map((key) => ({ ...key, fingerprint: "another" })) },
      null,
    );
    const diverging = await start([
      defineTenantKeyStore(() => old),
      defineTenantKeyStore(() => other),
    ]).catch((error: unknown) => error);
    expect(String((diverging as Error).cause)).toContain("hold different keys");
    expect(await current.get(DEFAULT_TENANT)).toBeNull();
    expect(await old.get(DEFAULT_TENANT)).toEqual({ ...record, revision: 1 });
  });

  it("opens no former store when the store in force holds the tenant's record", async () => {
    const { start } = await moved();
    await (await start()).stop();
    let opened = 0;
    const counted = defineTenantKeyStore(() => {
      opened += 1;
      return createMemoryTenantKeyStore();
    });
    await start([counted]);
    expect(opened).toBe(0);
  });
});

describe("a forgotten tenant's writes from an instance that has not heard of it", () => {
  it("are refused, the ledger's included, so nothing lands after the forgetting or its clear", async () => {
    const adapter = memory();
    const ledgers = memory();
    const config = { runtime: { personalData: { forgetLedger: { store: ledgers } } } };
    const one = await createTestApp({ registry, adapter, config });
    const other = await createTestApp({ registry, adapter, config });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    const { forgottenAt } = await one.app.forgetTenant("default", {
      despiteLegalObligations: true,
    });
    const ledger = await ledgers.createForgetLedger({ tenant: DEFAULT_TENANT });
    expect(await ledger.fence.read()).toEqual({
      state: "forgotten",
      tenant: "default",
      since: forgottenAt,
    });
    // Within TENANT_CHECK_INTERVAL_MS: the other instance has not read the forgetting.
    await expect(register(other.app, "c-2")).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
      forgottenAt,
    });
    await one.app.runUntilIdle();
    expect(await ledger.read({ limit: 10 })).toEqual([]);
    await expect(other.app.forget("c-1")).rejects.toMatchObject({ code: "TENANT_FORGOTTEN" });
    await expect(other.app.restrict("c-1", { ground: "accuracy-contested" })).rejects.toMatchObject(
      { code: "TENANT_FORGOTTEN" },
    );
    const events = await adapter
      .createStorage()
      .then((storage) => storage.eventStore.readAll({ afterPosition: 0, limit: 100 }));
    await other.app.runUntilIdle();
    expect(await ledger.read({ limit: 10 })).toEqual([]);
    expect(await ledger.readMark(RESTORE_MARK)).toEqual([]);
    expect(
      await adapter
        .createStorage()
        .then((storage) => storage.eventStore.readAll({ afterPosition: 0, limit: 100 })),
    ).toEqual(events);
    await expectTenantForgotten(one.app);
  });
});

describe("retireTenantKeys", () => {
  it("records a call a freeze refuses as refused, before it changes anything", async () => {
    const accesses: PersonalDataAccess[] = [];
    const { app, clock } = await createTestApp({
      registry,
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.rotateTenantKey();
    clock.advance(2 * UNWRAPPED_KEY_TTL_MS);
    await app.runUntilIdle();
    await app.freezeTenant("default");
    await expect(app.as("ops-1").retireTenantKeys()).rejects.toMatchObject({
      code: "TENANT_FROZEN",
    });
    expect(accesses.filter(({ operation }) => operation === "retireTenantKeys")).toEqual([
      expect.objectContaining({
        actor: "ops-1",
        outcome: "refused",
        errorName: "TenantFrozenError",
        detail: null,
      }),
    ]);
  });
});

describe("the record of a forgetting whose call died", () => {
  it("says once that it cannot be recorded when the tenant key store no longer holds the record", async () => {
    const store = createMemoryTenantKeyStore();
    const recording = createRecordingLogger();
    const config = {
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "KEY" }),
          tenantKeys: defineTenantKeyStore(() => store),
        },
      },
    };
    const env = { KEY: randomKey() };
    const adapter = memory();
    const first = await createTestApp({ registry, adapter, config, env });
    await register(first.app, "c-1");
    await first.app.stop();
    // As a call whose process died once it destroyed the key, holding the record for a while.
    const held = await store.get(DEFAULT_TENANT);
    if (held === null) throw new Error("no record");
    const { revision, files: _, ...record } = held;
    const at = first.clock.now();
    await store.put(
      DEFAULT_TENANT,
      {
        ...record,
        keys: [],
        forgotten: {
          at: at.toISOString(),
          eventId: "e-dead",
          unrecorded: {
            actor: "dpo-1",
            claimedBy: "dead",
            claimedUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          },
        },
      },
      revision,
    );
    const { app, clock } = await createTestApp({
      registry,
      adapter,
      config,
      env,
      now: at,
      logger: recording.logger,
    });
    stops.push(() => app.stop());
    const current = await store.get(DEFAULT_TENANT);
    await store.remove(DEFAULT_TENANT, current?.revision ?? 0);
    // What else reads the record fails too, as it would without the record.
    clock.advance(LEASE_MS);
    await app.runUntilIdle().catch(() => undefined);
    clock.advance(LEASE_MS);
    await app.runUntilIdle().catch(() => undefined);
    expect(
      recording.entries.filter(({ message }) => message.includes("could not be recorded")),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        message: "the tenant's forgetting could not be recorded: its record cannot be read",
        fields: expect.objectContaining({
          tenant: DEFAULT_TENANT,
          errorName: "ConfigurationError",
        }),
      }),
    ]);
  });
});

describe("freezeTenant", () => {
  it("refuses every write of the tenant on every instance at once, serves its reads, and takes writes again once unfrozen", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    const frozen = await one.app.freezeTenant("default");
    expect(frozen).toEqual({ tenant: "default", frozenAt: one.clock.now().toISOString() });
    // The instance that froze it knows at once.
    expect((await one.app.getLag()).frozen).toBe(true);
    // The other instance has not read the freeze: its database refuses the write all the same.
    for (const app of [other.app, one.app]) {
      await expect(register(app, "c-2")).rejects.toMatchObject({
        code: "TENANT_FROZEN",
        tenant: "default",
        frozenAt: frozen.frozenAt,
      });
      await expect(app.forget("c-1")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
      await expect(app.restrict("c-1", { ground: "accuracy-contested" })).rejects.toMatchObject({
        code: "TENANT_FROZEN",
      });
      await expect(app.rotateTenantKey()).rejects.toMatchObject({ code: "TENANT_FROZEN" });
      await expect(app.rebuildReadModel("customers")).rejects.toMatchObject({
        code: "TENANT_FROZEN",
      });
      expect((await app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
        email: "c-1@example.com",
      });
      expect((await app.status()).frozenTenant).toEqual({
        frozenAt: frozen.frozenAt,
        whole: true,
      });
      expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    }
    expect(await other.app.freezeTenant("default")).toEqual(frozen);
    await other.app.unfreezeTenant("default");
    expect((await other.app.getLag()).frozen).toBe(false);
    expect((await one.app.status()).frozenTenant).toBeNull();
    await register(one.app, "c-2");
    await one.app.runUntilIdle();
    expect((await one.app.exportPersonalData("c-2")).events).toHaveLength(1);
    await one.app.unfreezeTenant("default");
  });

  it("waits with the background work, recording no failure, and goes on once the freeze is lifted", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    const other = await createTestApp({ registry, adapter });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.freezeTenant("default");
    expect(await other.app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    const query = other.app.queries as unknown as Readonly<
      Record<string, (args: object) => Promise<unknown>>
    >;
    expect(await query.byEmail?.({ email: "c-1@example.com" })).toBeNull();
    expect((await other.app.status()).subscriberFailures).toEqual([]);
    await one.app.unfreezeTenant("default");
    other.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await other.app.runUntilIdle();
    expect(await query.byEmail?.({ email: "c-1@example.com" })).toMatchObject({
      customerId: "c-1",
    });
  });

  it("knows the tenant frozen from a background write the freeze refused, before it reads the fence again", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    stops.push(() => one.app.stop());
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    const recording = createRecordingLogger();
    const clock = createFixedClock(one.clock.now());
    const other = await createApp({
      registry,
      config: { storage: adapter },
      logger: recording.logger,
      clock,
    });
    stops.push(() => other.stop());
    // Due at once: the worker's claim of it is the write the freeze refuses.
    const storage = await adapter.createStorage();
    await storage.scheduler.schedule({
      dedupeKey: "k-1",
      command: { type: "customer.registerCustomer", aggregateId: "c-2", payload: {} } as never,
      executeAt: clock.now(),
      scheduledAt: clock.now(),
      context: { correlationId: "c", causationId: "c" } as never,
    });
    await one.app.freezeTenant("default");
    expect((await other.getLag()).frozen).toBe(false);
    other.start();
    for (let pass = 0; pass < 5; pass += 1) {
      clock.advance(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect((await other.getLag()).frozen).toBe(true);
    expect(recording.entries.filter(({ level }) => level === "error")).toEqual([]);
  });

  it("starts on a frozen tenant, serving its reads and its export, and does what a start writes once it thaws", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    stops.push(() => one.app.stop());
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    const { frozenAt } = await one.app.freezeTenant("default");
    const started = await createTestApp({ registry, adapter });
    stops.push(() => started.app.stop());
    expect((await started.app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
    const parts = [];
    for await (const part of await started.app.exportTenant("default")) parts.push(part.kind);
    expect(parts.at(-1)).toBe("end");
    expect(await started.app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    await one.app.unfreezeTenant("default");
    started.clock.advance(TENANT_CHECK_INTERVAL_MS);
    await register(started.app, "c-2");
    expect((await started.app.runUntilIdle()).idle).toBe(true);
    expect((await started.app.exportPersonalData("c-2")).events).toHaveLength(1);
  });

  it("leaves an instance that runs no worker watching for restores only once the tenant thaws", async () => {
    const adapter = memory();
    const one = await createTestApp({ registry, adapter });
    stops.push(() => one.app.stop());
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    await one.app.freezeTenant("default");
    const recording = createRecordingLogger();
    const clock = createFixedClock(one.clock.now());
    const web = await createApp({
      registry,
      config: { storage: adapter, runtime: { role: "web" } },
      logger: recording.logger,
      clock,
    });
    stops.push(() => web.stop());
    web.start();
    clock.advance(GENERATION_INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    await one.app.unfreezeTenant("default");
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(GENERATION_INTERVAL_MS);
    await new Promise((resolve) => setImmediate(resolve));
    expect(recording.entries.filter(({ level }) => level === "error")).toEqual([]);
    expect(recording.entries.map(({ message }) => message)).toContain(
      "the tenant is no longer frozen: its background work goes on",
    );
  });

  it("commits before it takes effect a forgetting whose intention the ledger took first, which then resolves", async () => {
    const adapter = memory();
    const ledgers = memory();
    let freezing: (() => Promise<unknown>) | null = null;
    // The freeze comes between the intention and its commit.
    const ledger = defineForgetLedger(async ({ tenant }) => {
      const kept = await ledgers.createForgetLedger({ tenant });
      return {
        ...kept,
        append: async (entries) => {
          await kept.append(entries);
          const freeze = freezing;
          freezing = null;
          await freeze?.();
        },
      };
    });
    const config = { runtime: { personalData: { forgetLedger: { store: ledger } } } };
    const one = await createTestApp({ registry, adapter, config });
    const recording = createRecordingLogger();
    const other = await createTestApp({ registry, adapter, config, logger: recording.logger });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    freezing = () => other.app.freezeTenant("default");
    const forgotten = await one.app.forget("c-1");
    expect(forgotten).toMatchObject({ aggregateType: "bounda", aggregateId: "c-1" });
    expect((await one.app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
      email: null,
    });
    expect((await one.app.status()).frozenTenant).toMatchObject({ whole: true });
    expect(
      recording.entries
        .filter(({ level }) => level === "warn")
        .map(({ message, fields }) => [message, fields]),
    ).toEqual([
      ["committed before the freeze what the forget ledger held", { forgotten: 1 }],
      [
        "tenant frozen: it takes no write until unfrozen",
        { tenant: "default", frozenAt: other.clock.now().toISOString() },
      ],
    ]);
  });

  it("commits before it takes effect a restriction and a redaction whose intention the ledger took first", async () => {
    const adapter = memory();
    const ledgers = memory();
    let freezing: (() => Promise<unknown>) | null = null;
    const ledger = defineForgetLedger(async ({ tenant }) => {
      const kept = await ledgers.createForgetLedger({ tenant });
      return {
        ...kept,
        append: async (entries) => {
          await kept.append(entries);
          const freeze = freezing;
          freezing = null;
          await freeze?.();
        },
      };
    });
    const config = { runtime: { personalData: { forgetLedger: { store: ledger } } } };
    const one = await createTestApp({ registry, adapter, config });
    const other = await createTestApp({ registry, adapter, config });
    stops.push(
      () => one.app.stop(),
      () => other.app.stop(),
    );
    await register(one.app, "c-1");
    await one.app.runUntilIdle();
    const event = (await one.app.exportPersonalData("c-1")).events[0];
    freezing = () => other.app.freezeTenant("default");
    const restricted = await one.app.restrict("c-1", { ground: "accuracy-contested" });
    expect(restricted).toMatchObject({ aggregateType: "bounda", aggregateId: "c-1" });
    expect((await one.app.exportPersonalData("c-1")).restrictions).toHaveLength(1);
    await one.app.unfreezeTenant("default");
    freezing = () => other.app.freezeTenant("default");
    const redacted = await one.app.redact("c-1", {
      events: [{ ...event, fields: ["email"] }],
    } as never);
    expect(redacted).toMatchObject({ aggregateType: "bounda", aggregateId: "c-1" });
    expect((await one.app.exportPersonalData("c-1")).events[0]?.data).toMatchObject({
      email: null,
    });
    expect((await one.app.status()).frozenTenant).toMatchObject({ whole: true });
  });

  it("says the tenant is frozen in part while a store is not, as one whose freeze was cut short", async () => {
    const ledgers = memory();
    const config = { runtime: { personalData: { forgetLedger: { store: ledgers } } } };
    const recording = createRecordingLogger();
    const { app } = await createTestApp({ registry, config, logger: recording.logger });
    stops.push(() => app.stop());
    const { frozenAt } = await app.freezeTenant("default");
    // The ledger held nothing the database did not.
    expect(
      recording.entries.filter(({ level }) => level === "warn").map(({ message }) => message),
    ).toEqual(["tenant frozen: it takes no write until unfrozen"]);
    await (await ledgers.createForgetLedger({ tenant: DEFAULT_TENANT })).fence.set({
      state: "open",
    });
    expect((await app.status()).frozenTenant).toEqual({ frozenAt, whole: false });
    await expect(app.exportTenant("default")).rejects.toMatchObject({
      name: "ValidationError",
      message:
        "Tenant default is not frozen in every store: freeze it with freezeTenant, then export it",
    });
  });

  it("settles a forgotten tenant again once a copy restored by hand lowered its fence", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const recording = createRecordingLogger();
    const { app } = await createTestApp({ registry, adapter, logger: recording.logger });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.runUntilIdle();
    const { forgottenAt } = await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    db.exec(`DELETE FROM "bounda_tenant_fence"`);
    await app.runUntilIdle();
    expect(db.prepare(`SELECT "state", "since" FROM "bounda_tenant_fence"`).all()).toEqual([
      { state: "forgotten", since: forgottenAt },
    ]);
    expect(recording.entries.map(({ message }) => message)).toContain(
      "a database of the forgotten tenant showed its fence lowered, as a copy restored by hand leaves it: settled again",
    );
  });

  it("raises again the fence of a read model's database of its own that a copy restored by hand lowered", async () => {
    const rows = createNodeSqliteAdapter();
    const { app } = await createTestApp({
      registry,
      config: { readModels: { customers: rows.adapter } },
    });
    stops.push(() => app.stop());
    const { frozenAt } = await app.freezeTenant("default");
    rows.db.exec(`DELETE FROM "bounda_tenant_fence"`);
    await app.runUntilIdle();
    expect(rows.db.prepare(`SELECT "state", "since" FROM "bounda_tenant_fence"`).all()).toEqual([
      { state: "frozen", since: frozenAt },
    ]);
  });

  it("reads the tenant key record for its freeze no sooner after its own thaw than after any other read", async () => {
    const store = createMemoryTenantKeyStore();
    let reads = 0;
    const counted: TenantKeyStore = {
      ...store,
      get: (tenant) => {
        reads += 1;
        return store.get(tenant);
      },
    };
    const { app, clock } = await createTestApp({
      registry,
      config: {
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "KEY" }),
            tenantKeys: defineTenantKeyStore(() => counted),
          },
        },
      },
      env: { KEY: randomKey() },
    });
    stops.push(() => app.stop());
    await app.freezeTenant("default");
    await app.unfreezeTenant("default");
    reads = 0;
    await app.runUntilIdle();
    expect(reads).toBe(0);
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    await app.runUntilIdle();
    expect(reads).toBeGreaterThan(0);
  });

  it("refuses another tenant's name and a forgotten tenant, and leaves a frozen one to forget for good", async () => {
    const { app } = await createTestApp({ registry });
    stops.push(() => app.stop());
    await expect(app.freezeTenant("another")).rejects.toMatchObject({
      name: "ValidationError",
      message: "freezeTenant names tenant another, and the app serves another",
    });
    await expect(app.unfreezeTenant("another")).rejects.toMatchObject({
      name: "ValidationError",
      message: "unfreezeTenant names tenant another, and the app serves another",
    });
    await register(app, "c-1");
    await app.freezeTenant("default");
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await expect(app.freezeTenant("default")).rejects.toThrow(TenantForgottenError);
    await expect(app.unfreezeTenant("default")).rejects.toThrow(TenantForgottenError);
    await expectTenantForgotten(app);
  });
});

describe("the host log of a forgotten or frozen tenant", () => {
  interface Queries {
    readonly byEmail: (payload: { readonly email: string }) => Promise<unknown>;
  }

  it("records each call refused for the forgetting, as whoever called, with what it called", async () => {
    const adapter = memory();
    const refused: OnHostRejectionArgs[] = [];
    const onHostRejection = (args: OnHostRejectionArgs) => {
      refused.push(args);
    };
    const { app } = await createTestApp({
      registry,
      adapter,
      tenant: "acme",
      env: { REGION: "eu" },
      onHostRejection,
    });
    stops.push(() => app.stop());
    expect(app.tenant).toBe("acme");
    await register(app, "c-1");
    await app.runUntilIdle();
    expect(refused).toEqual([]);
    await app.forgetTenant("acme", { despiteLegalObligations: true });
    const ana = app.as("ana");
    await expect(register(ana, "c-2")).rejects.toThrow(TenantForgottenError);
    await expect(
      (ana.queries as unknown as Queries).byEmail({ email: "c-1@example.com" }),
    ).rejects.toThrow(TenantForgottenError);
    await expect(app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    await expect(ana.events.read()).rejects.toThrow(TenantForgottenError);
    // What it still serves is no refusal.
    await app.status();
    await ana.deadLetters.list();

    // An app started on the forgotten tenant refuses the same, every name its own.
    const { app: restarted } = await createTestApp({
      registry,
      adapter,
      tenant: "acme",
      env: { REGION: "eu" },
      onHostRejection,
    });
    stops.push(() => restarted.stop());
    expect(restarted.tenant).toBe("acme");
    const bob = restarted.as("bob");
    await expect(register(bob, "c-3")).rejects.toThrow(TenantForgottenError);
    const commands = bob.commands as unknown as Readonly<Record<string, () => Promise<unknown>>>;
    expect(Object.hasOwn(commands, "noSuchCommand")).toBe(true);
    await expect(commands.noSuchCommand?.()).rejects.toThrow(TenantForgottenError);
    await expect(restarted.subscriberFailures.list()).rejects.toThrow(TenantForgottenError);

    const refusal = (target: string, actor: string | null) => ({
      rejection: {
        at: expect.any(String),
        tenant: "acme",
        reason: "tenant-forgotten",
        target,
        actor,
      },
      env: { REGION: "eu" },
      logger: expect.anything(),
    });
    expect(refused).toEqual([
      refusal("commands.registerCustomer", "ana"),
      refusal("queries.byEmail", "ana"),
      refusal("exportPersonalData", null),
      refusal("events.read", "ana"),
      refusal("commands.registerCustomer", "bob"),
      refusal("commands.noSuchCommand", "bob"),
      refusal("subscriberFailures.list", null),
    ]);
  });

  it("goes to bounda.audit.ts in an app that is not a test's", async () => {
    const refused: OnHostRejectionArgs[] = [];
    const env = { BOUNDA_MASTER_KEY: randomKey() };
    const app = await createApp({
      registry: {
        ...registry,
        audit: {
          onPersonalDataAccess: () => {},
          onHostRejection: (args: OnHostRejectionArgs) => {
            refused.push(args);
          },
        },
      } as Registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => createMemoryTenantKeyStore()),
          },
        },
      },
      env,
      clock: createFixedClock(),
    });
    stops.push(() => app.stop());
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await expect(app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    expect(refused).toEqual([
      {
        rejection: {
          at: expect.any(String),
          tenant: "default",
          reason: "tenant-forgotten",
          target: "exportPersonalData",
          actor: null,
        },
        env,
        logger: expect.anything(),
      },
    ]);
  });

  it("records the writes a freeze refuses, never the reads it serves", async () => {
    const refused: HostRejection[] = [];
    const { app } = await createTestApp({
      registry,
      onHostRejection: ({ rejection }) => {
        refused.push(rejection);
      },
    });
    stops.push(() => app.stop());
    await register(app, "c-1");
    await app.runUntilIdle();
    await app.freezeTenant("default");
    const ana = app.as("ana");
    await expect(register(ana, "c-2")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
    await expect(ana.forget("c-1")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
    await (ana.queries as unknown as Queries).byEmail({ email: "c-1@example.com" });
    await ana.exportPersonalData("c-1");
    expect(refused).toEqual([
      {
        at: expect.any(String),
        tenant: "default",
        reason: "tenant-frozen",
        target: "commands.registerCustomer",
        actor: "ana",
      },
      {
        at: expect.any(String),
        tenant: "default",
        reason: "tenant-frozen",
        target: "forget",
        actor: "ana",
      },
    ]);
  });

  it("goes to the logger at info without a hook, and rejects with what the hook throws", async () => {
    const { logger, entries } = createRecordingLogger();
    const logged = await createTestApp({ registry, logger });
    stops.push(() => logged.app.stop());
    await logged.app.forgetTenant("default", { despiteLegalObligations: true });
    await expect(register(logged.app, "c-1")).rejects.toThrow(TenantForgottenError);
    expect(entries.filter(({ message }) => message === HOST_REJECTED)).toEqual([
      {
        level: "info",
        message: "request refused",
        fields: {
          at: expect.any(String),
          tenant: "default",
          reason: "tenant-forgotten",
          target: "commands.registerCustomer",
          actor: null,
        },
      },
    ]);

    const { app } = await createTestApp({
      registry,
      onHostRejection: () => {
        throw new Error("audit sink down");
      },
    });
    stops.push(() => app.stop());
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await expect(register(app, "c-1")).rejects.toThrow("audit sink down");
  });
});
