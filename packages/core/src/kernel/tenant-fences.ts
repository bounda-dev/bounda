import type { ReadModelStorage, Storage } from "../adapter/adapter.ts";
import type { ForgetLedger } from "../adapter/storage/forget-ledger.ts";
import {
  isFenceError,
  sameFence,
  type TenantFence,
  type TenantFenceStore,
} from "../adapter/storage/tenant-fence.ts";
import type { Clock } from "../contracts/clock.ts";
import { TenantForgottenError, TenantFrozenError } from "../contracts/errors.ts";
import type { LogFields, Logger } from "../contracts/logger.ts";
import { TENANT_CHECK_INTERVAL_MS } from "./personal-data/forgotten-tenant.ts";
import type { TenantKeys } from "./personal-data/tenant-keys.ts";
import { createMutex } from "./shared/mutex.ts";

/**
 * A tenant frozen: since when it takes no write.
 */
export interface TenantFrozenResult {
  readonly tenant: string;
  readonly frozenAt: string;
}

// Every store of a tenant that holds a fence of its own.
export interface FencedStores {
  readonly tenant: string;
  readonly storage: Pick<Storage, "fence">;
  readonly readModels: readonly { readonly storage: Pick<ReadModelStorage, "fence"> }[];
  readonly ledger: Pick<ForgetLedger, "fence"> | null;
  readonly tenantKeys: Pick<TenantKeys, "revision" | "freeze" | "unfreeze"> | null;
}

export interface FreezeStoresArgs extends FencedStores {
  readonly clock: Clock;
  // Commits what the ledger recorded and the database does not hold yet, once the ledger takes
  // no entry more and before the database takes no write more.
  readonly drain: () => Promise<void>;
}

export interface FreezeStoresFunction {
  (args: FreezeStoresArgs): Promise<TenantFrozenResult>;
}

const refuseForgotten = (fence: TenantFence): TenantFence => {
  if (fence.state === "forgotten") throw new TenantForgottenError(fence.tenant, fence.since);
  return fence;
};

const freshToken = (): string => crypto.randomUUID();

const fencesOf = (readModels: FencedStores["readModels"]): readonly TenantFenceStore[] =>
  readModels.map(({ storage }) => storage.fence);

// A fence as a call read or set it, and the store that holds it.
interface HeldFence {
  readonly store: TenantFenceStore;
  readonly fence: TenantFence;
}

// Sets `fence` over `found` in one compare-and-set, and resolves whether it stands: `false` once
// another call changed the fence after `found` was read.
const replaced = async (
  store: TenantFenceStore,
  found: TenantFence,
  fence: TenantFence,
): Promise<boolean> => sameFence(await store.set(fence, { expected: found }), fence);

// The database's fence is never raised while the ledger's is open, whatever runs beside on any
// instance and whatever stops or stalls between two steps. Each fence changes only by a
// compare-and-set to a token of the call's own, and:
// - a raise of the database's goes over the fence the call read before it raised the ledger's;
// - a lowering of the ledger's goes from the fence the call held before it set the database's
//   open, under a token of its own.
// A raise that read the database's fence before that set then fails; one that read it after raised
// the ledger's after it too, so the lowering fails.

// Raises the ledger's fence under a token of its own, over whatever it held, keeping the time it
// was first raised.
const raiseLedger = async (
  ledger: TenantFenceStore,
  tenant: string,
  since: string,
): Promise<HeldFence> => {
  for (;;) {
    const found = await ledger.read();
    refuseForgotten(found);
    const raised: TenantFence = {
      state: "frozen",
      tenant,
      since: found.state === "frozen" ? found.since : since,
      token: freshToken(),
    };
    if (await replaced(ledger, found, raised)) return { store: ledger, fence: raised };
  }
};

