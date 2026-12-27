import type { DeadLetter } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { formatLetter, formatRetried } from "./dead-letter-output.ts";

const letter: DeadLetter = {
  id: "dl-1",
  kind: "process",
  handler: "order.orderPayment",
  eventId: "e-1",
  eventType: "OrderPaid",
  aggregateType: "order",
  aggregateId: "o-1",
  person: null,
  errorType: "terminal",
  errorName: "ValidationError",
  errorCode: "VALIDATION_FAILED",
  errorMessage: "payment provider says no",
  attempts: 1,
  firstFailedAt: "2026-01-01T00:00:00.000Z",
  lastFailedAt: "2026-01-01T00:00:00.000Z",
  status: "failed",
};

describe("dead letter output", () => {
  it("names the error, its code when it has one, and its message when it opens", () => {
    const { errorCode: _code, ...uncoded } = letter;
    expect(formatLetter(letter).split("\n")[2]).toBe(
      "    ValidationError (VALIDATION_FAILED): payment provider says no",
    );
    expect(formatLetter({ ...uncoded, errorName: "Error" }).split("\n")[2]).toBe(
      "    Error: payment provider says no",
    );
    expect(formatLetter({ ...letter, person: "c-1", errorMessage: null }).split("\n")[2]).toBe(
      "    ValidationError (VALIDATION_FAILED)",
    );
  });

  it("says how many events are parked behind a process failure", () => {
    expect(formatLetter(letter)).toBe(
      [
        "dl-1  failed  process  order.orderPayment",
        "    OrderPaid on order:o-1, 1 attempt, last 2026-01-01T00:00:00.000Z (terminal)",
        "    ValidationError (VALIDATION_FAILED): payment provider says no",
      ].join("\n"),
    );
    expect(formatLetter({ ...letter, parked: 1, attempts: 2 })).toBe(
      [
        "dl-1  failed  process  order.orderPayment",
        "    OrderPaid on order:o-1, 2 attempts, last 2026-01-01T00:00:00.000Z (terminal)",
        "    ValidationError (VALIDATION_FAILED): payment provider says no",
        "    1 event is parked behind it; retrying it handles them in order",
      ].join("\n"),
    );
    expect(formatLetter({ ...letter, parked: 3 })).toContain("3 events are parked behind it");
    expect(formatLetter({ ...letter, eventId: "deadline:timeout", parked: 2 })).toContain(
      "2 events are parked behind it; retrying it times the process out and drops them",
    );
    expect(
      formatLetter({
        ...letter,
        eventId: "deadline:timeout",
        errorCode: "PROCESSING_RESTRICTED",
        parked: 2,
      }),
    ).toContain("2 events are parked behind it; retrying it handles them in order");
  });

  it("says when a resolved letter was retried or discarded", () => {
    const discarded = {
      ...letter,
      status: "discarded" as const,
      resolvedAt: "2026-09-23T08:00:00.000Z",
    };
    expect(formatLetter(discarded).split("\n")[0]).toBe(
      "dl-1  discarded 2026-09-23T08:00:00.000Z  process  order.orderPayment",
    );
    expect(formatLetter(letter).split("\n")[0]).toBe("dl-1  failed  process  order.orderPayment");
  });

  it("says when a retry stopped because the process failed again", () => {
    const retried = { ...letter, status: "retried" as const };
    expect(formatRetried(retried)).toBe(
      "retried dead letter dl-1: process order.orderPayment for OrderPaid",
    );
    expect(formatRetried({ ...retried, parked: 2 })).toBe(
      [
        "retried dead letter dl-1: process order.orderPayment for OrderPaid",
        "the process failed again; 2 steps still wait, starting with the new dead letter",
      ].join("\n"),
    );
    expect(formatRetried({ ...retried, parked: 1 })).toContain("1 step still waits");
  });
});
