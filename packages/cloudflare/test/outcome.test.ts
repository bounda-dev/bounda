import {
  CategoryAheadError,
  CommandAheadError,
  DomainError,
  ForgetLedgerUnavailableError,
  NotFoundError,
  type Rejection,
  SchemaAheadError,
  ValidationError,
} from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { type RpcRefusal, refused, settle, unwrap } from "../src/outcome.ts";

const issues = [{ path: ["total"], message: "Expected number" }];

const ahead = {
  eventId: "e-1",
  aggregateType: "order",
  aggregateId: "o-1",
  type: "OrderPlaced",
  position: 7,
  schemaVersion: 3,
  known: 2,
};

describe("settle", () => {
  it("answers the value of work that succeeds", async () => {
    expect(await settle(async () => 42)).toStrictEqual({ ok: true, value: 42 });
  });

  it("answers a refusal with only the fields its error carries", async () => {
    expect(
      await settle(() => Promise.reject(new NotFoundError('Unknown query "nope"'))),
    ).toStrictEqual({
      ok: false,
      refusal: { name: "NotFoundError", code: "NOT_FOUND", message: 'Unknown query "nope"' },
    });
    expect(
      await settle(() => Promise.reject(new ValidationError("Invalid payload", issues))),
    ).toStrictEqual({
      ok: false,
      refusal: {
        name: "ValidationError",
        code: "VALIDATION_FAILED",
        message: "Invalid payload",
        issues,
      },
    });
    expect(
      await settle(() =>
        Promise.reject(
          new DomainError({
            code: "AlreadyPlaced",
            message: "Order already placed",
          } as Rejection<"AlreadyPlaced">),
        ),
      ),
    ).toStrictEqual({
      ok: false,
      refusal: {
        name: "DomainError",
        code: "DOMAIN_ERROR",
        message: "Order already placed",
        rejected: "AlreadyPlaced",
      },
    });
    const withdrawing = new ForgetLedgerUnavailableError(new Error("down"), "refusal", "gone");
    expect(await settle(() => Promise.reject(withdrawing))).toStrictEqual({
      ok: false,
      refusal: {
        name: "ForgetLedgerUnavailableError",
        code: "FORGET_LEDGER_UNAVAILABLE",
        message: withdrawing.message,
        refusal: "gone",
      },
    });
    const unavailable = new ForgetLedgerUnavailableError(new Error("down"));
    expect(await settle(() => Promise.reject(unavailable))).toStrictEqual({
      ok: false,
      refusal: {
        name: "ForgetLedgerUnavailableError",
        code: "FORGET_LEDGER_UNAVAILABLE",
        message: unavailable.message,
      },
    });
  });

  it("throws any other error as it is", async () => {
    const outage = new Error("storage is down");
    await expect(settle(() => Promise.reject(outage))).rejects.toBe(outage);
  });
});

describe("unwrap", () => {
  it("answers the value of a success", async () => {
    expect(await unwrap(Promise.resolve({ ok: true, value: 42 }))).toBe(42);
  });

  it("throws a refusal again with only the fields it carries", async () => {
    const thrown = async (refusal: object): Promise<Error> =>
      unwrap(Promise.resolve({ ok: false, refusal })).then(
        () => {
          throw new Error("expected a rejection");
        },
        (error: Error) => error,
      );
    const notFound = await thrown({ name: "NotFoundError", code: "NOT_FOUND", message: "Gone" });
    expect(notFound).toBeInstanceOf(Error);
    expect({ ...notFound, message: notFound.message }).toStrictEqual({
      name: "NotFoundError",
      code: "NOT_FOUND",
      message: "Gone",
    });
    const rejected = await thrown({
      name: "DomainError",
      code: "DOMAIN_ERROR",
      message: "Order already placed",
      issues,
      rejected: "AlreadyPlaced",
    });
    expect({ ...rejected, message: rejected.message }).toStrictEqual({
      name: "DomainError",
      code: "DOMAIN_ERROR",
      message: "Order already placed",
      issues,
      rejected: "AlreadyPlaced",
    });
    const withdrawing = await thrown({
      name: "ForgetLedgerUnavailableError",
      code: "FORGET_LEDGER_UNAVAILABLE",
      message: "The redaction was refused",
      refusal: "gone",
    });
    expect({ ...withdrawing, message: withdrawing.message }).toStrictEqual({
      name: "ForgetLedgerUnavailableError",
      code: "FORGET_LEDGER_UNAVAILABLE",
      message: "The redaction was refused",
      refusal: "gone",
    });
  });
});

