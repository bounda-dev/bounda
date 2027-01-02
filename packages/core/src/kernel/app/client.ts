import type { Storage } from "../../adapter/adapter.ts";
import type { ErrorText, ResolvedConfig, TenantLaws } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type {
  AcceptPersonalDataChangesAccess,
  CallOutcome,
  RetireTenantKeysAccess,
} from "../../modules/audit.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { PersonRecipient } from "../../modules/recipient.ts";
import type { CommandsFacade, QueriesFacade, Registry } from "../../modules/registry.ts";
import type { LetterNames } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { BoundaClient } from "../app.ts";
import { createCommandsFacade } from "../command/facade.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import { createDeadLetters, type DeadLetters } from "../dead-letters/dead-letters.ts";
import type { DeadLetterRetry } from "../dead-letters/retry.ts";
import {
  type CreateSubscriberFailuresArgs,
  createSubscriberFailures,
} from "../dispatch/subscriber-failures.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { GlobalStream } from "../events/global-stream.ts";
import { type RecordHostRejection, recordedRejections } from "../host-log.ts";
import type { DeclarationAcceptance } from "../personal-data/accepted-declaration.ts";
import {
  checked,
  type RecordAccess,
  type RecordAccessArgs,
  recorded,
  recordedChange,
} from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { PersonalDataChangesPreview } from "../personal-data/changes-preview.ts";
import { collectPersonalDataExport } from "../personal-data/export.ts";
import { forgetPersonalData } from "../personal-data/forget.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { type Redactions, redactPersonalData } from "../personal-data/redact.ts";
import { restrictProcessing, unrestrictProcessing } from "../personal-data/restriction.ts";
import { checkPersonId, isPersonId } from "../personal-data/transact.ts";
import type { ProcessRunner } from "../process/runner.ts";
import type { QueryRunner } from "../query/runner.ts";
import type { RebuildReadModelResult } from "../read-model/rebuild.ts";
import { currentAddress, type RecipientsRuntime } from "../recipients/build.ts";
import { PersonalDataChangedError } from "../recipients/gate.ts";
import { recipientsOf as listRecipientsOf } from "../recipients/listing.ts";
import type { PendingRecipients } from "../recipients/pending.ts";
import type { WorkByHand } from "../shared/work-vouch.ts";
import { subscriberNamed } from "../snapshot/subscriber.ts";
import type { AppStatus } from "../status.ts";
import { type TracerFunction, tracedOperation } from "../telemetry.ts";
import type { Exports } from "./exports.ts";
import type { ForgettingRecord } from "./forgetting-record.ts";
import type { Lag } from "./lag.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { ReadCheck, RestoreVouch } from "./restore-settlement.ts";
import type { TenantLiveness } from "./tenant-liveness.ts";
import type { TenantOperations } from "./tenant-operations.ts";

