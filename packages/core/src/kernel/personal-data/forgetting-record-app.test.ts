import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { TenantKeyRecord, TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { createRecordingLogger } from "../test-support.ts";
import { HOLD_MS } from "./hold.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "./wrapped-keys.ts";

const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "forgetting-record",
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

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

interface OpenArgs {
  readonly store: TenantKeyStore;
  readonly adapter?: Adapter;
  readonly logger?: Logger;
  readonly now?: Date;
  // How many records of a forgetting the hook fails, from the start on, running `during` as it does.
  readonly failing?: number;
  readonly during?: () => Promise<void>;
}

// An app over `store`, whose hook fails a forgetting's record as many times as `hook.fails` says,
// running `hook.during` as it does.
const open = async ({
  store,
  adapter = memory(),
  logger,
  now,
  failing = 0,
  during = async () => undefined,
}: OpenArgs) => {
  const accesses: PersonalDataAccess[] = [];
  const hook = { fails: failing, during };
  const { app, clock } = await createTestApp({
    registry,
    adapter,
    env: { KEY },
    ...(logger === undefined ? {} : { logger }),
    ...(now === undefined ? {} : { now }),
    config: {
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "KEY" }),
          tenantKeys: defineTenantKeyStore(() => store),
        },
      },
    },
    onPersonalDataAccess: async ({ access }) => {
      if (access.operation === "forgetTenant" && hook.fails > 0) {
        hook.fails -= 1;
        await hook.during();
        throw new Error("sink down");
      }
      accesses.push(access);
    },
  });
  stops.push(() => app.stop());
  const register = (customerId: string) =>
    (
      app.commands as unknown as Record<
        string,
        (payload: { customerId: string; email: string }) => Promise<unknown>
      >
    ).registerCustomer?.({ customerId, email: `${customerId}@example.com` });
  const of = (operation: string) => accesses.filter((access) => access.operation === operation);
  return { app, clock, hook, register, of };
};

// A store that runs `after` on each record it writes, once written.
const writing = (
  store: TenantKeyStore,
  after: (record: TenantKeyRecord) => Promise<void> | void,
  before: (record: TenantKeyRecord) => void = () => undefined,
): TenantKeyStore => ({
  ...store,
  put: async (tenant, record, expected) => {
    before(record);
    const written = await store.put(tenant, record, expected);
    if (written) await after(record);
    return written;
  },
});

// The record as a call whose process died once it destroyed the key leaves it, held by `claimedBy`
// until `until`.
const forgottenBy = async (
  store: TenantKeyStore,
  at: Date,
  until: Date,
  claimedBy = "dead",
): Promise<void> => {
  const held = await store.get(DEFAULT_TENANT);
  if (held === null) throw new Error("no record");
  const { revision, files: _, ...record } = held;
  await store.put(
    DEFAULT_TENANT,
    {
      ...record,
      keys: [],
      forgotten: {
        at: at.toISOString(),
        eventId: "e-dead",
        unrecorded: { actor: "dpo-1", claimedBy, claimedUntil: until.toISOString() },
      },
    },
    revision,
  );
};

// A tenant whose forgetting's call died, held `heldFor` more, and a new instance started on it.
const startedOnDeadCall = async ({
  wrap = (store) => store,
  heldFor = 0,
  ...args
}: Omit<OpenArgs, "store" | "adapter" | "now"> & {
  readonly wrap?: (store: TenantKeyStore) => TenantKeyStore;
  readonly heldFor?: number;
} = {}) => {
  const store = createMemoryTenantKeyStore();
  const adapter = memory();
  const first = await open({ store, adapter });
  await first.register("c-1");
  const at = first.clock.now();
  await forgottenBy(store, at, new Date(at.getTime() + heldFor));
  return { store, at, ...(await open({ ...args, store: wrap(store), adapter, now: at })) };
};

