import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { PRIVACY_LAWS, type PrivacyLaw } from "../../modules/law.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import { ccpa } from "./ccpa.ts";
import { fadp } from "./fadp.ts";
import { gdpr } from "./gdpr.ts";
import type { Law } from "./law.ts";
import { lgpd } from "./lgpd.ts";
import { ukGdpr } from "./uk-gdpr.ts";

const BY_NAME: { readonly [Name in PrivacyLaw]: Law<Name> } = {
  gdpr,
  "uk-gdpr": ukGdpr,
  fadp,
  lgpd,
  ccpa,
};

const isPrivacyLaw = (name: unknown): name is PrivacyLaw =>
  PRIVACY_LAWS.includes(name as PrivacyLaw);

// The laws a module of Bounda's own tests is under beside those Bounda admits. Held here by the
// module and never read off it, so nothing an app hands over names a law of its own: such a law
// would answer for nothing Bounda checked.
const beside = new WeakMap<object, ReadonlyMap<string, Law>>();

export interface BringLawsFunction {
  (module: object, laws: readonly Law[]): void;
}

export const bringLaws: BringLawsFunction = (module, laws) => {
  beside.set(module, new Map(laws.map((law) => [law.name, law])));
};

export interface LawsNamedFunction {
  (names: readonly PrivacyLaw[]): readonly Law[];
}

// The laws of those names, for code that is handed the names of the laws the app is under. Throws
// `ConfigurationError` for what the types would have refused, no list and a law Bounda does not
// admit, for an empty list, which would leave every store unjudged, and for a law named twice.
export const lawsNamed: LawsNamedFunction = (names) => {
  const given: unknown = names;
  if (!Array.isArray(given) || given.length === 0) {
    throw new ConfigurationError(
      `laws must be a list of the privacy laws the app is under, at least one of ${describeNames(PRIVACY_LAWS)}, not ${JSON.stringify(given)}`,
    );
  }
  return given.map((name: unknown, index) => {
    if (!isPrivacyLaw(name)) {
      throw new ConfigurationError(
        `laws names ${JSON.stringify(name)}, which Bounda does not admit; it admits ${describeNames(PRIVACY_LAWS)}`,
      );
    }
    if (given.indexOf(name) !== index) {
      throw new ConfigurationError(`laws names "${name}" twice`);
    }
    return BY_NAME[name];
  });
};

export interface LawsGivenArgs {
  // The app's registry, for a caller that loaded it: its declaration names the laws.
  readonly registry?: Pick<Registry, "personalData"> | undefined;
  // Their names, for a caller that did not.
  readonly laws?: readonly PrivacyLaw[] | undefined;
}

export interface LawsGivenFunction {
  (args: LawsGivenArgs): readonly Law[];
}

// The laws a caller outside a running app judges a placement under: its registry's, those it
// names, or the GDPR alone, as an app without `bounda.personal-data.ts` is under everywhere else.
// No caller judges under none.
export const lawsGiven: LawsGivenFunction = ({ registry, laws }) => {
  if (registry !== undefined) return lawsOf(registry.personalData);
  return laws === undefined ? [gdpr] : lawsNamed(laws);
};

export interface PrivacyLawsOfArgs {
  /**
   * The app's registry, for a caller that has it: its `bounda.personal-data.ts` names the laws, the
   * GDPR alone when it has no such file.
   */
  readonly registry?: Pick<Registry, "personalData"> | undefined;
  /**
   * Their names, for a caller without the registry.
   */
  readonly laws?: readonly PrivacyLaw[] | undefined;
}

export interface PrivacyLawsOfFunction {
  (args?: PrivacyLawsOfArgs): readonly PrivacyLaw[];
}

/**
 * The privacy laws an app is under, by name, for a host or tooling that hands them on as `laws`
 * before any app starts: those the `registry` declares; without a registry, `laws`; without
 * either, the GDPR alone, as an app without a `bounda.personal-data.ts` is under. Throws
 * `ConfigurationError`, as the app's start does, for a declaration that exports no `laws`, and for
 * `laws` that name none, one Bounda does not admit, or one twice.
 */
export const privacyLawsOf: PrivacyLawsOfFunction = (args = {}) =>
  lawsGiven(args).map(({ name }) => name);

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
  const brought = beside.get(module);
  return laws.map((name: unknown, index) => {
    const law = brought?.get(name as string) ?? (isPrivacyLaw(name) ? BY_NAME[name] : undefined);
    if (law === undefined) {
      throw new ConfigurationError(
        `bounda.personal-data.ts: laws names ${JSON.stringify(name)}, which Bounda does not admit; it admits ${describeNames(PRIVACY_LAWS)}`,
      );
    }
    if (laws.indexOf(name) !== index) {
      throw new ConfigurationError(`bounda.personal-data.ts: laws names "${name}" twice`);
    }
    return law;
  });
};
