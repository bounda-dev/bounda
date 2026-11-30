import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerLanding,
  ForgetLedgerPosition,
  LandedForgetLedgerEntry,
} from "../../adapter/storage/forget-ledger.ts";
import { landedCursorOf } from "./landing.ts";
import {
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_PAGE,
  FORGET_LEDGER_REREAD_MS,
  landedReadFrom,
} from "./reconciliation.ts";

export type ReadLedger = Pick<
  ForgetLedger,
  "read" | "readLanded" | "readMark" | "visibilityDelayMs"
>;

// What the reconciliation of a database reads of the ledger its configuration names, from where
// its cursors say.
export interface ReconciledReads {
  // Whether it reads the entry there, as `appliedEntryOf` gives it: the ledger holds the entry's
  // event, or a record of a hand application of it, where it reads.
  reads(entry: ForgetLedgerEntry): Promise<boolean>;
  // The time before which it reads nothing there, `undefined` when it reads by landing, which
  // reaches an entry of any time.
  readonly before: string | undefined;
}

export interface ReadFromOfFunction {
  (cursor: number): string;
}

// From when a reconciliation of a database whose cursor is `cursor` reads a ledger without
// `readLanded`: before 1970 for one that read nothing yet.
export const readFromOf: ReadFromOfFunction = (cursor) =>
  new Date(cursor - FORGET_LEDGER_REREAD_MS).toISOString();

export interface LandedSinceFunction {
  (
    ledger: Required<Pick<ForgetLedger, "readLanded">>,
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

export interface HoldsFunction {
  (
    ledger: Pick<ForgetLedger, "read">,
    entry: ForgetLedgerEntry,
    pageSize?: number,
  ): Promise<boolean>;
}

// Whether the ledger holds an entry at the time and of the id of `entry`.
export const holds: HoldsFunction = async (
  ledger,
  { forgottenAt, eventId },
  pageSize = FORGET_LEDGER_PAGE,
) => {
  let after: ForgetLedgerPosition = { forgottenAt, eventId: "" };
  for (;;) {
    const page = await ledger.read({ after, limit: pageSize });
    for (const entry of page) {
      if (entry.forgottenAt !== forgottenAt) return false;
      if (entry.eventId === eventId) return true;
    }
    if (page.length < pageSize) return false;
    after = page.at(-1) ?? after;
  }
};

export interface RecordedFromFunction {
  (
    ledger: Pick<ForgetLedger, "read">,
    readFrom: string,
    pageSize?: number,
  ): Promise<ReadonlySet<string>>;
}

// The ids of the entries the records of hand applications at or after `readFrom` name: what the
// reconciliation applies from them, whatever the entries' own times.
export const recordedFrom: RecordedFromFunction = async (
  ledger,
  readFrom,
  pageSize = FORGET_LEDGER_PAGE,
) => {
  const ids = new Set<string>();
  let after: ForgetLedgerPosition = { forgottenAt: readFrom, eventId: "" };
  for (;;) {
    const page = await ledger.read({ after, limit: pageSize });
    for (const { appliedAgain } of page) {
      if (appliedAgain !== undefined) ids.add(appliedAgain.eventId);
    }
    if (page.length < pageSize) return ids;
    after = page.at(-1) ?? after;
  }
};

export interface ReadsByTimeFunction {
  (ledger: Pick<ForgetLedger, "read">, before: string, pageSize?: number): ReconciledReads;
}

// What a reconciliation reads of a ledger without `readLanded`, from `before` on.
export const readsByTime: ReadsByTimeFunction = (ledger, before, pageSize = FORGET_LEDGER_PAGE) => {
  let recorded: Promise<ReadonlySet<string>> | undefined;
  return {
    reads: async (entry) => {
      if (entry.forgottenAt >= before && (await holds(ledger, entry, pageSize))) return true;
      recorded ??= recordedFrom(ledger, before, pageSize);
      return (await recorded).has(entry.eventId);
    },
    before,
  };
};

export interface ReconciledReadsOfArgs {
  // The ledger the configuration names.
  readonly ledger: ReadLedger;
  // `null` for a database without Bounda's tables, which has read nothing.
  readonly checkpoints: Pick<CheckpointStore, "get"> | null;
  readonly pageSize?: number;
}

export interface ReconciledReadsOfFunction {
  (args: ReconciledReadsOfArgs): Promise<ReconciledReads>;
}

// By landing, whether the event, or a record of its application, landed past the database's
// landed cursor: what a database has yet to read is what landed since it last read, walked a page
// at a time for each entry asked, so nothing held grows with the ledger. By time, from a while
// before its cursor.
export const reconciledReadsOf: ReconciledReadsOfFunction = async ({
  ledger,
  checkpoints,
  pageSize = FORGET_LEDGER_PAGE,
}) => {
  const { readLanded } = ledger;
  if (readLanded !== undefined) {
    const cursor = await landedCursorOf(ledger, checkpoints);
    const landed = { readLanded: readLanded.bind(ledger) };
    const from = landedReadFrom(cursor, ledger);
    return {
      reads: async ({ eventId }) => {
        for await (const page of landedSince(landed, from, pageSize)) {
          if (
            page.some(
              (entry) => entry.eventId === eventId || entry.appliedAgain?.eventId === eventId,
            )
          ) {
            return true;
          }
        }
        return false;
      },
      before: undefined,
    };
  }
  const cursor = checkpoints === null ? 0 : await checkpoints.get(FORGET_LEDGER_CURSOR);
  return readsByTime(ledger, readFromOf(cursor), pageSize);
};

export interface FormerReadsOfFunction {
  (args: ReconciledReadsOfArgs): Promise<ReconciledReads>;
}

// What the reconciliation of a database reads of a store its configuration names among
// `formerForgetLedgers`: by landing, past the row it keeps of where it read that store; the whole
// store without `readLanded`.
export const formerReadsOf: FormerReadsOfFunction = async (args) =>
  args.ledger.readLanded === undefined
    ? { reads: async () => true, before: undefined }
    : reconciledReadsOf(args);

export interface EitherReadsFunction {
  (named: ReconciledReads, former: ReconciledReads): ReconciledReads;
}

// What it reads of an entry in either: the ledger it names, or the former store that holds it.
export const eitherReads: EitherReadsFunction = (named, former) => ({
  reads: async (entry) => (await named.reads(entry)) || former.reads(entry),
  before: named.before,
});
