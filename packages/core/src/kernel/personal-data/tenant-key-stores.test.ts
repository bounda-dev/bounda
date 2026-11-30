import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type {
  StoredFileKey,
  TenantKeyRecord,
  TenantKeyStore,
} from "../../adapter/storage/tenant-key-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, ProjectConfig } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import { createRecordingLogger } from "../test-support.ts";
import { PERSONAL_DATA_ACCESS_UNRECORDED, PERSONAL_DATA_ACCESSED } from "./access.ts";
import { toBase64 } from "./crypto.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { buildKeyWrapper } from "./key-wrapper.ts";
import { masterKey } from "./master-key.ts";
import { defineTenantKeyStore, type TenantKeySource } from "./tenant-key-source.ts";
import {
  inspectTenantKeys,
  listTenantsWithKeyCopies,
  removeKeyCopiesOf,
  removeStaleTenantKeys,
} from "./tenant-key-stores.ts";

const env = {
  FIRST: toBase64(crypto.getRandomValues(new Uint8Array(32))),
  SECOND: toBase64(crypto.getRandomValues(new Uint8Array(32))),
};

const version = (kid: string, wrappedBy = "m-1", fingerprint = `fp-${kid}`) => ({
  kid,
  fingerprint,
  key: `wrapped-${kid}`,
  wrappedBy,
  createdAt: "2026-01-01T00:00:00.000Z",
});

const fileKey = (id: string, database = "db-1"): StoredFileKey => ({
  database,
  id,
  key: `wrapped-${id}`,
  wrappedBy: "t-1",
  createdAt: "2026-01-01T00:00:00.000Z",
});

const record = (
  keys: readonly ReturnType<typeof version>[],
  more: Partial<TenantKeyRecord> = {},
): TenantKeyRecord => ({ store: "store-1", keys, forgotten: null, ...more });

const forgotten = (more: Partial<TenantKeyRecord["forgotten"]> = {}): TenantKeyRecord => ({
  store: "store-1",
  keys: [],
  forgotten: { at: "2026-02-01T00:00:00.000Z", eventId: "e-1", ...more },
});

// A store as a definition hands it over, recording when it is closed.
const sourceOf = (store: TenantKeyStore, closed: string[] = [], name = "store"): TenantKeySource =>
  defineTenantKeyStore(() => ({
    ...store,
    close: async () => {
      closed.push(name);
    },
  }));

// The store without the `storeId` that tells it apart, as a store of your own may be.
const anonymous = (store: TenantKeyStore): TenantKeyStore => {
  const { storeId: _, ...rest } = store;
  return rest;
};

// A storage with no tenant key store of its own, as `memory()` brings.
const bare = (): Adapter => {
  const { ephemeralKeys: _, ...storage } = memory();
  return storage;
};

// Each tenant's configuration names `named[tenant]`, the default `fallback`; `null` names none.
const placed =
  (
    fallback: TenantKeySource,
    named: Readonly<Record<string, TenantKeySource | null>>,
    more: Config["runtime"] = {},
  ): ProjectConfig =>
  ({ tenant }) => {
    const tenantKeys = tenant in named ? (named[tenant] ?? null) : fallback;
    return {
      storage: tenantKeys === null ? bare() : memory(),
      runtime: {
        ...more,
        personalData: {
          ...more?.personalData,
          ...(tenantKeys === null ? {} : { tenantKeys }),
        },
      },
    };
  };

const none = { versions: [], files: [] };

// The app's own configuration, which a walk given the project reads none of.
const unused = resolveConfig({ storage: memory() });

const put = async (store: TenantKeyStore, tenant: string, held: TenantKeyRecord) => {
  expect(await store.put(tenant, held, null)).toBe(true);
};

