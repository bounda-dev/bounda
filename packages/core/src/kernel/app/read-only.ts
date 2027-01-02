import { type Adapter, isAdapter } from "../../adapter/adapter.ts";
import type { AdapterDefinition } from "../../adapter/adapter-definition.ts";
import type { Config } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { ForgetLedgerSource } from "../personal-data/forget-ledger.ts";
import { keysDefinitionToRead, ledgerDefinitionToRead } from "../personal-data/sources-to-read.ts";
import type { TenantKeySource } from "../personal-data/tenant-key-source.ts";
import { runtimeText } from "../shared/runtime-text.ts";

export interface ReadOnlyConfigFunction {
  (config: Config): Config;
}

/**
 * `config` with every store it names opened only to be read: an adapter as its `readOnly` gives it,
 * the same one wherever it is named, and a store of the app's own with its writes refused.
 */
export const readOnlyConfig: ReadOnlyConfigFunction = (config) => {
  const opened = new Map<AdapterDefinition, Adapter>();
  const reading = <D extends AdapterDefinition>(definition: D): D => {
    if (!isAdapter(definition)) return definition;
    // One written before adapters had it, in an app that type-checks none of its dependencies.
    if (typeof definition.readOnly !== "function") {
      throw runtimeText(
        new ConfigurationError(
          `The adapter "${definition.name}" has no readOnly(), which opening an app only to read it asks of every adapter: update it, or write it if the adapter is yours`,
        ),
      );
    }
    const known = opened.get(definition) ?? definition.readOnly();
    opened.set(definition, known);
    return known as unknown as D;
  };
  const ledger = (source: ForgetLedgerSource): ForgetLedgerSource =>
    source.kind === "bounda-adapter" ? reading(source) : ledgerDefinitionToRead(source);
  const keys = (source: TenantKeySource): TenantKeySource =>
    source.kind === "bounda-adapter" ? reading(source) : keysDefinitionToRead(source);
  const { readModels, runtime } = config;
  const personalData = runtime?.personalData;
  return {
    ...config,
    storage: reading(config.storage),
    ...(readModels === undefined
      ? {}
      : {
          readModels: Object.fromEntries(
            Object.entries(readModels).map(([name, definition]) => [name, reading(definition)]),
          ),
        }),
    ...(personalData === undefined
      ? {}
      : {
          runtime: {
            ...runtime,
            personalData: {
              ...personalData,
              ...(personalData.tenantKeys === undefined
                ? {}
                : { tenantKeys: keys(personalData.tenantKeys) }),
              ...(personalData.formerTenantKeys === undefined
                ? {}
                : { formerTenantKeys: personalData.formerTenantKeys.map(keys) }),
              ...(personalData.forgetLedger === undefined
                ? {}
                : {
                    forgetLedger: {
                      ...personalData.forgetLedger,
                      store: ledger(personalData.forgetLedger.store),
                    },
                  }),
              ...(personalData.formerForgetLedgers === undefined
                ? {}
                : { formerForgetLedgers: personalData.formerForgetLedgers.map(ledger) }),
            },
          },
        }),
  };
};
