import type { Config } from "../config/types.ts";
import type {
  AdequateLocation,
  DataLocation,
  PartiallyAdequateLocation,
  PlaceOf,
  RegimeOf,
} from "../modules/data-location.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { Destination, Having, PerLaw, SafeguardAt, Transfers } from "../modules/per-law.ts";
import type {
  NoSafeguard,
  PartiallyAdequateCountry,
  PartialSafeguard,
  StoreSafeguard,
} from "../modules/recipient.ts";
import type { AppLaws } from "../register/index.ts";

/**
 * What `bounda.config.ts` holds under `storage` and `readModels`: an adapter's name and options.
 * An adapter factory such as `sqlite({ path })` returns the full `Adapter`, which adds the store
 * factories.
 */
export interface AdapterDefinition<Name extends string = string, Options = unknown> {
  readonly kind: "bounda-adapter";
  readonly name: Name;
  readonly options: Options;
  /**
   * Where the database keeps its data, as its `location` option, or `cloudflare({ jurisdiction })`,
   * declares it, such as `"eu"`. The record of processing (`personalDataInventory`) states it next
   * to every holder and record kept there, and under a storage that declares one, every other
   * store must declare one too, with a `safeguard` where its legal regime asks for one.
   */
  readonly location?: DataLocation;
  /**
   * What allows a read model's database to keep its data in another `location` than `storage`'s,
   * as its `safeguard` option declares it.
   */
  readonly safeguard?: AppStoreSafeguard;
  /**
   * Refuses, with `ConfigurationError`, a configuration this adapter cannot serve, such as a read
   * model kept apart from where the adapter says the data lives. Run every time a configuration
   * is resolved, for `storage` and each of `readModels`: an app refuses to start on it, and so does
   * the record of processing (`personalDataInventory`). `laws` are the privacy laws the app is
   * under, by name, as `checkPlacement` takes them: those its `bounda.personal-data.ts` names, and
   * `["gdpr"]` for an app without that file, as for a tool handed neither a registry nor laws.
   */
  readonly check?: (config: Config, laws: readonly PrivacyLaw[]) => void;
}

/**
 * The `location` and `safeguard` options every adapter, `masterKey`, `defineKeyWrapper`,
 * `defineTenantKeyStore` and `defineForgetLedger` take under the GDPR alone: where the data, or
 * the key, is kept, and what allows keeping it there when that is a transfer out of where
 * `storage` keeps the app's. They take `AppDataLocationOptions`, which is this for an app under
 * the GDPR alone.
 */
export type DataLocationOptions =
  | {
      /**
       * Where it is kept: a country in lower case, such as `"de"`, or an area, such as `"eu"`
       * (`DataLocation`); you answer for it, as Bounda cannot see where a database or a host runs.
       * The record of processing states it next to everything kept there, and lists each store
       * that declares none as a finding. Declared on `storage`, it is the app's: the app refuses to
       * start on a read model, tenant key store, forget ledger or key wrapper that declares none,
       * on one under another legal regime (`regimeOf`) that asks for a `safeguard` and has none,
       * and on a location it does not know.
       */
      readonly location?: DataLocation;
      readonly safeguard?: never;
    }
  | {
      readonly location: AdequateLocation;
      readonly safeguard?: NoSafeguard<"none: an adequacy decision covers the whole country, or it is in the European Economic Area">;
    }
  | {
      readonly [Location in PartiallyAdequateLocation]: {
        readonly location: Location;
        /**
         * What allows keeping it in `location`, under another legal regime than `storage`'s: the
         * country's partial adequacy decision (`PARTIAL_ADEQUACY`), such as
         * `"data-privacy-framework"`, which says you verified the decision's `condition` of the
         * provider keeping it, or a safeguard of articles 46 and 47 of the GDPR. The record of
         * processing and each person's export tell of the transfer and what it rests on. The app
         * refuses to start on one declared where keeping the data is no transfer, as in
         * `"fedramp"` under a `storage` in `"us"`, on `storage` itself, and under a `storage` that
         * declares no location.
         */
        readonly safeguard:
          | PartialSafeguard<Extract<RegimeOf<Location>, PartiallyAdequateCountry>>
          | Exclude<StoreSafeguard, PartialSafeguard>;
      };
    }[PartiallyAdequateLocation]
  | {
      readonly location: Exclude<DataLocation, AdequateLocation | PartiallyAdequateLocation>;
      readonly safeguard: Exclude<StoreSafeguard, PartialSafeguard>;
    };

