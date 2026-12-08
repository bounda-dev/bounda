import type { Adapter } from "../../adapter/adapter.ts";
import { type AdapterDefinition, placementOf } from "../../adapter/adapter-definition.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerTimeoutError } from "../../contracts/errors.ts";
import type { DataLocation } from "../../modules/data-location.ts";
import type { AdequacyScope, StoreSafeguard } from "../../modules/recipient.ts";
import type { AppEnv } from "../../register/index.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { scopedForgetLedger, storeScopeOf } from "./landing.ts";
import { strongForgetLedger } from "./strong-ledger.ts";
import type { StoreDefinitionOptions, TenantKeySource } from "./tenant-key-source.ts";

export interface CreateForgetLedgerFromEnvArgs {
  /**
   * The host's environment, as port implementations receive it: `process.env` in Node, the
   * Worker's bindings in a Durable Object.
   */
  readonly env: AppEnv;
  /**
   * The tenant the app serves, whose entries the ledger keeps apart: `DEFAULT_TENANT` for an app
   * that names none.
   */
  readonly tenant: string;
  /**
   * How long the app keeps each entry after its `forgottenAt`, from `keepFor`; `undefined` keeps
   * entries until `clear`. Only a ledger without `prune` uses it, to expire its entries itself.
   */
  readonly keepForMs?: number | undefined;
  /**
   * How often the running app reads the ledger again, from `reconcileEvery`, given with
   * `keepForMs`. A ledger that expires its entries itself and wakes an app that sleeps, as the
   * keeper of `@bounda-dev/cloudflare` does, wakes it once an entry is as old as
   * `forgetLedgerCarryAge` gives for the two.
   */
  readonly reconcileEveryMs?: number | undefined;
}

/**
 * A forget ledger built from the host's environment when the app starts, by `defineForgetLedger`
 * or a host package, such as `durableObjectForgetLedger` from `@bounda-dev/cloudflare`.
 */
export interface ForgetLedgerDefinition {
  readonly kind: "bounda-forget-ledger";
  create(args: CreateForgetLedgerFromEnvArgs): ForgetLedger | Promise<ForgetLedger>;
  /**
   * Where the ledger keeps its entries, when it declares it, as an adapter's `location` does, such
   * as `"eu"`.
   */
  readonly location?: DataLocation;
  /**
   * What allows keeping them in another `location` than `storage`'s, as an adapter's `safeguard`
   * does.
   */
  readonly safeguard?: StoreSafeguard;
  /**
   * The part of a partial adequacy decision (`PARTIAL_ADEQUACY`) the provider keeping them falls in,
   * as an adapter's `adequacyScope` does.
   */
  readonly adequacyScope?: AdequacyScope;
}

/**
 * What `runtime.personalData.forgetLedger.store` holds: an adapter pointed at another database
 * than the storage, whose ledger table it creates there, or a ledger definition.
 */
export type ForgetLedgerSource = Adapter | ForgetLedgerDefinition;

export interface DefineForgetLedgerFunction {
  (
    create: ForgetLedgerDefinition["create"],
    options?: StoreDefinitionOptions,
  ): ForgetLedgerDefinition;
}

/**
 * A forget ledger of your own, built from the host's environment when the app starts. A `create`
 * that throws fails the start, so it should only read its settings and open what it needs
 * lazily: the ledger's own calls may fail, and the runtime tries them again.
 */
export const defineForgetLedger: DefineForgetLedgerFunction = (create, options = {}) => ({
  kind: "bounda-forget-ledger",
  create,
  ...placementOf(options),
});

export interface IsForgetLedgerSourceFunction {
  (value: unknown): value is ForgetLedgerSource;
}

export const isForgetLedgerSource: IsForgetLedgerSourceFunction = (
  value,
): value is ForgetLedgerSource => {
  if (typeof value !== "object" || value === null) return false;
  const kind = Reflect.get(value, "kind");
  if (kind === "bounda-forget-ledger") return typeof Reflect.get(value, "create") === "function";
  return (
    kind === "bounda-adapter" && typeof Reflect.get(value, "createForgetLedger") === "function"
  );
};

export interface OpenForgetLedgerArgs extends CreateForgetLedgerFromEnvArgs {
  readonly source: ForgetLedgerSource;
  readonly storage: AdapterDefinition;
}

export interface OpenForgetLedgerFunction {
  (args: OpenForgetLedgerArgs): Promise<ForgetLedger>;
}

export interface SharesStorageFunction {
  (source: Adapter, storage: AdapterDefinition): boolean;
}

