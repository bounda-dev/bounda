import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  StoredFileKey,
  TenantKeyStore,
  VersionedTenantKeyRecord,
} from "../../adapter/storage/tenant-key-store.ts";
import { configForTenant } from "../../config/define-config.ts";
import { resolveConfig } from "../../config/schema.ts";
import type {
  Config,
  ErrorText,
  ProjectConfig,
  ProjectTenants,
  ResolvedConfig,
} from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type { CallOutcome, TenantKeyCopyAccess } from "../../modules/audit.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { lawsGiven } from "../laws/declared.ts";
import type { Law } from "../laws/law.ts";
import { guardedLogger } from "../shared/guarded-logger.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { tenantIdOf } from "../tenant.ts";
import { accessLogOf, checked, type RecordAccess } from "./access.ts";
import { physicalStoreOf, storeOf } from "./forget-ledger.ts";
import { mastersIn, underPrevious, wrappingMasters } from "./master-rotation.ts";
import { openTenantKeyStore, type TenantKeySource } from "./tenant-key-source.ts";
import {
  type ReachedKeyStore,
  reachTenants,
  tenantKeySourceOf,
  type UnreachedTenant,
} from "./tenant-reach.ts";

// How many times a removal that lost the race to another writer reads both records again.
const REMOVE_ATTEMPTS = 5;

// How many tenants a page of a tenant key store lists.
const PAGE = 500;

/**
 * What the tenant key store a tenant's own configuration names holds of it, against a copy of its
 * record in another store: its `forgotten` forgetting, a live record while the copy holds the
 * tenant's forgetting, the tenant made `anew` after it was forgotten, every key the copy holds, or
 * retired it (`holds`), not all of them (`differs`), or no record at all, or the configuration
 * names no store (`lacks`).
 */
export type NamedTenantKeys = "forgotten" | "anew" | "holds" | "differs" | "lacks";

/**
 * A tenant's record in a tenant key store its own configuration does not name, as a move of the
 * tenant to another store leaves behind.
 */
export interface StaleTenantKey {
  readonly tenant: string;
  /**
   * A tenant whose configuration names the store that holds the copy: the first it was reached
   * through.
   */
  readonly namedBy: string;
  /**
   * Whether that configuration names it among `formerTenantKeys`, rather than as `tenantKeys`.
   */
  readonly former: boolean;
  readonly named: NamedTenantKeys;
  /**
   * What the copy holds and the record in the store the tenant's configuration names does not: the
   * ids of versions of its key, and of keys of its database files. Removing the copy leaves what
   * was encrypted under them unreadable.
   */
  readonly lost: {
    readonly versions: readonly string[];
    readonly files: readonly string[];
  };
  /**
   * What the copy holds that the store the tenant's configuration names has retired: the ids of
   * versions of its key, and of keys of its database files. Removing the copy loses none of them,
   * since nothing the tenant keeps is encrypted under them any more.
   */
  readonly retired: {
    readonly versions: readonly string[];
    readonly files: readonly string[];
  };
}

/**
 * A tenant whose record a reached store holds, and that could not be read or judged.
 */
export interface FailedTenantKey {
  readonly tenant: string;
  readonly error: unknown;
}

export interface TenantKeyStoresArgs {
  /**
   * What `bounda.config.ts` exports, as `loadProject` gives it in `projectConfig`: one
   * configuration, or a function of the tenant, called for every tenant reached.
   */
  readonly config: ProjectConfig;
  /**
   * The environment the key wrappers and the stores read, such as `process.env`.
   */
  readonly env: AppEnv;
  /**
   * The tenant to start from. Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * Tenants to reach beside those the stores list, as the `tenants` export of `bounda.config.ts`
   * names them, `loadProject`'s `tenants()`.
   */
  readonly tenants?: readonly string[];
  /**
   * The privacy laws the app is under, as its `bounda.personal-data.ts` names them: each judges
   * where the configuration keeps every store, as the app's start does. Defaults to the GDPR alone,
   * as for an app without that file. Refused with `ConfigurationError` when it names none, a law
   * Bounda does not admit, or one twice.
   */
  readonly laws?: readonly PrivacyLaw[];
}

/**
 * What every tenant key store the configuration can name holds, as `inspectTenantKeys` reads it.
 */
export interface TenantKeysInspection {
  /**
   * How many tenant key stores were read, each told apart by what its `storeId` says, or else by
   * its adapter's kind and options, or its definition: one store two configurations build as two
   * definitions without a `storeId` counts twice.
   */
  readonly stores: number;
  /**
   * The tenants a version of whose key, in any store read, or a key of whose files a forgetting
   * keeps, is wrapped under another master key than their configuration's in force, in code-point
   * order: what `rewrapTenantKeys` has left to rewrap, and what must be none before the previous
   * master keys go.
   */
  readonly underPreviousMaster: readonly string[];
  /**
   * Every copy of a tenant's record in a store its configuration does not name, by tenant in
   * code-point order.
   */
  readonly stale: readonly StaleTenantKey[];
  /**
   * The tenants whose record could not be read or judged, in code-point order.
   */
  readonly failed: readonly FailedTenantKey[];
  /**
   * The tenants reached whose configuration or stores could not be read: a store only they name
   * may hold more.
   */
  readonly unreached: readonly UnreachedTenant[];
}

export interface InspectTenantKeysFunction {
  (args: TenantKeyStoresArgs): Promise<TenantKeysInspection>;
}

/**
 * The tenants a project serves, as `listTenants` finds them.
 */
