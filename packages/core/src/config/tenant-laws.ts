import { ConfigurationError } from "../contracts/errors.ts";
import type { Law } from "../kernel/laws/law.ts";
import { describeNames } from "./ports.ts";

export interface TenantLawsOfArgs {
  // What the configuration gives as `runtime.personalData.laws`, unchecked.
  readonly given: unknown;
  // Those `bounda.personal-data.ts` declares.
  readonly laws: readonly Law[];
  // `null` where no tenant is known, as in a Worker or a walk of every tenant.
  readonly tenant: string | null;
}

export interface TenantLawsOfFunction {
  (args: TenantLawsOfArgs): readonly Law[];
}

// The laws the tenant is under, in the order the app declares them: every one where the
// configuration gives none, and where it is a function and nobody says of which tenant. Throws
// `ConfigurationError` for what the types would have refused, since a law left out by a mistake is
// one whose rights the tenant's people lose.
export const tenantLawsOf: TenantLawsOfFunction = ({ given, laws, tenant }) => {
  const asked = typeof given === "function";
  if (asked && tenant === null) return laws;
  const said: unknown = asked ? given({ tenant }) : given;
  if (said === undefined) return laws;
  const at = `runtime.personalData.laws${asked ? `, for tenant ${JSON.stringify(tenant)},` : ""}`;
  const declared = laws.map(({ name }) => name as string);
  const known = describeNames(declared);
  if (said instanceof Promise) {
    // Refused here, so that nothing else is told of its rejection.
    said.catch(() => {});
    throw new ConfigurationError(`${at} must be told at once, not by a promise`);
  }
  if (!Array.isArray(said) || said.length === 0) {
    const none = asked ? "return nothing" : "leave it out";
    throw new ConfigurationError(
      `${at} must name at least one of the laws bounda.personal-data.ts declares, ${known}, not ${JSON.stringify(said)}: ${none} for every one of them`,
    );
  }
  for (const [index, name] of said.entries()) {
    if (!declared.includes(name)) {
      throw new ConfigurationError(
        `${at} names ${JSON.stringify(name)}, which bounda.personal-data.ts does not declare: it declares ${known}, and a tenant is under some of those or all`,
      );
    }
    if (said.indexOf(name) !== index) throw new ConfigurationError(`${at} names "${name}" twice`);
  }
  return laws.filter(({ name }) => said.includes(name));
};