// What the laws take of a store kept in the location, as `Transfers` says it.
type Keeping<Laws extends readonly PrivacyLaw[], Location extends DataLocation> = Transfers<
  Laws,
  Extract<PlaceOf<Location>, Destination>
>;

// The locations of which the laws take the same, by what they take.
type AlikeLocations<Laws extends readonly PrivacyLaw[]> = {
  readonly [Location in DataLocation as Keeping<Laws, Location>]: Location;
};

// What the laws take of a store kept somewhere, each the key of `AlikeLocations`, behind a
// condition: the compiler reads the keys of a mapped type location by location wherever it meets
// them, in this file too, where the laws are not known yet.
type KeptSomewhere<Laws extends readonly PrivacyLaw[]> =
  AlikeLocations<Laws> extends infer Locations ? keyof Locations & string : never;

// A store under `Laws` kept in one of the locations of which they take `Taking`, a single object,
// so that the compiler tells one of another by its location. The locations are no argument of it:
// the compiler prints the arguments wherever it names the type.
type StoreKept<Laws extends readonly PrivacyLaw[], Taking extends string> = {
  readonly [Key in keyof StoreFields<Laws, Taking>]: StoreFields<Laws, Taking>[Key];
};

// The safeguard is optional wherever the store is kept: whether keeping it there is a transfer
// depends on where `storage` is, which the start knows and the types do not.
type StoreFields<Laws extends readonly PrivacyLaw[], Taking extends string> = {
  // By the key alone: asking for the keys reads them location by location again.
  readonly location: AlikeLocations<Laws> extends { readonly [Key in Taking]: infer Locations }
    ? Locations
    : never;
} & (Having<Laws, SafeguardAt<Taking>> extends readonly []
  ? {
      readonly safeguard?: NoStoreSafeguard<
        Laws,
        "none: no law the app is under takes one for a store kept there"
      >;
    }
  : { readonly safeguard?: PerLaw<Laws, SafeguardAt<Taking>> });

// `NoSafeguard` for a store under `Laws`. The keys are there for the compiler to read one given
// per law as it is written, and so to tell it the reason, which nothing written has.
type NoStoreSafeguard<
  Laws extends readonly PrivacyLaw[],
  Reason extends string,
> = NoSafeguard<Reason> & {
  readonly [Key in Laws[number] | "otherwise"]?: NoSafeguard<Reason>;
};

// A store that declares no location, or one under each group of locations of which the laws take
// the same.
type StoreDeclared<Laws extends readonly PrivacyLaw[]> =
  | {
      readonly location?: never;
      readonly safeguard?: NoStoreSafeguard<
        Laws,
        "none: a safeguard allows keeping data in a location, so declare the location beside it"
      >;
    }
  | {
      readonly [Taking in KeptSomewhere<Laws>]: StoreKept<Laws, Taking>;
    }[KeptSomewhere<Laws>];

// An alias of its own, which the compiler prints in place of its members.
type StoreByLocation<Laws extends readonly PrivacyLaw[]> = StoreDeclared<Laws> | Unwritable<Laws>;

// A store nothing declares, since nothing is kept in `never`. The compiler holds a safeguard to what
// a store takes anywhere before it tells the stores apart by `location`, and what it refuses there
// it explains by another location's words. This one takes any word, and whatever is given per law,
// so that the compiler goes on to the store's own location and says what is wrong there:
// `store-errors.test.ts` pins it. It is for options, which have the location beside the safeguard.
// The safeguard of the options read on its own, `AppDataLocationOptions["safeguard"]`, takes
// any word and anything under a law's name, so what takes a safeguard apart from its location is typed without
// this one, as `placementOf` is.
interface Unwritable<Laws extends readonly PrivacyLaw[]> {
  readonly location: never;
  readonly safeguard?: string | { readonly [Key in Laws[number] | "otherwise"]?: unknown };
}

