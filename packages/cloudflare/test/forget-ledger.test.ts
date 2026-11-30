import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type BoundaApp,
  ConfigurationError,
  createApp,
  FORGET_LEDGER_GRACE_MS,
  ForgetLedgerUnavailableError,
  type PersonalDataForgottenPayload,
  type Registry,
} from "@bounda-dev/core";
import { type Adapter, LANDED_PER_MS } from "@bounda-dev/core/adapter";
import { forgetLedgerContract } from "@bounda-dev/core/adapter/testing";
import {
  DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
  DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
  masterKey,
} from "@bounda-dev/core/config";
import { describe, expect, it, vi } from "vitest";
import { durableObjectAdapter } from "../src/adapter.ts";
import { configForObject } from "../src/bounda-object.ts";
import { connect } from "../src/client.ts";
import { cloudflare } from "../src/definition.ts";
import {
  createKvForgetLedger,
  expireKvForgetLedger,
  KV_FORGET_LEDGER_ROOT,
  KV_LIST_DELAY_MS,
  kvExpiryByTenant,
  kvForgetLedger,
  planKvForgetLedgerExpiry,
} from "../src/forget-ledger.ts";
import { kvTenantKeys } from "../src/tenant-keys.ts";
import { quietRegistry } from "./app.ts";
import { clock } from "./clock.ts";
import { logs, recordingLogger } from "./logs.ts";

let stores = 0;

// What every expiry is given to record what it does.
const audited = { registry: quietRegistry, env: {}, logger: recordingLogger };

describe("the forget ledger in Workers KV", () => {
  forgetLedgerContract({
    create: async () => {
      stores += 1;
      const store = stores;
      return async (tenant) =>
        createKvForgetLedger({
          namespace: env.FORGET_LEDGER,
          prefix: `contract-${store}/${tenant ?? ""}/`,
        });
    },
  });

  it("keeps each object's entries under its name, and shows them late", async () => {
    const ledgerOf = (tenant: string) =>
      kvForgetLedger({ binding: "FORGET_LEDGER" }).create({ env, tenant });
    const ada = await ledgerOf("named-ada");
    const bob = await ledgerOf("named-bob");
    const entry = {
      personId: "c-1",
      eventId: "e-1",
      forgottenAt: "2026-11-07T12:00:00.000Z",
      categories: ["marketing"],
      reason: "requested" as const,
      fingerprints: ["k-1"],
    };
    await ada.append([entry]);
    // Strictly: an entry without a restriction, redaction or disclosure reads back without the key.
    expect(await ada.read({ limit: 10 })).toStrictEqual([entry]);
    expect(await bob.read({ limit: 10 })).toEqual([]);
    expect(ada.visibilityDelayMs).toBe(KV_LIST_DELAY_MS);
  });

  it("fails the start of an object whose env lacks the binding, or binds something else", async () => {
    for (const LEDGER of [
      undefined,
      null,
      "a string",
      { list: () => undefined },
      { put: () => undefined },
    ]) {
      expect(() =>
        kvForgetLedger({ binding: "LEDGER" }).create({
          env: { ...env, LEDGER } as typeof env,
          tenant: "t",
        }),
      ).toThrow(
        new ConfigurationError(
          "runtime.personalData.forgetLedger.store names the KV binding LEDGER, which the Worker's env does not hold: add it under kv_namespaces in wrangler.jsonc",
        ),
      );
    }
  });
});

// A namespace that lists in pages as KV does, and counts the pages it listed.
// The keys of the entries and marks in `keys`, and those that index the entries by landing apart,
// in `landed`.
const countingNamespace = () => {
  const keys = new Map<string, unknown>();
  const landed = new Map<string, unknown>();
  const expirations = new Map<string, number | undefined>();
  const landedExpirations = new Map<string, number | undefined>();
  const deleted: string[] = [];
  let pages = 0;
  const indexes = (name: string): boolean => name.startsWith(`${KV_FORGET_LEDGER_ROOT}%landed/`);
  const namespace = {
    put: async (name: string, _value: string, options?: KVNamespacePutOptions) => {
      (indexes(name) ? landed : keys).set(name, options?.metadata ?? null);
      (indexes(name) ? landedExpirations : expirations).set(name, options?.expiration);
    },
    get: async () => null,
    delete: async (name: string) => {
      deleted.push(name);
      keys.delete(name);
      landed.delete(name);
      expirations.delete(name);
    },
    list: async ({ prefix, limit = 1_000, cursor }: KVNamespaceListOptions = {}) => {
      pages += 1;
      const names = [...keys.keys(), ...landed.keys()]
        .filter((name) => name.startsWith(prefix ?? ""))
        .sort();
      const start = typeof cursor === "string" ? Number(cursor) : 0;
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return {
        keys: page.map((name) => ({ name, metadata: keys.get(name) ?? landed.get(name) })),
        list_complete: complete,
        ...(complete ? {} : { cursor: String(start + limit) }),
        cacheStatus: null,
      };
    },
  } as unknown as KVNamespace;
  return {
    namespace,
    keys,
    landed,
    expirations,
    landedExpirations,
    deleted,
    pages: () => pages,
  };
};

// A time some seconds into the year, as a mark keeps it.
const secondAt = (seconds: number): string =>
  new Date(Date.UTC(2026, 0, 1) + seconds * 1_000).toISOString();

const minute = (index: number): string =>
  new Date(Date.UTC(2026, 10, 7) + index * 60_000).toISOString();

