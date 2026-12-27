import { lawsNamed } from "../kernel/laws/declared.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import { judgePlacement, type PlacedArgs } from "./placement.ts";

export interface CheckPlacementArgs extends PlacedArgs {
  /**
   * The privacy laws the app is under, as `bounda.personal-data.ts` names them, `["gdpr"]` without
   * that file: each judges the placement, and under several a law's refusal names it.
   */
  readonly laws: readonly PrivacyLaw[];
}

export interface CheckPlacementFunction {
  (args: CheckPlacementArgs): void;
}

/**
 * Refuses, with `ConfigurationError`, a store kept where the app may not keep it, as every runtime
 * does at boot for each read model's adapter, the tenant key store, the forget ledger and the key
 * wrapper. Whatever the laws: a location Bounda does not know, a safeguard without a location or
 * under a `storage` that declares none, a store that declares no location under one that does, and
 * a `storage` in `"global"`, which is in no jurisdiction to keep the app's data in. Under each of
 * `laws`: a safeguard that is no word the law has for a store, one where the law takes none, as
 * where keeping the data is no transfer, and none, or one the law does not admit there, where it
 * takes one. Also refuses `laws` that name none, one Bounda does not admit, or one twice.
 */
export const checkPlacement: CheckPlacementFunction = ({ laws: names, ...placed }) => {
  const laws = lawsNamed(names);
  judgePlacement({ ...placed, laws, active: laws });
};
