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

// Where the database stood tells which was asked first whatever the clocks of the instances asked;
// an entry standing for another says where it stood as that one was made.
const isBefore = (a: ForgetLedgerEntry, b: ForgetLedgerEntry): boolean => {
  const [one, other] = [a, b].map(({ appliedAgain, reached }) =>
    appliedAgain === undefined ? reached : undefined,
  );
  const stood =
    one === undefined || other === undefined
      ? 0
      : one.generation - other.generation || one.position - other.position;
  return stood === 0 ? askedAt(a) < askedAt(b) : stood < 0;
};

// Of a person's entries, the forgettings the ledger read committed that were asked for before the
// one given, earliest first. An intention lands as it is asked, so none lands out of turn.
export const askedBefore: AskedBeforeFunction = (entries, entry) =>
  entries
    .filter(
      (one) => forgets(one) && appliedEntryOf(one).committed !== false && isBefore(one, entry),
    )
    .sort((a, b) => Number(isBefore(b, a)) - Number(isBefore(a, b)));
