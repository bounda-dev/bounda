import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { fenceError } from "../../adapter/storage/tenant-fence.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { TenantForgottenError, ValidationError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { ExportOutcome } from "../../modules/audit.ts";
import type { LetterNames } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { StoredCommands } from "../command/stored-commands.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { Law } from "../laws/law.ts";
import { checked, type RecordAccess, recorded } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import {
  NO_EXPORTED_RECORDS,
  type PersonalDataExportOptions,
  type PersonalDataExportPart,
} from "../personal-data/export.ts";
import { exportLawsAsked } from "../personal-data/export-laws.ts";
import {
  recordedExport,
  type StreamPersonalDataArgs,
  streamPersonalData,
} from "../personal-data/export-stream.ts";
import {
  NO_TENANT_EXPORT_RECORDS,
  type TenantExportCounts,
  type TenantExportPart,
} from "../personal-data/tenant-export.ts";
import { recordedTenantExport, streamTenantExport } from "../personal-data/tenant-export-stream.ts";
import { checkPersonId, isPersonId } from "../personal-data/transact.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import {
  type PendingRecipients,
  pendingRecipientsStore,
  unwritten,
} from "../recipients/pending.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { type FencedStores, whollyFrozen } from "../tenant-fences.ts";
import type { RestoreVouch } from "./restore-settlement.ts";
import type { TenantLiveness } from "./tenant-liveness.ts";
import type { TenantOperations } from "./tenant-operations.ts";

