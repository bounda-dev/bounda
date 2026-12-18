import type { ResolvedConfig } from "../../config/types.ts";
import { type DataLocation, regimeOf } from "../../modules/data-location.ts";
import type { StoreSafeguard } from "../../modules/recipient.ts";
import { transferTo } from "../recipients/transfer.ts";
import type { ExportedTransfer } from "./export.ts";
import type { InventoryTransfer } from "./inventory.ts";

export interface StoreTransfersArgs {
  readonly config: ResolvedConfig;
  // The read models with a personal field: one without holds no personal data to transfer.
  readonly personal: (readModel: string) => boolean;
}

export interface StoreTransfersFunction {
  (args: StoreTransfersArgs): readonly ExportedTransfer[];
}

interface Placed {
  readonly location?: DataLocation | undefined;
  readonly safeguard?: StoreSafeguard | undefined;
}

export interface StoreTransferFunction {
  (storage: Placed, store: Placed): InventoryTransfer | null;
}

// Nothing tells a transfer where the store or the storage declares no location.
export const storeTransfer: StoreTransferFunction = (
  { location: where },
  { location, safeguard },
) => {
  if (location === undefined || where === undefined) return null;
  const regime = regimeOf(location);
  return regime === regimeOf(where) ? null : transferTo(regime, safeguard);
};

export const storeTransfers: StoreTransfersFunction = ({ config, personal }) => {
  const { keyWrapper, tenantKeys, forgetLedger } = config.runtime.personalData;
  const transfer = (
    store: ExportedTransfer["store"],
    readModel: string | null,
    placed: Placed,
  ): ExportedTransfer[] => {
    const made = storeTransfer(config.storage, placed);
    return made === null || placed.location === undefined
      ? []
      : [{ store, readModel, location: placed.location, ...made }];
  };
  return [
    ...Object.entries(config.readModels)
      .filter(([name]) => personal(name))
      .flatMap(([name, definition]) => transfer("read-model", name, definition)),
    ...(keyWrapper === null ? [] : transfer("master-key", null, keyWrapper)),
    ...(tenantKeys === null ? [] : transfer("tenant-keys", null, tenantKeys)),
    ...(forgetLedger === null ? [] : transfer("forget-ledger", null, forgetLedger.store)),
  ];
};
