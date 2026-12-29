import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import type { LandedForgetLedgerEntry, LedgerRestriction } from "./forget-ledger.ts";

// Every field a ledger hands out, optional ones included: a field the contract gains fails to
// compile here until it is listed, so no field this code writes is ever read as newer code's.
const FIELDS: { readonly [Field in keyof LandedForgetLedgerEntry]-?: true } = {
  personId: true,
  categories: true,
  eventId: true,
  forgottenAt: true,
  reason: true,
  fingerprints: true,
  restriction: true,
  actor: true,
  redaction: true,
  disclosure: true,
  committed: true,
  reached: true,
  appliedAgain: true,
  endedMoves: true,
  origins: true,
  waitsForLift: true,
  outcome: true,
  landed: true,
};

const RESTRICTION_TYPES: { readonly [Type in LedgerRestriction["type"]]: true } = {
  [PROCESSING_RESTRICTED_EVENT]: true,
  [PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT]: true,
  [PROCESSING_RESTRICTION_LIFTED_EVENT]: true,
};

/**
 * What of a forget ledger's entry only a newer version of Bounda knows.
 */
export interface LedgerEntryAhead {
  /**
   * The field this version does not know, or `restriction.type` for a change of restrictions of a
   * type it does not know.
   */
  readonly field: string;
  /**
   * That type, for `restriction.type`; `null` for any other field.
   */
  readonly type: string | null;
}

export interface LedgerEntryAheadOfFunction {
  (entry: object): LedgerEntryAhead | null;
}

const known = (names: object, name: string): boolean => Object.hasOwn(names, name);

/**
 * What of an entry, as a forget ledger hands it out, only a newer version of Bounda knows: a field
 * this version does not know, as a kind of entry added since, or a change of restrictions of a type
 * it does not know; `null` for an entry it reads whole. Only the entry's own fields and its
 * `restriction.type` count, a field left `undefined` as absent. Such an entry is never applied as
 * another kind: read as a forgetting, it would forget the person as a whole.
 */
export const ledgerEntryAheadOf: LedgerEntryAheadOfFunction = (entry) => {
  const field = Object.keys(entry).find(
    (name) => !known(FIELDS, name) && Reflect.get(entry, name) !== undefined,
  );
  if (field !== undefined) return { field, type: null };
  const restriction: unknown = Reflect.get(entry, "restriction");
  const type: unknown =
    typeof restriction === "object" && restriction !== null
      ? Reflect.get(restriction, "type")
      : undefined;
  return typeof type === "string" && !known(RESTRICTION_TYPES, type)
    ? { field: "restriction.type", type }
    : null;
};
