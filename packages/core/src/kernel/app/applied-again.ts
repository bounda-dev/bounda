import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { checkActor } from "../../contracts/metadata.ts";
import type { CallOutcome } from "../../modules/audit.ts";
import type { BoundaApp, ForgetAgainOptions } from "../app.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import { checked, type RecordAccess, recorded } from "../personal-data/access.ts";
import {
  type AppliedAgain,
  type ApplyAgainOptions,
  applyEntriesAgain,
  forgetEntriesAgain,
} from "../personal-data/applied-again.ts";
import { appliedTally } from "../personal-data/applied-tally.ts";
import { checkAppliedCategories, type PersonalCategories } from "../personal-data/categories.ts";
import type { BoundedForgetLedger } from "../personal-data/forget-ledger.ts";
import type { FormerLedgers } from "../personal-data/former-ledgers.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import {
  entryAheadError,
  type ForgetAgainEntry,
  type RetentionDueFunction,
} from "../personal-data/reconciliation.ts";
import type { Redactions } from "../personal-data/redact.ts";
import { checkPersonId } from "../personal-data/transact.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";

export interface CreateAppliedAgainArgs {
  readonly written: GuardedStorage;
  readonly ledger: BoundedForgetLedger | null;
  readonly formerLedgers: FormerLedgers | null;
  readonly intentions: ForgetIntentions;
  readonly redactions: Redactions;
  readonly retentionDue: RetentionDueFunction;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly wrapping: Pick<PersonalKeyWrapping, "drop">;
  readonly restoring: Pick<RestoreSettlement, "reconcileFirst">;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateAppliedAgainFunction {
  (args: CreateAppliedAgainArgs): Pick<BoundaApp, "forgetAgain" | "applyAgain">;
}

// Before any is applied: one that records what only newer code knows would be applied as another
// kind.
const checkKnown = (entries: readonly ForgetAgainEntry[]): void => {
  for (const entry of entries) {
    const newer = entryAheadError(entry);
    if (newer !== null) throw newer;
  }
};

export const createAppliedAgain: CreateAppliedAgainFunction = ({
  written,
  ledger,
  formerLedgers,
  intentions,
  redactions,
  retentionDue,
  categories: personalCategories,
  recipients,
  wrapping,
  restoring: { reconcileFirst },
  recordAccess,
  config,
  ids,
  clock,
  logger,
}) => {
  const { concurrencyRetries } = config.runtime.commands;
  return {
    forgetAgain: async (
      entries: readonly ForgetAgainEntry[],
      { actor }: ForgetAgainOptions = {},
    ): Promise<readonly string[]> => {
      const forgotten: string[] = [];
      // An actor `as` would refuse is named nowhere, as what it refuses may be an email.
      let by: string | undefined;
      const record = (outcome: CallOutcome, error: unknown) =>
        recordAccess({
          operation: "forgetAgain",
          detail: { entries: entries.length, forgotten: forgotten.length },
          actor: by,
          persons: [],
          personCount: forgotten.length,
          outcome,
          error,
        });
      // What the reconciliation applies first, it records itself: nothing is applied by hand
      // while the ledger cannot be reconciled.
      await checked(record, async () => {
        if (actor !== undefined) checkActor(actor);
        by = actor;
        for (const { personId } of entries) checkPersonId(personId, "forgetAgain");
        // Named on the event it commits, as `as` names who acts.
        for (const entry of entries) if (entry.actor !== undefined) checkActor(entry.actor);
        checkKnown(entries);
        await reconcileFirst();
      });
      return recorded(record, () =>
        forgetEntriesAgain({
          storage: written,
          ledger,
          intentions,
          ids,
          clock,
          logger,
          concurrencyRetries,
          categories: personalCategories,
          recipients,
          batchSize: config.runtime.dispatcher.batchSize,
          retentionDue,
          entries,
          actor,
          forgotten: (personId) => {
            wrapping.drop(personId);
            forgotten.push(personId);
          },
        }),
      );
    },
    applyAgain: async (
      entries: readonly ForgetLedgerEntry[],
      { actor }: ApplyAgainOptions = {},
    ): Promise<readonly AppliedAgain[]> => {
      const tally = appliedTally();
      const left = { held: 0, reconciled: 0, inapplicable: 0 };
      let by: string | undefined;
      const record = (outcome: CallOutcome, error: unknown) =>
        recordAccess({
          operation: "applyAgain",
          detail: { entries: entries.length, ...tally.counts, ...left },
          actor: by,
          persons: [],
          personCount: tally.persons.size,
          outcome,
          error,
        });
      // What the reconciliation applies first, it records itself: nothing is applied by hand
      // while the ledger cannot be reconciled.
      await checked(record, async () => {
        if (actor !== undefined) checkActor(actor);
        by = actor;
        for (const { personId } of entries) checkPersonId(personId, "applyAgain");
        // Named on the event it commits, as `as` names who acts.
        for (const entry of entries) if (entry.actor !== undefined) checkActor(entry.actor);
        checkKnown(entries);
        // What it applies, it records first: a category this code would not know at its next start.
        checkAppliedCategories({ categories: personalCategories, entries });
        await reconcileFirst();
      });
      return recorded(record, () =>
        applyEntriesAgain({
          storage: written,
          ledger,
          // Every one opened: the reconciliation first read them all, or `applyAgain` failed.
          formers: async () =>
            ((await formerLedgers?.opened())?.ledgers ?? []).map(({ ledger }) => ledger),
          intentions,
          ids,
          clock,
          logger,
          concurrencyRetries,
          categories: personalCategories,
          recipients,
          batchSize: config.runtime.dispatcher.batchSize,
          retentionDue,
          redactions,
          entries,
          actor,
          forgotten: wrapping.drop,
          each: (entry, applied) => {
            if (applied.outcome === "applied") tally.add(entry, applied.kind);
            else left[applied.outcome] += 1;
          },
        }),
      );
    },
  };
};
