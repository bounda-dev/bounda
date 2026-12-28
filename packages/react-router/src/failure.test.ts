import {
  type CommandPayloadArgs,
  ConcurrencyError,
  DomainError,
  IdempotencyKeyConflictError,
  IdempotentAnswerErasedError,
  ProcessingRestrictedError,
  type RejectFunction,
  type Rejection,
  RestoreUnreconciledError,
  SchemaAheadError,
  TenantForgottenError,
  TenantFrozenError,
  ValidationError,
} from "@bounda-dev/core";
import { createTestApp } from "@bounda-dev/core/testing";
import { describe, expect, it } from "vitest";
import { failure } from "./failure.ts";

const rejection = { code: "AlreadyPlaced", message: "Order o-1 was already placed" } as Rejection;

const registry = {
  aggregates: {
    order: {
      state: { initialState: {} },
      events: {},
      commands: {
        placeOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            rejections: () => ({ AlreadyPlaced: "Order already placed" }),
            handler: ({ reject }: { reject: RejectFunction<"AlreadyPlaced"> }) =>
              reject("AlreadyPlaced"),
          },
        },
        noteOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            rejections: () => ({ Closed: "Notes are closed" }),
            handler: () => {
              throw new DomainError(rejection);
            },
          },
        },
      },
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {},
};