export interface ListedTenants {
  /**
   * Every tenant, none forgotten, whose key the store its own configuration names holds, in
   * code-point order.
   */
  readonly tenants: readonly string[];
  /**
   * The tenants whose record could not be read, in code-point order.
   */
  readonly failed: readonly FailedTenantKey[];
  /**
   * The tenants reached whose configuration or stores could not be read: a store only they name
   * may hold more.
   */
  readonly unreached: readonly UnreachedTenant[];
}

export interface ListTenantsFunction {
  (args: TenantKeyStoresArgs): Promise<ListedTenants>;
}

export interface RemoveStaleTenantKeysArgs extends TenantKeyStoresArgs {
  /**
   * The tenants whose copies to remove; every tenant's without it.
   */
  readonly only?: readonly string[];
  /**
   * Removes a copy that holds keys the store the tenant's configuration names neither holds nor
   * retired, as another lineage of keys does: what was encrypted under them, a backup or the
   * database the copy belonged to, opens no more. Without it such a copy is refused.
   */
  readonly despiteLostKeys?: boolean;
  /**
   * Removes a copy holding the tenant's forgetting while the store its configuration names holds a
   * live record of it, the tenant made anew since: the copy is the only trace of that forgetting
   * among the stores, so remove it only for a tenant meant to live again, and forget one that is
   * not instead, after which its copy goes. Without it such a copy is refused.
   */
  readonly despiteForgetting?: boolean;
  /**
   * The project's registry: its `bounda.audit.ts` receives a record of each copy judged, with the
   * copy's tenant, as an app's access log does. Left out, or without `bounda.audit.ts`, the records
   * go to `logger` at `info`. The privacy laws its `bounda.personal-data.ts` names judge where each
   * configuration reached keeps its stores, the GDPR alone when it has no such file; without a
   * registry, `laws` do.
   */
  readonly registry?: Registry | undefined;
  readonly logger: Logger;
  /**
   * Whether a log line quotes the error it names, as `runtime.telemetry.errorText` says for an app:
   * what the host resolves, such as `BOUNDA_ERROR_TEXT`. Defaults to `"omit"`.
   */
  readonly errorText?: ErrorText | undefined;
  /**
   * Who removes them, named in each record, as `as` names who acts.
   */
  readonly actor?: string | undefined;
}

/**
 * A copy of a tenant's record that could not be removed, and why.
 */
export interface RefusedStaleTenantKey {
  readonly tenant: string;
  readonly namedBy: string;
  readonly former: boolean;
  /**
   * Whether the copy was moved into the store the tenant's configuration names before it was left.
   */
  readonly moved: boolean;
  /**
   * What the store the tenant's configuration names held of it as the copy was judged, `anew` for
   * a copy of its forgetting against a live record; `null` when it was left before it was judged.
   */
  readonly named: NamedTenantKeys | null;
  readonly error: unknown;
}

/**
 * A copy of a tenant's record that was removed.
 */
export interface RemovedTenantKeyCopy extends StaleTenantKey {
  /**
   * Whether the copy was the tenant's only record: moved first into the store its configuration
   * names, which held none, and judged against it there.
   */
  readonly moved: boolean;
}

export interface RemovedStaleTenantKeys {
  /**
   * The copies removed, by tenant in code-point order.
   */
  readonly removed: readonly RemovedTenantKeyCopy[];
  /**
   * The copies left, and the tenants whose record could not be read, by tenant in code-point order.
   */
  readonly refused: readonly RefusedStaleTenantKey[];
  /**
   * The tenants reached whose configuration or stores could not be read: a store only they name
   * may hold copies too.
   */
  readonly unreached: readonly UnreachedTenant[];
}

export interface RemoveStaleTenantKeysFunction {
  (args: RemoveStaleTenantKeysArgs): Promise<RemovedStaleTenantKeys>;
}

const keyOf = (first: string, second: string): string => `${first}\u0000${second}`;

const fileKeysOf = (record: VersionedTenantKeyRecord): readonly StoredFileKey[] => [
  ...(record.files ?? []),
  ...(record.forgotten?.files ?? []),
];

interface Where {
  readonly tenant: string;
  readonly namedBy: string;
  readonly former: boolean;
}

// A version is the same key only under the same id and check value; a file key, the same database's
// key under the same id. What the named record retired is not lost: nothing is encrypted under it.
const differenceOf = (
  copy: VersionedTenantKeyRecord,
  named: VersionedTenantKeyRecord | null,
): Pick<StaleTenantKey, "lost" | "retired"> => {
  const versions = new Set(named?.keys.map(({ kid, fingerprint }) => keyOf(kid, fingerprint)));
  const retiredVersions = new Set(
    named?.retiredKeys?.map(({ kid, fingerprint }) => keyOf(kid, fingerprint)),
  );
  const files = new Set(
    named === null ? null : fileKeysOf(named).map(({ database, id }) => keyOf(database, id)),
  );
  const retiredFiles = new Set(named?.retiredFiles?.map(({ database, id }) => keyOf(database, id)));
  const missing = {
    versions: copy.keys.filter(({ kid, fingerprint }) => !versions.has(keyOf(kid, fingerprint))),
    files: fileKeysOf(copy).filter(({ database, id }) => !files.has(keyOf(database, id))),
  };
  const isRetired = {
    version: ({ kid, fingerprint }: { readonly kid: string; readonly fingerprint: string }) =>
      retiredVersions.has(keyOf(kid, fingerprint)),
    file: ({ database, id }: StoredFileKey) => retiredFiles.has(keyOf(database, id)),
  };
  const lost = {
    versions: missing.versions.filter((key) => !isRetired.version(key)).map(({ kid }) => kid),
    files: missing.files.filter((key) => !isRetired.file(key)).map(({ id }) => id),
  };
  const retired = {
    versions: missing.versions.filter(isRetired.version).map(({ kid }) => kid),
    files: missing.files.filter(isRetired.file).map(({ id }) => id),
  };
  return { lost, retired };
};

