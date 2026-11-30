import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { RemovedStaleTenantKeys } from "@bounda-dev/core";
import type { TenantKeyRecord } from "@bounda-dev/core/adapter";
import { defineTenantKeyStore, type ForgetLedgerSource } from "@bounda-dev/core/config";
import { describe, expect, it, vi } from "vitest";
import { connect } from "../src/client.ts";
import { kvForgetLedger } from "../src/forget-ledger.ts";
import { durableObjectForgetLedger, durableObjectTenantKeys } from "../src/keeper-stores.ts";
import { unwrap } from "../src/outcome.ts";
import { kvTenantKeys } from "../src/tenant-keys.ts";
import { createWorker } from "../src/worker.ts";
import type { quietRegistry } from "./app.ts";
import { FORMER_KEYS_PREFIX, MOVED_KEYS_PREFIX, movedConfig, movedWorker } from "./test-worker.ts";

const named = () =>
  kvTenantKeys({ binding: "TENANT_KEYS", prefix: MOVED_KEYS_PREFIX }).create({ env });
const formerKv = () =>
  kvTenantKeys({ binding: "TENANT_KEYS", prefix: FORMER_KEYS_PREFIX }).create({ env });
const formerKeeper = () =>
  durableObjectTenantKeys({ storage: movedConfig.storage, binding: "FORMER_KEEPER" }).create({
    env,
  });

const stubOf = (tenant: string) => env.MOVED_STORE.get(env.MOVED_STORE.idFromName(tenant));

// A tenant whose object started, its record in the store in force, copied as a move by hand
// leaves it into both former stores.
const moved = async (tenant: string): Promise<TenantKeyRecord> => {
  await connect<typeof quietRegistry>(stubOf(tenant)).commands.placeOrder({
    orderId: "o-1",
    total: 1,
    customer: "ada",
  });
  const held = await (await named()).get(tenant);
  if (held === null) throw new Error("no record");
  const { revision: _, ...record } = held;
  for (const store of [await formerKv(), await formerKeeper()]) {
    expect(await store.put(tenant, record, null)).toBe(true);
  }
  return record;
};

const removedFrom = ({ removed }: RemovedStaleTenantKeys) =>
  removed.map(({ tenant, namedBy, former, named: held }) => [tenant, namedBy, former, held]);