describe("the record of a tenant's forgetting", () => {
  it("is left by the call to another instance that took it already", async () => {
    const store = createMemoryTenantKeyStore();
    let taken = false;
    // Another instance takes the record as soon as the call wrote it.
    const racing = writing(store, async (record) => {
      if (taken || record.forgotten?.unrecorded === undefined) return;
      taken = true;
      const { unrecorded: _, ...forgetting } = record.forgotten;
      const current = await store.get(DEFAULT_TENANT);
      await store.put(DEFAULT_TENANT, { ...record, forgotten: forgetting }, current?.revision ?? 0);
    });
    const { app, register, of } = await open({ store: racing });
    await register("c-1");
    await app.as("dpo-1").forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    expect(taken).toBe(true);
    expect(of("forgetTenant")).toEqual([]);
  });

  it("is left by the call to another instance that holds it, which takes it over once its claim ran out", async () => {
    const store = createMemoryTenantKeyStore();
    let held = false;
    let until = new Date(0);
    const holding = writing(store, async (record) => {
      if (held || record.forgotten?.unrecorded === undefined) return;
      held = true;
      until = new Date(Date.parse(record.forgotten.at) + 2 * LEASE_MS);
      const current = await store.get(DEFAULT_TENANT);
      await store.put(
        DEFAULT_TENANT,
        {
          ...record,
          forgotten: {
            ...record.forgotten,
            unrecorded: {
              ...record.forgotten.unrecorded,
              claimedBy: "other",
              claimedUntil: until.toISOString(),
            },
          },
        },
        current?.revision ?? 0,
      );
    });
    const { app, clock, register, of } = await open({ store: holding });
    await register("c-1");
    await app.as("dpo-1").forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    expect(of("forgetTenant")).toEqual([]);
    // Asked again a hold after the call, and held until the other's claim runs out.
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([]);
    expect(await app.nextDueAt()).toEqual(until);
    clock.set(until);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        outcome: "ok",
        detail: expect.objectContaining({ takenOver: true }),
      }),
    ]);
  });

  it("is the call's own, failed, when the store never took the forgetting", async () => {
    const store = createMemoryTenantKeyStore();
    const refusing = writing(
      store,
      () => undefined,
      (record) => {
        if (record.forgotten !== null) throw new Error("the store is down");
      },
    );
    const { app, register, of } = await open({ store: refusing });
    await register("c-1");
    await expect(
      app.as("dpo-1").forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true }),
    ).rejects.toThrow("the store is down");
    expect(of("forgetTenant")).toEqual([
      expect.objectContaining({ actor: "dpo-1", outcome: "failed", detail: null }),
    ]);
  });

  it("is refused, the call's own, in an app without keys", async () => {
    const accesses: PersonalDataAccess[] = [];
    const file = join(mkdtempSync(join(tmpdir(), "bounda-forgetting-record-")), "app.db");
    const app = await createApp({
      registry: stamped({
        aggregates: {},
        readModels: {},
        audit: {
          onPersonalDataAccess: ({ access }: { access: PersonalDataAccess }) => {
            accesses.push(access);
          },
          onHostRejection: () => undefined,
        },
      } as Registry),
      config: { storage: createNodeSqliteAdapter(file).adapter },
      ids: createSequentialIdGenerator(),
    });
    stops.push(() => app.stop());
    await expect(app.forgetTenant(DEFAULT_TENANT)).rejects.toThrow("forgetTenant needs keys");
    expect(accesses).toEqual([
      expect.objectContaining({
        operation: "forgetTenant",
        outcome: "refused",
        errorName: "ConfigurationError",
      }),
    ]);
  });

  it("is said not taken when the store does not take the call's record, and the call resolves", async () => {
    const store = createMemoryTenantKeyStore();
    let marked = false;
    const unanswering = writing(
      store,
      (record) => {
        if (record.forgotten?.unrecorded !== undefined) marked = true;
      },
      (record) => {
        if (marked && record.forgotten !== null && record.forgotten.unrecorded === undefined) {
          throw new Error("the store is down");
        }
      },
    );
    const recording = createRecordingLogger();
    const { app, register, of } = await open({ store: unanswering, logger: recording.logger });
    await register("c-1");
    await app.as("dpo-1").forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    expect(of("forgetTenant")).toHaveLength(1);
    expect(recording.entries).toContainEqual(
      expect.objectContaining({
        level: "error",
        message:
          "the tenant's forgetting is recorded, but the tenant key store could not say so: another instance records it again",
        fields: expect.objectContaining({ tenant: DEFAULT_TENANT, errorName: "Error" }),
      }),
    );
  });

  it("is taken over by an instance started on it, claimed a lease long, and tried again a hold later after its hook failed", async () => {
    const claims: (string | undefined)[] = [];
    const reading = { store: null as TenantKeyStore | null };
    const { at, app, clock, of } = await startedOnDeadCall({
      wrap: (store) => {
        reading.store = store;
        return store;
      },
      failing: 2,
      during: async () => {
        const read = await reading.store?.get(DEFAULT_TENANT);
        claims.push(read?.forgotten?.unrecorded?.claimedUntil);
      },
    });
    // Taken at the start, a lease long, which the hook failed.
    expect(claims).toEqual([new Date(at.getTime() + LEASE_MS).toISOString()]);
    expect(of("forgetTenant")).toEqual([]);
    // Not again before a hold has passed.
    await app.runUntilIdle();
    expect(claims).toHaveLength(1);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(claims).toEqual([
      new Date(at.getTime() + LEASE_MS).toISOString(),
      new Date(at.getTime() + HOLD_MS + LEASE_MS).toISOString(),
    ]);
    expect(of("forgetTenant")).toEqual([]);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        detail: expect.objectContaining({ eventId: "e-dead", takenOver: true }),
      }),
    ]);
  });

  it("is tried again a hold later when the store fails a claim", async () => {
    let refuse = true;
    const recording = createRecordingLogger();
    const { app, clock, of } = await startedOnDeadCall({
      wrap: (store) =>
        writing(
          store,
          () => undefined,
          (record) => {
            if (refuse && record.forgotten?.unrecorded?.claimedBy !== "dead") {
              refuse = false;
              throw new Error("the store is down");
            }
          },
        ),
      logger: recording.logger,
    });
    expect(refuse).toBe(false);
    expect(
      recording.entries.filter(({ message }) => message.includes("could not be recorded")),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        message: "the tenant's forgetting could not be recorded; it is tried again",
        fields: expect.objectContaining({ tenant: DEFAULT_TENANT, errorName: "Error" }),
      }),
    ]);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([]);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        detail: expect.objectContaining({ takenOver: true }),
      }),
    ]);
  });
});