const holdsAll = ({ versions, files }: StaleTenantKey["lost"]): boolean =>
  versions.length === 0 && files.length === 0;

const judge = (
  { tenant, namedBy, former }: Where,
  copy: VersionedTenantKeyRecord,
  named: VersionedTenantKeyRecord | null,
): StaleTenantKey => {
  const { lost, retired } = differenceOf(copy, named);
  const state: NamedTenantKeys =
    named === null
      ? "lacks"
      : named.forgotten !== null
        ? "forgotten"
        : copy.forgotten !== null
          ? "anew"
          : holdsAll(lost)
            ? "holds"
            : "differs";
  return { tenant, namedBy, former, named: state, lost, retired };
};

interface Opener {
  // Each store opened once, by what tells it apart, and closed by `close`.
  readonly open: (source: TenantKeySource, storage: AdapterDefinition) => Promise<TenantKeyStore>;
  readonly close: () => Promise<void>;
}

interface Walked extends Opener {
  readonly configs: ReadonlyMap<string, ResolvedConfig>;
  readonly keyStores: readonly ReachedKeyStore[];
  // The store each tenant's configuration names, as `physicalStoreOf` tells it.
  readonly keyStoresOf: ReadonlyMap<string, unknown>;
  readonly unreached: readonly UnreachedTenant[];
}

// A source is opened once; of two sources that open one store, the second's is closed for the
// first's.
const openerIn = (env: AppEnv): Opener => {
  const bySource = new Map<unknown, Promise<TenantKeyStore>>();
  const byStore = new Map<unknown, TenantKeyStore>();
  return {
    open: (source, storage) => {
      const known = bySource.get(storeOf(source));
      if (known !== undefined) return known;
      const opening = (async () => {
        const store = await openTenantKeyStore({ source, storage, env });
        const physical = physicalStoreOf(store, source);
        const same = byStore.get(physical);
        if (same !== undefined) {
          await store.close?.();
          return same;
        }
        byStore.set(physical, store);
        return store;
      })();
      bySource.set(storeOf(source), opening);
      return opening;
    },
    close: async () => {
      for (const store of byStore.values()) await store.close?.();
    },
  };
};

// Under `laws` in place of those `args` names, for a caller that has the app's own.
const walk = async (
  { config, env, tenant: named, tenants = [], laws: names }: TenantKeyStoresArgs,
  laws: readonly Law[] = lawsGiven({ laws: names }),
): Promise<Walked> => {
  const first = tenantIdOf(named);
  const { configs, keyStores, keyStoresOf, unreached } = await reachTenants({
    config,
    laws,
    env,
    first,
    firstConfig: configForTenant({ config, tenant: first }),
    tenants,
    // A ledger that cannot list its tenants only adds none to reach.
    listLedger: async (ledger) => (await ledger.tenants?.()) ?? [],
  });
  return { configs, keyStores, keyStoresOf, unreached, ...openerIn(env) };
};

// The stores one tenant's own configuration names, its own and its former ones, read for that
// tenant alone: all an app without `project` reaches, and all a Durable Object's
// configuration, the same for every tenant, can name.
const ownWalk = async (config: ResolvedConfig, env: AppEnv, tenant: string): Promise<Walked> => {
  const opener = openerIn(env);
  const keyStores: ReachedKeyStore[] = [];
  const keyStoresOf = new Map<string, unknown>();
  const unreached: UnreachedTenant[] = [];
  const named = tenantKeySourceOf(config);
  const { formerTenantKeys } = config.runtime.personalData;
  // With no former store, the named one is the only store, and holds no copy.
  const sources =
    formerTenantKeys.length === 0
      ? []
      : [
          ...(named === null ? [] : [{ source: named, former: false }]),
          ...formerTenantKeys.map((source) => ({ source, former: true })),
        ];
  for (const { source, former } of sources) {
    let physical: unknown;
    try {
      physical = physicalStoreOf(await opener.open(source, config.storage), source);
    } catch (error) {
      unreached.push({ tenant, error });
      // Without its own store, no copy can be judged.
      if (former) continue;
      break;
    }
    if (!former) keyStoresOf.set(tenant, physical);
    keyStores.push({
      source,
      storage: config.storage,
      namedBy: tenant,
      former,
      store: physical,
      tenants: [tenant],
    });
  }
  return {
    configs: new Map([[tenant, config]]),
    keyStores,
    keyStoresOf,
    unreached,
    ...opener,
  };
};

interface Owned {
  readonly tenant: string;
  readonly resolved: ResolvedConfig;
  // The store its configuration names, `null` for none.
  readonly named: TenantKeySource | null;
  // Whether `named` is another store than the one its record was found in.
  readonly stale: boolean;
}

// The tenants a store lists whose configuration resolved: the others are in `unreached` already.
const ownedIn = ({ store, tenants }: ReachedKeyStore, walked: Walked): readonly Owned[] =>
  tenants.flatMap((tenant) => {
    const resolved = walked.configs.get(tenant);
    if (resolved === undefined) return [];
    const named = tenantKeySourceOf(resolved);
    return [
      {
        tenant,
        resolved,
        named,
        // `keyStoresOf` holds no store for a configuration that names none.
        stale: walked.keyStoresOf.get(tenant) !== store,
      },
    ];
  });

