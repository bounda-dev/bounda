import { ConfigurationError } from "../contracts/errors.ts";
import type { HostRejectionReason } from "../modules/audit.ts";

export interface TenantOfRequestArgs {
  /**
   * Names the tenant the request reaches.
   */
  readonly tenant: () => string | Promise<string>;
  /**
   * Records the refusal in the host log, as `hostLogOf` does.
   */
  readonly refuse: (reason: Extract<HostRejectionReason, "tenant-unresolved">) => Promise<void>;
}

export interface TenantOfRequestFunction {
  (args: TenantOfRequestArgs): Promise<string>;
}

// What was given in place of a name, by its type alone: a session handed over whole holds personal
// data, and the message reaches the logs.
const describe = (name: unknown): string => {
  if (name === "") return '""';
  return name === null ? "null" : typeof name;
};

/**
 * The tenant a request reaches, as `tenant` names it. One that throws refuses the request, and so
 * does one that names it with anything but a non-empty string, with `ConfigurationError`: `refuse`
 * is awaited, then it rejects with what was thrown.
 */
export const tenantOfRequest: TenantOfRequestFunction = async ({ tenant, refuse }) => {
  try {
    const name: unknown = await tenant();
    if (typeof name === "string" && name !== "") return name;
    throw new ConfigurationError(
      `tenant must name the store of a request with a non-empty string, got ${describe(name)}`,
    );
  } catch (error) {
    await refuse("tenant-unresolved");
    throw error;
  }
};
