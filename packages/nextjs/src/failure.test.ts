import {
  ConcurrencyError,
  DomainError,
  type Rejection,
  TenantFrozenError,
  ValidationError,
} from "@bounda-dev/core";
import { redirect } from "next/navigation.js";
import { describe, expect, it } from "vitest";
import { failure } from "./failure.ts";

const thrownBy = (call: () => unknown): unknown => {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error("it did not throw");
};

describe("failure", () => {
  it("gives a payload that does not validate the messages of each field, by its path", () => {
    const answer = failure(
      new ValidationError("Invalid command PlaceOrder", [
        { path: ["email"], message: "Invalid email" },
        { path: ["address", "city"], message: "Required" },
        { path: ["lines", 0, "quantity"], message: "Too small" },
        { path: ["email"], message: "Too long" },
        { path: [], message: "Unrecognized key" },
      ]),
    );
    expect(answer).toStrictEqual({
      message: "Invalid command PlaceOrder",
      errors: {
        email: ["Invalid email", "Too long"],
        "address.city": ["Required"],
        "lines.0.quantity": ["Too small"],
        "": ["Unrecognized key"],
      },
    });
  });

  it("takes any key a payload may have for a field", () => {
    const { errors } = failure(
      new ValidationError("Invalid command TagOrder", [
        { path: ["constructor"], message: "Too long" },
        { path: ["__proto__"], message: "Too short" },
      ]),
    );
    expect(Object.entries(errors)).toEqual([
      ["constructor", ["Too long"]],
      ["__proto__", ["Too short"]],
    ]);
    expect(Object.getPrototypeOf(errors)).toBe(Object.prototype);
  });

  it("gives a command's rejection its code", () => {
    const rejection = { code: "AlreadyPlaced", message: "Already placed" } as Rejection;
    expect(failure(new DomainError(rejection))).toStrictEqual({
      message: "Already placed",
      errors: {},
      rejected: "AlreadyPlaced",
    });
  });

  it("gives any other refusal its message alone", () => {
    const frozen = new TenantFrozenError("acme", "2026-01-01T00:00:00.000Z");
    expect(failure(frozen)).toStrictEqual({ message: frozen.message, errors: {} });
  });

  it("rethrows anything else as it came, what redirect throws included", () => {
    const conflict = new ConcurrencyError({
      streamId: "order:o-1",
      expectedVersion: 1,
      actualVersion: 2,
    });
    const redirected = thrownBy(() => redirect("/orders/o-1"));
    for (const error of [conflict, redirected, new TypeError("boom"), "boom", null]) {
      expect(thrownBy(() => failure(error))).toBe(error);
    }
  });
});
