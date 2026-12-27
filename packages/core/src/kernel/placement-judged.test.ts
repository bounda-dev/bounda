import { describe, expect, it } from "vitest";
import { judgePlacement } from "../adapter/placement.ts";
import { configForTenant } from "../config/define-config.ts";
import type { Config, ProjectConfig } from "../config/types.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import type { PrivacyLaw } from "../modules/law.ts";
import type { Registry } from "../modules/registry.ts";
import { createApp } from "./app.ts";
import { gdpr } from "./laws/gdpr.ts";
import type { Law } from "./laws/law.ts";
import { migrateTables } from "./migrate.ts";
import { toBase64 } from "./personal-data/crypto.ts";
import { withEncryptedFiles } from "./personal-data/encrypted-files.ts";
import { personalDataInventory } from "./personal-data/inventory.ts";
import { pruneTenantForgetLedger } from "./personal-data/ledger-prune.ts";
import { listForgetLedgerTenants } from "./personal-data/ledger-tenants.ts";
import { masterKey } from "./personal-data/master-key.ts";
import {
  listTenantsUnderPreviousMaster,
  rewrapTenantKeys,
} from "./personal-data/master-rotation.ts";
import { listStrandedForgetLedgerEntries } from "./personal-data/stranded.ts";
import { defineTenantKeyStore } from "./personal-data/tenant-key-source.ts";
import {
  inspectTenantKeys,
  listTenants,
  listTenantsWithKeyCopies,
  removeStaleTenantKeys,
} from "./personal-data/tenant-key-stores.ts";
import { DEFAULT_TENANT } from "./personal-data/tenant-keys.ts";
import { rebuildReadModel } from "./read-model/rebuild.ts";
import { lawSaying, under } from "./test-support.ts";

// A read model kept in the United States under a storage in the European Union, without the
// safeguard the GDPR takes there.
const misplaced: Config = {
  storage: memory({ location: "eu" }),
  readModels: { search: memory({ location: "us" }) },
};
const placed: Config = { storage: memory() };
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

// What takes a configuration and no registry, by the laws it is handed.
const ALONE: readonly (readonly [
  string,
  (config: Config, laws?: readonly PrivacyLaw[]) => Promise<unknown>,
])[] = [
  ["migrateTables", (config, laws) => migrateTables({ config, ...given(laws) })],
  [
    "withEncryptedFiles",
    (config, laws) => withEncryptedFiles({ config, env, work: async () => "ran", ...given(laws) }),
  ],
  [
    "listTenantsWithKeyCopies",
    (config, laws) => listTenantsWithKeyCopies({ config, env, ...given(laws) }),
  ],
  ["inspectTenantKeys", (config, laws) => inspectTenantKeys({ config, env, ...given(laws) })],
  ["listTenants", (config, laws) => listTenants({ config, env, ...given(laws) })],
  [
    "removeStaleTenantKeys",
    (config, laws) => removeStaleTenantKeys({ config, env, logger, ...given(laws) }),
  ],
  [
    "listForgetLedgerTenants",
    (config, laws) => listForgetLedgerTenants({ config, ...given(laws) }),
  ],
  ["rewrapTenantKeys", (config, laws) => rewrapTenantKeys({ config, env, ...given(laws) })],
  [
    "listTenantsUnderPreviousMaster",
    (config, laws) => listTenantsUnderPreviousMaster({ config, env, ...given(laws) }),
  ],
];
const given = (laws: readonly PrivacyLaw[] | undefined) => (laws === undefined ? {} : { laws });

