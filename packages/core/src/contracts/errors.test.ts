import { describe, expect, it } from "vitest";
import {
  BoundaError,
  CategoryAheadError,
  ChainDepthExceededError,
  CommandAheadError,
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
  SchemaAheadError,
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
    expect(error.message).toBe(
      "The forget ledger could not be read, and the app does not start until it is reconciled with it",
    );
  });

  it("say the forget ledger refused the intention, or a read before a lift, with why", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnavailableError(cause);
    expect(error.code).toBe("FORGET_LEDGER_UNAVAILABLE");
    expect(error.name).toBe("ForgetLedgerUnavailableError");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "The forget ledger did not take the intention, or could not be read before a lift or for the personal data declaration accepted since: nothing is forgotten, restricted, redacted or disclosed that it has not recorded, nor lifted before it is read, so nothing was changed; try again",
    );
    expect(new ForgetLedgerUnavailableError(cause, "forgetting").message).toBe(error.message);
  });

  it("say the forget ledger refused what is applied again by hand, with why", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnavailableError(cause, "by hand");
    expect(error.code).toBe("FORGET_LEDGER_UNAVAILABLE");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "The forget ledger could not be reconciled first, or did not take the record of what is applied again by hand, which is applied only once recorded: nothing more was applied, what was applied before is held, try again",
    );
    expect(error.refusal).toBeNull();
    expect(new ForgetLedgerUnavailableError(cause).refusal).toBeNull();
  });

  it("say the forget ledger did not take a redaction's refusal, with why it was refused and why the ledger failed", () => {
    const cause = new Error("down");
    const error = new ForgetLedgerUnavailableError(
      cause,
      "refusal",
      "redact cannot reach the event e-1: the store no longer holds it",
    );
    expect(error.code).toBe("FORGET_LEDGER_UNAVAILABLE");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "The redaction was refused and nothing was redacted, but the forget ledger, which took its intention, did not take its withdrawal: it stays refused while the database stands, a reconciliation after a restore from a backup taken before it may apply it, and calling redact again does not withdraw it. The refusal: redact cannot reach the event e-1: the store no longer holds it",
    );
    expect(error.refusal).toBe("redact cannot reach the event e-1: the store no longer holds it");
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

  it("name the read model a restore, or a redaction settled without its code, keeps from serving", () => {
    const error = new ReadModelRestoringError("orderSummary");
    expect(error.code).toBe("READ_MODEL_RESTORING");
    expect(error.name).toBe("ReadModelRestoringError");
    expect(error.readModel).toBe("orderSummary");
    expect(error.message).toBe(
      'Read model "orderSummary" was restored from another moment than the stream, and serves once it is projected back to where it stood',
    );
    expect(new ReadModelRestoringError("orderSummary", "redacted").message).toBe(
      'Read model "orderSummary" is rebuilt for a redaction whose scrub settled while this code was not serving it, and serves once the rebuild is done',
    );
    expect(new ReadModelRestoringError("orderSummary", "replaced").message).toBe(
      'Read model "orderSummary" had its table replaced while it was read, by a rebuild or a restore, and serves the next read',
    );
  });

  it("say a read waits for the ledger, with its error only when it failed", () => {
    const waiting = new RestoreUnreconciledError();
    expect(waiting.code).toBe("RESTORE_UNRECONCILED");
    expect(waiting.message).toBe(
      "The database was restored from an earlier copy and the forget ledger is not reconciled with it yet: nothing read from it is handed out until it is",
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

  it("say which event newer code wrote, in which version, and up to which this code reads it, if at all", () => {
    const args = {
      eventId: "e-7",
      aggregateType: "order",
      aggregateId: "o-1",
      type: "OrderPaid",
      position: 7,
      schemaVersion: 3,
    };
    expect(new SchemaAheadError({ ...args, known: 2 }).message).toBe(
      "Event e-7 (order.OrderPaid of order:o-1, position 7) was written with schema version 3 by newer code, and this code reads order.OrderPaid up to schema version 2. Deploy that code on every instance; roll forward, never back",
    );
    expect(new SchemaAheadError({ ...args, known: null }).message).toBe(
      "Event e-7 (order.OrderPaid of order:o-1, position 7) was written with schema version 3 by newer code, and this code has no module for order.OrderPaid. Deploy that code on every instance; roll forward, never back",
    );
  });

  it("name the category this code neither declares nor retires", () => {
    const error = new CategoryAheadError("profile");
    expect(error).toBeInstanceOf(BoundaError);
    expect(error.code).toBe("SCHEMA_AHEAD");
    expect(error.name).toBe("CategoryAheadError");
    expect(error.category).toBe("profile");
    expect(error.message).toBe(
      'This code neither declares nor retires the personal category "profile", which newer code may declare: what would forget or record it waits for that code. Deploy that code on every instance; roll forward, never back',
    );
  });

  it("say which command newer code scheduled, in which version, and up to which this code reads it, if at all", () => {
    const error = new CommandAheadError({ command: "PayOrder", schemaVersion: 3, known: 2 });
    expect(error).toBeInstanceOf(BoundaError);
    expect(error.code).toBe("SCHEMA_AHEAD");
    expect(error.name).toBe("CommandAheadError");
    expect([error.command, error.schemaVersion, error.known]).toEqual(["PayOrder", 3, 2]);
    expect(error.message).toBe(
      'Command "PayOrder" was scheduled with schema version 3 by newer code, and this code reads it up to schema version 2. Deploy that code on every instance; roll forward, never back',
    );
    expect(
      new CommandAheadError({ command: "SettleOrder", schemaVersion: 1, known: null }).message,
    ).toBe(
      'Command "SettleOrder" was scheduled with schema version 1 by newer code, and this code has no command "SettleOrder". Deploy that code on every instance; roll forward, never back',
    );
  });

  it("mark missing resources", () => {
    expect(new NotFoundError("Aggregate order:1 not found").code).toBe("NOT_FOUND");
  });
});
