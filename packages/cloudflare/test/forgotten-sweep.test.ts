import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { OnPersonalDataAccessArgs, Registry } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { cloudflare } from "../src/definition.ts";
import { createKvForgetLedger, kvForgetLedger } from "../src/forget-ledger.ts";
import { sweepForgottenKvForgetLedger } from "../src/forgotten-sweep.ts";
import {
  CLEARED_PREFIX,
  CLEARED_SWEEP_FIRST_MS,
  CLEARED_SWEEP_MAX_MS,
  KV_FORGET_LEDGER_ROOT,
} from "../src/kv-ledger-layout.ts";
import { createWorker } from "../src/worker.ts";
import { quietRegistry } from "./app.ts";
import { logs, recordingLogger } from "./logs.ts";

const T0 = Date.UTC(2026, 10, 30, 18);

const entryOf = (index: number) => ({
  personId: `p-${index}`,
  eventId: `e-${String(index).padStart(4, "0")}`,
  forgottenAt: new Date(T0 - 60_000 + index).toISOString(),
  categories: null,
  reason: "requested" as const,
});

// The records the access log receives, by tenant.
const audited = () => {
  const received: OnPersonalDataAccessArgs[] = [];
  const registry = {
    ...quietRegistry,
    audit: {
      onPersonalDataAccess: (args: OnPersonalDataAccessArgs) => {
        received.push(args);
      },
      onHostRejection: () => undefined,
    },
  } as unknown as Registry;
  const clears = () =>
    received.map(({ tenant, access }) => ({
      tenant,
      operation: access.operation,
      outcome: access.outcome,
      detail: access.detail,
    }));
  return { registry, clears };
};

// KV as an object reset with puts under way leaves it: what `held` names never answers the
// object that put it, and lands only when the test says.
const holdingKv = (namespace: KVNamespace, held: (name: string) => boolean) => {
  const waiting: (() => Promise<unknown>)[] = [];
  const holding = {
    get: (name: string) => namespace.get(name),
    list: (options?: KVNamespaceListOptions) => namespace.list(options),
    delete: (name: string) => namespace.delete(name),
    put: (...args: Parameters<KVNamespace["put"]>) => {
      if (!held(args[0])) return namespace.put(...args);
      waiting.push(() => namespace.put(...args));
      return new Promise<void>(() => undefined);
    },
  } as unknown as KVNamespace;
  return {
    namespace: holding,
    land: async () => {
      for (const put of waiting.splice(0)) await put();
    },
    held: () => waiting.length,
  };
};

// Every key a tenant's ledger keeps under `prefix`: its entries, their landings and its marks.
const keysOf = async (namespace: KVNamespace, prefix: string): Promise<string[]> =>
  (
    await Promise.all(
      [
        prefix,
        `${KV_FORGET_LEDGER_ROOT}%landed/${prefix}`,
        `bounda/forget-ledger-marks/${prefix}`,
      ].map(async (listed) =>
        (await namespace.list({ prefix: listed })).keys.map(({ name }) => name),
      ),
    )
  ).flat();

const sweepOf = async (namespace: KVNamespace, prefix: string) =>
  (await namespace.list({ prefix: `${CLEARED_PREFIX}${prefix}` })).keys.find(
    ({ name }) => name === `${CLEARED_PREFIX}${prefix}`,
  )?.metadata;

// A forgotten tenant's ledger, cleared by its next object while a put of the object before, reset
// with it under way, is held back; the put lands only after the clear.
const clearedWithPutHeld = async (tenant: string) => {
  const prefix = `${KV_FORGET_LEDGER_ROOT}${encodeURIComponent(tenant)}/`;
  const kv = holdingKv(env.FORGET_LEDGER, () => true);
  const reset = createKvForgetLedger({ namespace: kv.namespace, prefix });
  void reset.append([entryOf(1)]);
  void reset.raiseMark("restore:mark", { value: 3, raisedAt: new Date(T0).toISOString() });
  const next = createKvForgetLedger({ namespace: env.FORGET_LEDGER, prefix });
  await next.fence.set({ state: "forgotten", tenant, since: new Date(T0).toISOString() });
  expect(await next.clear()).toBe(true);
  expect(await keysOf(env.FORGET_LEDGER, prefix)).toEqual([]);
  await kv.land();
  return { prefix, next };
};

