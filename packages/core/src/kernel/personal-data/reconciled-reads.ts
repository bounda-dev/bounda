import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerLanding,
  LandedForgetLedgerEntry,
} from "../../adapter/storage/forget-ledger.ts";
import { appliedEntryOf } from "./applied-record.ts";
import { landedCursorOf } from "./landing.ts";
import { FORGET_LEDGER_PAGE, landedReadFrom } from "./reconciliation.ts";
import { commitsAgain } from "./restriction.ts";

export type ReadLedger = Pick<ForgetLedger, "readLanded" | "readMark">;

// What the reconciliation of a database reads of the ledger its configuration names, from where
// its cursors say.
export interface ReconciledReads {
  // Whether it reads the entry there, as `appliedEntryOf` gives it: the ledger holds the entry's
  // event, or a record of a hand application of it, where it reads, and the reconciliation applies
  // it from there.
  reads(entry: ForgetLedgerEntry): Promise<boolean>;
}

export interface LandedSinceFunction {
  (
    ledger: Pick<ForgetLedger, "readLanded">,
    from: ForgetLedgerLanding | undefined,
    pageSize?: number,
  ): AsyncGenerator<readonly LandedForgetLedgerEntry[]>;
}

// The pages of the entries landed past `from`, in the order they landed.
export const landedSince: LandedSinceFunction = async function* (
  ledger,
  from,
  pageSize = FORGET_LEDGER_PAGE,
) {
  let after = from;
  for (;;) {
    const page = await ledger.readLanded({
      ...(after === undefined ? {} : { after }),
      limit: pageSize,
    });
    yield page;
    const last = page.at(-1);
    if (page.length < pageSize || last === undefined) return;
    after = { landed: last.landed, eventId: last.eventId };
  }
};

export interface ReconciledReadsOfArgs {
  // The ledger the configuration names, or a store it names among `formerForgetLedgers`.
  readonly ledger: ReadLedger;
  // `null` for a database without Bounda's tables, which has read nothing.
  readonly checkpoints: Pick<CheckpointStore, "get"> | null;
  readonly pageSize?: number;
}

export interface ReconciledReadsOfFunction {
  (args: ReconciledReadsOfArgs): Promise<ReconciledReads>;
}

// Whether the reconciliation applies an entry it reads, as `appliedEntryOf` gives it: never a lift,
// nor its announcement, the ledger did not read committed.
const appliesThere = (read: ForgetLedgerEntry): boolean => {
  const { restriction, ...entry } = appliedEntryOf(read);
  return restriction === undefined || commitsAgain({ ...entry, restriction });
};

// Whether the event, or a record of its application, landed past the database's landed cursor of
// that store: what a database has yet to read is what landed since it last read, walked a page at
// a time for each entry asked, so nothing held grows with the ledger.
export const reconciledReadsOf: ReconciledReadsOfFunction = async ({
  ledger,
  checkpoints,
  pageSize = FORGET_LEDGER_PAGE,
}) => {
  const cursor = await landedCursorOf(ledger, checkpoints);
  const landed = { readLanded: ledger.readLanded.bind(ledger) };
  const from = landedReadFrom(cursor);
  return {
    reads: async ({ eventId }) => {
      for await (const page of landedSince(landed, from, pageSize)) {
        if (
          page.some(
            (entry) =>
              (entry.eventId === eventId || entry.appliedAgain?.eventId === eventId) &&
              appliesThere(entry),
          )
        ) {
          return true;
        }
      }
      return false;
    },
  };
};

export interface EitherReadsFunction {
  (named: ReconciledReads, former: ReconciledReads): ReconciledReads;
}

// What it reads of an entry in either: the ledger it names, or the former store that holds it.
export const eitherReads: EitherReadsFunction = (named, former) => ({
  reads: async (entry) => (await named.reads(entry)) || former.reads(entry),
});
