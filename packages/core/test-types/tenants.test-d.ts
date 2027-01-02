import {
  type AppliedAgain,
  type AppliedEntryKind,
  type ApplyAgainOptions,
  type AppProject,
  type AppStatus,
  type BoundaApp,
  type BoundaClient,
  type BoundaError,
  type CreateAppArgs,
  type DataLocation,
  DEFAULT_TENANT,
  type EncryptedFileStatus,
  type FailedTenantKey,
  FILE_ENCRYPTION_RETRY_MS,
  type ForgetLedgerPruneLogOfArgs,
  type ForgetLedgerPruneRecord,
  type ForgetLedgerStore,
  type ForgetLedgerTenants,
  type ForgetTenantOptions,
  type FrozenTenantStatus,
  forgetLedgerPruneLogOf,
  inspectTenantKeys,
  type ListForgetLedgerTenantsArgs,
  type ListTenantsUnderPreviousMasterArgs,
  type ListTenantsWithKeyCopiesArgs,
  type Logger,
  listForgetLedgerTenants,
  listStrandedForgetLedgerEntries,
  listTenants,
  listTenantsUnderPreviousMaster,
  listTenantsWithKeyCopies,
  type MigrateTablesArgs,
  migrateTables,
  type NamedTenantKeys,
  type NotifiedRecipient,
  type PersonalCategoryName,
  type PersonalDataChange,
  type PersonalDataChangesPreview,
  type PrivacyLaw,
  type PrivacyLawsOfArgs,
  type PrivacyLawsOfFunction,
  type PrunedTenantForgetLedger,
  type PruneTenantForgetLedgerArgs,
  privacyLawsOf,
  pruneTenantForgetLedger,
  type RecordForgetLedgerPrune,
  type RefusedStaleTenantKey,
  type Registry,
  type RemovedStaleTenantKeys,
  type RemovedTenantKeyCopy,
  type RemoveKeyCopiesOptions,
  type RemoveStaleTenantKeysArgs,
  type RetiredPersonalCategoryName,
  type RewrappedTenantKeys,
  type RewrapTenantKeysArgs,
  type RotateTenantKeyOptions,
  removeStaleTenantKeys,
  rewrapTenantKeys,
  type StaleTenantKey,
  type StrandedForgetLedgerEntries,
  TENANT_CHECK_INTERVAL_MS,
  TENANT_FORGOTTEN_EVENT,
  TenantForgottenError,
  type TenantForgottenEvent,
  type TenantForgottenPayload,
  type TenantForgottenResult,
  TenantFrozenError,
  type TenantFrozenResult,
  type TenantKeyStatus,
  type TenantKeyStoresArgs,
  type TenantKeysInspection,
  type TenantKeyVersions,
  type TenantsWithKeyCopies,
  type UnreachedTenant,
  type UnreadableStatus,
  type WithEncryptedFilesArgs,
  withEncryptedFiles,
} from "@bounda-dev/core";
import type {
  Adapter,
  AdapterDefinition,
  EncryptedFile,
  EphemeralKeys,
  FileEncryption,
  FileEncryptionState,
  FileKey,
  FileKeyAccess,
  ListTenantKeysArgs,
  OpenEncryptedFileArgs,
  PendingRecipientDeclaration,
  RecipientRename,
  RetiredFileKey,
  RetiredTenantKey,
  StoredFileKey,
  StoredTenantKey,
  Tenancy,
  TenancyStore,
  TenantForgetting,
  TenantKeyRecord,
  TenantKeyStore,
  UnrecordedForgetting,
  VersionedTenantKeyRecord,
} from "@bounda-dev/core/adapter";
import {
  type DataLocationOptions,
  type FenceErrorFunction,
  type ForgetLedger,
  type ForgetLedgerEntry,
  fenceError,
  isFenceError,
  nextFence,
  type ReadModelStorage,
  type ReadModelTransactArgs,
  type Storage,
  type TenantFence,
  type TenantFenceSetOptions,
  type TenantFenceState,
  type TenantFenceStore,
} from "@bounda-dev/core/adapter";
import {
  type Config,
  type ConfigForTenantArgs,
  configForTenant,
  defineConfig,
  defineForgetLedger,
  defineTenantKeyStore,
  type ErrorText,
  type ForgetLedgerSource,
  masterKey,
  type ProjectConfig,
  type ProjectTenants,
  type ResolvedConfig,
  type StoreDefinitionOptions,
  type TenantConfigArgs,
  type TenantKeySource,
  type TenantKeyStoreDefinition,
} from "@bounda-dev/core/config";
import {
  type BootArgs,
  type LoadedProject,
  type LoadPrivacyLawsArgs,
  type LoadPrivacyLawsFunction,
  loadPrivacyLaws,
} from "@bounda-dev/core/node";
import type { AppEnv } from "@bounda-dev/core/register";
import {
  createTestKeys,
  type ExpectTenantForgottenOptions,
  expectTenantForgotten,
  type TenantNotForgottenError,
} from "@bounda-dev/core/testing";
import { describe, expectTypeOf, it } from "vitest";
import type { Port } from "./fixtures/order-app/app/domain/order/+types/mailer.ts";

declare const sqlite: AdapterDefinition<"sqlite", { path: string }>;
declare const keys: TenantKeySource;
const ports = { order: { inventory: "memory", mailer: "memory" } } as const;

