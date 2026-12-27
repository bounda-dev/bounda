import { isAdapter } from "../../adapter/adapter.ts";
import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { configForTenant } from "../../config/define-config.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config, ProjectConfig, ResolvedConfig } from "../../config/types.ts";
import type { AppEnv } from "../../register/index.ts";
import type { Law } from "../laws/law.ts";
import { tenantIdOf } from "../tenant.ts";
import {
  type ForgetLedgerSource,
  openForgetLedger,
  physicalStoreOf,
  storeOf,
} from "./forget-ledger.ts";
import { keySourcesOf } from "./key-hierarchy.ts";
import { openTenantKeyStore, type TenantKeySource } from "./tenant-key-source.ts";

// How many tenants a page of a tenant key store lists.
const PAGE = 500;

export interface UnreachedTenant {
  readonly tenant: string;
  /**
   * Why its configuration, its forget ledger's store or its tenant key store could not be read.
   */
  readonly error: unknown;
}

export interface OpenedForgetLedger {
  readonly ledger: ForgetLedger;
  readonly source: ForgetLedgerSource;
}

export interface ReachedKeyStore {
  readonly source: TenantKeySource;
  // The storage of the configuration it was read through, which opening it checks it against.
  readonly storage: AdapterDefinition;
  // The tenant whose configuration it was read through.
  readonly namedBy: string;
  // Whether that configuration names it among `formerTenantKeys` rather than as `tenantKeys`.
  readonly former: boolean;
  // What tells it apart, as `physicalStoreOf` reads it.
  readonly store: unknown;
  readonly tenants: readonly string[];
}

export interface ReachTenantsArgs {
  readonly config: ProjectConfig;
  // Those the caller's app is under, which judge each configuration reached, as its start would.
  readonly laws: readonly Law[];
  readonly env: AppEnv;
  readonly first: string;
  readonly firstConfig: Config;
  // The first tenant's forget ledger, opened as the caller requires it; closed once read.
  readonly firstLedger?: OpenedForgetLedger;
  readonly tenants: readonly string[];
  // Whether each reached tenant's ledger is opened to tell its store by what the ledger says, as
  // by default; otherwise a definition is one store by object, opened once.
  readonly physical?: boolean;
  // The tenants a forget ledger's store lists, `store` as `physicalStoreOf` tells it, opened from
  // `source` for `through`, whose configuration names it among `formerForgetLedgers` when
  // `former`: the caller decides what one that cannot list means.
  readonly listLedger: (
    ledger: ForgetLedger,
    source: ForgetLedgerSource,
    store: unknown,
    through: string,
    former: boolean,
  ) => Promise<readonly string[]>;
}

export interface ReachedTenants {
  // Every tenant reached whose configuration resolved, though its stores could not be read.
  readonly configs: ReadonlyMap<string, ResolvedConfig>;
  readonly inLedgers: ReadonlySet<string>;
  // The store, as `physicalStoreOf` tells it, of the forget ledger each reached tenant's
  // configuration names.
  readonly ledgers: ReadonlyMap<string, unknown>;
  // The stores of the forget ledgers each reached tenant's configuration names among
  // `formerForgetLedgers`.
  readonly formerLedgers: ReadonlyMap<string, ReadonlySet<unknown>>;
  // In the order read, each store once: the first tenant's first.
  readonly keyStores: readonly ReachedKeyStore[];
  // The store, as `physicalStoreOf` tells it, of the tenant key store each reached tenant's
  // configuration names.
  readonly keyStoresOf: ReadonlyMap<string, unknown>;
  readonly unreached: readonly UnreachedTenant[];
}

export interface ReachTenantsFunction {
  (args: ReachTenantsArgs): Promise<ReachedTenants>;
}

export interface TenantKeySourceOfFunction {
  (config: ResolvedConfig): TenantKeySource | null;
}

// The tenant key store a configuration names, its storage's own for `memory()`.
export const tenantKeySourceOf: TenantKeySourceOfFunction = ({ storage, runtime }) =>
  isAdapter(storage)
    ? keySourcesOf({ storage, personalData: runtime.personalData }).tenantKeys
    : runtime.personalData.tenantKeys;

