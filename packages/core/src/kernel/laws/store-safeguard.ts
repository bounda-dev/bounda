import { ConfigurationError } from "../../contracts/errors.ts";
import type { DataLocation } from "../../modules/data-location.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { givenEachLaw } from "./each-law.ts";
import { type Law, type PlacedStore, underLaws } from "./law.ts";

export interface StoreSafeguardUnderArgs {
  // What the store declares as its safeguard, unchecked: one alone, or one per law.
  readonly given: unknown;
  readonly laws: readonly Law[];
  // Where `storage` keeps the app's data, and where the store keeps its own.
  readonly storage: DataLocation;
  readonly location: DataLocation;
  // The store, as a refusal names it.
  readonly at: string;
  // How to keep the store where `storage` is, for the refusal.
  readonly fix: (storage: DataLocation) => string;
}

export interface StoreSafeguardUnderFunction {
  (args: StoreSafeguardUnderArgs): (law: Law) => unknown;
}

const OTHERWISE = "otherwise";

const kept = (location: DataLocation): string => `a store kept in ${JSON.stringify(location)}`;

// What a store gives each of two laws or more as its safeguard, unchecked: a law answers only where
// keeping the store there rests on one under it. Throws `ConfigurationError` for a safeguard none
// of them takes there, for none where one of them takes one, and for what `givenEachLaw` refuses,
// every object being one per law.
export const storeSafeguardUnder: StoreSafeguardUnderFunction = ({
  given,
  laws,
  storage,
  location,
  at,
  fix,
}) => {
  const taking = laws.filter((law) => law.keepsUnderSafeguard(storage, location));
  const places = `${at} keeps its data in ${JSON.stringify(location)}`;
  const home = `storage keeps the app's in ${JSON.stringify(storage)}`;
  if (taking.length === 0) {
    if (given === undefined) return () => undefined;
    throw new ConfigurationError(
      `${places} under a safeguard, ${home}, and no law the app is under takes one for ${kept(location)}: remove its safeguard`,
    );
  }
  if (given === undefined) {
    const [take, each] = taking.length === 1 ? ["takes", "it"] : ["take", "each"];
    throw new ConfigurationError(
      `${places} without a safeguard, ${home}, and ${taking.map(({ name }) => name).join(" and ")} ${take} one for ${kept(location)}: give ${each} the safeguard keeping it there rests on, or keep it where the storage is and ${fix(storage)}`,
    );
  }
  // `givenEachLaw` tells this one to give the value alone, which starts where every law that takes
  // one admits it. Where one does not, that law is the one to name beside `otherwise`.
  if (isRecord(given) && Object.keys(given).join() === OTHERWISE) {
    const value = given[OTHERWISE];
    const admits = (law: Law): boolean => {
      try {
        law.storeSafeguard({ path: at, safeguard: value });
        law.placement({ path: at, storage, location, safeguard: value, fix });
        return true;
      } catch (error) {
        if (error instanceof ConfigurationError) return false;
        throw error;
      }
    };
    const lacking = taking.filter((law) => !admits(law)).map(({ name }) => name);
    if (taking.length > 1 && lacking.length > 0) {
      const [does, it] = lacking.length === 1 ? ["does", "it"] : ["do", "each"];
      const told = JSON.stringify(value) ?? String(value);
      const named = lacking.map((name) => `${name}: …`).join(", ");
      const own =
        lacking.length === taking.length
          ? `give ${it} its own, { ${named} }`
          : `give ${it} its own beside it, { ${named}, ${OTHERWISE}: ${told} }`;
      throw new ConfigurationError(
        `${at} gives otherwise for its safeguard and names no law, and ${lacking.join(" and ")} ${does} not admit ${told} for ${kept(location)}: ${own}`,
      );
    }
  }
  return givenEachLaw({
    given,
    field: "safeguard",
    laws,
    at,
    asked: { laws: taking, unasked: `takes none for ${kept(location)}` },
    everyObjectPerLaw: true,
  });
};

export interface SaidOfStoreArgs {
  readonly laws: readonly Law[];
  readonly storage: PlacedStore;
  readonly store: PlacedStore;
}

export interface SaidOfStoreFunction {
  <Told>(
    args: SaidOfStoreArgs,
    tell: (law: Law, store: PlacedStore) => Told,
  ): { readonly [Name in PrivacyLaw]: Told };
}

// Each law told of a store with the safeguard the store gives that law, as the start reads it:
// the one under its name, the one `otherwise` gives or the one given alone, never those of the
// other laws, and none where both locations are known and it takes none. It refuses nothing: the
// start judged every store in force, and nothing judges a former one. One law is told what the
// store declares.
export const saidOfStore: SaidOfStoreFunction = ({ laws, storage, store }, tell) => {
  const { location, safeguard: given } = store;
  const where = storage.location;
  const own = (law: Law): unknown => {
    if (laws.length === 1) return given;
    const placed = location !== undefined && where !== undefined;
    if (placed && !law.keepsUnderSafeguard(where, location)) return undefined;
    if (!isRecord(given)) return given;
    return law.name in given ? given[law.name] : given[OTHERWISE];
  };
  return underLaws(laws, (law) => tell(law, { location, safeguard: own(law) }));
};