describe("the KV forget ledger's listing", () => {
  it("clears every entry and mark of its object over every page, listed before the first delete", async () => {
    const { namespace, keys, deleted, pages } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const other = createKvForgetLedger({ namespace, prefix: "q/" });
    const entries = Array.from({ length: 2_005 }, (_, index) => ({
      personId: `c-${index}`,
      eventId: `e-${String(index).padStart(4, "0")}`,
      forgottenAt: minute(index),
      categories: null,
      reason: "requested" as const,
    }));
    await ledger.append(entries);
    await other.append(entries.slice(0, 1));
    await ledger.raiseMark("restore:generation", { value: 4, raisedAt: secondAt(4) });
    await other.raiseMark("restore:generation", { value: 2, raisedAt: secondAt(2) });
    // KV deletes one key a call: a clear deletes a batch within what an invocation may make.
    const rounds: boolean[] = [];
    const listed = pages();
    // The appends of committed entries removed their intentions' keys.
    deleted.length = 0;
    for (let done = false; !done; ) {
      done = await ledger.clear();
      rounds.push(done);
    }
    // The entries, their landings and the mark, a batch a round, each round listing every page of
    // the three first.
    let left = [entries.length, entries.length, 1];
    let expectedPages = 0;
    const expectedRounds: boolean[] = [];
    while (left.some((count) => count > 0)) {
      expectedPages += left.reduce((sum, count) => sum + Math.max(1, Math.ceil(count / 1_000)), 0);
      let batch = 500;
      left = left.map((count) => {
        const taken = Math.min(count, batch);
        batch -= taken;
        return count - taken;
      });
      expectedRounds.push(left.every((count) => count === 0));
    }
    expect(rounds).toEqual(expectedRounds);
    expect(pages() - listed).toBe(expectedPages);
    expect(deleted).toHaveLength(2 * entries.length + 1);
    // A cursor that counts keys would skip a page if listing went on past deletes.
    expect([...keys.keys()].sort()).toEqual([
      `bounda/forget-ledger-marks/q/restore:generation/${Number.MAX_SAFE_INTEGER - 2}/${String(Date.parse(secondAt(2))).padStart(16, "0")}`,
      `q/${String(8_640_000_000_000_000 - Date.parse(minute(0)))}:e-0000`,
    ]);
  });

  it("raises its fence once the appends under way landed, refuses those after, and keeps it apart", async () => {
    const { namespace, keys } = countingNamespace();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...namespace,
      put: async (...args: Parameters<KVNamespace["put"]>) => {
        if (String(args[0]).startsWith("p/")) await held;
        return namespace.put(...args);
      },
    } as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: slow, prefix: "p/" });
    const entry = {
      personId: "c-1",
      eventId: "e-1",
      forgottenAt: minute(1),
      categories: null,
      reason: "requested" as const,
    };
    const appending = ledger.append([entry]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frozen = { state: "frozen", tenant: "acme", since: minute(2) } as const;
    let raised = false;
    const raising = ledger.fence.set(frozen).then((fence) => {
      raised = true;
      return fence;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(raised).toBe(false);
    await expect(ledger.append([{ ...entry, eventId: "e-2" }])).rejects.toMatchObject({
      code: "TENANT_FROZEN",
    });
    release();
    await appending;
    expect(await raising).toEqual(frozen);
    expect(keys.get("bounda/forget-ledger-fences/p/")).toBeNull();
    expect([...keys.keys()].filter((name) => name.startsWith("p/"))).toHaveLength(1);
    await expect(
      ledger.raiseMark("restore:generation", { value: 3, raisedAt: secondAt(3) }),
    ).rejects.toMatchObject({
      code: "TENANT_FROZEN",
    });
    // A clear leaves the fence, under its own prefix.
    expect(await ledger.clear()).toBe(true);
    expect(keys.has("bounda/forget-ledger-fences/p/")).toBe(true);
    expect(await ledger.fence.set({ state: "open" })).toEqual({ state: "open" });
    expect(keys.has("bounda/forget-ledger-fences/p/")).toBe(false);
    await ledger.append([{ ...entry, eventId: "e-3" }]);
  });

  it("waits for every append under way, refuses after another object's forgetting, and writes its fence again", async () => {
    const namespace = env.FORGET_LEDGER;
    const prefix = `fence-${crypto.randomUUID()}/`;
    const fenceKey = `bounda/forget-ledger-fences/${prefix}`;
    const gates = new Map<string, () => void>();
    const slow = {
      ...namespace,
      get: namespace.get.bind(namespace),
      delete: namespace.delete.bind(namespace),
      list: namespace.list.bind(namespace),
      put: async (...args: Parameters<KVNamespace["put"]>) => {
        const name = String(args[0]);
        if (name.startsWith(prefix)) {
          await new Promise<void>((resolve) => gates.set(name.split(":").at(-1) ?? name, resolve));
        }
        return namespace.put(...args);
      },
    } as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: slow, prefix });
    const entry = (eventId: string) => ({
      personId: "c-1",
      eventId,
      forgottenAt: minute(1),
      categories: null,
      reason: "requested" as const,
    });
    const until = async (done: () => Promise<boolean> | boolean) => {
      while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    const first = ledger.append([entry("e-1")]);
    const second = ledger.append([entry("e-2")]);
    await until(() => gates.size === 2);
    const frozen = { state: "frozen", tenant: "acme", since: minute(2) } as const;
    let raised = false;
    const raising = ledger.fence.set(frozen).then((fence) => {
      raised = true;
      return fence;
    });
    // Written, and waiting for the two appends under way.
    await until(async () => (await namespace.get(fenceKey)) !== null);
    gates.get("e-1")?.();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(raised).toBe(false);
    gates.get("e-2")?.();
    await second;
    expect(await raising).toEqual(frozen);
    // What it raised itself holds though KV does not show it yet.
    await namespace.delete(fenceKey);
    expect(await ledger.fence.read()).toEqual(frozen);
    // Another object forgets the tenant: its fence wins over the freeze this one raised.
    const forgotten = { state: "forgotten", tenant: "acme", since: minute(3) } as const;
    expect(await createKvForgetLedger({ namespace, prefix }).fence.set(forgotten)).toEqual(
      forgotten,
    );
    expect(await ledger.fence.read()).toEqual(forgotten);
    await expect(ledger.append([entry("e-3")])).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
    });
    // What KV holds is written again, though this object held the fence already.
    await namespace.delete(fenceKey);
    expect(await ledger.fence.set(forgotten)).toEqual(forgotten);
    expect(JSON.parse((await namespace.get(fenceKey)) ?? "null")).toEqual(forgotten);
  });

  it("lists every page when it reads from the first entry", async () => {
    const { namespace, pages } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const entries = Array.from({ length: 1_005 }, (_, index) => ({
      personId: `c-${index}`,
      eventId: `e-${String(index).padStart(4, "0")}`,
      forgottenAt: minute(index),
      categories: null,
      reason: "requested" as const,
    }));
    await ledger.append(entries);
    expect(await ledger.read({ limit: 2_000 })).toEqual(entries);
    expect(pages()).toBe(2);
  });

  it("stops listing at the first entry older than the one it reads after", async () => {
    const { namespace, pages } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const entries = Array.from({ length: 1_005 }, (_, index) => ({
      personId: `c-${index}`,
      eventId: `e-${String(index).padStart(4, "0")}`,
      forgottenAt: minute(index),
      categories: null,
      reason: "requested" as const,
    }));
    await ledger.append(entries);
    const after = entries[1_002] as (typeof entries)[number];
    expect(await ledger.read({ after, limit: 10 })).toEqual(entries.slice(1_003));
    expect(pages()).toBe(1);
  });

  it("expires each entry keepFor after its forgetting, and writes none already past it", async () => {
    const { namespace, keys, expirations, landedExpirations } = countingNamespace();
    const keepForMs = 3_600_000;
    const ledger = await kvForgetLedger({ binding: "LEDGER" }).create({
      env: { ...env, LEDGER: namespace } as typeof env,
      tenant: "t",
      keepForMs,
    });
    const now = Date.now();
    const at = (milliseconds: number): string => new Date(now + milliseconds).toISOString();
    await ledger.append([
      {
        personId: "c-1",
        eventId: "e-1",
        forgottenAt: at(-keepForMs - 1_000),
        categories: null,
        reason: "requested",
      },
      {
        personId: "c-2",
        eventId: "e-2",
        forgottenAt: at(-keepForMs + 30_000),
        categories: null,
        reason: "requested",
      },
      {
        personId: "c-3",
        eventId: "e-3",
        forgottenAt: at(0),
        categories: null,
        reason: "requested",
      },
    ]);
    expect(
      [...keys.values()].map((metadata) => (metadata as { personId: string }).personId),
    ).toEqual(["c-2", "c-3"]);
    const [soon, later] = [...expirations.values()] as [number, number];
    // KV expires a key a minute from now at the soonest.
    expect(soon).toBeGreaterThanOrEqual(Math.floor(now / 1000) + 60);
    expect(soon).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 60);
    expect(later).toBe(Math.ceil((Date.parse(at(0)) + keepForMs) / 1000));
    // Each entry's landing expires with it.
    expect([...landedExpirations.values()]).toEqual([soon, later]);
    const forever = countingNamespace();
    await createKvForgetLedger({ namespace: forever.namespace, prefix: "p/" }).append([
      {
        personId: "c-1",
        eventId: "e-1",
        forgottenAt: at(-keepForMs * 1_000),
        categories: null,
        reason: "requested",
      },
    ]);
    expect([...forever.expirations.values()]).toEqual([undefined]);
  });

  it("skips a key without the entry's metadata", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    keys.set("p/1:e-stray", null);
    keys.set("p/2:e-gone", undefined);
    expect(await ledger.read({ limit: 10 })).toEqual([]);
  });

  it("reads where the database stood only from a key that holds a position and a generation", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const kept = { personId: "c-1", forgottenAt: minute(0), reason: "requested" };
    keys.set("p/1:e-1", { ...kept, reached: { position: 4, generation: 2 } });
    keys.set("p/2:e-2", { ...kept, reached: null });
    keys.set("p/3:e-3", { ...kept, reached: "4" });
    keys.set("p/4:e-4", { ...kept, reached: { generation: 2 } });
    keys.set("p/5:e-5", { ...kept, reached: { position: 4, restores: 2 } });
    const read = await ledger.read({ limit: 10 });
    expect(read.map(({ eventId }) => eventId)).toEqual(["e-1", "e-2", "e-3", "e-4", "e-5"]);
    expect(read[0]).toHaveProperty("reached", { position: 4, generation: 2 });
    for (const entry of read.slice(1)) expect(entry).not.toHaveProperty("reached");
  });

  it("keeps the entry a record of a hand application applied in its metadata, spilled or not, and leaves out one it cannot read", async () => {
    const namespace = env.FORGET_LEDGER;
    const ledger = createKvForgetLedger({ namespace, prefix: "applied/" });
    const appliedAgain = { eventId: "e-0", forgottenAt: minute(-60) };
    const record = {
      personId: "c-1",
      categories: null,
      eventId: "r-1",
      forgottenAt: minute(0),
      reason: "requested" as const,
      appliedAgain,
    };
    const redacting = {
      ...record,
      eventId: "r-2",
      redaction: {
        events: [{ id: "e-9", aggregateType: "c", aggregateId: "c-1", type: "T", fields: ["a"] }],
      },
    };
    await ledger.append([record, redacting]);
    const { keys } = await namespace.list({ prefix: "applied/" });
    expect(keys.map(({ metadata }) => Reflect.get(Object(metadata), "appliedAgain"))).toEqual([
      appliedAgain,
      appliedAgain,
    ]);
    expect(await ledger.read({ limit: 10 })).toEqual([record, redacting]);
    expect(
      (await ledger.readLanded?.({ limit: 10 }))?.map(({ landed: _, ...entry }) => entry),
    ).toEqual([record, redacting]);

    const counting = countingNamespace();
    const unreadable = createKvForgetLedger({ namespace: counting.namespace, prefix: "p/" });
    const kept = { personId: "c-1", forgottenAt: minute(1), reason: "requested" };
    counting.keys.set("p/1:e-1", { ...kept, appliedAgain });
    counting.keys.set("p/2:e-2", { ...kept, appliedAgain: { eventId: 7, forgottenAt: minute(0) } });
    counting.keys.set("p/3:e-3", { ...kept, appliedAgain: "e-0" });
    expect((await unreadable.read({ limit: 10 })).map(({ eventId }) => eventId)).toEqual(["e-1"]);
    // Read by landing, alike, spilled or not.
    const landings = `${KV_FORGET_LEDGER_ROOT}%landed/p/`;
    const landing = (landed: number) =>
      `${landings}${String(Number.MAX_SAFE_INTEGER - landed).padStart(16, "0")}`;
    await counting.namespace.put(`${landing(1)}:e-1`, "", {
      metadata: { ...kept, appliedAgain, landed: 1 },
    });
    await counting.namespace.put(`${landing(2)}:e-2`, "", {
      metadata: { ...kept, appliedAgain: "e-0", landed: 2 },
    });
    await counting.namespace.put(`${landing(3)}:e-3`, JSON.stringify({ categories: null }), {
      metadata: { ...kept, inValue: true, appliedAgain: "e-0", landed: 3 },
    });
    expect((await unreadable.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-1",
    ]);
  });

  it("keeps an entry's categories and keys in its value when they do not fit KV's metadata", async () => {
    const namespace = env.FORGET_LEDGER;
    const ledger = createKvForgetLedger({ namespace, prefix: "overflow/" });
    const entry = (eventId: string, pad: string) => ({
      personId: "c-1",
      categories: ["marketing", "invoices"],
      eventId,
      forgottenAt: minute(0),
      reason: "requested" as const,
      fingerprints: ["k-1", pad],
    });
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const { eventId: _, ...unpadded } = entry("e-0", "");
    // Where an append lands now has as many digits as where it landed.
    const landed = Date.now() * LANDED_PER_MS;
    const pad = "x".repeat(1_024 - bytes({ ...unpadded, landed }));
    const many = Array.from({ length: 100 }, (_, index) => `category-${index}`);
    const { fingerprints: __, ...unkeyed } = entry("e-3", "k-2");
    await ledger.append([
      entry("e-1", pad),
      entry("e-2", `${pad}x`),
      { ...unkeyed, categories: many },
      { ...entry("e-4", "k-2"), categories: null },
    ]);
    const { keys } = await namespace.list({ prefix: "overflow/" });
    expect(
      keys.map(({ metadata }) => [bytes(metadata), Reflect.get(Object(metadata), "inValue")]),
    ).toEqual([
      [1_024, undefined],
      [
        bytes({
          personId: "c-1",
          forgottenAt: minute(0),
          reason: "requested",
          inValue: true,
          landed,
        }),
        true,
      ],
      [
        bytes({
          personId: "c-1",
          forgottenAt: minute(0),
          reason: "requested",
          inValue: true,
          landed,
        }),
        true,
      ],
      [expect.any(Number), undefined],
    ]);
    expect(JSON.parse((await namespace.get(keys[1]?.name ?? "")) ?? "")).toEqual({
      categories: ["marketing", "invoices"],
      fingerprints: ["k-1", `${pad}x`],
    });
    expect(await ledger.read({ limit: 10 })).toEqual([
      entry("e-1", pad),
      entry("e-2", `${pad}x`),
      { ...unkeyed, categories: many },
      { ...entry("e-4", "k-2"), categories: null },
    ]);
    expect(await ledger.read({ limit: 2 })).toEqual([entry("e-1", pad), entry("e-2", `${pad}x`)]);
  });

  it("leaves out an entry whose value no longer holds it, rather than read it as a whole", async () => {
    const { namespace, keys } = countingNamespace();
    const values = new Map([
      ["p/1:e-1", "not json"],
      ["p/2:e-2", JSON.stringify({ categories: [1] })],
      ["p/3:e-3", JSON.stringify("text")],
      ["p/5:e-5", JSON.stringify({ categories: null, fingerprints: [2] })],
      ["p/6:e-6", JSON.stringify({ categories: null, restriction: "restricted" })],
      ["p/7:e-7", JSON.stringify({ categories: null, restriction: null })],
      ["p/8:e-8", JSON.stringify({ categories: null, restriction: { payload: {} } })],
      ["p/9:e-9", JSON.stringify({ categories: null, restriction: { type: "T" } })],
      ["p/10:e-a", JSON.stringify({ categories: null, restriction: { type: "T", payload: null } })],
      ["p/11:e-b", JSON.stringify({ categories: null, restriction: { type: "T", payload: "p" } })],
      ["p/12:e-c", JSON.stringify({ categories: null, redaction: "redacted" })],
      ["p/13:e-d", JSON.stringify({ categories: null, redaction: null })],
      ["p/14:e-e", JSON.stringify({ categories: null, redaction: { events: "e-1" } })],
      ["p/15:e-f", JSON.stringify({ categories: null, redaction: {} })],
      ["p/16:e-g", JSON.stringify({ categories: null, disclosure: "disclosed" })],
      ["p/17:e-h", JSON.stringify({ categories: null, disclosure: null })],
      [
        "p/18:e-i",
        JSON.stringify({
          categories: null,
          disclosure: { port: "p", recipient: "R", kind: "processor", country: "DE" },
        }),
      ],
      [
        "p/19:e-j",
        JSON.stringify({
          categories: null,
          disclosure: { port: "p", recipient: "R", kind: "processor", country: 1, category: "c" },
        }),
      ],
      [
        "p/20:e-k",
        JSON.stringify({
          categories: null,
          disclosure: {
            port: "p",
            recipient: "R",
            kind: "processor",
            country: "US",
            transfer: { safeguard: "trust", article: "46", regime: "US" },
            category: "c",
          },
        }),
      ],
    ]);
    const reading = {
      ...namespace,
      get: async (name: string) => values.get(name) ?? null,
    } as unknown as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: reading, prefix: "p/" });
    for (const at of ["1:e-1", "2:e-2", "3:e-3", "4:e-4", "5:e-5", "6:e-6", "7:e-7"]) {
      keys.set(`p/${at}`, { personId: "c-1", forgottenAt: minute(0), inValue: true });
    }
    for (const at of [
      "8:e-8",
      "9:e-9",
      "10:e-a",
      "11:e-b",
      "12:e-c",
      "13:e-d",
      "14:e-e",
      "15:e-f",
      "16:e-g",
      "17:e-h",
      "18:e-i",
      "19:e-j",
      "20:e-k",
    ]) {
      keys.set(`p/${at}`, { personId: "c-1", forgottenAt: minute(0), inValue: true });
    }
    const read = await ledger.read({ limit: 20 });
    expect(read).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: "e-5",
        forgottenAt: minute(0),
        reason: "requested",
      },
    ]);
    expect(read[0]).not.toHaveProperty("disclosure");
  });

  it("clears in one call a ledger whose keys fill one batch exactly", async () => {
    const { namespace, keys, landed } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    // Each entry with its landing, and two values of a mark.
    await ledger.append(
      Array.from({ length: 249 }, (_, index) => ({
        personId: `c-${index}`,
        eventId: `e-${String(index).padStart(4, "0")}`,
        forgottenAt: minute(index),
        categories: null,
        reason: "requested" as const,
      })),
    );
    await ledger.raiseMark("restore:generation", { value: 1, raisedAt: secondAt(1) });
    await ledger.raiseMark("restore:generation", { value: 2, raisedAt: secondAt(2) });
    expect(await ledger.clear()).toBe(true);
    expect(keys.size + landed.size).toBe(0);
  });

  it("fills a page past an entry whose value is gone, so a short page means the ledger ends", async () => {
    const { namespace, keys } = countingNamespace();
    const values = new Map([
      ["p/1:e-1", JSON.stringify({ categories: ["a"] })],
      ["p/3:e-3", JSON.stringify({ categories: ["c"] })],
      ["p/4:e-4", JSON.stringify({ categories: ["d"] })],
    ]);
    const reading = {
      ...namespace,
      get: async (name: string) => values.get(name) ?? null,
    } as unknown as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: reading, prefix: "p/" });
    for (const [at, index] of [
      ["1:e-1", 4],
      ["2:e-2", 3],
      ["3:e-3", 2],
      ["4:e-4", 1],
    ] as const) {
      keys.set(`p/${at}`, { personId: "c-1", forgottenAt: minute(index), inValue: true });
    }
    // Never more than asked for, however many were left out.
    const more = createKvForgetLedger({ namespace: reading, prefix: "q/" });
    for (const index of [1, 2, 3, 4, 5, 6]) {
      keys.set(`q/${9 - index}:e-${index}`, {
        personId: "c-1",
        forgottenAt: minute(index),
        inValue: true,
      });
      if (index !== 1) values.set(`q/${9 - index}:e-${index}`, JSON.stringify({ categories: [] }));
    }
    expect((await more.read({ limit: 3 })).map(({ eventId }) => eventId)).toEqual([
      "e-2",
      "e-3",
      "e-4",
    ]);
    // e-2, whose value is gone, makes way for e-1.
    const page = await ledger.read({ limit: 3 });
    expect(page.map(({ eventId }) => eventId)).toEqual(["e-4", "e-3", "e-1"]);
    const [first] = page;
    if (first === undefined) throw new Error("nothing read");
    expect((await ledger.read({ limit: 1, after: first })).map(({ eventId }) => eventId)).toEqual([
      "e-3",
    ]);
  });

  it("reads a key written before entries kept their reason and keys as a request naming none", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    keys.set("p/1:e-1", { personId: "c-1", forgottenAt: minute(0) });
    keys.set("p/2:e-2", { personId: "c-2", forgottenAt: minute(0), reason: "retention" });
    const read = await ledger.read({ limit: 10 });
    expect(read).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: "e-1",
        forgottenAt: minute(0),
        reason: "requested",
      },
      {
        personId: "c-2",
        categories: null,
        eventId: "e-2",
        forgottenAt: minute(0),
        reason: "retention",
      },
    ]);
    expect(read[0]).not.toHaveProperty("fingerprints");
    expect(read[0]).not.toHaveProperty("disclosure");
  });

  it("reads a disclosure written before disclosures kept their transfer with the one its country and safeguard name", async () => {
    const { namespace, keys } = countingNamespace();
    const identity = { port: "customer.mailer", recipient: "Mailchimp", kind: "processor" };
    const values = new Map([
      [
        "p/1:e-1",
        JSON.stringify({
          categories: null,
          disclosure: {
            ...identity,
            country: "US",
            safeguard: "standard-contractual-clauses",
            category: "contact",
          },
        }),
      ],
      [
        "p/2:e-2",
        JSON.stringify({
          categories: null,
          disclosure: { ...identity, country: "FR", safeguard: null, category: "contact" },
        }),
      ],
    ]);
    const reading = {
      ...namespace,
      get: async (name: string) => values.get(name) ?? null,
    } as unknown as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: reading, prefix: "p/" });
    for (const at of values.keys()) {
      keys.set(at, { personId: "c-1", forgottenAt: minute(0), inValue: true });
    }
    const entry = {
      personId: "c-1",
      categories: null,
      forgottenAt: minute(0),
      reason: "requested",
    };
    expect(await ledger.read({ limit: 10 })).toEqual([
      {
        ...entry,
        eventId: "e-1",
        disclosure: {
          ...identity,
          country: "US",
          transfer: {
            safeguard: "standard-contractual-clauses",
            article: "46(2)(c)",
            regime: "US",
            partialAdequacy: null,
          },
          category: "contact",
        },
      },
      {
        ...entry,
        eventId: "e-2",
        disclosure: { ...identity, country: "FR", transfer: null, category: "contact" },
      },
    ]);
  });

  it("keeps an object's entries under its name", async () => {
    const { namespace, keys, landed } = countingNamespace();
    const ledger = await kvForgetLedger({ binding: "LEDGER" }).create({
      env: { ...env, LEDGER: namespace } as typeof env,
      tenant: "acme/eu",
    });
    await ledger.append([
      {
        personId: "c-1",
        eventId: "e-1",
        forgottenAt: minute(0),
        categories: null,
        reason: "retention",
        fingerprints: ["k-1"],
      },
      {
        personId: "c-2",
        eventId: "e-2",
        forgottenAt: minute(0),
        categories: null,
        reason: "requested",
      },
    ]);
    expect([...keys.keys()]).toEqual([
      `${KV_FORGET_LEDGER_ROOT}acme%2Feu/${8_640_000_000_000_000 - Date.parse(minute(0))}:e-1`,
      `${KV_FORGET_LEDGER_ROOT}acme%2Feu/${8_640_000_000_000_000 - Date.parse(minute(0))}:e-2`,
    ]);
    const landing = expect.any(Number);
    expect([...keys.values()]).toEqual([
      {
        personId: "c-1",
        forgottenAt: minute(0),
        reason: "retention",
        fingerprints: ["k-1"],
        landed: landing,
      },
      { personId: "c-2", forgottenAt: minute(0), reason: "requested", landed: landing },
    ]);
    // Each again under where it landed, beside every object's entries, with the same metadata.
    expect([...landed.keys()]).toEqual([
      expect.stringMatching(
        new RegExp(
          `^${KV_FORGET_LEDGER_ROOT}%landed/${KV_FORGET_LEDGER_ROOT}acme%2Feu/\\d{16}:e-1$`,
        ),
      ),
      expect.stringMatching(
        new RegExp(
          `^${KV_FORGET_LEDGER_ROOT}%landed/${KV_FORGET_LEDGER_ROOT}acme%2Feu/\\d{16}:e-2$`,
        ),
      ),
    ]);
    expect([...landed.values()]).toEqual([...keys.values()]);
  });
});

