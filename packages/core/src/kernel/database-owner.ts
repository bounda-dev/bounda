import type { Tenancy, TenancyStore } from "../adapter/storage/tenancy-store.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { runtimeText } from "./shared/runtime-text.ts";

// The `store` of a database bound to its tenant by an app without keys: no tenant key names it.
export const NO_STORE = "";

export interface CheckOwnerFunction {
  (binding: Tenancy | null, tenant: string): void;
}

// Refuses a database bound to another tenant than the one the app serves.
export const checkOwner: CheckOwnerFunction = (binding, tenant) => {
  if (binding === null || binding.tenant === tenant) return;
  throw runtimeText(
    new ConfigurationError(
      `This database belongs to tenant ${binding.tenant}, and the app serves ${tenant}: give ${tenant} its own database, as a bounda.config.ts that is a function of the tenant does, or name ${binding.tenant} as the app's tenant, in BOUNDA_TENANT or --tenant`,
    ),
  );
};

export interface BindUnkeyedArgs {
  readonly tenancy: TenancyStore;
  readonly tenant: string;
  readonly at: Date;
}

export interface BindUnkeyedFunction {
  (args: BindUnkeyedArgs): Promise<void>;
}

// Binds the database of an app without a tenant key, whose record would bind it. Of two tenants
// that start on one database at once, only the one bound goes on.
export const bindUnkeyed: BindUnkeyedFunction = async ({ tenancy, tenant, at }) => {
  checkOwner(
    (await tenancy.get()) ??
      (await tenancy.bind({ tenant, store: NO_STORE, boundAt: at.toISOString() })),
    tenant,
  );
};
