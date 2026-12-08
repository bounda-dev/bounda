import { DurableObject } from "cloudflare:workers";
import {
  ConfigurationError,
  errorFields,
  FORGET_LEDGER_CARRY_SHARE,
  forgetLedgerCarryAge,
  forgetLedgerPruneLogOf,
  type Logger,
  type Registry,
  resolveErrorText,
} from "@bounda-dev/core";
import type {
  AppendForgetLedgerOptions,
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerMark,
  LandedForgetLedgerEntry,
  ListTenantKeysArgs,
  PruneForgetLedgerArgs,
  ReadForgetLedgerArgs,
  ReadLandedForgetLedgerArgs,
  TenantFence,
  TenantFenceSetOptions,
  TenantKeyRecord,
  TenantKeyStore,
  TenantKeysPage,
  VersionedTenantKeyRecord,
} from "@bounda-dev/core/adapter";
import { DEFAULT_TABLE_PREFIX, quoteIdentifier } from "@bounda-dev/core/adapter/sql";
import { type Config, DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "@bounda-dev/core/config";
import { durableObjectAdapter } from "./adapter.ts";
import type { BoundaObjectMethods } from "./bounda-object.ts";
import { cloudflareStorageOf } from "./definition.ts";
import { checkObjectJurisdiction } from "./jurisdiction.ts";
import { workersLogger } from "./logger.ts";
import { type RpcOutcome, settle, unwrap } from "./outcome.ts";
import { findBoundaNamespace, objectIdOf } from "./tenant-stub.ts";

// The name of the keeper that lists the tenants; every other keeper is one tenant's, named by
// `keeperNameOf`, which never gives this one.
export const KEEPER_DIRECTORY = "directory";
const TENANT_KEEPER = "tenant:";

export interface KeeperNameOfFunction {
  (tenant: string): string;
}

export const keeperNameOf: KeeperNameOfFunction = (tenant) => `${TENANT_KEEPER}${tenant}`;

const DIRECTORY_TABLE = quoteIdentifier(`${DEFAULT_TABLE_PREFIX}keeper_tenants`);
// Where a tenant's keeper keeps how long its ledger keeps each entry, in its key-value storage.
const KEEP_FOR_KEY = "bounda:ledger-keep-for";
// And how often the tenant's app reads it again.
const RECONCILE_EVERY_KEY = "bounda:ledger-reconcile-every";
// And when it last woke the tenant's object, under the retention it keeps now.
const WOKEN_KEY = "bounda:ledger-woken";
// How long it waits to wake the object again after it could not, at most.
const WAKE_RETRY_MS = 60 * 60_000;
// The share of `keepFor` a wake comes after the last while an entry is past the age the app copies
// it at: half of what `keepFor` leaves after that age at its latest, so an entry that reaches it
// just after a wake is woken for again before the alarm removes it.
const WAKE_AGAIN_SHARE = (1 - FORGET_LEDGER_CARRY_SHARE) / 2;

// How long the keeper keeps each entry, and how often the tenant's app reads them, as its ledger
// told it.
interface Retention {
  readonly keepForMs: number;
  readonly reconcileEveryMs: number;
}

interface LastWake {
  readonly at: number;
  readonly woken: boolean;
}

/**
 * What a keeper object answers over RPC, each method an outcome as a Bounda object's are. A
 * tenant's keeper holds that tenant's key record and forget ledger and refuses calls for any other
 * tenant; the directory lists the tenants that have a record. Reached through
 * `durableObjectTenantKeys` and `durableObjectForgetLedger` alone.
 */
export interface BoundaKeeperMethods {
  getTenantKeys(tenant: string): Promise<RpcOutcome<VersionedTenantKeyRecord | null>>;
  putTenantKeys(
    tenant: string,
    record: TenantKeyRecord,
    expected: number | null,
  ): Promise<RpcOutcome<boolean>>;
  removeTenantKeys(tenant: string, expected: number): Promise<RpcOutcome<boolean>>;
  registerTenant(tenant: string): Promise<RpcOutcome<null>>;
  unregisterTenant(tenant: string): Promise<RpcOutcome<null>>;
  listTenants(args: ListTenantKeysArgs): Promise<RpcOutcome<TenantKeysPage>>;
  appendLedger(
    tenant: string,
    entries: readonly ForgetLedgerEntry[],
    options?: AppendForgetLedgerOptions,
  ): Promise<RpcOutcome<null>>;
  readLedger(
    tenant: string,
    args: ReadForgetLedgerArgs,
  ): Promise<RpcOutcome<readonly ForgetLedgerEntry[]>>;
  readLedgerLanded(
    tenant: string,
    args: ReadLandedForgetLedgerArgs,
  ): Promise<RpcOutcome<readonly LandedForgetLedgerEntry[]>>;
  pruneLedger(tenant: string, args: PruneForgetLedgerArgs): Promise<RpcOutcome<number>>;
  readLedgerMark(tenant: string, name: string): Promise<RpcOutcome<readonly ForgetLedgerMark[]>>;
  raiseLedgerMark(tenant: string, name: string, mark: ForgetLedgerMark): Promise<RpcOutcome<null>>;
  pruneLedgerMarks(tenant: string, name: string, before: string): Promise<RpcOutcome<null>>;
  /**
   * Removes every entry and mark of the tenant's ledger, its alarm with them; how long it keeps an
   * entry stays as `retainLedger` set it.
   */
  clearLedger(tenant: string): Promise<RpcOutcome<null>>;
  /**
   * The fence of the tenant's ledger, which its appends and raised marks check in the keeper.
   */
  readLedgerFence(tenant: string): Promise<RpcOutcome<TenantFence>>;
  fenceLedger(
    tenant: string,
    fence: TenantFence,
    options?: TenantFenceSetOptions,
  ): Promise<RpcOutcome<TenantFence>>;
  /**
   * Keeps each of the tenant's entries `keepForMs` after its `forgottenAt`, `null` until the ledger
   * is cleared: the keeper's alarm removes it then, whether the tenant's object is awake or not.
   * `reconcileEveryMs`, how often the tenant's app reads the ledger again, defaults to
   * `DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS`; with `keepForMs`, it tells the alarm when to wake
   * the tenant's object, as `forgetLedgerCarryAge` gives.
   */
  retainLedger(
    tenant: string,
    keepForMs: number | null,
    reconcileEveryMs?: number,
  ): Promise<RpcOutcome<null>>;
  /**
   * Removes the tenant's entries past the time `retainLedger` set, records the removal in the
   * access log, wakes the tenant's object once its oldest entry is as old as
   * `forgetLedgerCarryAge` gives for what `retainLedger` set, and arms itself for the next. Called
   * by the platform.
   */
  alarm(): Promise<void>;
}

const valueAt = (holder: unknown, key: string): unknown =>
  typeof holder === "object" && holder !== null ? Reflect.get(holder, key) : undefined;

const keptIn = (
  store: unknown,
  storage: DurableObjectJurisdiction | undefined,
): DurableObjectJurisdiction | undefined => {
  const location = valueAt(store, "location");
  return typeof location === "string" ? (location as DurableObjectJurisdiction) : storage;
};

export interface KeeperJurisdictions {
  readonly keys: DurableObjectJurisdiction | undefined;
  readonly ledger: DurableObjectJurisdiction | undefined;
}

export interface KeeperJurisdictionsFunction {
  (config: Config, storage: DurableObjectJurisdiction | undefined): KeeperJurisdictions;
}

// Each store's keepers are in the jurisdiction it declares as its location, storage's unless it
// names another; a tenant whose key and ledger are kept apart has a keeper in each.
export const keeperJurisdictions: KeeperJurisdictionsFunction = (config, storage) => {
  const personalData = valueAt(config.runtime, "personalData");
  return {
    keys: keptIn(valueAt(personalData, "tenantKeys"), storage),
    ledger: keptIn(valueAt(valueAt(personalData, "forgetLedger"), "store"), storage),
  };
};

/**
 * The class `createBoundaKeeper` returns, to export from the Worker and bind in `wrangler.jsonc`.
 */
export interface BoundaKeeperClass {
  new (ctx: DurableObjectState, env: Cloudflare.Env): DurableObject & BoundaKeeperMethods;
}

export interface CreateBoundaKeeperArgs {
  /**
   * The app's configuration, with `storage: cloudflare()`, whose `jurisdiction` the keeper holds
   * to as every tenant's object does.
   */
  readonly config: Config;
  /**
   * The app's registry, whose `bounda.audit.ts` receives the record of each prune of a forget
   * ledger the keeper's alarm makes, as the tenant's own object records its own.
   */
  readonly registry: Registry;
  /**
   * Where the records go without `bounda.audit.ts`, a record its hook fails to take, and a
   * tenant's object the alarm could not wake. Defaults to Workers Logs, as a Bounda object's.
   */
  readonly logger?: Logger;
}

export interface CreateBoundaKeeperFunction {
  (args: CreateBoundaKeeperArgs): BoundaKeeperClass;
}

/**
 * Builds the Durable Object class that keeps, outside every tenant's object, what must outlive
 * the tenant's storage: each tenant's key, wrapped under the master key, and its forget ledger,
 * one keeper object per tenant, plus one that lists the tenants for a rotation of the master key.
 * In the jurisdiction `cloudflare()` names, like the tenants' objects, so nothing tied to a person
 * leaves it, or in the one `durableObjectTenantKeys` or `durableObjectForgetLedger` names under a
 * safeguard; restoring a tenant's object to an earlier time leaves its keeper as it is. Use it
 * through `durableObjectTenantKeys` and `durableObjectForgetLedger`. With `keepFor`, a keeper
 * removes each entry of its ledger once past it on its own alarm, its tenant's object asleep or
 * not, and records each removal in the access log of `registry`; once its oldest entry is as old as
 * `forgetLedgerCarryAge` gives for `keepFor` and `reconcileEvery`, the alarm wakes the tenant's
 * object, through the binding `cloudflare()` names, and again while one is, often enough that the
 * object copies an entry it leaves to apply later before the alarm removes it. Throws
 * `ConfigurationError` for a configuration `cloudflare()` refuses, such as one whose tenant key
 * store or forget ledger is kept elsewhere without a safeguard. A keeper created in
 * another jurisdiction than its store names, or reached by a name the stores never give, refuses
 * every call with `ConfigurationError`. Throws `ConfigurationError` too when the registry's
 * `bounda.audit.ts` does not export `onPersonalDataAccess`.
 */
export const createBoundaKeeper: CreateBoundaKeeperFunction = ({
  config,
  registry,
  logger = workersLogger,
}) => {
  const { binding, jurisdiction } = cloudflareStorageOf(config).options;
  const { keys, ledger } = keeperJurisdictions(config, jurisdiction);
  const recordPrune = forgetLedgerPruneLogOf({ registry, logger });
  return class BoundaKeeper extends DurableObject implements BoundaKeeperMethods {
    #keys: Promise<TenantKeyStore> | undefined;
    #ledger: Promise<ForgetLedger> | undefined;

    #checked(store: DurableObjectJurisdiction | undefined): void {
      checkObjectJurisdiction({
        id: this.ctx.id,
        jurisdiction: store,
        namespace: Reflect.get(this.env as object, binding) as DurableObjectNamespace | undefined,
        kind: "keeper",
      });
    }

    // Only the keeper of `tenant` answers for it: a record or an entry kept anywhere else would
    // be one no reader finds.
    #of(tenant: string, store: DurableObjectJurisdiction | undefined): void {
      this.#checked(store);
      if (this.ctx.id.name !== keeperNameOf(tenant)) {
        throw new ConfigurationError(
          `This keeper Durable Object keeps ${this.ctx.id.name === undefined ? "no tenant" : `"${this.ctx.id.name}"`}, not tenant ${tenant}: reach it through durableObjectTenantKeys() and durableObjectForgetLedger() alone`,
        );
      }
    }

    #directoryTable(): void {
      this.#checked(keys);
      if (this.ctx.id.name !== KEEPER_DIRECTORY) {
        throw new ConfigurationError(
          "Only the keeper named directory lists the tenants: reach it through durableObjectTenantKeys() alone",
        );
      }
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS ${DIRECTORY_TABLE} ("tenant" TEXT NOT NULL PRIMARY KEY)`,
      );
    }

    #adapter() {
      return durableObjectAdapter({ storage: this.ctx.storage });
    }

    #tenantKeys(tenant: string): Promise<TenantKeyStore> {
      this.#of(tenant, keys);
      this.#keys ??= this.#adapter().createTenantKeyStore();
      return this.#keys;
    }

    #forgetLedger(tenant: string): Promise<ForgetLedger> {
      this.#of(tenant, ledger);
      this.#ledger ??= this.#adapter().createForgetLedger({ tenant });
      return this.#ledger;
    }

    getTenantKeys(tenant: string): Promise<RpcOutcome<VersionedTenantKeyRecord | null>> {
      return settle(async () => (await this.#tenantKeys(tenant)).get(tenant));
    }

    putTenantKeys(
      tenant: string,
      record: TenantKeyRecord,
      expected: number | null,
    ): Promise<RpcOutcome<boolean>> {
      return settle(async () => (await this.#tenantKeys(tenant)).put(tenant, record, expected));
    }

    removeTenantKeys(tenant: string, expected: number): Promise<RpcOutcome<boolean>> {
      return settle(async () => (await this.#tenantKeys(tenant)).remove(tenant, expected));
    }

    unregisterTenant(tenant: string): Promise<RpcOutcome<null>> {
      return settle(async () => {
        this.#directoryTable();
        this.ctx.storage.sql.exec(`DELETE FROM ${DIRECTORY_TABLE} WHERE "tenant" = ?`, tenant);
        return null;
      });
    }

    registerTenant(tenant: string): Promise<RpcOutcome<null>> {
      return settle(async () => {
        this.#directoryTable();
        this.ctx.storage.sql.exec(
          `INSERT INTO ${DIRECTORY_TABLE} ("tenant") VALUES (?) ON CONFLICT ("tenant") DO NOTHING`,
          tenant,
        );
        return null;
      });
    }

    listTenants({ cursor, limit }: ListTenantKeysArgs): Promise<RpcOutcome<TenantKeysPage>> {
      return settle(async () => {
        this.#directoryTable();
        const rows = (
          cursor === null
            ? this.ctx.storage.sql.exec<{ tenant: string }>(
                `SELECT "tenant" FROM ${DIRECTORY_TABLE} ORDER BY "tenant" LIMIT ?`,
                limit,
              )
            : this.ctx.storage.sql.exec<{ tenant: string }>(
                `SELECT "tenant" FROM ${DIRECTORY_TABLE} WHERE "tenant" > ? ORDER BY "tenant" LIMIT ?`,
                cursor,
                limit,
              )
        ).toArray();
        const tenants = rows.map(({ tenant }) => tenant);
        return { tenants, cursor: tenants.length < limit ? null : (tenants.at(-1) ?? null) };
      });
    }

    async #retention(): Promise<Retention | null> {
      const stored = await this.ctx.storage.get<number>([KEEP_FOR_KEY, RECONCILE_EVERY_KEY]);
      const keepForMs = stored.get(KEEP_FOR_KEY);
      if (keepForMs === undefined) return null;
      const reconcileEveryMs =
        stored.get(RECONCILE_EVERY_KEY) ?? DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS;
      return { keepForMs, reconcileEveryMs };
    }

    // When the tenant's object is next woken: once the oldest entry is as old as the object copies
    // an entry it leaves to apply later, and `WAKE_AGAIN_SHARE` of `keepFor` after the last wake, so
    // every entry is that old at a wake before the alarm removes it. Of the retention kept now.
    async #wakeAt(oldest: number, { keepForMs, reconcileEveryMs }: Retention): Promise<number> {
      const last = await this.ctx.storage.get<LastWake>(WOKEN_KEY);
      const again = keepForMs * WAKE_AGAIN_SHARE;
      const after =
        last === undefined ? 0 : last.at + (last.woken ? again : Math.min(WAKE_RETRY_MS, again));
      return Math.max(oldest + forgetLedgerCarryAge({ keepForMs, reconcileEveryMs }), after);
    }

    // Whether the tenant's object was woken: it starts, reconciling, when it sleeps.
    async #wake(tenant: string): Promise<boolean> {
      const namespace = findBoundaNamespace({ config, env: this.env });
      if (namespace === undefined) {
        logger.error("bounda keeper has no such binding", { binding });
        return false;
      }
      const object = namespace.get(objectIdOf(namespace, tenant)) as unknown as Pick<
        BoundaObjectMethods,
        "wake"
      >;
      try {
        await unwrap(object.wake());
        return true;
      } catch (error) {
        const errorText = resolveErrorText({ env: this.env, config, ignoreInvalidEnv: true });
        logger.error("bounda keeper could not wake its tenant's object", {
          tenant,
          ...errorFields({ error, errorText }),
        });
        return false;
      }
    }

    // The alarm is armed for when the oldest entry left passes the time it is kept, or for the
    // wake before then, and cleared when there is none, or no such time.
    async #armExpiry(ledger: ForgetLedger): Promise<void> {
      const retention = await this.#retention();
      const [oldest] = retention === null ? [] : await ledger.read({ limit: 1 });
      if (retention === null || oldest === undefined) {
        await this.ctx.storage.deleteAlarm();
        return;
      }
      const at = Date.parse(oldest.forgottenAt);
      await this.ctx.storage.setAlarm(
        Math.min(at + retention.keepForMs, await this.#wakeAt(at, retention)),
      );
    }

    appendLedger(
      tenant: string,
      entries: readonly ForgetLedgerEntry[],
      options?: AppendForgetLedgerOptions,
    ): Promise<RpcOutcome<null>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        await ledger.append(entries, options);
        await this.#armExpiry(ledger);
        return null;
      });
    }

    retainLedger(
      tenant: string,
      keepForMs: number | null,
      reconcileEveryMs: number = DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
    ): Promise<RpcOutcome<null>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        const held = await this.#retention();
        const told = keepForMs === null ? null : { keepForMs, reconcileEveryMs };
        // A wake made under another retention says nothing of when this one wakes the object.
        if (
          held?.keepForMs !== told?.keepForMs ||
          held?.reconcileEveryMs !== told?.reconcileEveryMs
        ) {
          await this.ctx.storage.delete(WOKEN_KEY);
        }
        if (told === null) await this.ctx.storage.delete([KEEP_FOR_KEY, RECONCILE_EVERY_KEY]);
        else {
          await this.ctx.storage.put({
            [KEEP_FOR_KEY]: told.keepForMs,
            [RECONCILE_EVERY_KEY]: told.reconcileEveryMs,
          });
        }
        await this.#armExpiry(ledger);
        return null;
      });
    }

    override async alarm(): Promise<void> {
      // Only a tenant's keeper arms an alarm: any other refuses it, as it refuses its ledger.
      const tenant = String(this.ctx.id.name).slice(TENANT_KEEPER.length);
      const ledger = await this.#forgetLedger(tenant);
      const retention = await this.#retention();
      if (retention !== null) {
        const now = Date.now();
        const before = new Date(now - retention.keepForMs).toISOString();
        // A keeper's ledger, in its own SQLite, always prunes.
        const entries = await (ledger.prune as NonNullable<ForgetLedger["prune"]>).call(ledger, {
          before,
        });
        await recordPrune({ env: this.env, tenant, before, entries });
        const [oldest] = await ledger.read({ limit: 1 });
        if (
          oldest !== undefined &&
          now >= (await this.#wakeAt(Date.parse(oldest.forgottenAt), retention))
        ) {
          // The object woken may tell another retention as it starts: the next wake is reckoned
          // from this one under whichever is kept then.
          const woken = await this.#wake(tenant);
          await this.ctx.storage.put<LastWake>(WOKEN_KEY, { at: now, woken });
        }
      }
      await this.#armExpiry(ledger);
    }

    readLedger(
      tenant: string,
      args: ReadForgetLedgerArgs,
    ): Promise<RpcOutcome<readonly ForgetLedgerEntry[]>> {
      return settle(async () => (await this.#forgetLedger(tenant)).read(args));
    }

    readLedgerLanded(
      tenant: string,
      args: ReadLandedForgetLedgerArgs,
    ): Promise<RpcOutcome<readonly LandedForgetLedgerEntry[]>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        return (ledger.readLanded as NonNullable<ForgetLedger["readLanded"]>).call(ledger, args);
      });
    }

    pruneLedger(tenant: string, args: PruneForgetLedgerArgs): Promise<RpcOutcome<number>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        const removed = await (ledger.prune as NonNullable<ForgetLedger["prune"]>).call(
          ledger,
          args,
        );
        await this.#armExpiry(ledger);
        return removed;
      });
    }

    readLedgerMark(tenant: string, name: string): Promise<RpcOutcome<readonly ForgetLedgerMark[]>> {
      return settle(async () => (await this.#forgetLedger(tenant)).readMark(name));
    }

    raiseLedgerMark(
      tenant: string,
      name: string,
      mark: ForgetLedgerMark,
    ): Promise<RpcOutcome<null>> {
      return settle(async () => {
        await (await this.#forgetLedger(tenant)).raiseMark(name, mark);
        return null;
      });
    }

    pruneLedgerMarks(tenant: string, name: string, before: string): Promise<RpcOutcome<null>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        await ledger.pruneMarks?.(name, before);
        return null;
      });
    }

    readLedgerFence(tenant: string): Promise<RpcOutcome<TenantFence>> {
      return settle(async () => (await this.#forgetLedger(tenant)).fence.read());
    }

    fenceLedger(
      tenant: string,
      fence: TenantFence,
      options?: TenantFenceSetOptions,
    ): Promise<RpcOutcome<TenantFence>> {
      return settle(async () => (await this.#forgetLedger(tenant)).fence.set(fence, options));
    }

    clearLedger(tenant: string): Promise<RpcOutcome<null>> {
      return settle(async () => {
        const ledger = await this.#forgetLedger(tenant);
        await ledger.clear();
        await this.ctx.storage.delete(WOKEN_KEY);
        await this.#armExpiry(ledger);
        return null;
      });
    }
  };
};
