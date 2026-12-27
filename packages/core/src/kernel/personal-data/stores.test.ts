import { expect, it } from "vitest";
import { resolveConfig } from "../../config/schema.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import { gdpr } from "../laws/gdpr.ts";
import { lawSaying } from "../test-support.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { masterKey } from "./master-key.ts";
import { transferredStores } from "./stores.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";

// A law that reads as the GDPR does, under a name of its own.
const laws = [gdpr, lawSaying("second", {})];
const each = { gdpr: "certification", second: "standard-contractual-clauses" } as never;
const abroad = { location: "in", safeguard: each } as const;

it("tells each law of a store kept abroad with the safeguard the store gives that law", () => {
  const config = resolveConfig(
    {
      storage: memory({ location: "eu" }),
      readModels: { search: memory(abroad), totals: memory({ location: "de" }) },
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", ...abroad }),
          tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, abroad),
          forgetLedger: {
            store: defineForgetLedger(() => createMemoryForgetLedgers().ledgerOf("t"), abroad),
          },
        },
      },
    },
    laws,
    null,
  );
  const said = [
    ["gdpr", "certification", "46(2)(f)"],
    ["second", "standard-contractual-clauses", "46(2)(c)"],
  ];
  expect(
    transferredStores({
      config,
      categories: { laws, declaredLaws: laws },
      personal: () => true,
    }).map(({ store, readModel, location, laws: told }) => [
      store,
      readModel,
      location,
      Object.entries(told).map(([law, { transfer }]) => [
        law,
        transfer?.safeguard,
        transfer?.article,
      ]),
    ]),
  ).toEqual([
    ["read-model", "search", "in", said],
    ["master-key", null, "in", said],
    ["tenant-keys", null, "in", said],
    ["forget-ledger", null, "in", said],
  ]);
});