const keys = {
  keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
  tenantKeys: kvTenantKeys({ binding: "TENANT_KEYS" }),
};

const config = {
  storage: cloudflare(),
  runtime: {
    personalData: {
      ...keys,
      forgetLedger: { store: kvForgetLedger({ binding: "FORGET_LEDGER" }) },
    },
  },
};

// Workerd keeps no point-in-time history of an object's storage, so a backup is a copy of every
// table the app keeps, and restoring it puts their rows back.
const copyTables = (storage: DurableObjectStorage, restore: boolean): void => {
  const tables = storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bounda_%'",
    )
    .toArray()
    .map(({ name }) => name);
  for (const table of tables) {
    if (restore) {
      storage.sql.exec(`DELETE FROM "${table}"`);
      storage.sql.exec(`INSERT INTO "${table}" SELECT * FROM "backup_${table}"`);
    } else {
      storage.sql.exec(`CREATE TABLE "backup_${table}" AS SELECT * FROM "${table}"`);
    }
  }
};

describe("restoring a Durable Object's storage with a forget ledger", () => {
  it("forgets again at the next start whoever was forgotten after the copy was taken", async () => {
    const stub = env.LEDGER_STORE.get(env.LEDGER_STORE.idFromName("restored-tenant"));
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "bell" });
    await store.commands.placeOrder({ orderId: "o-2", total: 9, customer: "bob", note: "door" });
    // A copy of an object that ran its alarm, so the walk over what came before the marks is in it.
    await runInDurableObject(stub, (instance) => instance.alarm());
    await runInDurableObject(stub, (_instance, state) => copyTables(state.storage, false));
    await store.forget("ada");
    await runInDurableObject(stub, (instance) => instance.alarm());
    await runInDurableObject(stub, (_instance, state) => copyTables(state.storage, true));
    clock.advance(FORGET_LEDGER_GRACE_MS);

    // What the object's constructor runs when it starts again.
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const app = await createApp({
        registry: quietRegistry,
        config: configForObject(config, state.storage),
        env,
        tenant: "restored-tenant",
        clock,
      });
      try {
        const forgotten = (await app.events.read({ limit: 100 }))
          .filter((event) => event.type === "PersonalDataForgotten")
          .map((event) => (event.payload as PersonalDataForgottenPayload).reason);
        return {
          forgotten,
          ada: (await app.exportPersonalData("ada")).events[0]?.data,
          bob: (await app.exportPersonalData("bob")).events[0]?.data,
          lag: (await app.getLag()).forgetLedger,
          nextDueAt: (await app.nextDueAt())?.getTime(),
          now: clock.now().getTime(),
        };
      } finally {
        await app.stop();
      }
    });
    expect(outcome).toMatchObject({
      forgotten: ["requested"],
      ada: { note: null },
      bob: { note: "door" },
      lag: { reconciled: true },
    });
    expect(outcome.nextDueAt).toBe(outcome.now + KV_LIST_DELAY_MS);
  });
});