describe("refused", () => {
  const since = "2026-01-01T00:00:00.000Z";

  it("throws an event newer code wrote again as the SchemaAheadError it was, with every field", async () => {
    const outcome = await settle(() => Promise.reject(new SchemaAheadError(ahead)));
    expect(outcome).toMatchObject({ ok: false, refusal: { code: "SCHEMA_AHEAD", ahead } });
    const error = refused((outcome as { readonly refusal: RpcRefusal }).refusal);
    expect(error).toBeInstanceOf(SchemaAheadError);
    expect({ ...error, message: error.message }).toStrictEqual({
      ...new SchemaAheadError(ahead),
      message: new SchemaAheadError(ahead).message,
    });
    const plain = refused({ name: "SchemaAheadError", code: "SCHEMA_AHEAD", message: "ahead" });
    expect(plain.constructor).toBe(Error);
    const other = refused({ name: "NotFoundError", code: "NOT_FOUND", message: "Gone", ahead });
    expect(other.constructor).toBe(Error);
  });

  it("throws keys of a category newer code declares again as the CategoryAheadError it was", async () => {
    const outcome = await settle(() => Promise.reject(new CategoryAheadError("health")));
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "SCHEMA_AHEAD", aheadCategory: "health" },
    });
    const error = refused((outcome as { readonly refusal: RpcRefusal }).refusal);
    expect(error).toBeInstanceOf(CategoryAheadError);
    expect({ ...error, message: error.message }).toStrictEqual({
      ...new CategoryAheadError("health"),
      message: new CategoryAheadError("health").message,
    });
    const other = refused({
      name: "NotFoundError",
      code: "NOT_FOUND",
      message: "Gone",
      aheadCategory: "health",
    });
    expect(other.constructor).toBe(Error);
  });

  it("throws a scheduled command newer code wrote again as the CommandAheadError it was", async () => {
    const command = { command: "PayOrder", schemaVersion: 3, known: 2 };
    const outcome = await settle(() => Promise.reject(new CommandAheadError(command)));
    expect(outcome).toMatchObject({
      ok: false,
      refusal: { code: "SCHEMA_AHEAD", aheadCommand: command },
    });
    const error = refused((outcome as { readonly refusal: RpcRefusal }).refusal);
    expect(error).toBeInstanceOf(CommandAheadError);
    expect({ ...error, message: error.message }).toStrictEqual({
      ...new CommandAheadError(command),
      message: new CommandAheadError(command).message,
    });
    const other = refused({
      name: "NotFoundError",
      code: "NOT_FOUND",
      message: "Gone",
      aheadCommand: command,
    });
    expect(other.constructor).toBe(Error);
  });

  it("throws a fence's refusal again as the error it was, and nothing else as one", () => {
    expect(
      refused({
        name: "TenantFrozenError",
        code: "TENANT_FROZEN",
        message: "frozen",
        fenced: { tenant: "acme", since },
      }),
    ).toMatchObject({ name: "TenantFrozenError", tenant: "acme", frozenAt: since });
    expect(
      refused({
        name: "TenantForgottenError",
        code: "TENANT_FORGOTTEN",
        message: "forgotten",
        fenced: { tenant: "acme", since },
      }),
    ).toMatchObject({ name: "TenantForgottenError", tenant: "acme", forgottenAt: since });
    for (const code of ["TENANT_FROZEN", "TENANT_FORGOTTEN"]) {
      const plain = refused({ name: "Error", code, message: "no fence" });
      expect(plain.constructor).toBe(Error);
      expect(plain).toMatchObject({ code, message: "no fence" });
    }
    const other = refused({
      name: "NotFoundError",
      code: "NOT_FOUND",
      message: "Gone",
      fenced: { tenant: "acme", since },
    });
    expect(other.constructor).toBe(Error);
    expect(other).toMatchObject({ name: "NotFoundError", code: "NOT_FOUND" });
  });
});
