import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import {
  byCodeUnit,
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerPosition,
} from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { blockedIntentionOf } from "./redaction-parts.ts";
import { waitingIntentionOf } from "./redaction-waits.ts";

const WITHDRAWN = ":refused";
const REFUSED_ROW = "redaction-refused:";
// The entries read at a time while looking for a withdrawal: those the ledger orders before it at
// its time, after its intention's id, are few.
const WITHDRAWAL_PAGE = 16;

export interface WithdrawalOfFunction {
  (intention: Pick<ForgetLedgerEntry, "personId" | "eventId" | "forgottenAt">): ForgetLedgerEntry;
}

// When the withdrawal of an intention at `forgottenAt` is: later than it, so a prune by time, and a
// store that expires each entry by its time, never let the withdrawal go first. A time that is
// none, of an entry the runtime never wrote, is kept as it is.
const withdrawalAt = (forgottenAt: string): string => {
  const at = Date.parse(forgottenAt);
  return Number.isFinite(at) ? new Date(at + 1).toISOString() : forgottenAt;
};

// The entry that withdraws an intention, of a redaction its transaction refused or of a change of
// restrictions given up: a redaction of no event, after the intention in the ledger's order, under
// an id derived from the intention's.
export const withdrawalOf: WithdrawalOfFunction = ({ personId, eventId, forgottenAt }) => ({
  personId,
  categories: null,
  eventId: `${eventId}${WITHDRAWN}`,
  forgottenAt: withdrawalAt(forgottenAt),
  reason: "requested",
  redaction: { events: [] },
});

export interface RefusalRowOfFunction {
  (intentionId: string): string;
}

// The checkpoint a strict transaction commits for the intention it refused, of a redaction or of a
// change of restrictions, in place of its event, at the intention's time: a transaction that takes
// the intention after it, as a reconciliation's, finds it and applies nothing, since transactions
// run one at a time.
export const refusalRowOf: RefusalRowOfFunction = (intentionId) => `${REFUSED_ROW}${intentionId}`;

export interface EntryHeldFunction {
  (
    ledger: Pick<ForgetLedger, "read">,
    entry: Pick<ForgetLedgerEntry, "eventId" | "forgottenAt">,
  ): Promise<ForgetLedgerEntry | null>;
}

// The entry `eventId` the ledger holds at `forgottenAt`, `null` when it holds none.
export const entryHeld: EntryHeldFunction = async (ledger, { eventId, forgottenAt }) => {
  let after: ForgetLedgerPosition = { forgottenAt, eventId: "" };
  for (;;) {
    const page = await ledger.read({ after, limit: WITHDRAWAL_PAGE });
    for (const next of page) {
      if (next.forgottenAt !== forgottenAt || byCodeUnit(next.eventId, eventId) > 0) return null;
      if (next.eventId === eventId) return next;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < WITHDRAWAL_PAGE) return null;
    after = { forgottenAt: last.forgottenAt, eventId: last.eventId };
  }
};

export interface TidyRedactionRowsArgs {
  readonly checkpoints: Pick<CheckpointStore, "list" | "remove">;
  // The ledger in force, `null` without one.
  readonly inForce: Pick<ForgetLedger, "read"> | null;
  // The stores the configuration names before it, opened, `undefined` for none; a failure to open
  // one keeps every row.
  readonly formers:
    | (() => Promise<{
        readonly ledgers: readonly { readonly ledger: Pick<ForgetLedger, "read"> }[];
        readonly failure: object | null;
      }>)
    | undefined;
  readonly logger: Pick<Logger, "error">;
}

export interface TidyRedactionRowsFunction {
  (args: TidyRedactionRowsArgs): Promise<number>;
}

