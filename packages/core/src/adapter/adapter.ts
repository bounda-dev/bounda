import type { Logger } from "../contracts/logger.ts";
import type { ForgetLedgerDefinition } from "../kernel/personal-data/forget-ledger.ts";
import type { KeyWrapperDefinition } from "../kernel/personal-data/key-wrapper.ts";
import type { TenantKeyStoreDefinition } from "../kernel/personal-data/tenant-key-source.ts";
import type { FieldsRecord } from "../modules/view.ts";
import type { AdapterDefinition } from "./adapter-definition.ts";
import type { AcceptedDeclarationStore } from "./storage/accepted-declaration-store.ts";
import type { CheckpointStore } from "./storage/checkpoint-store.ts";
import type { DeadLetterStore } from "./storage/dead-letter-store.ts";
import type { EncryptedFile, FileEncryption } from "./storage/encrypted-file.ts";
import type { EventNotifier } from "./storage/event-notifier.ts";
import type { EventStore } from "./storage/event-store.ts";
import type { CreateForgetLedgerArgs, ForgetLedger } from "./storage/forget-ledger.ts";
import type { IdempotencyStore } from "./storage/idempotency-store.ts";
import type { InboxLedger } from "./storage/inbox-ledger.ts";
import type { IndexKeyStore } from "./storage/index-key-store.ts";
import type { InspectedTable } from "./storage/inspection.ts";
import type { PersonStore } from "./storage/person-store.ts";
import type { PersonalKeyStore } from "./storage/personal-key-store.ts";
import type { RecipientStore } from "./storage/recipient-store.ts";
import type { RestrictedPersonsStore, RestrictedReads } from "./storage/restricted-persons.ts";
import type { Scheduler } from "./storage/scheduler.ts";
import type { UnsettledRowsArgs } from "./storage/sealed-fields.ts";
import type { SnapshotStore } from "./storage/snapshot-store.ts";
import type { SubscriberFailureStore } from "./storage/subscriber-failure-store.ts";
import type { StoredReadClient, Table } from "./storage/table.ts";
import type { TenancyStore } from "./storage/tenancy-store.ts";
import type { TenantFenceStore } from "./storage/tenant-fence.ts";
import type { TenantKeyStore } from "./storage/tenant-key-store.ts";

/**
 * The write-side stores bound to one open transaction: what `Storage.transact` runs its
 * work with. What the work writes through them commits together when it resolves and rolls
 * back together when it throws. `eventStore.load` sees the events the work appended; what the
 * other stores read back while the transaction is open is the store as committed, or the
 * transaction's own writes, depending on the adapter, so the work must not depend on it.
 */
export interface StorageTransaction {
  readonly eventStore: EventStore;
  readonly inboxLedger: InboxLedger;
  readonly deadLetterStore: DeadLetterStore;
  readonly scheduler: Scheduler;
  readonly idempotencyStore: IdempotencyStore;
  readonly personalKeys: PersonalKeyStore;
  readonly persons: PersonStore;
  /**
   * What went to which recipient, read and written by the transactions that record a disclosure
   * and those that append an event recipients are told of, so neither misses the other.
   */
  readonly recipients: RecipientStore;
  /**
   * So forgetting a person removes their snapshots with their key. Snapshots are a cache, so an
   * adapter may remove them at once rather than when the transaction commits.
   */
  readonly snapshotStore: SnapshotStore;
  /**
   * Checkpoints written with the rest. Transactions run one at a time, so a row the work reads is
   * written by no other transaction until this one ends: what a lease taken in one and a write
   * that must not follow it once it was taken agree on.
   */
  readonly checkpointStore: CheckpointStore;
  /**
   * Each subscriber's last failure, written with the rest: the dispatcher files one in the
   * transaction that reads whom it names, so no other transaction moves that between the two.
   */
  readonly subscriberFailures: SubscriberFailureStore;
  /**
   * The personal data declaration the database accepted, read by every transaction that destroys
   * personal data and written by the one that accepts another.
   */
  readonly acceptedDeclaration: AcceptedDeclarationStore;
}

/**
 * Everything the write side and the reactive runners need from one storage backend.
 */
