export interface ForgetLedgerCarryAgeArgs {
  readonly keepForMs: number;
  readonly reconcileEveryMs: number;
}

export interface ForgetLedgerCarryAgeFunction {
  (args: ForgetLedgerCarryAgeArgs): number;
}

/**
 * The age, in milliseconds, at which the forget ledger's reconciliation copies an entry it leaves
 * to apply later under a later time: half of `keepForMs`, or `keepForMs` less `reconcileEveryMs`
 * when that is sooner, so the round after still finds it before a ledger that erases each entry
 * `keepForMs` after its time lets it go. Pass the `keepFor` and `reconcileEvery` of
 * `runtime.personalData.forgetLedger`. A ledger that erases its entries on its own must wake an app
 * that sleeps once its oldest entry is this old, as the keeper of `@bounda-dev/cloudflare` wakes
 * the tenant's object.
 */
export const forgetLedgerCarryAge: ForgetLedgerCarryAgeFunction = ({
  keepForMs,
  reconcileEveryMs,
}) => Math.min(keepForMs / 2, keepForMs - reconcileEveryMs);