// The same adapter, or one of the same kind with the same options: the same database. Two memory
// adapters are two stores whatever their options.
export const sharesStorage: SharesStorageFunction = (source, storage) =>
  source === storage ||
  (source.name !== "memory" &&
    source.name === storage.name &&
    JSON.stringify(source.options) === JSON.stringify(storage.options));

export interface StoreOfFunction {
  (source: ForgetLedgerSource | TenantKeySource): unknown;
}

// One token per kind and options, so what tells a store apart never carries its options, which may
// hold a password, onto a ledger anyone may log.
const tokens = new Map<string, object>();

export interface AdapterStoreOfFunction {
  (adapter: { readonly name: string; readonly options: unknown }): object | undefined;
}

// The store of an adapter of that kind with those options, as `sharesStorage` reads it; none for a
// memory adapter, a store of its own whatever its options, or for options JSON cannot write, such
// as a client of your own, which only the adapter itself tells.
export const adapterStoreOf: AdapterStoreOfFunction = ({ name, options }) => {
  if (name === "memory") return undefined;
  let key: string;
  try {
    key = `${name}:${JSON.stringify(options)}`;
  } catch {
    return undefined;
  }
  const known = tokens.get(key);
  if (known !== undefined) return known;
  const token = Object.freeze({});
  tokens.set(key, token);
  return token;
};

// One database is one store, whichever tenant's configuration names it: an adapter of the same kind
// with the same options, or the same definition.
export const storeOf: StoreOfFunction = (source) =>
  (source.kind === "bounda-adapter" ? adapterStoreOf(source) : undefined) ?? source;

export interface PhysicalStoreOfFunction {
  (opened: { readonly storeId?: unknown }, source: ForgetLedgerSource | TenantKeySource): unknown;
}

// The store a ledger or a tenant key store opened from `source` keeps what it holds in: what it
// says, which tells apart, or together, definitions made anew for every tenant, else what `storeOf`
// reads.
export const physicalStoreOf: PhysicalStoreOfFunction = (opened, source) =>
  opened.storeId ?? storeOf(source);

/**
 * Refuses a ledger adapter that points at the storage's own database, and a ledger that declares
 * `visibilityDelayMs` or lacks `readLanded`.
 */
export const openForgetLedger: OpenForgetLedgerFunction = async ({
  source,
  storage,
  env,
  tenant,
  keepForMs,
  reconcileEveryMs,
}) => {
  if (source.kind === "bounda-adapter" && sharesStorage(source, storage)) {
    throw new ConfigurationError(
      "runtime.personalData.forgetLedger.store points at the storage's own database, which a restore rolls back with it: give it another database",
    );
  }
  const ledger = await (source.kind === "bounda-forget-ledger"
    ? source.create({ env, tenant, keepForMs, reconcileEveryMs })
    : source.createForgetLedger({ tenant, keepForMs }));
  try {
    strongForgetLedger(ledger);
  } catch (error) {
    await ledger.close?.().catch(() => undefined);
    throw error;
  }
  return scopedForgetLedger(ledger, storeScopeOf(source, ledger));
};

export interface OpenForgetLedgerThroughArgs extends OpenForgetLedgerArgs {
  // The tenant whose ledger opened the store from `source`, as the walk reached it.
  readonly through: string;
  // That store, as `physicalStoreOf` told it then, when known.
  readonly store?: unknown;
}

export interface LedgerThrough {
  readonly ledger: ForgetLedger;
  // Whether `through`'s ledger gave it by `forTenant`, rather than `source` opening it for the
  // tenant.
  readonly given: boolean;
  readonly close: () => Promise<void>;
}

export interface OpenForgetLedgerThroughFunction {
  (args: OpenForgetLedgerThroughArgs): Promise<LedgerThrough>;
}

// Closes each in turn, every one tried whatever the others do; rejects with the first failure.
const closing = async (ledgers: readonly ForgetLedger[]): Promise<void> => {
  const [first, ...rest] = ledgers;
  if (first === undefined) return;
  try {
    await first.close?.();
  } finally {
    await closing(rest);
  }
};

const unreachable = (message: string): ConfigurationError =>
  runtimeText(new ConfigurationError(message));