describe("inspectTenantKeys", () => {
  it("reads every store once, writing nothing, and names the tenants under a previous master key, each under its own", async () => {
    const [one, two] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const second = await buildKeyWrapper({
      definition: masterKey({ from: "SECOND", previous: ["FIRST"] }),
      env,
    });
    const first = await buildKeyWrapper({ definition: masterKey({ from: "FIRST" }), env });
    await put(one, "acme", record([version("t-1", first.kid)]));
    await put(one, "globex", record([version("g-1", second.kid)]));
    // Forgotten, with a file key kept under the previous master key until its recipients are told.
    await put(two, "initech", forgotten({ files: [{ ...fileKey("f-1"), wrappedBy: first.kid }] }));
    await put(two, "umbrella", forgotten());
    const closed: string[] = [];
    const [oneKeys, twoKeys] = [sourceOf(one, closed, "one"), sourceOf(two, closed, "two")];
    // initech's configuration still names the first master key in force.
    const config = placed(
      oneKeys,
      { initech: twoKeys, umbrella: twoKeys },
      { personalData: { keyWrapper: masterKey({ from: "SECOND", previous: ["FIRST"] }) } },
    );
    const before = one.rows();
    expect(await inspectTenantKeys({ config, env, tenants: ["initech"] })).toEqual({
      stores: 2,
      underPreviousMaster: ["acme", "initech"],
      stale: [],
      failed: [],
      unreached: [],
    });
    expect(one.rows()).toEqual(before);
    expect(closed.sort()).toEqual(["one", "one", "two", "two"]);
  });

  it("names a tenant whose wrapped key its configuration gives no key wrapper for, and goes on", async () => {
    const store = createMemoryTenantKeyStore();
    await put(store, "acme", record([version("t-1")]));
    await put(store, "globex", forgotten());
    await put(store, "initech", record([]));
    const { failed, underPreviousMaster } = await inspectTenantKeys({
      config: placed(sourceOf(store), {}),
      env,
    });
    expect(underPreviousMaster).toEqual([]);
    expect(failed).toEqual([{ tenant: "acme", error: expect.any(ConfigurationError) }]);
    expect(String(failed[0]?.error)).toContain(
      "Tenant acme's key is wrapped under a master key, and its configuration names no runtime.personalData.keyWrapper",
    );
  });

  it("judges every copy left in a store a tenant's configuration does not name against the one it names", async () => {
    const [old, moved] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const [oldKeys, movedKeys] = [sourceOf(old), sourceOf(moved)];
    const files = [fileKey("f-1"), fileKey("f-2", "db-2")];
    // Held in full where it moved, newer versions and keys beside.
    await put(old, "acme", record([version("t-1")], { files: [fileKey("f-1")] }));
    await put(moved, "acme", record([version("t-2"), version("t-1")], { files }));
    // A version the moved record lacks, one under the same id that is another key, and file keys.
    await put(
      old,
      "globex",
      record([version("g-2"), version("g-1"), version("g-0")], {
        files: [fileKey("f-1")],
        forgotten: null,
      }),
    );
    await put(
      moved,
      "globex",
      record([version("g-2", "m-1", "another"), version("g-1")], {
        files: [fileKey("f-1", "db-2")],
      }),
    );
    // Forgotten where it moved, and a copy that kept a file key through its own forgetting.
    await put(old, "initech", forgotten({ files: [fileKey("f-9")] }));
    await put(moved, "initech", forgotten());
    // Never followed to the store it moved to; and one whose configuration names none.
    await put(old, "umbrella", record([version("u-1")]));
    await put(old, "wayne", record([version("w-1")]));
    await put(old, "hooli", record([version("h-1")]));
    const config = placed(oldKeys, {
      acme: movedKeys,
      globex: movedKeys,
      initech: movedKeys,
      umbrella: movedKeys,
      wayne: null,
    });
    const { stale, stores } = await inspectTenantKeys({
      config,
      env,
      tenant: "hooli",
    });
    expect(stores).toBe(2);
    expect(stale).toEqual([
      {
        tenant: "acme",
        namedBy: "hooli",
        former: false,
        named: "holds",
        lost: { versions: [], files: [] },
        retired: none,
      },
      {
        tenant: "globex",
        namedBy: "hooli",
        former: false,
        named: "differs",
        lost: { versions: ["g-2", "g-0"], files: ["f-1"] },
        retired: none,
      },
      {
        tenant: "initech",
        namedBy: "hooli",
        former: false,
        named: "forgotten",
        lost: { versions: [], files: ["f-9"] },
        retired: none,
      },
      {
        tenant: "umbrella",
        namedBy: "hooli",
        former: false,
        named: "lacks",
        lost: { versions: ["u-1"], files: [] },
        retired: none,
      },
      {
        tenant: "wayne",
        namedBy: "hooli",
        former: false,
        named: "lacks",
        lost: { versions: ["w-1"], files: [] },
        retired: none,
      },
    ]);
  });

  it("names a tenant whose record or store fails, the first failure alone, and those it could not reach", async () => {
    const store = createMemoryTenantKeyStore();
    await put(store, "acme", record([version("t-1")]));
    await put(store, "globex", record([version("g-1")]));
    const broken: TenantKeyStore = {
      ...store,
      get: async (tenant) => {
        if (tenant === "acme") throw new Error("unreadable");
        return store.get(tenant);
      },
    };
    // Opened once to be listed, then refused.
    let opened = 0;
    const flaky = createMemoryTenantKeyStore();
    await put(flaky, "acme", record([version("t-1")]));
    await put(flaky, "initech", record([version("i-1")]));
    const flakyKeys = defineTenantKeyStore(() => {
      opened += 1;
      if (opened > 1) throw new Error("gone");
      return flaky;
    });
    const config: ProjectConfig = ({ tenant }) => {
      if (tenant === "lost") throw new Error("no configuration");
      return {
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "FIRST" }),
            tenantKeys: tenant === "initech" ? flakyKeys : defineTenantKeyStore(() => broken),
          },
        },
      };
    };
    const { failed, unreached, underPreviousMaster } = await inspectTenantKeys({
      config,
      env,
      tenants: ["initech", "lost"],
    });
    expect(failed.map(({ tenant, error }) => [tenant, String(error)])).toEqual([
      ["acme", "Error: unreadable"],
      ["initech", "Error: gone"],
    ]);
    expect(unreached.map(({ tenant }) => tenant)).toEqual(["lost"]);
    expect(underPreviousMaster).toEqual(["globex"]);
  });

  it("rejects when the starting tenant's stores cannot be listed", async () => {
    const config: ProjectConfig = () => ({
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: defineTenantKeyStore(() => {
            throw new Error("unlisted");
          }),
        },
      },
    });
    await expect(inspectTenantKeys({ config, env })).rejects.toThrow("unlisted");
    await expect(removeStaleTenantKeys({ logger: silentLogger, config, env })).rejects.toThrow(
      "unlisted",
    );
  });
});

