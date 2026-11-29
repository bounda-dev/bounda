import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { TenantForgetting } from "../../adapter/storage/tenant-key-store.ts";
import { configForTenant } from "../../config/define-config.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AppEnv } from "../../register/index.ts";
import { discloseAgain } from "../recipients/again.ts";
import type { RecordAccess } from "./access.ts";
import { appliedEntryOf } from "./applied-record.ts";
import {
  type ForgetLedgerSource,
  type LedgerThrough,
  openForgetLedger,
  openForgetLedgerThrough,
  physicalStoreOf,
  storeOf,
} from "./forget-ledger.ts";
import { HOLD_MS } from "./hold.ts";
import { FORGET_LEDGER_PAGE } from "./reconciliation.ts";
import type { AppProject } from "./tenant-key-stores.ts";
import { reachTenants, type UnreachedTenant } from "./tenant-reach.ts";

/**
 * A forget ledger's store other than the one the tenant's configuration names, that may hold the
 * tenant's entries: one its configuration names among `formerForgetLedgers`, or one another
 * tenant's configuration names, which the tenant's named before its ledger moved.
 */
export interface LedgerLeft {
  // The tenant whose configuration names the store.
  readonly namedBy: string;
  // Whether that configuration names it among `formerForgetLedgers`.
  readonly former: boolean;
  // The store, opened for the tenant.
  readonly open: () => Promise<LedgerThrough>;
}

export interface LedgersLeft {
  readonly stores: readonly LedgerLeft[];
  // The tenants whose stores could not be listed: a store only they name may hold the tenant's
  // entries.
  readonly unreached: readonly UnreachedTenant[];
}

export interface ReachLedgersLeftArgs {
  // Without it, the stores `config` names alone.
  readonly project: AppProject | undefined;
  // The app's own configuration.
  readonly config: ResolvedConfig;
  readonly env: AppEnv;
  readonly tenant: string;
  // The store of the ledger `config` names, as `physicalStoreOf` tells it, `null` for none.
  readonly named: unknown;
}

export interface ReachLedgersLeftFunction {
  (args: ReachLedgersLeftArgs): Promise<LedgersLeft>;
}

// With `project`, every store a walk from the tenant reaches, as `bounda forget-ledger stranded`
// reads them, but those that list their tenants without it, and rejects when the tenant's own
// stores cannot be read; without, the tenant's former stores, one that cannot be opened in
// `unreached` under the tenant.
export const reachLedgersLeft: ReachLedgersLeftFunction = async ({
  project,
  config,
  env,
  tenant,
  named,
}) => {
  const keepForMs = config.runtime.personalData.forgetLedger?.keepForMs ?? undefined;
  const through =
    (source: ForgetLedgerSource, by: string, store: unknown) => (): Promise<LedgerThrough> =>
      openForgetLedgerThrough({
        source,
        storage: config.storage,
        env,
        tenant,
        keepForMs,
        through: by,
        store,
      });
  if (project === undefined) {
    const stores: LedgerLeft[] = [];
    const failed: UnreachedTenant[] = [];
    const read = new Set<unknown>(named === null ? [] : [named]);
    for (const source of config.runtime.personalData.formerForgetLedgers) {
      if (read.has(storeOf(source))) continue;
      let store: unknown;
      try {
        const ledger = await openForgetLedger({
          source,
          storage: config.storage,
          env,
          tenant,
          keepForMs,
        });
        store = physicalStoreOf(ledger, source);
        await ledger.close?.();
      } catch (error) {
        failed.push({ tenant, error });
        continue;
      }
      if (read.has(store)) continue;
      read.add(storeOf(source));
      read.add(store);
      stores.push({ namedBy: tenant, former: true, open: through(source, tenant, store) });
    }
    return { stores, unreached: failed };
  }
  const found: {
    readonly source: ForgetLedgerSource;
    readonly store: unknown;
    readonly by: string;
    readonly former: boolean;
  }[] = [];
  const { ledgers, unreached } = await reachTenants({
    config: project.config,
    env,
    first: tenant,
    firstConfig: configForTenant({ config: project.config, tenant }),
    tenants:
      typeof project.tenants === "function" ? await project.tenants() : (project.tenants ?? []),
    listLedger: async (ledger, source, store, by, former) => {
      const tenants = await ledger.tenants?.();
      if (tenants === undefined || tenants.includes(tenant)) {
        found.push({ source, store, by, former });
      }
      return tenants ?? [];
    },
  });
  const own = ledgers.get(tenant);
  return {
    stores: found
      .filter(({ store }) => store !== own)
      .map(({ source, store, by, former }) => ({
        namedBy: by,
        former,
        open: through(source, by, store),
      })),
    unreached,
  };
};

export interface DiscloseLeftAgainArgs {
  readonly storage: Pick<Storage, "transact">;
  readonly left: () => Promise<LedgersLeft>;
  readonly concurrencyRetries: number;
}

