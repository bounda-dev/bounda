import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import { byCodeUnit } from "../../adapter/storage/forget-ledger.ts";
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
import { systemClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type {
  CallOutcome,
  OnPersonalDataAccess,
  TenantKeyCopyAccess,
} from "../../modules/audit.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { guardedLogger } from "../shared/guarded-logger.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { tenantIdOf } from "../tenant.ts";
import { checked, createAccessLog, type RecordAccess } from "./access.ts";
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
 * record in another store: its `forgotten` forgetting, every key the copy holds, or retired it
 * (`holds`), not all of them (`differs`), or no record at all, or the configuration names no store
 * (`lacks`).
 */
export type NamedTenantKeys = "forgotten" | "holds" | "differs" | "lacks";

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
   * keeps, is wrapped under another master key than their configuration's in force, in code-unit
   * order: what `rewrapTenantKeys` has left to rewrap, and what must be none before the previous
   * master keys go.
   */
  readonly underPreviousMaster: readonly string[];
  /**
   * Every copy of a tenant's record in a store its configuration does not name, by tenant in
   * code-unit order.
   */
  readonly stale: readonly StaleTenantKey[];
  /**
   * The tenants whose record could not be read or judged, in code-unit order.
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
   * The project's registry: its `app/audit.ts` receives a record of each copy judged, with the
   * copy's tenant, as an app's access log does. Left out, or without `app/audit.ts`, the records go
   * to `logger` at `info`.
   */
  readonly registry?: Pick<Registry, "audit"> | undefined;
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
  readonly error: unknown;
}

