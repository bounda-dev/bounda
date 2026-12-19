import {
  isAdequate,
  type LegalRegime,
  partialAdequacyOf,
  regimeOf,
} from "../../modules/data-location.ts";
import type { StoreTransfer } from "../../modules/gdpr.ts";
import {
  type CountryCode,
  type PartialAdequacy,
  type RecipientTransfer,
  TRANSFER_ARTICLES,
  type TransferSafeguard,
} from "../../modules/recipient.ts";
import type { PlacedStore } from "./law.ts";

export interface TransferToFunction {
  <Safeguard extends TransferSafeguard>(
    regime: LegalRegime,
    safeguard: Safeguard | undefined,
  ): (RecipientTransfer & { readonly safeguard: "adequacy" | Safeguard }) | null;
}

const partialAdequacyFor = (regime: LegalRegime, safeguard: string): PartialAdequacy | null => {
  const partial = partialAdequacyOf(regime);
  if (partial === null || partial.safeguard !== safeguard) return null;
  const { decision, celex, covers, condition } = partial;
  return { decision, celex, covers, condition };
};

// What keeping or sending data under a regime rests on: `null` when it is no transfer, in the
// European Economic Area, and when nothing declared allows it, which every start refuses, but a
// former store's nothing checks.
export const transferTo: TransferToFunction = (regime, safeguard) => {
  if (regime === "EEA") return null;
  const ground = safeguard ?? (isAdequate(regime) ? "adequacy" : null);
  if (ground === null) return null;
  return {
    safeguard: ground,
    article: TRANSFER_ARTICLES[ground],
    regime,
    partialAdequacy: partialAdequacyFor(regime, ground),
  };
};

export interface RecipientTransferOfFunction {
  (country: CountryCode, safeguard: TransferSafeguard | undefined): RecipientTransfer | null;
}

export const recipientTransferOf: RecipientTransferOfFunction = (country, safeguard) =>
  transferTo(regimeOf(country.toLowerCase() as Lowercase<CountryCode>), safeguard);

export interface StoreTransferFunction {
  (storage: PlacedStore, store: PlacedStore): StoreTransfer | null;
}

// Nothing tells a transfer where the store or the storage declares no location.
export const storeTransfer: StoreTransferFunction = (
  { location: where },
  { location, safeguard },
) => {
  if (location === undefined || where === undefined) return null;
  const regime = regimeOf(location);
  return regime === regimeOf(where) ? null : transferTo(regime, safeguard);
};