// KV as an object reset with puts under way leaves it: a put `held` names never answers the object
// that made it, and lands only when the test says, as KV may take a put whose caller is gone.
const holdingKv = (held: (name: string) => boolean) => {
  const waiting: (() => Promise<void>)[] = [];
  let holding = true;
  const namespace = {
    get: (name: string) => env.FORGET_LEDGER.get(name),
    list: (options?: KVNamespaceListOptions) => env.FORGET_LEDGER.list(options),
    delete: (name: string) => env.FORGET_LEDGER.delete(name),
    put: (...args: Parameters<KVNamespace["put"]>) => {
      if (!holding || !held(args[0])) return env.FORGET_LEDGER.put(...args);
      waiting.push(() => env.FORGET_LEDGER.put(...args));
      return new Promise<void>(() => undefined);
    },
  };
  return {
    namespace,
    // The object is gone: nothing more is held.
    reset: () => {
      holding = false;
    },
    land: async () => {
      for (const put of waiting.splice(0)) await put();
    },
    held: () => waiting.length,
  };
};

type ObjectApp = BoundaApp<typeof quietRegistry>;

// An entry's committed copy, under its time or where it landed; an intention's key ends `~<id>`.
const committedKey = (name: string): boolean => /\d:[^/]*$/.test(name);
const entryKey = (name: string): boolean => /\d[:~][^/]*$/.test(name);