describe("sweeping a forgotten tenant's KV forget ledger", () => {
  it("removes what a put held back past the clear landed, records it once the ledger holds nothing, and looks again later each time nothing landed", async () => {
    const tenant = `swept ${crypto.randomUUID()}`;
    const { prefix } = await clearedWithPutHeld(tenant);
    expect((await keysOf(env.FORGET_LEDGER, prefix)).length).toBe(3);
    const cleared = await sweepOf(env.FORGET_LEDGER, prefix);
    expect(cleared).toEqual({ sweptAt: expect.any(Number), every: CLEARED_SWEEP_FIRST_MS });
    const { sweptAt } = cleared as { sweptAt: number };
    const { registry, clears } = audited();
    const sweep = (now: number) =>
      sweepForgottenKvForgetLedger({ namespace: env.FORGET_LEDGER, registry, env, now });

    // Not due before the hour after the clear.
    expect(await sweep(sweptAt + CLEARED_SWEEP_FIRST_MS - 1)).toEqual({ swept: [], done: true });
    expect((await keysOf(env.FORGET_LEDGER, prefix)).length).toBe(3);

    const due = sweptAt + CLEARED_SWEEP_FIRST_MS;
    expect(await sweep(due)).toEqual({ swept: [{ tenant, removed: 3 }], done: true });
    expect(await keysOf(env.FORGET_LEDGER, prefix)).toEqual([]);
    expect(clears()).toEqual([
      {
        tenant,
        operation: "clearForgetLedger",
        outcome: "ok",
        detail: { namedBy: tenant, former: false },
      },
    ]);
    // Something landed: looked at again at the next sweep, then less often each time.
    expect(await sweepOf(env.FORGET_LEDGER, prefix)).toEqual({ sweptAt: due, every: 0 });
    expect(await sweep(due + 1)).toEqual({ swept: [], done: true });
    expect(await sweepOf(env.FORGET_LEDGER, prefix)).toEqual({
      sweptAt: due + 1,
      every: CLEARED_SWEEP_FIRST_MS,
    });
    let at = due + 1;
    for (const every of [2, 4, 8, 16].map((times) => times * CLEARED_SWEEP_FIRST_MS)) {
      at += (every / 2) | 0;
      await sweep(at);
      expect(await sweepOf(env.FORGET_LEDGER, prefix)).toEqual({ sweptAt: at, every });
    }
    for (let sweeps = 0; sweeps < 2; sweeps += 1) {
      at += CLEARED_SWEEP_MAX_MS;
      await sweep(at);
    }
    expect(await sweepOf(env.FORGET_LEDGER, prefix)).toEqual({
      sweptAt: at,
      every: CLEARED_SWEEP_MAX_MS,
    });
    expect(clears()).toHaveLength(1);
  });

  it("leaves no key behind a clear of a ledger whose tenant is not forgotten, so no sweep reaches it", async () => {
    const prefix = `${KV_FORGET_LEDGER_ROOT}${encodeURIComponent(`open ${crypto.randomUUID()}`)}/`;
    const ledger = createKvForgetLedger({ namespace: env.FORGET_LEDGER, prefix });
    await ledger.append([entryOf(1)]);
    expect(await ledger.clear()).toBe(true);
    expect(await sweepOf(env.FORGET_LEDGER, prefix)).toBeUndefined();
    await ledger.append([entryOf(2)]);
    await sweepForgottenKvForgetLedger({
      namespace: env.FORGET_LEDGER,
      env,
      logger: recordingLogger,
      now: T0 + 2 * CLEARED_SWEEP_MAX_MS,
    });
    expect((await keysOf(env.FORGET_LEDGER, prefix)).length).toBe(2);
  });

  it("leaves its key behind the clear of a ledger its own object fenced, though KV still shows the fence before", async () => {
    const tenant = `stale ${crypto.randomUUID()}`;
    const prefix = `${KV_FORGET_LEDGER_ROOT}${encodeURIComponent(tenant)}/`;
    const stale = {
      get: (name: string) =>
        name.startsWith("bounda/forget-ledger-fences/")
          ? Promise.resolve(null)
          : env.FORGET_LEDGER.get(name),
      list: (options?: KVNamespaceListOptions) => env.FORGET_LEDGER.list(options),
      delete: (name: string) => env.FORGET_LEDGER.delete(name),
      put: (...args: Parameters<KVNamespace["put"]>) => env.FORGET_LEDGER.put(...args),
    } as unknown as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: stale, prefix });
    await ledger.fence.set({ state: "forgotten", tenant, since: new Date(T0).toISOString() });
    expect(await ledger.clear()).toBe(true);
    expect(await sweepOf(env.FORGET_LEDGER, prefix)).toEqual({
      sweptAt: expect.any(Number),
      every: CLEARED_SWEEP_FIRST_MS,
    });
  });

  it("names the tenant by the prefix itself when it is not one kvForgetLedger writes, or does not decode", async () => {
    const { namespace, store } = memoryKv();
    for (const prefix of ["custom/", `${KV_FORGET_LEDGER_ROOT}%E0%A4%A/`]) {
      store.set(`${CLEARED_PREFIX}${prefix}`, { value: "", metadata: undefined });
      store.set(`${prefix}1:e-1`, { value: "", metadata: {} });
    }
    const { registry, clears } = audited();
    const { swept } = await sweepForgottenKvForgetLedger({ namespace, registry, env, now: T0 });
    expect(swept.map(({ tenant }) => tenant).sort()).toEqual(
      ["custom/", `${KV_FORGET_LEDGER_ROOT}%E0%A4%A/`].sort(),
    );
    expect(clears().map(({ tenant }) => tenant)).toEqual(swept.map(({ tenant }) => tenant));
  });

  it("stops within what one invocation may do, and records a tenant once a later sweep leaves its ledger empty", async () => {
    const { namespace, store, operations } = memoryKv();
    const prefix = `${KV_FORGET_LEDGER_ROOT}many/`;
    store.set(`${CLEARED_PREFIX}${prefix}`, {
      value: "",
      metadata: { sweptAt: 0, every: CLEARED_SWEEP_FIRST_MS },
    });
    for (let index = 0; index < 400; index += 1) {
      store.set(`${prefix}${String(index).padStart(4, "0")}:e-${index}`, {
        value: "",
        metadata: {},
      });
    }
    const { registry, clears } = audited();
    const first = await sweepForgottenKvForgetLedger({ namespace, registry, env, now: T0 });
    expect(first.done).toBe(false);
    expect(operations()).toBeLessThanOrEqual(250);
    const removed = first.swept[0]?.removed ?? 0;
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(400);
    expect(clears()).toEqual([]);
    const second = await sweepForgottenKvForgetLedger({ namespace, registry, env, now: T0 + 1 });
    expect(second).toEqual({ swept: [{ tenant: "many", removed: 400 - removed }], done: true });
    expect(clears()).toEqual([
      {
        tenant: "many",
        operation: "clearForgetLedger",
        outcome: "ok",
        detail: { namedBy: "many", former: false },
      },
    ]);
  });

  it("leaves the tenants due past what one invocation may do to the next sweep", async () => {
    const { namespace, store } = memoryKv();
    for (let tenant = 0; tenant < 80; tenant += 1) {
      store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}t${tenant}/`, {
        value: "",
        metadata: undefined,
      });
    }
    const first = await sweepForgottenKvForgetLedger({ namespace, env, now: T0 });
    expect(first).toEqual({ swept: [], done: false });
    const swept = [...store.entries()].filter(
      ([name, { metadata }]) => name.startsWith(CLEARED_PREFIX) && metadata !== undefined,
    ).length;
    expect(swept).toBeGreaterThan(0);
    expect(swept).toBeLessThan(80);
    expect(await sweepForgottenKvForgetLedger({ namespace, env, now: T0 })).toEqual({
      swept: [],
      done: true,
    });
  });

  it("sweeps at once a ledger whose key holds no sweep it can read", async () => {
    const { namespace, store } = memoryKv();
    const broken = [null, { sweptAt: T0, every: "an hour" }, { sweptAt: "now", every: 1 }, 7];
    broken.forEach((metadata, tenant) => {
      store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}b${tenant}/`, { value: "", metadata });
      store.set(`${KV_FORGET_LEDGER_ROOT}b${tenant}/1:e-1`, { value: "", metadata: {} });
    });
    const swept = await sweepForgottenKvForgetLedger({ namespace, env, now: T0 });
    expect(swept).toEqual({
      swept: broken.map((_, tenant) => ({ tenant: `b${tenant}`, removed: 1 })),
      done: true,
    });
  });

  it("reads a key whose sweep is not two numbers as never swept, and writes it a sweep anew", async () => {
    const { namespace, store } = memoryKv();
    const broken = [
      { sweptAt: T0, every: "an hour" },
      { sweptAt: "now", every: CLEARED_SWEEP_MAX_MS },
    ];
    broken.forEach((metadata, tenant) => {
      store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}n${tenant}/`, { value: "", metadata });
    });
    expect(await sweepForgottenKvForgetLedger({ namespace, env, now: T0 })).toEqual({
      swept: [],
      done: true,
    });
    expect(
      broken.map(
        (_, tenant) => store.get(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}n${tenant}/`)?.metadata,
      ),
    ).toEqual(broken.map(() => ({ sweptAt: T0, every: CLEARED_SWEEP_FIRST_MS })));
  });

  it("lists every page of a ledger over more than one", async () => {
    const { namespace, store } = memoryKv();
    const prefix = `${KV_FORGET_LEDGER_ROOT}paged/`;
    store.set(`${CLEARED_PREFIX}${prefix}`, { value: "", metadata: undefined });
    for (let index = 0; index < 1_100; index += 1) {
      store.set(`${prefix}${String(index).padStart(4, "0")}:e-${index}`, {
        value: "",
        metadata: {},
      });
    }
    const removed: number[] = [];
    for (let sweeps = 0; sweeps < 10; sweeps += 1) {
      const { swept: each, done } = await sweepForgottenKvForgetLedger({
        namespace,
        env,
        now: T0 + 1 + sweeps,
      });
      removed.push(...each.map(({ removed: count }) => count));
      if (done) break;
    }
    // Two pages of its entries listed, then its landings and its marks, and its key written again.
    expect(removed[0]).toBe(250 - 1 - 4 - 1);
    expect(removed.reduce((total, count) => total + count, 0)).toBe(1_100);
    expect([...store.keys()].filter((name) => name.startsWith(prefix))).toEqual([]);
  });

  it("looks at as many ledgers as fit within what one invocation may do, and no more", async () => {
    const { namespace, store, operations } = memoryKv();
    // The first with a key to remove, so the operations reach the bound exactly.
    store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}a/`, { value: "", metadata: undefined });
    store.set(`${KV_FORGET_LEDGER_ROOT}a/1:e-1`, { value: "", metadata: {} });
    for (let tenant = 0; tenant < 80; tenant += 1) {
      store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}t${String(tenant).padStart(2, "0")}/`, {
        value: "",
        metadata: undefined,
      });
    }
    expect(await sweepForgottenKvForgetLedger({ namespace, env, now: T0 })).toEqual({
      swept: [{ tenant: "a", removed: 1 }],
      done: false,
    });
    expect(operations()).toBe(250);
    const looked = [...store.entries()].filter(
      ([name, { metadata }]) =>
        name.startsWith(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}t`) && metadata !== undefined,
    ).length;
    expect(looked).toBe(61);
  });

  it("records a tenant it could not sweep as failed, sweeps the others, and rejects with the first failure", async () => {
    const { namespace, store } = memoryKv();
    for (const tenant of ["a", "b"]) {
      store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}${tenant}/`, {
        value: "",
        metadata: undefined,
      });
      store.set(`${KV_FORGET_LEDGER_ROOT}${tenant}/1:e-1`, { value: "", metadata: {} });
    }
    const failing = {
      ...namespace,
      delete: async (name: string) => {
        if (name.startsWith(`${KV_FORGET_LEDGER_ROOT}a/`)) throw new Error("KV is down");
        return namespace.delete(name);
      },
    } as KVNamespace;
    const { registry, clears } = audited();
    await expect(
      sweepForgottenKvForgetLedger({ namespace: failing, registry, env, former: true, now: T0 }),
    ).rejects.toThrow("KV is down");
    expect(clears()).toEqual([
      { tenant: "a", operation: "clearForgetLedger", outcome: "failed", detail: null },
      {
        tenant: "b",
        operation: "clearForgetLedger",
        outcome: "ok",
        detail: { namedBy: "b", former: true },
      },
    ]);
    expect(store.has(`${KV_FORGET_LEDGER_ROOT}b/1:e-1`)).toBe(false);
  });
});

