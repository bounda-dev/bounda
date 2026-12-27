import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { gdpr } from "../kernel/laws/gdpr.ts";
import { defineForgetLedger } from "../kernel/personal-data/forget-ledger.ts";
import { defineKeyWrapper } from "../kernel/personal-data/key-wrapper.ts";
import { masterKey } from "../kernel/personal-data/master-key.ts";
import { defineTenantKeyStore } from "../kernel/personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../kernel/personal-data/tenant-keys.ts";
import { createMemoryForgetLedgers } from "../memory/forget-ledger.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import { type DataLocation, partialAdequacyOf, regimeOf } from "../modules/data-location.ts";
import {
  ADEQUATE_COUNTRIES,
  PARTIAL_ADEQUACY,
  STORE_SAFEGUARDS,
  type StoreSafeguard,
} from "../modules/recipient.ts";
import { resolveConfig } from "./schema.ts";
import type { Config } from "./types.ts";

const keyWrapper = masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" });
const ledger = () => createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);

const OTHERS =
  '"standard-contractual-clauses" (article 46(2)(c)), "binding-corporate-rules" (article 47), "code-of-conduct" (article 46(2)(e)), "certification" (article 46(2)(f))';
const PARTIALS =
  '"data-privacy-framework" (article 45), "pipeda" (article 45), "appi" (article 45), "pipa" (article 45)';
const SAFEGUARDS = `${PARTIALS}, ${OTHERS}`;

const US =
  'the adequacy decision for data kept in the country US, Commission Implementing Decision (EU) 2023/1795, is for organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce alone: once you verified the provider keeping it is on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material, declare safeguard: "data-privacy-framework" beside its location, or declare one of';

const abroad = (path: string, location: string, fix: string, declared = "without a safeguard") =>
  `${path} keeps its data in "${location}" ${declared}, storage keeps the app's in "eu", in the European Economic Area, and ${US} ${OTHERS}, or keep it where the storage is and ${fix}`;

const uncovered = (location: string, where: string, declared = "without a safeguard") =>
  `runtime.personalData.tenantKeys keeps its data in "${location}" ${declared}, storage keeps the app's in "eu", in the European Economic Area, and no adequacy decision of the European Commission covers data kept ${where}: declare its safeguard beside its location, one of ${OTHERS}, or keep it where the storage is and give its memory() location: "eu"`;

const KNOWN =
  'a country by its ISO 3166-1 alpha-2 code in lower case, such as "de", or one of "eu", "eea", "fedramp", "fedramp-high", "global"';

// A store placed as an unchecked configuration may, whatever its types refuse.
const placed = (location: DataLocation | undefined, safeguard: StoreSafeguard) =>
  ({ ...memory(), ...(location === undefined ? {} : { location }), safeguard }) as ReturnType<
    typeof memory
  >;

const kept = (
  personalData: NonNullable<NonNullable<Config["runtime"]>["personalData"]>,
  storage = memory({ location: "eu" }),
): Config => ({
  storage,
  runtime: {
    personalData: {
      keyWrapper:
        storage.location === undefined
          ? keyWrapper
          : masterKey({ from: "BOUNDA_MASTER_KEY", location: storage.location }),
      ...personalData,
    },
  },
});

