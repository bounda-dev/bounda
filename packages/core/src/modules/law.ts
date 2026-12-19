/**
 * A privacy law Bounda admits: one whose rights, articles, legal bases and transfers it knows how
 * to tell, as `bounda.personal-data.ts` names it in `laws`. `gdpr` is the General Data Protection
 * Regulation, Regulation (EU) 2016/679.
 */
export type PrivacyLaw = "gdpr";

/**
 * Every law Bounda admits.
 */
export const PRIVACY_LAWS: readonly PrivacyLaw[] = ["gdpr"];

// Every list of `All` that names at least one and none twice.
type Distinct<All extends string, Each extends string = All> = Each extends All
  ?
      | readonly [Each]
      | ([Exclude<All, Each>] extends [never]
          ? never
          : readonly [Each, ...Distinct<Exclude<All, Each>>])
  : never;

/**
 * What `bounda.personal-data.ts` exports as `laws`: the privacy laws the app is under, at least one
 * and none twice. `exportPersonalData`, a tenant's export, the record of processing and
 * `recipientsOf` say under each one's name, in `laws`, what that law says of what they tell. An app
 * without a `bounda.personal-data.ts` is under the GDPR.
 */
export type PersonalDataLaws = Distinct<PrivacyLaw>;