export interface RemovedStaleTenantKeys {
  /**
   * The copies removed, by tenant in code-unit order.
   */
  readonly removed: readonly StaleTenantKey[];
  /**
   * The copies left, and the tenants whose record could not be read, by tenant in code-unit order.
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
const judge = (
  { tenant, namedBy, former }: Where,
  copy: VersionedTenantKeyRecord,
  named: VersionedTenantKeyRecord | null,
): StaleTenantKey => {
  const versions = new Set(named?.keys.map(({ kid, fingerprint }) => keyOf(kid, fingerprint)));
  const retiredVersions = new Set(
    named?.retiredKeys?.map(({ kid, fingerprint }) => keyOf(kid, fingerprint)),
  );
  const files = new Set(
    named === null ? [] : fileKeysOf(named).map(({ database, id }) => keyOf(database, id)),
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
  const state: NamedTenantKeys =
    named === null
      ? "lacks"
      : named.forgotten !== null
        ? "forgotten"
        : lost.versions.length === 0 && lost.files.length === 0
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

const walk = async ({
  config,
  env,
  tenant: named,
  tenants = [],
}: TenantKeyStoresArgs): Promise<Walked> => {
  const first = tenantIdOf(named);
  const { configs, keyStores, keyStoresOf, unreached } = await reachTenants({
    config,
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
  list.sort((a, b) => byCodeUnit(a.tenant, b.tenant));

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
    underPreviousMaster: [...under].sort(byCodeUnit),
    stale: byTenant(stale),
    failed: byTenant([...failed].map(([tenant, error]) => ({ tenant, error }))),
    unreached: walked.unreached,
  };
};

const refusal = (message: string): ConfigurationError =>
  runtimeText(new ConfigurationError(message));

const storeText = ({ namedBy, former }: Where): string =>
  `${namedBy}'s configuration names${former ? " among its former ones" : ""}`;

const refuseLost = (judged: StaleTenantKey, despite: boolean): void => {
  const { tenant, named, lost } = judged;
  if (named !== "differs" || despite) return;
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
  despite: boolean,
  ownWriter: boolean,
  removing: () => void,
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
    if (named === null || named.record === null) {
      throw refusal(
        `The copy of tenant ${tenant}'s key in the tenant key store ${storeText(at)} is the only one: the store ${tenant}'s own configuration names holds no record of it, so removing it would leave its data nothing to open with`,
      );
    }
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
  readonly despiteLostKeys: boolean;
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
    detail: Omit<TenantKeyCopyAccess["detail"], "despiteLostKeys">,
  ): Promise<void>;
}

const NOT_JUDGED = { named: null, lost: null, retired: null } as const;

const counted = ({ versions, files }: StaleTenantKey["lost"]) => ({
  versions: versions.length,
  files: files.length,
});

// Removes the copies the walk reaches, and closes it. Every copy judged is recorded once it was; a
// record of a change the hook fails to take rejects the call once every copy is judged, as the
// copies removed meanwhile stay removed.
const removeFrom = async (
  walked: Walked,
  { wanted, despiteLostKeys, ownWriter, record }: RemoveFromArgs,
): Promise<RemovedStaleTenantKeys> => {
  const removed: StaleTenantKey[] = [];
  const refused: RefusedStaleTenantKey[] = [];
  const unrecorded: unknown[] = [];
  const recorded = async (...recording: Parameters<RecordCopy>): Promise<void> => {
    await record?.(...recording).catch((error: unknown) => {
      unrecorded.push(error);
    });
  };
  const left = async (where: Where, error: unknown, outcome: CallOutcome): Promise<void> => {
    const { tenant, namedBy, former } = where;
    refused.push({ tenant, namedBy, former, error });
    await recorded(tenant, outcome, error, { namedBy, former, ...NOT_JUDGED });
  };
  try {
    for (const reached of walked.keyStores) {
      const { namedBy, former } = reached;
      const owned = ownedIn(reached, walked).filter(
        ({ tenant, stale }) => stale && (wanted === null || wanted.has(tenant)),
      );
      let store: TenantKeyStore;
      try {
        store = await walked.open(reached.source, reached.storage);
      } catch (error) {
        for (const { tenant } of owned) await left({ tenant, namedBy, former }, error, "refused");
        continue;
      }
      for (const each of owned) {
        const { tenant, resolved, named } = each;
        let removing = false;
        let done: StaleTenantKey | null;
        try {
          done = await removeCopy(
            store,
            async () => (named === null ? null : walked.open(named, resolved.storage)),
            { tenant, namedBy, former },
            despiteLostKeys,
            ownWriter,
            () => {
              removing = true;
            },
          );
        } catch (error) {
          await left({ tenant, namedBy, former }, error, removing ? "failed" : "refused");
          continue;
        }
        if (done === null) continue;
        removed.push(done);
        await recorded(tenant, "ok", undefined, {
          namedBy,
          former,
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
 * `inspectTenantKeys` does. A copy is removed only once the named store holds the tenant's
 * forgetting, or every key the copy holds or retired it, unless `despiteLostKeys`; never while the
 * named store holds no record of the tenant, nor from a store each tenant's own writer alone
 * writes, as KV is, which only the tenant's own app removes it from; and only once the two stores
 * are proven apart. Each copy judged is recorded in the access log: `ok` once removed, `refused`
 * when left before its removal, `failed` when the removal itself failed; a call that rejects is
 * recorded `refused` for the starting tenant. Rejects when the starting tenant's stores cannot be
 * listed, with `ValidationError` an `actor` `as` would refuse, with `ConfigurationError` when the
 * registry's `app/audit.ts` does not export `onPersonalDataAccess`, and with what the hook throws on
 * a copy's record once every copy is judged; any other failure is in `refused` or `unreached`.
 */
export const removeStaleTenantKeys: RemoveStaleTenantKeysFunction = async ({
  only,
  despiteLostKeys = false,
  registry,
  logger,
  errorText = "omit",
  actor,
  ...args
}) => {
  const first = tenantIdOf(args.tenant);
  const audit = registry?.audit;
  const hook: unknown =
    audit === undefined ? undefined : Reflect.get(audit, "onPersonalDataAccess");
  if (audit !== undefined && typeof hook !== "function") {
    throw new ConfigurationError(
      "app/audit.ts does not export onPersonalDataAccess, the function the access log goes to",
    );
  }
  const guarded = guardedLogger(logger, errorText);
  // An actor `as` would refuse is named nowhere, as what it refuses may be an email.
  let by: string | undefined;
  const record: RecordCopy = (tenant, outcome, error, detail) =>
    createAccessLog({
      hook: hook as OnPersonalDataAccess | undefined,
      env: args.env,
      tenant,
      logger: guarded,
      clock: systemClock,
    })({
      operation: "removeStaleTenantKeys",
      detail: { despiteLostKeys, ...detail },
      actor: by,
      persons: [],
      personCount: 0,
      outcome,
      error,
    });
  // A tenant `only` names that is no name refuses the call before any store opens.
  const { walked, wanted } = await checked(
    (outcome, error) =>
      record(first, outcome, error, { namedBy: null, former: null, ...NOT_JUDGED }),
    async () => {
      if (actor !== undefined) checkActor(actor);
      by = actor;
      const named = only === undefined ? null : new Set(only.map((tenant) => tenantIdOf(tenant)));
      return { walked: await walk(args), wanted: named };
    },
  );
  return removeFrom(walked, { wanted, despiteLostKeys, ownWriter: false, record });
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
  // The app's own configuration.
  readonly config: ResolvedConfig;
  readonly env: AppEnv;
  readonly tenant: string;
  // Where each copy judged is recorded, `null` for a forgetting that counts them in its own.
  readonly recordAccess: RecordAccess | null;
}

export interface RemoveKeyCopiesOfFunction {
  (args: RemoveKeyCopiesOfArgs): Promise<RemovedStaleTenantKeys>;
}

// What the tenant's own app runs, as the one writer of its record: never rejects, and what it could
// not reach is `unreached` under the tenant.
export const removeKeyCopiesOf: RemoveKeyCopiesOfFunction = async ({
  project,
  config,
  env,
  tenant,
  recordAccess,
}) => {
  // Work of the runtime: a record the hook fails to take is logged, and the removal goes on.
  const record: RecordCopy | null =
    recordAccess === null
      ? null
      : (_tenant, outcome, error, detail) =>
          recordAccess({
            operation: "removeKeyCopies",
            detail: { despiteLostKeys: false, ...detail },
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
        : await walk({
            config: project.config,
            env,
            tenant,
            tenants:
              typeof project.tenants === "function"
                ? await project.tenants()
                : (project.tenants ?? []),
          });
    return await removeFrom(walked, {
      wanted: new Set([tenant]),
      despiteLostKeys: false,
      ownWriter: true,
      record,
    });
  } catch (error) {
    return { removed: [], refused: [], unreached: [{ tenant, error }] };
  }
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
}

/**
 * What `listTenantsWithKeyCopies` found.
 */
export interface TenantsWithKeyCopies {
  /**
   * The tenants a former store holds a record of and the store in force holds one of too, in
   * code-unit order: those whose own app may remove the copies.
   */
  readonly tenants: readonly string[];
  /**
   * The tenants a former store holds a record of and the store in force holds none of, in
   * code-unit order: the copy is the only one, which nothing removes, and no app of the tenant
   * runs to need it.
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
 * of: those whose own app, `removeKeyCopies`, has a copy of their key to remove, as
 * `createWorker`'s `scheduled` reaches every such tenant's object to, and those whose copy is the
 * only one, whose object it never reaches, since its start would make the tenant anew. A store
 * that is the one `tenantKeys` names is not read.
 */
export const listTenantsWithKeyCopies: ListTenantsWithKeyCopiesFunction = async ({
  config,
  env,
}) => {
  const resolved = resolveConfig(config);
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
    for (const tenant of [...listed].sort(byCodeUnit)) {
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