export interface CreateExportsArgs {
  readonly storage: AppStorage;
  // The database as the adapter opened it, whose fence and recipients no wrapper stands before.
  readonly opened: Pick<Storage, "inboxLedger" | "recipients" | "fence">;
  readonly readModels: ReadModelsRuntime;
  readonly aggregates: AggregatesRuntime;
  readonly storedCommands: StoredCommands;
  readonly processes: ProcessesRuntime;
  // The fingerprint of the app's marks, as the pipeline seals answers under it.
  readonly marks: string | null;
  readonly letterNames: LetterNames;
  readonly sealing: StreamPersonalDataArgs["sealing"];
  readonly failureUnderCurrentName: StreamPersonalDataArgs["failureUnderCurrentName"];
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly returningPorts: ReadonlyMap<string, readonly string[]>;
  readonly stores: StreamPersonalDataArgs["stores"];
  readonly pendingDeclarations: PendingRecipients;
  readonly ledger: ForgetLedger | null;
  readonly fencedStores: FencedStores;
  readonly tenant: string;
  readonly tenantOperations: Pick<TenantOperations, "named">;
  readonly vouch: RestoreVouch;
  readonly liveness: Pick<TenantLiveness, "onTenantForgotten">;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

export interface Exports {
  person(
    personId: string,
    options?: PersonalDataExportOptions,
  ): Promise<AsyncIterable<PersonalDataExportPart>>;
  tenant(name: string): Promise<AsyncIterable<TenantExportPart>>;
}

export interface CreateExportsFunction {
  (args: CreateExportsArgs): (actor: string | undefined) => Exports;
}

export const createExports: CreateExportsFunction = ({
  storage,
  opened: adapted,
  readModels,
  aggregates,
  storedCommands,
  processes: processDefinitions,
  marks,
  letterNames,
  sealing,
  failureUnderCurrentName,
  categories: personalCategories,
  recipients,
  returningPorts,
  stores,
  pendingDeclarations,
  ledger,
  fencedStores,
  tenant: tenantId,
  tenantOperations: { named },
  vouch: { before: vouchBefore },
  liveness: { onTenantForgotten },
  recordAccess,
  config,
  ids,
  clock,
}) => {
  const readModelNames = Object.keys(readModels.byName);
  return (actor) => {
    const streamAs = async (
      personId: string,
      options: PersonalDataExportOptions = {},
    ): Promise<AsyncIterable<PersonalDataExportPart>> => {
      const includeWithheld = options.includeWithheld === true;
      const exportId = ids.next();
      let others: () => readonly string[] = () => [];
      let laws: readonly Law[] = [];
      const record = (outcome: ExportOutcome, error: unknown, counts = NO_EXPORTED_RECORDS) =>
        recordAccess({
          operation: "exportPersonalData",
          detail: { exportId, ...counts, includeWithheld, laws: laws.map(({ name }) => name) },
          actor,
          persons: isPersonId(personId) ? [personId, ...others()] : [],
          outcome,
          error,
        });
      // A person id that is none, laws the app is not under, or a read model not served, refuses
      // the export before it reads.
      const check = await checked(record, async () => {
        checkPersonId(personId, "exportPersonalData");
        laws = exportLawsAsked({ declared: personalCategories.laws, asked: options.laws });
        return vouchBefore(...readModelNames);
      });
      const streamed = await recorded(
        // Only a failure is recorded here: what resolves is recorded as it starts and ends.
        async (outcome, error) => {
          if (outcome === "failed") await record(outcome, error);
        },
        async () => {
          await pendingDeclarations.refresh();
          return streamPersonalData({
            storage,
            readModels,
            aggregates,
            storedCommands,
            failureUnderCurrentName,
            processes: processDefinitions,
            marks,
            policies: letterNames.policies,
            sealing,
            clock,
            batchSize: config.runtime.dispatcher.batchSize,
            categories: personalCategories,
            recipients,
            stores,
            personId,
            laws,
            includeWithheld,
            // The header and each page, vouched for before they are handed out.
            onPage: check,
          });
        },
      );
      others = streamed.others;
      return recordedExport({
        streamed,
        record,
        onError: (error) => {
          if (error instanceof TenantForgottenError) onTenantForgotten(error);
        },
      });
    };
    const exportTenantAs = async (name: string): Promise<AsyncIterable<TenantExportPart>> => {
      const exportId = ids.next();
      const record = (
        outcome: ExportOutcome,
        error: unknown,
        counts: TenantExportCounts = NO_TENANT_EXPORT_RECORDS,
        persons: readonly string[] = [],
      ) =>
        recordAccess({
          operation: "exportTenant",
          detail: { exportId, ...counts },
          actor,
          persons,
          personCount: counts.persons,
          outcome,
          error,
        });
      // Another tenant, one not frozen, or a read model not served, refuses the export before it
      // reads.
      const { frozenAt, check } = await checked(record, async () => {
        named("exportTenant", name);
        const since = await whollyFrozen(fencedStores);
        if (since === null) {
          throw runtimeText(
            new ValidationError(
              `Tenant ${tenantId} is not frozen in every store: freeze it with freezeTenant, then export it`,
              [{ path: ["tenant"], message: "Expected a frozen tenant" }],
            ),
          );
        }
        return { frozenAt: since, check: await vouchBefore(...readModelNames) };
      });
      // Read once, as the freeze holds them: one a start adds meanwhile comes after the cut.
      await pendingDeclarations.refresh();
      const pinned = await unwritten(adapted.inboxLedger, pendingDeclarations.held());
      const streamed = await recorded(
        // Only a failure is recorded here: what resolves is recorded as it starts and ends.
        async (outcome, error) => {
          if (outcome === "failed") await record(outcome, error);
        },
        () =>
          streamTenantExport({
            storage: {
              ...storage,
              recipients: pendingRecipientsStore(adapted.recipients, async () => pinned),
            },
            readModels,
            aggregates,
            storedCommands,
            failureUnderCurrentName,
            processes: processDefinitions,
            policies: letterNames.policies,
            sealing,
            clock,
            batchSize: config.runtime.dispatcher.batchSize,
            categories: personalCategories,
            recipients,
            ports: returningPorts,
            stores,
            tenant: tenantId,
            exportId,
            ledger,
            frozenAt,
            // The header and each page, vouched for before they are handed out, and read under
            // the same freeze: one lifted meanwhile may have let writes into what was read.
            onPage: async () => {
              await check();
              const fence = await adapted.fence.read();
              if (fence.state === "forgotten") throw fenceError(fence);
              if (fence.state !== "frozen" || fence.since !== frozenAt) {
                throw runtimeText(
                  new ValidationError(
                    `Tenant ${tenantId}'s freeze of ${frozenAt} was lifted while it was exported: freeze it again, then export it`,
                    [
                      {
                        path: ["tenant"],
                        message: "Expected the tenant frozen until the export ends",
                      },
                    ],
                  ),
                );
              }
            },
          }),
      );
      return recordedTenantExport({
        streamed,
        record,
        onError: (error) => {
          if (error instanceof TenantForgottenError) onTenantForgotten(error);
        },
      });
    };
    return { person: streamAs, tenant: exportTenantAs };
  };
};
