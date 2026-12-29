import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ForgetLedgerPosition,
} from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { disclosureEntryId } from "../shared/idempotency-key.ts";
import type { ForgetIntentions } from "./intention.ts";

export interface AppliedEntryOfFunction {
  (entry: ForgetLedgerEntry): ForgetLedgerEntry;
}

// What the database holds of an entry: for a record of a hand application, or a copy carried, the
// entry it stands for, under that entry's id and time, committed when `appliedAgain` says the
// ledger read it so, and with the record's `reached` and otherwise its `committed`; any other
// entry is itself. Where an entry sits in the ledger, and whether it tells a restore, stay the
// entry's own.
export const appliedEntryOf: AppliedEntryOfFunction = (entry) => {
  const { appliedAgain, ...record } = entry;
  if (appliedAgain === undefined) return entry;
  const { committed, ...applied } = record;
  return {
    ...applied,
    ...(committed === false && appliedAgain.committed !== true ? { committed } : {}),
    eventId: appliedAgain.eventId,
    forgottenAt: appliedAgain.forgottenAt,
  };
};

export interface ReadCommittedFunction {
  (entry: ForgetLedgerEntry): boolean;
}

// Whether the ledger read committed what the entry records, so the entry holds it as its commit
// made it: the entry itself once the stream copied that commit, and one standing for it only when
// it names it read so. Any other holds it as it was asked, however it committed since: one standing
// for another commits as its record, with the payload as asked.
export const readCommitted: ReadCommittedFunction = ({ appliedAgain, committed }) =>
  appliedAgain === undefined ? committed !== false : appliedAgain.committed === true;

export interface EntryAgainFunction {
  (entry: ForgetLedgerEntry, at: ForgetLedgerPosition): ForgetLedgerEntry;
}

// The entry under the id and time given, naming in `appliedAgain` the entry under which the
// database holds what it records, as `appliedEntryOf` gives it, and whether the ledger read it
// committed, as `readCommitted` says.
export const entryAgain: EntryAgainFunction = (entry, { eventId, forgottenAt }) => {
  const { committed: _, reached: __, ...applied } = appliedEntryOf(entry);
  return {
    ...applied,
    eventId,
    forgottenAt,
    appliedAgain: {
      eventId: applied.eventId,
      forgottenAt: applied.forgottenAt,
      ...(readCommitted(entry) ? { committed: true } : {}),
    },
  };
};

export interface ApplicationRecords {
  // Records, in place of each entry recorded or disclosure made, the record of its application
  // now, naming it.
  readonly intentions: ForgetIntentions;
  // Appends committed what was recorded since the last call, once what it applies committed, but a
  // disclosure's, which stays an intention as every disclosure does; forgets them otherwise. By the
  // id of the entry each record names, where it differs from one to another.
  // Never rejects: a record left an intention still tells a copy taken before it.
  settle(committed: boolean | ((eventId: string) => boolean)): Promise<void>;
}

export interface CreateApplicationRecordsArgs {
  // Strict, so nothing is applied by hand that a copy taken before it could not apply again.
  readonly intentions: ForgetIntentions;
  readonly ledger: Pick<ForgetLedger, "append"> | null;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateApplicationRecordsFunction {
  (args: CreateApplicationRecordsArgs): ApplicationRecords;
}

// An entry applied by hand is applied long after its own time, which a copy restored since may have
// read past already: the record is kept at the application's time instead, so the reconciliation of
// a copy taken before it reads it, and the prune keeps it `keepFor` from then.
export const createApplicationRecords: CreateApplicationRecordsFunction = ({
  intentions,
  ledger,
  ids,
  clock,
  logger,
}) => {
  let recorded: ForgetLedgerEntry[] = [];
  // What is applied by hand is refused with its own message, saying what was held.
  const byHand = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ForgetLedgerUnavailableError) {
        throw new ForgetLedgerUnavailableError(error.cause, "by hand");
      }
      throw error;
    }
  };
  const record = async (entry: ForgetLedgerEntry): Promise<void> => {
    const made = entryAgain(entry, { eventId: ids.next(), forgottenAt: clock.now().toISOString() });
    await byHand(() => intentions.record(made));
    recorded.push(made);
  };
  return {
    intentions: {
      intend: (args) => byHand(() => intentions.intend(args)),
      record,
      asked: (personId) => intentions.asked(personId),
      placing: () => intentions.placing(),
      disclose: async (disclosures, at) => {
        for (const { person, ...disclosure } of disclosures) {
          await record({
            personId: person,
            categories: null,
            eventId: disclosureEntryId({ person, ...disclosure }),
            forgottenAt: at,
            reason: "requested",
            disclosure,
            committed: false,
          });
        }
      },
    },
    settle: async (committed) => {
      const settled = recorded.filter(
        (made) =>
          made.disclosure === undefined &&
          (typeof committed === "boolean" ? committed : committed(appliedEntryOf(made).eventId)),
      );
      recorded = [];
      if (settled.length === 0 || ledger === null) return;
      try {
        await ledger.append(settled);
      } catch (error) {
        logger.warn(
          "forget ledger did not take the record of what was applied again committed; it stays an intention",
          { error },
        );
      }
    },
  };
};