describe("the Worker's schedule and the forgotten tenants' KV forget ledgers", () => {
  it("sweeps every KV forget ledger the configuration names, once each, and logs a binding the Worker lacks", async () => {
    const tenant = `scheduled ${crypto.randomUUID()}`;
    const { prefix } = await clearedWithPutHeld(tenant);
    const metadata = (await sweepOf(env.FORGET_LEDGER, prefix)) as { sweptAt: number };
    // Due now.
    await env.FORGET_LEDGER.put(`${CLEARED_PREFIX}${prefix}`, "", {
      metadata: {
        sweptAt: metadata.sweptAt - CLEARED_SWEEP_FIRST_MS,
        every: CLEARED_SWEEP_FIRST_MS,
      },
    });
    logs.info.length = 0;
    logs.error.length = 0;
    const worker = createWorker({
      config: {
        storage: cloudflare({ binding: "LEDGER_STORE" }),
        runtime: {
          personalData: {
            forgetLedger: { store: kvForgetLedger({ binding: "FORGET_LEDGER" }) },
            formerForgetLedgers: [
              kvForgetLedger({ binding: "FORGET_LEDGER" }),
              kvForgetLedger({ binding: "GONE" }),
            ],
          },
        },
      },
      tenantOf: () => tenant,
      logger: recordingLogger,
    });
    await worker.scheduled?.(
      {} as ScheduledController,
      env as unknown as Cloudflare.Env,
      createExecutionContext(),
    );
    expect(await keysOf(env.FORGET_LEDGER, prefix)).toEqual([]);
    expect(logs.error).toEqual([["bounda worker has no such KV binding", { binding: "GONE" }]]);
    expect(
      logs.info.filter(
        ([message]) => message === "bounda worker swept the forgotten tenants' forget ledger keys",
      ),
    ).toEqual([
      [
        "bounda worker swept the forgotten tenants' forget ledger keys",
        expect.objectContaining({ binding: "FORGET_LEDGER", removed: 3, done: true }),
      ],
    ]);
    expect(
      logs.info.filter(
        ([message, fields]) =>
          message === "personal data accessed" &&
          (fields as { operation: string }).operation === "clearForgetLedger",
      ),
    ).toEqual([
      [
        "personal data accessed",
        expect.objectContaining({ detail: { namedBy: tenant, former: false } }),
      ],
    ]);
  });
});

