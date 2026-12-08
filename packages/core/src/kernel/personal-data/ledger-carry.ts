/**
 * The share of `keepFor` past which the forget ledger's reconciliation copies an entry it leaves to
 * apply later under a later time, unless `keepFor` less `reconcileEvery` comes sooner: what
 * `forgetLedgerCarryAge` takes of it.
 */
export const FORGET_LEDGER_CARRY_SHARE: number = 1 / 2;

export interface ForgetLedgerCarryAgeArgs {
  readonly keepForMs: number;
  readonly reconcileEveryMs: number;
}

export interface ForgetLedgerCarryAgeFunction {
  (args: ForgetLedgerCarryAgeArgs): number;
}

/**
 * How old, in milliseconds, the latest entry standing for one the forget ledger's reconciliation
 * leaves to apply later is when a round copies it under a later time: `FORGET_LEDGER_CARRY_SHARE`
 * of `keepForMs`, or `keepForMs` less `reconcileEveryMs` when that is sooner, so the round after
 * copies it before a store that erases each entry `keepForMs` after its time lets it go. Takes the
 * `keepFor` and `reconcileEvery` of `runtime.personalData.forgetLedger` in milliseconds, the first
 * longer than the second, as the configuration requires. A store that erases its entries on its
 * own wakes an app that sleeps by then, as the keeper of `@bounda-dev/cloudflare` does.
 */
export const forgetLedgerCarryAge: ForgetLedgerCarryAgeFunction = ({
  keepForMs,
  reconcileEveryMs,
}) => Math.min(keepForMs * FORGET_LEDGER_CARRY_SHARE, keepForMs - reconcileEveryMs);