describe("removeStaleTenantKeys", () => {
  const moved = async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const closed: string[] = [];
    const [oldKeys, currentKeys] = [sourceOf(old, closed, "old"), sourceOf(current, closed, "new")];
    await put(old, "acme", record([version("t-1")]));
    await put(current, "acme", record([version("t-2"), version("t-1")]));
    await put(old, "globex", record([version("g-1"), version("g-0")]));
    await put(current, "globex", record([version("g-1")]));
    await put(old, "initech", record([version("i-1")]));
    await put(old, "umbrella", record([version("u-1")]));
    await put(current, "umbrella", forgotten());
    await put(old, "hooli", record([version("h-1")]));
    const config = placed(oldKeys, {
      acme: currentKeys,
      globex: currentKeys,
      initech: currentKeys,
      umbrella: currentKeys,
    });
    return { old, current, config, closed };
  };

  it("removes a copy once the store the tenant's configuration names holds its key or its forgetting, and refuses one it would lose", async () => {
    const { old, current, config, closed } = await moved();
    const currentRows = current.rows();
    const { removed, refused, unreached } = await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "hooli",
    });
    expect(removed).toEqual([
      {
        tenant: "acme",
        namedBy: "hooli",
        former: false,
        named: "holds",
        lost: { versions: [], files: [] },
        retired: none,
      },
      {
        tenant: "umbrella",
        namedBy: "hooli",
        former: false,
        named: "forgotten",
        lost: { versions: ["u-1"], files: [] },
        retired: none,
      },
    ]);
    expect(refused.map(({ tenant, namedBy, error }) => [tenant, namedBy, String(error)])).toEqual([
      [
        "globex",
        "hooli",
        "ConfigurationError: The copy of tenant globex's key in the tenant key store hooli's configuration names holds versions g-0, which the store globex's own configuration names neither holds nor retired: what was encrypted under them opens with nothing else. Remove it despite them only once nothing needs them",
      ],
      [
        "initech",
        "hooli",
        "ConfigurationError: The copy of tenant initech's key in the tenant key store hooli's configuration names is the only one: the store initech's own configuration names holds no record of it, so removing it would leave its data nothing to open with",
      ],
    ]);
    expect(unreached).toEqual([]);
    expect((await old.list({ cursor: null, limit: 10 })).tenants).toEqual([
      "globex",
      "hooli",
      "initech",
    ]);
    expect(current.rows()).toEqual(currentRows);
    expect(closed.sort()).toEqual(["new", "new", "old", "old"]);
  });

  it("records each copy it judged in the access log, with its tenant, naming no one, and who removed it", async () => {
    const { config } = await moved();
    const records: { readonly tenant: string; readonly access: PersonalDataAccess }[] = [];
    await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "hooli",
      actor: "ops-9",
      registry: {
        aggregates: {},
        readModels: {},
        audit: {
          onPersonalDataAccess: ({ access, tenant }) => {
            records.push({ tenant, access });
          },
          onHostRejection: () => undefined,
        },
      },
    });
    const judged = (outcome: string, detail: unknown) => ({
      operation: "removeStaleTenantKeys",
      actor: "ops-9",
      persons: [],
      personCount: 0,
      outcome,
      restricted: null,
      detail,
    });
    expect(
      records
        .map(({ tenant, access: { at: _at, errorName: _name, errorCode: _code, ...access } }) => [
          tenant,
          access,
        ])
        .sort(([first], [second]) => String(first).localeCompare(String(second))),
    ).toEqual([
      [
        "acme",
        judged("ok", {
          namedBy: "hooli",
          former: false,
          despiteLostKeys: false,
          named: "holds",
          lost: { versions: 0, files: 0 },
          retired: { versions: 0, files: 0 },
        }),
      ],
      [
        "globex",
        judged("refused", {
          namedBy: "hooli",
          former: false,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        }),
      ],
      [
        "initech",
        judged("refused", {
          namedBy: "hooli",
          former: false,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        }),
      ],
      [
        "umbrella",
        judged("ok", {
          namedBy: "hooli",
          former: false,
          despiteLostKeys: false,
          named: "forgotten",
          lost: { versions: 1, files: 0 },
          retired: { versions: 0, files: 0 },
        }),
      ],
    ]);
    expect(records.find(({ tenant }) => tenant === "globex")?.access).toMatchObject({
      errorName: "ConfigurationError",
      errorCode: "INVALID_CONFIGURATION",
    });
  });

  it("records a removal that failed as failed, and the call refused before it judged a copy for the starting tenant", async () => {
    const { logger, entries } = createRecordingLogger();
    const { old, current, config: moving } = await moved();
    // The copy's store takes the bump that proves the stores apart, then fails the removal.
    const failing = defineTenantKeyStore(() => ({
      ...old,
      remove: async () => {
        throw new Error("the store is down");
      },
    }));
    const config = placed(failing, { acme: sourceOf(current) });
    const { refused } = await removeStaleTenantKeys({
      logger,
      config,
      env,
      tenant: "hooli",
      only: ["acme"],
    });
    expect(refused.map(({ tenant }) => tenant)).toEqual(["acme"]);
    await expect(
      removeStaleTenantKeys({ logger, config: moving, env, tenant: "hooli", actor: "" }),
    ).rejects.toThrow();
    await expect(
      removeStaleTenantKeys({ logger, config: moving, env, tenant: "hooli", only: [""] }),
    ).rejects.toThrow();
    const unlisted = placed(
      defineTenantKeyStore(() => {
        throw new Error("unlisted");
      }),
      {},
    );
    await expect(
      removeStaleTenantKeys({ logger, config: unlisted, env, tenant: "hooli", actor: "ops-9" }),
    ).rejects.toThrow("unlisted");
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => [fields?.actor, fields?.outcome, fields?.errorName, fields?.detail]),
    ).toEqual([
      [
        null,
        "failed",
        "Error",
        {
          namedBy: "hooli",
          former: false,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        },
      ],
      [
        null,
        "refused",
        "ValidationError",
        {
          namedBy: null,
          former: null,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        },
      ],
      [
        null,
        "refused",
        "ConfigurationError",
        {
          namedBy: null,
          former: null,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        },
      ],
      [
        "ops-9",
        "refused",
        "Error",
        {
          namedBy: null,
          former: null,
          despiteLostKeys: false,
          named: null,
          lost: null,
          retired: null,
        },
      ],
    ]);
  });

  it("removes every copy it may before it rejects with what the hook threw, each record it failed to take logged", async () => {
    const { logger, entries } = createRecordingLogger();
    const { old, config } = await moved();
    await expect(
      removeStaleTenantKeys({
        logger,
        config,
        env,
        tenant: "hooli",
        registry: {
          aggregates: {},
          readModels: {},
          audit: {
            onPersonalDataAccess: () => {
              throw new Error("audit sink down");
            },
            onHostRejection: () => undefined,
          },
        },
      }),
    ).rejects.toThrow("audit sink down");
    expect((await old.list({ cursor: null, limit: 10 })).tenants).toEqual([
      "globex",
      "hooli",
      "initech",
    ]);
    // Named, never quoted, without errorText.
    expect(
      entries
        .filter(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED)
        .map(({ fields }) => [
          (fields?.access as { outcome: string } | undefined)?.outcome,
          fields?.errorName,
          fields?.errorMessage,
        ]),
    ).toEqual([
      ["ok", "Error", undefined],
      ["ok", "Error", undefined],
    ]);
    // Quoted as BOUNDA_ERROR_TEXT says, once the host resolves it to include.
    const including = createRecordingLogger("include");
    await removeStaleTenantKeys({
      logger: including.logger,
      errorText: "include",
      config: (await moved()).config,
      env,
      tenant: "hooli",
      only: ["acme"],
      registry: {
        aggregates: {},
        readModels: {},
        audit: {
          onPersonalDataAccess: () => {
            throw new Error("audit sink down");
          },
          onHostRejection: () => undefined,
        },
      },
    }).catch(() => undefined);
    expect(
      including.entries.find(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED)?.fields
        ?.errorMessage,
    ).toBe("audit sink down");
  });

  it("refuses a registry whose app/audit.ts does not export onPersonalDataAccess, removing nothing", async () => {
    const { old, config } = await moved();
    await expect(
      removeStaleTenantKeys({
        logger: silentLogger,
        config,
        env,
        tenant: "hooli",
        registry: {
          aggregates: {},
          readModels: {},
          audit: { onHostRejection: () => undefined } as never,
        },
      }),
    ).rejects.toThrow(
      new ConfigurationError(
        "app/audit.ts does not export onPersonalDataAccess, the function the access log goes to",
      ),
    );
    expect((await old.list({ cursor: null, limit: 10 })).tenants).toHaveLength(5);
  });

  it("removes a copy holding keys the named store lacks only when told, and the only one never", async () => {
    const { old, config } = await moved();
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "hooli",
      only: ["globex", "initech"],
      despiteLostKeys: true,
    });
    expect(removed).toEqual([
      {
        tenant: "globex",
        namedBy: "hooli",
        former: false,
        named: "differs",
        lost: { versions: ["g-0"], files: [] },
        retired: none,
      },
    ]);
    expect(refused.map(({ tenant }) => tenant)).toEqual(["initech"]);
    expect((await old.list({ cursor: null, limit: 10 })).tenants).toEqual([
      "acme",
      "hooli",
      "initech",
      "umbrella",
    ]);
  });

  it("names a copy whose store holds both file keys and versions lost", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(old, "acme", record([version("t-1")], { files: [fileKey("f-1")] }));
    await put(current, "acme", record([version("t-2")]));
    const { refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(sourceOf(old), { acme: sourceOf(current) }),
      env,
    });
    expect(String(refused[0]?.error)).toContain(
      "holds versions t-1 and file keys f-1, which the store acme's own configuration names neither holds nor retired",
    );
    await put(old, "globex", record([], { files: [fileKey("f-2")] }));
    await put(current, "globex", record([]));
    const { refused: files } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(sourceOf(old), { acme: sourceOf(current), globex: sourceOf(current) }),
      env,
      only: ["globex"],
    });
    expect(String(files[0]?.error)).toContain(
      "holds file keys f-2, which the store globex's own configuration names neither holds nor retired",
    );
  });

  it("refuses a copy whose tenant's configuration names no store, and one in a store only each tenant's own writer writes", async () => {
    const store = createMemoryTenantKeyStore();
    await put(store, "acme", record([version("t-1")]));
    const { refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(sourceOf(store), { acme: null }),
      env,
    });
    expect(String(refused[0]?.error)).toContain("is the only one");
    const kv: TenantKeyStore = { ...store, oneWriterPerTenant: true };
    const current = createMemoryTenantKeyStore();
    await put(current, "acme", record([version("t-1")]));
    const { refused: oneWriter } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(
        defineTenantKeyStore(() => kv),
        { acme: sourceOf(current) },
      ),
      env,
    });
    expect(oneWriter.map(({ tenant, error }) => [tenant, String(error)])).toEqual([
      [
        "acme",
        "ConfigurationError: The copy of tenant acme's key is in the tenant key store default's configuration names, which each tenant's own writer alone writes, as KV is: acme's own app removes it, through removeKeyCopies, its forgetting or, on Cloudflare, createWorker's scheduled",
      ],
    ]);
    expect(await store.get("acme")).not.toBeNull();
  });

  it("reads both records again when another writer came first, and gives up when they keep changing", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(old, "acme", record([version("t-1")]));
    await put(current, "acme", record([version("t-1")]));
    let puts = 0;
    let removes = 0;
    const racing: TenantKeyStore = {
      ...old,
      put: async (tenant, held, expected) => {
        puts += 1;
        // Another writer comes first once.
        if (puts === 1) {
          const known = await old.get(tenant);
          await old.put(tenant, held, known?.revision ?? null);
        }
        return old.put(tenant, held, expected);
      },
      remove: async (tenant, expected) => {
        removes += 1;
        if (removes === 1) {
          const known = await old.get(tenant);
          const { revision, ...held } = known ?? { revision: 0, ...record([]) };
          await old.put(tenant, held, revision);
        }
        return old.remove(tenant, expected);
      },
    };
    let gets = 0;
    // The named record moves once between its two readings, as a rotation there would.
    const moving: TenantKeyStore = {
      ...current,
      get: async (tenant) => {
        gets += 1;
        if (gets === 3) {
          const known = await current.get(tenant);
          const { revision, ...held } = known ?? { revision: 0, ...record([]) };
          await current.put(tenant, held, revision);
        }
        return current.get(tenant);
      },
    };
    const config = placed(
      defineTenantKeyStore(() => racing),
      { acme: defineTenantKeyStore(() => moving) },
    );
    const { removed } = await removeStaleTenantKeys({ logger: silentLogger, config, env });
    expect(removed.map(({ tenant }) => tenant)).toEqual(["acme"]);
    expect(await old.get("acme")).toBeNull();
    expect(puts).toBe(4);
    expect(removes).toBe(2);

    await put(old, "acme", record([version("t-1")]));
    const stuck: TenantKeyStore = { ...old, put: async () => false };
    const { refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(
        defineTenantKeyStore(() => stuck),
        { acme: sourceOf(current) },
      ),
      env,
    });
    expect(String(refused[0]?.error)).toContain(
      "Tenant acme's records kept changing while its copy in the tenant key store default's configuration names was removed",
    );
    expect(await old.get("acme")).not.toBeNull();
  });

  it("passes over a copy gone before its removal, and refuses those whose stores no longer open", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(old, "acme", record([version("t-1")]));
    await put(old, "globex", record([version("g-1")]));
    await put(current, "globex", record([version("g-1")]));
    const vanishing: TenantKeyStore = {
      ...old,
      get: async (tenant) => (tenant === "acme" ? null : old.get(tenant)),
    };
    let opened = 0;
    const once = defineTenantKeyStore(() => {
      opened += 1;
      if (opened > 1) throw new Error("named store gone");
      return current;
    });
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(
        defineTenantKeyStore(() => vanishing),
        { acme: sourceOf(createMemoryTenantKeyStore()), globex: once },
      ),
      env,
    });
    expect(removed).toEqual([]);
    expect(refused.map(({ tenant, error }) => [tenant, String(error)])).toEqual([
      ["globex", "Error: named store gone"],
    ]);

    const currentKeys = sourceOf(current);
    let reopened = 0;
    const listedOnce = defineTenantKeyStore(() => {
      reopened += 1;
      if (reopened > 1) throw new Error("copy store gone");
      return old;
    });
    const outcomes: [string, string, unknown][] = [];
    const { refused: unopened } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(listedOnce, { acme: currentKeys, globex: currentKeys }),
      env,
      despiteLostKeys: true,
      registry: {
        aggregates: {},
        readModels: {},
        audit: {
          onPersonalDataAccess: ({ access, tenant }) => {
            outcomes.push([tenant, access.outcome, access.detail]);
          },
          onHostRejection: () => undefined,
        },
      },
    });
    expect(unopened.map(({ tenant, namedBy, error }) => [tenant, namedBy, String(error)])).toEqual([
      ["acme", "default", "Error: copy store gone"],
      ["globex", "default", "Error: copy store gone"],
    ]);
    // Left before anything was removed, as asked despite lost keys.
    const left = {
      namedBy: "default",
      former: false,
      despiteLostKeys: true,
      named: null,
      lost: null,
      retired: null,
    };
    expect(outcomes).toEqual([
      ["acme", "refused", left],
      ["globex", "refused", left],
    ]);
  });

  it("never removes a tenant's own record through two definitions of one store that gives no storeId", async () => {
    const store = anonymous(createMemoryTenantKeyStore());
    await put(store, "acme", record([version("t-1")]));
    const config: ProjectConfig = () => ({
      storage: memory(),
      runtime: { personalData: { tenantKeys: defineTenantKeyStore(() => store) } },
    });
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "globex",
    });
    expect(removed).toEqual([]);
    expect(refused.map(({ tenant, error }) => [tenant, String(error)])).toEqual([
      [
        "acme",
        "ConfigurationError: The tenant key store globex's configuration names and the one acme's names answer as one store, told apart only by how each configuration builds it: acme's record there stays",
      ],
    ]);
    expect(await store.get("acme")).toEqual({ ...record([version("t-1")]), revision: 2 });
  });

  it("reads two definitions of one store that gives its storeId as one store, with no copy in it", async () => {
    const store = createMemoryTenantKeyStore();
    await put(store, "acme", record([version("t-1")]));
    await put(store, "globex", record([version("g-1")]));
    let opened = 0;
    let listed = 0;
    // Built anew for each tenant, as a configuration that is a function of the tenant may.
    const config: ProjectConfig = () => ({
      storage: memory(),
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "FIRST" }),
          tenantKeys: defineTenantKeyStore(() => {
            opened += 1;
            return {
              ...store,
              list: (args) => {
                listed += 1;
                return store.list(args);
              },
            };
          }),
        },
      },
    });
    expect(await inspectTenantKeys({ config, env, tenant: "globex" })).toEqual({
      stores: 1,
      underPreviousMaster: ["acme", "globex"],
      stale: [],
      failed: [],
      unreached: [],
    });
    expect(listed).toBe(1);
    // One definition per tenant reached opens once to tell its store: no more.
    expect(opened).toBe(3);
    expect(
      await removeStaleTenantKeys({ logger: silentLogger, config, env, tenant: "globex" }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [],
    });
    expect((await store.get("acme"))?.revision).toBe(1);
  });
});

