import type { Storage } from "../../adapter/adapter.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { TenantForgottenError } from "../../contracts/errors.ts";
import { TENANT_CHECK_INTERVAL_MS } from "../personal-data/forgotten-tenant.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { guardClient } from "../personal-data/tenant-guard.ts";
import type { Lifecycle } from "./lifecycle.ts";

export interface CreateTenantLivenessArgs {
  readonly hierarchy: KeyHierarchy | null;
  readonly written: Pick<Storage, "tenancy">;
  readonly lifecycle: Pick<Lifecycle, "entering" | "enterForgotten">;
  // `at`: when the tenant was forgotten, as this instance last saw it, for when its keys have not
  // read the forgetting yet.
  readonly forgottenError: (at?: string) => TenantForgottenError;
  readonly clock: Clock;
}

export interface TenantLiveness {
  // Rejects with `TenantForgottenError` once the tenant is forgotten, here or by another instance.
  ensureLive(): Promise<void>;
  onTenantForgotten(error: TenantForgottenError): void;
  guarded<T>(value: T): T;
}

export interface CreateTenantLivenessFunction {
  (args: CreateTenantLivenessArgs): TenantLiveness;
}

export const createTenantLiveness: CreateTenantLivenessFunction = ({
  hierarchy,
  written,
  lifecycle: { entering, enterForgotten },
  forgottenError,
  clock,
}) => {
  const enterQuietly = (keys: NonNullable<typeof hierarchy>): void => {
    enterForgotten(keys).catch(() => undefined);
  };
  // Whether the tenant was forgotten, read from the database's binding at most once every
  // `TENANT_CHECK_INTERVAL_MS`: another instance's forgetting is seen within that time.
  let checkedAt = Number.NEGATIVE_INFINITY;
  let forgottenAt: string | undefined;
  const ensureLive = async (): Promise<void> => {
    if (hierarchy === null) return;
    if (entering() !== null) throw forgottenError(forgottenAt);
    const now = clock.now().getTime();
    if (now >= checkedAt && now - checkedAt < TENANT_CHECK_INTERVAL_MS) return;
    checkedAt = now;
    const binding = await written.tenancy.get();
    if (hierarchy.tenantKeys.forgotten() !== null || binding?.forgottenAt != null) {
      forgottenAt = binding?.forgottenAt ?? undefined;
      enterQuietly(hierarchy);
      throw forgottenError(forgottenAt);
    }
  };
  // What a call that ran into the tenant's forgetting does, as another instance's makes a key
  // operation throw: enters it here too.
  const onTenantForgotten = (error: TenantForgottenError): void => {
    if (hierarchy === null) return;
    forgottenAt = error.forgottenAt;
    enterQuietly(hierarchy);
  };
  const guarded: <T>(value: T) => T =
    hierarchy === null
      ? (value) => value
      : guardClient({ ensureLive, onForgotten: onTenantForgotten });
  return { ensureLive, onTenantForgotten, guarded };
};
