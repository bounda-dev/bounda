import {
  byCodeUnit,
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerPosition,
} from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";

const WITHDRAWN = ":refused";
// The entries read at a time while looking for a withdrawal: those the ledger orders between an
// intention and its own, at its time, are few.
const WITHDRAWAL_PAGE = 16;

export interface WithdrawalOfFunction {
  (intention: Pick<ForgetLedgerEntry, "personId" | "eventId" | "forgottenAt">): ForgetLedgerEntry;
}

// The entry that withdraws the intention of a redaction its transaction refused: a redaction of no
// event, at the intention's time, so the ledger orders it after the intention and prunes the two
// together, under an id derived from the intention's.
export const withdrawalOf: WithdrawalOfFunction = ({ personId, eventId, forgottenAt }) => ({
  personId,
  categories: null,
  eventId: `${eventId}${WITHDRAWN}`,
  forgottenAt,
  reason: "requested",
  redaction: { events: [] },
});

export interface IsWithdrawalFunction {
  (entry: ForgetLedgerEntry): boolean;
}

// No redaction is asked for no event, and no id the app gives ends as a withdrawal's: an entry
// under such an id that names none withdraws another.
export const isWithdrawal: IsWithdrawalFunction = (entry) =>
  entry.eventId.endsWith(WITHDRAWN) && entry.redaction?.events.length === 0;

// A redaction's intention, the only entry a withdrawal withdraws.
const withdrawable = (entry: ForgetLedgerEntry): boolean =>
  entry.redaction !== undefined && entry.committed === false && !isWithdrawal(entry);

export interface WithoutWithdrawalIdsFunction {
  (ids: IdGenerator): IdGenerator;
}

// The app's ids, refused when one ends as a withdrawal's: an entry of the forget ledger under it
// would withdraw another, or read as a withdrawal itself.
export const withoutWithdrawalIds: WithoutWithdrawalIdsFunction = (ids) => ({
  next: () => {
    const id = ids.next();
    if (id.endsWith(WITHDRAWN)) {
      throw new ConfigurationError(
        `The id generator gave "${id}", which ends with "${WITHDRAWN}", as the forget ledger names the withdrawal of a refused redaction: give ids that never end with it`,
      );
    }
    return id;
  },
});

export interface WithdrawnAmongFunction {
  (entries: readonly ForgetLedgerEntry[]): (entry: ForgetLedgerEntry) => boolean;
}

// Whether the entries hold the withdrawal of an entry, as a list applied by hand may hold the two.
export const withdrawnAmong: WithdrawnAmongFunction = (entries) => {
  const positionOf = (personId: string, eventId: string, forgottenAt: string): string =>
    JSON.stringify([personId, eventId, forgottenAt]);
  const withdrawals = new Set(
    entries
      .filter(isWithdrawal)
      .map(({ personId, eventId, forgottenAt }) => positionOf(personId, eventId, forgottenAt)),
  );
  return (entry) =>
    withdrawable(entry) &&
    withdrawals.has(positionOf(entry.personId, withdrawalOf(entry).eventId, entry.forgottenAt));
};

export interface WithdrawnFunction {
  (ledger: Pick<ForgetLedger, "read">, entry: ForgetLedgerEntry): Promise<boolean>;
}

// Whether the ledger holds the withdrawal of the entry, the intention of a redaction its
// transaction refused, which nothing applies: the refusal was told once the ledger took it.
export const withdrawn: WithdrawnFunction = async (ledger, entry) => {
  if (!withdrawable(entry)) return false;
  const { eventId } = withdrawalOf(entry);
  let after: ForgetLedgerPosition = { forgottenAt: entry.forgottenAt, eventId: entry.eventId };
  for (;;) {
    const page = await ledger.read({ after, limit: WITHDRAWAL_PAGE });
    for (const next of page) {
      if (next.forgottenAt !== entry.forgottenAt || byCodeUnit(next.eventId, eventId) > 0) {
        return false;
      }
      if (next.eventId === eventId) return next.personId === entry.personId && isWithdrawal(next);
    }
    const last = page.at(-1);
    if (last === undefined || page.length < WITHDRAWAL_PAGE) return false;
    after = { forgottenAt: last.forgottenAt, eventId: last.eventId };
  }
};