const namedRecord = async (
  walked: Walked,
  { tenant, resolved, named }: Owned,
): Promise<VersionedTenantKeyRecord | null> =>
  named === null ? null : (await walked.open(named, resolved.storage)).get(tenant);

const byTenant = <T extends { readonly tenant: string }>(list: T[]): T[] =>
  list.sort((a, b) => codePointOrder(a.tenant, b.tenant));

const NO_WRAPPER = (tenant: string): ConfigurationError =>
  runtimeText(
    new ConfigurationError(
      `Tenant ${tenant}'s key is wrapped under a master key, and its configuration names no runtime.personalData.keyWrapper`,
    ),
  );

/**
 * Reads every tenant key store the configuration can name, writing nothing: the tenants whose keys
 * a rotation of the master key has left under a previous one, and every copy of a tenant's record
 * in a store its configuration does not name. What `bounda tenant-key status` prints. It starts
 * from `tenant` and those `tenants` names, and reaches every tenant the tenant key store, the
 * former ones and the forget ledger's store of each reached tenant's configuration list, as
 * `rewrapTenantKeys` does, reading each store once; each tenant's record is judged against its
 * own configuration's key wrapper. Rejects when the starting tenant's stores cannot be listed; any
 * other failure is in `failed` or `unreached`.
 */
export const inspectTenantKeys: InspectTenantKeysFunction = async (args) => {
  const walked = await walk(args);
  const masterOf = mastersIn(args.env);
  const under = new Set<string>();
  const stale: StaleTenantKey[] = [];
  const failed = new Map<string, unknown>();
  const fail = (tenant: string, error: unknown): void => {
    if (!failed.has(tenant)) failed.set(tenant, error);
  };
  try {
    for (const reached of walked.keyStores) {
      const owned = ownedIn(reached, walked);
      let store: TenantKeyStore;
      try {
        store = await walked.open(reached.source, reached.storage);
      } catch (error) {
        for (const { tenant } of owned) fail(tenant, error);
        continue;
      }
      for (const each of owned) {
        const { tenant, resolved } = each;
        try {
          const record = await store.get(tenant);
          if (record === null) continue;
          const definition = resolved.runtime.personalData.keyWrapper;
          if (definition === null) {
            if (wrappingMasters(record).length > 0) fail(tenant, NO_WRAPPER(tenant));
          } else if (underPrevious(record, await masterOf(definition))) {
            under.add(tenant);
          }
          if (each.stale) {
            const { namedBy, former } = reached;
            stale.push(judge({ tenant, namedBy, former }, record, await namedRecord(walked, each)));
          }
        } catch (error) {
          fail(tenant, error);
        }
      }
    }
  } finally {
    await walked.close();
  }
  return {
    stores: walked.keyStores.length,
    underPreviousMaster: [...under].sort(codePointOrder),
    stale: byTenant(stale),
    failed: byTenant([...failed].map(([tenant, error]) => ({ tenant, error }))),
    unreached: walked.unreached,
  };
};

/**
 * Lists every tenant that holds personal data, writing nothing, for work to do on each, such as
 * `bounda personal-data changes --all-tenants`: an app of a tenant that marks any keeps a key for
 * it. Reaches the tenants as `inspectTenantKeys` does, and rejects as it does.
 */
export const listTenants: ListTenantsFunction = async (args) => {
  const walked = await walk(args);
  const tenants: string[] = [];
  const failed: FailedTenantKey[] = [];
  try {
    for (const reached of walked.keyStores) {
      for (const { tenant, stale } of ownedIn(reached, walked)) {
        if (stale) continue;
        try {
          const record = await (await walked.open(reached.source, reached.storage)).get(tenant);
          if (record !== null && record.forgotten === null) tenants.push(tenant);
        } catch (error) {
          failed.push({ tenant, error });
        }
      }
    }
  } finally {
    await walked.close();
  }
  return {
    tenants: [...new Set(tenants)].sort(codePointOrder),
    failed: byTenant(failed),
    unreached: walked.unreached,
  };
};

const refusal = (message: string): ConfigurationError =>
  runtimeText(new ConfigurationError(message));

const storeText = ({ namedBy, former }: Omit<Where, "tenant">): string =>
  `${namedBy}'s configuration names${former ? " among its former ones" : ""}`;

interface Despite {
  readonly lostKeys: boolean;
  readonly forgetting: boolean;
}

const refuseAnew = (judged: StaleTenantKey, { forgetting }: Despite): void => {
  const { tenant, named } = judged;
  if (named !== "anew" || forgetting) return;
  throw refusal(
    `The copy of tenant ${tenant}'s key in the tenant key store ${storeText(judged)} holds its forgetting, and the store ${tenant}'s own configuration names holds a live record of it, made anew since: forget ${tenant} if it is not meant to live again, after which the copy goes, or remove the copy despite its forgetting`,
  );
};

const refuseLost = (judged: StaleTenantKey, { lostKeys }: Despite): void => {
  const { tenant, named, lost } = judged;
  if (named !== "differs" || lostKeys) return;
  const held = [
    ...(lost.versions.length === 0 ? [] : [`versions ${lost.versions.join(", ")}`]),
    ...(lost.files.length === 0 ? [] : [`file keys ${lost.files.join(", ")}`]),
  ].join(" and ");
  throw refusal(
    `The copy of tenant ${tenant}'s key in the tenant key store ${storeText(judged)} holds ${held}, which the store ${tenant}'s own configuration names neither holds nor retired: what was encrypted under them opens with nothing else. Remove it despite them only once nothing needs them`,
  );
};

