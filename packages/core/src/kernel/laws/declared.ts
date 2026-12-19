import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { PRIVACY_LAWS, type PrivacyLaw } from "../../modules/law.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { gdpr } from "./gdpr.ts";
import type { Law } from "./law.ts";

const BY_NAME: Readonly<Record<PrivacyLaw, Law>> = { gdpr };

const isPrivacyLaw = (name: unknown): name is PrivacyLaw =>
  PRIVACY_LAWS.includes(name as PrivacyLaw);

export interface LawsOfFunction {
  (module: Pick<PersonalDataModule, "laws"> | undefined): readonly Law[];
}

/**
 * The laws the app is under, in the order `bounda.personal-data.ts` declares them: the GDPR alone
 * without one. Throws `ConfigurationError` for what the types would have refused.
 */
export const lawsOf: LawsOfFunction = (module) => {
  if (module === undefined) return [gdpr];
  const laws: unknown = module.laws;
  if (!Array.isArray(laws) || laws.length === 0) {
    throw new ConfigurationError(
      `bounda.personal-data.ts must export laws, the privacy laws the app is under, at least one of ${describeNames(PRIVACY_LAWS)}`,
    );
  }
  return laws.map((name: unknown, index) => {
    if (!isPrivacyLaw(name)) {
      throw new ConfigurationError(
        `bounda.personal-data.ts: laws names ${JSON.stringify(name)}, which Bounda does not admit; it admits ${describeNames(PRIVACY_LAWS)}`,
      );
    }
    if (laws.indexOf(name) !== index) {
      throw new ConfigurationError(`bounda.personal-data.ts: laws names "${name}" twice`);
    }
    return BY_NAME[name];
  });
};