describe("the record of a tenant's forgetting, read again", () => {
  it("is tried again a hold later when the store fails a read", async () => {
    const reading = { fails: false };
    const recording = createRecordingLogger();
    const { at, app, clock, of } = await startedOnDeadCall({
      heldFor: LEASE_MS,
      wrap: (store) => ({
        ...store,
        get: async (tenant) => {
          if (reading.fails) {
            reading.fails = false;
            throw new Error("the store is down");
          }
          return store.get(tenant);
        },
      }),
      logger: recording.logger,
    });
    expect(await app.nextDueAt()).toEqual(new Date(at.getTime() + LEASE_MS));
    clock.advance(LEASE_MS);
    reading.fails = true;
    await app.runUntilIdle();
    expect(reading.fails).toBe(false);
    expect(of("forgetTenant")).toEqual([]);
    expect(recording.entries).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "the tenant's forgetting could not be recorded; it is tried again",
      }),
    );
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(of("forgetTenant")).toEqual([
      expect.objectContaining({
        actor: "dpo-1",
        detail: expect.objectContaining({ takenOver: true }),
      }),
    ]);
  });
});

describe("the record of retireTenantKeys", () => {
  it("records a call with nothing to retire, however young the version in force, and logs each retirement", async () => {
    const recording = createRecordingLogger();
    const { app, clock, register, of } = await open({
      store: createMemoryTenantKeyStore(),
      logger: recording.logger,
    });
    await register("c-1");
    expect(await app.retireTenantKeys()).toEqual([]);
    const { previous } = await app.rotateTenantKey();
    clock.advance(2 * UNWRAPPED_KEY_TTL_MS);
    await app.runUntilIdle();
    expect(await app.retireTenantKeys()).toEqual(previous);
    expect(of("retireTenantKeys").map(({ outcome, detail }) => [outcome, detail])).toEqual([
      ["ok", { versions: 0, files: 0 }],
      ["ok", { versions: 1, files: 0 }],
    ]);
    expect(recording.entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        message: "older versions of the tenant key retired",
        fields: { tenant: DEFAULT_TENANT, retired: previous },
      }),
    );
  });

  it("records a call refused for a tenant another instance forgot, and one failed once the store took nothing", async () => {
    const store = createMemoryTenantKeyStore();
    let failing = false;
    const adapter = memory();
    const one = await open({
      store: writing(
        store,
        () => undefined,
        (record) => {
          if (failing && record.retiredKeys !== undefined) throw new Error("the store is down");
        },
      ),
      adapter,
    });
    await one.register("c-1");
    await one.app.rotateTenantKey();
    one.clock.advance(2 * UNWRAPPED_KEY_TTL_MS);
    await one.app.runUntilIdle();
    failing = true;
    await expect(one.app.retireTenantKeys()).rejects.toThrow("the store is down");
    failing = false;
    const other = await open({ store, adapter, now: one.clock.now() });
    await other.app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await expect(one.app.retireTenantKeys()).rejects.toMatchObject({ code: "TENANT_FORGOTTEN" });
    expect(
      one.of("retireTenantKeys").map(({ outcome, errorName }) => [outcome, errorName]),
    ).toEqual([
      ["failed", "Error"],
      ["refused", "TenantForgottenError"],
    ]);
  });
});