// Sets each read model's fence to `fence`, token included, while the database's still holds it as
// the call set it. A freeze, an unfreeze or a lowering of the ledger's that changes the database's
// fence after sets each read model's after it too, so of two sets of one read model's fence the
// stale one fails or lands first: none is left raised while the database's is open. A read model's
// that is the database's own, in the same database, is never set here.
const follow = async (
  storage: TenantFenceStore,
  readModels: readonly TenantFenceStore[],
  fence: TenantFence,
): Promise<void> => {
  for (const readModel of readModels) {
    for (;;) {
      const found = await readModel.read();
      if (found.state === "forgotten" || sameFence(found, fence)) break;
      if (!sameFence(await storage.read(), fence)) return;
      if (await replaced(readModel, found, fence)) break;
    }
  }
};

// Lowers the ledger's fence from `raised`, once the database's stands open under a token of its
// own, which the read models' follow; leaves it as it is while the database's is not open.
const lowerLedger = async (
  storage: TenantFenceStore,
  readModels: readonly TenantFenceStore[],
  raised: HeldFence,
): Promise<void> => {
  for (;;) {
    const found = await storage.read();
    if (found.state !== "open") return;
    const opened: TenantFence = { state: "open", token: freshToken() };
    if (!(await replaced(storage, found, opened))) continue;
    await follow(storage, readModels, opened);
    await raised.store.set({ state: "open" }, { expected: raised.fence });
    return;
  }
};

// The ledger's fence goes first, so no intention lands that the database would then refuse; what
// it recorded is committed while the database still takes writes; the read models go last, as only
// the stream feeds them. A freeze cut short is finished by the next one. One whose drain rejects
// lowers the ledger's fence back while the database's stands open: nothing says the tenant is
// frozen, so nothing may refuse a forgetting. Another call that changed the database's fence
// meanwhile, or the key record since just before this one raised it, has everything read again: an
// unfreeze writes the record once it opened the database's fence, so a freeze it opened under
// records no freeze.
export const freezeStores: FreezeStoresFunction = async ({
  tenant,
  storage,
  readModels,
  ledger,
  tenantKeys,
  clock,
  drain,
}) => {
  for (;;) {
    const found = await storage.fence.read();
    refuseForgotten(found);
    const since = found.state === "frozen" ? found.since : clock.now().toISOString();
    const raised = ledger === null ? null : await raiseLedger(ledger.fence, tenant, since);
    try {
      await drain();
    } catch (error) {
      if (raised !== null) await lowerLedger(storage.fence, fencesOf(readModels), raised);
      throw error;
    }
    const fence: TenantFence = { state: "frozen", tenant, since, token: freshToken() };
    const revision = await tenantKeys?.revision();
    if (!(await replaced(storage.fence, found, fence))) continue;
    if (revision !== undefined && (await tenantKeys?.freeze(since, revision)) === null) continue;
    await follow(storage.fence, fencesOf(readModels), fence);
    return { tenant, frozenAt: since };
  }
};

export interface TenantFreezer {
  freeze(drain: FreezeStoresArgs["drain"]): Promise<TenantFrozenResult>;
  unfreeze(): Promise<void>;
}

export interface CreateTenantFreezerFunction {
  (args: Omit<FreezeStoresArgs, "drain">): TenantFreezer;
}

// `freezeStores` and `unfreezeStores` one at a time on this instance, so they take turns rather
// than have each other read again.
export const createTenantFreezer: CreateTenantFreezerFunction = (stores) => {
  const mutex = createMutex();
  return {
    freeze: (drain) => mutex.run(() => freezeStores({ ...stores, drain })),
    unfreeze: () => mutex.run(() => unfreezeStores(stores)),
  };
};

export interface UnfreezeStoresFunction {
  (stores: FencedStores): Promise<void>;
}