describe("the copies of a tenant's key in the stores its configuration names among formerTenantKeys", () => {
  it("are removed by the tenant's own object, KV's one writer, once the store in force holds the key", async () => {
    const tenant = "former-own";
    await moved(tenant);
    const removed = await unwrap<RemovedStaleTenantKeys>(stubOf(tenant).removeKeyCopies());
    expect(removedFrom(removed)).toEqual([
      [tenant, tenant, true, "holds"],
      [tenant, tenant, true, "holds"],
    ]);
    expect(removed.refused).toEqual([]);
    expect(await (await formerKv()).get(tenant)).toBeNull();
    expect(await (await formerKeeper()).get(tenant)).toBeNull();
    expect(await (await named()).get(tenant)).not.toBeNull();
    expect(await unwrap<RemovedStaleTenantKeys>(stubOf(tenant).removeKeyCopies())).toEqual({
      removed: [],
      refused: [],
      unreached: [],
    });
  });

  it("holding the tenant's forgetting stay while the store in force holds a live record, unless the object is told", async () => {
    const tenant = "former-anew";
    const record = await moved(tenant);
    const [kv, keeper] = [await formerKv(), await formerKeeper()];
    await keeper.remove(tenant, (await keeper.get(tenant))?.revision ?? 0);
    const forgetting = {
      ...record,
      keys: [],
      forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-0" },
    };
    expect(await kv.put(tenant, forgetting, (await kv.get(tenant))?.revision ?? null)).toBe(true);
    // The Worker's schedule leaves it, naming what the store in force holds against it.
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
    let lines: unknown[][] = [];
    try {
      await movedWorker.scheduled?.({} as ScheduledController, env, createExecutionContext());
      lines = [...failed.mock.calls];
    } finally {
      failed.mockRestore();
      logged.mockRestore();
    }
    expect(
      lines
        .map(([line]) => JSON.parse(String(line)) as { message: string; tenant?: string })
        .filter(
          ({ message, tenant: each }) =>
            message === "bounda worker left copies of a tenant's key" && each === tenant,
        ),
    ).toEqual([expect.objectContaining({ refused: 1, named: ["anew"] })]);
    expect(await kv.get(tenant)).not.toBeNull();
    const kept = await unwrap<RemovedStaleTenantKeys>(stubOf(tenant).removeKeyCopies());
    expect(kept.refused.map(({ named }) => named)).toEqual(["anew"]);
    expect(kept.removed).toEqual([]);
    expect(String(kept.refused[0]?.error)).toContain("holds its forgetting");
    const removed = await unwrap<RemovedStaleTenantKeys>(
      stubOf(tenant).removeKeyCopies({ despiteForgetting: true }),
    );
    expect(removedFrom(removed)).toEqual([[tenant, tenant, true, "anew"]]);
    expect(await kv.get(tenant)).toBeNull();
    expect(await (await named()).get(tenant)).not.toBeNull();
  });

  it("are removed when the object forgets its tenant", async () => {
    const tenant = "former-forgotten";
    await moved(tenant);
    const { keyCopies } = await connect<typeof quietRegistry>(stubOf(tenant)).forgetTenant(tenant, {
      despiteLegalObligations: true,
    });
    expect(removedFrom(keyCopies)).toEqual([
      [tenant, tenant, true, "forgotten"],
      [tenant, tenant, true, "forgotten"],
    ]);
    expect(await (await formerKv()).get(tenant)).toBeNull();
    expect(await (await formerKeeper()).get(tenant)).toBeNull();
  });

  it("are removed on the Worker's schedule, each through its tenant's object, and those left logged", async () => {
    const [swept, differs] = ["former-swept", "former-differs"];
    await moved(swept);
    const record = await moved(differs);
    // Another lineage of keys: the copy stays.
    const kv = await formerKv();
    const copy = await kv.get(differs);
    await kv.put(
      differs,
      { ...record, keys: record.keys.map((key) => ({ ...key, fingerprint: "another" })) },
      copy?.revision ?? null,
    );
    const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let lines: unknown[][] = [];
    try {
      await movedWorker.scheduled?.({} as ScheduledController, env, createExecutionContext());
      lines = [...logged.mock.calls, ...failed.mock.calls];
    } finally {
      logged.mockRestore();
      failed.mockRestore();
    }
    const entries = lines.map(
      ([line]) => JSON.parse(String(line)) as { message: string } & Record<string, unknown>,
    );
    expect(await kv.get(swept)).toBeNull();
    expect(await (await formerKeeper()).get(swept)).toBeNull();
    expect(await kv.get(differs)).not.toBeNull();
    expect(await (await formerKeeper()).get(differs)).toBeNull();
    expect(
      entries.filter(({ message }) => message === "bounda worker left copies of a tenant's key"),
    ).toEqual([
      expect.objectContaining({
        tenant: differs,
        refused: 1,
        unreached: 0,
        named: ["differs"],
      }),
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        removed: 3,
        left: 1,
        failed: 0,
        unread: 0,
      }),
    );
    await kv.remove(differs, (await kv.get(differs))?.revision ?? 0);
  });
});

