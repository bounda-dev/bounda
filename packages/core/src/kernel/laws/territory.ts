import { ConfigurationError } from "../../contracts/errors.ts";
import { type LegalRegime, regimeOf } from "../../modules/data-location.ts";
import { type CountryCode, RECIPIENT_KINDS, type RecipientKind } from "../../modules/recipient.ts";
import type {
  PlacedStore,
  ReadPlacementArgs,
  ReadRecipientArgs,
  ReadStoreSafeguardArgs,
} from "./law.ts";

// A decision for some recipients of a country alone, with the safeguard that names it.
export interface PartialDecision {
  readonly safeguard: string;
  readonly decision: string;
  readonly covers: string;
  readonly condition: string;
}

// Where a law's own territory ends and what it says of sending data out of it.
export interface Territory<
  Safeguard extends string,
  Decision extends PartialDecision,
  Store extends Safeguard,
> {
  // The regime of the territory itself, sending data to which is no transfer.
  readonly within: LegalRegime;
  // Whether it takes the regime, another than its own, for adequate as a whole.
  readonly isAdequate: (regime: LegalRegime) => boolean;
  readonly partialOf: (regime: LegalRegime) => Decision | null;
  // Every safeguard it knows, those that name a partial decision among them, and those of a store.
  readonly safeguards: readonly Safeguard[];
  readonly storeSafeguards: readonly Store[];
  readonly partialSafeguards: readonly string[];
  readonly articles: Readonly<Record<"adequacy" | Safeguard, string>>;
  readonly words: {
    // The territory: `the European Economic Area`.
    readonly territory: string;
    // Whose decisions they are: `the European Commission`.
    readonly authority: string;
    // What the safeguards no store may rest on allow: `occasional transfers`.
    readonly occasional: string;
  };
}

// What is told of such a decision, `never` for a law that has none.
type ToldDecision<Decision extends PartialDecision> = [Decision] extends [never]
  ? never
  : Omit<Decision, "safeguard">;

// What keeping or sending data somewhere rests on.
export interface Transfer<Safeguard extends string, Decision extends PartialDecision> {
  readonly safeguard: "adequacy" | Safeguard;
  readonly article: string;
  readonly regime: LegalRegime;
  readonly partialAdequacy: ToldDecision<Decision> | null;
}

export interface Transfers<
  Safeguard extends string,
  Decision extends PartialDecision,
  Store extends Safeguard,
> {
  readonly transferTo: <Given extends Safeguard>(
    regime: LegalRegime,
    safeguard: Given | undefined,
  ) => Transfer<Given, Decision> | null;
  readonly takesSafeguard: (country: CountryCode) => boolean;
  readonly recipient: (args: ReadRecipientArgs) => {
    readonly kind: RecipientKind;
    readonly transfer: Transfer<Safeguard, Decision> | null;
  };
  readonly storeSafeguard: (args: ReadStoreSafeguardArgs) => void;
  readonly placement: (args: ReadPlacementArgs) => void;
  readonly keepsUnderSafeguard: (
    storage: NonNullable<PlacedStore["location"]>,
    location: NonNullable<PlacedStore["location"]>,
  ) => boolean;
  readonly storeTransfer: (
    storage: PlacedStore,
    store: PlacedStore,
  ) => Transfer<Store, Decision> | null;
}

export interface TransfersOfFunction {
  <Safeguard extends string, Decision extends PartialDecision, Store extends Safeguard>(
    territory: Territory<Safeguard, Decision, Store>,
  ): Transfers<Safeguard, Decision, Store>;
}

export interface RegimeInFunction {
  (country: CountryCode): LegalRegime;
}

export const regimeIn: RegimeInFunction = (country) =>
  regimeOf(country.toLowerCase() as Lowercase<CountryCode>);

const listed = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(", ");

// How a law with a territory of its own judges what leaves it, and tells of it.
export const transfersOf: TransfersOfFunction = <
  Safeguard extends string,
  Decision extends PartialDecision,
  Store extends Safeguard,