describe("removeKeyCopiesOf", () => {
  it("removes the tenant's copies alone, reaching the tenants the project names, listed or resolved", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    const [oldKeys, currentKeys] = [sourceOf(old), sourceOf(current)];
    const config = placed(currentKeys, { globex: oldKeys });
    for (const tenants of [["globex"], async () => ["globex"], () => ["globex"]]) {
      await put(old, "acme", record([version("t-1")]));
      await put(old, "initech", record([version("i-1")]));
      await put(current, "initech", record([version("i-1")]));
      // Until the named store holds the tenant's forgetting, the copy is its only key.
      const early = await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config, tenants },
        env,
        tenant: "acme",
      });
      expect(early.removed).toEqual([]);
      expect(early.refused.map(({ tenant, namedBy }) => [tenant, namedBy])).toEqual([
        ["acme", "globex"],
      ]);
      await put(current, "acme", forgotten());
      const { removed } = await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config, tenants },
        env,
        tenant: "acme",
      });
      expect(removed.map(({ tenant, namedBy, named }) => [tenant, namedBy, named])).toEqual([
        ["acme", "globex", "forgotten"],
      ]);
      expect(await old.get("initech")).not.toBeNull();
      for (const each of [old, current]) {
        for (const tenant of ["acme", "initech"]) {
          const known = await each.get(tenant);
          if (known !== null) await each.remove(tenant, known.revision);
        }
      }
    }
    expect(
      await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config },
        env,
        tenant: "acme",
      }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [],
    });
  });

  it("names the tenant unreached when its stores or the tenants export fail, and never rejects", async () => {
    const failing: ProjectConfig = () => {
      throw new Error("no configuration");
    };
    expect(
      await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config: failing },
        env,
        tenant: "acme",
      }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [{ tenant: "acme", error: new Error("no configuration") }],
    });
    const tenants = async (): Promise<readonly string[]> => {
      throw new Error("no tenants");
    };
    const config = placed(sourceOf(createMemoryTenantKeyStore()), {});
    expect(
      await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config, tenants },
        env,
        tenant: "acme",
      }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [{ tenant: "acme", error: new Error("no tenants") }],
    });
  });
});