describe("the stores of tenant keys on Cloudflare", () => {
  it("are told apart by binding and prefix, or binding and jurisdiction, whichever definition opens them", async () => {
    const idOf = async (store: Promise<{ readonly storeId?: unknown }>) => (await store).storeId;
    const kv = (prefix?: string) =>
      idOf(
        Promise.resolve(
          kvTenantKeys({
            binding: "TENANT_KEYS",
            ...(prefix === undefined ? {} : { prefix }),
          }).create({ env }),
        ),
      );
    expect(await kv()).toBe(await kv());
    expect(await kv(FORMER_KEYS_PREFIX)).not.toBe(await kv());
    expect(await kv(FORMER_KEYS_PREFIX)).toBe(await kv(FORMER_KEYS_PREFIX));
    const keeper = (binding: string, jurisdiction?: "eu") =>
      idOf(
        Promise.resolve(
          durableObjectTenantKeys({
            storage: movedConfig.storage,
            binding,
            ...(jurisdiction === undefined ? {} : { jurisdiction }),
          }).create({ env }),
        ),
      );
    expect(await keeper("FORMER_KEEPER")).toBe(await keeper("FORMER_KEEPER"));
    expect(await keeper("KEEPER")).not.toBe(await keeper("FORMER_KEEPER"));
    expect(await keeper("EU_KEEPER", "eu")).not.toBe(await keeper("EU_KEEPER"));
    expect(await keeper("FORMER_KEEPER")).not.toBe(await kv());
  });

  it("spell each storeId from the kind of store, the binding and the prefix or jurisdiction", async () => {
    expect((await formerKv()).storeId).toBe(
      `bounda-kv-tenant-keys:TENANT_KEYS:${FORMER_KEYS_PREFIX}`,
    );
    expect((await formerKeeper()).storeId).toBe("bounda-keeper-tenant-keys:FORMER_KEEPER:");
    const euKeeper = await durableObjectTenantKeys({
      storage: movedConfig.storage,
      binding: "EU_KEEPER",
      jurisdiction: "eu",
    }).create({ env });
    expect(euKeeper.storeId).toBe("bounda-keeper-tenant-keys:EU_KEEPER:eu");
    const ledgerOf = async (store: ForgetLedgerSource) =>
      store.kind === "bounda-forget-ledger"
        ? (await store.create({ env, tenant: "acme" })).storeId
        : undefined;
    expect(await ledgerOf(kvForgetLedger({ binding: "FORGET_LEDGER" }))).toMatch(
      /^bounda-kv-forget-ledger:FORGET_LEDGER:/,
    );
    expect(
      await ledgerOf(
        durableObjectForgetLedger({ storage: movedConfig.storage, binding: "FORMER_KEEPER" }),
      ),
    ).toBe("bounda-keeper-forget-ledger:FORMER_KEEPER:");
  });

  it("give every tenant's forget ledger in one namespace, or one keeper binding, one storeId", async () => {
    const ledgerOf = async (store: ForgetLedgerSource, tenant: string) =>
      store.kind === "bounda-forget-ledger"
        ? (await store.create({ env, tenant })).storeId
        : undefined;
    const kv = kvForgetLedger({ binding: "FORGET_LEDGER" });
    expect(await ledgerOf(kv, "acme")).toBeDefined();
    expect(await ledgerOf(kv, "acme")).toBe(await ledgerOf(kv, "globex"));
    expect(await ledgerOf(kvForgetLedger({ binding: "FORGET_LEDGER" }), "acme")).toBe(
      await ledgerOf(kv, "acme"),
    );
    const keeper = (binding: string) =>
      durableObjectForgetLedger({ storage: movedConfig.storage, binding });
    expect(await ledgerOf(keeper("FORMER_KEEPER"), "acme")).toBe(
      await ledgerOf(keeper("FORMER_KEEPER"), "globex"),
    );
    expect(await ledgerOf(keeper("KEEPER"), "acme")).not.toBe(
      await ledgerOf(keeper("FORMER_KEEPER"), "acme"),
    );
    expect(await ledgerOf(keeper("FORMER_KEEPER"), "acme")).not.toBe(await ledgerOf(kv, "acme"));
  });
});

