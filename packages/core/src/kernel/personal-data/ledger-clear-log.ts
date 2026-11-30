import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { accessLogOf, ledgerClearRecorder } from "./access.ts";

export interface ForgetLedgerClearLogOfArgs {
  /**
   * The project's registry, whose `app/audit.ts` receives each record; without it, or without
   * `app/audit.ts`, the records go to `logger` at `info`.
   */
  readonly registry?: Registry | undefined;
  readonly logger: Logger;
  /**
   * Defaults to the wall clock.
   */
  readonly clock?: Clock | undefined;
}

export interface ForgetLedgerClearRecord {
  /**
   * What `onPersonalDataAccess` receives as `env`: `process.env`, or the Worker's.
   */
  readonly env: object;
  /**
   * The forgotten tenant whose entries were cleared, which names the store itself.
   */
  readonly tenant: string;
  readonly outcome: "ok" | "failed";
  /**
   * What the clear rejected with, for one `failed`.
   */
  readonly error?: unknown;
  /**
   * Whether the tenant's configuration names the store among `formerForgetLedgers`.
   */
  readonly former: boolean;
}

export interface RecordForgetLedgerClear {
  (record: ForgetLedgerClearRecord): Promise<void>;
}

export interface ForgetLedgerClearLogOfFunction {
  (args: ForgetLedgerClearLogOfArgs): RecordForgetLedgerClear;
}

/**
 * The access log of a forgotten tenant's entries cleared from a forget ledger's store out of any
 * app, as `sweepForgottenKvForgetLedger` of `@bounda-dev/cloudflare` clears what lands after the
 * tenant's own clear: each is recorded as `clearForgetLedger`, `actor` `null`, `namedBy` the
 * tenant. The function it returns never rejects: a record the hook fails to take goes to `logger`
 * at `error`. Throws `ConfigurationError` when the registry's `app/audit.ts` does not export
 * `onPersonalDataAccess`.
 */
export const forgetLedgerClearLogOf: ForgetLedgerClearLogOfFunction = ({
  registry,
  logger,
  clock,
}) => {
  const accessLog = accessLogOf({ registry, logger, clock });
  return ({ env, tenant, outcome, error, former }) =>
    ledgerClearRecorder(accessLog(env as AppEnv, tenant))({
      outcome,
      error,
      namedBy: tenant,
      former,
    });
};
