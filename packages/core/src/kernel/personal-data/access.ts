import { type Clock, systemClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  type AccessOutcome,
  type CallOutcome,
  MAX_ACCESS_PERSONS,
  type OnPersonalDataAccess,
  type PersonalDataAccess,
} from "../../modules/audit.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { errorIdentity } from "../shared/retry.ts";
import { accessUnrecorded } from "../telemetry.ts";

export const PERSONAL_DATA_ACCESSED = "personal data accessed";

export const PERSONAL_DATA_ACCESS_UNRECORDED = "personal data access unrecorded";

type Operation = PersonalDataAccess["operation"];

// The operations that change personal data, whose records name no one: what such a call did once
// it may have changed something cannot be undone, so a record the hook fails to take is logged.
const CHANGES: ReadonlySet<Operation> = new Set<Operation>([
  "forget",
  "restrict",
  "unrestrict",
  "redact",
  "forgetTenant",
  "forgetAgain",
  "applyAgain",
  "reconciliation",
  "removeStaleTenantKeys",
  "removeKeyCopies",
  "pruneForgetLedger",
  "expireForgetLedger",
  "purgeDeadLetters",
  "purgeSubscriberFailures",
  "retireTenantKeys",
  "acceptPersonalDataChanges",
  "reseal",
  "clearForgetLedger",
]);

// Named as a log line names it, never quoted: its message may quote what the call read.
const errorOf = (error: unknown) => {
  const { errorName, errorCode } = errorIdentity(error);
  return { errorName, errorCode: errorCode ?? null };
};

export interface RecordAccessArgs<Op extends Operation> {
  readonly operation: Op;
  readonly detail: (PersonalDataAccess & { readonly operation: Op })["detail"];
  readonly actor: string | undefined;
  readonly persons: Iterable<string>;
  /**
   * How many persons in all, for a call that reads more than it can name: `persons` then holds the
   * first of them, each once. Counted from `persons` when absent.
   */
  readonly personCount?: number;
  readonly outcome: (PersonalDataAccess & { readonly operation: Op })["outcome"];
  /**
   * What the call rejected with, named in the record of one `failed` or `refused`; `undefined`
   * for any other.
   */
  readonly error: unknown;
  /**
   * For a query only; any other record leaves it out.
   */
  readonly unattributed?: boolean;
  /**
   * The restricted persons opened on a basis named explicitly; `null` or absent when it named none.
   */
  readonly restricted?: {
    readonly basis: RestrictionBasis;
    readonly persons: Iterable<string>;
  } | null;
}

/**
 * Records one access; rejects with what the app's hook throws, once it logged at `error` the
 * record of a change that may have been made.
 */
export interface RecordAccess {
  <Op extends Operation>(args: RecordAccessArgs<Op>): Promise<void>;
}

export interface CreateAccessLogArgs {
  readonly hook: OnPersonalDataAccess | undefined;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly logger: Logger;
  readonly clock: Clock;
}

export interface CreateAccessLogFunction {
  (args: CreateAccessLogArgs): RecordAccess;
}

export const createAccessLog: CreateAccessLogFunction = ({ hook, env, tenant, logger, clock }) => {
  const recordAccess = async <Op extends Operation>({
    operation,
    detail,
    actor,
    persons,
    personCount,
    outcome,
    error,
    unattributed = false,
    restricted = null,
  }: RecordAccessArgs<Op>): Promise<void> => {
    const distinct = [...new Set(persons)];
    const restrictedPersons = restricted === null ? [] : [...new Set(restricted.persons)];
    const access = {
      operation,
      actor: actor ?? null,
      persons: distinct.slice(0, MAX_ACCESS_PERSONS),
      personCount: personCount ?? distinct.length,
      at: clock.now().toISOString(),
      outcome,
      ...(outcome === "failed" || outcome === "refused"
        ? errorOf(error)
        : { errorName: null, errorCode: null }),
      restricted:
        restricted === null
          ? null
          : {
              basis: restricted.basis,
              persons: restrictedPersons.slice(0, MAX_ACCESS_PERSONS),
              personCount: restrictedPersons.length,
            },
      ...(operation === "query" ? { unattributed } : {}),
      detail,
    } as PersonalDataAccess;
    if (hook === undefined) {
      logger.info(PERSONAL_DATA_ACCESSED, { ...access });
      return;
    }
    try {
      await hook({ access, env, tenant, logger });
    } catch (error) {
      // As every line of the runtime, the logger names the error, and quotes it only as
      // `runtime.telemetry.errorText` says.
      if (CHANGES.has(operation) && outcome !== "refused") {
        logger.error(PERSONAL_DATA_ACCESS_UNRECORDED, { access, error });
        accessUnrecorded(operation);
      }
      throw error;
    }
  };
  return recordAccess;
};

export interface RecordedFunction {
  <Result>(
    record: (outcome: AccessOutcome, error: unknown) => Promise<void>,
    run: () => Promise<Result>,
  ): Promise<Result>;
}

export interface CheckedFunction {
  <Checked>(
    record: (outcome: "refused", error: unknown) => Promise<void>,
    check: () => Checked | Promise<Checked>,
  ): Promise<Checked>;
}