describe("a KV put still under way when its object is reset by a restore", () => {
  const T0 = Date.UTC(2026, 10, 30);

  // The object before the reset forgets `ada` with its puts held, the copy taken before; then its
  // storage is restored, as `onNextSessionRestoreBookmark` and `ctx.abort()` do, and the next object
  // starts on it.
  const scenario = async ({
    tenant,
    held,
  }: {
    readonly tenant: string;
    readonly held: (name: string) => boolean;
  }) => {
    const stub = env.LEDGER_STORE.get(env.LEDGER_STORE.idFromName(tenant));
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "bell" });
    await store.commands.placeOrder({ orderId: "o-2", total: 9, customer: "bob", note: "door" });
    await runInDurableObject(stub, (instance) => instance.alarm());
    await runInDurableObject(stub, (_instance, state) => copyTables(state.storage, false));
    const kv = holdingKv(held);
    const configOf = (binding: string, storage: DurableObjectStorage) => ({
      ...configForObject(config, storage),
      runtime: {
        personalData: { ...keys, forgetLedger: { store: kvForgetLedger({ binding }) } },
      },
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(T0);
    const forgotten = await runInDurableObject(stub, async (_instance, objectState) => {
      const app = await createApp({
        registry: quietRegistry,
        config: configOf("HELD", objectState.storage),
        env: { ...env, HELD: kv.namespace } as typeof env,
        tenant,
        clock,
      });
      // Each call to the ledger held is given up after its timeout, as the clock moves.
      const forgetting = app.forget("ada").then(
        () => "forgotten",
        () => "refused",
      );
      for (let waits = 0; waits < 10 && kv.held() === 0; waits += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      for (let waits = 0; waits < 4; waits += 1) {
        clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const outcome = await forgetting;
      kv.reset();
      copyTables(objectState.storage, true);
      return outcome;
    }).catch((error: unknown) => {
      now.mockRestore();
      throw error;
    });
    // The next object, on the restored storage, with KV as every other object reaches it.
    const next = async <T>(work: (app: ObjectApp) => Promise<T>) =>
      runInDurableObject(stub, async (_instance, objectState) => {
        const app = await createApp({
          registry: quietRegistry,
          config: configOf("FORGET_LEDGER", objectState.storage),
          env,
          tenant,
          clock,
        });
        try {
          return await work(app);
        } finally {
          await app.stop();
        }
      });
    const noteOf = async (app: ObjectApp, person: string) =>
      (
        (await app.exportPersonalData(person)).events[0]?.data as
          | { note: string | null }
          | undefined
      )?.note;
    // Whether an entry of the ledger names the person, under where it landed, among the keys `kept`.
    const ledgerNames = async (
      person: string,
      kept: (name: string) => boolean = entryKey,
    ): Promise<boolean> =>
      (
        await env.FORGET_LEDGER.list<{ personId: string }>({
          prefix: `${KV_FORGET_LEDGER_ROOT}%landed/${KV_FORGET_LEDGER_ROOT}${tenant}/`,
        })
      ).keys.some(({ name, metadata }) => kept(name) && metadata?.personId === person);
    return { kv, next, noteOf, ledgerNames, now, forgotten };
  };

  it("applies a forgetting whose committed copy was still under way, from the intention KV took before the commit, however late the copy lands", async () => {
    const { kv, next, noteOf, ledgerNames, now, forgotten } = await scenario({
      tenant: `reset-strict-${crypto.randomUUID()}`,
      held: committedKey,
    });
    try {
      expect({ forgotten, held: kv.held() > 0 }).toEqual({ forgotten: "forgotten", held: true });
      const outcome = await next(async (app) => {
        now.mockReturnValue(T0 + 2 * KV_LIST_DELAY_MS);
        await app.forget("bob");
        clock.advance(KV_LIST_DELAY_MS + 1);
        await app.runUntilIdle();
        // The restore the marks tell is found a minute after the start, and the store read from the
        // first again on the round after: by then the intention alone forgot ada.
        clock.advance(DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS + KV_LIST_DELAY_MS);
        await app.runUntilIdle();
        const before = await noteOf(app, "ada");
        // The copy lands only now, below where the database has read.
        await kv.land();
        clock.advance(DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS + KV_LIST_DELAY_MS);
        await app.runUntilIdle();
        return {
          before,
          ada: await noteOf(app, "ada"),
          bob: await noteOf(app, "bob"),
          landed: await ledgerNames("ada", committedKey),
          forgotten: (await app.events.read({ limit: 100 })).filter(
            (event) => event.type === "PersonalDataForgotten",
          ).length,
        };
      });
      // Each forgotten once: the copy landed late adds nothing to what its intention applied.
      expect(outcome).toEqual({ before: null, ada: null, bob: null, landed: true, forgotten: 2 });
    } finally {
      now.mockRestore();
    }
  });

  it("applies, as asked, a forgetting refused for its writes still under way, once they land before the database read past them", async () => {
    const { kv, next, noteOf, now, forgotten } = await scenario({
      tenant: `reset-landed-${crypto.randomUUID()}`,
      held: entryKey,
    });
    try {
      // KV did not take the intention in time: nobody was forgotten, and the call says so.
      expect({ forgotten, held: kv.held() > 0 }).toEqual({ forgotten: "refused", held: true });
      const outcome = await next(async (app) => {
        const before = await noteOf(app, "ada");
        await kv.land();
        clock.advance(KV_LIST_DELAY_MS + 1);
        await app.runUntilIdle();
        return { before, after: await noteOf(app, "ada") };
      });
      expect(outcome).toEqual({ before: "bell", after: null });
    } finally {
      now.mockRestore();
    }
  });

  it("leaves a forgetting refused for its writes still under way, which land only after the database read past where they land, as one the ledger never took", async () => {
    const { kv, next, noteOf, ledgerNames, now, forgotten } = await scenario({
      tenant: `reset-unread-${crypto.randomUUID()}`,
      held: entryKey,
    });
    try {
      // KV did not take the intention in time: nobody was forgotten, and the call says so.
      expect({ forgotten, held: kv.held() > 0 }).toEqual({ forgotten: "refused", held: true });
      const outcome = await next(async (app) => {
        now.mockReturnValue(T0 + 2 * KV_LIST_DELAY_MS);
        await app.forget("bob");
        clock.advance(KV_LIST_DELAY_MS + 1);
        await app.runUntilIdle();
        // The restore the marks tell is found a minute after the start, and the store read from the
        // first again on the round after.
        clock.advance(DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS + KV_LIST_DELAY_MS);
        await app.runUntilIdle();
        await kv.land();
        clock.advance(DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS + KV_LIST_DELAY_MS);
        await app.runUntilIdle();
        return {
          ada: await noteOf(app, "ada"),
          bob: await noteOf(app, "bob"),
          held: await ledgerNames("ada"),
        };
      });
      // The ledger holds the forgetting, below where the database reads from.
      expect(outcome).toEqual({ ada: "bell", bob: null, held: true });
    } finally {
      now.mockRestore();
    }
  });
});

describe("expiring a KV forget ledger", () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 10, 9);
  const at = (daysAgo: number) => ({
    personId: "c-1",
    forgottenAt: new Date(NOW - daysAgo * DAY).toISOString(),
  });

  it("plans an expiration for every entry kept for good or longer than keepFor, and the removal of those past it", () => {
    // A second short of keepFor: KV expires a key a minute from now at the soonest.
    const soonest = { ...at(0), forgottenAt: new Date(NOW - 35 * DAY + 1_000).toISOString() };
    expect(
      planKvForgetLedgerExpiry({
        keys: [
          { name: "kept", metadata: at(1) },
          { name: "past", metadata: at(36) },
          { name: "just-past", metadata: at(35) },
          { name: "longer", metadata: at(2), expiration: NOW / 1000 + 100 * 86_400 },
          { name: "sooner", metadata: at(2), expiration: NOW / 1000 + 86_400 },
          { name: "due", metadata: at(2), expiration: (NOW + 33 * DAY) / 1000 },
          { name: "soonest", metadata: soonest },
          { name: "valued", metadata: { ...at(1), inValue: true } },
          { name: "stray" },
          { name: "empty", metadata: null },
          { name: "unreadable", metadata: { forgottenAt: "not a time" } },
          { name: "untimed", metadata: { forgottenAt: 3 } },
          { name: "text", metadata: "kept" },
        ],
        keepForMs: 35 * DAY,
        now: NOW,
      }),
    ).toEqual({
      expire: [
        { key: "kept", value: "", expiration: (NOW + 34 * DAY) / 1000, metadata: at(1) },
        { key: "longer", value: "", expiration: (NOW + 33 * DAY) / 1000, metadata: at(2) },
        {
          key: "soonest",
          value: "",
          expiration: NOW / 1000 + 60,
          metadata: soonest,
        },
        {
          key: "valued",
          value: null,
          expiration: (NOW + 34 * DAY) / 1000,
          metadata: { ...at(1), inValue: true },
        },
      ],
      remove: ["past", "just-past"],
    });
  });

  it("writes the plan to the namespace, every object's entries and nothing else", async () => {
    const namespace = env.FORGET_LEDGER;
    const now = Date.now();
    const written = (daysAgo: number) => ({
      personId: "c-1",
      forgottenAt: new Date(now - daysAgo * DAY).toISOString(),
      reason: "requested",
    });
    await namespace.put(`${KV_FORGET_LEDGER_ROOT}expire-a/1:e-1`, "", { metadata: written(1) });
    await namespace.put(`${KV_FORGET_LEDGER_ROOT}expire-b/2:e-2`, "", { metadata: written(40) });
    await namespace.put("expire-elsewhere", "kept", { metadata: written(1) });
    const valued = `${KV_FORGET_LEDGER_ROOT}expire-c/3:e-3`;
    const held = JSON.stringify({ categories: null, fingerprints: ["k-1"] });
    await namespace.put(valued, held, { metadata: { ...written(1), inValue: true } });
    const recorded: { tenant: string; access: unknown }[] = [];
    const expiry = await expireKvForgetLedger({
      ...audited,
      registry: {
        ...quietRegistry,
        audit: {
          onPersonalDataAccess: ({ tenant, access }: { tenant: string; access: unknown }) => {
            recorded.push({ tenant, access });
          },
          onHostRejection: () => undefined,
        },
      } as unknown as Registry,
      namespace,
      keepForMs: 35 * DAY,
      now,
      actor: "ops-1",
    });
    expect(await namespace.get(valued)).toBe(held);
    expect(expiry.expire.map(({ key }) => key)).toContain(`${KV_FORGET_LEDGER_ROOT}expire-a/1:e-1`);
    expect(expiry.remove).toContain(`${KV_FORGET_LEDGER_ROOT}expire-b/2:e-2`);
    const listed = await namespace.list({ prefix: KV_FORGET_LEDGER_ROOT });
    expect(listed.keys.find(({ name }) => name.endsWith("expire-a/1:e-1"))).toMatchObject({
      expiration: Math.ceil((now + 34 * DAY) / 1000),
      metadata: written(1),
    });
    expect(listed.keys.some(({ name }) => name.endsWith("expire-b/2:e-2"))).toBe(false);
    // A key whose value holds the entry is written again with it, and expires all the same.
    expect(listed.keys.find(({ name }) => name === valued)?.expiration).toBe(
      Math.ceil((now + 34 * DAY) / 1000),
    );
    // Recorded tenant by tenant, as whoever ran it, naming no one.
    expect(
      recorded
        .filter(({ tenant }) => tenant.startsWith("expire-"))
        .map(({ tenant, access }) => [tenant, access]),
    ).toEqual(
      ["expire-a", "expire-b", "expire-c"].map((tenant) => [
        tenant,
        expect.objectContaining({
          operation: "expireForgetLedger",
          actor: "ops-1",
          persons: [],
          personCount: 0,
          outcome: "ok",
          detail:
            tenant === "expire-b"
              ? { entries: 0, expiresFrom: null, expiresUntil: null, removed: 1 }
              : {
                  entries: 1,
                  expiresFrom: new Date(Math.ceil((now + 34 * DAY) / 1000) * 1000).toISOString(),
                  expiresUntil: new Date(Math.ceil((now + 34 * DAY) / 1000) * 1000).toISOString(),
                  removed: 0,
                },
        }),
      ]),
    );
    expect((await namespace.list({ prefix: "expire-elsewhere" })).keys).toEqual([
      { name: "expire-elsewhere", metadata: written(1) },
    ]);
    expect(
      await expireKvForgetLedger({ ...audited, namespace, keepForMs: 35 * DAY }),
    ).toMatchObject({
      remove: [],
    });
  });

  it("leaves alone a key whose value held its keys once it is gone", async () => {
    const { namespace, keys, expirations } = countingNamespace();
    const gone = `${KV_FORGET_LEDGER_ROOT}t/1:e-1`;
    keys.set(gone, { ...at(1), inValue: true });
    const reading = { ...namespace, get: async () => null } as unknown as KVNamespace;
    const expiry = await expireKvForgetLedger({
      ...audited,
      namespace: reading,
      keepForMs: 35 * DAY,
      now: NOW,
    });
    expect(expiry.expire.map(({ key }) => key)).toEqual([gone]);
    expect(expirations.get(gone)).toBeUndefined();
  });

  it("lists every page of a namespace with more keys than a page", async () => {
    const { namespace, keys, pages } = countingNamespace();
    for (let index = 0; index < 1_001; index += 1) {
      keys.set(`${KV_FORGET_LEDGER_ROOT}t/${index}:e-${index}`, at(0));
    }
    const expiry = await expireKvForgetLedger({ ...audited, namespace, keepForMs: DAY, now: NOW });
    expect(expiry.expire).toHaveLength(1_001);
    expect(pages()).toBe(2);
  });

  it("counts each tenant's entries once, though each has a second key under where it landed", () => {
    expect(
      kvExpiryByTenant({
        expire: [
          { key: `${KV_FORGET_LEDGER_ROOT}b%2Fc/1:e-1`, value: "", expiration: 300, metadata: {} },
          {
            key: `${KV_FORGET_LEDGER_ROOT}%landed/b%2Fc/1:e-1`,
            value: "",
            expiration: 300,
            metadata: {},
          },
          { key: `${KV_FORGET_LEDGER_ROOT}b%2Fc/2:e-2`, value: "", expiration: 100, metadata: {} },
          { key: `${KV_FORGET_LEDGER_ROOT}a/3:e-3`, value: "", expiration: 200, metadata: {} },
        ],
        remove: [`${KV_FORGET_LEDGER_ROOT}a/4:e-4`, `${KV_FORGET_LEDGER_ROOT}%landed/a/4:e-4`],
      }),
    ).toEqual([
      {
        tenant: "a",
        entries: 1,
        expiresFrom: new Date(200_000).toISOString(),
        expiresUntil: new Date(200_000).toISOString(),
        removed: 1,
      },
      {
        tenant: "b/c",
        entries: 2,
        expiresFrom: new Date(100_000).toISOString(),
        expiresUntil: new Date(300_000).toISOString(),
        removed: 0,
      },
    ]);
    expect(kvExpiryByTenant({ expire: [], remove: [] })).toEqual([]);
    // A key whose tenant does not decode is no ledger's, and more expirations than a call takes
    // arguments are counted all the same.
    const many = Array.from({ length: 200_000 }, (_, index) => ({
      key: `${KV_FORGET_LEDGER_ROOT}m/${index}:e-${index}`,
      value: "",
      expiration: 1_000 + index,
      metadata: {},
    }));
    expect(
      kvExpiryByTenant({ expire: many, remove: [`${KV_FORGET_LEDGER_ROOT}%E0/1:e-1`] }),
    ).toEqual([
      {
        tenant: "m",
        entries: 200_000,
        expiresFrom: new Date(1_000_000).toISOString(),
        expiresUntil: new Date((1_000 + 199_999) * 1000).toISOString(),
        removed: 0,
      },
    ]);
  });

  it("records a write that failed as failed, with what it was giving each tenant, and rejects with it", async () => {
    const { namespace, keys } = countingNamespace();
    keys.set(`${KV_FORGET_LEDGER_ROOT}t/1:e-1`, at(1));
    const down = new Error("KV is down");
    const failing = { ...namespace, put: () => Promise.reject(down) } as unknown as KVNamespace;
    logs.info.length = 0;
    await expect(
      expireKvForgetLedger({ ...audited, namespace: failing, keepForMs: 35 * DAY, now: NOW }),
    ).rejects.toBe(down);
    expect(
      logs.info.flatMap(([message, fields]) =>
        message === "personal data accessed" ? [fields] : [],
      ),
    ).toEqual([
      expect.objectContaining({
        operation: "expireForgetLedger",
        actor: null,
        outcome: "failed",
        errorName: "Error",
        detail: expect.objectContaining({ entries: 1, removed: 0 }),
      }),
    ]);
  });

  it("rejects with the write's error, not the hook's, when both fail", async () => {
    const { namespace, keys } = countingNamespace();
    keys.set(`${KV_FORGET_LEDGER_ROOT}t/1:e-1`, at(1));
    const down = new Error("KV is down");
    const failing = { ...namespace, put: () => Promise.reject(down) } as unknown as KVNamespace;
    const registry = {
      ...quietRegistry,
      audit: {
        onPersonalDataAccess: () => {
          throw new Error("sink down");
        },
        onHostRejection: () => undefined,
      },
    } as unknown as Registry;
    await expect(
      expireKvForgetLedger({
        ...audited,
        registry,
        namespace: failing,
        keepForMs: 35 * DAY,
        now: NOW,
      }),
    ).rejects.toBe(down);
  });

  it("rejects with what the hook throws once every tenant's record is tried, and refuses a registry without it", async () => {
    const { namespace, keys } = countingNamespace();
    keys.set(`${KV_FORGET_LEDGER_ROOT}t/1:e-1`, at(1));
    keys.set(`${KV_FORGET_LEDGER_ROOT}u/1:e-2`, at(1));
    const tried: string[] = [];
    const sink = new Error("sink down");
    const registry = {
      ...quietRegistry,
      audit: {
        onPersonalDataAccess: ({ tenant }: { tenant: string }) => {
          tried.push(tenant);
          throw sink;
        },
        onHostRejection: () => undefined,
      },
    } as unknown as Registry;
    await expect(
      expireKvForgetLedger({ ...audited, registry, namespace, keepForMs: 35 * DAY, now: NOW }),
    ).rejects.toBe(sink);
    expect(tried).toEqual(["t", "u"]);
    await expect(
      expireKvForgetLedger({
        ...audited,
        registry: { ...quietRegistry, audit: {} } as unknown as Registry,
        namespace,
        keepForMs: 35 * DAY,
      }),
    ).rejects.toThrow("app/audit.ts does not export onPersonalDataAccess");
  });
});