export interface DiscloseLeftAgainFunction {
  (args: DiscloseLeftAgainArgs): Promise<{ readonly failed: unknown } | null>;
}

const closed = async (opened: LedgerThrough): Promise<void> => {
  await opened.close().catch(() => undefined);
};

// Every disclosure the stores left hold, recorded again where the database lost it: none reads
// them past a cursor of the database's, so each is read whole. Resolves why a store could not be
// reached or read, the others read all the same; a database that fails rejects.
export const discloseLeftAgain: DiscloseLeftAgainFunction = async ({
  storage,
  left,
  concurrencyRetries,
}) => {
  let reached: LedgersLeft;
  try {
    reached = await left();
  } catch (failed) {
    return { failed };
  }
  let failure: { readonly failed: unknown } | null =
    reached.unreached[0] === undefined ? null : { failed: reached.unreached[0].error };
  for (const store of reached.stores) {
    let opened: LedgerThrough;
    try {
      opened = await store.open();
    } catch (failed) {
      failure ??= { failed };
      continue;
    }
    try {
      let after: ForgetLedgerEntry | undefined;
      for (;;) {
        let page: readonly ForgetLedgerEntry[];
        try {
          page = await opened.ledger.read({
            ...(after === undefined ? {} : { after }),
            limit: FORGET_LEDGER_PAGE,
          });
        } catch (failed) {
          failure ??= { failed };
          break;
        }
        for (const listed of page) {
          const entry = appliedEntryOf(listed);
          const { disclosure } = entry;
          if (disclosure !== undefined) {
            await discloseAgain({ storage, concurrencyRetries, entry: { ...entry, disclosure } });
          }
        }
        if (page.length < FORGET_LEDGER_PAGE) break;
        after = page.at(-1);
      }
    } finally {
      await closed(opened);
    }
  }
  return failure;
};

export interface ClearLedgersLeftArgs {
  readonly left: () => Promise<LedgersLeft>;
  readonly tenant: string;
  readonly forgetting: TenantForgetting;
  readonly now: Date;
  readonly recordAccess: RecordAccess;
  readonly logger: Logger;
}

export interface ClearLedgersLeftFunction {
  (args: ClearLedgersLeftArgs): Promise<Date | null>;
}

const earliest = (a: Date | null, b: Date): Date => (a === null || b < a ? b : a);

// Raises the fence of a forgotten tenant in every store left, then clears the tenant's entries and
// marks there, each clear recorded, as the ledger the configuration names is cleared. Resolves
// `null` once every store was, or to when to try again: at the next pass after a clear that removed
// part only, once every entry written before the forgetting shows in a store whose reads lag its
// writes, or after a hold after a failure. Never rejects.
export const clearLedgersLeft: ClearLedgersLeftFunction = async ({
  left,
  tenant,
  forgetting,
  now,
  recordAccess,
  logger,
}) => {
  const hold = new Date(now.getTime() + HOLD_MS);
  let reached: LedgersLeft;
  try {
    reached = await left();
  } catch (error) {
    logger.error("the forget ledger stores left behind could not be reached to be cleared", {
      tenant,
      error,
    });
    return hold;
  }
  let again: Date | null = null;
  for (const { tenant: by, error } of reached.unreached) {
    logger.error(
      "the stores a configuration names could not be listed for the forgotten tenant's ledger entries",
      { tenant, namedBy: by, error },
    );
    again = hold;
  }
  for (const { namedBy, former, open } of reached.stores) {
    const record = (outcome: "ok" | "failed", error: unknown) =>
      recordAccess({
        operation: "clearForgetLedger",
        detail: { namedBy, former },
        actor: undefined,
        persons: [],
        personCount: 0,
        outcome,
        error,
      }).catch(() => undefined);
    try {
      const opened = await open();
      try {
        const { ledger } = opened;
        // Nothing is appended for the tenant after its forgetting: once that is shown, all is.
        const shownAt = new Date(Date.parse(forgetting.at) + (ledger.visibilityDelayMs ?? 0));
        if (now < shownAt) {
          again = earliest(again, shownAt);
          continue;
        }
        await ledger.fence.set({ state: "forgotten", tenant, since: forgetting.at });
        // Past now, so the rest waits for the next pass: this one spent its operations on a batch.
        if (!(await ledger.clear())) {
          again = earliest(again, new Date(now.getTime() + 1));
          continue;
        }
      } finally {
        await closed(opened);
      }
      await record("ok", undefined);
    } catch (error) {
      logger.error(
        "a forget ledger store left behind could not be cleared of the forgotten tenant",
        {
          tenant,
          namedBy,
          former,
          error,
        },
      );
      await record("failed", error);
      again = earliest(again, hold);
    }
  }
  return again;
};
