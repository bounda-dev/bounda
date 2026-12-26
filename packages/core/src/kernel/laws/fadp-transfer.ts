import {
  DATA_AREAS,
  type DataLocation,
  type LegalRegime,
  regimeOf,
} from "../../modules/data-location.ts";
import type { FadpStoreTransfer } from "../../modules/fadp.ts";
import {
  FADP_ADEQUATE_COUNTRIES,
  FADP_PARTIAL_ADEQUACY,
  FADP_STORE_SAFEGUARDS,
  FADP_TRANSFER_ARTICLES,
  FADP_TRANSFER_SAFEGUARDS,
  type FadpPartialAdequacyDecision,
  type FadpRecipient,
  type FadpStoreSafeguard,
  type FadpTransferSafeguard,
} from "../../modules/fadp-transfer.ts";
import type { CountryCode } from "../../modules/recipient.ts";
import type { PlacedStore, ReadRecipientArgs } from "./law.ts";
import { type Transfers, transfersOf } from "./territory.ts";

// The countries of the European Economic Area are one regime, as a location in it is told of.
const ADEQUATE: ReadonlySet<string> = new Set(["EEA", ...FADP_ADEQUATE_COUNTRIES]);
const PARTIAL: ReadonlyMap<string, FadpPartialAdequacyDecision> = new Map(
  Object.entries(FADP_PARTIAL_ADEQUACY),
);

const base = transfersOf({
  within: "CH",
  isAdequate: (regime) => ADEQUATE.has(regime),
  partialOf: (regime) => PARTIAL.get(regime) ?? null,
  safeguards: FADP_TRANSFER_SAFEGUARDS,
  storeSafeguards: FADP_STORE_SAFEGUARDS,
  partialSafeguards: [...PARTIAL.values()].map(({ safeguard }) => safeguard),
  articles: FADP_TRANSFER_ARTICLES,
  words: { territory: "Switzerland", authority: "the Swiss Federal Council" },
} satisfies Parameters<
  typeof transfersOf<FadpTransferSafeguard, FadpPartialAdequacyDecision, FadpStoreSafeguard>
>[0]);

// The areas within one country, which their regime names.
const countryIn = (location: DataLocation, regime: LegalRegime): CountryCode | null => {
  if (!DATA_AREAS.some((area) => area === location)) {
    return location.toUpperCase() as CountryCode;
  }
  return regime === "EEA" || regime === "anywhere" ? null : regime;
};

export interface FadpTransfers
  extends Omit<
    Transfers<FadpTransferSafeguard, FadpPartialAdequacyDecision, FadpStoreSafeguard>,
    "transferTo" | "recipient" | "storeTransfer"
  > {
  readonly recipient: (args: ReadRecipientArgs) => FadpRecipient;
  readonly storeTransfer: (storage: PlacedStore, store: PlacedStore) => FadpStoreTransfer | null;
}

const { transferTo, recipient, storeTransfer: _acrossRegimes, ...judged } = base;

export const fadpTransfers: FadpTransfers = {
  ...judged,
  recipient: (args) => {
    const { kind, transfer } = recipient(args);
    return {
      kind,
      transfer: transfer === null ? null : { ...transfer, country: args.country },
    };
  },
  // The act has each country named, so two of one regime are two places, which `storeTransfer` of
  // the other laws takes for one.
  storeTransfer: ({ location: where }, { location, safeguard }) => {
    if (location === undefined || where === undefined) return null;
    const regime = regimeOf(location);
    const country = countryIn(location, regime);
    const home = regimeOf(where);
    if ((country ?? regime) === (countryIn(where, home) ?? home)) return null;
    // A former store's nothing checks.
    const known = FADP_STORE_SAFEGUARDS.find((word) => word === safeguard);
    const transfer = transferTo(regime, known);
    return transfer === null ? null : { ...transfer, country };
  },
};