describe("the walk across stores", () => {
  it("reaches through forget ledgers, opens each store once, orders by tenant across stores, and passes over records gone and tenants unreached", async () => {
    const first = await buildKeyWrapper({ definition: masterKey({ from: "FIRST" }), env });
    const { kid } = await buildKeyWrapper({ definition: masterKey({ from: "SECOND" }), env });
    const [one, two] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(one, "zed", record([version("z-1", first.kid)]));
    await put(one, "zoe", record([version("o-1", kid)]));
    await put(one, "lost", record([version("l-1", kid)]));
    await put(one, "gone", record([version("x-1", kid)]));
    await put(two, "amy", record([version("a-1", first.kid)]));
    await put(two, "abe", record([version("b-1", kid)]));
    await put(two, "zoe", record([version("o-1", kid)]));
    const opened = { one: 0, two: 0 };
    const opening = (store: TenantKeyStore, name: keyof typeof opened) =>
      defineTenantKeyStore(() => {
        opened[name] += 1;
        return {
          ...store,
          get: async (tenant) => {
            // Only a tenant's name is ever asked for.
            if (typeof tenant !== "string") throw new Error("not a tenant");
            return tenant === "gone" ? null : store.get(tenant);
          },
        };
      });
    const [oneKeys, twoKeys] = [opening(one, "one"), opening(two, "two")];
    // The default tenant's ledger lists amy, and ghost, whom only it names; amy's lists none.
    const listing = await memory().createForgetLedger({ tenant: "default" });
    const { tenants: _, ...unlisting } = await memory().createForgetLedger({ tenant: "amy" });
    const keyWrapper = masterKey({ from: "SECOND", previous: ["FIRST"] });
    const config: ProjectConfig = ({ tenant }) => {
      if (!["default", "zed", "zoe", "gone", "amy", "abe"].includes(tenant)) {
        throw new Error(`no configuration for ${tenant}`);
      }
      return {
        storage: memory(),
        runtime: {
          personalData: {
            keyWrapper,
            tenantKeys: tenant === "zoe" || tenant === "amy" ? twoKeys : oneKeys,
            ...(tenant === "default"
              ? {
                  forgetLedger: {
                    store: defineForgetLedger(() => ({
                      ...listing,
                      tenants: async () => ["amy", "ghost"],
                    })),
                  },
                }
              : tenant === "amy"
                ? { forgetLedger: { store: defineForgetLedger(() => unlisting) } }
                : {}),
          },
        },
      };
    };
    const inspection = await inspectTenantKeys({ config, env });
    expect(inspection.underPreviousMaster).toEqual(["amy", "zed"]);
    expect(inspection.stale.map(({ tenant, namedBy, named }) => [tenant, namedBy, named])).toEqual([
      ["abe", "zoe", "lacks"],
      ["zoe", "default", "holds"],
    ]);
    expect(inspection.failed).toEqual([]);
    expect(inspection.unreached.map(({ tenant }) => tenant)).toEqual(["lost", "ghost"]);
    expect(opened).toEqual({ one: 2, two: 2 });

    const { removed, refused } = await removeStaleTenantKeys({ logger: silentLogger, config, env });
    expect(removed.map(({ tenant }) => tenant)).toEqual(["zoe"]);
    expect(refused.map(({ tenant }) => tenant)).toEqual(["abe"]);
    expect(await one.get("zoe")).toBeNull();
  });

  it("names every version and file key a copy would lose, and gives up after so many tries", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(
      old,
      "acme",
      record([version("t-1"), version("t-0")], { files: [fileKey("f-1"), fileKey("f-2")] }),
    );
    await put(current, "acme", record([version("t-2")]));
    const { refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(sourceOf(old), { acme: sourceOf(current) }),
      env,
    });
    expect(String(refused[0]?.error)).toContain(
      "holds versions t-1, t-0 and file keys f-1, f-2, which the store",
    );

    await put(current, "globex", record([version("g-1")]));
    await put(old, "globex", record([version("g-1")]));
    let puts = 0;
    const stuck: TenantKeyStore = {
      ...old,
      put: async () => {
        puts += 1;
        return false;
      },
    };
    await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(
        defineTenantKeyStore(() => stuck),
        { globex: sourceOf(current) },
      ),
      env,
      only: ["globex"],
    });
    expect(puts).toBe(5);
  });

  it("reads the named record again when it went between its two readings, and finds the copy the only one", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(old, "acme", record([version("t-1")]));
    await put(current, "acme", record([version("t-1")]));
    let gets = 0;
    // Removed right after its first reading, as a move back would.
    const leaving: TenantKeyStore = {
      ...current,
      get: async (tenant) => {
        gets += 1;
        const held = await current.get(tenant);
        if (gets === 1 && held !== null) await current.remove(tenant, held.revision);
        return held;
      },
    };
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config: placed(sourceOf(old), { acme: defineTenantKeyStore(() => leaving) }),
      env,
    });
    expect(removed).toEqual([]);
    expect(refused.map(({ error }) => String(error))).toEqual([
      "ConfigurationError: The copy of tenant acme's key in the tenant key store default's configuration names is the only one: the store acme's own configuration names holds no record of it, so removing it would leave its data nothing to open with",
    ]);
    expect(await old.get("acme")).not.toBeNull();
  });

  it("reaches no tenant beside those the stores list for a project without a tenants export", async () => {
    const current = createMemoryTenantKeyStore();
    await put(current, "acme", forgotten());
    const config: ProjectConfig = ({ tenant }) => {
      if (tenant !== "acme") throw new Error(`no configuration for ${tenant}`);
      return { storage: memory(), runtime: { personalData: { tenantKeys: sourceOf(current) } } };
    };
    expect(
      await removeKeyCopiesOf({
        recordAccess: null,
        config: unused,
        project: { config },
        env,
        tenant: "acme",
      }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [],
    });
  });
});

