import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { appliedEntryOf, createApplicationRecords } from "./applied-record.ts";
import { logForgotten } from "./forget.ts";
import { heldEntry, holds, readFromOf, recordedFrom } from "./ledger-prune.ts";
import {
  type AppliedEntryKind,
  type ApplyEntryAgainArgs,
  applyEntryAgain,
  FORGET_LEDGER_CURSOR,
  type ForgetAgainArgs,
  type ForgetAgainEntry,
  forgetAgain,
} from "./reconciliation.ts";
import { checkPersonId } from "./transact.ts";

/**
 * What applying a forget ledger's entry again did, in the order the entries were given.
 */
export interface AppliedAgain {
  readonly personId: string;
  /**
   * The id the database holds what the entry records under: for an entry that records another
   * applied again by hand, that entry's.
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
   * reads it, which applies it, and counts the restore its loss tells. `inapplicable` when nothing
   * of it applies to the database as it stands, as the reconciliation decides it: the person holds
   * no key the forgetting covers and names, or the retention would not forget them now; a later
   * change of the person's restrictions is held, or the restrictions held are already what it left;
   * no field the redaction names holds a value the person's keys open; the disclosure's category
   * was forgotten since.
   */
  readonly outcome: "applied" | "held" | "reconciled" | "inapplicable";
}

export interface ApplyAgainOptions {
  /**
   * Who applies them again, named in the metadata of each event appended and in its log line, as
   * `as` names who acts: `applyAgain` lives on the app, not on a client.
   */
  readonly actor?: string;
}

export interface ApplyEntriesAgainArgs
  extends Omit<ApplyEntryAgainArgs, "entry" | "record" | "actor" | "storage"> {
  readonly storage: ApplyEntryAgainArgs["storage"] & Pick<Storage, "checkpointStore">;
  // The ledger the configuration names, `null` without one.
  readonly ledger: Pick<ForgetLedger, "read" | "append"> | null;
  readonly entries: readonly ForgetLedgerEntry[];
  readonly actor: string | undefined;
  // Told each person forgotten again.
  readonly forgotten: (personId: string) => void;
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
  entries,
  actor,
  forgotten,
  ...applying
}) => {
  for (const { personId } of entries) checkPersonId(personId, "applyAgain");
  const { storage, intentions, redactions, ids, clock, logger } = applying;
  const records = createApplicationRecords({ intentions, ledger, ids, clock, logger });
  const done: AppliedAgain[] = [];
  // Whether the reconciliation reads it, or a record of its application, in the ledger.
  let recorded: { readonly readFrom: string; readonly ids: ReadonlySet<string> } | undefined;
  const reconciled = async (listed: ForgetLedgerEntry, eventId: string): Promise<boolean> => {
    if (ledger === null) return false;
    const readFrom = readFromOf(await storage.checkpointStore.get(FORGET_LEDGER_CURSOR));
    if (listed.forgottenAt >= readFrom && (await holds(ledger, listed))) return true;
    if (recorded?.readFrom !== readFrom) {
      recorded = { readFrom, ids: await recordedFrom(ledger, readFrom) };
    }
    return recorded.ids.has(eventId);
  };
  for (const listed of entries) {
    const entry = appliedEntryOf(listed);
    const of = { personId: entry.personId, eventId: entry.eventId, kind: kindOf(entry) };
    if (await heldEntry(storage, entry)) {
      done.push({ ...of, outcome: "held" });
      continue;
    }
    if (await reconciled(listed, entry.eventId)) {
      done.push({ ...of, outcome: "reconciled" });
      continue;
    }
    const applied = await applyEntryAgain({
      ...applying,
      intentions: records.intentions,
      redactions:
        redactions === undefined ? undefined : { ...redactions, intentions: records.intentions },
      entry,
      record: true,
      actor,
    });
    await records.settle(applied !== null);
    if (applied === "forgetting") forgotten(entry.personId);
    done.push(
      applied === null
        ? { ...of, outcome: "inapplicable" }
        : { ...of, kind: applied, outcome: "applied" },
    );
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