describe("a Durable Object's forgetting and the KV ledger", () => {
  it("records each entry it gives KV, which erases it keepFor later on its own, as it writes it", async () => {
    const tenant = `expiring-${Date.now()}`;
    const stub = env.EXPIRING_LEDGER_STORE.get(env.EXPIRING_LEDGER_STORE.idFromName(tenant));
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "bell" });
    logs.info.length = 0;
    await store.as("dpo-1").forget("ada");
    const listed = await env.FORGET_LEDGER.list<{ forgottenAt: string }>({
      prefix: `${KV_FORGET_LEDGER_ROOT}${tenant}/`,
    });
    const [written] = listed.keys;
    if (written?.metadata === undefined) throw new Error("no entry");
    const expiresAt = new Date(Date.parse(written.metadata.forgottenAt) + 400 * 86_400_000);
    // KV expires the key on its own, as the record says.
    expect(written.expiration).toBe(Math.ceil(expiresAt.getTime() / 1000));
    expect(
      logs.info.flatMap(([message, fields]) =>
        message === "personal data accessed" &&
        (fields as { operation: string }).operation === "expireForgetLedger"
          ? [fields]
          : [],
      ),
    ).toEqual(
      // The intention, written first, then its committed copy, which removes it.
      ["intention", "committed"].map(() =>
        expect.objectContaining({
          actor: null,
          persons: [],
          personCount: 0,
          outcome: "ok",
          detail: {
            entries: 1,
            expiresFrom: expiresAt.toISOString(),
            expiresUntil: expiresAt.toISOString(),
            removed: 0,
          },
        }),
      ),
    );
  });

  it("records the intention in KV before it commits, and the next start commits one whose commit never happened", async () => {
    const stub = env.LEDGER_STORE.get(env.LEDGER_STORE.idFromName("intended-tenant"));
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "bell" });
    const intention = await runInDurableObject(stub, async (_instance, state) => {
      const opened = durableObjectAdapter({ storage: state.storage, options: {} });
      const evicted: Adapter = {
        ...opened,
        createStorage: async () => {
          const storage = await opened.createStorage();
          return {
            ...storage,
            transact: () => Promise.reject(new Error("the object was evicted")),
          };
        },
      };
      const app = await createApp({
        registry: quietRegistry,
        config: { ...configForObject(config, state.storage), storage: evicted },
        env,
        tenant: "intended-tenant",
        clock,
      });
      try {
        await expect(app.forget("ada")).rejects.toThrow("the object was evicted");
      } finally {
        await app.stop();
      }
      const ledger = await kvForgetLedger({ binding: "FORGET_LEDGER" }).create({
        env,
        tenant: "intended-tenant",
      });
      const [entry] = await ledger.read({ limit: 10 });
      return entry;
    });
    expect(intention).toMatchObject({
      personId: "ada",
      reason: "requested",
      fingerprints: [expect.any(String)],
    });
    clock.advance(FORGET_LEDGER_GRACE_MS);
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const app = await createApp({
        registry: quietRegistry,
        config: configForObject(config, state.storage),
        env,
        tenant: "intended-tenant",
        clock,
      });
      try {
        return {
          forgotten: (await app.events.read({ limit: 100 }))
            .filter((event) => event.type === "PersonalDataForgotten")
            .map((event) => event.id),
          ada: (await app.exportPersonalData("ada")).events[0]?.data,
        };
      } finally {
        await app.stop();
      }
    });
    expect(outcome).toEqual({
      forgotten: [intention?.eventId],
      ada: expect.objectContaining({ note: null }),
    });
  });

  it("refuses to start an object whose app declares personal data without a forget ledger in KV or a keeper", async () => {
    const stub = env.BARE.get(env.BARE.newUniqueId());
    const refused = await runInDurableObject(stub, async (_instance, state) =>
      createApp({
        registry: quietRegistry,
        config: configForObject(
          { storage: cloudflare(), runtime: { personalData: keys } },
          state.storage,
        ),
        env,
        clock,
      }).then(
        async (app) => {
          await app.stop();
          return null;
        },
        (error: unknown) => ({
          configuration: error instanceof ConfigurationError,
          message: (error as Error).message,
        }),
      ),
    );
    expect(refused).toEqual({
      configuration: true,
      message: expect.stringContaining("so runtime.personalData.forgetLedger is required"),
    });
  });

  it("forgets nobody while KV does not take the intention", async () => {
    const stub = env.LEDGER_STORE.get(env.LEDGER_STORE.idFromName("strict-tenant"));
    const store = connect<typeof quietRegistry>(stub);
    await store.commands.placeOrder({ orderId: "o-1", total: 7, customer: "ada", note: "bell" });
    const refusal = await runInDurableObject(stub, async (_instance, state) => {
      const down = {
        list: (options?: KVNamespaceListOptions) => env.FORGET_LEDGER.list(options),
        put: () => Promise.reject(new Error("KV is down")),
      };
      const app = await createApp({
        registry: quietRegistry,
        config: {
          ...configForObject(config, state.storage),
          runtime: {
            personalData: {
              ...keys,
              forgetLedger: { store: kvForgetLedger({ binding: "DOWN" }) },
            },
          },
        },
        env: { ...env, DOWN: down } as typeof env,
        tenant: "strict-tenant",
        clock,
      });
      try {
        const error = await app.forget("ada").catch((thrown: unknown) => thrown);
        return {
          unavailable: error instanceof ForgetLedgerUnavailableError,
          code: (error as { code?: string }).code,
          ada: (await app.exportPersonalData("ada")).events[0]?.data,
        };
      } finally {
        await app.stop();
      }
    });
    expect(refusal).toEqual({
      unavailable: true,
      code: "FORGET_LEDGER_UNAVAILABLE",
      ada: expect.objectContaining({ note: "bell" }),
    });
  });
});