// Proves the two stores apart before removing: a store told apart from another only as two
// definitions, or by options JSON cannot write, may be the same one, and removing the copy would
// then remove the tenant's own record. Writing the copy again over its revision moves the named
// record's revision too exactly when they are one store. A store each tenant's own writer alone
// writes, as KV is, is written by the tenant's own app alone.
const removeCopy = async (
  store: TenantKeyStore,
  namedStore: () => Promise<TenantKeyStore | null>,
  at: Where,
  despite: Despite,
  ownWriter: boolean,
  removing: () => void,
  judging: (named: NamedTenantKeys) => void,
): Promise<StaleTenantKey | null> => {
  const { tenant } = at;
  if (store.oneWriterPerTenant === true && !ownWriter) {
    throw refusal(
      `The copy of tenant ${tenant}'s key is in the tenant key store ${storeText(at)}, which each tenant's own writer alone writes, as KV is: ${tenant}'s own app removes it, through removeKeyCopies, its forgetting or, on Cloudflare, createWorker's scheduled`,
    );
  }
  const other = await namedStore();
  for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
    const copy = await store.get(tenant);
    if (copy === null) return null;
    const named = other === null ? null : { store: other, record: await other.get(tenant) };
    const judged = judge(at, copy, named?.record ?? null);
    judging(judged.named);
    if (named === null || named.record === null) {
      throw refusal(
        `The copy of tenant ${tenant}'s key in the tenant key store ${storeText(at)} is the only one: the store ${tenant}'s own configuration names holds no record of it, so removing it would leave its data nothing to open with`,
      );
    }
    refuseAnew(judged, despite);
    refuseLost(judged, despite);
    const { revision, ...held } = copy;
    if (!(await store.put(tenant, held, revision))) continue;
    const again = await named.store.get(tenant);
    if (again?.revision === named.record.revision) {
      removing();
      if (await store.remove(tenant, revision + 1)) return judged;
      continue;
    }
    if (again?.revision === revision + 1) {
      throw refusal(
        `The tenant key store ${storeText(at)} and the one ${tenant}'s names answer as one store, told apart only by how each configuration builds it: ${tenant}'s record there stays`,
      );
    }
  }
  throw refusal(
    `Tenant ${tenant}'s records kept changing while its copy in the tenant key store ${storeText(at)} was removed`,
  );
};

interface RemoveFromArgs {
  // The tenants whose copies to remove, `null` for every tenant's.
  readonly wanted: ReadonlySet<string> | null;
  readonly despite: Despite;
  // Whether the caller is the app of the one tenant `wanted` names, the one writer of its record.
  readonly ownWriter: boolean;
  // Where each copy judged is recorded, `null` for a forgetting that counts them in its own.
  readonly record: RecordCopy | null;
}

interface RecordCopy {
  (
    tenant: string,
    outcome: CallOutcome,
    error: unknown,
    detail: TenantKeyCopyAccess["detail"],
  ): Promise<void>;
}

const NOT_JUDGED = { named: null, lost: null, retired: null } as const;

interface Copy {
  readonly reached: ReachedKeyStore;
  readonly record: VersionedTenantKeyRecord;
}

const copyText = ({ reached }: Copy): string => `the tenant key store ${storeText(reached)}`;

// A forgetting moves first, since no copy of the keys before it may undo it; else a copy holding
// every key the others hold, or retired it, which leaves the others removable as the same key.
const copyToMove = (tenant: string, copies: readonly Copy[]): Copy => {
  const forgotten = copies.find(({ record }) => record.forgotten !== null);
  if (forgotten !== undefined) return forgotten;
  const covering = copies.find((one) =>
    copies.every((other) => holdsAll(differenceOf(other.record, one.record).lost)),
  );
  if (covering !== undefined) return covering;
  throw refusal(
    `The copies of tenant ${tenant}'s key in ${copies.map(copyText).join(" and ")} hold different keys, none every key the others hold, and the store ${tenant}'s own configuration names holds no record of it: name among formerTenantKeys only the store whose copy belongs to its database until that copy has moved, then the others again`,
  );
};

interface Moves {
  // The store, as `physicalStoreOf` tells it, each tenant's moved copy was in.
  readonly from: ReadonlyMap<string, unknown>;
  // Why each tenant's copies could not move, and whether the named store was read to hold none.
  readonly refused: ReadonlyMap<string, { readonly error: unknown; readonly lacks: boolean }>;
}

