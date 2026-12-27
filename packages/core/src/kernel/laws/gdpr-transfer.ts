import { isAdequate, type LegalRegime, partialAdequacyOf } from "../../modules/data-location.ts";
import {
  type CountryCode,
  PARTIAL_ADEQUACY,
  type PartialAdequacyDecision,
  type RecipientTransfer,
  STORE_SAFEGUARDS,
  type StoreSafeguard,
  TRANSFER_ARTICLES,
  TRANSFER_SAFEGUARDS,
  type TransferSafeguard,
} from "../../modules/recipient.ts";
import { regimeIn, type Transfers, transfersOf } from "./territory.ts";

export const gdprTransfers: Transfers<TransferSafeguard, PartialAdequacyDecision, StoreSafeguard> =
  transfersOf({
    within: "EEA",
    isAdequate,
    partialOf: partialAdequacyOf,
    safeguards: TRANSFER_SAFEGUARDS,
    storeSafeguards: STORE_SAFEGUARDS,
    partialSafeguards: Object.values(PARTIAL_ADEQUACY).map(({ safeguard }) => safeguard),
    articles: TRANSFER_ARTICLES,
    words: {
      territory: "the European Economic Area",
      authority: "the European Commission",
      occasional: "occasional transfers",
    },
  });

export interface TransferToFunction {
  (regime: LegalRegime, safeguard: TransferSafeguard | undefined): RecipientTransfer | null;
}

export const transferTo: TransferToFunction = gdprTransfers.transferTo;

export interface RecipientTransferOfFunction {
  (country: CountryCode, safeguard: TransferSafeguard | undefined): RecipientTransfer | null;
}

export const recipientTransferOf: RecipientTransferOfFunction = (country, safeguard) =>
  transferTo(regimeIn(country), safeguard);
