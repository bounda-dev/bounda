import { ConfigurationError } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import {
  formatKeyCopiesLeft,
  formatRemovedCopy,
  formatStale,
  formatTenantKeysStatus,
  tenantKeysStatusJson,
} from "./tenant-key-output.ts";

const where = "in the tenant key store hooli's configuration names";

describe("formatStale", () => {
  it("says what the store the tenant's configuration names holds of the copy", () => {
    const none = { versions: [], files: [] };
    const stale = { tenant: "acme", namedBy: "hooli", former: false, retired: none };
    expect(formatStale({ ...stale, named: "holds", lost: none })).toBe(
      `acme: a copy of its key ${where}; the store its own configuration names holds the same key: remove it with bounda tenant-key remove-stale acme`,
    );
    expect(formatStale({ ...stale, named: "forgotten", lost: none })).toBe(
      `acme: a copy of its key ${where}, though it is forgotten: remove it with bounda tenant-key remove-stale acme`,
    );
    expect(
      formatStale({ ...stale, named: "differs", lost: { versions: ["t-1", "t-0"], files: [] } }),
    ).toBe(
      `acme: a copy of its key ${where}, holding versions t-1, t-0, which the store its own configuration names neither holds nor retired`,
    );
    expect(
      formatStale({ ...stale, named: "differs", lost: { versions: ["t-1"], files: ["f-1"] } }),
    ).toContain("holding versions t-1 and file keys f-1, which");
    expect(
      formatStale({ ...stale, named: "differs", lost: { versions: [], files: ["f-1"] } }),
    ).toContain("holding file keys f-1, which");
    expect(formatStale({ ...stale, named: "lacks", lost: { versions: ["t-1"], files: [] } })).toBe(
      `acme: a copy of its key ${where}, the only one: the store its own configuration names holds no record of it: move it there with bounda tenant-key remove-stale acme, or start acme's app, which moves it, once its configuration names a tenant key store`,
    );
  });

  it("says the store is a former one, and what the copy holds that its own store retired", () => {
    const none = { versions: [], files: [] };
    expect(
      formatStale({
        tenant: "acme",
        namedBy: "hooli",
        former: true,
        named: "holds",
        lost: none,
        retired: { versions: ["t-0"], files: ["f-0"] },
      }),
    ).toBe(
      "acme: a copy of its key in the tenant key store hooli's configuration names among its former ones; the store its own configuration names holds the same key, and retired versions t-0 and file keys f-0, which the copy holds too: remove it with bounda tenant-key remove-stale acme",
    );
    expect(
      formatStale({
        tenant: "acme",
        namedBy: "hooli",
        former: false,
        named: "holds",
        lost: none,
        retired: { versions: [], files: ["f-0"] },
      }),
    ).toContain(
      `${where}; the store its own configuration names holds the same key, and retired file keys f-0`,
    );
  });
});

describe("formatTenantKeysStatus", () => {
  it("names every tenant not read once, as the runtime would log its error", () => {
    const error = new Error("refused for ana@example.com");
    const { out, err } = formatTenantKeysStatus(
      {
        stores: 3,
        underPreviousMaster: ["acme", "globex"],
        stale: [],
        failed: [
          { tenant: "acme", error },
          { tenant: "initech", error },
        ],
        unreached: [{ tenant: "acme", error }],
      },
      "omit",
    );
    expect(out).toEqual([
      "3 tenant key store(s) read",
      "2 tenant(s) with a key under a previous master key: acme, globex; rewrap them with bounda tenant-key rewrap-master",
    ]);
    expect(err).toEqual([
      "error: the stores acme's configuration names could not be listed: Error",
      "error: acme's key could not be read: Error",
      "error: initech's key could not be read: Error",
      "2 tenant(s) not read: what their stores hold is unknown, so keep the previous master keys",
    ]);
    expect(
      formatTenantKeysStatus(
        { stores: 1, underPreviousMaster: [], stale: [], failed: [], unreached: [] },
        "include",
      ),
    ).toEqual({
      out: ["1 tenant key store(s) read", "no tenant's key read is under a previous master key"],
      err: [],
    });
  });
});

describe("formatTenantKeysStatus on forgotten tenants' copies", () => {
  it("fails on each copy of a forgotten tenant's key holding a version or a file key, and on none holding neither", () => {
    const copy = (versions: readonly string[], files: readonly string[]) => ({
      tenant: "acme",
      namedBy: "hooli",
      former: false,
      named: "forgotten" as const,
      lost: { versions, files },
      retired: { versions: [], files: [] },
    });
    const status = (stale: ReturnType<typeof copy>[]) =>
      formatTenantKeysStatus(
        { stores: 2, underPreviousMaster: [], stale, failed: [], unreached: [] },
        "omit",
      );
    expect(status([copy([], [])]).err).toEqual([]);
    expect(status([copy(["t-1"], []), copy([], ["f-1", "f-2"]), copy([], [])])).toEqual({
      out: [
        "2 tenant key store(s) read",
        "no tenant's key read is under a previous master key",
        `acme: a copy of its key ${where}, though it is forgotten: remove it with bounda tenant-key remove-stale acme`,
        `acme: a copy of its key ${where}, though it is forgotten: remove it with bounda tenant-key remove-stale acme`,
        `acme: a copy of its key ${where}, though it is forgotten: remove it with bounda tenant-key remove-stale acme`,
      ],
      err: [
        "error: 2 copy(ies) of forgotten tenants' keys left: remove them with bounda tenant-key remove-stale",
      ],
    });
    expect(formatStale({ ...copy([], ["f-1", "f-2"]), named: "differs" })).toContain(
      "holding file keys f-1, f-2, which",
    );
  });
});