describe("the KV forget ledger's writes of one entry", () => {
  const committed = {
    personId: "c-1",
    eventId: "e-1",
    forgottenAt: minute(1),
    categories: null,
    reason: "requested" as const,
  };
  const intention = { ...committed, committed: false as const };

  it("never lets an intention land over its committed copy, though KV shows neither where it writes", async () => {
    // A namespace whose reads show nothing written, as another location's may for a while.
    const { namespace, keys } = countingNamespace();
    const copied = createKvForgetLedger({ namespace, prefix: "p/" });
    const intended = createKvForgetLedger({ namespace, prefix: "p/" });
    await copied.append([committed]);
    await intended.append([intention]);
    expect(await copied.read({ limit: 10 })).toEqual([committed]);
    await Promise.all([intended.append([intention]), copied.append([committed])]);
    expect(await intended.read({ limit: 10 })).toEqual([committed]);
    expect([...keys.keys()].filter((name) => name.endsWith(":e-1"))).toHaveLength(1);
  });

  it("reads an intention until its committed copy lands, which removes it", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.append([intention]);
    expect(await ledger.read({ limit: 10 })).toEqual([intention]);
    expect([...keys.keys()]).toEqual([expect.stringMatching(/^p\/\d+~e-1$/)]);
    // Its key alone says it is an intention.
    expect([...keys.values()]).toEqual([expect.not.objectContaining({ committed: false })]);
    await ledger.append([committed]);
    expect(await ledger.read({ limit: 10 })).toEqual([committed]);
    expect([...keys.keys()]).toEqual([expect.stringMatching(/^p\/\d+:e-1$/)]);
  });

  it("reads committed an intention written where the committed copy went before, as a ledger did", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.append([intention]);
    const [name = ""] = [...keys.keys()];
    keys.set(name.replace("~", ":"), {
      personId: "c-1",
      forgottenAt: minute(1),
      reason: "requested",
      committed: false,
    });
    keys.delete(name);
    expect(await ledger.read({ limit: 10 })).toEqual([intention]);
    await ledger.append([committed]);
    expect(await ledger.read({ limit: 10 })).toEqual([committed]);
  });

  it("removes, behind the fence, an intention whose put landed after its committed copy removed it", async () => {
    const { namespace, keys } = countingNamespace();
    // A put given up for the ledger's timeout goes on, and lands late.
    const held: (() => Promise<void>)[] = [];
    const late = {
      ...namespace,
      put: (name: string, value: string, options?: KVNamespacePutOptions) => {
        if (!name.includes("~")) return namespace.put(name, value, options);
        held.push(() => namespace.put(name, value, options));
        return Promise.resolve();
      },
    } as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: late, prefix: "p/" });
    await ledger.append([intention]);
    await ledger.append([committed]);
    for (const land of held) await land();
    const names = () => [...keys.keys()].filter((name) => name.startsWith("p/")).sort();
    expect(names()).toEqual([expect.stringMatching(/:e-1$/), expect.stringMatching(/~e-1$/)]);
    await ledger.fence.set({ state: "frozen", tenant: "acme", since: minute(2) });
    expect(await ledger.read({ limit: 10 })).toEqual([committed]);
    expect(names()).toHaveLength(2);
    await ledger.fence.set({ state: "open" });
    expect(await ledger.read({ limit: 10 })).toEqual([committed]);
    expect(names()).toEqual([expect.stringMatching(/:e-1$/)]);
  });

  it("keeps an intention without a committed copy, and a disclosure, which has none", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.append([intention]);
    expect(await ledger.read({ limit: 10 })).toEqual([intention]);
    expect([...keys.keys()]).toEqual([expect.stringMatching(/~e-1$/)]);
  });

  it("never lowers a mark, whatever a raise read, and keeps each value with each time it was raised", async () => {
    const { namespace } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const elsewhere = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.raiseMark("restore:generation", { value: 3, raisedAt: secondAt(1) });
    await ledger.raiseMark("restore:generation", { value: 30, raisedAt: secondAt(2) });
    // Raised from a reading that lags, as another location's may, and the same value again.
    await elsewhere.raiseMark("restore:generation", { value: 7, raisedAt: secondAt(3) });
    await elsewhere.raiseMark("restore:generation", { value: 30, raisedAt: secondAt(4) });
    const raised = [
      { value: 30, raisedAt: secondAt(2) },
      { value: 30, raisedAt: secondAt(4) },
      { value: 7, raisedAt: secondAt(3) },
      { value: 3, raisedAt: secondAt(1) },
    ];
    expect(await ledger.readMark("restore:generation")).toEqual(raised);
    expect(await elsewhere.readMark("restore:generation")).toEqual(raised);
    expect(await ledger.readMark("restore:count")).toEqual([]);
  });

  it("reads a value raised before marks kept the time as raised at the epoch", async () => {
    const { namespace, keys } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    keys.set(
      `bounda/forget-ledger-marks/p/restore:generation/${Number.MAX_SAFE_INTEGER - 5}`,
      null,
    );
    keys.set("bounda/forget-ledger-marks/p/restore:generation/not-a-value", null);
    expect(await ledger.readMark("restore:generation")).toEqual([
      { value: 5, raisedAt: "1970-01-01T00:00:00.000Z" },
    ]);
  });

  it("leaves an intention written where the committed copy went before, with one of its own", async () => {
    const { namespace, keys, deleted } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.append([intention]);
    const [name = ""] = [...keys.keys()];
    keys.set(name.replace("~", ":"), { ...(keys.get(name) as object), committed: false });
    deleted.length = 0;
    expect(await ledger.read({ limit: 10 })).toEqual([intention]);
    expect(deleted).toEqual([]);
  });

  it("removes the intentions left behind, a batch a read, and reads no fence while none is", async () => {
    const { namespace, keys, deleted } = countingNamespace();
    let gets = 0;
    const counted = {
      ...namespace,
      get: (...args: Parameters<KVNamespace["get"]>) => {
        gets += 1;
        return namespace.get(...args);
      },
    } as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: counted, prefix: "p/" });
    const entries = Array.from({ length: 501 }, (_, index) => ({
      ...committed,
      eventId: `e-${String(index).padStart(3, "0")}`,
    }));
    await ledger.append(entries);
    gets = 0;
    expect(await ledger.read({ limit: 1_000 })).toHaveLength(501);
    expect(gets).toBe(0);
    for (const name of [...keys.keys()]) {
      if (name.includes(":")) keys.set(name.replace(":", "~"), keys.get(name));
    }
    deleted.length = 0;
    await ledger.read({ limit: 1_000 });
    expect(deleted).toHaveLength(500);
    await ledger.read({ limit: 1_000 });
    expect(deleted).toHaveLength(501);
    expect([...keys.keys()].filter((name) => name.includes("~"))).toEqual([]);
  });

  it("prunes the values raised before a time but the highest, at most five hundred a call, and keeps every raise", async () => {
    const { namespace } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    // The highest raised first, then lower ones, through more than one page of keys.
    await ledger.raiseMark("restore:generation", { value: 2_000, raisedAt: secondAt(0) });
    for (let value = 1; value <= 1_100; value += 1) {
      await ledger.raiseMark("restore:generation", { value, raisedAt: secondAt(value) });
    }
    // Read over more than one page of keys.
    expect(await ledger.readMark("restore:generation")).toHaveLength(1_101);
    await ledger.pruneMarks?.("restore:generation", secondAt(1_001));
    expect(await ledger.readMark("restore:generation")).toHaveLength(601);
    await ledger.pruneMarks?.("restore:generation", secondAt(1_001));
    const left = await ledger.readMark("restore:generation");
    expect(left.map(({ value }) => value)).toEqual([
      2_000,
      ...Array.from({ length: 100 }, (_, index) => 1_100 - index),
    ]);
    await ledger.fence.set({ state: "frozen", tenant: "acme", since: secondAt(0) });
    await ledger.pruneMarks?.("restore:generation", secondAt(1_101));
    expect(await ledger.readMark("restore:generation")).toEqual([
      { value: 2_000, raisedAt: secondAt(0) },
    ]);
  });

  it("holds each entry once on a page, its committed copy over its intention", async () => {
    const { namespace } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const later = { ...committed, eventId: "e-2", personId: "c-2", forgottenAt: minute(2) };
    await ledger.append([intention, { ...later, committed: false }]);
    await ledger.append([later]);
    await ledger.append([intention]);
    expect(await ledger.read({ limit: 1 })).toEqual([{ ...intention }]);
    expect(await ledger.read({ limit: 10 })).toEqual([intention, later]);
  });
});