// Moves each wanted tenant's whole record, while the store its configuration names holds none, from
// a store the walk reaches into that one: the copy is then judged against it as any other. Nothing
// moves while a store is not read, which may hold the tenant's forgetting.
const moveOnlyCopies = async (
  walked: Walked,
  wanted: ReadonlySet<string> | null,
  ownWriter: boolean,
): Promise<Moves> => {
  const stale = new Map<string, { readonly owned: Owned; readonly reached: ReachedKeyStore[] }>();
  for (const reached of walked.keyStores) {
    for (const owned of ownedIn(reached, walked)) {
      if (!owned.stale || (wanted !== null && !wanted.has(owned.tenant))) continue;
      const known = stale.get(owned.tenant) ?? { owned, reached: [] };
      known.reached.push(reached);
      stale.set(owned.tenant, known);
    }
  }
  const from = new Map<string, unknown>();
  const refused = new Map<string, { readonly error: unknown; readonly lacks: boolean }>();
  const [unread] = walked.unreached;
  for (const { owned, reached } of stale.values()) {
    const { tenant, resolved, named } = owned;
    if (named === null) continue;
    let lacks = false;
    try {
      const target = await walked.open(named, resolved.storage);
      if ((await target.get(tenant)) !== null) continue;
      lacks = true;
      if (unread !== undefined) {
        throw refusal(
          `The store ${tenant}'s own configuration names holds no record of its key, and the stores ${unread.tenant}'s configuration names could not be listed, which may hold its forgetting: no copy of it moves until they are`,
        );
      }
      const copies: Copy[] = [];
      for (const each of reached) {
        const record = await (await walked.open(each.source, each.storage)).get(tenant);
        if (record !== null) copies.push({ reached: each, record });
      }
      if (copies.length === 0) continue;
      const moving = copyToMove(tenant, copies);
      if (target.oneWriterPerTenant === true && !ownWriter) {
        throw refusal(
          `The only record of tenant ${tenant}'s key is in ${copyText(moving)}, and the store its own configuration names, which holds none, is one each tenant's own writer alone writes, as KV is: ${tenant}'s own app moves it there when it starts, through removeKeyCopies or, on Cloudflare, createWorker's scheduled`,
        );
      }
      const { revision: _, ...held } = moving.record;
      // Lost to a record written meanwhile, the copies are judged against that one.
      if (await target.put(tenant, held, null)) from.set(tenant, moving.reached.store);
    } catch (error) {
      refused.set(tenant, { error, lacks });
    }
  }
  return { from, refused };
};

const counted = ({ versions, files }: StaleTenantKey["lost"]) => ({
  versions: versions.length,
  files: files.length,
});

// Moves each tenant's only record into the store its configuration names, then removes the copies
// the walk reaches, and closes it. Every copy judged is recorded once it was; a record of a change
// the hook fails to take rejects the call once every copy is judged, as the copies moved and
// removed meanwhile stay so.
const removeFrom = async (
  walked: Walked,
  { wanted, despite, ownWriter, record }: RemoveFromArgs,
): Promise<RemovedStaleTenantKeys> => {
  const removed: RemovedTenantKeyCopy[] = [];
  const refused: RefusedStaleTenantKey[] = [];
  const unrecorded: unknown[] = [];
  const recorded = async (
    tenant: string,
    outcome: CallOutcome,
    error: unknown,
    detail: Omit<TenantKeyCopyAccess["detail"], "despiteLostKeys" | "despiteForgetting">,
  ): Promise<void> => {
    const asked = { despiteLostKeys: despite.lostKeys, despiteForgetting: despite.forgetting };
    await record?.(tenant, outcome, error, { ...asked, ...detail }).catch((failure: unknown) => {
      unrecorded.push(failure);
    });
  };
  const left = async (
    where: Where,
    { moved, named }: Pick<RefusedStaleTenantKey, "moved" | "named">,
    error: unknown,
    outcome: CallOutcome,
  ): Promise<void> => {
    const { tenant, namedBy, former } = where;
    refused.push({ tenant, namedBy, former, moved, named, error });
    await recorded(tenant, outcome, error, { namedBy, former, moved, ...NOT_JUDGED });
  };
  try {
    const moves = await moveOnlyCopies(walked, wanted, ownWriter);
    for (const reached of walked.keyStores) {
      const { namedBy, former } = reached;
      const owned = ownedIn(reached, walked).filter(
        ({ tenant, stale }) => stale && (wanted === null || wanted.has(tenant)),
      );
      let store: TenantKeyStore;
      try {
        store = await walked.open(reached.source, reached.storage);
      } catch (error) {
        for (const { tenant } of owned) {
          await left({ tenant, namedBy, former }, { moved: false, named: null }, error, "refused");
        }
        continue;
      }
      for (const each of owned) {
        const { tenant, resolved, named } = each;
        const unmoved = moves.refused.get(tenant);
        if (unmoved !== undefined) {
          const named = unmoved.lacks ? "lacks" : null;
          await left(
            { tenant, namedBy, former },
            { moved: false, named },
            unmoved.error,
            "refused",
          );
          continue;
        }
        const moved = moves.from.get(tenant) === reached.store;
        let removing = false;
        let judged: NamedTenantKeys | null = null;
        let done: StaleTenantKey | null;
        try {
          done = await removeCopy(
            store,
            async () => (named === null ? null : walked.open(named, resolved.storage)),
            { tenant, namedBy, former },
            despite,
            ownWriter,
            () => {
              removing = true;
            },
            (state) => {
              judged = state;
            },
          );
        } catch (error) {
          const outcome = removing || moved ? "failed" : "refused";
          await left({ tenant, namedBy, former }, { moved, named: judged }, error, outcome);
          continue;
        }
        if (done === null) {
          // Another writer removed the copy: the move is this call's change all the same.
          if (moved)
            await recorded(tenant, "ok", undefined, { namedBy, former, moved, ...NOT_JUDGED });
          continue;
        }
        removed.push({ ...done, moved });
        await recorded(tenant, "ok", undefined, {
          namedBy,
          former,
          moved,
          // A copy whose tenant's named store holds no record is never removed.
          named: done.named as Exclude<NamedTenantKeys, "lacks">,
          lost: counted(done.lost),
          retired: counted(done.retired),
        });
      }
    }
  } finally {
    await walked.close();
  }
  if (unrecorded.length > 0) throw unrecorded[0];
  return { removed: byTenant(removed), refused: byTenant(refused), unreached: walked.unreached };
};

