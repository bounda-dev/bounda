import {
  UK_ADEQUATE_COUNTRIES,
  UK_PARTIAL_ADEQUACY,
  UK_STORE_SAFEGUARDS,
  UK_TRANSFER_ARTICLES,
  UK_TRANSFER_SAFEGUARDS,
  type UkPartialAdequacyDecision,
  type UkStoreSafeguard,
  type UkTransferSafeguard,
} from "../../modules/uk-transfer.ts";
import { type Transfers, transfersOf } from "./territory.ts";

// The countries of the European Economic Area are one regime, as a location in it is told of.
const ADEQUATE: ReadonlySet<string> = new Set(["EEA", ...UK_ADEQUATE_COUNTRIES]);
const PARTIAL: ReadonlyMap<string, UkPartialAdequacyDecision> = new Map(
  Object.entries(UK_PARTIAL_ADEQUACY),
);

export const ukTransfers: Transfers<
  UkTransferSafeguard,
  UkPartialAdequacyDecision,
  UkStoreSafeguard
> = transfersOf({
  within: "GB",
  isAdequate: (regime) => ADEQUATE.has(regime),
  partialOf: (regime) => PARTIAL.get(regime) ?? null,
  safeguards: UK_TRANSFER_SAFEGUARDS,
  storeSafeguards: UK_STORE_SAFEGUARDS,
  partialSafeguards: [...PARTIAL.values()].map(({ safeguard }) => safeguard),
  articles: UK_TRANSFER_ARTICLES,
  words: {
    territory: "the United Kingdom",
    authority: "the United Kingdom",
    occasional: "occasional transfers",
  },
});