describe("checkLocations", () => {
  it("lets every store declare a location of its own while the storage declares none", () => {
    expect(() =>
      resolveConfig(
        {
          storage: memory(),
          readModels: { search: memory({ location: "us" }), totals: memory() },
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: memory({ location: "ch" }),
              forgetLedger: { store: defineForgetLedger(ledger) },
            },
          },
        },
        [gdpr],
        null,
      ),
    ).not.toThrow();
  });

  it("accepts every store kept where the storage declares it is", () => {
    const config = resolveConfig(
      {
        storage: memory({ location: "eu" }),
        readModels: { search: memory({ location: "eu" }) },
        runtime: {
          personalData: {
            keyWrapper,
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, { location: "eu" }),
            forgetLedger: { store: memory({ location: "eu" }) },
          },
        },
      },
      [gdpr],
      null,
    );
    expect(config.readModels.search?.location).toBe("eu");
  });

  it("refuses a read model kept elsewhere than the storage, or that declares nowhere", () => {
    expect(() =>
      resolveConfig(
        {
          storage: memory({ location: "eu" }),
          readModels: { search: memory({ location: "us" }) },
        },
        [gdpr],
        null,
      ),
    ).toThrow(abroad("readModels.search", "us", 'give its memory() location: "eu"'));
    expect(() =>
      resolveConfig(
        { storage: memory({ location: "eu" }), readModels: { search: memory() } },
        [gdpr],
        null,
      ),
    ).toThrow(
      'readModels.search declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so give its memory() location: "eu"',
    );
  });

  it("refuses a tenant key store kept elsewhere, by what declares it", () => {
    expect(() =>
      resolveConfig(kept({ tenantKeys: memory({ location: "us" }) }), [gdpr], null),
    ).toThrow(abroad("runtime.personalData.tenantKeys", "us", 'give its memory() location: "eu"'));
    expect(() =>
      resolveConfig(
        kept({ tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore) }),
        [gdpr],
        null,
      ),
    ).toThrow(
      'runtime.personalData.tenantKeys declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so declare it through defineTenantKeyStore(create, { location: "eu" })',
    );
  });

  it("refuses a forget ledger kept elsewhere, by what declares it", () => {
    expect(() =>
      resolveConfig(
        kept({ forgetLedger: { store: defineForgetLedger(ledger, { location: "us" }) } }),
        [gdpr],
        null,
      ),
    ).toThrow(
      abroad(
        "runtime.personalData.forgetLedger.store",
        "us",
        'declare it through defineForgetLedger(create, { location: "eu" })',
      ),
    );
    expect(() => resolveConfig(kept({ forgetLedger: { store: memory() } }), [gdpr], null)).toThrow(
      'runtime.personalData.forgetLedger.store declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so give its memory() location: "eu"',
    );
  });

  it("refuses a key wrapper kept elsewhere, since the master key opens every tenant's key", () => {
    const wrapper = (location?: DataLocation) =>
      defineKeyWrapper(
        () => {
          throw new Error("never built");
        },
        location === undefined ? {} : { location },
      );
    expect(() => resolveConfig(kept({ keyWrapper: wrapper("eu") }), [gdpr], null)).not.toThrow();
    expect(() =>
      resolveConfig(kept({ keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }) }), [gdpr], null),
    ).toThrow(
      'runtime.personalData.keyWrapper declares no location, and storage keeps the app\'s in "eu": every store says where it is kept, so declare it through masterKey({ from, location: "eu" }) or defineKeyWrapper(create, { location: "eu" })',
    );
    expect(() => resolveConfig(kept({ keyWrapper: wrapper("us") }), [gdpr], null)).toThrow(
      abroad(
        "runtime.personalData.keyWrapper",
        "us",
        'declare it through masterKey({ from, location: "eu" }) or defineKeyWrapper(create, { location: "eu" })',
      ),
    );
    expect(() =>
      resolveConfig(kept({ keyWrapper: wrapper() }, memory()), [gdpr], null),
    ).not.toThrow();
  });

  it("refuses a location Bounda does not know, wherever it is declared", () => {
    for (const location of [
      "",
      "  ",
      "uk",
      "europe",
      "jurisdiction eu",
      "fedramp-moderate",
      42,
      null,
    ]) {
      const declared = { ...memory(), location } as unknown as ReturnType<typeof memory>;
      expect(() => resolveConfig({ storage: declared }, [gdpr], null)).toThrow(
        `storage declares where it keeps its data as ${JSON.stringify(location)}, which is no location Bounda knows: ${KNOWN}`,
      );
      expect(() =>
        resolveConfig({ storage: memory(), readModels: { search: declared } }, [gdpr], null),
      ).toThrow(
        `readModels.search declares where it keeps its data as ${JSON.stringify(location)}, which is no location Bounda knows: ${KNOWN}`,
      );
      expect(() =>
        resolveConfig(
          kept(
            { keyWrapper: { ...masterKey({ from: "BOUNDA_MASTER_KEY" }), location } as never },
            memory(),
          ),
          [gdpr],
          null,
        ),
      ).toThrow(
        `runtime.personalData.keyWrapper declares where it keeps its data as ${JSON.stringify(location)}, which is no location Bounda knows: ${KNOWN}`,
      );
      expect(() => resolveConfig(kept({ tenantKeys: declared }, memory()), [gdpr], null)).toThrow(
        `runtime.personalData.tenantKeys declares where it keeps its data as ${JSON.stringify(location)}, which is no location Bounda knows: ${KNOWN}`,
      );
    }
  });

  it("accepts every store kept in another location under a safeguard", () => {
    const config = resolveConfig(
      {
        storage: memory({ location: "eu" }),
        readModels: { search: memory({ location: "us", safeguard: "data-privacy-framework" }) },
        runtime: {
          personalData: {
            keyWrapper: masterKey({
              from: "BOUNDA_MASTER_KEY",
              location: "us",
              safeguard: "standard-contractual-clauses",
            }),
            tenantKeys: defineTenantKeyStore(createMemoryTenantKeyStore, {
              location: "ca",
              safeguard: "pipeda",
            }),
            forgetLedger: {
              store: defineForgetLedger(ledger, {
                location: "us",
                safeguard: "binding-corporate-rules",
              }),
            },
          },
        },
      },
      [gdpr],
      null,
    );
    expect(config.readModels.search?.safeguard).toBe("data-privacy-framework");
    expect(config.runtime.personalData.tenantKeys?.safeguard).toBe("pipeda");
    for (const safeguard of ["code-of-conduct", "certification"] as const) {
      expect(() =>
        resolveConfig(kept({ tenantKeys: memory({ location: "us", safeguard }) }), [gdpr], null),
      ).not.toThrow();
    }
  });

  it("refuses a safeguard on a store kept under the storage's legal regime, which is no transfer", () => {
    expect(() =>
      resolveConfig(
        kept({ tenantKeys: placed("eu", "standard-contractual-clauses") }),
        [gdpr],
        null,
      ),
    ).toThrow(
      new ConfigurationError(
        'runtime.personalData.tenantKeys keeps its data in "eu" under a safeguard, and storage keeps the app\'s in "eu", both in the European Economic Area, so keeping it there is no transfer: remove its safeguard',
      ),
    );
    expect(() =>
      resolveConfig(
        kept(
          {
            tenantKeys: memory({ location: "fedramp", safeguard: "data-privacy-framework" }),
          },
          memory({ location: "us" }),
        ),
        [gdpr],
        null,
      ),
    ).toThrow(
      'runtime.personalData.tenantKeys keeps its data in "fedramp" under a safeguard, and storage keeps the app\'s in "us", both in the country US, so keeping it there is no transfer: remove its safeguard',
    );
  });

  it("refuses a safeguard on the storage, which is where the app keeps its data", () => {
    expect(() =>
      resolveConfig(
        { storage: memory({ location: "us", safeguard: "certification" }) },
        [gdpr],
        null,
      ),
    ).toThrow(
      "storage declares a safeguard, and storage is where the app keeps its data, not a transfer out of it: a safeguard belongs to a store kept in another location than storage's",
    );
  });

  it("refuses a safeguard under a storage that declares no location", () => {
    expect(() =>
      resolveConfig(
        {
          storage: memory(),
          readModels: { search: memory({ location: "us", safeguard: "certification" }) },
        },
        [gdpr],
        null,
      ),
    ).toThrow(
      'readModels.search keeps its data in "us" under a safeguard, and storage declares no location, so nothing tells whether that is a transfer: declare where storage keeps the app\'s data',
    );
  });

  it("refuses a safeguard without a location, as an unchecked configuration may hold", () => {
    expect(() =>
      resolveConfig(kept({ tenantKeys: placed(undefined, "certification") }), [gdpr], null),
    ).toThrow(
      "runtime.personalData.tenantKeys declares a safeguard and no location: a safeguard allows keeping data in a location, so declare where it keeps its data beside it",
    );
  });

  it("refuses a derogation, and anything that is no safeguard a store declares", () => {
    const at = (safeguard: unknown) =>
      kept({
        forgetLedger: {
          store: defineForgetLedger(ledger, { location: "us", safeguard } as never),
        },
      });
    expect(() => resolveConfig(at("derogation"), [gdpr], null)).toThrow(
      `runtime.personalData.forgetLedger.store rests keeping its data abroad on "derogation", which article 49 allows for occasional transfers alone, never for data kept there as long as the app runs: declare one of ${SAFEGUARDS}`,
    );
    for (const safeguard of ["privacy-shield", "", 7, null]) {
      expect(() => resolveConfig(at(safeguard), [gdpr], null)).toThrow(
        `runtime.personalData.forgetLedger.store declares the safeguard ${JSON.stringify(safeguard)}, which is none of ${SAFEGUARDS}`,
      );
    }
    expect(() => resolveConfig(at("adequacy"), [gdpr], null)).toThrow(
      `runtime.personalData.forgetLedger.store declares the safeguard "adequacy", which its location says: remove it where an adequacy decision covers the whole country, and where one covers some recipients alone, declare the safeguard that names it, one of ${PARTIALS}`,
    );
  });

  it("tells the case a location is written in from a location it does not know", () => {
    for (const location of ["DE", "EU", "Fedramp"]) {
      expect(() =>
        resolveConfig(kept({ tenantKeys: { ...memory(), location } as never }), [gdpr], null),
      ).toThrow(
        `runtime.personalData.tenantKeys declares where it keeps its data as "${location}", which is no location Bounda knows: write it "${location.toLowerCase()}": ${KNOWN}`,
      );
    }
  });

  it("accepts a store kept elsewhere under the storage's legal regime without a safeguard", () => {
    const at = (storage: DataLocation, location: DataLocation) =>
      resolveConfig(
        kept({ tenantKeys: memory({ location }) }, memory({ location: storage })),
        [gdpr],
        null,
      );
    for (const [storage, location] of [
      ["eu", "de"],
      ["eu", "eea"],
      ["eu", "no"],
      ["eu", "re"],
      ["eu", "ax"],
      ["de", "fr"],
      ["eea", "is"],
      ["us", "fedramp"],
      ["us", "fedramp-high"],
      ["fedramp", "fedramp-high"],
      ["ch", "ch"],
    ] as const) {
      expect(() => at(storage, location), `${location} under ${storage}`).not.toThrow();
    }
  });

  it("refuses a store kept under another legal regime without a safeguard, by what each is", () => {
    expect(() =>
      resolveConfig(kept({ tenantKeys: memory({ location: "fedramp" }) }), [gdpr], null),
    ).toThrow(
      abroad("runtime.personalData.tenantKeys", "fedramp", 'give its memory() location: "eu"'),
    );
    expect(() =>
      resolveConfig(kept({ tenantKeys: memory({ location: "bl" }) }), [gdpr], null),
    ).toThrow(uncovered("bl", "in the country BL"));
    expect(() =>
      resolveConfig(kept({ tenantKeys: memory({ location: "global" }) }), [gdpr], null),
    ).toThrow(uncovered("global", "anywhere in the world"));
    expect(() =>
      resolveConfig(
        kept({ tenantKeys: memory({ location: "us" }) }, memory({ location: "ch" })),
        [gdpr],
        null,
      ),
    ).toThrow(
      'runtime.personalData.tenantKeys keeps its data in "us" without a safeguard, storage keeps the app\'s in "ch", in the country CH, and the adequacy decision for data kept in the country US',
    );
  });

  it("accepts without a safeguard a store in the European Economic Area, or in a country an adequacy decision covers whole, wherever the storage is", () => {
    for (const location of [
      ...ADEQUATE_COUNTRIES.map((country) => country.toLowerCase() as Lowercase<typeof country>),
    ] as const) {
      expect(
        () => resolveConfig(kept({ tenantKeys: memory({ location }) }), [gdpr], null),
        location,
      ).not.toThrow();
    }
    for (const location of ["eu", "de", "gf"] as const) {
      expect(
        () =>
          resolveConfig(
            kept({ tenantKeys: memory({ location }) }, memory({ location: "ch" })),
            [gdpr],
            null,
          ),
        location,
      ).not.toThrow();
    }
  });

  it("refuses a safeguard there, which nothing needs", () => {
    for (const safeguard of STORE_SAFEGUARDS) {
      expect(() =>
        resolveConfig(kept({ tenantKeys: placed("ch", safeguard) }), [gdpr], null),
      ).toThrow(
        new ConfigurationError(
          'runtime.personalData.tenantKeys keeps its data in "ch" under a safeguard, and an adequacy decision of the European Commission covers the country CH whole: remove its safeguard',
        ),
      );
      expect(() =>
        resolveConfig(
          kept({ tenantKeys: placed("de", safeguard) }, memory({ location: "us" })),
          [gdpr],
          null,
        ),
      ).toThrow(
        new ConfigurationError(
          'runtime.personalData.tenantKeys keeps its data in "de" under a safeguard, in the European Economic Area, so keeping it there is no transfer out of it: remove its safeguard',
        ),
      );
    }
  });

  it("holds a store where a decision covers some providers alone to that decision's safeguard, or another of articles 46 and 47", () => {
    for (const location of ["us", "fedramp", "fedramp-high", "ca", "jp", "kr"] as const) {
      const partial = partialAdequacyOf(regimeOf(location));
      for (const safeguard of STORE_SAFEGUARDS) {
        const resolving = () =>
          resolveConfig(kept({ tenantKeys: placed(location, safeguard) }), [gdpr], null);
        const another = Object.values(PARTIAL_ADEQUACY).some(
          (decision) => decision !== partial && decision.safeguard === safeguard,
        );
        if (!another) {
          expect(resolving, `${safeguard} in ${location}`).not.toThrow();
          continue;
        }
        expect(resolving, `${safeguard} in ${location}`).toThrow(
          `runtime.personalData.tenantKeys keeps its data in "${location}" under the safeguard "${safeguard}", which names the adequacy decision of another country, storage keeps the app's in "eu", in the European Economic Area, and the adequacy decision for data kept in the country ${regimeOf(location)}, ${partial?.decision}, is for ${partial?.covers} alone: once you verified the provider keeping it is ${partial?.condition}, declare safeguard: "${partial?.safeguard}" beside its location, or declare one of ${OTHERS}, or keep it where the storage is and give its memory() location: "eu"`,
        );
      }
    }
    expect(() => resolveConfig(kept({ tenantKeys: placed("us", "pipeda") }), [gdpr], null)).toThrow(
      abroad(
        "runtime.personalData.tenantKeys",
        "us",
        'give its memory() location: "eu"',
        'under the safeguard "pipeda", which names the adequacy decision of another country',
      ),
    );
  });

  it("refuses a partial decision's safeguard where no adequacy decision covers, and accepts the others", () => {
    for (const [location, where] of [
      ["in", "in the country IN"],
      ["global", "anywhere in the world"],
    ] as const) {
      expect(() =>
        resolveConfig(kept({ tenantKeys: placed(location, "appi") }), [gdpr], null),
      ).toThrow(
        uncovered(
          location,
          where,
          'under the safeguard "appi", which names the adequacy decision of another country',
        ),
      );
      expect(() =>
        resolveConfig(
          kept({ tenantKeys: placed(location, "standard-contractual-clauses") }),
          [gdpr],
          null,
        ),
      ).not.toThrow();
    }
  });

  it('refuses a storage in "global", which keeps the app\'s data in no jurisdiction', () => {
    expect(() => resolveConfig({ storage: memory({ location: "global" }) }, [gdpr], null)).toThrow(
      'storage declares the location "global", and storage is where the app keeps its data, which "global" places in no jurisdiction: declare where it keeps it, or no location',
    );
  });
});