describe("the stores a configuration names among formerTenantKeys", () => {
  it("are read by every walk, and a copy there judged and removed though no configuration names it its store", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(old, "acme", record([version("t-1")]));
    await put(current, "acme", record([version("t-1")]));
    // Listed by the former store alone.
    await put(old, "globex", record([version("g-1")]));
    await put(current, "globex", forgotten());
    const [oldKeys, currentKeys] = [sourceOf(old), sourceOf(current)];
    const config = placed(currentKeys, {}, { personalData: { formerTenantKeys: [oldKeys] } });
    const inspected = await inspectTenantKeys({ config, env, tenant: "acme" });
    expect(inspected.stores).toBe(2);
    expect(
      inspected.stale.map(({ tenant, namedBy, former, named }) => [tenant, namedBy, former, named]),
    ).toEqual([
      ["acme", "acme", true, "holds"],
      ["globex", "acme", true, "forgotten"],
    ]);
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "acme",
    });
    expect(removed.map(({ tenant }) => tenant)).toEqual(["acme", "globex"]);
    expect(refused).toEqual([]);
    expect(await old.list({ cursor: null, limit: 10 })).toEqual({ tenants: [], cursor: null });
  });

  it("are read once whichever configuration names them, and never when they are the store named", async () => {
    const store = createMemoryTenantKeyStore();
    await put(store, "acme", record([version("t-1")]));
    let listed = 0;
    const counted = defineTenantKeyStore(() => ({
      ...store,
      list: (args) => {
        listed += 1;
        return store.list(args);
      },
    }));
    // The named store again, and once more as another definition of it.
    const config = placed(
      sourceOf(store),
      {},
      {
        personalData: { formerTenantKeys: [counted, sourceOf(store)] },
      },
    );
    const inspected = await inspectTenantKeys({ config, env, tenant: "acme" });
    expect(inspected.stores).toBe(1);
    expect(inspected.stale).toEqual([]);
    expect(listed).toBe(0);
  });
});

