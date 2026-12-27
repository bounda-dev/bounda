import {
  LGPD_ADEQUATE_COUNTRIES,
  LGPD_STORE_SAFEGUARDS,
  LGPD_TRANSFER_ARTICLES,
  LGPD_TRANSFER_SAFEGUARDS,
  type LgpdStoreSafeguard,
  type LgpdTransferSafeguard,
} from "../../modules/lgpd-transfer.ts";
import { type TransfersByCountry, transfersByCountryOf } from "./transfers-by-country.ts";

// The countries of the European Economic Area are one regime, as a location in it is told of.
const ADEQUATE: ReadonlySet<string> = new Set(["EEA", ...LGPD_ADEQUATE_COUNTRIES]);

export const lgpdTransfers: TransfersByCountry<LgpdTransferSafeguard, never, LgpdStoreSafeguard> =
  transfersByCountryOf<LgpdTransferSafeguard, never, LgpdStoreSafeguard>({
    within: "BR",
    isAdequate: (regime) => ADEQUATE.has(regime),
    partialOf: () => null,
    safeguards: LGPD_TRANSFER_SAFEGUARDS,
    storeSafeguards: LGPD_STORE_SAFEGUARDS,
    partialSafeguards: [],
    articles: LGPD_TRANSFER_ARTICLES,
    words: {
      territory: "Brazil",
      authority: "the Brazilian data protection authority (ANPD)",
      occasional: "the transfers that need it",
    },
  });
