import type { Adapter } from "../../adapter/adapter.ts";
import { refusing } from "../../adapter/refusing.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import type { ForgetLedgerDefinition } from "./forget-ledger.ts";
import type { TenantKeyStoreDefinition } from "./tenant-key-source.ts";

export interface FromLedgerFunction {
  <T>(read: () => Promise<T>): Promise<T>;
}

// What an app that only reads asks of the forget ledger, whose failure is told apart from the
// database's.
export const fromLedger: FromLedgerFunction = async (read) => {
  try {
    return await read();
  } catch (error) {
    throw new ForgetLedgerUnreconciledError(error, { reads: true });
  }
};

const LEDGER_WRITES = ["append", "prune", "raiseMark", "pruneMarks", "clear"] as const;
const LEDGER = "The forget ledger";

export interface LedgerToReadFunction {
  (ledger: ForgetLedger): ForgetLedger;
}

// Its members bound to the store they come from, which may be of a class of the app's own.
export const ledgerToRead: LedgerToReadFunction = (ledger) => {
  const fence = refusing(ledger.fence, ["set"], LEDGER);
  const { forTenant } = ledger;
  const own: Partial<ForgetLedger> = {
    fence,
    ...(forTenant === undefined
      ? {}
      : { forTenant: async (tenant) => ledgerToRead(await forTenant.call(ledger, tenant)) }),
  };
  return new Proxy(refusing(ledger, LEDGER_WRITES, LEDGER), {
    get: (read, property) =>
      Object.hasOwn(own, property) ? Reflect.get(own, property) : Reflect.get(read, property, read),
  });
};

export interface LedgerDefinitionToReadFunction {
  (definition: ForgetLedgerDefinition): ForgetLedgerDefinition;
}

// The store `definition` creates, with every write refused.
export const ledgerDefinitionToRead: LedgerDefinitionToReadFunction = (definition) => ({
  ...definition,
  create: async (args) => ledgerToRead(await definition.create(args)),
});

export interface KeysToReadFunction {
  (store: TenantKeyStore): TenantKeyStore;
}

export const keysToRead: KeysToReadFunction = (store) =>
  refusing(store, ["put", "remove"], "The tenant key store");

export interface KeysDefinitionToReadFunction {
  (definition: TenantKeyStoreDefinition): TenantKeyStoreDefinition;
}

export const keysDefinitionToRead: KeysDefinitionToReadFunction = (definition) => ({
  ...definition,
  create: async (args) => keysToRead(await definition.create(args)),
});

export interface EphemeralToReadFunction {
  (
    adapter: Pick<Adapter, "ephemeralKeys" | "ephemeralForgetLedger">,
  ): Pick<Adapter, "ephemeralKeys" | "ephemeralForgetLedger">;
}

// What an adapter whose database lives in the process brings, for its `readOnly`.
export const ephemeralToRead: EphemeralToReadFunction = ({
  ephemeralKeys: keys,
  ephemeralForgetLedger: ledger,
}) => ({
  ...(keys === undefined
    ? {}
    : { ephemeralKeys: { ...keys, tenantKeys: keysDefinitionToRead(keys.tenantKeys) } }),
  ...(ledger === undefined ? {} : { ephemeralForgetLedger: ledgerDefinitionToRead(ledger) }),
});
