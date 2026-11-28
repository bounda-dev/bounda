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
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker left copies of a tenant's key",
        tenant: differs,
        refused: 1,
        unreached: 0,
      }),
    );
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
  const scheduled = async (config: Parameters<typeof createWorker>[0]["config"]) => {
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logged = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const run = createWorker({ config, tenantOf: () => "default" }).scheduled?.(
        {} as ScheduledController,
        env,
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

  it("leaves alone the object of a tenant whose only copy a former store holds, and names it", async () => {
    const tenant = "former-only";
    const kv = await formerKv();
    expect(await kv.put(tenant, { store: "s-1", keys: [], forgotten: null }, null)).toBe(true);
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
        message: "bounda worker found the only copy of a tenant's key in a former store",
        tenant,
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        message: "bounda worker swept the former tenant key stores",
        left: 1,
      }),
    );
    // Its object never started: the store in force holds no record of it.
    expect(await (await named()).get(tenant)).toBeNull();
    expect(await kv.get(tenant)).not.toBeNull();
    await kv.remove(tenant, 1);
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
