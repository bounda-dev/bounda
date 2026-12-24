import type { Config } from "../config/types.ts";
import type {
  AdequateLocation,
  DataLocation,
  PartiallyAdequateLocation,
  RegimeOf,
} from "../modules/data-location.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type {
  NoSafeguard,
  PartiallyAdequateCountry,
  PartialSafeguard,
  StoreSafeguard,
} from "../modules/recipient.ts";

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
  readonly safeguard?: StoreSafeguard;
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
 * `defineTenantKeyStore` and `defineForgetLedger` take: where the data, or the key, is kept, and
 * what allows keeping it there when that is a transfer out of where `storage` keeps the app's.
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

/**
 * Where an adapter's or a store's definition says it keeps its data and the safeguard that allows
 * keeping it there, as `AdapterDefinition` carries them.
 */
export interface Placement {
  readonly location?: DataLocation;
  readonly safeguard?: StoreSafeguard;
}

/**
 * `placementOf`'s signature.
 */
export interface PlacementOfFunction {
  (options: {
    readonly location?: DataLocation | undefined;
    readonly safeguard?: DataLocationOptions["safeguard"] | undefined;
  }): Placement;
}

/**
 * The `location` and `safeguard` of an adapter's or a store's options, as its definition carries
 * them, each left out when not declared: what an adapter of your own spreads into what it returns.
 */
export const placementOf: PlacementOfFunction = ({ location, safeguard }) => ({
  ...(location === undefined ? {} : { location }),
  // `NoSafeguard` has no value.
  ...(safeguard === undefined ? {} : { safeguard: safeguard as StoreSafeguard }),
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
