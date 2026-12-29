import type { ValidationIssue } from "@bounda-dev/core";
import { refusalOf } from "@bounda-dev/core/host";
import { data } from "react-router";

/**
 * What `failure` returns as `actionData`: the message to show, the payload's issues when it did
 * not validate, and the rejection's code when the command's handler rejected it.
 */
export interface Failure {
  readonly error: string;
  readonly issues: readonly ValidationIssue[];
  readonly rejected?: string;
}

export interface FailureFunction {
  (error: unknown): ReturnType<typeof data<Failure>>;
}

/**
 * Turns what a command is expected to throw into an action's answer, for the form to show: a
 * `ValidationError` becomes a 400 with its issues, a `DomainError`, the command's rejection, a 409
 * with its code in `rejected`, a `ProcessingRestrictedError`, a command refused because the person
 * it touches is restricted, a 409 as well, an `IdempotencyKeyConflictError`, a key the request
 * reuses for another command, a 422, an `IdempotentAnswerErasedError`, a key whose command's answer
 * was erased with a person's data, a 410, a `TenantForgottenError`, the request's tenant
 * forgotten, a 410 too, a `TenantFrozenError`, the request's tenant frozen, a 423, which the
 * same request gets past once the freeze is lifted, a `SchemaAheadError`, an event written by
 * newer code than this instance runs, a 503, which the same request gets past on an instance that
 * runs that code, and a `RestoreUnreconciledError`, a database restored while the forget ledger
 * cannot be read, a 503 too, which the same request gets past once it can. It goes by the error's `code`, so the same refusals that come back from a
 * Durable Object count too. Anything else is rethrown, for the route's `ErrorBoundary`.
 *
 * ```ts
 * try {
 *   await context.get(bounda).commands.registerUser({ userId, email, name });
 * } catch (error) {
 *   return failure(error);
 * }
 * ```
 */
export const failure: FailureFunction = (error) => {
  const refusal = refusalOf(error);
  if (refusal === undefined) throw error;
  const { status, message, ...rest } = refusal;
  return data<Failure>({ error: message, ...rest }, { status });
};