// Each store is read once, by what it is: an adapter's, which is one store whichever tenant opens
// it, before it is opened, and a definition's, which may open another for every tenant, once it is,
// by what the ledger or the tenant key store says; a tenant's former stores after those in force.
// A database that holds a forget ledger and tenant keys is read as both, since each lists other
// tenants. What fails for the first tenant rejects, but a former ledger; any other tenant's failure
// is in `unreached`.
export const reachTenants: ReachTenantsFunction = async ({
  config,
  laws,
  env,
  first,
  firstConfig,
  firstLedger,
  tenants,
  physical = true,
  listLedger,
}) => {
  const reached = new Set<string>([first]);
  const queue: string[] = [];
  const reach = (tenant: string): void => {
    if (reached.has(tenant)) return;
    reached.add(tenant);
    queue.push(tenant);
  };
  const ledgersRead = new Set<unknown>();
  // Of each source read, the store its ledgers keep their entries in: what another tenant naming
  // it reads, when the source is one store whoever opens it.
  const adapterStores = new Map<unknown, unknown>();
  const ledgers = new Map<string, unknown>();
  const formerLedgers = new Map<string, Set<unknown>>();
  const keysRead = new Set<unknown>();
  // Of each tenant key source opened, the store it opened: what another tenant naming the same
  // source reads without opening it again.
  const keySources = new Map<unknown, unknown>();
  const keyStoresOf = new Map<string, unknown>();
  const configs = new Map<string, ResolvedConfig>();
  const inLedgers = new Set<string>();
  const keyStores: ReachedKeyStore[] = [];

  // Lists the ledger's store, unless read already, and closes the ledger.
  const readLedger = async (
    tenant: string,
    { ledger, source }: OpenedForgetLedger,
    former: boolean,
  ) => {
    try {
      const store = physical ? physicalStoreOf(ledger, source) : storeOf(source);
      adapterStores.set(storeOf(source), store);
      named(tenant, store, former);
      if (ledgersRead.has(store)) return;
      ledgersRead.add(store);
      for (const each of await listLedger(ledger, source, store, tenant, former)) {
        inLedgers.add(each);
        reach(each);
      }
    } finally {
      await ledger.close?.();
    }
  };
  const named = (tenant: string, store: unknown, former: boolean): void => {
    if (!former) {
      ledgers.set(tenant, store);
      return;
    }
    const held = formerLedgers.get(tenant) ?? new Set<unknown>();
    held.add(store);
    formerLedgers.set(tenant, held);
  };
  const visitLedger = async (
    tenant: string,
    resolved: ResolvedConfig,
    source: ForgetLedgerSource,
    former: boolean,
  ) => {
    const known =
      source.kind === "bounda-adapter" || !physical
        ? adapterStores.get(storeOf(source))
        : undefined;
    if (known !== undefined) {
      named(tenant, known, former);
      return;
    }
    await readLedger(
      tenant,
      {
        ledger: await openForgetLedger({
          source,
          storage: resolved.storage,
          env,
          tenant,
          keepForMs: resolved.runtime.personalData.forgetLedger?.keepForMs ?? undefined,
          reconcileEveryMs: resolved.runtime.personalData.forgetLedger?.reconcileEveryMs,
        }),
        source,
      },
      former,
    );
  };
  // Lists the store, unless read already, and resolves to what tells it apart.
  const readTenantKeys = async (
    namedBy: string,
    source: TenantKeySource,
    storage: AdapterDefinition,
    former: boolean,
  ): Promise<unknown> => {
    const known = keySources.get(storeOf(source));
    if (known !== undefined) return known;
    const store = await openTenantKeyStore({ source, storage, env });
    const physical = physicalStoreOf(store, source);
    const listed: string[] = [];
    try {
      keySources.set(storeOf(source), physical);
      if (keysRead.has(physical)) return physical;
      keysRead.add(physical);
      let cursor: string | null = null;
      do {
        const page = await store.list({ cursor, limit: PAGE });
        for (const each of page.tenants) {
          listed.push(each);
          reach(each);
        }
        cursor = page.cursor;
      } while (cursor !== null);
    } finally {
      await store.close?.();
    }
    keyStores.push({ source, storage, namedBy, former, store: physical, tenants: listed });
    return physical;
  };
  // The ledger its configuration names, `given` opened already, then its former ones.
  const visit = async (tenant: string, tenantConfig: Config, given?: OpenedForgetLedger) => {
    let resolved: ResolvedConfig;
    try {
      resolved = resolveConfig(tenantConfig, laws, tenant);
      configs.set(tenant, resolved);
      const keys = tenantKeySourceOf(resolved);
      if (keys !== null) {
        keyStoresOf.set(tenant, await readTenantKeys(tenant, keys, resolved.storage, false));
      }
      for (const former of resolved.runtime.personalData.formerTenantKeys) {
        await readTenantKeys(tenant, former, resolved.storage, true);
      }
    } catch (error) {
      await given?.ledger.close?.();
      throw error;
    }
    const { forgetLedger, formerForgetLedgers } = resolved.runtime.personalData;
    if (given !== undefined) await readLedger(tenant, given, false);
    else if (forgetLedger !== null) await visitLedger(tenant, resolved, forgetLedger.store, false);
    // A former store that cannot be read leaves the tenant's others to read, the starting one's too:
    // what a ledger left behind lacks must not stop a walk that reaches tenant keys.
    for (const former of formerForgetLedgers) {
      try {
        await visitLedger(tenant, resolved, former, true);
      } catch (error) {
        unreached.push({ tenant, error });
      }
    }
  };

  const unreached: UnreachedTenant[] = [];
  await visit(first, firstConfig, firstLedger);
  for (const tenant of tenants) reach(tenantIdOf(tenant));

  // An array's iterator reads its length at every step, so this goes on through what `reach` adds.
  for (const tenant of queue) {
    try {
      await visit(tenant, configForTenant({ config, tenant }));
    } catch (error) {
      unreached.push({ tenant, error });
    }
  }
  return { configs, inLedgers, ledgers, formerLedgers, keyStores, keyStoresOf, unreached };
};