// The fixture declares personal data, so every config here names a forget ledger, as
// `defineConfig` requires of it.
declare const ledger: { readonly store: Adapter };

describe("the tenant's client calls", () => {
  it("forget the tenant, rotate its key and retire its older versions", () => {
    expectTypeOf<BoundaClient["forgetTenant"]>().toEqualTypeOf<
      (tenant: string, options?: ForgetTenantOptions) => Promise<TenantForgottenResult>
    >();
    expectTypeOf<ForgetTenantOptions>().toEqualTypeOf<{
      readonly despiteLegalObligations?: boolean;
    }>();
    expectTypeOf<TenantForgottenResult>().toEqualTypeOf<{
      readonly tenant: string;
      readonly forgottenAt: string;
      readonly eventId: string;
      readonly keyCopies: RemovedStaleTenantKeys;
    }>();
    expectTypeOf<BoundaClient["rotateTenantKey"]>().toEqualTypeOf<
      (options?: RotateTenantKeyOptions) => Promise<TenantKeyVersions>
    >();
    expectTypeOf<RotateTenantKeyOptions>().toEqualTypeOf<{ readonly reseal?: boolean }>();
    expectTypeOf<TenantKeyVersions>().toEqualTypeOf<{
      readonly kid: string;
      readonly previous: readonly string[];
      readonly since: string;
    }>();
    expectTypeOf<BoundaClient["retireTenantKeys"]>().toEqualTypeOf<
      () => Promise<readonly string[]>
    >();
    expectTypeOf(listTenants).parameters.toEqualTypeOf<[TenantKeyStoresArgs]>();
    expectTypeOf(listTenants).returns.toEqualTypeOf<
      Promise<{
        readonly tenants: readonly string[];
        readonly failed: readonly FailedTenantKey[];
        readonly unreached: readonly UnreachedTenant[];
      }>
    >();
    expectTypeOf(DEFAULT_TENANT).toEqualTypeOf<string>();
    expectTypeOf(TENANT_CHECK_INTERVAL_MS).toEqualTypeOf<number>();
  });

  it("lists and accepts on every client what the declaration keeps for less", () => {
    expectTypeOf<BoundaClient["personalDataChanges"]>().toEqualTypeOf<
      () => Promise<readonly PersonalDataChange[]>
    >();
    expectTypeOf<BoundaClient["acceptPersonalDataChanges"]>().toEqualTypeOf<
      () => Promise<readonly PersonalDataChange[]>
    >();
    expectTypeOf<BoundaClient["previewPersonalDataChanges"]>().toEqualTypeOf<
      () => Promise<PersonalDataChangesPreview>
    >();
    expectTypeOf<PersonalDataChangesPreview["changes"][number]>().toExtend<PersonalDataChange>();
    expectTypeOf<
      Omit<PersonalDataChangesPreview["changes"][number], keyof PersonalDataChange>
    >().toEqualTypeOf<{
      readonly persons: number;
      readonly restricted: number;
      readonly recipients: readonly {
        readonly port: string;
        readonly implementation: string;
        readonly persons: number;
      }[];
    }>();
    expectTypeOf<PersonalDataChangesPreview["behind"]>().toEqualTypeOf<number>();
    expectTypeOf<PersonalDataChange>().toEqualTypeOf<{
      readonly category: string;
      readonly acceptedAt: string;
      readonly retention: { readonly accepted: string | null; readonly declared: string } | null;
      readonly erasedBy: readonly ("requested" | "objection" | "tenant")[];
      readonly moved: { readonly from: string; readonly fields: readonly string[] } | null;
      readonly laws: readonly PrivacyLaw[];
    }>();
    expectTypeOf<AppStatus["personalDataChanges"]>().toEqualTypeOf<
      readonly PersonalDataChange[] | UnreadableStatus
    >();
  });

  it("freeze and unfreeze the tenant on every client, every write refused meanwhile", () => {
    expectTypeOf<BoundaClient["freezeTenant"]>().toEqualTypeOf<
      (tenant: string) => Promise<TenantFrozenResult>
    >();
    expectTypeOf<BoundaClient["unfreezeTenant"]>().toEqualTypeOf<
      (tenant: string) => Promise<void>
    >();
    expectTypeOf<TenantFrozenResult>().toEqualTypeOf<{
      readonly tenant: string;
      readonly frozenAt: string;
    }>();
    const error = new TenantFrozenError("acme", "2026-01-01T00:00:00.000Z");
    expectTypeOf(error).toExtend<BoundaError>();
    expectTypeOf(error.tenant).toEqualTypeOf<string>();
    expectTypeOf(error.frozenAt).toEqualTypeOf<string>();
    expectTypeOf<AppStatus["frozenTenant"]>().toEqualTypeOf<
      FrozenTenantStatus | null | UnreadableStatus
    >();
    expectTypeOf<FrozenTenantStatus>().toEqualTypeOf<{
      readonly frozenAt: string;
      readonly whole: boolean;
    }>();
  });

  it("put every store behind a fence its writes check in their own transaction", () => {
    expectTypeOf<TenantFenceState>().toEqualTypeOf<"open" | "frozen" | "forgotten">();
    expectTypeOf<TenantFence>().toEqualTypeOf<
      | { readonly state: "open"; readonly token?: string }
      | {
          readonly state: "frozen" | "forgotten";
          readonly tenant: string;
          readonly since: string;
          readonly token?: string;
        }
    >();
    expectTypeOf<TenantFenceSetOptions>().toEqualTypeOf<{ readonly expected?: TenantFence }>();
    expectTypeOf<TenantFenceStore>().toEqualTypeOf<{
      read(): Promise<TenantFence>;
      set(fence: TenantFence, options?: TenantFenceSetOptions): Promise<TenantFence>;
    }>();
    expectTypeOf<Storage["fence"]>().toEqualTypeOf<TenantFenceStore>();
    expectTypeOf<Storage["forgotten"]>().toEqualTypeOf<() => Storage>();
    expectTypeOf<ReadModelStorage["fence"]>().toEqualTypeOf<TenantFenceStore>();
    expectTypeOf<ReadModelTransactArgs<object, void>["forgotten"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<ForgetLedger["fence"]>().toEqualTypeOf<TenantFenceStore>();
    expectTypeOf(fenceError).toEqualTypeOf<FenceErrorFunction>();
    expectTypeOf(nextFence).returns.toEqualTypeOf<TenantFence>();
    expectTypeOf(nextFence).parameter(2).toEqualTypeOf<TenantFenceSetOptions | undefined>();
    expectTypeOf(isFenceError).guards.toEqualTypeOf<TenantFrozenError | TenantForgottenError>();
  });

  it("reject with TenantForgottenError once the tenant is forgotten", () => {
    const error = new TenantForgottenError("acme", "2026-01-01T00:00:00.000Z");
    expectTypeOf(error.code).toEqualTypeOf<string>();
    expectTypeOf(error.tenant).toEqualTypeOf<string>();
    expectTypeOf(error.forgottenAt).toEqualTypeOf<string>();
  });

  it("report the tenant's key in the app's status", () => {
    expectTypeOf<AppStatus["tenant"]>().toEqualTypeOf<TenantKeyStatus | null | UnreadableStatus>();
    expectTypeOf<TenantKeyStatus>().toEqualTypeOf<{
      readonly tenant: string;
      readonly forgottenAt: string | null;
      readonly kid: string | null;
      readonly previous: readonly string[];
      readonly master: {
        readonly kid: string;
        readonly previous: readonly string[];
        readonly pending: number;
      };
    }>();
  });
});

describe("the TenantForgotten event", () => {
  it("names the tenant, its categories and the recipients to tell", () => {
    expectTypeOf(TENANT_FORGOTTEN_EVENT).toEqualTypeOf<"TenantForgotten">();
    expectTypeOf<TenantForgottenPayload>().toEqualTypeOf<{
      readonly tenant: string;
      readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
      readonly recipients?: readonly NotifiedRecipient[];
    }>();
    expectTypeOf<TenantForgottenEvent["type"]>().toEqualTypeOf<"TenantForgotten">();
    expectTypeOf<TenantForgottenEvent["payload"]>().toEqualTypeOf<TenantForgottenPayload>();
  });

  it("reaches a recipient's onTenantForgotten, with the persons its port disclosed, in pages", () => {
    expectTypeOf<Port.OnTenantForgottenArgs["event"]>().toEqualTypeOf<TenantForgottenEvent>();
    expectTypeOf<Port.OnTenantForgottenArgs["persons"]>().toEqualTypeOf<
      () => AsyncIterable<string>
    >();
    expectTypeOf<Port.OnTenantForgottenArgs["signal"]>().toEqualTypeOf<AbortSignal>();
  });
});

describe("the tenant in the configuration", () => {
  it("takes a function of the tenant, checked as the configuration it returns", () => {
    const perTenant = defineConfig(({ tenant }) => {
      expectTypeOf(tenant).toEqualTypeOf<string>();
      return {
        storage: sqlite,
        ports,
        runtime: { role: "all", personalData: { forgetLedger: ledger } },
      } as const;
    });
    expectTypeOf(perTenant).parameter(0).toEqualTypeOf<TenantConfigArgs>();
    expectTypeOf(perTenant).toExtend<ProjectConfig>();
    expectTypeOf<ProjectConfig>().toEqualTypeOf<Config | ((args: TenantConfigArgs) => Config)>();
    expectTypeOf(configForTenant({ config: perTenant, tenant: "acme" })).toEqualTypeOf<Config>();
    expectTypeOf<ConfigForTenantArgs>().toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly tenant: string;
    }>();
    // @ts-expect-error a function's configuration is checked too
    defineConfig(() => ({ storage: sqlite, ports, runtime: { role: "everything" } }));
    // @ts-expect-error and its ports name only what the project has
    defineConfig(() => ({
      storage: sqlite,
      ports: { order: { inventory: "memory", mailer: "memory", courier: "fake" } },
    }));
  });

  it("names where the tenant's key lives: an adapter of another database or a store of its own", () => {
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: {
          forgetLedger: ledger,
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
          tenantKeys: sqlite as unknown as TenantKeySource,
        },
      },
    });
    const own = defineTenantKeyStore(({ env }) => {
      expectTypeOf(env).toEqualTypeOf<Readonly<Record<string, string | undefined>>>();
      return {
        get: async (tenant) => {
          expectTypeOf(tenant).toEqualTypeOf<string>();
          return null;
        },
        put: async (tenant, record, expected) => {
          expectTypeOf(tenant).toEqualTypeOf<string>();
          expectTypeOf(record).toEqualTypeOf<TenantKeyRecord>();
          expectTypeOf(expected).toEqualTypeOf<number | null>();
          return true;
        },
        remove: async (tenant, expected) => {
          expectTypeOf(tenant).toEqualTypeOf<string>();
          expectTypeOf(expected).toEqualTypeOf<number>();
          return true;
        },
        list: async (args) => {
          expectTypeOf(args).toEqualTypeOf<ListTenantKeysArgs>();
          return { tenants: [], cursor: null };
        },
      };
    });
    expectTypeOf(own).toEqualTypeOf<TenantKeyStoreDefinition>();
    expectTypeOf(own).toExtend<TenantKeySource>();
    const located = defineTenantKeyStore(() => ({}) as TenantKeyStore, {
      location: "eu",
    });
    expectTypeOf(located).toEqualTypeOf<TenantKeyStoreDefinition>();
    expectTypeOf(located.location).toEqualTypeOf<DataLocation | undefined>();
    expectTypeOf<Parameters<typeof defineTenantKeyStore>[1]>().toEqualTypeOf<
      StoreDefinitionOptions | undefined
    >();
    expectTypeOf<StoreDefinitionOptions>().toEqualTypeOf<DataLocationOptions>();
    // @ts-expect-error a location is a jurisdiction's name, such as "eu"
    defineTenantKeyStore(() => ({}) as TenantKeyStore, { location: 7 });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, tenantKeys: own } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: { personalData: { forgetLedger: ledger, tenantKeys: keys } },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a path is not a store
      runtime: { personalData: { forgetLedger: ledger, tenantKeys: "./keys/tenant-keys.db" } },
    });
  });
});

