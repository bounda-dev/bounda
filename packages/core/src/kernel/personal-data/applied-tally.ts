import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { AppliedAgainCounts } from "../../modules/audit.ts";
import type { AppliedEntryKind } from "./reconciliation.ts";

const COUNTED: Readonly<Record<AppliedEntryKind, keyof AppliedAgainCounts>> = {
  forgetting: "forgettings",
  restriction: "restrictions",
  redaction: "redactions",
  disclosure: "disclosures",
};

// What a reconciliation or a hand application applied of a forget ledger, for its access record.
export interface AppliedTally {
  readonly counts: AppliedAgainCounts;
  // Of those, the intentions whose commit had never happened.
  readonly intended: number;
  readonly persons: ReadonlySet<string>;
  readonly add: (entry: ForgetLedgerEntry, kind: AppliedEntryKind) => void;
}

export interface AppliedTallyFunction {
  (): AppliedTally;
}

export const appliedTally: AppliedTallyFunction = () => {
  const counts = { forgettings: 0, restrictions: 0, redactions: 0, disclosures: 0 };
  const persons = new Set<string>();
  let intended = 0;
  return {
    counts,
    persons,
    get intended() {
      return intended;
    },
    add: (entry, kind) => {
      counts[COUNTED[kind]] += 1;
      persons.add(entry.personId);
      if (entry.committed === false) intended += 1;
    },
  };
};
