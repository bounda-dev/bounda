import { lawsNamed } from "../kernel/laws/declared.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import { judgePlacement, type PlacedArgs } from "./placement.ts";

export interface CheckPlacementArgs extends PlacedArgs {
  /**
   * The privacy laws the app is under, as `bounda.personal-data.ts` names them, `["gdpr"]` without
   * that file: each judges the placement. An empty list has no law judge it, and only what no law
   * is needed for is refused, which is for code that runs before the app's laws are known and is
   * followed by a start that judges with them.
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
 * takes one. Also refuses a law Bounda does not admit.
 */
export const checkPlacement: CheckPlacementFunction = ({ laws, ...placed }) =>
  judgePlacement({ ...placed, laws: lawsNamed(laws) });
