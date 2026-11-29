import { describe, expect, it } from "vitest";
import {
  BoundaError,
  ChainDepthExceededError,
  ConcurrencyError,
  ConfigurationError,
  DeadLetterNotRetriableError,
  DeadLetterSettledError,
  DomainError,
  ForgetLedgerTimeoutError,
  ForgetLedgerUnavailableError,
  ForgetLedgerUnreconciledError,
  NotFoundError,
  ReadModelRestoringError,
  RebuildSupersededError,
  RestoreUnreconciledError,
  rejectionOf,
  ScheduledClaimLostError,
  TenantFrozenError,
  ValidationError,
} from "./errors.ts";

describe("errors", () => {
  it("expose a stable code and the subclass name", () => {
    const error = new DomainError(rejectionOf("AlreadyPlaced", "Order already placed"));
    expect(error).toBeInstanceOf(BoundaError);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("DOMAIN_ERROR");
    expect(error.name).toBe("DomainError");
    expect(error.message).toBe("Order already placed");
    expect(error.rejected).toBe("AlreadyPlaced");
  });

  it("preserve the cause", () => {
    const cause = new Error("socket closed");
    const error = new ConfigurationError("Adapter failed to start", { cause });
    expect(error.cause).toBe(cause);
    expect(error.code).toBe("INVALID_CONFIGURATION");
  });

  it("describe a concurrency conflict with both versions", () => {
    const error = new ConcurrencyError({
      streamId: "order:42",
      expectedVersion: 3,
      actualVersion: 4,
    });
    expect(error.code).toBe("CONCURRENCY_CONFLICT");
    expect(error.message).toBe("Stream order:42 is at version 4, expected 3");
    expect(error.expectedVersion).toBe(3);
    expect(error.actualVersion).toBe(4);
  });

  it("carry validation issues", () => {
    const error = new ValidationError("Invalid payload", [
      { path: ["total"], message: "Expected number" },
    ]);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.issues).toEqual([{ path: ["total"], message: "Expected number" }]);
  });

  it("report the depth that exceeded the chain limit", () => {
    const error = new ChainDepthExceededError(26, 25);
    expect(error.code).toBe("CHAIN_DEPTH_EXCEEDED");
    expect(error.depth).toBe(26);
    expect(error.maxDepth).toBe(25);
  });

  it("say why the forget ledger kept the app from starting", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnreconciledError(cause);
    expect(error.code).toBe("FORGET_LEDGER_UNRECONCILED");
    expect(error.name).toBe("ForgetLedgerUnreconciledError");
    expect(error.cause).toBe(cause);
    expect(error.message).toContain("runtime.personalData.forgetLedger.strict");
  });

  it("say a strict forget ledger refused the forgetting, with why", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnavailableError(cause);
    expect(error.code).toBe("FORGET_LEDGER_UNAVAILABLE");
    expect(error.name).toBe("ForgetLedgerUnavailableError");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "The forget ledger did not take the forgetting, and runtime.personalData.forgetLedger.strict forgets nobody it has not recorded: nothing was forgotten, try again",
    );
    expect(new ForgetLedgerUnavailableError(cause, "forgetting").message).toBe(error.message);
  });

  it("say the forget ledger refused what is applied again by hand, strict or not, with why", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnavailableError(cause, "by hand");
    expect(error.code).toBe("FORGET_LEDGER_UNAVAILABLE");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "The forget ledger could not be reconciled first, or did not take the record of what is applied again by hand, which is applied only once recorded, strict or not: nothing more was applied, what was applied before is held, try again",
    );
  });

  it("name the forget ledger call that ran out of time, and the time", () => {
    const error = new ForgetLedgerTimeoutError("append", 2500);
    expect(error.code).toBe("FORGET_LEDGER_TIMEOUT");
    expect(error.name).toBe("ForgetLedgerTimeoutError");
    expect(error.operation).toBe("append");
    expect(error.timeoutMs).toBe(2500);
    expect(error.message).toBe("The forget ledger did not answer append within 2500 ms");
  });

  it("name the read model whose rebuild was taken over", () => {
    const error = new RebuildSupersededError("orderSummary");
    expect(error.code).toBe("REBUILD_SUPERSEDED");
    expect(error.readModel).toBe("orderSummary");
    expect(error.message).toContain('"orderSummary"');
  });

  it("name the read model a restore keeps from serving", () => {
    const error = new ReadModelRestoringError("orderSummary");
    expect(error.code).toBe("READ_MODEL_RESTORING");
    expect(error.name).toBe("ReadModelRestoringError");
    expect(error.readModel).toBe("orderSummary");
    expect(error.message).toBe(
      'Read model "orderSummary" was restored from another moment than the stream, and serves once it is projected back to where it stood',
    );
  });

  it("say a strict read waits for the ledger, with its error only when it failed", () => {
    const waiting = new RestoreUnreconciledError();
    expect(waiting.code).toBe("RESTORE_UNRECONCILED");
    expect(waiting.message).toBe(
      "The database was restored from an earlier copy and the forget ledger is not reconciled with it yet: runtime.personalData.forgetLedger.strict hands out nothing read from it until it is",
    );
    expect("cause" in waiting).toBe(false);
    const down = new Error("the ledger is down");
    expect(new RestoreUnreconciledError(down).cause).toBe(down);
  });

  it("name the scheduled command whose claim moved", () => {
    const error = new ScheduledClaimLostError("command:c-1");
    expect(error.code).toBe("SCHEDULED_CLAIM_LOST");
    expect(error.dedupeKey).toBe("command:c-1");
    expect(error.message).toContain("command:c-1");
  });

  it("name the dead letter that was settled first", () => {
    const error = new DeadLetterSettledError({ id: "d-1" });
    expect(error.code).toBe("DEAD_LETTER_SETTLED");
    expect(error.id).toBe("d-1");
    expect(error.message).toBe(
      'Dead letter "d-1" is no longer failed: another retry or discard settled it',
    );
    expect(new DeadLetterSettledError({ id: "d-1", status: "discarded" }).message).toBe(
      'Dead letter "d-1" was already discarded',
    );
  });

  it("say why a dead letter cannot be retried", () => {
    const error = new DeadLetterNotRetriableError(
      'Policy "order.gone" is no longer in the registry',
    );
    expect(error).toBeInstanceOf(BoundaError);
    expect(error.code).toBe("DEAD_LETTER_NOT_RETRIABLE");
    expect(error.name).toBe("DeadLetterNotRetriableError");
    expect(error.message).toBe('Policy "order.gone" is no longer in the registry');
  });

  it("say since when a tenant is frozen", () => {
    expect(new TenantFrozenError("acme", "2026-03-01T00:00:00.000Z").message).toBe(
      "Tenant acme is frozen since 2026-03-01T00:00:00.000Z: it takes no write",
    );
  });

  it("mark missing resources", () => {
    expect(new NotFoundError("Aggregate order:1 not found").code).toBe("NOT_FOUND");
  });
});