describe("listTenantsWithKeyCopies", () => {
  it("lists every tenant a former store holds a record of, each once, apart by whether the store in force holds one too", async () => {
    const [one, two, current] = [
      createMemoryTenantKeyStore(),
      createMemoryTenantKeyStore(),
      createMemoryTenantKeyStore(),
    ];
    await put(one, "globex", record([version("g-1")]));
    await put(one, "acme", record([version("t-1")]));
    await put(two, "acme", record([version("t-1")]));
    await put(current, "acme", record([version("t-1")]));
    await put(current, "initech", record([version("i-1")]));
    const closed: string[] = [];
    const failing = defineTenantKeyStore(() => {
      throw new Error("store unavailable");
    });
    const config = {
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: sourceOf(current, closed, "current"),
          formerTenantKeys: [
            sourceOf(one, closed, "one"),
            failing,
            sourceOf(two, closed, "two"),
            sourceOf(current, closed, "again"),
          ],
        },
      },
    };
    expect(await listTenantsWithKeyCopies({ config, env })).toEqual({
      tenants: ["acme"],
      only: ["globex"],
      failed: [new Error("store unavailable")],
    });
    // The named store's second definition is closed for its first, then the first once read.
    expect(closed.sort()).toEqual(["again", "current", "one", "two"]);
  });

  it("reads no former store while the store in force cannot be opened, and names a record it cannot read", async () => {
    const old = createMemoryTenantKeyStore();
    await put(old, "acme", record([version("t-1")]));
    await put(old, "globex", record([version("g-1")]));
    let listed = 0;
    const former = defineTenantKeyStore(() => ({
      ...old,
      list: (args) => {
        listed += 1;
        return old.list(args);
      },
    }));
    const down = {
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: defineTenantKeyStore(() => {
            throw new Error("store unavailable");
          }),
          formerTenantKeys: [former],
        },
      },
    };
    expect(await listTenantsWithKeyCopies({ config: down, env })).toEqual({
      tenants: [],
      only: [],
      failed: [new Error("store unavailable")],
    });
    expect(listed).toBe(0);
    const current = createMemoryTenantKeyStore();
    await put(current, "globex", record([version("g-1")]));
    const flaky = {
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: defineTenantKeyStore(() => ({
            ...current,
            get: async (tenant: string) => {
              if (tenant === "acme") throw new Error("record unreadable");
              return current.get(tenant);
            },
          })),
          formerTenantKeys: [former],
        },
      },
    };
    expect(await listTenantsWithKeyCopies({ config: flaky, env })).toEqual({
      tenants: ["globex"],
      only: [],
      failed: [new Error("record unreadable")],
    });
  });

  it("lists each store once, whichever definitions name it, and the tenants across stores in code-unit order", async () => {
    const [one, two, current] = [
      createMemoryTenantKeyStore(),
      createMemoryTenantKeyStore(),
      createMemoryTenantKeyStore(),
    ];
    await put(one, "zeta", record([version("z-1")]));
    await put(two, "alpha", record([version("a-1")]));
    for (const tenant of ["alpha", "zeta"]) await put(current, tenant, record([version("v-1")]));
    let listed = 0;
    const counted = () =>
      defineTenantKeyStore(() => ({
        ...one,
        list: (args) => {
          listed += 1;
          return one.list(args);
        },
      }));
    const config = {
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: sourceOf(current),
          formerTenantKeys: [counted(), sourceOf(two), counted()],
        },
      },
    };
    expect(await listTenantsWithKeyCopies({ config, env })).toEqual({
      tenants: ["alpha", "zeta"],
      only: [],
      failed: [],
    });
    expect(listed).toBe(1);
  });

  it("lists in pages until the last, and none without a former store", async () => {
    const old = createMemoryTenantKeyStore();
    for (let index = 0; index < 501; index += 1) {
      await put(old, `t-${String(index).padStart(3, "0")}`, record([version("t-1")]));
    }
    const pages: (string | null)[] = [];
    const paged = defineTenantKeyStore(() => ({
      ...old,
      list: (args) => {
        pages.push(args.cursor);
        return old.list(args);
      },
    }));
    const config = {
      storage: memory(),
      runtime: { personalData: { formerTenantKeys: [paged] } },
    };
    const { tenants, only } = await listTenantsWithKeyCopies({ config, env });
    expect(tenants).toEqual([]);
    expect(only).toHaveLength(501);
    expect(only[0]).toBe("t-000");
    expect(pages).toEqual([null, "t-499"]);
    expect(await listTenantsWithKeyCopies({ config: { storage: memory() }, env })).toEqual({
      tenants: [],
      only: [],
      failed: [],
    });
  });

  it("names every copy the only one for a configuration that names no store in force", async () => {
    const old = createMemoryTenantKeyStore();
    await put(old, "acme", record([version("t-1")]));
    const { ephemeralKeys: _, ...storage } = memory();
    expect(
      await listTenantsWithKeyCopies({
        config: { storage, runtime: { personalData: { formerTenantKeys: [sourceOf(old)] } } },
        env,
      }),
    ).toEqual({ tenants: [], only: ["acme"], failed: [] });
  });
});

