import type { Storage } from "../../adapter/adapter.ts";
import type {
  ForgetLedgerEntry,
  LandedForgetLedgerEntry,
} from "../../adapter/storage/forget-ledger.ts";
import type { RecipientAddress } from "../../adapter/storage/recipient-store.ts";
import { RestoreUnreconciledError } from "../../contracts/errors.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { appliedEntryOf } from "../personal-data/applied-record.ts";
import { FORGET_LEDGER_RESTORED } from "../personal-data/landing.ts";
import {
  FORGET_LEDGER_PAGE,
  type FormerLedger,
  type FormerLedgersOpened,
  landedReadFrom,
} from "../personal-data/reconciliation.ts";
import { blockedRowOf } from "../personal-data/redaction-parts.ts";
import { isWithdrawal } from "../personal-data/redaction-withdrawal.ts";
import { fromLedger } from "../personal-data/sources-to-read.ts";
import { disclosureHeld } from "../recipients/again.ts";
import type { RestoreStand } from "../shared/restores.ts";

export interface CreateRestoredCopyCheckArgs {
  readonly storage: Pick<Storage, "checkpointStore" | "eventStore" | "recipients">;
  readonly restores: RestoreStand;
  // The ledger in force; without one, nothing says whom a copy brought back.
  readonly ledger: FormerLedger | null;
  readonly formers: () => Promise<FormerLedgersOpened>;
  // The name a recipient recorded under a former one goes by now.
  readonly addressOf: <Address extends RecipientAddress>(address: Address) => Address;
}

export interface CreateRestoredCopyCheckFunction {
  (args: CreateRestoredCopyCheckArgs): () => Promise<void>;
}

// What an app that only reads asks before it hands out anything of a person, and after it read it:
// rejects while the database is a copy restored whose reconciliation with the forget ledger, which
// writes, no app has done yet.
export const createRestoredCopyCheck: CreateRestoredCopyCheckFunction = ({
  storage: { checkpointStore, eventStore, recipients },
  restores,
  ledger,
  formers,
  addressOf,
}) => {
  const held = async ({ personId, eventId, disclosure }: ForgetLedgerEntry): Promise<boolean> =>
    disclosure === undefined
      ? (await eventStore.readOne({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: personId,
          eventId,
        })) !== null
      : disclosureHeld(await recipients.disclosures(personId), disclosure, addressOf);
  // A committed entry the database lacks. An intention is one an app may be committing now, and a
  // redaction left for what blocks it is said to be so by the app that left it.
  const lacks = async (entry: LandedForgetLedgerEntry): Promise<boolean> => {
    if (entry.committed === false || isWithdrawal(entry)) return false;
    const applied = appliedEntryOf(entry);
    return (
      !(await held(applied)) && (await checkpointStore.get(blockedRowOf(applied.eventId))) === 0
    );
  };
  const lacksAny = async ({ ledger: store, landing }: FormerLedger): Promise<boolean> => {
    const row = await fromLedger(() => landing.row());
    let after = landedReadFrom(row === null ? 0 : await checkpointStore.get(row));
    for (;;) {
      const page = await fromLedger(() =>
        store.readLanded({
          ...(after === undefined ? {} : { after }),
          limit: FORGET_LEDGER_PAGE,
        }),
      );
      for (const entry of page) if (await lacks(entry)) return true;
      const last = page[FORGET_LEDGER_PAGE - 1];
      if (last === undefined) return false;
      after = { landed: last.landed, eventId: last.eventId };
    }
  };
  const stands = async (): Promise<boolean> => {
    if ((await checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0) return false;
    if (!(await restores.stands())) return false;
    const ledgers = await fromLedger(async () => {
      const opened = await formers();
      if (opened.failure !== null) throw opened.failure.error;
      return opened.ledgers;
    });
    for (const each of ledger === null ? ledgers : [ledger, ...ledgers]) {
      if (await lacksAny(each)) return false;
    }
    return true;
  };
  return async () => {
    if (ledger !== null && !(await stands())) {
      throw new RestoreUnreconciledError(undefined, { reads: true });
    }
  };
};