describe("failure", () => {
  it("answers a payload that does not validate with a 400 and its issues", () => {
    const issues = [{ path: ["email"], message: "Invalid email" }];
    const answer = failure(new ValidationError("Invalid command RegisterUser", issues));
    expect(answer.data).toEqual({ error: "Invalid command RegisterUser", issues });
    expect(answer.init).toEqual({ status: 400 });
  });

  it("answers a command's rejection with a 409 and its code", () => {
    const answer = failure(new DomainError(rejection));
    expect(answer.data).toEqual({
      error: "Order o-1 was already placed",
      issues: [],
      rejected: "AlreadyPlaced",
    });
    expect(answer.init).toEqual({ status: 409 });
  });

  it("answers a command refused for a restricted person with a 409", () => {
    const answer = failure(new ProcessingRestrictedError("c-1"));
    expect(answer.data).toEqual({
      error: "The processing of this person's data is restricted",
      issues: [],
    });
    expect(answer.init).toEqual({ status: 409 });
  });

  it("answers a reused idempotency key with a 422", () => {
    const answer = failure(
      new IdempotencyKeyConflictError({ idempotencyKey: "req-1", commandType: "PlaceOrder" }),
    );
    expect(answer.data).toEqual({
      error:
        'Idempotency key "req-1" was already used for a command other than PlaceOrder with this payload',
      issues: [],
    });
    expect(answer.init).toEqual({ status: 422 });
  });

  it("answers a key whose answer was erased with a 410, whether the error comes as a class or a code", () => {
    const answer = failure(
      new IdempotentAnswerErasedError({ idempotencyKey: "req-1", commandType: "PlaceOrder" }),
    );
    expect(answer.data).toEqual({
      error:
        "The idempotency key was used for a command whose answer was erased with personal data, so PlaceOrder does not run under it",
      issues: [],
    });
    expect(answer.init).toEqual({ status: 410 });
    const plain = failure(Object.assign(new Error("erased"), { code: "IDEMPOTENT_ANSWER_ERASED" }));
    expect(plain.init).toEqual({ status: 410 });
  });

  it("answers a forgotten tenant with a 410, whether the error comes as a class or a code", () => {
    const answer = failure(new TenantForgottenError("acme", "2026-01-01T00:00:00.000Z"));
    expect(answer.data).toEqual({
      error: "Tenant acme was forgotten at 2026-01-01T00:00:00.000Z",
      issues: [],
    });
    expect(answer.init).toEqual({ status: 410 });
    const plain = failure(Object.assign(new Error("gone"), { code: "TENANT_FORGOTTEN" }));
    expect(plain.init).toEqual({ status: 410 });
  });

  it("answers a frozen tenant with a 423, whether the error comes as a class or a code", () => {
    const answer = failure(new TenantFrozenError("acme", "2026-01-01T00:00:00.000Z"));
    expect(answer.data).toEqual({
      error: "Tenant acme is frozen since 2026-01-01T00:00:00.000Z: it takes no write",
      issues: [],
    });
    expect(answer.init).toEqual({ status: 423 });
    const plain = failure(Object.assign(new Error("frozen"), { code: "TENANT_FROZEN" }));
    expect(plain.init).toEqual({ status: 423 });
  });

  it("answers an event newer code wrote with a 503, whether the error comes as a class or a code", () => {
    const error = new SchemaAheadError({
      eventId: "e-1",
      aggregateType: "order",
      aggregateId: "o-1",
      type: "OrderPlaced",
      position: 7,
      schemaVersion: 3,
      known: 2,
    });
    const answer = failure(error);
    expect(answer.data).toEqual({ error: error.message, issues: [] });
    expect(answer.init).toEqual({ status: 503 });
    const plain = failure(Object.assign(new Error("ahead"), { code: "SCHEMA_AHEAD" }));
    expect(plain.init).toEqual({ status: 503 });
  });

  it("answers a command refused while a restored database waits for the forget ledger with a 503", () => {
    const error = new RestoreUnreconciledError();
    const answer = failure(error);
    expect(answer.data).toEqual({ error: error.message, issues: [] });
    expect(answer.init).toEqual({ status: 503 });
  });

  it("answers the refusals a Durable Object sends back, which arrive as plain errors with their code", () => {
    const issues = [{ path: ["total"], message: "Expected number" }];
    const invalid = failure(
      Object.assign(new Error("Invalid command PlaceOrder"), {
        name: "ValidationError",
        code: "VALIDATION_FAILED",
        issues,
      }),
    );
    expect(invalid.data).toEqual({ error: "Invalid command PlaceOrder", issues });
    expect(invalid.init).toEqual({ status: 400 });
    const rejected = failure(
      Object.assign(new Error("Order o-1 was already placed"), {
        name: "DomainError",
        code: "DOMAIN_ERROR",
        rejected: "AlreadyPlaced",
      }),
    );
    expect(rejected.data).toEqual({
      error: "Order o-1 was already placed",
      issues: [],
      rejected: "AlreadyPlaced",
    });
    expect(rejected.init).toEqual({ status: 409 });
    const conflict = Object.assign(new Error("Conflict"), { code: "CONCURRENCY_CONFLICT" });
    expect(() => failure(conflict)).toThrow(conflict);
  });

  it("rethrows anything else, for the route's ErrorBoundary", () => {
    const conflict = new ConcurrencyError({
      streamId: "order:o-1",
      expectedVersion: 1,
      actualVersion: 2,
    });
    expect(() => failure(conflict)).toThrow(conflict);
    const bug = new TypeError("boom");
    expect(() => failure(bug)).toThrow(bug);
    const thrown = (value: unknown): unknown => {
      try {
        return failure(value);
      } catch (error) {
        return error;
      }
    };
    expect(thrown("boom")).toBe("boom");
    expect(thrown(null)).toBeNull();
  });

  it("answers only the command's own rejection, and rethrows another command's it let through", async () => {
    const { app } = await createTestApp({ registry });
    const answer = await app.commands.placeOrder({ orderId: "o-1" }).catch(failure);
    expect(answer).toMatchObject({
      data: { error: "Order already placed", rejected: "AlreadyPlaced" },
      init: { status: 409 },
    });
    const thrown = await app.commands
      .noteOrder({ orderId: "o-1" })
      .catch((error: unknown) => error);
    expect(() => failure(thrown)).toThrow(thrown as Error);
    expect(thrown).toMatchObject({ code: "FOREIGN_REJECTION" });
    await app.stop();
  });
});
