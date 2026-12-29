import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerPosition,
} from "../../adapter/storage/forget-ledger.ts";
import { appliedEntryOf } from "./applied-record.ts";

// How many entries a read of one person's asks of the ledger at once.
export const PERSON_PAGE = 1_000;

export interface EntriesOfPersonFunction {
  (store: Pick<ForgetLedger, "read">, personId: string): Promise<readonly ForgetLedgerEntry[]>;
}

// Every entry of the person the store holds, in the ledger's order, though it hands out others'.
export const entriesOfPerson: EntriesOfPersonFunction = async (store, personId) => {
  const entries: ForgetLedgerEntry[] = [];
  for (let after: ForgetLedgerPosition | undefined; ; ) {
    const page = await store.read({
      ...(after === undefined ? {} : { after }),
      personId,
      limit: PERSON_PAGE,
    });
    entries.push(...page.filter((entry) => entry.personId === personId));
    const last = page[PERSON_PAGE - 1];
    if (last === undefined) return entries;
    after = { forgottenAt: last.forgottenAt, eventId: last.eventId };
  }
};

export interface ForgetsFunction {
  (entry: ForgetLedgerEntry): boolean;
}

// Whether the entry records a forgetting, and no other thing a ledger keeps of a person.
export const forgets: ForgetsFunction = ({ restriction, redaction, disclosure }) =>
  restriction === undefined && redaction === undefined && disclosure === undefined;

export interface AskedBeforeFunction {
  (entries: readonly ForgetLedgerEntry[], entry: ForgetLedgerEntry): readonly ForgetLedgerEntry[];
}

// Of a person's entries, the forgettings asked for before the one given, earliest first: by when
// each was asked for first, whatever the time of a copy carried or a record of a hand application.
export const askedBefore: AskedBeforeFunction = (entries, entry) => {
  const askedAt = (one: ForgetLedgerEntry): number => Date.parse(appliedEntryOf(one).forgottenAt);
  const at = askedAt(entry);
  return entries
    .filter((one) => forgets(one) && askedAt(one) < at)
    .sort((a, b) => askedAt(a) - askedAt(b));
};
