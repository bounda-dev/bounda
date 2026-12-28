import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import type { TenantForgottenError } from "../../contracts/errors.ts";
import { type CreateTenantLivenessArgs, createTenantLiveness } from "./tenant-liveness.ts";

const refusal = new Error("the tenant is forgotten");

// A tenant whose database is bound to nothing yet, as `keys` say it was forgotten or not.
const liveness = (forgottenByKeys: string | null) =>
  createTenantLiveness({
    hierarchy: {
      tenantKeys: { forgotten: () => forgottenByKeys },
    } as unknown as CreateTenantLivenessArgs["hierarchy"],
    written: {
      tenancy: { get: async () => null },
    } as unknown as CreateTenantLivenessArgs["written"],
    lifecycle: { entering: () => null, enterForgotten: async () => undefined as never },
    forgottenError: () => refusal as TenantForgottenError,
    clock: createFixedClock(),
  });

describe("createTenantLiveness", () => {
  it("goes by the tenant's keys for a database with no binding: live until they say it was forgotten", async () => {
    await expect(liveness(null).ensureLive()).resolves.toBeUndefined();
    await expect(liveness("2026-01-01T00:00:00.000Z").ensureLive()).rejects.toBe(refusal);
  });
});