// The tenant's ledger in the store `source` opens for `through`, as its ledger tells the store: the
// one `source` opens for the tenant, when it keeps its entries there, else the one `through`'s
// ledger gives by `forTenant`, which must tell the same store. A definition may open another store
// for every tenant, which only its ledger can reach. Rejects with `ConfigurationError` when
// neither reaches it, rather than read another store as that one.
export const openForgetLedgerThrough: OpenForgetLedgerThroughFunction = async ({
  through,
  store: known,
  ...args
}) => {
  const alone = (ledger: ForgetLedger, given: boolean): LedgerThrough => ({
    ledger,
    given,
    close: () => closing([ledger]),
  });
  if (through === args.tenant) return alone(await openForgetLedger(args), false);
  // What `source` opens for the tenant, or why it could not, which only matters when the other
  // tenant's ledger cannot reach the store either.
  let own: ForgetLedger | null = null;
  let refused: { readonly error: unknown } | null = null;
  try {
    own = await openForgetLedger(args);
  } catch (error) {
    refused = { error };
  }
  // What is open, closed when this fails.
  const open: ForgetLedger[] = own === null ? [] : [own];
  try {
    let opener: ForgetLedger | null = null;
    const openOpener = async (): Promise<ForgetLedger> => {
      if (opener === null) {
        opener = await openForgetLedger({ ...args, tenant: through });
        open.push(opener);
      }
      return opener;
    };
    const store = known ?? physicalStoreOf(await openOpener(), args.source);
    if (own !== null && physicalStoreOf(own, args.source) === store) {
      const kept = own;
      open.length = 0;
      if (opener !== null) {
        try {
          await closing([opener]);
        } catch (error) {
          await closing([kept]).catch(() => undefined);
          throw error;
        }
      }
      return alone(kept, false);
    }
    if (own !== null) {
      open.splice(open.indexOf(own), 1);
      await closing([own]);
    }
    const reaching = await openOpener();
    if (reaching.forTenant === undefined) {
      if (refused !== null) throw refused.error;
      throw unreachable(
        `A forget ledger's store holds entries of ${args.tenant} that its configuration does not open for it: give that store's ledger forTenant()`,
      );
    }
    const ledger = await reaching.forTenant(args.tenant);
    open.unshift(ledger);
    strongForgetLedger(ledger);
    if (physicalStoreOf(ledger, args.source) !== store) {
      throw unreachable(
        "A forget ledger's forTenant() gave a ledger that does not tell the same store by its storeId",
      );
    }
    return { ledger, given: true, close: () => closing([ledger, reaching]) };
  } catch (error) {
    await closing(open).catch(() => undefined);
    throw error;
  }
};

export interface BoundedForgetLedger extends ForgetLedger {
  /**
   * Whether a call given up for its timeout has not settled yet.
   */
  late(): boolean;
}

export interface BoundForgetLedgerArgs {
  readonly ledger: ForgetLedger;
  readonly timeoutMs: number;
  readonly clock: Clock;
}

export interface BoundForgetLedgerFunction {
  (args: BoundForgetLedgerArgs): BoundedForgetLedger;
}

/**
 * The ledger whose calls reject with `ForgetLedgerTimeoutError` once `timeoutMs` passes without
 * them settling. A call given up that way goes on behind, and may still land.
 */
export const boundForgetLedger: BoundForgetLedgerFunction = ({ ledger, timeoutMs, clock }) => {
  let late = 0;
  const bound = async <T>(operation: string, call: () => Promise<T>): Promise<T> => {
    const work = call();
    let cancel: () => void = () => undefined;
    const timeout = new Promise<never>((_, reject) => {
      cancel = clock.after(timeoutMs, () => {
        late += 1;
        const settle = (): void => {
          late -= 1;
        };
        work.then(settle, settle);
        reject(new ForgetLedgerTimeoutError(operation, timeoutMs));
      });
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      cancel();
    }
  };
  const { prune, pruneMarks, readLanded, close } = ledger;
  return {
    append: (entries, options) => bound("append", () => ledger.append(entries, options)),
    read: (args) => bound("read", () => ledger.read(args)),
    readMark: (name) => bound("readMark", () => ledger.readMark(name)),
    raiseMark: (name, mark) => bound("raiseMark", () => ledger.raiseMark(name, mark)),
    clear: () => bound("clear", () => ledger.clear()),
    fence: {
      read: () => bound("fence.read", () => ledger.fence.read()),
      set: (fence, options) => bound("fence.set", () => ledger.fence.set(fence, options)),
    },
    ...(ledger.storeId === undefined ? {} : { storeId: ledger.storeId }),
    readLanded: (args) => bound("readLanded", () => readLanded.call(ledger, args)),
    ...(prune === undefined
      ? {}
      : { prune: (args) => bound("prune", () => prune.call(ledger, args)) }),
    ...(pruneMarks === undefined
      ? {}
      : {
          pruneMarks: (name, before) =>
            bound("pruneMarks", () => pruneMarks.call(ledger, name, before)),
        }),
    ...(close === undefined ? {} : { close: () => close.call(ledger) }),
    late: () => late > 0,
  };
};