describe("the tenant key store", () => {
  it("keeps one record per tenant, written over the revision read", () => {
    expectTypeOf<TenantKeyStore["get"]>().toEqualTypeOf<
      (tenant: string) => Promise<VersionedTenantKeyRecord | null>
    >();
    expectTypeOf<TenantKeyStore["remove"]>().toEqualTypeOf<
      (tenant: string, expected: number) => Promise<boolean>
    >();
    expectTypeOf<VersionedTenantKeyRecord>().toExtend<TenantKeyRecord>();
    expectTypeOf<VersionedTenantKeyRecord["revision"]>().toEqualTypeOf<number>();
    expectTypeOf<TenantKeyRecord>().toEqualTypeOf<{
      readonly store: string;
      readonly keys: readonly StoredTenantKey[];
      readonly forgotten: TenantForgetting | null;
      readonly files?: readonly StoredFileKey[];
      readonly retiredKeys?: readonly RetiredTenantKey[];
      readonly retiredFiles?: readonly RetiredFileKey[];
      readonly frozenAt?: string;
      readonly pendingRecipients?: readonly PendingRecipientDeclaration[];
    }>();
    expectTypeOf<RetiredTenantKey>().toEqualTypeOf<{
      readonly kid: string;
      readonly fingerprint: string;
      readonly at: string;
    }>();
    expectTypeOf<RetiredFileKey>().toEqualTypeOf<{
      readonly database: string;
      readonly id: string;
      readonly at: string;
    }>();
    expectTypeOf<TenantKeyStore["storeId"]>().toEqualTypeOf<unknown>();
    expectTypeOf<PendingRecipientDeclaration>().toEqualTypeOf<{
      readonly id: string;
      readonly renames: readonly RecipientRename[];
      readonly ports: readonly {
        readonly port: string;
        readonly implementation: string | null;
        readonly categories: readonly string[];
        readonly presumed?: boolean;
      }[];
      readonly position: number;
      readonly at: string;
    }>();
    expectTypeOf<RecipientRename>().toEqualTypeOf<{
      readonly from: { readonly port: string; readonly implementation?: string };
      readonly to: { readonly port: string; readonly implementation?: string };
    }>();
    expectTypeOf<StoredFileKey>().toEqualTypeOf<{
      readonly database: string;
      readonly id: string;
      readonly key: string;
      readonly wrappedBy: string;
      readonly createdAt: string;
      readonly appliedAt?: string;
    }>();
    expectTypeOf<StoredTenantKey>().toEqualTypeOf<{
      readonly kid: string;
      readonly fingerprint: string;
      readonly key: string;
      readonly wrappedBy: string;
      readonly createdAt: string;
    }>();
    expectTypeOf<TenantForgetting>().toEqualTypeOf<{
      readonly at: string;
      readonly eventId: string;
      readonly files?: readonly StoredFileKey[];
      readonly unrecorded?: UnrecordedForgetting;
    }>();
    expectTypeOf<UnrecordedForgetting>().toEqualTypeOf<{
      readonly actor: string | null;
      readonly claimedBy: string;
      readonly claimedUntil: string;
    }>();
    expectTypeOf<TenancyStore["get"]>().toEqualTypeOf<() => Promise<Tenancy | null>>();
    expectTypeOf<Tenancy["forgottenAt"]>().toEqualTypeOf<string | null>();
  });
});