// The key record goes first, so a record that says frozen means the database was, unless a copy
// restored by hand lowered it (see `createFreezeKeeper`), and again once the database's fence is
// open, which a freeze that read the record before then can no longer write frozen. The ledger's
// fence goes last: an intention it took while the database still refused its commit would be
// committed by a reconciliation after the caller was told it was refused. A freeze that raised the
// ledger's fence since it was read, open or not, has it lowered once more, from what it holds then.
export const unfreezeStores: UnfreezeStoresFunction = async ({
  storage,
  readModels,
  ledger,
  tenantKeys,
}) => {
  refuseForgotten(await storage.fence.read());
  await tenantKeys?.unfreeze();
  for (;;) {
    const held: HeldFence | null =
      ledger === null
        ? null
        : { store: ledger.fence, fence: refuseForgotten(await ledger.fence.read()) };
    const found = await storage.fence.read();
    refuseForgotten(found);
    const opened: TenantFence = { state: "open", token: freshToken() };
    if (!(await replaced(storage.fence, found, opened))) continue;
    if (tenantKeys !== null) {
      await tenantKeys.unfreeze();
      // A freeze whose fence landed before that lift wrote the record frozen before it.
      if ((await storage.fence.read()).state !== "open") continue;
    }
    await follow(storage.fence, fencesOf(readModels), opened);
    if (held === null) return;
    if (await replaced(held.store, held.fence, { state: "open" })) return;
  }
};

export interface WhollyFrozenFunction {
  (stores: Omit<FencedStores, "tenantKeys">): Promise<string | null>;
}

// Since when every store of the tenant is frozen, `null` while one is not.
export const whollyFrozen: WhollyFrozenFunction = async ({ storage, readModels, ledger }) => {
  const fence = await storage.fence.read();
  if (fence.state !== "frozen") return null;
  for (const { storage: readModel } of readModels) {
    if ((await readModel.fence.read()).state !== "frozen") return null;
  }
  if (ledger !== null && (await ledger.fence.read()).state !== "frozen") return null;
  return fence.since;
};

// What an instance knows of its tenant's freeze.
export interface FenceWatch {
  // Whether the tenant was frozen as this instance read last: its background work waits.
  frozen(): boolean;
  // Reads the database's fence again, at most once every `TENANT_CHECK_INTERVAL_MS` unless `now`.
  check(options?: { readonly now?: boolean }): Promise<void>;
  // What a write refused by a freeze tells: the tenant is frozen.
  refused(error: unknown): void;
}

export interface CreateFenceWatchArgs {
  readonly storage: Pick<Storage, "fence">;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly frozen: boolean;
}

export interface CreateFenceWatchFunction {
  (args: CreateFenceWatchArgs): FenceWatch;
}

export const createFenceWatch: CreateFenceWatchFunction = ({
  storage,
  clock,
  logger,
  frozen: frozenAtStart,
}) => {
  let frozen = frozenAtStart;
  let checkedAt = clock.now().getTime();
  let checking: Promise<void> | null = null;
  const read = async (): Promise<void> => {
    checkedAt = clock.now().getTime();
    const fence = await storage.fence.read();
    const was = frozen;
    frozen = fence.state === "frozen";
    if (was && !frozen) logger.info("the tenant is no longer frozen: its background work goes on");
  };
  return {
    frozen: () => frozen,
    check: async ({ now = false } = {}) => {
      const at = clock.now().getTime();
      if (!now && at >= checkedAt && at - checkedAt < TENANT_CHECK_INTERVAL_MS) return;
      checking ??= read().finally(() => {
        checking = null;
      });
      await checking;
    },
    refused: (error) => {
      if (!(error instanceof TenantFrozenError) || frozen) return;
      frozen = true;
      checkedAt = clock.now().getTime();
      logger.info("the tenant is frozen: its background work waits for it to thaw", {
        frozenAt: error.frozenAt,
      });
    },
  };
};

export interface FenceAwareLoggerFunction {
  (logger: Logger, refused: (error: unknown) => void): Logger;
}

