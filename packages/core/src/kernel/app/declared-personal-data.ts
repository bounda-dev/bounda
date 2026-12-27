import type { Storage } from "../../adapter/adapter.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Registry } from "../../modules/registry.ts";
import { checkNullReads } from "../aggregate/null-reads.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { type CheckRetiredMarksArgs, checkRetiredMarks } from "../aggregate/stored-types.ts";
import {
  buildPersonalCategories,
  checkMarkedCategories,
  checkRecordedCategories,
  type PersonalCategories,
} from "../personal-data/categories.ts";
import { declaredFields } from "../personal-data/field-categories.ts";
import { currentMarkSets } from "../personal-data/stored-marks.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import { type PendingRecipients, pendingCategories } from "../recipients/pending.ts";
import type { Thaw } from "./thaw.ts";

export interface CheckDeclaredPersonalDataArgs {
  readonly registry: Registry;
  readonly config: ResolvedConfig;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly readModels: ReadModelsRuntime;
  // The database as the adapter opened it.
  readonly opened: Pick<Storage, "personalKeys" | "eventStore">;
  readonly storedTypes: CheckRetiredMarksArgs["types"];
  readonly storedLineageNames: CheckRetiredMarksArgs["lineageNames"];
  readonly pendingDeclarations: PendingRecipients;
  readonly fenceAtStart: "open" | "frozen" | "forgotten";
  readonly tenantForgotten: () => boolean;
  readonly unreadLedgerCategoriesAtStart: () => Promise<readonly string[]>;
  readonly thaw: Pick<Thaw, "unlessFrozen">;
  readonly clock: Clock;
}

export interface DeclaredPersonalData {
  readonly personalCategories: PersonalCategories;
  // The categories the store had recorded before this start.
  readonly recordedCategories: readonly string[];
  // Checks the ledgers' unread entries again, when the start could not read them.
  checkUnreadAgain(): Promise<void>;
}

export interface CheckDeclaredPersonalDataFunction {
  (args: CheckDeclaredPersonalDataArgs): Promise<DeclaredPersonalData>;
}

export const checkDeclaredPersonalData: CheckDeclaredPersonalDataFunction = async ({
  registry,
  config,
  aggregates,
  processes: processDefinitions,
  readModels,
  opened: adapted,
  storedTypes,
  storedLineageNames,
  pendingDeclarations,
  fenceAtStart,
  tenantForgotten,
  unreadLedgerCategoriesAtStart,
  thaw: { unlessFrozen },
  clock,
}) => {
  // What a frozen tenant's pending declarations name counts as recorded, as the thaw records it
  // when it writes them. The record is read first: a thaw between the two reads moves them into
  // the store's catalogue, which the second read finds.
  await pendingDeclarations.refresh();
  const pendingNamed = pendingCategories(pendingDeclarations.held());
  // Before anything forgets: a category recorded since is one only newer code declares.
  const recordedCategories = await adapted.personalKeys.recordedCategories();
  const catalogued = [...new Set([...recordedCategories, ...pendingNamed])];
  const personalCategories = buildPersonalCategories({
    module: registry.personalData,
    retention: config.runtime.personalData.retention,
    laws: config.runtime.personalData.laws,
    recorded: catalogued,
    fields: declaredFields({ aggregates, processes: processDefinitions }),
  });
  checkMarkedCategories({
    categories: personalCategories,
    aggregates,
    processes: processDefinitions,
    readModels: readModels.byName,
  });
  // What every type of this code marks, so a type retired later is sealed as it was marked, once
  // no mark names a category the app does not mark in; a forgotten tenant's start writes nothing,
  // nor does it seal its events again.
  if (fenceAtStart !== "forgotten" && !tenantForgotten()) {
    checkRetiredMarks({ types: storedTypes, aggregates, lineageNames: storedLineageNames });
  }
  checkNullReads({ aggregates });
  // Before anything forgets: what a dropped category recorded would go at once. A reconciliation
  // records what the ledgers' entries it applies name, so those it has yet to read count too. A
  // ledger that cannot be read here fails the start's reconciliation, which keeps its hold, or is
  // checked again once that reads it; a frozen tenant's, before the thaw's reconciliation.
  const unread =
    fenceAtStart === "forgotten" || tenantForgotten()
      ? []
      : await unreadLedgerCategoriesAtStart().catch(() => null);
  checkRecordedCategories({
    categories: personalCategories,
    recorded: catalogued,
    unread: unread ?? [],
  });
  // What the catalogue held passed the check above, and no reconciliation records a category this
  // code does not know: the unread entries alone are read again.
  const checkUnreadAgain = async (): Promise<void> => {
    if (unread !== null) return;
    checkRecordedCategories({
      categories: personalCategories,
      recorded: catalogued,
      unread: await unreadLedgerCategoriesAtStart(),
    });
  };
  if (fenceAtStart !== "forgotten" && !tenantForgotten()) {
    await unlessFrozen(() =>
      adapted.eventStore.recordMarks({
        marks: currentMarkSets(aggregates, processDefinitions),
        at: clock.now().toISOString(),
      }),
    );
  }
  return { personalCategories, recordedCategories, checkUnreadAgain };
};
