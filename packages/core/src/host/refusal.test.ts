import { describe, expect, it } from "vitest";
import {
  ConcurrencyError,
  DomainError,
  IdempotencyKeyConflictError,
  IdempotentAnswerErasedError,
  ProcessingRestrictedError,
  type Rejection,
  RestoreUnreconciledError,
  SchemaAheadError,
  TenantForgottenError,
  TenantFrozenError,
  ValidationError,
} from "../index.ts";
import { refusalOf } from "./refusal.ts";

const command = { idempotencyKey: "req-1", commandType: "PlaceOrder" };

describe("refusalOf", () => {
  it("tells a payload that does not validate, with its issues", () => {
    const issues = [{ path: ["email"], message: "Invalid email" }];
    expect(refusalOf(new ValidationError("Invalid command RegisterUser", issues))).toStrictEqual({
      status: 400,
      message: "Invalid command RegisterUser",
      issues,
    });
  });

  it("tells a command's rejection, with its code", () => {
    const rejection = { code: "AlreadyPlaced", message: "Already placed" } as Rejection;
    expect(refusalOf(new DomainError(rejection))).toStrictEqual({
      status: 409,
      message: "Already placed",
      issues: [],
      rejected: "AlreadyPlaced",
    });
  });

  it.each([
    [409, new ProcessingRestrictedError("c-1")],
    [410, new IdempotentAnswerErasedError(command)],
    [410, new TenantForgottenError("acme", "2026-01-01T00:00:00.000Z")],
    [422, new IdempotencyKeyConflictError(command)],
    [423, new TenantFrozenError("acme", "2026-01-01T00:00:00.000Z")],
    [
      503,
      new SchemaAheadError({
        eventId: "e-1",
        aggregateType: "order",
        aggregateId: "o-1",
        type: "OrderPlaced",
        position: 7,
        schemaVersion: 3,
        known: 2,
      }),
    ],
    [503, new RestoreUnreconciledError()],
  ])("answers %i to %s, by class or by the code alone", (status, error) => {
    const refusal = { status, message: error.message, issues: [] };
    expect(refusalOf(error)).toStrictEqual(refusal);
    // As a Durable Object sends it back.
    const plain = Object.assign(new Error(error.message), { code: error.code });
    expect(refusalOf(plain)).toStrictEqual(refusal);
  });

  it("tells nothing of any other failure", () => {
    const conflict = { streamId: "order:o-1", expectedVersion: 1, actualVersion: 2 };
    expect(refusalOf(new ConcurrencyError(conflict))).toBeUndefined();
    expect(refusalOf(new TypeError("boom"))).toBeUndefined();
    expect(refusalOf({ code: "DOMAIN_ERROR", message: "no error" })).toBeUndefined();
    expect(refusalOf("boom")).toBeUndefined();
    expect(refusalOf(null)).toBeUndefined();
  });
});