// The intention a row is kept for: a refused one's, of a redaction or of a change of restrictions,
// or a redaction's applied in part, whose row holds its time, or one that waits, whose row names
// it; `null` for any other row, or one whose time is none, which the runtime never wrote.
const intentionOfRow = ({
  subscriber,
  position,
}: Checkpoint): Pick<ForgetLedgerEntry, "eventId" | "forgottenAt"> | null => {
  const waiting = waitingIntentionOf(subscriber);
  if (waiting !== null) return waiting;
  const eventId = subscriber.startsWith(REFUSED_ROW)
    ? subscriber.slice(REFUSED_ROW.length)
    : blockedIntentionOf(subscriber);
  const at = new Date(position);
  return eventId === null || Number.isNaN(at.getTime())
    ? null
    : { eventId, forgottenAt: at.toISOString() };
};

// Removes the rows kept for an intention no ledger the database reads holds any more, pruned or
// expired, which nothing applies then, and resolves to how many: a refused one's, of a redaction or
// of a change of restrictions, and a redaction's applied in part or that waits.
export const tidyRedactionRows: TidyRedactionRowsFunction = async ({
  checkpoints,
  inForce,
  formers,
  logger,
}) => {
  let removed = 0;
  try {
    const opened = (await formers?.()) ?? { ledgers: [], failure: null };
    if (opened.failure !== null) return 0;
    const ledgers = [
      ...(inForce === null ? [] : [inForce]),
      ...opened.ledgers.map(({ ledger }) => ledger),
    ];
    for (const row of await checkpoints.list()) {
      const intention = intentionOfRow(row);
      if (intention === null) continue;
      let held = false;
      for (const ledger of ledgers) held ||= (await entryHeld(ledger, intention)) !== null;
      if (held) continue;
      await checkpoints.remove(row.subscriber);
      removed += 1;
    }
  } catch (error) {
    logger.error("rows of redactions could not be tidied", { error });
  }
  return removed;
};

export interface IsWithdrawalFunction {
  (entry: ForgetLedgerEntry): boolean;
}

// No redaction is asked for no event, and no id the app gives ends as a withdrawal's: an entry
// under such an id that names none withdraws another.
export const isWithdrawal: IsWithdrawalFunction = (entry) =>
  entry.eventId.endsWith(WITHDRAWN) && entry.redaction?.events.length === 0;

// The intention of a redaction, or of a change of restrictions: the entries a withdrawal withdraws.
const withdrawable = (entry: ForgetLedgerEntry): boolean =>
  (entry.redaction !== undefined || entry.restriction !== undefined) &&
  entry.committed === false &&
  !isWithdrawal(entry);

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
        `The id generator gave "${id}", which ends with "${WITHDRAWN}", as the forget ledger names the withdrawal of a redaction refused or of a change of restrictions given up: give ids that never end with it`,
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
  return (entry) => {
    const { personId, eventId, forgottenAt } = withdrawalOf(entry);
    return withdrawable(entry) && withdrawals.has(positionOf(personId, eventId, forgottenAt));
  };
};

export interface WithdrawnFunction {
  (ledger: Pick<ForgetLedger, "read">, entry: ForgetLedgerEntry): Promise<boolean>;
}

// Whether the ledger holds the withdrawal of the entry, an intention nothing applies then: a
// redaction's refusal was told once the ledger took it.
export const withdrawn: WithdrawnFunction = async (ledger, entry) => {
  if (!withdrawable(entry)) return false;
  const { eventId, forgottenAt } = withdrawalOf(entry);
  // The intention's id sorts before its withdrawal's, which it begins.
  let after: ForgetLedgerPosition = { forgottenAt, eventId: entry.eventId };
  for (;;) {
    const page = await ledger.read({ after, limit: WITHDRAWAL_PAGE });
    for (const next of page) {
      if (next.forgottenAt !== forgottenAt || byCodeUnit(next.eventId, eventId) > 0) return false;
      if (next.eventId === eventId) return next.personId === entry.personId && isWithdrawal(next);
    }
    const last = page.at(-1);
    if (last === undefined || page.length < WITHDRAWAL_PAGE) return false;
    after = { forgottenAt: last.forgottenAt, eventId: last.eventId };
  }
};