export interface CreateClientArgs {
  readonly aggregates: AggregatesRuntime;
  readonly pipeline: CommandPipeline;
  readonly queryRunner: QueryRunner;
  readonly lag: Pick<Lag, "getLag">;
  readonly status: () => Promise<AppStatus>;
  readonly events: GlobalStream;
  readonly rebuild: (
    name: string,
    options?: { readonly actor?: string },
  ) => Promise<RebuildReadModelResult>;
  // Whether the backfill sealed every event up to a position; when not, it goes on at once.
  readonly sealedUpTo: (position: number) => Promise<boolean>;
  readonly storage: AppStorage;
  readonly written: Pick<Storage, "subscriberFailures">;
  readonly failureUnderCurrentName: CreateSubscriberFailuresArgs["underCurrentName"];
  readonly retries: DeadLetterRetry;
  readonly letterNames: LetterNames;
  readonly processes: ProcessRunner;
  readonly intentions: ForgetIntentions;
  readonly redactions: Redactions;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly pendingDeclarations: PendingRecipients;
  readonly acceptance: Pick<DeclarationAcceptance, "changes" | "accept">;
  readonly previewChanges: () => Promise<PersonalDataChangesPreview>;
  // Of an app that only reads, which may be on a copy restored: run before whom a person's data went
  // to is read, and the check it resolves to after.
  readonly vouchRecipients: (() => Promise<ReadCheck>) | undefined;
  readonly exportsAs: (actor: string | undefined) => Exports;
  readonly tenantOperations: Omit<TenantOperations, "named">;
  readonly forgettingRecord: Pick<ForgettingRecord, "recordOwn">;
  readonly restoring: WorkByHand & { readonly vouch: Pick<RestoreVouch, "before"> };
  readonly liveness: Pick<TenantLiveness, "guarded">;
  readonly lifecycle: Pick<Lifecycle, "forgottenRunner">;
  readonly recordAccess: RecordAccess;
  readonly recordRejection: RecordHostRejection;
  readonly tenant: string;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface AppClient<R extends Registry> extends BoundaClient<R> {
  readonly deadLetters: DeadLetters;
}

export interface CreateClientFunction {
  <R extends Registry>(args: CreateClientArgs): (actor: string | undefined) => AppClient<R>;
}

// The calls that change one person's data, each recorded with the event it appended.
type ChangeOperation = "forget" | "restrict" | "unrestrict" | "redact";

export const createClient: CreateClientFunction = <R extends Registry>({
  aggregates,
  pipeline,
  queryRunner,
  lag: { getLag },
  status,
  events,
  rebuild,
  sealedUpTo,
  storage,
  written,
  failureUnderCurrentName,
  retries,
  letterNames,
  processes,
  intentions,
  redactions,
  categories: personalCategories,
  recipients,
  pendingDeclarations,
  acceptance,
  previewChanges,
  vouchRecipients,
  exportsAs,
  tenantOperations: {
    forget: forgetThisTenant,
    freeze: freezeThisTenant,
    unfreeze: unfreezeThisTenant,
    rotateKey: rotateTenantKey,
    retireKeys: retireTenantKeys,
  },
  forgettingRecord: { recordOwn: ownForgettingRecord },
  restoring,
  liveness: { guarded },
  lifecycle: { forgottenRunner },
  recordAccess,
  recordRejection,
  tenant: tenantId,
  config,
  ids,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}: CreateClientArgs) => {
  const { concurrencyRetries } = config.runtime.commands;
  const clientAs = (
    actor: string | undefined,
  ): BoundaClient<R> & { readonly deadLetters: DeadLetters } => {
    // The record of a call that changes one person's data, naming no one.
    const recordChange =
      <Op extends ChangeOperation>(operation: Op) =>
      (outcome: CallOutcome, error: unknown, detail: RecordAccessArgs<Op>["detail"] | null) =>
        recordAccess<Op>({
          operation,
          detail: detail as RecordAccessArgs<Op>["detail"],
          actor,
          persons: [],
          personCount:
            ((detail as { readonly eventId: string | null } | null)?.eventId ?? null) === null
              ? 0
              : 1,
          outcome,
          error,
        });
    const { person: streamAs, tenant: exportTenantAs } = exportsAs(actor);
    const failures = createSubscriberFailures({
      tracer: appTracer,
      store: written.subscriberFailures,
      underCurrentName: failureUnderCurrentName,
      storedName: (subscriber) => subscriberNamed(aggregates, subscriber, "identity"),
      keys: storage.personalKeys,
      persons: storage.persons,
      actor,
      recordAccess,
      errorText,
      vouch: () => restoring.vouch.before(),
    });
    const letters = createDeadLetters({
      tracer: appTracer,
      storage,
      names: letterNames,
      retries,
      processes,
      clock,
      logger,
      errorText,
      actor,
      recordAccess,
      vouch: () => restoring.vouch.before(),
      byHand: restoring,
    });
    return {
      commands: createCommandsFacade({
        aggregates,
        dispatch: (command) => pipeline.dispatch({ ...command, actor }),
      }) as CommandsFacade<R>,
      queries: queryRunner.facade(actor) as QueriesFacade<R>,
      getLag,
      status: () =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "status",
          actor,
          run: status,
        }),
      subscriberFailures: failures,
      events,
      deadLetters: letters,
      rebuildReadModel: (name) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "rebuildReadModel",
          actor,
          run: () => rebuild(name, actor === undefined ? {} : { actor }),
        }),
      forget: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "forget",
          actor,
          run: () =>
            recordedChange(recordChange("forget"), async (report) => {
              const forgotten = await forgetPersonalData({
                storage,
                intentions,
                ids,
                clock,
                logger,
                concurrencyRetries,
                categories: personalCategories,
                recipients,
                batchSize: config.runtime.dispatcher.batchSize,
                personId,
                options,
                actor,
                report,
              });
              // What an instance on older marks wrote of them in the clear is not to wait for the
              // rest of the walk.
              await sealedUpTo(forgotten.position).catch(() => false);
              return forgotten;
            }),
        }),
      // Those the app's start checked `runtime.personalData.laws` against, at least one.
      getLaws: async () =>
        personalCategories.laws.map(({ name }) => name) as readonly PrivacyLaw[] as TenantLaws,
      recipientsOf: (personId) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "recipientsOf",
          actor,
          run: async () => {
            let listed: readonly PersonRecipient[] | undefined;
            const record = (outcome: CallOutcome, error: unknown) =>
              recordAccess({
                operation: "recipientsOf",
                detail: listed === undefined ? null : { recipients: listed.length },
                actor,
                persons: isPersonId(personId) ? [personId] : [],
                outcome,
                error,
              });
            await checked(record, () => checkPersonId(personId, "recipientsOf"));
            return recorded(record, async () => {
              // Another instance's start may have declared some since this one read them.
              await pendingDeclarations.refresh();
              const check = await vouchRecipients?.();
              const found = await listRecipientsOf({
                storage,
                recipients,
                categories: personalCategories,
                personId,
              });
              await check?.();
              listed = found;
              return found;
            });
          },
        }),
      exportPersonalData: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "exportPersonalData",
          actor,
          run: async () => {
            // Nothing is handed out before the whole is read: an export the person's changes
            // overtook reads them again, as a command does.
            for (let attempt = 0; ; attempt += 1) {
              try {
                return await collectPersonalDataExport(await streamAs(personId, options));
              } catch (error) {
                const again =
                  error instanceof PersonalDataChangedError && attempt < concurrencyRetries;
                if (!again) throw error;
              }
            }
          },
        }),
      streamPersonalData: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "streamPersonalData",
          actor,
          run: () => streamAs(personId, options),
        }),
      restrict: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "restrict",
          actor,
          run: () =>
            recordedChange(recordChange("restrict"), (report) =>
              restrictProcessing({
                storage,
                ids,
                clock,
                logger,
                concurrencyRetries,
                personId,
                actor,
                categories: personalCategories,
                intentions,
                addressOf: currentAddress(recipients),
                options,
                report,
              }),
            ),
        }),
      unrestrict: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "unrestrict",
          actor,
          run: () =>
            recordedChange(recordChange("unrestrict"), (report) =>
              unrestrictProcessing({
                storage,
                ids,
                clock,
                logger,
                concurrencyRetries,
                personId,
                actor,
                categories: personalCategories,
                intentions,
                addressOf: currentAddress(recipients),
                options,
                report,
              }),
            ),
        }),
      redact: (personId, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "redact",
          actor,
          run: () =>
            recordedChange(recordChange("redact"), (report) =>
              redactPersonalData({ redactions, personId, options, actor, report }),
            ),
        }),
      forgetTenant: (name, options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "forgetTenant",
          actor,
          run: () => {
            // The forgetting this call writes, whose record it takes as any instance would.
            let written: string | null = null;
            return recordedChange(
              (outcome, error, detail: RecordAccessArgs<"forgetTenant">["detail"]) => {
                const record = (): Promise<void> =>
                  recordAccess({
                    operation: "forgetTenant",
                    detail,
                    actor,
                    persons: [],
                    personCount: 0,
                    outcome,
                    error,
                  });
                return written === null ? record() : ownForgettingRecord(written, record);
              },
              async (report) => {
                const forgotten = await forgetThisTenant(
                  name,
                  options ?? {},
                  actor,
                  report.changing,
                  (eventId) => {
                    written = eventId;
                  },
                );
                const copies = forgotten.keyCopies;
                report.changed({
                  eventId: forgotten.eventId,
                  takenOver: false,
                  keyCopies: {
                    removed: copies.removed.length,
                    refused: copies.refused.length,
                    unreached: copies.unreached.length,
                  },
                });
                return forgotten;
              },
            );
          },
        }),
      exportTenant: (name) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "exportTenant",
          actor,
          run: () => exportTenantAs(name),
        }),
      freezeTenant: (name) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "freezeTenant",
          actor,
          run: () => freezeThisTenant(name),
        }),
      unfreezeTenant: (name) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "unfreezeTenant",
          actor,
          run: () => unfreezeThisTenant(name),
        }),
      rotateTenantKey: (options) =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "rotateTenantKey",
          actor,
          run: () => rotateTenantKey(options),
        }),
      retireTenantKeys: () =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "retireTenantKeys",
          actor,
          run: () =>
            recordedChange(
              (outcome, error, detail: NonNullable<RetireTenantKeysAccess["detail"]> | null) =>
                recordAccess({
                  operation: "retireTenantKeys",
                  detail,
                  actor,
                  persons: [],
                  personCount: 0,
                  outcome,
                  error,
                }),
              (report) => retireTenantKeys(report),
            ),
        }),
      personalDataChanges: () =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "personalDataChanges",
          actor,
          run: acceptance.changes,
        }),
      previewPersonalDataChanges: () =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "previewPersonalDataChanges",
          actor,
          run: previewChanges,
        }),
      acceptPersonalDataChanges: () =>
        tracedOperation({
          tracer: appTracer,
          errorText,
          operation: "acceptPersonalDataChanges",
          actor,
          run: () =>
            recordedChange(
              (
                outcome,
                error,
                detail: NonNullable<AcceptPersonalDataChangesAccess["detail"]> | null,
              ) =>
                recordAccess({
                  operation: "acceptPersonalDataChanges",
                  detail,
                  actor,
                  persons: [],
                  personCount: 0,
                  outcome,
                  error,
                }),
              async (report) => {
                const accepted = await acceptance.accept(report.changing);
                report.changed({ categories: accepted.map(({ category }) => category) });
                return accepted;
              },
            ),
        }),
      as: (next) => {
        checkActor(next);
        return clientAs(next);
      },
    };
  };

  const clientOf = (
    actor: string | undefined,
  ): BoundaClient<R> & { readonly deadLetters: DeadLetters } => {
    const live = clientAs(actor);
    const gate = guarded(live);
    // Each call goes to what serves it then: the live app's letters, or, once the tenant is
    // forgotten, those of the notices to its recipients.
    const letters = (): DeadLetters => forgottenRunner()?.deadLetters(actor) ?? gate.deadLetters;
    const client: BoundaClient<R> & { readonly deadLetters: DeadLetters } = {
      commands: gate.commands,
      queries: gate.queries,
      getLag: () => forgottenRunner()?.getLag() ?? gate.getLag(),
      status: () => forgottenRunner()?.status() ?? gate.status(),
      subscriberFailures: gate.subscriberFailures,
      events: gate.events,
      deadLetters: {
        list: (args, options) => letters().list(args, options),
        count: (args) => letters().count(args),
        get: (id, options) => letters().get(id, options),
        retry: (id) => letters().retry(id),
        discard: (id) => letters().discard(id),
      },
      rebuildReadModel: (name) => gate.rebuildReadModel(name),
      forget: (personId, options) => gate.forget(personId, options),
      exportPersonalData: (personId, options) => gate.exportPersonalData(personId, options),
      streamPersonalData: (personId, options) => gate.streamPersonalData(personId, options),
      recipientsOf: (personId) => gate.recipientsOf(personId),
      getLaws: () => gate.getLaws(),
      restrict: (personId, options) => gate.restrict(personId, options),
      unrestrict: (personId, options) => gate.unrestrict(personId, options),
      redact: (personId, options) => gate.redact(personId, options),
      forgetTenant: (name, options) => live.forgetTenant(name, options),
      exportTenant: (name) => gate.exportTenant(name),
      freezeTenant: (name) => gate.freezeTenant(name),
      unfreezeTenant: (name) => gate.unfreezeTenant(name),
      rotateTenantKey: (options) => gate.rotateTenantKey(options),
      retireTenantKeys: () => gate.retireTenantKeys(),
      personalDataChanges: () => gate.personalDataChanges(),
      previewPersonalDataChanges: () => gate.previewPersonalDataChanges(),
      acceptPersonalDataChanges: () => gate.acceptPersonalDataChanges(),
      as: (next) => {
        live.as(next);
        return clientOf(next);
      },
    };
    return recordedRejections({ client, record: recordRejection, tenant: tenantId, actor });
  };
  return clientOf;
};
