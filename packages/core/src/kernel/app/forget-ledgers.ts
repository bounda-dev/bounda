import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import { DEFAULT_FORGET_LEDGER_TIMEOUT_MS } from "../../config/defaults.ts";
import type { ResolvedConfig, ResolvedForgetLedgerConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import type { AppEnv } from "../../register/index.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import {
  type BoundedForgetLedger,
  boundForgetLedger,
  type OpenForgetLedgerArgs,
  openForgetLedger,
  physicalStoreOf,
} from "../personal-data/forget-ledger.ts";
import { createFormerLedgers, type FormerLedgers } from "../personal-data/former-ledgers.ts";
import { type Landing, landingLedger, landingOf } from "../personal-data/landing.ts";
import { unreadLedgerCategories } from "../personal-data/ledger-categories.ts";
import { expiringLedger } from "../personal-data/ledger-expiry.ts";
import type { CreateRestoreWatchArgs } from "../shared/restores.ts";
import type { AppWitness } from "../witness.ts";

export interface LedgerInForce {
  readonly config: ResolvedForgetLedgerConfig;
  readonly store: BoundedForgetLedger;
  readonly landing: Landing;
}

interface OpenLedgersArgs {
  readonly config: ResolvedConfig;
  readonly storage: OpenForgetLedgerArgs["storage"];
  readonly env: AppEnv;
  readonly tenant: string;
  // The checkpoints a landing is read from, which a forgotten tenant's fence lets through.
  readonly watchedCheckpoints: () => CheckpointStore;
  readonly tenantForgotten: () => boolean;
  readonly watching: Pick<AppWitness, "onForgetLedger"> | undefined;
  // Told what a failed start has to close, before what it opened earlier.
  readonly closing: (close: () => Promise<void>) => void;
  readonly clock: Clock;
}

export interface OpenLedgerInForceArgs extends OpenLedgersArgs {
  readonly recordAccess: RecordAccess;
}

export interface OpenLedgerInForceFunction {
  (args: OpenLedgerInForceArgs): Promise<LedgerInForce | null>;
}

export const openLedgerInForce: OpenLedgerInForceFunction = async ({
  config,
  storage,
  env,
  tenant: tenantId,
  watchedCheckpoints,
  tenantForgotten,
  watching,
  closing,
  recordAccess,
  clock,
}) => {
  const ledgerConfig = config.runtime.personalData.forgetLedger;
  const keepForMs = ledgerConfig?.keepForMs ?? null;
  let forgetLedger: LedgerInForce | null = null;
  if (ledgerConfig !== null) {
    const ledger = await openForgetLedger({
      source: ledgerConfig.store,
      storage,
      env,
      tenant: tenantId,
      keepForMs: keepForMs ?? undefined,
      reconcileEveryMs: ledgerConfig.reconcileEveryMs,
    });
    watching?.onForgetLedger(ledger);
    if (ledger.close !== undefined) closing(ledger.close.bind(ledger));
    const raises = (): boolean => !tenantForgotten();
    // Read when a write is appended, by then the caller's checkpoints exist.
    const landed = landingLedger({
      // A ledger that erases its entries on its own is recorded as it takes them.
      ledger:
        keepForMs === null || ledger.prune !== undefined
          ? ledger
          : expiringLedger({
              ledger,
              keepForMs,
              clock,
              recordAccess: (args) => recordAccess(args),
            }),
      checkpoints: () => watchedCheckpoints(),
      clock,
      raises,
    });
    const store = boundForgetLedger({
      ledger: landed.ledger,
      timeoutMs: ledgerConfig.timeoutMs,
      clock,
    });
    forgetLedger = {
      config: ledgerConfig,
      store,
      // Over the bounded store: a ledger that hangs would hold for good whoever waits for the row.
      landing: landingOf({ ledger: store, clock, raises }),
    };
  }
  return forgetLedger;
};

export interface FormerLedgersOfArgs extends OpenLedgersArgs {
  readonly forgetLedger: LedgerInForce | null;
  readonly keepForMs: number | null;
}

export interface FormerLedgersOfFunction {
  (args: FormerLedgersOfArgs): FormerLedgers | null;
}