export interface Storage {
  readonly eventStore: EventStore;
  readonly checkpointStore: CheckpointStore;
  readonly inboxLedger: InboxLedger;
  readonly deadLetterStore: DeadLetterStore;
  readonly scheduler: Scheduler;
  readonly idempotencyStore: IdempotencyStore;
  readonly personalKeys: PersonalKeyStore;
  /**
   * Whose processing is restricted, read by every command that touches a person.
   */
  readonly persons: PersonStore;
  readonly recipients: RecipientStore;
  /**
   * Written by the snapshot subscriber, outside any command's transaction, and read by every
   * command of an aggregate with snapshots.
   */
  readonly snapshotStore: SnapshotStore;
  /**
   * The last failure of each subscriber, filed by the dispatcher through `transact` and resolved
   * outside it.
   */
  readonly subscriberFailures: SubscriberFailureStore;
  /**
   * The personal data declaration the database accepted, written through `transact`.
   */
  readonly acceptedDeclaration: AcceptedDeclarationStore;
  /**
   * The database's own key, wrapped under the tenant's: the blind indexes of every read model are
   * computed under it, and snapshots and remembered answers sealed. Read when the app starts.
   */
  readonly indexKeys: IndexKeyStore;
  /**
   * Which tenant the database belongs to, read when the app starts and, while it runs, to tell
   * that the tenant was forgotten.
   */
  readonly tenancy: TenancyStore;
  /**
   * The database's fence, which every write through this storage checks in its own transaction,
   * those outside `transact` included.
   */
  readonly fence: TenantFenceStore;
  /**
   * The same storage, whose writes go through the fence while it says the tenant is forgotten, as
   * while it is open, and are refused while it is frozen: what settles a forgetting and tells its
   * recipients. Nothing that serves a live tenant uses it.
   */
  forgotten(): Storage;
  /**
   * Only for a backend that can push new events; without it the dispatcher only polls.
   */
  readonly notifier?: EventNotifier;
  /**
   * Removes everything the database holds, its tables included, for an engine that keeps copies
   * of it no key of the tenant's opens: what an app whose tenant was forgotten runs once its
   * recipients are told. Nothing uses the storage after it.
   */
  discard?(): Promise<void>;
  /**
   * Runs `work` in one transaction over the write-side stores: everything it writes through the
   * transaction's stores lands together or not at all. A stale `expectedVersion` on any append
   * rejects with `ConcurrencyError` and rolls the rest back. The work goes through the
   * transaction's stores only: the storage's own may wait on the transaction (a single-writer
   * queue) or write outside it. It must not wait on anything outside the store either: on a
   * single-writer engine the transaction holds the store's only writer.
   */
  transact<T>(work: (transaction: StorageTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * What one read model needs from its storage backend.
 */
export interface ReadModelStorage<Row extends object = Record<string, unknown>, Raw = unknown> {
  readonly table: Table<Row>;
  readonly client: StoredReadClient<Row, Raw>;
  /**
   * The reads a query makes, which leave out the rows of restricted persons as the database's copy
   * of who is restricted says.
   */
  readonly restricted: RestrictedReads<Row>;
  /**
   * The checkpoints of this read model's projections, in the same database as its rows.
   */
  readonly checkpointStore: CheckpointStore;
  /**
   * The fence of the read model's database, which every write to its rows and checkpoints checks
   * in its own transaction, as `Storage.fence` does.
   */
  readonly fence: TenantFenceStore;
  /**
   * Runs `work` in one transaction holding the lock named `subscriber`. What it writes through the
   * transaction's `table`, `client` and `checkpointStore` commits when it resolves and rolls back
   * when it throws, all together, so a batch and the checkpoint past it are never apart. When
   * another holder has the lock, `wait: false` resolves at once with `acquired: false`; a database
   * with a single writer may wait regardless.
   */
  transact<T>(args: ReadModelTransactArgs<Row, T>): Promise<ReadModelTransacted<T>>;
  close(): Promise<void>;
}

/**
 * The read model's stores bound to one transaction; `client.raw` is the driver's transaction handle.
 */
export interface ReadModelTransaction<Row extends object = Record<string, unknown>> {
  readonly table: Table<Row>;
  readonly client: StoredReadClient<Row>;
  readonly checkpointStore: CheckpointStore;
  /**
   * The database's copy of who is restricted, shared by every read model in it, which the runtime
   * keeps under its own subscriber.
   */
  readonly restrictedPersons: RestrictedPersonsStore;
  /**
   * Up to `limit` rows of the table, as `table` reads them, holding a value in one of `sealed` that
   * does not start as an envelope's JSON does (`ENVELOPE_PREFIX`), or a value in one of `keyed`
   * whose key field has none: what a write through `client.raw` left, which the runtime seals
   * before the transaction commits.
   */
  unsettled(args: UnsettledRowsArgs): Promise<readonly Row[]>;
}

export interface ReadModelTransactArgs<Row extends object, T> {
  readonly subscriber: string;
  readonly wait: boolean;
  /**
   * Goes through the fence while it says the tenant is forgotten, as `Storage.forgotten` does.
   */
  readonly forgotten?: boolean;
  readonly work: (transaction: ReadModelTransaction<Row>) => Promise<T>;
}

export type ReadModelTransacted<T> =
  { readonly acquired: true; readonly value: T } | { readonly acquired: false };

/**
 * A read model being rebuilt from scratch, next to the live one. Projections write into `table`
 * while queries keep reading the live table; `commit` swaps the two and drops the old one, `abort`
 * drops what was built, `pause` keeps it for a later rebuild with the same `progress`. Each of the
 * three releases the adapter's resources, even when it fails, and only the first to run does: an
 * `abort` after a failed `commit` releases nothing twice. Once a newer rebuild of the read model
 * opens, this one is fenced off as `rebuildFencing` describes.
 */
export interface ReadModelRebuild<Row extends object = Record<string, unknown>, Raw = unknown> {
  readonly table: Table<Row>;
  readonly client: StoredReadClient<Row, Raw>;
  /**
   * Whether `table` is the shadow a paused rebuild left under the same `progress`, rows included,
   * rather than a fresh one, as when that shadow has other fields than `fields`.
   */
  readonly resumed: boolean;
  /**
   * The position the shadow holds the events up to: the one saved under `progress` when resumed,
   * 0 for a fresh shadow.
   */
  readonly position: number;
  /**
   * The checkpoints in the read model's database, where `progress` is kept.
   */
  readonly checkpointStore: CheckpointStore;
  /**
   * Runs `work` in one transaction on the shadow, which commits or rolls back as one, so a batch
   * and the progress past it are never apart.
   */
  transact<T>(work: (transaction: ReadModelTransaction<Row>) => Promise<T>): Promise<T>;
  /**
   * In one transaction, holding the lock named `subscriber` as `ReadModelStorage.transact` does:
   * the shadow takes the live table's place, the checkpoint `subscriber` is set to `position`,
   * so the projections carry on from there, each of `marks` is set, and `progress` is forgotten.
   */
  commit(args: CommitReadModelRebuildArgs): Promise<void>;
  /**
   * Drops the shadow and forgets `progress`.
   */
  abort(): Promise<void>;
  pause(): Promise<void>;
}

export interface CommitReadModelRebuildArgs {
  readonly subscriber: string;
  readonly position: number;
  /**
   * Checkpoints set in the same transaction, which describe the table that takes the live one's
   * place.
   */
  readonly marks?: Readonly<Record<string, number>>;
}

export interface CreateReadModelRebuildArgs extends CreateReadModelArgs {
  /**
   * The checkpoint the rebuild keeps its position under, named under the read model's
   * `rebuildFencing(name).progress`. The shadow a paused rebuild left is reopened, rows included,
   * when this checkpoint says it got somewhere; otherwise a fresh one replaces it, and this
   * checkpoint, set to 0, is left the only one under that prefix.
   */
  readonly progress: string;
}

export interface CreateReadModelArgs {
  readonly name: string;
  readonly fields: FieldsRecord;
  readonly logger: Logger;
}

export interface DropReadModelArgs {
  readonly name: string;
  /**
   * The lock its projections take, as `ReadModelStorage.transact` does.
   */
  readonly subscriber: string;
  /**
   * Goes through the fence while it says the tenant is forgotten, as `Storage.forgotten` does.
   */
  readonly forgotten?: boolean;
  /**
   * Whether to drop it, asked once the locks are held. What it writes through `checkpointStore`
   * commits with the drop, and rolls back when it throws.
   */
  readonly decide: (checkpointStore: CheckpointStore) => Promise<boolean>;
}

export interface RestoreArgs {
  /**
   * Where the copy is, as the engine names a database: a file's path for SQLite.
   */
  readonly copy: string;
}

/**
 * A storage adapter, as `sqlite({ path })` returns: the definition `bounda.config.ts` holds plus
 * the factories the kernel calls at boot and when rebuilding a read model.
 */
export interface Adapter<Name extends string = string, Options = unknown>
  extends AdapterDefinition<Name, Options> {
  /**
   * Opens the write side, creating its tables when missing. A factory that throws has released
   * whatever it took: the kernel only closes the stores it was given.
   */
  createStorage(): Promise<Storage>;
  /**
   * Opens a read model's table, creating or evolving it from `fields`; throws `ConfigurationError`
   * on a change that needs a rebuild. Sets `unsourcedMark(name)` as that says. Releases what it
   * took when it throws, as `createStorage`.
   */
  createReadModel<Row extends object>(args: CreateReadModelArgs): Promise<ReadModelStorage<Row>>;
  /**
   * Opens a shadow of the read model with the current `fields`; the live table stays untouched
   * until `commit`. Releases what it took when it throws, as `createStorage`.
   */
  rebuildReadModel<Row extends object>(
    args: CreateReadModelRebuildArgs,
  ): Promise<ReadModelRebuild<Row>>;
  /**
   * Removes the table of a read model the app no longer declares, and the shadow a rebuild of it
   * left. In one transaction, holding the lock named `subscriber` and then `rebuildFencing(name)`'s:
   * runs `decide`, and drops what there is when it resolves `true`; a table something of the app's
   * own depends on, such as a view, may stay, emptied. Resolves what `decide` did.
   */
  dropReadModel(args: DropReadModelArgs): Promise<boolean>;
  /**
   * Opens a forget ledger in this database, for an app whose storage is another one. Touches the
   * database only when the ledger is first used, creating its table then, so a database that is
   * down when the app starts fails the ledger's calls, never the start.
   */
  createForgetLedger(args: CreateForgetLedgerArgs): Promise<ForgetLedger>;
  /**
   * Opens a tenant key store in this database, for apps whose storage is another one, any number of
   * tenants in one store. Touches the database only when the store is first used, creating its
   * table then.
   */
  createTenantKeyStore(): Promise<TenantKeyStore>;
  /**
   * The same database, opened only to be read: what it opens creates, migrates and writes nothing,
   * and the engine itself refuses a write where it can. A store whose tables are missing or behind
   * this version of Bounda rejects with `ConfigurationError`, one past it with
   * `StorageSchemaTooNewError`; any write, with `ReadOnlyError`. A read model's table may have
   * other fields than the ones asked for, as code not deployed yet declares, or its database none of
   * Bounda's tables: opening it does not fail, reading its rows does.
   */
  readOnly(): Adapter<Name, Options>;
  /**
   * Keys that live as long as this adapter's stores, for an app that sets neither
   * `runtime.personalData.keyWrapper` nor `runtime.personalData.tenantKeys`: what `memory()`
   * brings, since nothing it keeps outlives the process. Absent from an adapter whose data does.
   */
  readonly ephemeralKeys?: EphemeralKeys;
  /**
   * A forget ledger that lives as long as this adapter's stores, for an app that declares personal
   * data and sets no `runtime.personalData.forgetLedger`: what `memory()` brings, since no backup of
   * what it keeps outlives the process. Absent from an adapter whose data does.
   */
  readonly ephemeralForgetLedger?: ForgetLedgerDefinition;
  /**
   * The file this adapter's database lives in, when the adapter encrypts it under a key of the
   * tenant's: an app with a key wrapper and a tenant key store opens it through it. Absent from
   * an adapter whose database is no file of its own, or that is told not to encrypt it.
   */
  readonly encryptedFile?: EncryptedFile;
  /**
   * Where the file stands, on the adapter `encryptedFile.open` returned: the app reports it in its
   * status and encrypts it once it can.
   */
  readonly fileEncryption?: FileEncryption;
  /**
   * Every table this adapter's database holds under its table prefix, storage, read models and
   * forget ledger alike, each row as stored, without opening anything: what `expectForgotten`
   * searches. It reads the whole database, so it is for tests.
   */
  inspect(): Promise<readonly InspectedTable[]>;
  /**
   * The version of each scope of Bounda's tables this adapter knows, as its database holds it,
   * `0` for one never migrated there, beside the latest this version of Bounda migrates it to.
   * Reads only: nothing is created or migrated. `[]` for an adapter without tables.
   */
  schemaVersions(): Promise<readonly SchemaVersion[]>;
  /**
   * Brings the tables of `scopes` in this adapter's database to their latest version, as opening
   * them does, and resolves to the versions after, as `schemaVersions` gives them: what
   * `bounda migrate` runs before a deploy. Throws `StorageSchemaTooNewError` for a scope a newer
   * version migrated, writing nothing.
   */
  migrate(scopes: readonly SchemaScopeName[]): Promise<readonly SchemaVersion[]>;
  /**
   * Puts back a copy of this database, taken with the engine's own tools, in place and in one
   * write transaction: an app running on it reads the database as it was or as the copy has it,
   * never in between. The restore is counted in the same transaction, once, and the first instance
   * to find it, running or started after, forget ledger or not, starts its background jobs over as
   * after any other. Every table, index and trigger
   * becomes the copy's, its Bounda tables brought to the versions this database held. Throws
   * `ConfigurationError` for a copy that is missing, does not open, or is another tenant's, and
   * `StorageSchemaTooNewError` for one a newer version migrated; either way nothing changes.
   * What `bounda restore` runs. Absent from an adapter whose engine has its own way, as
   * PostgreSQL's `pg_restore --single-transaction`, or none.
   */
  restore?(args: RestoreArgs): Promise<void>;
}

/**
 * A master key and a tenant key store that live in the process alone.
 */
export interface EphemeralKeys {
  readonly keyWrapper: KeyWrapperDefinition;
  readonly tenantKeys: TenantKeyStoreDefinition;
}

/**
 * An adapter that brings a forget ledger of its own, as `memory()` and SQLite in memory do: an app
 * that declares personal data needs no `runtime.personalData.forgetLedger` over it, and
 * `defineConfig` asks for none.
 */
export interface BringsForgetLedger {
  readonly ephemeralForgetLedger: ForgetLedgerDefinition;
}

/**
 * A set of Bounda's tables versioned together: `storage`, the write side; `checkpoints`, the
 * positions of the subscribers, which read models in a database of their own keep there too;
 * `forget-ledger`, a forget ledger's table, wherever it lives; and `tenant-keys`, a tenant key
 * store's table, wherever it lives.
 */
export type SchemaScopeName = "storage" | "checkpoints" | "forget-ledger" | "tenant-keys";

/**
 * Where one scope of Bounda's tables stands in a database, as `Adapter.schemaVersions` reads it.
 */
export interface SchemaVersion {
  readonly scope: string;
  /**
   * How many of the scope's migrations the database applied.
   */
  readonly version: number;
  /**
   * How many this version of Bounda has.
   */
  readonly latest: number;
}

export interface IsAdapterFunction {
  (value: unknown): value is Adapter;
}

/**
 * Whether a value is an adapter with its factories, as `sqlite(...)` returns, rather than a bare
 * definition: what opens a project's storage outside the app, as the CLI does.
 */
export const isAdapter: IsAdapterFunction = (value): value is Adapter =>
  typeof value === "object" &&
  value !== null &&
  Reflect.get(value, "kind") === "bounda-adapter" &&
  typeof Reflect.get(value, "createStorage") === "function" &&
  typeof Reflect.get(value, "createReadModel") === "function" &&
  typeof Reflect.get(value, "rebuildReadModel") === "function";
