import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { CallOutcome, ForgetLedgerExpiryAccess } from "../../modules/audit.ts";
import type { RecordAccess } from "./access.ts";

export type ForgetLedgerExpiry = NonNullable<ForgetLedgerExpiryAccess["detail"]>;

export interface ExpiryOfFunction {
  // When each entry is to go, in milliseconds since 1970.
  (expirations: Iterable<number>): ForgetLedgerExpiry;
}

export const expiryOf: ExpiryOfFunction = (expirations) => {
  let entries = 0;
  let from = Number.POSITIVE_INFINITY;
  let until = Number.NEGATIVE_INFINITY;
  for (const at of expirations) {
    entries += 1;
    from = Math.min(from, at);
    until = Math.max(until, at);
  }
  return {
    entries,
    expiresFrom: entries === 0 ? null : new Date(from).toISOString(),
    expiresUntil: entries === 0 ? null : new Date(until).toISOString(),
  };
};

export interface ExpiringLedgerArgs {
  readonly ledger: ForgetLedger;
  readonly keepForMs: number;
  readonly clock: Clock;
  readonly recordAccess: RecordAccess;
}

export interface ExpiringLedgerFunction {
  (args: ExpiringLedgerArgs): ForgetLedger;
}

// A ledger that erases its entries on its own, `keepForMs` after each one's `forgottenAt`, with no
// code running then: each append is recorded as it is made, with when what it wrote goes, as work
// of the runtime that never rejects the append. One already past it is not written.
export const expiringLedger: ExpiringLedgerFunction = ({
  ledger,
  keepForMs,
  clock,
  recordAccess,
}) => {
  const record = (outcome: CallOutcome, error: unknown, entries: readonly ForgetLedgerEntry[]) => {
    const now = clock.now().getTime();
    const detail = expiryOf(
      entries
        .map(({ forgottenAt }) => Date.parse(forgottenAt) + keepForMs)
        .filter((at) => at > now),
    );
    if (detail.entries === 0) return Promise.resolve();
    return recordAccess({
      operation: "expireForgetLedger",
      detail,
      actor: undefined,
      persons: [],
      personCount: 0,
      outcome,
      error,
    }).catch(() => undefined);
  };
  const append: ForgetLedger["append"] = async (entries, options) => {
    try {
      await ledger.append(entries, options);
    } catch (error) {
      await record("failed", error, entries);
      throw error;
    }
    await record("ok", undefined, entries);
  };
  // Every other member is the ledger's own, a ledger of your own's methods included.
  return new Proxy(ledger, {
    get: (target, key) => (key === "append" ? append : Reflect.get(target, key, target)),
  });
};
