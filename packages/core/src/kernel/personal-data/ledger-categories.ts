import { codePointOrder } from "../../adapter/sql/order.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { landedCursorOf } from "./landing.ts";
import { categoriesOfEntry } from "./named-categories.ts";
import { FORGET_LEDGER_PAGE, landedReadFrom } from "./reconciliation.ts";

export interface UnreadLedgerCategoriesArgs {
  // The ledger in force and every former one.
  readonly ledgers: readonly Pick<ForgetLedger, "readMark" | "readLanded">[];
  readonly checkpoints: Pick<CheckpointStore, "get">;
  readonly pageSize?: number;
}

export interface UnreadLedgerCategoriesFunction {
  (args: UnreadLedgerCategoriesArgs): Promise<readonly string[]>;
}

// From where the reconciliation reads each store: entries written by a Bounda that recorded no
// category, or lost with the catalogue by a restore, record theirs only once applied.
export const unreadLedgerCategories: UnreadLedgerCategoriesFunction = async ({
  ledgers,
  checkpoints,
  pageSize = FORGET_LEDGER_PAGE,
}) => {
  const named = new Set<string>();
  for (const ledger of ledgers) {
    let after = landedReadFrom(await landedCursorOf(ledger, checkpoints));
    for (;;) {
      const page = await ledger.readLanded({
        ...(after === undefined ? {} : { after }),
        limit: pageSize,
      });
      for (const entry of page)
        for (const category of categoriesOfEntry(entry)) named.add(category);
      const last = page.at(-1);
      if (last === undefined || page.length < pageSize) break;
      after = { landed: last.landed, eventId: last.eventId };
    }
  }
  return [...named].sort(codePointOrder);
};
