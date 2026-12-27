import type { ResolvedConfig } from "../../config/types.ts";
import { type PlacedStore, saidUnder } from "../laws/law.ts";
import { storeStatements } from "../laws/store-statements.ts";
import type { PersonalCategories } from "./categories.ts";
import type { ExportedStore } from "./export.ts";

export interface TransferredStoresArgs {
  readonly config: ResolvedConfig;
  // Each store's safeguard is read under every law declared, and told by those the tenant is under.
  readonly categories: Pick<PersonalCategories, "laws" | "declaredLaws">;
  // The read models with a personal field: one without holds no personal data to transfer.
  readonly personal: (readModel: string) => boolean;
}

export interface TransferredStoresFunction {
  (args: TransferredStoresArgs): readonly ExportedStore[];
}

// The stores some law the tenant is under says keep data under another legal regime than `storage`'s.
export const transferredStores: TransferredStoresFunction = ({ config, categories, personal }) => {
  const { keyWrapper, tenantKeys, forgetLedger } = config.runtime.personalData;
  const told = (
    store: ExportedStore["store"],
    readModel: string | null,
    placed: PlacedStore,
  ): ExportedStore[] => {
    const { location } = placed;
    const said = saidUnder(
      storeStatements({ laws: categories.declaredLaws, storage: config.storage, store: placed }),
      categories.laws,
    );
    return location === undefined || Object.values(said).every(({ transfer }) => transfer === null)
      ? []
      : [{ store, readModel, location, laws: said }];
  };
  return [
    ...Object.entries(config.readModels)
      .filter(([name]) => personal(name))
      .flatMap(([name, definition]) => told("read-model", name, definition)),
    ...(keyWrapper === null ? [] : told("master-key", null, keyWrapper)),
    ...(tenantKeys === null ? [] : told("tenant-keys", null, tenantKeys)),
    ...(forgetLedger === null ? [] : told("forget-ledger", null, forgetLedger.store)),
  ];
};