/**
 * Runs what a call that reads personal data does before it opens any: a rejection there is
 * recorded as `refused` before it is thrown on, so a call refused before it read is in the log too.
 * A record that fails rejects in its place.
 */
export const checked: CheckedFunction = async (record, check) => {
  try {
    return await check();
  } catch (error) {
    await record("refused", error);
    throw error;
  }
};

/**
 * Runs what reads personal data and records it however it settles. A failure is recorded before
 * its error is thrown on, since the error may quote what was read; a record that fails rejects in
 * its place, so neither the result nor that error goes out unrecorded.
 */
export const recorded: RecordedFunction = async (record, run) => {
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run();
  } catch (error) {
    await record("failed", error);
    throw error;
  }
  await record("ok", undefined);
  return result;
};

/**
 * What a call that changes personal data tells its record as it goes.
 */
export interface ChangeReport<Detail> {
  /**
   * Before its first write: a rejection from then on may follow a change, and is `failed`.
   */
  readonly changing: () => void;
  readonly changed: (detail: Detail) => void;
}

export interface RecordedChangeFunction {
  <Detail, Result>(
    record: (outcome: CallOutcome, error: unknown, detail: Detail | null) => Promise<void>,
    run: (report: ChangeReport<Detail>) => Promise<Result>,
  ): Promise<Result>;
}

/**
 * Runs a call that changes personal data and records it however it settles: `refused` when it
 * rejected before it said it was `changing`, `failed` after, `ok` with what it said it `changed`.
 * A record that fails rejects in its place.
 */
export const recordedChange: RecordedChangeFunction = async (record, run) => {
  let changing = false;
  let detail: Parameters<typeof record>[2] = null;
  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run({
      changing: () => {
        changing = true;
      },
      changed: (value) => {
        detail = value;
      },
    });
  } catch (error) {
    await record(changing ? "failed" : "refused", error, null);
    throw error;
  }
  await record("ok", undefined, detail);
  return result;
};

export interface AccessLogOfArgs {
  // Left out, or without `bounda.audit.ts`, the records go to `logger` at `info`.
  readonly registry: Pick<Registry, "audit"> | undefined;
  readonly logger: Logger;
  readonly clock?: Clock | undefined;
}

export interface AccessLogOfFunction {
  (args: AccessLogOfArgs): (env: AppEnv, tenant: string) => RecordAccess;
}

// The access log of work that runs with no app, as an app's own records: throws
// `ConfigurationError` when the registry's `bounda.audit.ts` does not export
// `onPersonalDataAccess`.
export const accessLogOf: AccessLogOfFunction = ({ registry, logger, clock = systemClock }) => {
  const audit = registry?.audit;
  const hook: unknown =
    audit === undefined ? undefined : Reflect.get(audit, "onPersonalDataAccess");
  if (audit !== undefined && typeof hook !== "function") {
    throw new ConfigurationError(
      "bounda.audit.ts does not export onPersonalDataAccess, the function the access log goes to",
    );
  }
  return (env, tenant) =>
    createAccessLog({ hook: hook as OnPersonalDataAccess | undefined, env, tenant, logger, clock });
};

export interface LedgerPruneRecord {
  readonly outcome: CallOutcome;
  readonly error: unknown;
  readonly before: string;
  // How many entries it removed; a prune that rejected may have removed some it cannot tell.
  readonly entries: number;
  // Whether it pruned a store the configuration names among `formerForgetLedgers`, rather than
  // the ledger in force.
  readonly former?: boolean;
}

// Records a prune of the forget ledger the runtime made on its own; never rejects.
export interface RecordLedgerPrune {
  (record: LedgerPruneRecord): Promise<void>;
}

export interface LedgerPruneRecorderFunction {
  (recordAccess: RecordAccess | undefined): RecordLedgerPrune;
}

// Work of the runtime: a record the hook fails to take is logged, and the work goes on.
export const ledgerPruneRecorder: LedgerPruneRecorderFunction =
  (recordAccess) =>
  async ({ outcome, error, before, entries, former = false }) => {
    if (outcome === "ok" && entries === 0) return;
    await recordAccess?.({
      operation: "pruneForgetLedger",
      detail: outcome === "ok" ? { before, entries, named: !former, former } : null,
      actor: undefined,
      persons: [],
      personCount: 0,
      outcome,
      error,
    }).catch(() => undefined);
  };

export interface LedgerClearRecord {
  readonly outcome: "ok" | "failed";
  readonly error: unknown;
  // The tenant whose configuration names the store, and whether among `formerForgetLedgers`.
  readonly namedBy: string;
  readonly former: boolean;
}

// Records a forgotten tenant's clear of a forget ledger's store; never rejects.
export interface RecordLedgerClear {
  (record: LedgerClearRecord): Promise<void>;
}

export interface LedgerClearRecorderFunction {
  (recordAccess: RecordAccess | undefined): RecordLedgerClear;
}

// Work of the runtime: a record the hook fails to take is logged, and the work goes on.
export const ledgerClearRecorder: LedgerClearRecorderFunction =
  (recordAccess) =>
  async ({ outcome, error, namedBy, former }) => {
    await recordAccess?.({
      operation: "clearForgetLedger",
      detail: outcome === "ok" ? { namedBy, former } : null,
      actor: undefined,
      persons: [],
      personCount: 0,
      outcome,
      error,
    }).catch(() => undefined);
  };