describe("removeKeyCopiesOf without the project", () => {
  const own = (
    personalData: NonNullable<NonNullable<Config["runtime"]>["personalData"]>,
    storage: Adapter = memory(),
  ) => resolveConfig({ storage, runtime: { personalData } });

  it("judges a copy in a former store against the store in force, and passes over the store in force named again", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(
      current,
      "acme",
      record([version("t-2")], {
        retiredFiles: [{ database: "db-1", id: "f-0", at: "2026-02-01" }],
      }),
    );
    // A file key the store in force retired, another it never held, and a version it lacks.
    await put(old, "acme", record([version("t-2")], { files: [fileKey("f-0"), fileKey("f-1")] }));
    const config = own({
      tenantKeys: sourceOf(current),
      formerTenantKeys: [sourceOf(current), sourceOf(old)],
    });
    const { removed, refused, unreached } = await removeKeyCopiesOf({
      recordAccess: null,
      project: undefined,
      config,
      env,
      tenant: "acme",
    });
    expect(removed).toEqual([]);
    expect(unreached).toEqual([]);
    expect(refused.map(({ namedBy, former, error }) => [namedBy, former, String(error)])).toEqual([
      [
        "acme",
        true,
        "ConfigurationError: The copy of tenant acme's key in the tenant key store acme's configuration names among its former ones holds file keys f-1, which the store acme's own configuration names neither holds nor retired: what was encrypted under them opens with nothing else. Remove it despite them only once nothing needs them",
      ],
    ]);
    // The store in force, named again among the former ones, holds no copy of its own record.
    expect((await current.get("acme"))?.revision).toBe(1);
    const inspected = await inspectTenantKeys({
      config: () => ({
        storage: memory(),
        runtime: {
          personalData: { tenantKeys: sourceOf(current), formerTenantKeys: [sourceOf(old)] },
        },
      }),
      env,
      tenant: "acme",
    });
    expect(inspected.stale.map(({ named, lost, retired }) => [named, lost, retired])).toEqual([
      ["differs", { versions: [], files: ["f-1"] }, { versions: [], files: ["f-0"] }],
    ]);
  });

  it("finds a copy the only one for a configuration that names no store in force", async () => {
    const old = createMemoryTenantKeyStore();
    await put(old, "acme", record([version("t-1")]));
    const { refused } = await removeKeyCopiesOf({
      recordAccess: null,
      project: undefined,
      config: own({ formerTenantKeys: [sourceOf(old)] }, bare()),
      env,
      tenant: "acme",
    });
    expect(refused.map(({ error }) => String(error))).toEqual([
      "ConfigurationError: The copy of tenant acme's key in the tenant key store acme's configuration names among its former ones is the only one: the store acme's own configuration names holds no record of it, so removing it would leave its data nothing to open with",
    ]);
    expect(await old.get("acme")).not.toBeNull();
  });

  it("judges no copy while the store in force cannot be opened, naming the tenant unreached", async () => {
    const old = createMemoryTenantKeyStore();
    await put(old, "acme", record([version("t-1")]));
    let opened = 0;
    const config = own({
      tenantKeys: defineTenantKeyStore(() => {
        throw new Error("store unavailable");
      }),
      formerTenantKeys: [
        defineTenantKeyStore(() => {
          opened += 1;
          return old;
        }),
      ],
    });
    expect(
      await removeKeyCopiesOf({
        recordAccess: null,
        project: undefined,
        config,
        env,
        tenant: "acme",
      }),
    ).toEqual({
      removed: [],
      refused: [],
      unreached: [{ tenant: "acme", error: new Error("store unavailable") }],
    });
    expect(opened).toBe(0);
  });

  it("closes a store opened again through another definition, though it gives no close", async () => {
    const [old, current] = [createMemoryTenantKeyStore(), createMemoryTenantKeyStore()];
    await put(current, "acme", forgotten());
    await put(old, "acme", record([version("t-1")]));
    // Defined anew for each tenant, without close, as a store of your own may be.
    const config: ProjectConfig = () => ({
      storage: memory(),
      runtime: {
        personalData: {
          tenantKeys: defineTenantKeyStore(() => current),
          formerTenantKeys: [defineTenantKeyStore(() => old)],
        },
      },
    });
    const { removed, refused } = await removeStaleTenantKeys({
      logger: silentLogger,
      config,
      env,
      tenant: "acme",
    });
    expect(refused).toEqual([]);
    expect(removed.map(({ named }) => named)).toEqual(["forgotten"]);
  });
});
