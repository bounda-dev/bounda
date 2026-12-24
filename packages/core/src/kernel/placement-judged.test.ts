import { describe, expect, it } from "vitest";
import type { Config } from "../config/types.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { Registry } from "../modules/registry.ts";
import { createApp } from "./app.ts";
import { migrateTables } from "./migrate.ts";
import { withEncryptedFiles } from "./personal-data/encrypted-files.ts";
import { personalDataInventory } from "./personal-data/inventory.ts";
import { pruneTenantForgetLedger } from "./personal-data/ledger-prune.ts";
import { listForgetLedgerTenants } from "./personal-data/ledger-tenants.ts";
import {
  listTenantsUnderPreviousMaster,
  rewrapTenantKeys,
} from "./personal-data/master-rotation.ts";
import { listStrandedForgetLedgerEntries } from "./personal-data/stranded.ts";
import {
  inspectTenantKeys,
  listTenants,
  listTenantsWithKeyCopies,
  removeStaleTenantKeys,
} from "./personal-data/tenant-key-stores.ts";
import { rebuildReadModel } from "./read-model/rebuild.ts";

// A read model kept in the United States under a storage in the European Union, without the
// safeguard the GDPR takes there: what a law refuses, and nothing refuses without one.
const config: Config = {
  storage: memory({ location: "eu" }),
  readModels: { search: memory({ location: "us" }) },
};
const REFUSED =
  /^readModels\.search keeps its data in "us" without a safeguard, storage keeps the app's in "eu", /;
// An app without a `bounda.personal-data.ts`, which is under the GDPR.
const registry: Registry = {
  aggregates: {},
  readModels: {},
  audit: { onPersonalDataAccess: async () => undefined, onHostRejection: async () => undefined },
} as unknown as Registry;
const env = {};
const logger = silentLogger;

describe("where a store's placement is judged", () => {
  it.each([
    ["the app's start", () => createApp({ registry, config })],
    ["the record of processing", async () => personalDataInventory({ registry, config })],
    ["a rebuild", () => rebuildReadModel({ registry, config, name: "search" })],
    [
      "a tool that hands its registry to withEncryptedFiles",
      () => withEncryptedFiles({ config, registry, env, work: async () => "ran" }),
    ],
    ["a prune of the forget ledger", () => pruneTenantForgetLedger({ registry, config, logger })],
    [
      "the listing of stranded entries",
      () => listStrandedForgetLedgerEntries({ registry, config }),
    ],
  ])("has the laws of the registry judge it at %s", async (_, run) => {
    await expect(run()).rejects.toThrow(REFUSED);
  });

  it("judges under no law what takes the configuration alone, which runs", async () => {
    expect(await migrateTables({ config })).toEqual([]);
    expect(await withEncryptedFiles({ config, env, work: async () => "ran" })).toBe("ran");
    expect(await listTenantsWithKeyCopies({ config, env })).toEqual({
      tenants: [],
      only: [],
      failed: [],
    });
    expect((await inspectTenantKeys({ config, env })).unreached).toEqual([]);
    expect((await listTenants({ config, env })).unreached).toEqual([]);
    // Each resolved the configuration, and refuses for what it lacks to do its work.
    await expect(listForgetLedgerTenants({ config })).rejects.toThrow(
      "Pruning the forget ledger needs runtime.personalData.forgetLedger",
    );
    for (const rotating of [rewrapTenantKeys, listTenantsUnderPreviousMaster]) {
      await expect(rotating({ config, env })).rejects.toThrow(
        "Rewrapping the tenants' keys needs runtime.personalData.keyWrapper",
      );
    }
  });

  it("reaches the tenants for their key copies under the registry's laws, and under none without one", async () => {
    expect((await removeStaleTenantKeys({ config, env, logger })).unreached).toEqual([]);
    await expect(removeStaleTenantKeys({ config, env, logger, registry })).rejects.toThrow(REFUSED);
  });

  it("refuses without the registry what no law is needed for", async () => {
    await expect(
      migrateTables({
        config: { storage: memory({ location: "eu" }), readModels: { search: memory() } },
      }),
    ).rejects.toThrow(
      'readModels.search declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so ',
    );
  });
});