describe("a database file encrypted under the tenant's keys", () => {
  it("opens through the keys the record keeps, as text the engine takes and keeps nowhere", () => {
    expectTypeOf<Adapter["encryptedFile"]>().toEqualTypeOf<EncryptedFile | undefined>();
    expectTypeOf<EncryptedFile["database"]>().toEqualTypeOf<string>();
    expectTypeOf<EncryptedFile["open"]>().toEqualTypeOf<
      (args: OpenEncryptedFileArgs) => Promise<Adapter>
    >();
    expectTypeOf<OpenEncryptedFileArgs>().toEqualTypeOf<{
      readonly keys: FileKeyAccess;
      readonly logger: Logger;
    }>();
    expectTypeOf<FileKeyAccess["current"]>().toEqualTypeOf<() => Promise<FileKey | null>>();
    expectTypeOf<FileKeyAccess["previous"]>().toEqualTypeOf<() => Promise<readonly FileKey[]>>();
    expectTypeOf<FileKeyAccess["confirm"]>().toEqualTypeOf<(id: string) => Promise<void>>();
    expectTypeOf<FileKeyAccess["tenant"]>().toEqualTypeOf<string>();
    expectTypeOf<FileKey>().toEqualTypeOf<{ readonly id: string; readonly key: string }>();
    expectTypeOf<Adapter["fileEncryption"]>().toEqualTypeOf<FileEncryption | undefined>();
    expectTypeOf<FileEncryption["state"]>().toEqualTypeOf<() => FileEncryptionState>();
    expectTypeOf<FileEncryption["settle"]>().toEqualTypeOf<() => Promise<FileEncryptionState>>();
    expectTypeOf<FileEncryption["refresh"]>().toEqualTypeOf<() => Promise<FileEncryptionState>>();
    expectTypeOf<FileEncryptionState>().toEqualTypeOf<"current" | "earlier" | "clear">();
    expectTypeOf<AppStatus["files"]>().toEqualTypeOf<readonly EncryptedFileStatus[]>();
    expectTypeOf<EncryptedFileStatus>().toEqualTypeOf<{
      readonly database: string;
      readonly file: string;
      readonly state: FileEncryptionState;
    }>();
    expectTypeOf(FILE_ENCRYPTION_RETRY_MS).toEqualTypeOf<number>();
  });

  it("opens for a tool that reads the databases without the app, as migrateTables does", () => {
    expectTypeOf(withEncryptedFiles<number>)
      .parameter(0)
      .toEqualTypeOf<{
        readonly config: Config;
        // Its laws judge where each store is kept, for a caller that loaded it.
        readonly registry?: Pick<Registry, "personalData">;
        // Their names, for one that did not: the GDPR alone without either.
        readonly laws?: readonly PrivacyLaw[];
        readonly env: AppEnv;
        readonly tenant?: string;
        readonly logger?: Logger;
        // Every store opened only to be read, for a tool that writes in none.
        readonly readOnly?: boolean;
        readonly work: (config: Config) => Promise<number>;
      }>();
    expectTypeOf(withEncryptedFiles<number>).returns.toEqualTypeOf<Promise<number>>();
    expectTypeOf(migrateTables).parameter(0).toEqualTypeOf<{
      readonly config: Config;
      readonly env?: AppEnv;
      readonly tenant?: string;
      readonly laws?: readonly PrivacyLaw[];
    }>();
  });

  it("takes the laws a tool judges a configuration under by name, as a project's file names them", () => {
    expectTypeOf(loadPrivacyLaws).toEqualTypeOf<LoadPrivacyLawsFunction>();
    expectTypeOf(loadPrivacyLaws).parameter(0).toEqualTypeOf<LoadPrivacyLawsArgs | undefined>();
    expectTypeOf<LoadPrivacyLawsArgs>().toEqualTypeOf<{ readonly root?: string }>();
    expectTypeOf(loadPrivacyLaws).returns.toEqualTypeOf<Promise<readonly PrivacyLaw[]>>();
    // What it resolves, and what a registry declares, is what every such tool takes.
    type Named = Awaited<ReturnType<typeof loadPrivacyLaws>>;
    type Declared = NonNullable<Registry["personalData"]>["laws"];
    expectTypeOf<Named>().toExtend<NonNullable<MigrateTablesArgs["laws"]>>();
    expectTypeOf<Declared>().toExtend<NonNullable<MigrateTablesArgs["laws"]>>();
    expectTypeOf<
      | MigrateTablesArgs["laws"]
      | WithEncryptedFilesArgs<unknown>["laws"]
      | TenantKeyStoresArgs["laws"]
      | RemoveStaleTenantKeysArgs["laws"]
      | RewrapTenantKeysArgs["laws"]
      | ListTenantsUnderPreviousMasterArgs["laws"]
      | ListTenantsWithKeyCopiesArgs["laws"]
      | ListForgetLedgerTenantsArgs["laws"]
    >().toEqualTypeOf<readonly PrivacyLaw[] | undefined>();
    // @ts-expect-error a law Bounda does not admit
    void migrateTables({ config: { storage: sqlite }, laws: ["pipeda"] });
  });

  it("names the laws of a registry, or of those named, for what hands them on", () => {
    expectTypeOf(privacyLawsOf).toEqualTypeOf<PrivacyLawsOfFunction>();
    expectTypeOf(privacyLawsOf).parameter(0).toEqualTypeOf<PrivacyLawsOfArgs | undefined>();
    expectTypeOf<PrivacyLawsOfArgs>().toEqualTypeOf<{
      readonly registry?: Pick<Registry, "personalData"> | undefined;
      readonly laws?: readonly PrivacyLaw[] | undefined;
    }>();
    expectTypeOf(privacyLawsOf).returns.toEqualTypeOf<readonly PrivacyLaw[]>();
    expectTypeOf(privacyLawsOf).returns.toExtend<NonNullable<MigrateTablesArgs["laws"]>>();
    // @ts-expect-error a law Bounda does not admit
    privacyLawsOf({ laws: ["pipeda"] });
  });
});

