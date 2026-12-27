import {
  DATA_AREAS,
  type DataLocation,
  type LegalRegime,
  regimeOf,
} from "../../modules/data-location.ts";
import type { CountryCode, RecipientKind } from "../../modules/recipient.ts";
import type { PlacedStore, ReadRecipientArgs } from "./law.ts";
import {
  type PartialDecision,
  type Territory,
  type Transfer,
  type Transfers,
  transfersOf,
} from "./territory.ts";

// The areas within one country, which their regime names.
const countryIn = (location: DataLocation, regime: LegalRegime): CountryCode | null => {
  if (!DATA_AREAS.some((area) => area === location)) {
    return location.toUpperCase() as CountryCode;
  }
  return regime === "EEA" || regime === "anywhere" ? null : regime;
};

interface Naming<Country> {
  readonly country: Country;
}

export interface TransfersByCountry<
  Safeguard extends string,
  Decision extends PartialDecision,
  Store extends Safeguard,
> extends Omit<
    Transfers<Safeguard, Decision, Store>,
    "transferTo" | "recipient" | "storeTransfer"
  > {
  readonly recipient: (args: ReadRecipientArgs) => {
    readonly kind: RecipientKind;
    readonly transfer: (Transfer<Safeguard, Decision> & Naming<CountryCode>) | null;
  };
  // `null` as the country of a store kept in an area.
  readonly storeTransfer: (
    storage: PlacedStore,
    store: PlacedStore,
  ) => (Transfer<Store, Decision> & Naming<CountryCode | null>) | null;
}

export interface TransfersByCountryOfFunction {
  <Safeguard extends string, Decision extends PartialDecision, Store extends Safeguard>(
    territory: Territory<Safeguard, Decision, Store>,
  ): TransfersByCountry<Safeguard, Decision, Store>;
}

// As `transfersOf`, of a law that has each country named: two of one regime are two places, which
// `storeTransfer` of the other laws takes for one.
export const transfersByCountryOf: TransfersByCountryOfFunction = (territory) => {
  const {
    transferTo,
    recipient,
    storeTransfer: _acrossRegimes,
    ...judged
  } = transfersOf(territory);
  return {
    ...judged,
    recipient: (args) => {
      const { kind, transfer } = recipient(args);
      return {
        kind,
        transfer: transfer === null ? null : { ...transfer, country: args.country },
      };
    },
    storeTransfer: ({ location: where }, { location, safeguard }) => {
      if (location === undefined || where === undefined) return null;
      const regime = regimeOf(location);
      const country = countryIn(location, regime);
      const home = regimeOf(where);
      if ((country ?? regime) === (countryIn(where, home) ?? home)) return null;
      // A former store's nothing checks.
      const known = territory.storeSafeguards.find((word) => word === safeguard);
      const transfer = transferTo(regime, known);
      return transfer === null ? null : { ...transfer, country };
    },
  };
};
