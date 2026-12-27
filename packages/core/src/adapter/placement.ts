import { ConfigurationError } from "../contracts/errors.ts";
import { givenEachLaw } from "../kernel/laws/each-law.ts";
import type { Law } from "../kernel/laws/law.ts";
import { storeSafeguardUnder } from "../kernel/laws/store-safeguard.ts";
import {
  DATA_AREAS,
  type DataLocation,
  isDataLocation,
  regimeOf,
} from "../modules/data-location.ts";

const AREAS = DATA_AREAS.map((area) => JSON.stringify(area)).join(", ");

// A configuration is not always type-checked: a location is read as whatever it holds, and one
// Bounda does not know is refused rather than guessed at, as a wrong guess would hide a transfer.
const locationOf = (path: string, holder: object): DataLocation | undefined => {
  const location: unknown = Reflect.get(holder, "location");
  if (location === undefined || isDataLocation(location)) return location;
  const written =
    typeof location === "string" && isDataLocation(location.toLowerCase())
      ? `: write it ${JSON.stringify(location.toLowerCase())}`
      : "";
  throw new ConfigurationError(
    `${path} declares where it keeps its data as ${JSON.stringify(location)}, which is no location Bounda knows${written}: a country by its ISO 3166-1 alpha-2 code in lower case, such as "de", or one of ${AREAS}`,
  );
};

export interface PlacedArgs {
  /**
   * What the store is, as the refusal names it, such as `"readModels.orders"`.
   */
  readonly path: string;
  /**
   * The store's definition, whose `location` and `safeguard` are judged.
   */
  readonly holder: object;
  /**
   * Where `storage` keeps the app's data, `undefined` when it declares nowhere.
   */
  readonly where: DataLocation | undefined;
  /**
   * How to keep the store where `storage` is, for the refusal: `give its sqlite() location: "eu"`.
   */
  readonly fix: (where: DataLocation) => string;
}

export interface JudgePlacementArgs extends PlacedArgs {
  // The laws the app declares, which its safeguard is read under, and those of them that judge it:
  // the tenant's own.
  readonly laws: readonly Law[];
  readonly active: readonly Law[];
}

export interface JudgePlacementFunction {
  (args: JudgePlacementArgs): void;
}

// What no law is needed for is refused here, and the rest is each law's to refuse: the words it has
// for a safeguard, and whether keeping the store there takes one. Under several laws a law's
// refusal names it, as a category's does.
export const judgePlacement: JudgePlacementFunction = ({
  path,
  holder,
  where,
  fix,
  laws,
  active,
}) => {
  const location = locationOf(path, holder);
  const safeguard: unknown = Reflect.get(holder, "safeguard");
  const at = (law: Law): string => (laws.length === 1 ? path : `${path}, under ${law.name},`);
  // Under one law the safeguard is the law's whatever the store's place, so its word is judged
  // first; under several, which of them it is given to depends on the place.
  const alone =
    laws.length === 1
      ? givenEachLaw({
          given: safeguard,
          field: "safeguard",
          laws,
          at: path,
          asked: { laws, unasked: "" },
        })
      : undefined;
  if (alone !== undefined) {
    for (const law of laws) law.storeSafeguard({ path, safeguard: alone(law) });
  }
  if (safeguard !== undefined && location === undefined) {
    throw new ConfigurationError(
      `${path} declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it`,
    );
  }
  if (where === undefined) {
    if (safeguard === undefined) return;
    throw new ConfigurationError(
      `${path} keeps its data in ${JSON.stringify(location)} under a safeguard, and storage declares no location, so nothing tells whether that is a transfer: declare where storage keeps the app's data`,
    );
  }
  // An unchecked configuration may hold anything, there as in the store.
  locationOf("storage", { location: where });
  if (regimeOf(where) === "anywhere") throw globalStorage();
  if (location === undefined) {
    throw new ConfigurationError(
      `${path} declares no location, and storage keeps the app's in ${JSON.stringify(where)}: every store says where it is kept, so ${fix(where)}`,
    );
  }
  const said =
    alone ??
    storeSafeguardUnder({
      given: safeguard,
      laws,
      active,
      storage: where,
      location,
      at: path,
      fix,
    });
  for (const law of laws) {
    const own = said(law);
    if (alone === undefined) law.storeSafeguard({ path: at(law), safeguard: own });
    if (active.includes(law)) {
      law.placement({ path: at(law), storage: where, location, safeguard: own, fix });
    }
  }
};

const globalStorage = (): ConfigurationError =>
  new ConfigurationError(
    'storage declares the location "global", and storage is where the app keeps its data, which "global" places in no jurisdiction: declare where it keeps it, or no location',
  );

export interface CheckStorageLocationFunction {
  (storage: object): DataLocation | undefined;
}

// The storage's location is the app's: every other store is judged against it.
export const checkStorageLocation: CheckStorageLocationFunction = (storage) => {
  const where = locationOf("storage", storage);
  if (where === "global") throw globalStorage();
  if (Reflect.get(storage, "safeguard") !== undefined) {
    throw new ConfigurationError(
      "storage declares a safeguard, and storage is where the app keeps its data, not a transfer out of it: a safeguard belongs to a store kept in another location than storage's",
    );
  }
  return where;
};
