import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { currentPort } from "../recipients/build.ts";
import { appliedEntryOf, createApplicationRecords } from "./applied-record.ts";
import { logForgotten } from "./forget.ts";
import { commitsAfterLifts, type ForgetIntentions } from "./intention.ts";
import { heldEntry } from "./ledger-prune.ts";
import { type ReadLedger, reconciledReadsOf } from "./reconciled-reads.ts";
import {
  type AppliedEntryKind,
  type ApplyEntryAgainArgs,
  applyEntryAgain,
  type ForgetAgainArgs,
  type ForgetAgainEntry,
  forgetAgain,
} from "./reconciliation.ts";
import { isWithdrawal, withdrawn, withdrawnAmong } from "./redaction-withdrawal.ts";
import { checkPersonId } from "./transact.ts";

/**
 * What applying a forget ledger's entry again did, in the order the entries were given.
 */
export interface AppliedAgain {
  readonly personId: string;
  /**
   * The id the database holds what the entry records under: for an entry that stands for another,
   * as its `appliedAgain` names it, that entry's.
   */
  readonly eventId: string;
  /**
   * What the entry records: a forgetting, a change of restrictions, a redaction or a disclosure.
   */
  readonly kind: AppliedEntryKind;
  /**
   * `applied` when it was applied again now, which the forget ledger the configuration names then
   * holds a record of, made now. `held` when the database holds it already.
   * `reconciled` when the forget ledger the configuration names holds it where the reconciliation
   * reads it, which applies it, and counts the restore its loss tells; so too a redaction it
   * cannot apply whole while an instance of the previous code, which reads an event it names in an
   * older shape, runs beside this one: the record made now waits there until that instance stops,
   * and is applied then as the event is written in its current shape; one with a target this code
   * can never apply, whose other targets it applied, kept there until code that can apply it runs
   * or that target's event holds nothing of the person's, as the reconciliation logs and
   * `status().forgetLedger.blocked` counts; and a redaction that names an event's fields in a
   * schema version only newer code reads, which waits there for that code. `inapplicable` when
   * nothing of it applies to the database as it stands, as the reconciliation decides it: the
   * person holds no key the forgetting covers and names, or the retention would not forget them
   * now; the ledger never read the commit of the lift of restrictions, or of its announcement; no
   * field the redaction names holds a value the person's keys open, or the redaction was refused
   * when it was asked; the disclosure's category was forgotten since.
   */
  readonly outcome: "applied" | "held" | "reconciled" | "inapplicable";
}

export interface ApplyAgainOptions {
  /**
   * Who applies them again, named in the metadata of each event appended and in its log line, as
   * `as` names who acts: `applyAgain` lives on the app, not on a client. An event of a change of
   * restrictions names instead who asked for it, when its entry names them.
   */
  readonly actor?: string;
}

export interface ApplyEntriesAgainArgs
  extends Omit<ApplyEntryAgainArgs, "entry" | "record" | "actor" | "storage"> {
  readonly storage: ApplyEntryAgainArgs["storage"] & Pick<Storage, "checkpointStore">;
  // The ledger the configuration names, `null` without one.
  readonly ledger: (ReadLedger & Pick<ForgetLedger, "append" | "read">) | null;
  // The stores the configuration names before it, opened, where a withdrawal may be kept too.
  readonly formers: () => Promise<readonly Pick<ForgetLedger, "read">[]>;
  readonly entries: readonly ForgetLedgerEntry[];
  readonly actor: string | undefined;
  // Told each person forgotten again.
  readonly forgotten: (personId: string) => void;
  // Told what each entry did, once it did it.
  readonly each?: (entry: ForgetLedgerEntry, applied: AppliedAgain) => void;
}

export interface ApplyEntriesAgainFunction {
  (args: ApplyEntriesAgainArgs): Promise<readonly AppliedAgain[]>;
}

const kindOf = (entry: ForgetLedgerEntry): AppliedEntryKind => {
  if (entry.redaction !== undefined) return "redaction";
  if (entry.restriction !== undefined) return "restriction";
  if (entry.disclosure !== undefined) return "disclosure";
  return "forgetting";
};