/**
 * Removes every copy of a tenant's record left in a tenant key store its configuration no longer
 * names, as a move to another store leaves one: a copy of its key that a forgetting, which reaches
 * only the named store, would leave behind. What `bounda tenant-key remove-stale` runs, and what
 * `forgetTenant` and `removeKeyCopies` run for an app's own tenant. It reaches the stores as
 * `inspectTenantKeys` does. While the named store holds no record of a tenant, its only record
 * moves there first, whole: a copy holding its forgetting, else one holding every key the other
 * copies hold or retired it; none while copies hold different keys, a store is not read, or the
 * named store is one each tenant's own writer alone writes, as KV is. A copy is removed only once
 * the named store holds the tenant's forgetting, or every key the copy holds or retired it, unless
 * `despiteLostKeys`; one holding the tenant's forgetting while the named store holds a live record
 * of it, the tenant made anew, only with `despiteForgetting`; never from a store each tenant's own
 * writer alone writes, which only the tenant's own app removes it from; and only once the two stores are proven apart. Each copy
 * judged is recorded in the access log: `ok` once removed, `refused` when left having changed
 * nothing, `failed` when its move or removal itself failed or it was moved and left; a call that
 * rejects is recorded `refused` for the starting tenant. Rejects when the starting tenant's stores
 * cannot be listed, with `ValidationError` an `actor` `as` would refuse, with `ConfigurationError`
 * when the registry's `bounda.audit.ts` does not export `onPersonalDataAccess`, and with what the
 * hook throws on a copy's record once every copy is judged; any other failure is in `refused` or
 * `unreached`.
 */
export const removeStaleTenantKeys: RemoveStaleTenantKeysFunction = async ({
  only,
  despiteLostKeys = false,
  despiteForgetting = false,
  registry,
  logger,
  errorText = "omit",
  actor,
  ...args
}) => {
  const first = tenantIdOf(args.tenant);
  const accessLog = accessLogOf({ registry, logger: guardedLogger(logger, errorText) });
  // An actor `as` would refuse is named nowhere, as what it refuses may be an email.
  let by: string | undefined;
  const record: RecordCopy = (tenant, outcome, error, detail) =>
    accessLog(
      args.env,
      tenant,
    )({
      operation: "removeStaleTenantKeys",
      detail,
      actor: by,
      persons: [],
      personCount: 0,
      outcome,
      error,
    });
  // A tenant `only` names that is no name refuses the call before any store opens.
  const { walked, wanted } = await checked(
    (outcome, error) =>
      record(first, outcome, error, {
        namedBy: null,
        former: null,
        despiteLostKeys,
        despiteForgetting,
        moved: null,
        ...NOT_JUDGED,
      }),
    async () => {
      if (actor !== undefined) checkActor(actor);
      by = actor;
      const named = only === undefined ? null : new Set(only.map((tenant) => tenantIdOf(tenant)));
      return { walked: await walk(args, lawsGiven({ registry, laws: args.laws })), wanted: named };
    },
  );
  return removeFrom(walked, {
    wanted,
    despite: { lostKeys: despiteLostKeys, forgetting: despiteForgetting },
    ownWriter: false,
    record,
  });
};

/**
 * What `bounda.config.ts` exports as a whole, and its `tenants` export, as `boot` hands them to
 * `createApp`.
 */
export interface AppProject {
  readonly config: ProjectConfig;
  readonly tenants?: ProjectTenants;
}

export interface RemoveKeyCopiesOfArgs {
  // Without it, the stores `config` names alone.
  readonly project: AppProject | undefined;
  // Those the app is under, which judge each configuration `project` reaches.
  readonly laws: readonly Law[];
  // The app's own configuration.
  readonly config: ResolvedConfig;
  readonly env: AppEnv;
  readonly tenant: string;
  // Where each copy judged is recorded, `null` for a forgetting that counts them in its own.
  readonly recordAccess: RecordAccess | null;
  // Whether a copy of the tenant's forgetting goes though the store in force holds a live record.
  readonly despiteForgetting?: boolean | undefined;
}

export interface RemoveKeyCopiesOfFunction {
  (args: RemoveKeyCopiesOfArgs): Promise<RemovedStaleTenantKeys>;
}

// What the tenant's own app runs, as the one writer of its record: never rejects, and what it could
// not reach is `unreached` under the tenant.
export const removeKeyCopiesOf: RemoveKeyCopiesOfFunction = async ({
  project,
  laws,
  config,
  env,
  tenant,
  recordAccess,
  despiteForgetting = false,
}) => {
  // Work of the runtime: a record the hook fails to take is logged, and the removal goes on.
  const record: RecordCopy | null =
    recordAccess === null
      ? null
      : (_tenant, outcome, error, detail) =>
          recordAccess({
            operation: "removeKeyCopies",
            detail,
            actor: undefined,
            persons: [],
            personCount: 0,
            outcome,
            error,
          }).catch(() => undefined);
  try {
    const walked =
      project === undefined
        ? await ownWalk(config, env, tenant)
        : await walk(
            {
              config: project.config,
              env,
              tenant,
              tenants:
                typeof project.tenants === "function"
                  ? await project.tenants()
                  : (project.tenants ?? []),
            },
            laws,
          );
    return await removeFrom(walked, {
      wanted: new Set([tenant]),
      despite: { lostKeys: false, forgetting: despiteForgetting },
      ownWriter: true,
      record,
    });
  } catch (error) {
    return { removed: [], refused: [], unreached: [{ tenant, error }] };
  }
};