// Under the GDPR alone `DataLocationOptions` itself, so that the compiler names an option's faults
// by the type a reader knows.
type DataLocationOptionsUnder<Laws extends readonly PrivacyLaw[]> = Laws extends readonly ["gdpr"]
  ? DataLocationOptions
  : StoreByLocation<Laws>;

/**
 * `DataLocationOptions` for the laws the project's `bounda.personal-data.ts` names, which is what
 * every adapter and store of Bounda takes, and what one of your own takes to do the same: the
 * `safeguard` takes what those laws admit for a store kept in its `location`: alone under one law, and
 * always one per law, under each law's name, under two or more, since each rests on a contract or a
 * rule of one law. A law is given one where it takes one: under a legal regime outside its territory that it
 * does not take for adequate as a whole. Under the GDPR alone it is `DataLocationOptions`.
 */
export type AppDataLocationOptions = DataLocationOptionsUnder<AppLaws>;

type SafeguardInUnder<
  Laws extends readonly PrivacyLaw[],
  Location extends DataLocation,
> = Laws extends readonly ["gdpr"]
  ? Location extends AdequateLocation
    ? never
    : Location extends PartiallyAdequateLocation
      ?
          | PartialSafeguard<Extract<RegimeOf<Location>, PartiallyAdequateCountry>>
          | Exclude<StoreSafeguard, PartialSafeguard>
      : Exclude<StoreSafeguard, PartialSafeguard>
  : Location extends unknown
    ? Having<Laws, SafeguardAt<Keeping<Laws, Location>>> extends readonly []
      ? never
      : PerLaw<Laws, SafeguardAt<Keeping<Laws, Location>>>
    : never;

/**
 * The `safeguard` a store kept in `Location` declares under the laws the project's
 * `bounda.personal-data.ts` names, as `AppDataLocationOptions` takes it there: `never` where no
 * law takes one. For the options of a store that is always kept in the same places, as a Durable
 * Object in its jurisdiction.
 */
export type AppSafeguardIn<Location extends DataLocation> = SafeguardInUnder<AppLaws, Location>;

/**
 * The `safeguard` a definition carries, as its options declared it: a `StoreSafeguard` under the
 * GDPR alone, and one per law under two laws or more, as `AppDataLocationOptions` takes it.
 */
export type AppStoreSafeguard = AppLaws extends readonly ["gdpr"]
  ? StoreSafeguard
  : AppSafeguardIn<DataLocation>;

/**
 * Where an adapter's or a store's definition says it keeps its data and the safeguard that allows
 * keeping it there, as `AdapterDefinition` carries them.
 */
export interface Placement {
  readonly location?: DataLocation;
  readonly safeguard?: AppStoreSafeguard;
}

// What `placementOf` is handed. Under two laws or more, a store's options whole, where the location
// says which safeguard they take, or the two apart, the safeguard being one a store declares
// somewhere: never `Unwritable`'s, which nothing beside it would tell from another.
type PlacementOptions<Laws extends readonly PrivacyLaw[]> = Laws extends readonly ["gdpr"]
  ? {
      readonly location?: DataLocation | undefined;
      readonly safeguard?: DataLocationOptions["safeguard"] | undefined;
    }
  :
      | StoreByLocation<Laws>
      | {
          readonly location?: DataLocation | undefined;
          readonly safeguard?: StoreDeclared<Laws>["safeguard"] | undefined;
        };

/**
 * `placementOf`'s signature.
 */
export interface PlacementOfFunction {
  (options: PlacementOptions<AppLaws>): Placement;
}

/**
 * The `location` and `safeguard` of an adapter's or a store's options, as its definition carries
 * them, each left out when not declared: what an adapter of your own spreads into what it returns.
 */
export const placementOf: PlacementOfFunction = ({ location, safeguard }) => ({
  ...(location === undefined ? {} : { location }),
  // `NoSafeguard` has no value.
  ...(safeguard === undefined ? {} : { safeguard: safeguard as AppStoreSafeguard }),
});

export interface IsAdapterDefinitionFunction {
  (value: unknown): value is AdapterDefinition;
}

export const isAdapterDefinition: IsAdapterDefinitionFunction = (
  value,
): value is AdapterDefinition =>
  typeof value === "object" &&
  value !== null &&
  Reflect.get(value, "kind") === "bounda-adapter" &&
  typeof Reflect.get(value, "name") === "string";
