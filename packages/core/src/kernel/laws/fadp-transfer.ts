import {
  FADP_ADEQUATE_COUNTRIES,
  FADP_PARTIAL_ADEQUACY,
  FADP_STORE_SAFEGUARDS,
  FADP_TRANSFER_ARTICLES,
  FADP_TRANSFER_SAFEGUARDS,
  type FadpPartialAdequacyDecision,
  type FadpStoreSafeguard,
  type FadpTransferSafeguard,
} from "../../modules/fadp-transfer.ts";
import { type TransfersByCountry, transfersByCountryOf } from "./transfers-by-country.ts";

// The countries of the European Economic Area are one regime, as a location in it is told of.
const ADEQUATE: ReadonlySet<string> = new Set(["EEA", ...FADP_ADEQUATE_COUNTRIES]);
const PARTIAL: ReadonlyMap<string, FadpPartialAdequacyDecision> = new Map(
  Object.entries(FADP_PARTIAL_ADEQUACY),
);

export const fadpTransfers: TransfersByCountry<
  FadpTransferSafeguard,
  FadpPartialAdequacyDecision,
  FadpStoreSafeguard
> = transfersByCountryOf({
  within: "CH",
  isAdequate: (regime) => ADEQUATE.has(regime),
  partialOf: (regime) => PARTIAL.get(regime) ?? null,
  safeguards: FADP_TRANSFER_SAFEGUARDS,
  storeSafeguards: FADP_STORE_SAFEGUARDS,
  partialSafeguards: [...PARTIAL.values()].map(({ safeguard }) => safeguard),
  articles: FADP_TRANSFER_ARTICLES,
  words: {
    territory: "Switzerland",
    authority: "the Swiss Federal Council",
    occasional: "occasional transfers",
  },
});
