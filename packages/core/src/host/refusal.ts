import type { ValidationIssue } from "../contracts/errors.ts";

/**
 * What a command is expected to throw, as a host answers it.
 */
export interface Refusal {
  /**
   * The HTTP status that says it.
   */
  readonly status: 400 | 409 | 410 | 422 | 423 | 503;
  readonly message: string;
  /**
   * The payload's issues when it did not validate, none otherwise.
   */
  readonly issues: readonly ValidationIssue[];
  /**
   * The rejection's code when the command's handler rejected it.
   */
  readonly rejected?: string;
}

export interface RefusalOfFunction {
  (error: unknown): Refusal | undefined;
}

const STATUS_BY_CODE: ReadonlyMap<unknown, Refusal["status"]> = new Map([
  ["VALIDATION_FAILED", 400],
  ["DOMAIN_ERROR", 409],
  ["PROCESSING_RESTRICTED", 409],
  ["IDEMPOTENT_ANSWER_ERASED", 410],
  ["TENANT_FORGOTTEN", 410],
  ["IDEMPOTENCY_KEY_CONFLICT", 422],
  ["TENANT_FROZEN", 423],
  ["SCHEMA_AHEAD", 503],
  ["RESTORE_UNRECONCILED", 503],
]);

/**
 * Tells what a command is expected to throw from a failure, for a host to answer it: a
 * `ValidationError` is a 400 with its issues, a `DomainError`, the command's rejection, a 409 with
 * its code in `rejected`, a `ProcessingRestrictedError` a 409, an `IdempotencyKeyConflictError` a
 * 422, an `IdempotentAnswerErasedError` and a `TenantForgottenError` a 410, a `TenantFrozenError`
 * a 423, a `SchemaAheadError` and a `RestoreUnreconciledError` a 503. It goes by the error's
 * `code`, so the same refusals that come back from a Durable Object count too. `undefined` for
 * anything else, which the host lets through.
 */
export const refusalOf: RefusalOfFunction = (error) => {
  if (!(error instanceof Error)) return undefined;
  // By code rather than class: from a Durable Object a refusal comes back as a plain `Error`.
  const code: unknown = Reflect.get(error, "code");
  const status = STATUS_BY_CODE.get(code);
  if (status === undefined) return undefined;
  const { message, issues, rejected } = error as Error & {
    readonly issues: readonly ValidationIssue[];
    readonly rejected: string;
  };
  if (code === "VALIDATION_FAILED") return { status, message, issues };
  if (code === "DOMAIN_ERROR") return { status, message, issues: [], rejected };
  return { status, message, issues: [] };
};
