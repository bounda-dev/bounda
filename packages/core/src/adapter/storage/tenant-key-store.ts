/**
 * One version of a tenant's key as the tenant key store keeps it: its id, which the keys it wraps
 * name, its check value, the key wrapped under the master key `wrappedBy` names, in base64, and
 * when it was created.
 */
export interface StoredTenantKey {
  readonly kid: string;
  readonly fingerprint: string;
  readonly key: string;
  readonly wrappedBy: string;
  readonly createdAt: string;
}

/**
 * The key a database file of the tenant is encrypted under, for an engine that encrypts it, such
 * as libSQL: which database, its id, the key wrapped under the version of the tenant's key, or the
 * master key, `wrappedBy` names, in base64, when it was created, and when the file was first found
 * encrypted under it.
 */
export interface StoredFileKey {
  readonly database: string;
  readonly id: string;
  readonly key: string;
  readonly wrappedBy: string;
  readonly createdAt: string;
  /**
   * Absent until the file opens under it: retiring the tenant key's older versions keeps the
   * file's earlier keys until then.
   */
  readonly appliedAt?: string;
}

/**
 * A version of a tenant's key that `retireTenantKeys` destroyed, by its id and check value, and
 * when: what tells a copy of the record kept elsewhere, which may still hold it, from another
 * lineage of keys.
 */
export interface RetiredTenantKey {
  readonly kid: string;
  readonly fingerprint: string;
  readonly at: string;
}

/**
 * A key of a database file of the tenant that `retireTenantKeys` destroyed once the file opened
 * under a later one, by its database and id, and when.
 */
export interface RetiredFileKey {
  readonly database: string;
  readonly id: string;
  readonly at: string;
}

/**
 * The access log's record of a forgetting, until it is taken: who asked for the forgetting,
 * `null` for nobody, and which instance of the tenant's app takes the record until when, the
 * one that forgot the tenant first, then any instance once that time passed.
 */
export interface UnrecordedForgetting {
  readonly actor: string | null;
  readonly claimedBy: string;
  readonly claimedUntil: string;
}

/**
 * The forgetting of a tenant: when, and the id of the `TenantForgotten` event that records it, so
 * a database that lacks it, restored from a copy, is given the same one. `files` keeps the keys of
 * its encrypted database files, under the master key, only until its recipients are told;
 * `unrecorded` its record in the access log, until the log took it.
 */
export interface TenantForgetting {
  readonly at: string;
  readonly eventId: string;
  readonly files?: readonly StoredFileKey[];
  readonly unrecorded?: UnrecordedForgetting;
}

/**
 * A declaration of the app's recipients that a start could not write to the tenant's database,
 * frozen then: each `from` renamed to its `to`, in order, then `ports` declared with what the
 * stream held through `position` presumed theirs, as of `at`. `id` names it once written, so it is
 * written once.
 */
export interface PendingRecipientDeclaration {
  readonly id: string;
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  readonly ports: readonly { readonly port: string; readonly categories: readonly string[] }[];
  readonly position: number;
  readonly at: string;
  /**
   * The categories the declaring app retired, absent when none is: a port declared keeps each its
   * stored declaration, or that of a port renamed to it, named, as it may hold it still.
   */
  readonly retiredCategories?: readonly string[];
}

/**
 * Everything the tenant key store keeps of one tenant: the database its keys belong to, by the
 * random id that database was given, the versions of its key, the one in force first, and, once
 * it is forgotten, the forgetting, with no version left.
 */
export interface TenantKeyRecord {
  readonly store: string;
  readonly keys: readonly StoredTenantKey[];
  readonly forgotten: TenantForgetting | null;
  /**
   * The keys of its encrypted database files, the one in force of each database first.
   */
  readonly files?: readonly StoredFileKey[];
  /**
   * The versions of its key retired, oldest first, absent when none was: a copy of the record
   * that still holds one loses nothing the tenant needs when it is removed. None once forgotten.
   */
  readonly retiredKeys?: readonly RetiredTenantKey[];
  /**
   * The keys of its database files retired, oldest first, absent when none was. None once
   * forgotten.
   */
  readonly retiredFiles?: readonly RetiredFileKey[];
  /**
   * When `freezeTenant` froze the tenant, as an ISO timestamp, absent while it is not frozen: no
   * version is put in force or retired, and no file is given a key, until `unfreezeTenant`.
   */
  readonly frozenAt?: string;
  /**
   * The declarations of the app's recipients that starts on the frozen tenant could not write to
   * its database, oldest first: every instance reads the tenant's recipients as if they were
   * written, until the thaw, or the tenant's forgetting, writes them and removes them. Absent when
   * there is none.
   */
  readonly pendingRecipients?: readonly PendingRecipientDeclaration[];
}

export interface VersionedTenantKeyRecord extends TenantKeyRecord {
  /**
   * Raised by one at every write, from 1 for the first.
   */
  readonly revision: number;
}

/**
 * Where the keys of tenants live, outside every tenant's database, so neither a copy of one nor a
 * restore brings back a tenant key once its tenant is forgotten: a table in another database, a
 * KV namespace, or a store of your own. Keeps one record per tenant.
 *
 * `put` writes `record` as the next revision only while the tenant's record is still at
 * `expected`, `null` for none, and reports whether it did: of two writers, one wins and the other
 * reads again. A store that cannot compare and set, such as KV, must be written by one writer per
 * tenant, as a Durable Object is.
 */
export interface TenantKeyStore {
  get(tenant: string): Promise<VersionedTenantKeyRecord | null>;
  put(tenant: string, record: TenantKeyRecord, expected: number | null): Promise<boolean>;
  /**
   * Removes the tenant's record only while it is still at `expected`, and reports whether it did:
   * what removing a copy left in a store the tenant's configuration no longer names goes through.
   */
  remove(tenant: string, expected: number): Promise<boolean>;
  /**
   * A page of the tenants it holds a record of, from `cursor` (`null` for the first page), about
   * `limit` of them: what a rotation of the master key goes through.
   */
  list(args: ListTenantKeysArgs): Promise<TenantKeysPage>;
  /**
   * `true` for a store each tenant's record of which one writer alone may write, as KV is, since
   * it cannot compare and set: nothing but that writer rewraps a record there.
   */
  readonly oneWriterPerTenant?: boolean;
  /**
   * What tells the store the records are kept in, compared with `===`: stores with one `storeId`
   * are one store, whichever configuration builds them, and every command that goes through the
   * stores reads it once. An adapter's store gives one. A store of your own that a configuration
   * defines anew for every tenant gives one too, such as the name of its database, never a secret;
   * without it, each definition is a store of its own.
   */
  readonly storeId?: unknown;
  close?(): Promise<void>;
}

export interface ListTenantKeysArgs {
  readonly cursor: string | null;
  readonly limit: number;
}

export interface TenantKeysPage {
  readonly tenants: readonly string[];
  /**
   * Where the next page starts, `null` after the last.
   */
  readonly cursor: string | null;
}
