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

const askedAt = (entry: ForgetLedgerEntry): number => Date.parse(appliedEntryOf(entry).forgottenAt);

// Whether the database had gone further, or been restored since, when `a` was asked than when `b`
// was; an entry standing for another says where it stood as that one was made.
const stoodPast = (a: ForgetLedgerEntry, b: ForgetLedgerEntry): boolean => {
  const [one, other] = [a, b].map(({ appliedAgain, reached }) =>
    appliedAgain === undefined ? reached : undefined,
  );
  if (one === undefined || other === undefined) return false;
  return (one.generation - other.generation || one.position - other.position) > 0;
};

// Of a person's entries, the forgettings and redactions the ledger read committed that were asked
// for before the one given, earliest first. An intention lands as it is asked, so none lands out of
// turn. One is left where it landed when the database stood further by then: the clocks of the
// instances asked run apart.
export const askedBefore: AskedBeforeFunction = (entries, entry) =>
  entries
    .filter(
      (one) =>
        (forgets(one) || one.redaction !== undefined) &&
        appliedEntryOf(one).committed !== false &&
        askedAt(one) < askedAt(entry) &&
        !stoodPast(one, entry),
    )
    .sort((a, b) => askedAt(a) - askedAt(b));
