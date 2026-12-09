import {
  BoundaError,
  CategoryAheadError,
  CommandAheadError,
  type CommandAheadErrorArgs,
  SchemaAheadError,
  type SchemaAheadErrorArgs,
  TenantForgottenError,
  TenantFrozenError,
} from "@bounda-dev/core";

/**
 * A refusal as it crosses RPC: what a `BoundaError` carries, as plain data. Workers before the
 * 2026 compatibility dates drop an error's own properties on the way, `code` and `issues`
 * included, so a Bounda object answers refusals with this instead of throwing them.
 */
export interface RpcRefusal {
  readonly name: string;
  readonly code: string;
  readonly message: string;
  readonly issues?: unknown;
  /**
   * The code of a command's rejection, set on a `DomainError`.
   */
  readonly rejected?: string;
  /**
   * Why a redaction was refused, set on the `ForgetLedgerUnavailableError` whose ledger did not take
   * its withdrawal.
   */
  readonly refusal?: string;
  /**
   * The tenant a fence refused the call of, and since when, set on a `TenantFrozenError` or a
   * `TenantForgottenError`, which come back as themselves.
   */
  readonly fenced?: { readonly tenant: string; readonly since: string };
  /**
   * The event newer code wrote, set on a `SchemaAheadError`, which comes back as itself.
   */
  readonly ahead?: SchemaAheadErrorArgs;
  /**
   * The category only newer code declares, set on a `CategoryAheadError`, which comes back as
   * itself.
   */
  readonly aheadCategory?: string;
  /**
   * The scheduled command newer code wrote, set on a `CommandAheadError`, which comes back as
   * itself.
   */
  readonly aheadCommand?: CommandAheadErrorArgs;
}

/**
 * What every method of a Bounda object answers over RPC: its value, or the refusal it threw.
 */
export type RpcOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: RpcRefusal };

export interface SettleFunction {
  <T>(work: () => Promise<T>): Promise<RpcOutcome<T>>;
}

export interface RefusalOfFunction {
  (error: unknown): RpcRefusal | null;
}

export const refusalOf: RefusalOfFunction = (error) => {
  if (!(error instanceof BoundaError)) return null;
  const issues = Reflect.get(error, "issues");
  const rejected = Reflect.get(error, "rejected");
  const refusal = Reflect.get(error, "refusal");
  const fenced =
    error instanceof TenantFrozenError
      ? { tenant: error.tenant, since: error.frozenAt }
      : error instanceof TenantForgottenError
        ? { tenant: error.tenant, since: error.forgottenAt }
        : undefined;
  const ahead: SchemaAheadErrorArgs | undefined =
    error instanceof SchemaAheadError
      ? {
          eventId: error.eventId,
          aggregateType: error.aggregateType,
          aggregateId: error.aggregateId,
          type: error.type,
          position: error.position,
          schemaVersion: error.schemaVersion,
          known: error.known,
        }
      : undefined;
  return {
    name: error.name,
    code: error.code,
    message: error.message,
    ...(issues === undefined ? {} : { issues }),
    ...(typeof rejected === "string" ? { rejected } : {}),
    ...(typeof refusal === "string" ? { refusal } : {}),
    ...(fenced === undefined ? {} : { fenced }),
    ...(ahead === undefined ? {} : { ahead }),
    ...(error instanceof CategoryAheadError ? { aheadCategory: error.category } : {}),
    ...(error instanceof CommandAheadError
      ? {
          aheadCommand: {
            command: error.command,
            schemaVersion: error.schemaVersion,
            known: error.known,
          },
        }
      : {}),
  };
};

/**
 * Only a `BoundaError` becomes a refusal: any other error is thrown as it is.
 */
export const settle: SettleFunction = async (work) => {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === null) throw error;
    return { ok: false, refusal };
  }
};

export interface UnwrapFunction {
  <T>(pending: PromiseLike<unknown>): Promise<T>;
}

export interface RefusedFunction {
  (refusal: RpcRefusal): Error;
}

export const refused: RefusedFunction = ({
  name,
  code,
  message,
  issues,
  rejected,
  refusal,
  fenced,
  ahead,
  aheadCategory,
  aheadCommand,
}) => {
  if (ahead !== undefined && code === "SCHEMA_AHEAD") return new SchemaAheadError(ahead);
  if (aheadCategory !== undefined && code === "SCHEMA_AHEAD") {
    return new CategoryAheadError(aheadCategory);
  }
  if (aheadCommand !== undefined && code === "SCHEMA_AHEAD") {
    return new CommandAheadError(aheadCommand);
  }
  if (fenced !== undefined && code === "TENANT_FROZEN") {
    return new TenantFrozenError(fenced.tenant, fenced.since);
  }
  if (fenced !== undefined && code === "TENANT_FORGOTTEN") {
    return new TenantForgottenError(fenced.tenant, fenced.since);
  }
  return Object.assign(new Error(message), {
    name,
    code,
    ...(issues === undefined ? {} : { issues }),
    ...(rejected === undefined ? {} : { rejected }),
    ...(refusal === undefined ? {} : { refusal }),
  });
};

export const unwrap: UnwrapFunction = async <T>(pending: PromiseLike<unknown>): Promise<T> => {
  const outcome = (await pending) as RpcOutcome<T>;
  if (outcome.ok) return outcome.value;
  throw refused(outcome.refusal);
};