describe("where a store's placement is judged", () => {
  it.each([
    ["the app's start", () => createApp({ registry, config: misplaced })],
    [
      "the record of processing",
      async () => personalDataInventory({ registry, config: misplaced }),
    ],
    ["a rebuild", () => rebuildReadModel({ registry, config: misplaced, name: "search" })],
    [
      "a tool that hands its registry to withEncryptedFiles",
      () => withEncryptedFiles({ config: misplaced, registry, env, work: async () => "ran" }),
    ],
    [
      "a prune of the forget ledger",
      () => pruneTenantForgetLedger({ registry, config: misplaced, logger }),
    ],
    [
      "the listing of stranded entries",
      () => listStrandedForgetLedgerEntries({ registry, config: misplaced }),
    ],
    [
      "the removal of stale tenant keys",
      () => removeStaleTenantKeys({ registry, config: misplaced, env, logger }),
    ],
  ])("has the laws of the registry judge it at %s", async (_, run) => {
    await expect(run()).rejects.toThrow(REFUSED);
  });

  it.each(ALONE)("has the GDPR judge it at %s, given no laws and no registry", async (_, run) => {
    await expect(run(misplaced)).rejects.toThrow(REFUSED);
    await expect(run(misplaced, ["gdpr"])).rejects.toThrow(REFUSED);
  });

  it.each(ALONE)(
    "has the laws %s is given judge it, and refuses a list that names none or one Bounda does not admit",
    async (_, run) => {
      await expect(run(placed, ["pipeda" as PrivacyLaw])).rejects.toThrow(
        new ConfigurationError(
          'laws names "pipeda", which Bounda does not admit; it admits "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"',
        ),
      );
      await expect(run(placed, [])).rejects.toThrow(
        new ConfigurationError(
          'laws must be a list of the privacy laws the app is under, at least one of "gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa", not []',
        ),
      );
    },
  );

  it("goes by the registry's laws where a caller hands both", async () => {
    const laws = ["pipeda" as PrivacyLaw];
    expect(
      await withEncryptedFiles({ config: placed, registry, laws, env, work: async () => "ran" }),
    ).toBe("ran");
    expect(
      (await removeStaleTenantKeys({ config: placed, registry, laws, env, logger })).unreached,
    ).toEqual([]);
  });
});

describe("a tool that opens the tenant's database", () => {
  const clauses = { gdpr: "standard-contractual-clauses", lgpd: "brazilian-standard-clauses" };

  it.each([
    [["lgpd"], "br", clauses.lgpd],
    [["gdpr", "lgpd"], "eu", clauses],
  ])(
    "has the laws of the registry judge its stores, as the start does: %j",
    async (laws, location, safeguard) => {
      const under = {
        ...registry,
        personalData: { laws, categories: {}, automatedDecisions: {} },
      } as unknown as Registry;
      const config = {
        storage: memory({ location: location as "eu" }),
        runtime: {
          personalData: {
            forgetLedger: {
              store: memory({ location: "in", safeguard: safeguard as never }),
              keepFor: "30d",
            },
          },
        },
      } satisfies Config;
      const app = await createApp({ registry: under, config });
      await app.stop();
      expect(await pruneTenantForgetLedger({ registry: under, config, logger })).toMatchObject({
        tenant: DEFAULT_TENANT,
      });
      expect(await listStrandedForgetLedgerEntries({ registry: under, config })).toMatchObject({
        entries: [],
        unreached: [],
      });
    },
  );
});

// Two laws of the tests' own beside the GDPR: one takes a store wherever it is kept, and rests
// keeping it nowhere on a safeguard, the other refuses one kept in Germany, which the GDPR takes
// under a storage in the European Union.
const lax = lawSaying("lax", {
  keepsUnderSafeguard: () => false,
  storeSafeguard: () => undefined,
  placement: () => undefined,
});
const strict = lawSaying("strict", {
  storeSafeguard: () => undefined,
  placement: ({ path, location }) => {
    if (location === "de") throw new ConfigurationError(`${path} is kept in "de"`);
  },
});