describe("pruning a forget ledger with no app running", () => {
  it("prunes one tenant from its configuration, saying where it stopped, and lists the store's tenants", () => {
    expectTypeOf(pruneTenantForgetLedger).parameter(0).toEqualTypeOf<{
      readonly config: Config;
      readonly registry: Registry;
      readonly env?: AppEnv;
      readonly tenant?: string;
      readonly store?: ForgetLedgerSource;
      readonly through?: string;
      readonly now?: Date;
      readonly logger: Logger;
      readonly errorText?: ErrorText | undefined;
      readonly actor?: string | undefined;
    }>();
    expectTypeOf(pruneTenantForgetLedger).returns.toEqualTypeOf<
      Promise<PrunedTenantForgetLedger>
    >();
    expectTypeOf<PrunedTenantForgetLedger>().toEqualTypeOf<{
      readonly tenant: string;
      readonly entries: number;
      readonly before: string;
      readonly unapplied: boolean;
      readonly named: boolean;
      readonly former: boolean;
      readonly stranded: boolean;
    }>();
    // What records the prunes of a store that prunes itself, as the Cloudflare keeper does.
    expectTypeOf(forgetLedgerPruneLogOf).parameter(0).toEqualTypeOf<ForgetLedgerPruneLogOfArgs>();
    expectTypeOf(forgetLedgerPruneLogOf).returns.toEqualTypeOf<RecordForgetLedgerPrune>();
    expectTypeOf<RecordForgetLedgerPrune>().parameter(0).toEqualTypeOf<ForgetLedgerPruneRecord>();
    expectTypeOf<RecordForgetLedgerPrune>().returns.toEqualTypeOf<Promise<void>>();
    expectTypeOf(listForgetLedgerTenants).parameter(0).toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly env?: AppEnv;
      readonly tenant?: string;
      readonly tenants?: readonly string[];
      readonly laws?: readonly PrivacyLaw[];
    }>();
    expectTypeOf(listForgetLedgerTenants).returns.toEqualTypeOf<Promise<ForgetLedgerTenants>>();
    expectTypeOf<ForgetLedgerTenants>().toEqualTypeOf<{
      readonly tenants: readonly string[];
      readonly stores: readonly ForgetLedgerStore[];
      readonly unreached: readonly UnreachedTenant[];
    }>();
    expectTypeOf<ForgetLedgerStore>().toEqualTypeOf<{
      readonly store: ForgetLedgerSource;
      readonly through: string;
      readonly tenants: readonly string[];
      readonly named: readonly string[];
      readonly former: readonly string[];
    }>();
    // What `loadProject` hands is what the prune takes.
    expectTypeOf<LoadedProject["registry"]>().toExtend<Registry>();
    expectTypeOf<UnreachedTenant>().toEqualTypeOf<{
      readonly tenant: string;
      readonly error: unknown;
    }>();
    // A configuration resolved for one tenant is a project's configuration too.
    expectTypeOf<Config>().toExtend<ListForgetLedgerTenantsArgs["config"]>();
    expectTypeOf<ProjectTenants>().toEqualTypeOf<
      readonly string[] | (() => readonly string[] | Promise<readonly string[]>)
    >();
    expectTypeOf(["acme"] as const).toExtend<ProjectTenants>();
    expectTypeOf(async () => ["acme"]).toExtend<ProjectTenants>();
    expectTypeOf<readonly number[]>().not.toExtend<ProjectTenants>();
    expectTypeOf<LoadedProject["projectConfig"]>().toEqualTypeOf<ProjectConfig>();
    expectTypeOf<LoadedProject["tenants"]>().toEqualTypeOf<() => Promise<readonly string[]>>();
    expectTypeOf<ForgetLedger["tenants"]>().toEqualTypeOf<
      (() => Promise<readonly string[]>) | undefined
    >();
    // Any value a ledger tells its store by, compared with ===.
    expectTypeOf<ForgetLedger["storeId"]>().toEqualTypeOf<unknown>();
    // A ledger over the same store for another tenant, opened at once or later.
    expectTypeOf<ForgetLedger["forTenant"]>().toEqualTypeOf<
      ((tenant: string) => ForgetLedger | Promise<ForgetLedger>) | undefined
    >();
    // What `listForgetLedgerTenants` gives of a store is what the prune takes to reach it.
    expectTypeOf<Pick<ForgetLedgerStore, "store" | "through">>().toExtend<
      Pick<PruneTenantForgetLedgerArgs, "store" | "through">
    >();
  });

  it("lists a tenant's entries no app applies, and the app applies them again", () => {
    expectTypeOf(listStrandedForgetLedgerEntries).parameter(0).toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly registry: Registry;
      readonly env?: AppEnv;
      readonly tenant?: string;
      readonly tenants?: readonly string[];
      readonly now?: Date;
    }>();
    expectTypeOf(listStrandedForgetLedgerEntries).returns.toEqualTypeOf<
      Promise<StrandedForgetLedgerEntries>
    >();
    expectTypeOf<StrandedForgetLedgerEntries>().toEqualTypeOf<{
      readonly tenant: string;
      readonly entries: readonly ForgetLedgerEntry[];
      readonly unreached: readonly UnreachedTenant[];
    }>();
    expectTypeOf<BoundaApp["applyAgain"]>()
      .parameter(0)
      .toEqualTypeOf<readonly ForgetLedgerEntry[]>();
    expectTypeOf<BoundaApp["applyAgain"]>()
      .parameter(1)
      .toEqualTypeOf<ApplyAgainOptions | undefined>();
    expectTypeOf<BoundaApp["applyAgain"]>().returns.toEqualTypeOf<
      Promise<readonly AppliedAgain[]>
    >();
    expectTypeOf<ApplyAgainOptions>().toEqualTypeOf<{ readonly actor?: string }>();
    expectTypeOf<AppliedAgain>().toEqualTypeOf<{
      readonly personId: string;
      readonly eventId: string;
      readonly kind: AppliedEntryKind;
      readonly outcome: "applied" | "held" | "reconciled" | "inapplicable";
    }>();
    expectTypeOf<AppliedEntryKind>().toEqualTypeOf<
      "forgetting" | "restriction" | "redaction" | "disclosure"
    >();
    // What a client cannot do: only the app applies entries again.
    expectTypeOf<BoundaClient>().not.toHaveProperty("applyAgain");
  });
});

