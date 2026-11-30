import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { ErrorText } from "../../config/types.ts";
import { type Clock, systemClock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CallOutcome, ForgetLedgerExpiryAccess } from "../../modules/audit.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { guardedLogger } from "../shared/guarded-logger.ts";
import { accessLogOf, type RecordAccess } from "./access.ts";

export type ForgetLedgerExpiry = NonNullable<ForgetLedgerExpiryAccess["detail"]>;

export interface ExpiryOfArgs {
  // When each entry is to go, in milliseconds since 1970.
  readonly expirations: Iterable<number>;
  readonly removed: number;
}

export interface ExpiryOfFunction {
  (args: ExpiryOfArgs): ForgetLedgerExpiry;
}

export const expiryOf: ExpiryOfFunction = ({ expirations, removed }) => {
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
    removed,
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
    const detail = expiryOf({
      expirations: entries
        .map(({ forgottenAt }) => Date.parse(forgottenAt) + keepForMs)
        .filter((at) => at > now),
      removed: 0,
    });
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
  const append = async (entries: readonly ForgetLedgerEntry[]): Promise<void> => {
    try {
      await ledger.append(entries);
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

export interface ForgetLedgerExpiryLogOfArgs {
  /**
   * The project's registry, whose `app/audit.ts` receives each record; without it, the records go
   * to `logger` at `info`.
   */
  readonly registry: Registry;
  readonly logger: Logger;
  /**
   * Whether a log line quotes the error it names, as `runtime.telemetry.errorText` says for an app:
   * what the host resolves, such as `BOUNDA_ERROR_TEXT`. Defaults to `"omit"`.
   */
  readonly errorText?: ErrorText | undefined;
  /**
   * Defaults to the wall clock.
   */
  readonly clock?: Clock | undefined;
}

export interface ForgetLedgerExpiryRecord {
  /**
   * What `onPersonalDataAccess` receives as `env`: `process.env`, or the Worker's.
   */
  readonly env: object;
  readonly tenant: string;
  /**
   * Who gave the entries their expiration, as `as` names who acts.
   */
  readonly actor?: string | undefined;
  readonly outcome: CallOutcome;
  /**
   * What the call rejected with, for one `failed` or `refused`.
   */
  readonly error?: unknown;
  readonly detail: ForgetLedgerExpiryAccess["detail"];
}

export interface RecordForgetLedgerExpiry {
  (record: ForgetLedgerExpiryRecord): Promise<void>;
}

export interface ForgetLedgerExpiryLogOfFunction {
  (args: ForgetLedgerExpiryLogOfArgs): RecordForgetLedgerExpiry;
}

/**
 * The access log of a call that gives the entries of a forget ledger that erases them on its own,
 * as Workers KV does, the expiration `keepFor` sets, out of any app: what `bounda forget-ledger
 * expire` and `expireKvForgetLedger` record, one record per tenant, as `expireForgetLedger`. The
 * function it returns rejects with what the hook throws, once it logged at `error` the record of a
 * change that may have been made. Throws `ConfigurationError` when the registry's `app/audit.ts`
 * does not export `onPersonalDataAccess`.
 */
export const forgetLedgerExpiryLogOf: ForgetLedgerExpiryLogOfFunction = ({
  registry,
  logger,
  errorText = "omit",
  clock = systemClock,
}) => {
  const accessLog = accessLogOf({ registry, logger: guardedLogger(logger, errorText), clock });
  return ({ env, tenant, actor, outcome, error, detail }) =>
    accessLog(
      env as AppEnv,
      tenant,
    )({
      operation: "expireForgetLedger",
      detail,
      actor,
      persons: [],
      personCount: 0,
      outcome,
      error,
    });
};