describe("the Worker's schedule over former stores", () => {
  const scheduled = async (
    config: Parameters<typeof createWorker>[0]["config"],
    bound: Cloudflare.Env = env,
  ) => {
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const run = createWorker({ config, tenantOf: () => "default" }).scheduled?.(
        {} as ScheduledController,
        bound,
        createExecutionContext(),
      );
      const outcome = await Promise.resolve(run).then(
        () => null,
        (error: unknown) => error,
      );
      return {
        outcome,
        entries: [...failed.mock.calls, ...logged.mock.calls].map(
          ([line]) => JSON.parse(String(line)) as { message: string } & Record<string, unknown>,
        ),
      };
    } finally {
      failed.mockRestore();
      logged.mockRestore();
    }
  };

  // A store of the records given, listed a page at a time.
  const holding = (records: Readonly<Record<string, TenantKeyRecord>>) =>
    defineTenantKeyStore(() => {
      const tenants = Object.keys(records);
      return {
        get: async (tenant) => {
          const record = records[tenant];
          return record === undefined ? null : { ...record, revision: 1 };
        },
        put: async () => false,
        remove: async () => false,
        list: async ({ cursor, limit }) => {
          const start = cursor === null ? 0 : Number(cursor);
          const end = start + limit;
          return {
            tenants: tenants.slice(start, end),
            cursor: end < tenants.length ? String(end) : null,
          };
        },
      };
    });
  const recordOf = (wrappedBy: string): TenantKeyRecord =>
    ({
      store: "s-1",
      keys: [{ kid: "k-1", wrappedBy, fingerprint: "f-1", wrapped: "w-1" }],
      forgotten: null,
    }) as unknown as TenantKeyRecord;
  // The objects of `MOVED_STORE`, each answering as `answer` says, the calls kept in `called`.
  const objects = (answer: (tenant: string) => RemovedStaleTenantKeys) => {
    const called: string[] = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (tenant: string) => ({
        wake: async () => {
          called.push(tenant);
          return { ok: true, value: undefined };
        },
        removeKeyCopies: async () => {
          called.push(tenant);
          return { ok: true, value: answer(tenant) };
        },
      }),
    };
    return {
      called,
      // A view of env: writing a binding onto env, even through a prototype, would reach later
      // tests.
      bound: new Proxy(env, {
        get: (target, key) => (key === "MOVED_STORE" ? namespace : Reflect.get(target, key)),
      }),
    };
  };
  const none: RemovedStaleTenantKeys = { removed: [], refused: [], unreached: [] };

  it("does nothing for an app that keeps no personal data", async () => {
    for (const config of [
      { storage: movedConfig.storage },
      { storage: movedConfig.storage, runtime: {} },
    ]) {
      const { outcome, entries } = await scheduled(config);
      expect(outcome).toBeNull();
      expect(entries).toEqual([]);
    }
  });

  it("logs how many tenants it woke under a previous master key, or that it found none, and sweeps nothing without former stores", async () => {
    const run = async (records: Readonly<Record<string, TenantKeyRecord>>) => {
      const { called, bound } = objects(() => none);
      const { entries } = await scheduled(
        {
          storage: movedConfig.storage,
          runtime: {
            personalData: {
              keyWrapper: movedConfig.runtime.personalData.keyWrapper,
              tenantKeys: holding(records),
              forgetLedger: movedConfig.runtime.personalData.forgetLedger,
            },
          },
        },
        bound,
      );
      return { called, entries };
    };
    expect((await run({})).entries).toEqual([
      expect.objectContaining({
        message: "bounda worker found no tenant left under a previous master key",
        tenants: 0,
        failed: 0,
      }),
    ]);
    const woken = await run({ "rewrap-a": recordOf("previous-master") });
    expect(woken.called).toEqual(["rewrap-a"]);
    expect(woken.entries).toEqual([
      expect.objectContaining({
        message: "bounda worker woke the tenants still under a previous master key",
        tenants: 1,
        failed: 0,
      }),
    ]);
  });

  it("calls every listed tenant's object once, however many, and counts as left the copies an object could not reach", async () => {
    const tenants = Array.from(
      { length: 51 },
      (_, index) => `sweep-${String(index).padStart(2, "0")}`,
    );
    const records = Object.fromEntries(
      tenants.map((tenant) => [tenant, recordOf("previous-master")]),
    );
    const unreachedOne = {
      ...none,
      unreached: [{ tenant: "sweep-00" }],
    } as unknown as RemovedStaleTenantKeys;
    const { called, bound } = objects((tenant) => (tenant === "sweep-00" ? unreachedOne : none));
    const { outcome, entries } = await scheduled(
      {
        storage: movedConfig.storage,
        runtime: {
          personalData: {
            keyWrapper: movedConfig.runtime.personalData.keyWrapper,
            tenantKeys: holding(records),
            formerTenantKeys: [holding(records)],
            forgetLedger: movedConfig.runtime.personalData.forgetLedger,
          },
        },
      },
      bound,
    );
    expect(outcome).toBeNull();
    // Woken once for the rewrap, called once for the sweep.
    expect([...called].sort()).toEqual([...tenants, ...tenants].sort());
    expect(
      entries.filter(({ message }) => message === "bounda worker left copies of a tenant's key"),
    ).toEqual([expect.objectContaining({ tenant: "sweep-00", refused: 0, unreached: 1 })]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        tenants: 51,
        removed: 0,
        left: 1,
        failed: 0,
      }),
    );
  });

  it("sweeps former stores without a store in force, and logs one it cannot list", async () => {
    const { outcome, entries } = await scheduled({
      storage: movedConfig.storage,
      runtime: {
        personalData: {
          formerTenantKeys: [
            defineTenantKeyStore(() => {
              throw new Error("store unavailable");
            }),
          ],
          forgetLedger: movedConfig.runtime.personalData.forgetLedger,
        },
      },
    });
    expect(outcome).toBeNull();
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker could not list a former tenant key store",
        errorName: "Error",
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        tenants: 0,
        unread: 1,
      }),
    );
    expect(entries.some(({ message }) => message.includes("previous master key"))).toBe(false);
  });

  it("sweeps though listing the tenants under a previous master key fails, then rejects with that", async () => {
    const tenant = "former-despite";
    await moved(tenant);
    const { outcome, entries } = await scheduled({
      ...movedConfig,
      runtime: {
        personalData: {
          ...movedConfig.runtime.personalData,
          tenantKeys: defineTenantKeyStore(() => {
            throw new Error("store unavailable");
          }),
        },
      },
    });
    expect(outcome).toEqual(new Error("store unavailable"));
    // Nothing tells the copies from the only ones while the store in force cannot be read.
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        tenants: 0,
        unread: 1,
      }),
    );
    expect(await (await formerKv()).get(tenant)).not.toBeNull();
    for (const store of [await formerKv(), await formerKeeper()]) {
      await store.remove(tenant, (await store.get(tenant))?.revision ?? 0);
    }
  });

  it("has the object of a tenant whose only record a former store holds move it into the store in force", async () => {
    const [running, forgotten, elsewhere] = [
      "former-only-running",
      "former-only-forgotten",
      "former-only-elsewhere",
    ];
    const kv = await formerKv();
    // A running object whose record a move by hand left in the former store alone.
    await connect<typeof quietRegistry>(stubOf(running)).commands.placeOrder({
      orderId: "o-1",
      total: 1,
      customer: "ada",
    });
    const store = await named();
    const held = await store.get(running);
    if (held === null) throw new Error("no record");
    const { revision, ...record } = held;
    expect(await kv.put(running, record, null)).toBe(true);
    expect(await store.remove(running, revision)).toBe(true);
    // A forgetting whose object never started, and a record of a database that is not the object's.
    const forgetting = {
      store: "s-f",
      keys: [],
      forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-1" },
    };
    expect(await kv.put(forgotten, forgetting, null)).toBe(true);
    const another = { store: "s-1", keys: [], forgotten: null };
    expect(await kv.put(elsewhere, another, null)).toBe(true);
    const { entries } = await scheduled({
      ...movedConfig,
      runtime: {
        personalData: {
          ...movedConfig.runtime.personalData,
          formerTenantKeys: [kvTenantKeys({ binding: "TENANT_KEYS", prefix: FORMER_KEYS_PREFIX })],
        },
      },
    });
    expect(await store.get(running)).toEqual({ ...record, revision: 1 });
    expect(await store.get(forgotten)).toEqual({ ...forgetting, revision: 1 });
    // Moved as any start moves it, then refused as a record of another database is.
    expect(await store.get(elsewhere)).toEqual({ ...another, revision: 1 });
    for (const tenant of [running, forgotten, elsewhere]) expect(await kv.get(tenant)).toBeNull();
    expect(
      entries.filter(
        ({ message }) => message === "bounda worker could not remove the copies of a tenant's key",
      ),
    ).toEqual([expect.objectContaining({ tenant: elsewhere })]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        tenants: 3,
        only: 3,
        left: 0,
        failed: 1,
      }),
    );
    await connect<typeof quietRegistry>(stubOf(running)).commands.placeOrder({
      orderId: "o-2",
      total: 2,
      customer: "bea",
    });
    for (const tenant of [running, forgotten, elsewhere]) {
      await store.remove(tenant, (await store.get(tenant))?.revision ?? 0);
    }
  });

  it("names a tenant whose object could not remove its copies, and goes on", async () => {
    const [broken, swept] = ["former-broken", "former-beside"];
    await moved(swept);
    // A record of another database in the store in force: the tenant's object refuses to start.
    const record = { store: "elsewhere", keys: [], forgotten: null };
    expect(await (await named()).put(broken, record, null)).toBe(true);
    const kv = await formerKv();
    expect(await kv.put(broken, record, null)).toBe(true);
    const { entries } = await scheduled({
      ...movedConfig,
      runtime: {
        personalData: {
          ...movedConfig.runtime.personalData,
          formerTenantKeys: [kvTenantKeys({ binding: "TENANT_KEYS", prefix: FORMER_KEYS_PREFIX })],
        },
      },
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker could not remove the copies of a tenant's key",
        tenant: broken,
        errorName: "Error",
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        failed: 1,
      }),
    );
    expect(await kv.get(swept)).toBeNull();
    expect(await kv.get(broken)).not.toBeNull();
    await kv.remove(broken, 1);
    await (await named()).remove(broken, 1);
    await (await formerKeeper()).remove(
      swept,
      (await (await formerKeeper()).get(swept))?.revision ?? 0,
    );
  });
});