describe("rotating the master key across tenants", () => {
  it("rewraps every tenant of the store from the configuration, naming those left", () => {
    expectTypeOf(rewrapTenantKeys).parameter(0).toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly tenant?: string;
      readonly tenants?: readonly string[];
      readonly laws?: readonly PrivacyLaw[];
    }>();
    // What loadProject hands over, and one tenant's configuration alike.
    expectTypeOf<LoadedProject["projectConfig"]>().toExtend<RewrapTenantKeysArgs["config"]>();
    expectTypeOf<Config>().toExtend<RewrapTenantKeysArgs["config"]>();
    expectTypeOf(rewrapTenantKeys).returns.toEqualTypeOf<Promise<RewrappedTenantKeys>>();
    expectTypeOf<RewrappedTenantKeys>().toEqualTypeOf<{
      readonly rewrapped: readonly string[];
      readonly left: readonly { readonly tenant: string; readonly error: unknown }[];
      readonly unreached: readonly UnreachedTenant[];
    }>();
    expectTypeOf(listTenantsUnderPreviousMaster)
      .parameter(0)
      .toEqualTypeOf<ListTenantsUnderPreviousMasterArgs>();
    expectTypeOf<ListTenantsUnderPreviousMasterArgs>().toEqualTypeOf<{
      readonly config: Config;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly laws?: readonly PrivacyLaw[];
    }>();
    expectTypeOf(listTenantsUnderPreviousMaster).returns.toEqualTypeOf<
      Promise<readonly string[]>
    >();
    expectTypeOf<ListTenantKeysArgs>().toEqualTypeOf<{
      readonly cursor: string | null;
      readonly limit: number;
    }>();
  });
});