describe("a store's placement under several laws", () => {
  const judge = (laws: readonly Law[], holder: object) => () =>
    judgePlacement({
      laws,
      active: laws,
      path: "readModels.search",
      holder,
      where: "eu",
      fix: () => "move it",
    });

  it.each([
    ["the first", [gdpr, lax]],
    ["the last", [lax, gdpr]],
  ])("is refused by the law that refuses it, named, when it is %s", (_, laws) => {
    expect(judge(laws, { location: "us" })).toThrow(
      /^readModels\.search keeps its data in "us" without a safeguard, storage keeps the app's in "eu", and gdpr takes one for a store kept in "us": /,
    );
    expect(judge(laws, { location: "us", safeguard: { gdpr: "pipeda" } })).toThrow(
      /^readModels\.search, under gdpr, keeps its data in "us" under the safeguard "pipeda", /,
    );
    expect(judge(laws, { location: "us", safeguard: { gdpr: "trust" } })).toThrow(
      /^readModels\.search, under gdpr, declares the safeguard "trust", which is none of /,
    );
    expect(judge(laws, { location: "de" })).not.toThrow();
  });

  it.each([
    ["the first", [strict, gdpr]],
    ["the last", [gdpr, strict]],
  ])("is refused by a law the GDPR's verdict does not stand for, when it is %s", (_, laws) => {
    expect(judge(laws, { location: "de" })).toThrow(
      new ConfigurationError('readModels.search, under strict, is kept in "de"'),
    );
    expect(judge(laws, { location: "fr" })).not.toThrow();
  });

  it("is refused in the law's words alone under one law, and without a law's name for what no law is needed for", () => {
    expect(judge([strict], { location: "de" })).toThrow(
      new ConfigurationError('readModels.search is kept in "de"'),
    );
    expect(judge([gdpr, strict], {})).toThrow(
      /^readModels\.search declares no location, and storage keeps the app's in "eu": /,
    );
  });

  it("names the law at the start of an app under both", async () => {
    await expect(
      createApp({
        registry: {
          ...registry,
          personalData: under({ categories: {}, automatedDecisions: {} }, [lax, gdpr]),
        } as unknown as Registry,
        config: misplaced,
      }),
    ).rejects.toThrow(
      /^readModels\.search keeps its data in "us" without a safeguard, storage keeps the app's in "eu", and gdpr takes one for a store kept in "us": /,
    );
  });
});

describe("the other tenants an app reaches", () => {
  const refused = new ConfigurationError('readModels.search is kept in "de"');
  const underStrict = {
    ...registry,
    personalData: under({ categories: {}, automatedDecisions: {} }, [strict]),
  } as unknown as Registry;
  const world = () => {
    const keys = createMemoryTenantKeyStore();
    const ledger = memory({ location: "eu" });
    const project: ProjectConfig = ({ tenant }) => ({
      storage: memory({ location: "eu" }),
      ...(tenant === "globex" ? { readModels: { search: memory({ location: "de" }) } } : {}),
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }),
          tenantKeys: defineTenantKeyStore(() => keys, { location: "eu" }),
          forgetLedger: { store: tenant === "globex" ? memory({ location: "eu" }) : ledger },
        },
      },
    });
    const secrets = {
      BOUNDA_MASTER_KEY: toBase64(crypto.getRandomValues(new Uint8Array(32))),
    };
    const start = (of: Registry) =>
      createApp({
        registry: of,
        config: configForTenant({ config: project, tenant: DEFAULT_TENANT }),
        env: secrets,
        logger,
        project: { config: project, tenants: ["globex"] },
      });
    return { project, secrets, start };
  };

  it.each([
    ["the app's laws refuse", underStrict, [{ tenant: "globex", error: refused }]],
    ["they take", registry, []],
  ])(
    "are judged under the app's laws when it removes the copies of its key: one whose configuration %s",
    async (_, of, unreached) => {
      const app = await world().start(of);
      try {
        expect((await app.removeKeyCopies()).unreached).toEqual(unreached);
      } finally {
        await app.stop();
      }
    },
  );

  it.each([
    ["the app's laws refuse", underStrict, [{ tenant: "globex", error: refused }], false],
    ["they take", registry, [], true],
  ])(
    "are judged under them when it is forgotten, for its key and for the ledgers left: one whose configuration %s",
    async (_, of, unreached, cleared) => {
      const app = await world().start(of);
      try {
        const { keyCopies } = await app.forgetTenant(DEFAULT_TENANT, {
          despiteLegalObligations: true,
        });
        expect(keyCopies.unreached).toEqual(unreached);
        await app.runUntilIdle();
        expect((await app.status()).forgottenTenant).toMatchObject({
          forgetLedgerCleared: cleared,
        });
      } finally {
        await app.stop();
      }
    },
  );

  it.each([
    ["the registry's laws refuse", underStrict, [{ tenant: "globex", error: refused }]],
    ["they take", registry, []],
  ])(
    "are judged under the registry's laws by the listing of stranded entries: one whose configuration %s",
    async (_, of, unreached) => {
      const { project, secrets } = world();
      const listed = await listStrandedForgetLedgerEntries({
        registry: of,
        config: project,
        env: secrets,
        tenants: ["globex"],
      });
      expect(listed.unreached).toEqual(unreached);
    },
  );
});
