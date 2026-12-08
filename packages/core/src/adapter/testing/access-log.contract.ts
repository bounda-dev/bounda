import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../config/types.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { TenantForgottenError, ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { defineForgetLedger } from "../../kernel/personal-data/forget-ledger.ts";
import { masterKey } from "../../kernel/personal-data/master-key.ts";
import { RESEAL_SWITCH_MS } from "../../kernel/personal-data/reseal.ts";
import { defineTenantKeyStore } from "../../kernel/personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "../../kernel/personal-data/wrapped-keys.ts";
import { LEASE_MS } from "../../kernel/shared/lease.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { TenantKeyStore } from "../storage/tenant-key-store.ts";

export interface AccessLogContractArgs {
  /**
   * A fresh, empty database: one for the app's storage, and one each for its tenant keys and its
   * forget ledger.
   */
  readonly create: () => Promise<Adapter>;
}

export interface AccessLogContractFunction {
  (args: AccessLogContractArgs): void;
}

const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "access-log-contract",
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: personal(z.string()) }),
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

const DAY = 86_400_000;
const START = new Date("2026-05-01T00:00:00.000Z");
const ENV = { ACCESS_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) };

// What the app's own record of a change says, naming no one.
const change = (operation: string, actor: string | null, detail: unknown) => ({
  operation,
  actor,
  persons: [],
  personCount: 0,
  outcome: "ok",
  detail,
});

// A store whose process dies once it wrote the tenant's forgetting: the write lands, and the call
// that made it never hears back.
const dyingOnForget = (store: TenantKeyStore, died: () => void): TenantKeyStore => ({
  ...store,
  get: (tenant) => store.get(tenant),
  put: async (tenant, record, expected) => {
    const written = await store.put(tenant, record, expected);
    if (record.forgotten === null) return written;
    died();
    return new Promise<never>(() => undefined);
  },
  remove: (tenant, expected) => store.remove(tenant, expected),
});

/**
 * How every storage adapter has the access log record what the runtime erases on its own and what
 * an operator's call destroys: the keys `retireTenantKeys` retires, those a reseal destroys, the
 * entries the forget ledger's reconciliation prunes past `keepFor`, each ledger store a forgotten
 * tenant's entries are cleared from, and a tenant's forgetting,
 * once however many instances settle it, the call that asked for it dead before it recorded it.
 * Call it inside a `describe` of the adapter's test file.
 */