describe("the copies of tenants' keys across tenant key stores", () => {
  it("reads every store the configuration names, and removes the copies a move left", () => {
    expectTypeOf(inspectTenantKeys).parameter(0).toEqualTypeOf<TenantKeyStoresArgs>();
    expectTypeOf<TenantKeyStoresArgs>().toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly tenant?: string;
      readonly tenants?: readonly string[];
      readonly laws?: readonly PrivacyLaw[];
    }>();
    expectTypeOf(inspectTenantKeys).returns.toEqualTypeOf<Promise<TenantKeysInspection>>();
    expectTypeOf<TenantKeysInspection>().toEqualTypeOf<{
      readonly stores: number;
      readonly underPreviousMaster: readonly string[];
      readonly stale: readonly StaleTenantKey[];
      readonly failed: readonly FailedTenantKey[];
      readonly unreached: readonly UnreachedTenant[];
    }>();
    expectTypeOf<StaleTenantKey>().toEqualTypeOf<{
      readonly tenant: string;
      readonly namedBy: string;
      readonly former: boolean;
      readonly named: NamedTenantKeys;
      readonly lost: { readonly versions: readonly string[]; readonly files: readonly string[] };
      readonly retired: {
        readonly versions: readonly string[];
        readonly files: readonly string[];
      };
    }>();
    expectTypeOf<NamedTenantKeys>().toEqualTypeOf<
      "forgotten" | "anew" | "holds" | "differs" | "lacks"
    >();
    expectTypeOf<FailedTenantKey>().toEqualTypeOf<{
      readonly tenant: string;
      readonly error: unknown;
    }>();
    expectTypeOf(removeStaleTenantKeys).parameter(0).toEqualTypeOf<RemoveStaleTenantKeysArgs>();
    expectTypeOf<RemoveStaleTenantKeysArgs>().toExtend<TenantKeyStoresArgs>();
    expectTypeOf<RemoveStaleTenantKeysArgs["only"]>().toEqualTypeOf<
      readonly string[] | undefined
    >();
    expectTypeOf<RemoveStaleTenantKeysArgs["despiteLostKeys"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<RemoveStaleTenantKeysArgs["despiteForgetting"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf(removeStaleTenantKeys).returns.toEqualTypeOf<Promise<RemovedStaleTenantKeys>>();
    expectTypeOf<RemovedStaleTenantKeys>().toEqualTypeOf<{
      readonly removed: readonly RemovedTenantKeyCopy[];
      readonly refused: readonly RefusedStaleTenantKey[];
      readonly unreached: readonly UnreachedTenant[];
    }>();
    expectTypeOf<RemovedTenantKeyCopy>().toExtend<StaleTenantKey>();
    expectTypeOf<Omit<RemovedTenantKeyCopy, keyof StaleTenantKey>>().toEqualTypeOf<{
      readonly moved: boolean;
    }>();
    expectTypeOf<RefusedStaleTenantKey>().toEqualTypeOf<{
      readonly tenant: string;
      readonly namedBy: string;
      readonly former: boolean;
      readonly moved: boolean;
      readonly named: NamedTenantKeys | null;
      readonly error: unknown;
    }>();
  });

  it("names the forget ledgers a tenant's entries were kept in before, which every walk reads", () => {
    const ledger = defineForgetLedger(() => {
      throw new Error("never opened");
    });
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: { store: ledger }, formerForgetLedgers: [ledger] },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a path is not a ledger
      runtime: { personalData: { forgetLedger: ledger, formerForgetLedgers: ["./ledger/old.db"] } },
    });
    expectTypeOf<ResolvedConfig["runtime"]["personalData"]["formerForgetLedgers"]>().toEqualTypeOf<
      readonly ForgetLedgerSource[]
    >();
  });

  it("names the stores a tenant's key was kept in before, which every walk reads and the app sweeps", () => {
    defineConfig({
      storage: sqlite,
      ports,
      runtime: {
        personalData: { forgetLedger: ledger, tenantKeys: keys, formerTenantKeys: [keys] },
      },
    });
    defineConfig({
      storage: sqlite,
      ports,
      // @ts-expect-error a path is not a store
      runtime: { personalData: { forgetLedger: ledger, formerTenantKeys: ["./keys/old.db"] } },
    });
    expectTypeOf<ResolvedConfig["runtime"]["personalData"]["formerTenantKeys"]>().toEqualTypeOf<
      readonly TenantKeySource[]
    >();
    expectTypeOf<BoundaApp["removeKeyCopies"]>().toEqualTypeOf<
      (options?: RemoveKeyCopiesOptions) => Promise<RemovedStaleTenantKeys>
    >();
    expectTypeOf<RemoveKeyCopiesOptions>().toEqualTypeOf<{
      readonly despiteForgetting?: boolean;
    }>();
    expectTypeOf(listTenantsWithKeyCopies)
      .parameter(0)
      .toEqualTypeOf<ListTenantsWithKeyCopiesArgs>();
    expectTypeOf<ListTenantsWithKeyCopiesArgs>().toEqualTypeOf<{
      readonly config: Config;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly laws?: readonly PrivacyLaw[];
    }>();
    expectTypeOf(listTenantsWithKeyCopies).returns.toEqualTypeOf<Promise<TenantsWithKeyCopies>>();
    expectTypeOf<TenantsWithKeyCopies>().toEqualTypeOf<{
      readonly tenants: readonly string[];
      readonly only: readonly string[];
      readonly failed: readonly unknown[];
    }>();
  });

  it("hands an app the whole project, so forgetting its tenant reaches every store", () => {
    expectTypeOf<AppProject>().toEqualTypeOf<{
      readonly config: ProjectConfig;
      readonly tenants?: ProjectTenants;
    }>();
    expectTypeOf<CreateAppArgs<Registry>["project"]>().toEqualTypeOf<AppProject | undefined>();
    expectTypeOf<BootArgs["tenants"]>().toEqualTypeOf<ProjectTenants | undefined>();
    // What loadProject hands over is the project an app takes.
    expectTypeOf<{
      readonly config: LoadedProject["projectConfig"];
      readonly tenants: LoadedProject["tenants"];
    }>().toExtend<AppProject>();
  });
});

describe("testing a forgotten tenant", () => {
  it("checks a test app or an adapter, for values of the tenant's persons", () => {
    expectTypeOf(expectTenantForgotten).returns.toEqualTypeOf<Promise<void>>();
    expectTypeOf<ExpectTenantForgottenOptions["values"]>().toEqualTypeOf<
      readonly unknown[] | undefined
    >();
    expectTypeOf<TenantNotForgottenError["problems"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf(createTestKeys()).toEqualTypeOf<EphemeralKeys>();
    expectTypeOf<EphemeralKeys["tenantKeys"]>().toEqualTypeOf<TenantKeyStoreDefinition>();
  });
});