// Background work a freeze or a forgetting stops is waiting, not failing: logged as information.
export const fenceAwareLogger: FenceAwareLoggerFunction = (logger, refused) => ({
  debug: (message, fields) => logger.debug(message, fields),
  info: (message, fields) => logger.info(message, fields),
  warn: (message, fields) => logger.warn(message, fields),
  error: (message: string, fields?: LogFields) => {
    const error = fields?.error;
    if (!isFenceError(error)) {
      logger.error(message, fields);
      return;
    }
    refused(error);
    logger.info(message, { ...fields, fenced: error.code });
  },
});

export interface CreateFreezeKeeperArgs {
  readonly tenant: string;
  readonly storage: Pick<Storage, "fence">;
  // Those built so far.
  readonly readModels: () => readonly Pick<ReadModelStorage, "fence">[];
  readonly ledger: Pick<ForgetLedger, "fence"> | null;
  // Since when the tenant key record, read now, says the tenant is frozen; `null` while it is not.
  readonly record: () => Promise<string | null>;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface FreezeKeeper {
  // Raises again the fence of each database that shows it open while the tenant key record says
  // the tenant is frozen, and resolves to whether it raised any.
  keep(): Promise<boolean>;
  // What this instance's own freeze or thaw recorded.
  recorded(frozenAt: string | null): void;
}

export interface CreateFreezeKeeperFunction {
  (args: CreateFreezeKeeperArgs): FreezeKeeper;
}

// A copy restored by hand brings back the fence it held, and the record, in a store apart, is what
// says the tenant is frozen. The record is read again at most once every
// `TENANT_CHECK_INTERVAL_MS`, and the fences only while it says frozen. They are raised as a freeze
// raises them, the ledger's first; a raise the record no longer backs once read again, as a thaw
// that lowered it meanwhile, is lowered back, the ledger's last.
export const createFreezeKeeper: CreateFreezeKeeperFunction = ({
  tenant,
  storage,
  readModels,
  ledger,
  record,
  clock,
  logger,
}) => {
  let known: string | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  // `undefined` when the record could not be read, which is logged: nothing is decided on it.
  const read = async (): Promise<string | null | undefined> => {
    try {
      return await record();
    } catch (error) {
      logger.error("the tenant key record could not be read for the tenant's freeze", { error });
      return undefined;
    }
  };
  return {
    keep: async () => {
      const now = clock.now().getTime();
      if (now < readAt || now - readAt >= TENANT_CHECK_INTERVAL_MS) {
        readAt = now;
        const fresh = await read();
        if (fresh !== undefined) known = fresh;
      }
      if (known === null) return false;
      const open: { readonly store: Pick<Storage, "fence">; readonly found: TenantFence }[] = [];
      for (const store of [storage, ...readModels()]) {
        const found = await store.fence.read();
        if (found.state === "open") open.push({ store, found });
      }
      if (open.length === 0) return false;
      const since = await read();
      if (since === undefined) return false;
      known = since;
      if (since === null) return false;
      const ledgerRaised = ledger === null ? null : await raiseLedger(ledger.fence, tenant, since);
      const raised: { readonly store: Pick<Storage, "fence">; readonly fence: TenantFence }[] = [];
      for (const { store, found } of open) {
        const fence: TenantFence = { state: "frozen", tenant, since, token: freshToken() };
        if (await replaced(store.fence, found, fence)) raised.push({ store, fence });
      }
      if ((await read()) === null) {
        known = null;
        for (const { store, fence } of raised) {
          await replaced(store.fence, fence, { state: "open", token: freshToken() });
        }
        if (ledgerRaised !== null) {
          await lowerLedger(
            storage.fence,
            readModels().map(({ fence }) => fence),
            ledgerRaised,
          );
        }
        return false;
      }
      if (raised.length === 0) return false;
      logger.warn(
        "the tenant is frozen and a database's fence was open, as a copy restored by hand leaves it: raised again",
        { tenant, frozenAt: since, databases: raised.length },
      );
      return true;
    },
    recorded: (frozenAt) => {
      known = frozenAt;
      readAt = clock.now().getTime();
    },
  };
};