>({
  within,
  isAdequate,
  partialOf,
  safeguards,
  storeSafeguards,
  partialSafeguards,
  articles,
  words: { territory, authority, occasional: transfers },
}: Territory<Safeguard, Decision, Store>): Transfers<Safeguard, Decision, Store> => {
  // Those any country takes: a partial decision's is its country's alone.
  const isOther = (safeguard: string): boolean => !partialSafeguards.includes(safeguard);
  const others = safeguards.filter(isOther);
  const otherStores = storeSafeguards.filter(isOther);
  const withArticles = (listed: readonly Safeguard[]): string =>
    listed.map((safeguard) => `"${safeguard}" (article ${articles[safeguard]})`).join(", ");
  const regimeText = (regime: LegalRegime): string => {
    if (regime === within) return `in ${territory}`;
    if (regime === "EEA") return "in the European Economic Area";
    return regime === "anywhere" ? "anywhere in the world" : `in the country ${regime}`;
  };
  const takesNone = (regime: LegalRegime): boolean => regime === within || isAdequate(regime);

  const partialAdequacyFor = (
    regime: LegalRegime,
    safeguard: string,
  ): ToldDecision<Decision> | null => {
    const partial = partialOf(regime);
    if (partial === null || partial.safeguard !== safeguard) return null;
    const { safeguard: _named, ...decision } = partial;
    return decision as ToldDecision<Decision>;
  };

  // `null` when it is no transfer, within the territory, and when nothing declared allows it, which
  // every start refuses, but a former store's nothing checks.
  const transferTo = <Given extends Safeguard>(
    regime: LegalRegime,
    safeguard: Given | undefined,
  ): Transfer<Given, Decision> | null => {
    if (regime === within) return null;
    const ground = safeguard ?? (isAdequate(regime) ? "adequacy" : null);
    if (ground === null) return null;
    return {
      safeguard: ground,
      article: articles[ground],
      regime,
      partialAdequacy: partialAdequacyFor(regime, ground),
    };
  };

  return {
    transferTo,
    takesSafeguard: (country) => !takesNone(regimeIn(country)),
    recipient: ({ kind, country, safeguard, fail }) => {
      if (!RECIPIENT_KINDS.includes(kind as RecipientKind)) {
        fail(`recipient.kind ${JSON.stringify(kind)} is none of ${listed(RECIPIENT_KINDS)}`);
      }
      const regime = regimeIn(country);
      const told = {
        kind: kind as RecipientKind,
        transfer: transferTo(regime, safeguard as Safeguard | undefined),
      };
      if (regime === within) {
        if (safeguard === undefined) return told;
        fail(
          `recipient.country ${country} is in ${territory}, so it takes no safeguard: remove it`,
        );
      }
      if (isAdequate(regime)) {
        if (safeguard === undefined) return told;
        fail(
          `an adequacy decision of ${authority} covers recipient.country ${country} whole, so it takes no safeguard: remove it`,
        );
      }
      if (others.includes(safeguard as Safeguard)) return told;
      const partial = partialOf(regime);
      if (partial !== null && safeguard === partial.safeguard) return told;
      const written =
        safeguard === undefined ? "" : `, and recipient.safeguard is ${JSON.stringify(safeguard)}`;
      return fail(
        partial === null
          ? `recipient.country ${country} is outside ${territory} and no adequacy decision of ${authority} covers it${written}: declare the safeguard the transfer rests on, one of ${listed(others)}`
          : `recipient.country ${country} has an adequacy decision, ${partial.decision}, for ${partial.covers} alone${written}: once you verified the recipient is ${partial.condition}, declare safeguard: ${JSON.stringify(partial.safeguard)}, or the one the transfer rests on otherwise: one of ${listed(others)}`,
      );
    },
    storeSafeguard: ({ path, safeguard }) => {
      if (safeguard === undefined || storeSafeguards.includes(safeguard as Store)) return;
      // One the law knows and a store cannot rest on.
      const occasional = safeguards.find((known) => known === safeguard);
      throw new ConfigurationError(
        occasional !== undefined
          ? `${path} rests keeping its data abroad on ${JSON.stringify(occasional)}, which article ${articles[occasional]} allows for ${transfers} alone, never for data kept there as long as the app runs: declare one of ${withArticles(storeSafeguards)}`
          : safeguard === "adequacy"
            ? `${path} declares the safeguard "adequacy", which its location says: remove it where an adequacy decision covers the whole country, and where one covers some recipients alone, declare the safeguard that names it, one of ${withArticles(storeSafeguards.filter((known) => !isOther(known)))}`
            : `${path} declares the safeguard ${JSON.stringify(safeguard)}, which is none of ${withArticles(storeSafeguards)}`,
      );
    },
    keepsUnderSafeguard: (storage, location) => {
      const regime = regimeOf(location);
      return regime !== regimeOf(storage) && !takesNone(regime);
    },
    placement: ({ path, storage, location, safeguard, fix }) => {
      const home = regimeOf(storage);
      const regime = regimeOf(location);
      const kept = `${path} keeps its data in ${JSON.stringify(location)}`;
      if (regime === home) {
        if (safeguard === undefined) return;
        throw new ConfigurationError(
          `${kept} under a safeguard, and storage keeps the app's in ${JSON.stringify(storage)}, both ${regimeText(home)}, so keeping it there is no transfer: remove its safeguard`,
        );
      }
      if (takesNone(regime)) {
        if (safeguard === undefined) return;
        throw new ConfigurationError(
          regime === within
            ? `${kept} under a safeguard, ${regimeText(regime)}, so keeping it there is no transfer out of it: remove its safeguard`
            : `${kept} under a safeguard, and an adequacy decision of ${authority} covers ${regime === "EEA" ? "the European Economic Area" : `the country ${regime}`} whole: remove its safeguard`,
        );
      }
      const partial = partialOf(regime);
      if (safeguard !== undefined) {
        if (otherStores.some((other) => other === safeguard) || safeguard === partial?.safeguard) {
          return;
        }
      }
      const declared =
        safeguard === undefined
          ? "without a safeguard"
          : `under the safeguard ${JSON.stringify(safeguard)}, which names the adequacy decision of another country`;
      const decision =
        partial === null
          ? `no adequacy decision of ${authority} covers data kept ${regimeText(regime)}`
          : `the adequacy decision for data kept ${regimeText(regime)}, ${partial.decision}, is for ${partial.covers} alone`;
      const named =
        partial === null
          ? `declare its safeguard beside its location, one of ${withArticles(otherStores)}`
          : `once you verified the provider keeping it is ${partial.condition}, declare safeguard: ${JSON.stringify(partial.safeguard)} beside its location, or declare one of ${withArticles(otherStores)}`;
      throw new ConfigurationError(
        `${kept} ${declared}, storage keeps the app's in ${JSON.stringify(storage)}, ${regimeText(home)}, and ${decision}: ${named}, or keep it where the storage is and ${fix(storage)}`,
      );
    },
    // Nothing tells a transfer where the store or the storage declares no location.
    storeTransfer: ({ location: where }, { location, safeguard }) => {
      if (location === undefined || where === undefined) return null;
      const regime = regimeOf(location);
      // The start refuses what is no safeguard of a store, but a former store's nothing checks.
      const known = storeSafeguards.find((word) => word === safeguard);
      return regime === regimeOf(where) ? null : transferTo(regime, known);
    },
  };
};