// Each entry in turn, as the reconciliation applies it, its application recorded in the ledger
// first once found due. One the ledger holds where the reconciliation reads it is left to the
// reconciliation: what it applies of an entry the database lost tells it a restore.
export const applyEntriesAgain: ApplyEntriesAgainFunction = async ({
  ledger,
  formers,
  entries,
  actor,
  forgotten,
  each,
  ...applying
}) => {
  for (const { personId } of entries) checkPersonId(personId, "applyAgain");
  const { storage, intentions, redactions, ids, clock, logger } = applying;
  const records = createApplicationRecords({ intentions, ledger, ids, clock, logger });
  // In the order given, whatever order they are applied in.
  const done: AppliedAgain[] = [];
  // Whether the reconciliation reads it, or a record of its application, in the ledger.
  const reads =
    ledger === null
      ? null
      : await reconciledReadsOf({ ledger, checkpoints: storage.checkpointStore });
  // A list may hold a refused redaction's intention with its withdrawal, from a store the ledger
  // moved away from.
  const listedWithdrawn = withdrawnAmong(entries);
  let formersOpened: Promise<readonly Pick<ForgetLedger, "read">[]> | undefined;
  const withdrawnInStores = async (entry: ForgetLedgerEntry): Promise<boolean> => {
    if (ledger !== null && (await withdrawn(ledger, entry))) return true;
    formersOpened ??= formers();
    for (const former of await formersOpened) if (await withdrawn(former, entry)) return true;
    return false;
  };
  // The restrictions `commitsAfterLifts` names after the rest, as the reconciliation commits them:
  // each calls off the lifts announced it finds standing on its ground, so one listed after it
  // would stand.
  const ordered = [...entries.entries()].sort(
    ([, a], [, b]) => Number(commitsAfterLifts(a)) - Number(commitsAfterLifts(b)),
  );
  for (const [index, listed] of ordered) {
    const entry = appliedEntryOf(listed);
    const of = { personId: entry.personId, eventId: entry.eventId, kind: kindOf(entry) };
    const told = (applied: AppliedAgain): void => {
      done[index] = applied;
      each?.(entry, applied);
    };
    if (await heldEntry(storage, entry, currentPort(applying.recipients))) {
      told({ ...of, outcome: "held" });
      continue;
    }
    // Refused when it was asked: nothing applies it, the reconciliation no more than this.
    if (isWithdrawal(entry) || listedWithdrawn(entry) || (await withdrawnInStores(entry))) {
      told({ ...of, outcome: "inapplicable" });
      continue;
    }
    if (reads !== null && (await reads.reads(entry))) {
      told({ ...of, outcome: "reconciled" });
      continue;
    }
    // Its record names it read committed only as the ledger read it, whatever the record rebuilds.
    const recording: ForgetIntentions =
      entry.committed === false
        ? {
            ...records.intentions,
            record: (made) =>
              records.intentions.record(
                made.eventId === entry.eventId ? { ...made, committed: false } : made,
              ),
          }
        : records.intentions;
    const kind = await applyEntryAgain({
      ...applying,
      intentions: recording,
      redactions: redactions === undefined ? undefined : { ...redactions, intentions: recording },
      ledger,
      entry,
      record: true,
      actor,
    });
    const left = (kind !== null && typeof kind === "object") || kind === "blocked";
    await records.settle(kind !== null && !left);
    if (kind === "forgetting") forgotten(entry.personId);
    // Recorded first in the ledger in force, which every app that redacts keeps.
    if (left) {
      told({ ...of, outcome: "reconciled" });
      continue;
    }
    told(kind === null ? { ...of, outcome: "inapplicable" } : { ...of, kind, outcome: "applied" });
  }
  return done;
};

export interface ForgetEntriesAgainArgs
  extends Omit<ForgetAgainArgs, "entry" | "record" | "actor" | "intentions"> {
  // The ledger the configuration names, `null` without one.
  readonly ledger: Pick<ForgetLedger, "append"> | null;
  // Strict, as `ApplicationRecords` takes them.
  readonly intentions: ApplyEntryAgainArgs["intentions"];
  readonly logger: ApplyEntryAgainArgs["logger"];
  readonly entries: readonly ForgetAgainEntry[];
  readonly actor: string | undefined;
  // Told each person forgotten again.
  readonly forgotten: (personId: string) => void;
}

export interface ForgetEntriesAgainFunction {
  (args: ForgetEntriesAgainArgs): Promise<readonly string[]>;
}

// Each forgetting in turn, as `forgetAgain` commits it from elsewhere than the ledger, a whole
// entry's application recorded first; resolves to the persons forgotten, in order.
export const forgetEntriesAgain: ForgetEntriesAgainFunction = async ({
  ledger,
  intentions,
  logger,
  entries,
  actor,
  forgotten,
  ...forgetting
}) => {
  const { ids, clock } = forgetting;
  const records = createApplicationRecords({ intentions, ledger, ids, clock, logger });
  const done: string[] = [];
  for (const entry of entries) {
    const again = await forgetAgain({
      ...forgetting,
      intentions: records.intentions,
      entry,
      record: true,
      actor,
    });
    await records.settle(again !== null);
    if (again === null) continue;
    logForgotten(logger, again);
    forgotten(entry.personId);
    done.push(entry.personId);
  }
  return done;
};