describe("the Worker's schedule, its sweeps of forgotten tenants' KV forget ledgers told apart", () => {
  const workerOf = (personalData: object, logger = recordingLogger) =>
    createWorker({
      config: {
        storage: cloudflare({ binding: "LEDGER_STORE" }),
        runtime: { personalData },
      } as Parameters<typeof createWorker>[0]["config"],
      tenantOf: () => "acme",
      logger,
    });
  const run = (worker: ReturnType<typeof createWorker>, bindings: object) =>
    worker.scheduled?.(
      {} as ScheduledController,
      { ...env, ...bindings } as unknown as Cloudflare.Env,
      createExecutionContext(),
    );

  it("sweeps a ledger named only among formerForgetLedgers as a former one, and logs nothing when nothing was due", async () => {
    const { namespace, store } = memoryKv();
    store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}left/`, { value: "", metadata: undefined });
    store.set(`${KV_FORGET_LEDGER_ROOT}left/1:e-1`, { value: "", metadata: {} });
    logs.info.length = 0;
    const worker = workerOf({ formerForgetLedgers: [kvForgetLedger({ binding: "LEFT" })] });
    await run(worker, { LEFT: namespace });
    const cleared = logs.info.filter(
      ([message, fields]) =>
        message === "personal data accessed" &&
        (fields as { operation: string }).operation === "clearForgetLedger",
    );
    expect(cleared).toEqual([
      [
        "personal data accessed",
        expect.objectContaining({ detail: { namedBy: "left", former: true } }),
      ],
    ]);
    logs.info.length = 0;
    await run(worker, { LEFT: namespace });
    expect(logs.info).toEqual([]);
  });

  it("logs a ledger it could not sweep, sweeps the others, and rejects once all were tried", async () => {
    const { namespace, store } = memoryKv();
    store.set(`${CLEARED_PREFIX}${KV_FORGET_LEDGER_ROOT}other/`, {
      value: "",
      metadata: undefined,
    });
    store.set(`${KV_FORGET_LEDGER_ROOT}other/1:e-1`, { value: "", metadata: {} });
    const down = {
      ...namespace,
      list: () => Promise.reject(new Error("KV is down")),
    } as unknown as KVNamespace;
    logs.error.length = 0;
    const worker = workerOf({
      forgetLedger: { store: kvForgetLedger({ binding: "DOWN" }) },
      formerForgetLedgers: [kvForgetLedger({ binding: "OTHER" })],
    });
    await expect(run(worker, { DOWN: down, OTHER: namespace })).rejects.toThrow("KV is down");
    expect(logs.error).toEqual([
      [
        "bounda worker could not sweep a forget ledger's forgotten tenants",
        expect.objectContaining({ binding: "DOWN", errorName: "Error" }),
      ],
    ]);
    expect(store.has(`${KV_FORGET_LEDGER_ROOT}other/1:e-1`)).toBe(false);
  });
});

// KV in memory, every list consistent, counting the operations made.// KV in memory, every list consistent, counting the operations made.
function memoryKv() {
  const store = new Map<string, { value: string; metadata: unknown }>();
  let made = 0;
  const namespace = {
    get: async (name: string) => {
      made += 1;
      return store.get(name)?.value ?? null;
    },
    put: async (name: string, value: string, options?: KVNamespacePutOptions) => {
      made += 1;
      store.set(name, { value, metadata: options?.metadata });
    },
    delete: async (name: string) => {
      made += 1;
      store.delete(name);
    },
    list: async ({ prefix = "", limit = 1000, cursor }: KVNamespaceListOptions = {}) => {
      made += 1;
      const names = [...store.keys()].filter((name) => name.startsWith(prefix ?? "")).sort();
      const start = cursor === undefined || cursor === null ? 0 : Number(cursor);
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return {
        keys: page.map((name) => ({ name, metadata: store.get(name)?.metadata })),
        list_complete: complete,
        ...(complete ? {} : { cursor: String(start + limit) }),
      };
    },
  } as unknown as KVNamespace;
  return { namespace, store, operations: () => made };
}