export const accessLogContract: AccessLogContractFunction = ({ create }) => {
  describe("access log contract", () => {
    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop();
    });

    interface Opened {
      readonly app: BoundaApp<Registry>;
      readonly accesses: PersonalDataAccess[];
    }

    const start = async (
      config: Config,
      clock: FixedClock,
      prefix: string,
      stopped = true,
    ): Promise<Opened> => {
      const accesses: PersonalDataAccess[] = [];
      const app: BoundaApp<Registry> = await createApp<Registry>({
        registry: {
          ...registry,
          audit: {
            onPersonalDataAccess: ({ access }: { access: PersonalDataAccess }) => {
              accesses.push(access);
            },
            onHostRejection: () => undefined,
          },
        } as Registry,
        config,
        ids: createSequentialIdGenerator({ prefix }),
        clock,
        env: ENV,
      });
      if (stopped) stops.push(() => app.stop());
      return { app, accesses };
    };

    // Each store in a database of its own, given as a definition, which no check compares with
    // the storage's.
    const configOf = async (
      overrides: Partial<Config["runtime"]> = {},
    ): Promise<{ readonly config: Config; readonly keys: Adapter }> => {
      const [storage, keys] = await Promise.all([create(), create()]);
      return {
        keys,
        config: {
          storage,
          runtime: {
            ...overrides,
            personalData: {
              keyWrapper: masterKey({ from: "ACCESS_KEY" }),
              tenantKeys: defineTenantKeyStore(() => keys.createTenantKeyStore()),
              forgetLedger: { store: memory() },
              ...overrides.personalData,
            },
          },
        },
      };
    };

    const changes = (accesses: readonly PersonalDataAccess[], operation: string) =>
      accesses.filter((access) => access.operation === operation);

    it("records the versions retireTenantKeys destroys, as whoever called it, and a call refused", async () => {
      const clock = createFixedClock(START);
      const { app, accesses } = await start((await configOf()).config, clock, "retire");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      const ops = app.as("ops-1");
      const { previous } = await ops.rotateTenantKey();
      const refused = await ops.retireTenantKeys().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ValidationError);
      clock.advance(2 * UNWRAPPED_KEY_TTL_MS);
      await app.runUntilIdle();
      expect(await ops.retireTenantKeys()).toEqual(previous);
      expect(await ops.retireTenantKeys()).toEqual([]);
      expect(changes(accesses, "retireTenantKeys")).toEqual([
        expect.objectContaining({
          ...change("retireTenantKeys", "ops-1", null),
          outcome: "refused",
          errorName: "ValidationError",
        }),
        expect.objectContaining(change("retireTenantKeys", "ops-1", { versions: 1, files: 0 })),
        expect.objectContaining(change("retireTenantKeys", "ops-1", { versions: 0, files: 0 })),
      ]);
    });

    it("records the keys a reseal destroys as work of the runtime, the persons' then the database's", async () => {
      const clock = createFixedClock(START);
      const { app, accesses } = await start((await configOf()).config, clock, "reseal");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.commands.registerCustomer?.({ customerId: "c-2", email: "c-2@example.com" });
      await app.rotateTenantKey({ reseal: true });
      const resealStep = async () => {
        const rotation = (await app.status()).keyRotation;
        return rotation !== null && "reseal" in rotation ? rotation.reseal?.step : undefined;
      };
      for (let round = 0; round < 10; round += 1) {
        await app.runUntilIdle();
        if ((await resealStep()) === "complete") break;
        clock.advance(RESEAL_SWITCH_MS);
      }
      expect(await resealStep()).toBe("complete");
      const destroyed = changes(accesses, "reseal");
      expect(destroyed[0]).toMatchObject(
        change("reseal", null, { personKeys: 2, databaseKeys: 0 }),
      );
      // The database's previous key, once it had one.
      expect(destroyed.slice(1)).toEqual(
        destroyed.length === 1
          ? []
          : [expect.objectContaining(change("reseal", null, { personKeys: 0, databaseKeys: 1 }))],
      );
    });

    it("records the entries its reconciliation prunes past keepFor, and no prune that removed none", async () => {
      const clock = createFixedClock(START);
      const ledger = await create();
      const { config } = await configOf({
        personalData: {
          forgetLedger: {
            store: defineForgetLedger(({ tenant, keepForMs }) =>
              ledger.createForgetLedger({ tenant, keepForMs }),
            ),
            keepFor: "1d",
            reconcileEvery: "1h",
          },
        },
      } as Partial<Config["runtime"]>);
      const { app, accesses } = await start(config, clock, "prune");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.forget("c-1");
      clock.advance(2 * 60 * 60 * 1000);
      await app.runUntilIdle();
      expect(changes(accesses, "pruneForgetLedger")).toEqual([]);
      clock.advance(2 * DAY);
      await app.runUntilIdle();
      expect(changes(accesses, "pruneForgetLedger")).toEqual([
        expect.objectContaining(
          change("pruneForgetLedger", null, {
            before: new Date(clock.now().getTime() - DAY).toISOString(),
            entries: 1,
            named: true,
            former: false,
          }),
        ),
      ]);
      // A ledger that prunes is never recorded as one that erases its entries on its own.
      expect(changes(accesses, "expireForgetLedger")).toEqual([]);
    });

    it("records each clear of a forgotten tenant's ledger stores once every recipient is told, the one in force and its former ones", async () => {
      const clock = createFixedClock(START);
      const [ledger, former] = await Promise.all([create(), create()]);
      const left = await former.createForgetLedger({ tenant: DEFAULT_TENANT });
      await left.append([
        {
          personId: "c-0",
          eventId: "before-the-move",
          categories: null,
          forgottenAt: START.toISOString(),
          reason: "requested",
        },
      ]);
      const { config } = await configOf({
        personalData: {
          forgetLedger: {
            store: defineForgetLedger(({ tenant }) => ledger.createForgetLedger({ tenant })),
          },
          // Told apart by its definition: in-memory databases of one adapter give one storeId.
          formerForgetLedgers: [
            defineForgetLedger(async ({ tenant }) => {
              const { storeId: _, ...opened } = await former.createForgetLedger({ tenant });
              return opened;
            }),
          ],
        },
      } as Partial<Config["runtime"]>);
      const { app, accesses } = await start(config, clock, "clear");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.forget("c-1");
      await app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
      await app.runUntilIdle();
      expect(changes(accesses, "clearForgetLedger")).toEqual([
        expect.objectContaining(
          change("clearForgetLedger", null, { namedBy: DEFAULT_TENANT, former: false }),
        ),
        expect.objectContaining(
          change("clearForgetLedger", null, { namedBy: DEFAULT_TENANT, former: true }),
        ),
      ]);
      expect(await left.read({ limit: 10 })).toEqual([]);
    });

    it("records the entries a ledger that erases them on its own takes, with when they go, as it takes them", async () => {
      const clock = createFixedClock(START);
      const ledger = await create();
      const { config } = await configOf({
        personalData: {
          forgetLedger: {
            // A ledger without prune: each entry erased keepFor after it, by the store.
            store: defineForgetLedger(async ({ tenant, keepForMs }) => {
              const { prune: _, ...expiring } = await ledger.createForgetLedger({
                tenant,
                keepForMs,
              });
              return expiring;
            }),
            keepFor: "1d",
          },
        },
      } as Partial<Config["runtime"]>);
      const { app, accesses } = await start(config, clock, "expiring");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.forget("c-1");
      const expiresAt = new Date(START.getTime() + DAY).toISOString();
      const expiries = changes(accesses, "expireForgetLedger");
      expect(expiries.length).toBeGreaterThan(0);
      expect(expiries).toEqual(
        expiries.map(() =>
          expect.objectContaining(
            change("expireForgetLedger", null, {
              entries: 1,
              expiresFrom: expiresAt,
              expiresUntil: expiresAt,
            }),
          ),
        ),
      );
      expect(changes(accesses, "pruneForgetLedger")).toEqual([]);
    });

    it("records nothing of a ledger that would erase its entries on its own but keeps them for good", async () => {
      const clock = createFixedClock(START);
      const ledger = await create();
      const { config } = await configOf({
        personalData: {
          forgetLedger: {
            store: defineForgetLedger(async ({ tenant, keepForMs }) => {
              const { prune: _, ...expiring } = await ledger.createForgetLedger({
                tenant,
                keepForMs,
              });
              return expiring;
            }),
          },
        },
      } as Partial<Config["runtime"]>);
      const { app, accesses } = await start(config, clock, "kept");
      await app.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.forget("c-1");
      expect(changes(accesses, "forget")).toHaveLength(1);
      expect(changes(accesses, "expireForgetLedger")).toEqual([]);
    });

    it("records a tenant's forgetting once, as whoever asked for it, when the call dies before it recorded it and other instances settle it", async () => {
      const clock = createFixedClock(START);
      const { config, keys } = await configOf();
      let died: () => void = () => undefined;
      const dead = new Promise<void>((resolve) => {
        died = resolve;
      });
      const { app: running, accesses: seen } = await start(config, clock, "running");
      await running.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      // The instance that asks for the forgetting, whose process dies once it wrote it.
      const { app: asking, accesses: asked } = await start(
        {
          ...config,
          runtime: {
            ...config.runtime,
            personalData: {
              ...config.runtime?.personalData,
              tenantKeys: defineTenantKeyStore(async () =>
                dyingOnForget(await keys.createTenantKeyStore(), died),
              ),
            },
          },
        },
        clock,
        "asking",
        false,
      );
      void asking
        .as("dpo-1")
        .forgetTenant("default", { despiteLegalObligations: true })
        .catch(() => undefined);
      await dead;
      expect(asked).toEqual([]);
      // An instance started meanwhile settles it, and leaves the record to the call while it holds
      // it.
      const { app: started, accesses: told } = await start(config, clock, "started");
      await started.runUntilIdle();
      const forgettings = () => [
        ...changes(seen, "forgetTenant"),
        ...changes(told, "forgetTenant"),
      ];
      expect(forgettings()).toEqual([]);
      expect(await started.nextDueAt()).toEqual(new Date(START.getTime() + LEASE_MS));
      clock.advance(LEASE_MS);
      await started.runUntilIdle();
      expect(forgettings()).toEqual([
        expect.objectContaining(
          change("forgetTenant", "dpo-1", {
            eventId: expect.any(String),
            takenOver: true,
            keyCopies: { removed: 0, refused: 0, unreached: 0 },
          }),
        ),
      ]);
      // The running instance learns of it as its keys are read again, and settles it too: taken
      // already, it records nothing, nor does one started after.
      clock.advance(UNWRAPPED_KEY_TTL_MS);
      expect(
        await running.commands
          .registerCustomer?.({ customerId: "c-2", email: "c-2@example.com" })
          .catch((error: unknown) => error),
      ).toBeInstanceOf(TenantForgottenError);
      clock.advance(LEASE_MS);
      await Promise.all([running.runUntilIdle(), started.runUntilIdle()]);
      const { accesses: last } = await start(config, clock, "last");
      expect(forgettings()).toHaveLength(1);
      expect(changes(last, "forgetTenant")).toEqual([]);
      const record = await (await keys.createTenantKeyStore()).get("default");
      const [taken] = forgettings();
      expect(record?.forgotten).toMatchObject({
        eventId: (taken?.detail as { eventId: string } | null)?.eventId,
      });
      expect(record?.forgotten?.unrecorded).toBeUndefined();
    });

    it("records a tenant's forgetting once, by the call that asked for it, however many instances settle it", async () => {
      const clock = createFixedClock(START);
      const { config } = await configOf();
      const { app: asking, accesses: asked } = await start(config, clock, "asking");
      const { app: other, accesses: seen } = await start(config, clock, "other");
      await asking.commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await asking.as("dpo-1").forgetTenant("default", { despiteLegalObligations: true });
      clock.advance(UNWRAPPED_KEY_TTL_MS + LEASE_MS);
      expect(
        await other.commands
          .registerCustomer?.({ customerId: "c-2", email: "c-2@example.com" })
          .catch((error: unknown) => error),
      ).toBeInstanceOf(TenantForgottenError);
      await Promise.all([asking.runUntilIdle(), other.runUntilIdle()]);
      const { accesses: told } = await start(config, clock, "started");
      expect(changes(asked, "forgetTenant")).toEqual([
        expect.objectContaining(
          change("forgetTenant", "dpo-1", {
            eventId: expect.any(String),
            takenOver: false,
            keyCopies: { removed: 0, refused: 0, unreached: 0 },
          }),
        ),
      ]);
      expect([...changes(seen, "forgetTenant"), ...changes(told, "forgetTenant")]).toEqual([]);
    });
  });
};