export interface MoveFormerTenantKeyArgs {
  // The app's own configuration.
  readonly config: ResolvedConfig;
  readonly laws: readonly Law[];
  readonly env: AppEnv;
  readonly tenant: string;
  readonly recordAccess: RecordAccess;
}

export interface MoveFormerTenantKeyFunction {
  (args: MoveFormerTenantKeyArgs): Promise<void>;
}

// What a start runs before it reads the store in force, which creates a record when it holds none:
// a key made anew would leave a former store's copy the only key of what was encrypted before. Only
// while that store holds no record of the tenant are the former ones read; the copy moves as
// `removeKeyCopies` moves it. Rejects while one may hold the tenant's record and none moved.
export const moveFormerTenantKey: MoveFormerTenantKeyFunction = async ({
  config,
  laws,
  env,
  tenant,
  recordAccess,
}) => {
  const named = tenantKeySourceOf(config);
  if (named === null || config.runtime.personalData.formerTenantKeys.length === 0) return;
  const opener = openerIn(env);
  try {
    if ((await (await opener.open(named, config.storage)).get(tenant)) !== null) return;
  } finally {
    await opener.close();
  }
  const { removed, refused, unreached } = await removeKeyCopiesOf({
    project: undefined,
    laws,
    config,
    env,
    tenant,
    recordAccess,
  });
  if ([...removed, ...refused].some(({ moved }) => moved)) return;
  const [left] = [...unreached, ...refused];
  if (left === undefined) return;
  throw runtimeText(
    new ConfigurationError(
      `The tenant key store holds no key for tenant ${tenant}, and a store runtime.personalData.formerTenantKeys names may hold it, which could not be moved there, as the error's cause says`,
      { cause: left.error },
    ),
  );
};

export interface ListTenantsWithKeyCopiesArgs {
  /**
   * The configuration of one tenant, the same for every tenant, as on Cloudflare.
   */
  readonly config: Config;
  /**
   * The environment the stores read, such as the Worker's `env`.
   */
  readonly env: AppEnv;
  /**
   * The privacy laws the app is under, as its `bounda.personal-data.ts` names them: each judges
   * where the configuration keeps every store, as the app's start does. Defaults to the GDPR alone,
   * as for an app without that file. Refused with `ConfigurationError` when it names none, a law
   * Bounda does not admit, or one twice.
   */
  readonly laws?: readonly PrivacyLaw[];
}

/**
 * What `listTenantsWithKeyCopies` found.
 */
export interface TenantsWithKeyCopies {
  /**
   * The tenants a former store holds a record of and the store in force holds one of too, in
   * code-point order: those whose own app may remove the copies.
   */
  readonly tenants: readonly string[];
  /**
   * The tenants a former store holds a record of and the store in force holds none of, in
   * code-point order: the copy is the only one, which the tenant's own app moves into the store in
   * force when it starts.
   */
  readonly only: readonly string[];
  /**
   * Why each store that could not be opened, listed or read could not. While the store in force
   * cannot be, no former store is read.
   */
  readonly failed: readonly unknown[];
}

export interface ListTenantsWithKeyCopiesFunction {
  (args: ListTenantsWithKeyCopiesArgs): Promise<TenantsWithKeyCopies>;
}

/**
 * The tenants a tenant key store the configuration names among `formerTenantKeys` holds a record
 * of: those whose own app, `removeKeyCopies`, has a copy of their key to remove, and those whose
 * copy is the only one, which their app moves into the store in force when it starts, as
 * `createWorker`'s `scheduled` reaches every such tenant's object to. A store that is the one
 * `tenantKeys` names is not read.
 */
export const listTenantsWithKeyCopies: ListTenantsWithKeyCopiesFunction = async ({
  config,
  env,
  laws,
}) => {
  const resolved = resolveConfig(config, lawsGiven({ laws }), null);
  const { storage } = resolved;
  const opener = openerIn(env);
  const listed = new Set<string>();
  const failed: unknown[] = [];
  const tenants: string[] = [];
  const only: string[] = [];
  try {
    const named = tenantKeySourceOf(resolved);
    let current: TenantKeyStore | null = null;
    const read = new Set<unknown>();
    if (named !== null) {
      try {
        current = await opener.open(named, storage);
      } catch (error) {
        return { tenants: [], only: [], failed: [error] };
      }
      read.add(physicalStoreOf(current, named));
    }
    for (const source of resolved.runtime.personalData.formerTenantKeys) {
      try {
        const store = await opener.open(source, storage);
        const physical = physicalStoreOf(store, source);
        if (read.has(physical)) continue;
        read.add(physical);
        let cursor: string | null = null;
        do {
          const page = await store.list({ cursor, limit: PAGE });
          for (const tenant of page.tenants) listed.add(tenant);
          cursor = page.cursor;
        } while (cursor !== null);
      } catch (error) {
        failed.push(error);
      }
    }
    for (const tenant of [...listed].sort(codePointOrder)) {
      try {
        if (current !== null && (await current.get(tenant)) !== null) tenants.push(tenant);
        else only.push(tenant);
      } catch (error) {
        failed.push(error);
      }
    }
  } finally {
    await opener.close();
  }
  return { tenants, only, failed };
};
