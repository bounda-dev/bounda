import { type Adapter, isAdapter } from "../../adapter/adapter.ts";
import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import type { EncryptedFile } from "../../adapter/storage/encrypted-file.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import type { Config } from "../../config/types.ts";
import { type Clock, systemClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { readOnlyConfig } from "../app/read-only.ts";
import { lawsGiven } from "../laws/declared.ts";
import type { Law } from "../laws/law.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { tenantIdOf } from "../tenant.ts";
import { openFileKeys } from "./file-keys.ts";
import { keySourcesOf } from "./key-hierarchy.ts";
import { buildKeyWrapper, type CryptoKeyWrapper } from "./key-wrapper.ts";
import { openTenantKeyStore, type TenantKeySource } from "./tenant-key-source.ts";

export interface OpenEncryptedFilesArgs {
  readonly config: Config;
  // Those the app is under, which the configuration is resolved under.
  readonly laws: readonly Law[];
  readonly master: CryptoKeyWrapper | null;
  readonly tenantKeys: TenantKeySource | null;
  readonly tenant: string;
  readonly env: AppEnv;
  readonly clock: Clock;
  readonly logger: Logger;
  // Whether the start moved the tenant's record out of the former stores already, as
  // `moveFormerTenantKey` does: they are not read again.
  readonly formersRead?: boolean;
  // Whether nothing is written: neither a key for a database without one, nor a file.
  readonly readOnly?: boolean;
}

export interface EncryptedFiles {
  /**
   * `config` with every adapter over an encrypted file swapped for the one opened under its key.
   */
  readonly config: Config;
  /**
   * The tenant key store the files' keys were read from, for the key hierarchy to go on with;
   * `null` when no file is encrypted.
   */
  readonly store: TenantKeyStore | null;
  /**
   * Whether the storage's database is an encrypted file the record already held a key for, or one
   * this start created the record with: the record's own, which binds itself to it.
   */
  readonly claims: boolean;
  /**
   * The adapters opened under the tenant's keys, in `config`.
   */
  readonly encrypted: ReadonlySet<AdapterDefinition>;
}

export interface OpenEncryptedFilesFunction {
  (args: OpenEncryptedFilesArgs): Promise<EncryptedFiles>;
}

interface EncryptingAdapter extends Adapter {
  readonly encryptedFile: EncryptedFile;
}

const encrypting = (definition: AdapterDefinition): definition is EncryptingAdapter =>
  isAdapter(definition) && definition.encryptedFile !== undefined;

// A record made anew while a former store holds the tenant's would leave that copy the only key of
// what was encrypted before: an app moves it when it starts, before this runs; a tool refuses.
const refuseFormerRecord = async (
  store: TenantKeyStore,
  config: Config,
  laws: readonly Law[],
  env: AppEnv,
  tenant: string,
): Promise<void> => {
  const { formerTenantKeys } = resolveConfig(config, laws, tenant).runtime.personalData;
  if ((await store.get(tenant)) !== null) return;
  for (const source of formerTenantKeys) {
    const former = await openTenantKeyStore({ source, storage: config.storage, env });
    try {
      if ((await former.get(tenant)) === null) continue;
    } finally {
      await former.close?.();
    }
    throw runtimeText(
      new ConfigurationError(
        `The tenant key store holds no key for tenant ${tenant}, and a store runtime.personalData.formerTenantKeys names holds it: start the tenant's app, which moves it, or run bounda tenant-key remove-stale ${tenant} first`,
      ),
    );
  }
};

/**
 * Opens, before anything reads them, the storage's and the read models' files their adapters
 * encrypt under keys of the tenant's, reading the keys from its record and creating it when the
 * store holds none. Without a key wrapper and a tenant key store, nothing is encrypted.
 */
export const openEncryptedFiles: OpenEncryptedFilesFunction = async ({
  config,
  laws,
  master,
  tenantKeys,
  tenant,
  env,
  clock,
  logger,
  formersRead = false,
  readOnly = false,
}) => {
  const adapters = [
    ...new Set([config.storage, ...Object.values(config.readModels ?? {})].filter(encrypting)),
  ];
  if (master === null || tenantKeys === null || adapters.length === 0) {
    return { config, store: null, claims: false, encrypted: new Set() };
  }
  const store = await openTenantKeyStore({ source: tenantKeys, storage: config.storage, env });
  try {
    if (!formersRead) await refuseFormerRecord(store, config, laws, env, tenant);
    const databases = [...new Set(adapters.map(({ encryptedFile }) => encryptedFile.database))];
    const keys = await openFileKeys({ store, master, tenant, clock, databases, readOnly });
    const opened = new Map<AdapterDefinition, Adapter>();
    // One at a time: two adapters over the same file must not encrypt it at once.
    for (const adapter of adapters) {
      const { encryptedFile: file } = adapter;
      opened.set(adapter, await file.open({ keys: keys.forDatabase(file.database), logger }));
    }
    const swapped = (definition: AdapterDefinition): AdapterDefinition =>
      opened.get(definition) ?? definition;
    return {
      config: {
        ...config,
        storage: swapped(config.storage),
        ...(config.readModels === undefined
          ? {}
          : {
              readModels: Object.fromEntries(
                Object.entries(config.readModels).map(([name, definition]) => [
                  name,
                  swapped(definition),
                ]),
              ),
            }),
      },
      store,
      claims: encrypting(config.storage) && keys.owned.has(config.storage.encryptedFile.database),
      encrypted: new Set(opened.values()),
    };
  } catch (error) {
    await store.close?.().catch(() => undefined);
    throw error;
  }
};

export interface WithEncryptedFilesArgs<T> {
  /**
   * The project's configuration.
   */
  readonly config: Config;
  /**
   * The project's registry, for a caller that loaded it: the privacy laws its
   * `bounda.personal-data.ts` names judge where the configuration keeps each store, as the app's
   * start does, the GDPR alone when it has no such file. Without a registry, `laws` do.
   */
  readonly registry?: Pick<Registry, "personalData">;
  /**
   * The privacy laws the app is under, as its `bounda.personal-data.ts` names them, for a caller
   * without its `registry`: each judges where the configuration keeps every store, as the app's
   * start does. Defaults to the GDPR alone, as for an app without that file. Refused with
   * `ConfigurationError` when it names none, a law Bounda does not admit, or one twice.
   */
  readonly laws?: readonly PrivacyLaw[];
  /**
   * The environment the key wrapper and the tenant key store read, such as `process.env`.
   */
  readonly env: AppEnv;
  /**
   * The tenant whose files to open. Defaults to `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * Told when a file stays under its earlier key, or in the clear, for now. Defaults to none.
   */
  readonly logger?: Logger;
  /**
   * Whether every store is opened only to be read, the files as they are, as `createAppReader`
   * opens them: `work` can then write to none. Defaults to `false`.
   */
  readonly readOnly?: boolean;
  /**
   * Runs on the configuration whose adapters open their files under the tenant's keys.
   */
  readonly work: (config: Config) => Promise<T>;
}

export interface WithEncryptedFilesFunction {
  <T>(args: WithEncryptedFilesArgs<T>): Promise<T>;
}

export interface WithEncryptedFilesUnderArgs<T>
  extends Omit<WithEncryptedFilesArgs<T>, "registry" | "laws"> {
  // Those the app declares, a law of Bounda's own tests included, which no name stands for.
  readonly laws: readonly Law[];
}

export interface WithEncryptedFilesUnderFunction {
  <T>(args: WithEncryptedFilesUnderArgs<T>): Promise<T>;
}

export const withEncryptedFilesUnder: WithEncryptedFilesUnderFunction = async ({
  config: writable,
  laws,
  env,
  tenant: named,
  logger = silentLogger,
  readOnly = false,
  work,
}) => {
  const config = readOnly ? readOnlyConfig(writable) : writable;
  const tenant = tenantIdOf(named);
  const resolved = resolveConfig(config, laws, tenant);
  if (!isAdapter(resolved.storage)) return work(config);
  const sources = keySourcesOf({
    storage: resolved.storage,
    personalData: resolved.runtime.personalData,
  });
  const master =
    sources.keyWrapper === null
      ? null
      : await buildKeyWrapper({ definition: sources.keyWrapper, env });
  const files = await openEncryptedFiles({
    config,
    laws,
    master,
    tenantKeys: sources.tenantKeys,
    tenant,
    env,
    clock: systemClock,
    logger,
    readOnly,
  });
  try {
    return await work(files.config);
  } finally {
    await files.store?.close?.();
  }
};

/**
 * Runs `work` on the configuration with every database file its adapters encrypt opened under the
 * tenant's keys: for a tool that reads or migrates the databases without starting the app, as
 * `bounda migrate` does. A file in the clear, or under a previous key, is encrypted under the key
 * in force first. Without a key wrapper and a tenant key store, `work` gets the configuration as
 * it is.
 */
export const withEncryptedFiles: WithEncryptedFilesFunction = async ({ registry, laws, ...args }) =>
  withEncryptedFilesUnder({ ...args, laws: lawsGiven({ registry, laws }) });
