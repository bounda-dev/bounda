import { DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "../../config/defaults.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { FormerLedgers } from "../personal-data/former-ledgers.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { pruneAsApplied } from "../personal-data/ledger-prune.ts";
import {
  createForgetLedgerReconciliation,
  type ForgetLedgerSettling,
  type RetentionDueFunction,
} from "../personal-data/reconciliation.ts";
import type { Redactions } from "../personal-data/redact.ts";
import { walkFingerprint } from "../personal-data/resealing.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import type { LedgerInForce } from "./forget-ledgers.ts";

export interface CreateLedgerReconciliationArgs {
  readonly forgetLedger: LedgerInForce | null;
  readonly formerLedgers: FormerLedgers | null;
  readonly keepForMs: number | null;
  readonly tenantForgotten: () => boolean;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly written: GuardedStorage;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly intentions: ForgetIntentions;
  readonly wrapping: Pick<PersonalKeyWrapping, "drop">;
  readonly retentionDue: RetentionDueFunction;
  readonly redactions: Redactions;
  readonly recordAccess: RecordAccess;
  readonly declarationCurrent: () => Promise<void>;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateLedgerReconciliationFunction {
  (args: CreateLedgerReconciliationArgs): ForgetLedgerSettling | undefined;
}

export const createLedgerReconciliation: CreateLedgerReconciliationFunction = ({
  forgetLedger,
  formerLedgers,
  keepForMs,
  tenantForgotten,
  aggregates,
  processes: processDefinitions,
  written,
  categories: personalCategories,
  recipients,
  intentions,
  wrapping,
  retentionDue,
  redactions,
  recordAccess,
  declarationCurrent,
  config,
  ids,
  clock,
  logger,
}) => {
  const { concurrencyRetries } = config.runtime.commands;
  // A configuration that names former stores alone reconciles them as one with a ledger in force
  // does, with the defaults of one.
  const reconciling =
    forgetLedger === null && formerLedgers === null
      ? null
      : {
          reconciliation: createForgetLedgerReconciliation({
            ledger: forgetLedger?.store ?? null,
            ...(forgetLedger === null ? {} : { landing: forgetLedger.landing }),
            ...(formerLedgers === null
              ? {}
              : {
                  formers: () => formerLedgers.opened(),
                  // As `bounda forget-ledger prune --all-tenants` prunes a store the configuration
                  // no longer names as its ledger: an entry goes once the database holds what it
                  // records or nothing applies it, whatever the row says, so one landed below
                  // the row stays for `stranded` to list.
                  pruneFormer: (former, now, formerKeepForMs) =>
                    pruneAsApplied({
                      ledger: former,
                      forgotten: async () => tenantForgotten(),
                      withStorage: (work) => work(written),
                      rules: () => ({
                        categories: personalCategories,
                        aggregates,
                        processes: processDefinitions,
                        fingerprint: (marked) =>
                          walkFingerprint({ aggregates: marked, processes: processDefinitions }),
                        batchSize: config.runtime.dispatcher.batchSize,
                        addressOf: currentAddress(recipients),
                      }),
                      keepForMs: formerKeepForMs,
                      now,
                      followed: false,
                    }),
                }),
            intentions,
            declarationCurrent,
            retentionDue,
            storage: written,
            ids,
            clock,
            logger,
            concurrencyRetries,
            categories: personalCategories,
            recipients,
            batchSize: config.runtime.dispatcher.batchSize,
            reconcileEveryMs:
              forgetLedger?.config.reconcileEveryMs ?? DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
            keepForMs,
            forgotten: wrapping.drop,
            redactions,
            recordAccess,
          }),
        };
  return reconciling?.reconciliation;
};