describe("the KV forget ledger read by landing", () => {
  const entryOf = (index: number, committed = true) => ({
    personId: `c-${index}`,
    eventId: `e-${String(index).padStart(4, "0")}`,
    forgottenAt: minute(index % 600),
    categories: null,
    reason: "requested" as const,
    ...(committed ? {} : { committed: false as const }),
  });

  it("lists every page from the latest landing, stopping at the one it reads after, and hands its entries out in the order they landed", async () => {
    const { namespace, pages } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const now = vi.spyOn(Date, "now");
    try {
      for (let batch = 0; batch < 3; batch += 1) {
        now.mockReturnValue(Date.parse(minute(batch)));
        await ledger.append(
          Array.from({ length: 500 }, (_, index) => entryOf(batch * 500 + index)),
        );
      }
    } finally {
      now.mockRestore();
    }
    const listed = pages();
    const all = (await ledger.readLanded?.({ limit: 2_000 })) ?? [];
    expect(pages() - listed).toBe(2);
    expect(all.map(({ eventId }) => eventId)).toEqual(
      Array.from({ length: 1_500 }, (_, index) => entryOf(index).eventId),
    );
    expect(all[0]?.landed).toBe(Date.parse(minute(0)) * LANDED_PER_MS);
    expect(all[1_499]?.landed).toBe(Date.parse(minute(2)) * LANDED_PER_MS);
    // Past an entry of the latest landing, one page, and the rest of that landing.
    const before = pages();
    const latest = (await ledger.readLanded?.({ after: all[1_200] as never, limit: 2_000 })) ?? [];
    expect(pages() - before).toBe(1);
    expect(latest.map(({ eventId }) => eventId)).toEqual(
      all.slice(1_201).map(({ eventId }) => eventId),
    );
    // A short page past an entry, its own left out.
    const page = (await ledger.readLanded?.({ after: all[10] as never, limit: 3 })) ?? [];
    expect(page.map(({ eventId }) => eventId)).toEqual(
      all.slice(11, 14).map(({ eventId }) => eventId),
    );
  });

  it("skips a key under its landings that is no landing, or holds no landing in its metadata", async () => {
    const { namespace } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    await ledger.append([entryOf(1)]);
    const landings = `${KV_FORGET_LEDGER_ROOT}%landed/p/`;
    await namespace.put(`${landings}not-a-landing`, "", { metadata: { forgottenAt: minute(1) } });
    await namespace.put(`${landings}0000000000000001:e-bare`, "");
    await namespace.put(`${landings}0000000000000002:e-old`, "", {
      metadata: { personId: "c-9", forgottenAt: minute(1), reason: "requested" },
    });
    // A copy without its landing, listed before an entry's: it supersedes nothing.
    await ledger.append([entryOf(5, false)]);
    await namespace.put(`${landings}0000000000000003:e-0005`, "", {
      metadata: { personId: "c-5", forgottenAt: minute(5), reason: "requested" },
    });
    expect((await ledger.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-0001",
      "e-0005",
    ]);
  });

  it("leaves out, and removes behind the fence, an intention whose committed copy landed after it, and keeps one alone", async () => {
    const { namespace, deleted } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(Date.parse(minute(1)));
      await ledger.append([entryOf(1, false), entryOf(2, false)]);
      now.mockReturnValue(Date.parse(minute(2)));
      await ledger.append([entryOf(1)]);
    } finally {
      now.mockRestore();
    }
    deleted.length = 0;
    // Behind a fence, read as before, and removed by none.
    await ledger.fence.set({ state: "frozen", tenant: "acme", since: minute(3) });
    const fenced = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    expect(fenced.map(({ eventId, committed }) => [eventId, committed])).toEqual([
      ["e-0002", false],
      ["e-0001", undefined],
    ]);
    expect(deleted).toEqual([]);
    await ledger.fence.set({ state: "open" });
    // Opened, the fence's own key goes.
    deleted.length = 0;
    expect((await ledger.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-0002",
      "e-0001",
    ]);
    expect(deleted).toEqual([expect.stringMatching(/~e-0001$/)]);
    // Nothing left behind, nothing removed.
    deleted.length = 0;
    await ledger.readLanded?.({ limit: 10 });
    expect(deleted).toEqual([]);
  });

  it("keeps one landing of an entry, its latest committed copy's, though the copy is appended again or its intention put late", async () => {
    const { namespace, landed, deleted } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(Date.parse(minute(1)));
      await ledger.append([entryOf(1)]);
      // Appended again before a look, as the stream does with a copy the ledger did not answer.
      now.mockReturnValue(Date.parse(minute(2)));
      await ledger.append([entryOf(1)]);
      // Its intention, given up for the ledger's timeout, lands after.
      now.mockReturnValue(Date.parse(minute(3)));
      await ledger.append([entryOf(1, false)]);
    } finally {
      now.mockRestore();
    }
    deleted.length = 0;
    const read = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    expect(read.map(({ eventId, committed, landed: at }) => [eventId, committed, at])).toEqual([
      ["e-0001", undefined, Date.parse(minute(2)) * LANDED_PER_MS],
    ]);
    expect(deleted).toHaveLength(2);
    expect([...landed.keys()]).toEqual([expect.stringMatching(/:e-0001$/)]);
  });

  it("removes a batch a read of the landings superseded, within what one invocation may do", async () => {
    const { namespace, landed } = countingNamespace();
    const ledger = createKvForgetLedger({ namespace, prefix: "p/" });
    const entries = Array.from({ length: 501 }, (_, index) => entryOf(index));
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(Date.parse(minute(1)));
      await ledger.append(entries.map((entry) => ({ ...entry, committed: false as const })));
      now.mockReturnValue(Date.parse(minute(2)));
      await ledger.append(entries);
    } finally {
      now.mockRestore();
    }
    expect(landed.size).toBe(1_002);
    expect((await ledger.readLanded?.({ limit: 1_000 }))?.length).toBe(501);
    expect(landed.size).toBe(502);
    await ledger.readLanded?.({ limit: 1 });
    expect(landed.size).toBe(501);
  });

  it("hands out no entry that landed when or after an append still under way, as one given up for the ledger's timeout", async () => {
    const { namespace } = countingNamespace();
    const releases: (() => void)[] = [];
    const slow = {
      ...namespace,
      put: async (...args: Parameters<KVNamespace["put"]>) => {
        if (String(args[0]).includes("e-0003")) {
          await new Promise<void>((resolve) => releases.push(resolve));
        }
        return namespace.put(...args);
      },
    } as KVNamespace;
    const ledger = createKvForgetLedger({ namespace: slow, prefix: "p/" });
    const now = vi.spyOn(Date, "now");
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      now.mockReturnValue(Date.parse(minute(1)));
      await ledger.append([entryOf(1)]);
      now.mockReturnValue(Date.parse(minute(2)));
      // Two appends at once, at one time: the one of e-3 hangs, e-2's lands.
      const hanging = ledger.append([entryOf(3)]);
      await ledger.append([entryOf(2)]);
      now.mockReturnValue(Date.parse(minute(3)));
      await ledger.append([entryOf(4)]);
      await settle();
      expect((await ledger.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
        "e-0001",
      ]);
      for (const release of releases) release();
      await hanging;
    } finally {
      now.mockRestore();
    }
    expect((await ledger.readLanded?.({ limit: 10 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-0001",
      "e-0002",
      "e-0003",
      "e-0004",
    ]);
  });

  it("fills a page past an entry whose value is gone, so a short page means the ledger ends", async () => {
    const namespace = env.FORGET_LEDGER;
    const ledger = createKvForgetLedger({ namespace, prefix: "landed-gone/" });
    const many = Array.from({ length: 100 }, (_, index) => `category-${index}`);
    const spilled = (index: number) => ({ ...entryOf(index), categories: many });
    await ledger.append([spilled(1), spilled(2), spilled(3), spilled(4), spilled(5)]);
    const { keys } = await namespace.list({
      prefix: `${KV_FORGET_LEDGER_ROOT}%landed/landed-gone/`,
    });
    const gone = keys.find(({ name }) => name.endsWith(":e-0001"));
    await namespace.put(gone?.name ?? "", "not an entry", { metadata: gone?.metadata });
    expect((await ledger.readLanded?.({ limit: 2 }))?.map(({ eventId }) => eventId)).toEqual([
      "e-0002",
      "e-0003",
    ]);
    expect((await ledger.readLanded?.({ limit: 10 }))?.[0]?.categories).toEqual(many);
  });
});