describe("formatKeyCopiesLeft and formatRemovedCopy", () => {
  it("names each copy left and each store not listed, and each copy removed", () => {
    const error = new Error("store unavailable");
    expect(
      formatKeyCopiesLeft(
        {
          refused: [
            { tenant: "acme", namedBy: "hooli", former: false, moved: false, named: null, error },
            {
              tenant: "globex",
              namedBy: "hooli",
              former: true,
              moved: true,
              named: "holds",
              error,
            },
          ],
          unreached: [{ tenant: "globex", error }],
        },
        "include",
      ),
    ).toEqual([
      "error: the stores globex's configuration names could not be listed: store unavailable",
      `error: acme's copy ${where} was not removed: store unavailable`,
      `error: globex's copy ${where} among its former ones was moved into the store its own configuration names but not removed: store unavailable`,
    ]);
    expect(
      formatRemovedCopy({ tenant: "acme", namedBy: "hooli", former: false, moved: false }),
    ).toBe(`removed acme's copy ${where}`);
    expect(
      formatRemovedCopy({ tenant: "acme", namedBy: "hooli", former: true, moved: false }),
    ).toBe(`removed acme's copy ${where} among its former ones`);
    expect(formatRemovedCopy({ tenant: "acme", namedBy: "hooli", former: true, moved: true })).toBe(
      "moved acme's only record from the tenant key store hooli's configuration names among its former ones into the store its own configuration names, and removed it there",
    );
  });
});

describe("formatTenantKeysStatus on tenants whose only record a store their configuration does not name holds", () => {
  it("fails once a tenant for all its copies, and says how to move them", () => {
    const only = (tenant: string, former: boolean) => ({
      tenant,
      namedBy: "hooli",
      former,
      named: "lacks" as const,
      lost: { versions: ["t-1"], files: [] },
      retired: { versions: [], files: [] },
    });
    const { out, err } = formatTenantKeysStatus(
      {
        stores: 3,
        underPreviousMaster: [],
        stale: [only("acme", false), only("acme", true), only("globex", true)],
        failed: [],
        unreached: [],
      },
      "omit",
    );
    expect(out).toHaveLength(5);
    expect(err).toEqual([
      "error: 2 tenant(s) whose record only a store their configuration does not name holds: move them with bounda tenant-key remove-stale, or start their apps, once their configurations name a tenant key store",
    ]);
  });
});

describe("tenantKeysStatusJson", () => {
  it("prints the inspection, each error as the runtime would log it", () => {
    const stale = {
      tenant: "acme",
      namedBy: "hooli",
      former: true,
      named: "lacks" as const,
      lost: { versions: ["t-1"], files: [] },
      retired: { versions: [], files: [] },
    };
    const inspection = {
      stores: 2,
      underPreviousMaster: ["globex"],
      stale: [stale],
      failed: [{ tenant: "initech", error: new Error("refused for ana@example.com") }],
      unreached: [{ tenant: "umbrella", error: new ConfigurationError("no store") }],
    };
    expect(tenantKeysStatusJson(inspection, "omit")).toEqual({
      stores: 2,
      underPreviousMaster: ["globex"],
      stale: [stale],
      failed: [{ tenant: "initech", errorName: "Error", errorCode: null, errorMessage: null }],
      unreached: [
        {
          tenant: "umbrella",
          errorName: "ConfigurationError",
          errorCode: "INVALID_CONFIGURATION",
          errorMessage: null,
        },
      ],
    });
    expect(tenantKeysStatusJson(inspection, "include").failed).toEqual([
      {
        tenant: "initech",
        errorName: "Error",
        errorCode: null,
        errorMessage: "refused for ana@example.com",
      },
    ]);
  });
});

describe("formatTenantKeysStatus on tenants forgotten and made anew", () => {
  it("names each copy of the forgetting, fails once a tenant, and says what the operator decides", () => {
    const anew = (tenant: string) => ({
      tenant,
      namedBy: "hooli",
      former: true,
      named: "anew" as const,
      lost: { versions: [], files: [] },
      retired: { versions: [], files: [] },
    });
    expect(formatStale(anew("acme"))).toBe(
      "acme: a copy of its key in the tenant key store hooli's configuration names among its former ones, holding its forgetting, while the store its own configuration names holds a live record of it, made anew since: forget it with bounda forget-tenant acme if it is not meant to live again, after which the copy goes, or remove the copy with bounda tenant-key remove-stale acme --despite-forgetting",
    );
    const { err } = formatTenantKeysStatus(
      {
        stores: 2,
        underPreviousMaster: [],
        stale: [anew("acme"), anew("acme"), anew("globex")],
        failed: [],
        unreached: [],
      },
      "omit",
    );
    expect(err).toEqual([
      "error: 2 tenant(s) forgotten and made anew since, their forgetting in a store their configuration does not name: forget each not meant to live again, or remove its copy with bounda tenant-key remove-stale --despite-forgetting",
    ]);
  });
});
