import type { Storage } from "../../adapter/adapter.ts";
import type { TenantForgetting } from "../../adapter/storage/tenant-key-store.ts";
import type { ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { TenantForgottenError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { StoredTypes } from "../aggregate/stored-types.ts";
import { withReadGuard } from "../aggregate/upcasting.ts";
import { appStorage } from "../events/app-event-store.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import { createForgottenRunner, type ForgottenRunner } from "../forgotten-app.ts";
import type { Law } from "../laws/law.ts";
import {
  ledgerClearRecorder,
  ledgerPruneRecorder,
  type RecordAccess,
} from "../personal-data/access.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { physicalStoreOf } from "../personal-data/forget-ledger.ts";
import { createForgottenLedger } from "../personal-data/forgotten-ledger.ts";
import { settleTenantForgetting } from "../personal-data/forgotten-tenant.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { clearLedgersLeft, reachLedgersLeft } from "../personal-data/ledgers-left.ts";
import type { AppProject } from "../personal-data/tenant-key-stores.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import { buildPolicies } from "../policy/build-policies.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import { currentAddress, declaredPorts, type RecipientsRuntime } from "../recipients/build.ts";
import { createRecipientDelivery, createRecipientNotices } from "../recipients/notices.ts";
import type { PendingRecipients } from "../recipients/pending.ts";
import type { RecipientLedger } from "../recipients/recipient-ledger.ts";
import { startedBy } from "../shared/causation.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import type { RestoreWatch } from "../shared/restores.ts";
import type { TracerFunction } from "../telemetry.ts";
import type { LedgerInForce } from "./forget-ledgers.ts";
import type { ForgettingRecord } from "./forgetting-record.ts";
import type { PendingWriters } from "./recipient-declarations.ts";

export interface CreateForgettingSettlementArgs {
  readonly registry: Registry;
  readonly project: AppProject | undefined;
  readonly laws: readonly Law[];
  // As resolved before the tenant's keys opened its files.
  readonly unkeyed: ResolvedConfig;
  readonly config: ResolvedConfig;
  readonly env: AppEnv;
  readonly tenant: string;
  // The database as the adapter opened it.
  readonly opened: Storage;
  readonly writtenForgotten: GuardedStorage;
  readonly writtenForgottenRaw: Storage;
  // The fence each database of the tenant holds.
  readonly fencedDatabases: readonly Pick<Storage, "fence">[];
  readonly readModels: ReadModelsRuntime;
  // Creates those of the ones it declares that other code dropped.
  readonly openTables: () => Promise<void>;
  // Drops the tables of the read models the app no longer declares.
  readonly dropStranded: () => Promise<void>;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly stored: StoredTypes;
  readonly wrapping: PersonalKeyWrapping;
  readonly fenced: boolean;
  readonly recipients: RecipientsRuntime;
  readonly returns: PortReturns;
  readonly pendingDeclarations: PendingRecipients;
  readonly pendingWriters: Pick<PendingWriters, "writePending">;
  readonly forgetLedger: LedgerInForce | null;
  readonly recipientLedger: Pick<RecipientLedger, "known"> | null;
  readonly keepForMs: number | null;
  readonly restores: RestoreWatch;
  readonly forgettingRecord: Pick<ForgettingRecord, "takeOver">;
  readonly forgottenError: () => TenantForgottenError;
  readonly pendingRetries: PendingRetries;
  readonly recordAccess: RecordAccess;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface ForgettingSettlement {
  // Settles the forgetting in the database, the read models and the ledgers, and writes the
  // declarations of recipients a freeze held.
  settle(
    forgetting: TenantForgetting,
    options?: { readonly actor?: string | undefined; readonly mayBeCopy?: boolean },
  ): Promise<void>;
  // What the instance runs from then on: the notices to the tenant's recipients.
  runnerOf(keys: KeyHierarchy, recordAt: Date | null): ForgottenRunner;
}

export interface CreateForgettingSettlementFunction {
  (args: CreateForgettingSettlementArgs): ForgettingSettlement;
}

export const createForgettingSettlement: CreateForgettingSettlementFunction = ({
  registry,
  project,
  laws,
  unkeyed,
  config,
  env,
  tenant: tenantId,
  opened: adapted,
  writtenForgotten,
  writtenForgottenRaw,
  fencedDatabases,
  readModels,
  openTables,
  dropStranded,
  aggregates,
  processes: processDefinitions,
  stored,
  wrapping,
  fenced,
  recipients,
  returns,
  pendingDeclarations,
  pendingWriters: { writePending },
  forgetLedger,
  recipientLedger,
  keepForMs,
  restores,
  forgettingRecord: { takeOver: takeOverForgettingRecord },
  forgottenError,
  pendingRetries,
  recordAccess,
  ids,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}) => {
  const { concurrencyRetries } = config.runtime.commands;
  // Each with whether its rows may keep something derived from personal data, as its view says.
  const everyReadModel = Object.values(readModels.byName).map(({ name, storage: own }) => ({
    name,
    storage: own,
    personal: registry.readModels[name]?.view.holdsPersonalData !== false,
  }));
  // The declarations of recipients the starts on a frozen tenant left are among its recipients
  // when it is forgotten, and written with the forgetting, whose fence lets them through.
  const settleTenantForgettingWith: typeof settleTenantForgetting = async (args) => {
    await pendingDeclarations.refresh();
    await openTables();
    await settleTenantForgetting(args);
    await writePending(adapted.forgotten(), true);
  };
  const { formerForgetLedgers } = unkeyed.runtime.personalData;
  // The stores but the named one that may hold the tenant's entries, as a move of its ledger
  // leaves them: those the project reaches, as `removeKeyCopies` reaches tenant key stores, or
  // its own former ones.
  const ledgersLeft =
    project === undefined && formerForgetLedgers.length === 0
      ? null
      : () =>
          reachLedgersLeft({
            project,
            laws,
            config: unkeyed,
            env,
            tenant: tenantId,
            named:
              forgetLedger === null
                ? null
                : physicalStoreOf(forgetLedger.store, forgetLedger.config.store),
          });
  const settleForgotten = (
    forgetting: TenantForgetting,
    {
      actor,
      mayBeCopy = true,
    }: { readonly actor?: string | undefined; readonly mayBeCopy?: boolean } = {},
  ): Promise<void> =>
    settleTenantForgettingWith({
      storage: writtenForgotten,
      readModels: everyReadModel,
      dropStranded,
      tenant: tenantId,
      forgetting,
      ledger: forgetLedger?.store ?? null,
      left: ledgersLeft,
      recipientLedger,
      mayBeCopy,
      ports: declaredPorts(recipients),
      addressOf: currentAddress(recipients),
      ids,
      clock,
      logger,
      concurrencyRetries,
      context: startedBy(ids.next(), actor),
    });
  const forgottenLedger =
    forgetLedger === null
      ? null
      : createForgottenLedger({
          ledger: forgetLedger.store,
          keepForMs,
          reconcileEveryMs: forgetLedger.config.reconcileEveryMs,
          tenant: tenantId,
          logger,
          recordPrune: ledgerPruneRecorder(recordAccess),
          recordClear: ledgerClearRecorder(recordAccess),
        });
  // Each cleared once by this instance: a fence keeps it so, and a restore leaves it alone.
  let namedLedgerCleared = false;
  let ledgersLeftCleared = false;
  const forgottenRunnerOf = (keys: KeyHierarchy, recordAt: Date | null): ForgottenRunner => {
    const told = {
      ...appStorage({
        storage: writtenForgottenRaw,
        aggregates,
        processes: processDefinitions,
        categories: buildPersonalCategories({
          module: registry.personalData,
          retention: config.runtime.personalData.retention,
          laws: config.runtime.personalData.laws,
        }),
        stored,
        wrapping,
        fenced,
        atRest: null,
      }),
      // Its events as stored: the notices read no personal field, and a copy restored under the
      // app holds keys whose tenant's key is gone, which opening would refuse.
      eventStore: withReadGuard({
        eventStore: writtenForgottenRaw.eventStore,
        aggregates,
        stored,
      }),
    };
    const toldNotices = createRecipientNotices({
      tracer: appTracer,
      recipients,
      aggregates,
      processes: processDefinitions,
      storage: told,
      config,
      clock,
      recordAccess,
      returns,
    });
    return createForgottenRunner({
      tracer: appTracer,
      storage: told,
      names: {
        aggregates,
        policies: buildPolicies({ registry, aggregates }),
        processes: processDefinitions,
      },
      config,
      notices: toldNotices,
      delivery: createRecipientDelivery({
        recipients,
        notices: toldNotices,
        storage: told,
        config,
        clock,
        pendingRetries,
        logger,
      }),
      recordAccess,
      restores,
      tenantKeys: keys.tenantKeys,
      forgotten: forgottenError,
      resettle: async () => {
        const forgetting = keys.tenantKeys.forgotten();
        if (forgetting !== null) await settleForgotten(forgetting);
      },
      lowered: async () => {
        for (const store of fencedDatabases) {
          if ((await store.fence.read()).state !== "forgotten") return true;
        }
        return false;
      },
      discharge: async () => {
        if (await keys.tenantKeys.releaseFiles()) {
          logger.warn(
            "tenant forgotten: its recipients are told, and its database files' keys destroyed",
            { tenant: tenantId },
          );
        }
        const forgetting = keys.tenantKeys.forgotten();
        // Before the storage is emptied, which a later discharge would find gone.
        if (forgottenLedger !== null && forgetting !== null && !namedLedgerCleared) {
          const again = await forgottenLedger.clear(forgetting, clock.now());
          if (again !== null) return again;
          namedLedgerCleared = true;
        }
        if (ledgersLeft !== null && forgetting !== null && !ledgersLeftCleared) {
          const again = await clearLedgersLeft({
            left: ledgersLeft,
            tenant: tenantId,
            forgetting,
            now: clock.now(),
            recordClear: ledgerClearRecorder(recordAccess),
            logger,
          });
          if (again !== null) return again;
          ledgersLeftCleared = true;
        }
        // Only a database that holds more than the forgetting's own event: one emptied already
        // holds that alone, appended again when it opened.
        if (adapted.discard === undefined) return null;
        const held = await adapted.eventStore.readAll({ afterPosition: 0, limit: 2 });
        if (held.some(({ id }) => id !== forgetting?.eventId)) {
          await adapted.discard();
          logger.warn("tenant forgotten: its recipients are told, and its storage emptied", {
            tenant: tenantId,
          });
        }
        return null;
      },
      retain: async (now) => {
        await forgottenLedger?.retain(now);
      },
      recordForgetting: (now) => takeOverForgettingRecord(keys, now),
      recordAt,
      ledgerCleared: async () => {
        if (forgottenLedger === null && formerForgetLedgers.length === 0) return null;
        return (
          (ledgersLeft === null || ledgersLeftCleared) &&
          (forgottenLedger === null || (await forgottenLedger.cleared()))
        );
      },
      // Read again, as another instance may have destroyed them.
      fileKeysDestroyed: async () => (await keys.tenantKeys.refresh())?.files === undefined,
      pendingRetries,
      ids,
      clock,
      logger,
      errorText,
    });
  };
  return { settle: settleForgotten, runnerOf: forgottenRunnerOf };
};
