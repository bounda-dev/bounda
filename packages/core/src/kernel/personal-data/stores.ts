import type { ResolvedConfig } from "../../config/types.ts";
import type { Law, PlacedStore } from "../laws/law.ts";
import { saidOfStore } from "../laws/store-safeguard.ts";
import type { ExportedStore } from "./export.ts";

export interface TransferredStoresArgs {
  readonly config: ResolvedConfig;
  readonly laws: readonly Law[];
  // The read models with a personal field: one without holds no personal data to transfer.
  readonly personal: (readModel: string) => boolean;
}

export interface TransferredStoresFunction {
  (args: TransferredStoresArgs): readonly ExportedStore[];
}

// The stores some law says keep data under another legal regime than `storage`'s.
export const transferredStores: TransferredStoresFunction = ({ config, laws, personal }) => {
  const { keyWrapper, tenantKeys, forgetLedger } = config.runtime.personalData;
  const told = (
    store: ExportedStore["store"],
    readModel: string | null,
    placed: PlacedStore,
  ): ExportedStore[] => {
    const { location } = placed;
    const said = saidOfStore({ laws, storage: config.storage, store: placed }, (law, own) =>
      law.store(config.storage, own),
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
