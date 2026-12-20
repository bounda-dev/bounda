import type { PrivacyLaw } from "../../modules/law.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { BESIDE } from "./declared.ts";
import { gdpr } from "./gdpr.ts";
import type { Law } from "./law.ts";

// A law for tests of an app under two: it admits and tells what the GDPR does, requires nothing
// kept, lets nothing outlive a forgetting and gives no objection.
export const keepsNothing: Law = {
  ...gdpr,
  name: "keeps-nothing" as PrivacyLaw,
  keeps: () => ({ obliged: false, request: false, objection: false }),
  objectable: () => false,
  pendsObjection: () => false,
};

export interface UnderFunction {
  (module: Omit<PersonalDataModule, "laws">, laws: readonly Law[]): PersonalDataModule;
}

// The module as an app under these laws would export it, in their order, bringing those Bounda
// does not admit.
export const under: UnderFunction = (module, laws) =>
  ({
    ...module,
    laws: laws.map(({ name }) => name),
    [BESIDE]: Object.fromEntries(laws.map((law) => [law.name, law])),
  }) as unknown as PersonalDataModule;