export const formerLedgersOf: FormerLedgersOfFunction = ({
  config,
  storage,
  env,
  tenant: tenantId,
  watchedCheckpoints,
  tenantForgotten,
  watching,
  closing,
  forgetLedger,
  keepForMs,
  clock,
}) => {
  // The stores the tenant's entries were kept in before, which its reconciliation reads after the
  // ledger in force: opened when it first reads them, not before the start, so one that cannot be
  // opened fails the reconciliation, held and tried again, as a ledger that cannot be read does.
  // Of the ledger in force, which every former store's calls take too.
  const ledgerTimeoutMs = forgetLedger?.config.timeoutMs ?? DEFAULT_FORGET_LEDGER_TIMEOUT_MS;
  const formerLedgers =
    config.runtime.personalData.formerForgetLedgers.length === 0
      ? null
      : createFormerLedgers({
          sources: config.runtime.personalData.formerForgetLedgers,
          named:
            forgetLedger === null
              ? null
              : physicalStoreOf(forgetLedger.store, forgetLedger.config.store),
          open: (source) =>
            openForgetLedger({
              source,
              storage,
              env,
              tenant: tenantId,
              // As every walk opens it: a keeper keeps what it is opened with.
              keepForMs: keepForMs ?? undefined,
              reconcileEveryMs: forgetLedger?.config.reconcileEveryMs,
            }),
          former: (store) => {
            watching?.onForgetLedger(store);
            const ledger = boundForgetLedger({
              ledger: store,
              timeoutMs: ledgerTimeoutMs,
              clock,
            });
            const { landing } = landingLedger({
              ledger,
              checkpoints: () => watchedCheckpoints(),
              clock,
              raises: () => !tenantForgotten(),
            });
            return { ledger, landing };
          },
        });
  if (formerLedgers !== null) closing(() => formerLedgers.close());
  return formerLedgers;
};

export interface UnreadCategoriesAtStartArgs {
  readonly forgetLedger: LedgerInForce | null;
  readonly formerLedgers: FormerLedgers | null;
  readonly checkpoints: Pick<CheckpointStore, "get">;
}

export interface UnreadCategoriesAtStartFunction {
  (args: UnreadCategoriesAtStartArgs): () => Promise<readonly string[]>;
}

export const unreadCategoriesAtStart: UnreadCategoriesAtStartFunction = ({
  forgetLedger,
  formerLedgers,
  checkpoints,
}) => {
  // Read as the start's reconciliation reads them, and failing the start as it does.
  const unreadLedgerCategoriesAtStart = async (): Promise<readonly string[]> => {
    const formers = (await formerLedgers?.opened()) ?? { ledgers: [], failure: null };
    if (formers.failure !== null) {
      const { error } = formers.failure;
      throw error instanceof ConfigurationError ? error : new ForgetLedgerUnreconciledError(error);
    }
    try {
      return await unreadLedgerCategories({
        ledgers: [
          ...(forgetLedger === null ? [] : [forgetLedger.store]),
          ...formers.ledgers.map(({ ledger }) => ledger),
        ],
        checkpoints,
      });
    } catch (error) {
      throw new ForgetLedgerUnreconciledError(error);
    }
  };
  return unreadLedgerCategoriesAtStart;
};

export interface RestoreMarksOfArgs {
  readonly ledgerStore: BoundedForgetLedger | undefined;
  readonly tenantForgotten: () => boolean;
}

export interface RestoreMarksOfFunction {
  (args: RestoreMarksOfArgs): CreateRestoreWatchArgs["marks"];
}

// A forgotten tenant's start settles its database whatever copy it is, so its ledger keeps no
// mark: one raised after the ledger was cleared would outlive it.
export const restoreMarksOf: RestoreMarksOfFunction = ({ ledgerStore, tenantForgotten }) => {
  if (ledgerStore === undefined) return null;
  const { pruneMarks } = ledgerStore;
  return {
    readMark: async (name) => (tenantForgotten() ? [] : ledgerStore.readMark(name)),
    raiseMark: async (name, mark) => {
      if (!tenantForgotten()) await ledgerStore.raiseMark(name, mark);
    },
    ...(pruneMarks === undefined
      ? {}
      : {
          pruneMarks: async (name: string, before: string) => {
            if (!tenantForgotten()) await pruneMarks.call(ledgerStore, name, before);
          },
        }),
  };
};
