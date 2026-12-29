import { describe, expect, it, vi } from "vitest";
import type { TenancyStore } from "../../adapter/storage/tenancy-store.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  TenantForgottenError,
  TenantFrozenError,
} from "../../contracts/errors.ts";
import { createMemoryTenancyStore } from "../../memory/tenancy-store.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import { toBase64, unwrapUnderTenantKey, wrapUnderTenantKey } from "./crypto.ts";
import { buildKeyWrapper, type CryptoKeyWrapper } from "./key-wrapper.ts";
import { masterKey } from "./master-key.ts";
import { type OpenTenantKeysArgs, openTenantKeys } from "./tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "./wrapped-keys.ts";

const randomKey = (): string => toBase64(crypto.getRandomValues(new Uint8Array(32)));

const env = { FIRST: randomKey(), SECOND: randomKey() };

const masterOf = (from: string, previous: readonly string[] = []): Promise<CryptoKeyWrapper> =>
  buildKeyWrapper({ definition: masterKey({ from, previous }), env });

interface World {
  readonly store: TenantKeyStore;
  readonly tenancy: TenancyStore;
  readonly clock: ReturnType<typeof createFixedClock>;
}

const world = (): World => ({
  store: createMemoryTenantKeyStore(),
  tenancy: createMemoryTenancyStore(),
  clock: createFixedClock(new Date("2026-01-01T00:00:00.000Z")),
});

const open = async (
  { store, tenancy, clock }: World,
  overrides: Partial<OpenTenantKeysArgs> = {},
) =>
  openTenantKeys({
    tenant: "acme",
    store,
    tenancy,
    master: await masterOf("FIRST"),
    clock,
    holdsTenantWrapped: async () => false,
    ...overrides,
  });

// Whether `key` opens what `sealer` sealed: the same version of the tenant's key.
const sameKey = async (sealer: CryptoKey, key: CryptoKey): Promise<boolean> => {
  const person = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  const wrapped = await wrapUnderTenantKey(person, sealer);
  return unwrapUnderTenantKey({ wrapped, tenantKey: key, extractable: false }).then(
    () => true,
    () => false,
  );
};

describe("openTenantKeys", () => {
  it("creates the first version and binds the database, and finds both again on the next start", async () => {
    const at = world();
    const first = await open(at);
    const { kid, key } = await first.current();
    expect(key.extractable).toBe(false);
    expect(await at.tenancy.get()).toEqual({
      tenant: "acme",
      store: first.store,
      boundAt: "2026-01-01T00:00:00.000Z",
      forgottenAt: null,
    });
    expect(await at.store.get("acme")).toEqual({
      store: first.store,
      keys: [
        {
          kid,
          fingerprint: expect.any(String),
          key: expect.any(String),
          wrappedBy: (await masterOf("FIRST")).kid,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      forgotten: null,
      revision: 1,
    });
    const again = await open(at);
    expect(again.store).toBe(first.store);
    const reopened = await again.current();
    expect(reopened.kid).toBe(kid);
    expect(reopened.key.extractable).toBe(false);
    expect(await sameKey(key, reopened.key)).toBe(true);
    expect((await at.store.get("acme"))?.revision).toBe(1);
  });

  it("names every version with an id safe in a URL, and opens the one it just made without the master key", async () => {
    const at = world();
    const master = await masterOf("FIRST");
    let unwraps = 0;
    const counting: CryptoKeyWrapper = {
      ...master,
      unwrap: (args) => {
        unwraps += 1;
        return master.unwrap(args);
      },
    };
    // A database never bound holds nothing under a tenant key: it is not asked.
    const keys = await open(at, { master: counting, holdsTenantWrapped: async () => true });
    await keys.current();
    expect(unwraps).toBe(0);
    const kids = [(await keys.current()).kid];
    for (let round = 0; round < 40; round += 1) kids.push(await keys.rotate());
    for (const kid of kids) expect(kid).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(unwraps).toBe(0);
  });

  it("refuses a database bound to another tenant, and a record that belongs to another database", async () => {
    const at = world();
    await open(at);
    await expect(open(at, { tenant: "globex" })).rejects.toThrow(
      new ConfigurationError(
        "This database belongs to tenant acme, and the app serves globex: give globex its own database, as a bounda.config.ts that is a function of the tenant does, or name acme as the app's tenant, in BOUNDA_TENANT or --tenant",
      ),
    );
    await expect(open({ ...at, tenancy: createMemoryTenancyStore() })).rejects.toThrow(
      new ConfigurationError(
        "The tenant key store holds the key of tenant acme for another database: give each database its own tenant, or point runtime.personalData.tenantKeys at this one's store",
      ),
    );
    const elsewhere = createMemoryTenancyStore();
    await elsewhere.bind({ tenant: "acme", store: "other", boundAt: "2026-01-01T00:00:00.000Z" });
    await expect(open({ ...at, tenancy: elsewhere })).rejects.toThrow(
      new ConfigurationError(
        "The tenant key store holds the key of tenant acme for another database than this one: give each database its own tenant, or point runtime.personalData.tenantKeys at this one's store",
      ),
    );
  });

  it("writes no binding again for a database bound already, a forgotten tenant's or one that claims the record", async () => {
    const at = world();
    const keys = await open(at);
    const bound: TenancyStore = {
      ...at.tenancy,
      bind: async () => {
        throw new Error("the database is bound already");
      },
    };
    expect((await open({ ...at, tenancy: bound }, { claims: true })).store).toBe(keys.store);
    const forgetting = { at: "2026-01-02T00:00:00.000Z", eventId: "e-1" };
    await keys.forget(forgetting);
    expect((await open({ ...at, tenancy: bound })).forgotten()).toEqual(forgetting);
  });

  it("takes a database bound to the tenant without keys as one never bound", async () => {
    const unkeyed = async (tenant: string) => {
      const tenancy = createMemoryTenancyStore();
      await tenancy.bind({ tenant, store: "", boundAt: "2025-01-01T00:00:00.000Z" });
      return tenancy;
    };
    const at = { ...world(), tenancy: await unkeyed("acme") };
    const { store } = await open(at);
    expect(store).not.toBe("");
    expect(await at.tenancy.get()).toMatchObject({ tenant: "acme", store });
    expect((await open(at)).store).toBe(store);
    const another = { ...at, tenancy: await unkeyed("acme") };
    await expect(open(another)).rejects.toThrow("for another database");
    expect(await another.tenancy.get()).toMatchObject({ store: "" });
    expect((await open(another, { claims: true })).store).toBe(store);
    expect(await another.tenancy.get()).toMatchObject({ store });
    await expect(open({ ...at, tenancy: await unkeyed("globex") })).rejects.toThrow(
      "This database belongs to tenant globex",
    );
  });

  it("lets a database in memory opened anew take over the record, never a forgotten one", async () => {
    const at = world();
    const before = await open(at);
    const { kid } = await before.current();
    const fresh = { ...at, tenancy: createMemoryTenancyStore() };
    const taken = await open(fresh, { ephemeral: true });
    expect(taken.store).not.toBe(before.store);
    expect((await taken.current()).kid).not.toBe(kid);
    await taken.forget({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
    const later = await open({ ...at, tenancy: createMemoryTenancyStore() }, { ephemeral: true });
    expect(later.forgotten()).toEqual({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
  });

  it("refuses a bound database that holds keys under a tenant key the store does not hold", async () => {
    const at = world();
    await open(at);
    const asked: (readonly string[])[] = [];
    const empty = { ...at, store: createMemoryTenantKeyStore() };
    await expect(
      open(empty, {
        holdsTenantWrapped: async (legacy) => {
          asked.push(legacy);
          return true;
        },
      }),
    ).rejects.toThrow(
      new ConfigurationError(
        "The tenant key store holds no key for tenant acme, whose database holds keys wrapped under one: point runtime.personalData.tenantKeys at the store that holds it",
      ),
    );
    expect(asked).toEqual([[(await masterOf("FIRST")).kid]]);
    // Without such keys, the database gets a new version under the binding it has.
    const anew = await open(empty);
    expect(anew.store).toBe((await at.tenancy.get())?.store);
  });

  it("rotates in a new version, keeps the older ones until retired, and then opens nothing under them", async () => {
    const at = world();
    const keys = await open(at);
    const first = await keys.current();
    at.clock.advance(1_000);
    const second = await keys.rotate();
    // A tenant with no database file writes no list of their keys.
    expect(await at.store.get("acme")).not.toHaveProperty("files");
    expect((await keys.current()).kid).toBe(second);
    expect(await keys.kids()).toEqual({
      kid: second,
      previous: [first.kid],
      since: "2026-01-01T00:00:01.000Z",
    });
    expect(keys.knows(first.kid)).toBe(true);
    const older = await keys.keyOf(first.kid);
    expect(older).not.toBeNull();
    expect(await sameKey(first.key, older as CryptoKey)).toBe(true);
    const fingerprintOf = async (kid: string) =>
      (await at.store.get("acme"))?.keys.find((version) => version.kid === kid)?.fingerprint;
    const firstFingerprint = await fingerprintOf(first.kid);
    at.clock.advance(1_000);
    expect(await keys.retire()).toEqual({ versions: [first.kid], files: 0 });
    expect(keys.knows(first.kid)).toBe(false);
    expect(await keys.keyOf(first.kid)).toBeNull();
    // What tells a copy that still holds it from another lineage of keys.
    expect((await at.store.get("acme"))?.retiredKeys).toEqual([
      { kid: first.kid, fingerprint: firstFingerprint, at: "2026-01-01T00:00:02.000Z" },
    ]);
    const revision = (await at.store.get("acme"))?.revision;
    expect(await keys.retire()).toEqual({ versions: [], files: 0 });
    expect((await at.store.get("acme"))?.revision).toBe(revision);
    expect(await keys.keyOf("unknown")).toBeNull();
    // Each retire adds to those retired before, oldest first.
    const third = await keys.rotate();
    const secondFingerprint = await fingerprintOf(second);
    at.clock.advance(1_000);
    expect(await keys.retire()).toEqual({ versions: [second], files: 0 });
    expect(await at.store.get("acme")).toMatchObject({
      keys: [{ kid: third }],
      retiredKeys: [
        { kid: first.kid, fingerprint: firstFingerprint, at: "2026-01-01T00:00:02.000Z" },
        { kid: second, fingerprint: secondFingerprint, at: "2026-01-01T00:00:03.000Z" },
      ],
    });
    expect((await at.store.get("acme"))?.retiredFiles).toBeUndefined();
  });

  it("hands the record of a forgetting to one claimant at a time, until its claim runs out or it gives it up, and drops it once recorded", async () => {
    const at = world();
    const keys = await open(at);
    const now = new Date("2026-01-02T00:00:00.000Z");
    const later = (ms: number) => new Date(now.getTime() + ms);
    const claim = (by: string, when: Date, eventId = "e-1") =>
      keys.claimForgettingRecord({ eventId, by, now: when, until: later(60_000) });
    // Nothing to record before a forgetting, nor to settle.
    expect(await claim("a", now)).toEqual({ heldUntil: null });
    const before = (await at.store.get("acme"))?.revision;
    await keys.settleForgettingRecord("a", true);
    expect((await at.store.get("acme"))?.revision).toBe(before);
    await keys.forget({
      at: now.toISOString(),
      eventId: "e-1",
      unrecorded: { actor: "dpo-1", claimedBy: "a", claimedUntil: later(30_000).toISOString() },
    });
    // Another forgetting's record, or one held by another until later.
    expect(await claim("b", now, "e-2")).toEqual({ heldUntil: null });
    expect(await claim("b", later(29_999))).toEqual({ heldUntil: later(30_000) });
    // The one that holds it takes it again, its claim moved on.
    expect(await claim("a", later(1))).toEqual({
      claimed: { actor: "dpo-1", claimedBy: "a", claimedUntil: later(60_000).toISOString() },
    });
    // Given up, another takes it at once.
    await keys.settleForgettingRecord("a", false);
    expect(await claim("b", later(2))).toEqual({
      claimed: { actor: "dpo-1", claimedBy: "b", claimedUntil: later(60_000).toISOString() },
    });
    // A claim another holds now is left as it is.
    await keys.settleForgettingRecord("a", true);
    expect((await at.store.get("acme"))?.forgotten?.unrecorded).toMatchObject({ claimedBy: "b" });
    // Past its claim, anyone takes it.
    expect(await claim("c", later(60_000))).toMatchObject({ claimed: { claimedBy: "c" } });
    await keys.settleForgettingRecord("c", true);
    expect((await at.store.get("acme"))?.forgotten).toEqual({
      at: now.toISOString(),
      eventId: "e-1",
    });
    expect(await claim("c", later(60_001))).toEqual({ heldUntil: null });
    await keys.settleForgettingRecord("c", false);
    expect((await at.store.get("acme"))?.forgotten?.unrecorded).toBeUndefined();
  });

  it("keeps no trace of the keys once forgotten, retired ones included", async () => {
    const at = world();
    const keys = await open(at);
    await keys.rotate();
    await keys.retire();
    expect((await at.store.get("acme"))?.retiredKeys).toHaveLength(1);
    await keys.forget({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
    const forgotten = await at.store.get("acme");
    expect(forgotten).toMatchObject({ keys: [] });
    expect(forgotten?.retiredKeys).toBeUndefined();
    expect(forgotten?.retiredFiles).toBeUndefined();
  });

  it("forgets the tenant once: every version goes, and every call after rejects", async () => {
    const at = world();
    const keys = await open(at);
    const { kid } = await keys.current();
    const forgetting = { at: "2026-01-02T00:00:00.000Z", eventId: "e-1" };
    expect(await keys.forget(forgetting)).toEqual(forgetting);
    expect(await keys.forget({ at: "2026-01-03T00:00:00.000Z", eventId: "e-2" })).toEqual(
      forgetting,
    );
    expect(await at.store.get("acme")).toMatchObject({ keys: [], forgotten: forgetting });
    expect(keys.forgotten()).toEqual(forgetting);
    const gone = new TenantForgottenError("acme", forgetting.at);
    await expect(keys.current()).rejects.toThrow(gone);
    await expect(keys.keyOf(kid)).rejects.toThrow(gone);
    await expect(keys.kids()).rejects.toThrow(gone);
    expect(() => keys.knows(kid)).toThrow(gone);
    await expect(keys.rotate()).rejects.toThrow(gone);
    await expect(keys.retire()).rejects.toThrow(gone);
    expect(keys.underPreviousMaster()).toBe(false);
    expect(await keys.status()).toEqual({
      tenant: "acme",
      forgottenAt: forgetting.at,
      kid: null,
      previous: [],
      master: { kid: (await masterOf("FIRST")).kid, previous: [], pending: 0 },
    });
  });

  it("refuses to put a version in force or retire one while frozen, on any instance, and goes on once unfrozen", async () => {
    const at = world();
    const keys = await open(at);
    const other = await open(at);
    const since = "2026-01-02T00:00:00.000Z";
    const before = await keys.revision();
    expect(await keys.freeze(since, before)).toBe(since);
    expect(await keys.freeze("2026-01-03T00:00:00.000Z", await keys.revision())).toBe(since);
    // A revision read before that freeze says nothing of the record as it stands now.
    expect(await other.freeze("2026-01-03T00:00:00.000Z", before)).toBeNull();
    expect(await at.store.get("acme")).toMatchObject({ frozenAt: since, forgotten: null });
    const frozen = new TenantFrozenError("acme", since);
    for (const instance of [keys, other]) {
      await expect(instance.rotate()).rejects.toThrow(frozen);
      await expect(instance.retire()).rejects.toThrow(frozen);
      // What opens goes on.
      expect((await instance.current()).kid).toBe((await keys.kids()).kid);
    }
    const read = await keys.revision();
    await other.unfreeze();
    const thawed = await at.store.get("acme");
    expect(thawed).not.toHaveProperty("frozenAt");
    // Lifting a freeze already lifted writes the record all the same: a freeze against a revision
    // read before it, as one that read the database's fence before the thaw opened it, writes
    // nothing.
    const again = await keys.revision();
    await other.unfreeze();
    expect(await at.store.get("acme")).toEqual({ ...thawed, revision: again + 1 });
    expect(await keys.freeze("2026-01-04T00:00:00.000Z", read)).toBeNull();
    expect(await keys.freeze("2026-01-04T00:00:00.000Z", again)).toBeNull();
    expect(await at.store.get("acme")).not.toHaveProperty("frozenAt");
    const rotated = await keys.rotate();
    await other.refresh();
    expect((await other.kids()).kid).toBe(rotated);
  });

  it("records no freeze once another write lands between its read of the record and its own", async () => {
    const at = world();
    let racing = false;
    const keys = await open(at, {
      store: {
        ...at.store,
        get: async (tenant) => {
          const read = await at.store.get(tenant);
          if (racing && read !== null) {
            racing = false;
            // An unfreeze on another instance writes the record once this one read it.
            await at.store.put(tenant, read, read.revision);
          }
          return read;
        },
      },
    });
    const revision = await keys.revision();
    racing = true;
    expect(await keys.freeze("2026-01-02T00:00:00.000Z", revision)).toBeNull();
    expect(await at.store.get("acme")).toMatchObject({ revision: revision + 1 });
    expect(await at.store.get("acme")).not.toHaveProperty("frozenAt");
    expect(keys.frozenAt()).toBeNull();
  });

  it("ends a freeze with the forgetting, which a freeze can no longer follow", async () => {
    const at = world();
    const keys = await open(at);
    await keys.freeze("2026-01-02T00:00:00.000Z", await keys.revision());
    const forgetting = { at: "2026-01-03T00:00:00.000Z", eventId: "e-1" };
    expect(await keys.forget(forgetting)).toEqual(forgetting);
    expect(await at.store.get("acme")).not.toHaveProperty("frozenAt");
    const gone = new TenantForgottenError("acme", forgetting.at);
    const revision = await keys.revision();
    await expect(keys.freeze("2026-01-04T00:00:00.000Z", revision)).rejects.toThrow(gone);
    // A forgotten tenant's record is written no more.
    await keys.unfreeze();
    expect(await at.store.get("acme")).toMatchObject({ forgotten: forgetting, revision });
  });

  it("holds the declarations of recipients a frozen start adds, the first and the last of each, through a thaw and a forgetting, until removed", async () => {
    const at = world();
    const keys = await open(at);
    const other = await open(at);
    const declaring = (
      id: string,
      categories: readonly string[],
      at = "2026-01-02T00:00:00.000Z",
    ) => ({
      id,
      renames: [{ from: { port: "customer.mailer" }, to: { port: "customer.newsletter" } }],
      ports: [{ port: "customer.crm", implementation: "mailchimp", categories }],
      position: 3,
      at,
    });
    expect(keys.pendingRecipients()).toEqual([]);
    await keys.freeze("2026-01-02T00:00:00.000Z", await keys.revision());
    // Nothing to remove writes nothing.
    const before = (await at.store.get("acme"))?.revision;
    await keys.removePendingRecipients(["d-1"]);
    expect((await at.store.get("acme"))?.revision).toBe(before);
    await keys.addPendingRecipients(declaring("d-1", ["contact"]));
    // The only one again: nothing written.
    await keys.addPendingRecipients(declaring("d-0", ["contact"], "2026-01-06T00:00:00.000Z"));
    expect((await at.store.get("acme"))?.revision).toBe((before ?? 0) + 1);
    await other.addPendingRecipients(declaring("d-2", ["invoices"]));
    // The last again, from a start that came back: nothing written.
    const { revision } = (await at.store.get("acme")) ?? { revision: 0 };
    await keys.addPendingRecipients(declaring("d-3", ["invoices"], "2026-01-05T00:00:00.000Z"));
    expect((await at.store.get("acme"))?.revision).toBe(revision);
    // An earlier one again goes after the others, as the latest, and keeps its first place.
    await keys.addPendingRecipients(declaring("d-4", ["contact"]));
    expect(keys.pendingRecipients().map(({ id }) => id)).toEqual(["d-1", "d-2", "d-4"]);
    // As it read them last, when it added its own.
    expect(other.pendingRecipients().map(({ id }) => id)).toEqual(["d-1", "d-2"]);
    // However many times the two take turns, the first and the last of each stay.
    await keys.addPendingRecipients(declaring("d-5", ["invoices"]));
    await keys.addPendingRecipients(declaring("d-6", ["contact"]));
    await keys.addPendingRecipients(declaring("d-7", ["invoices"]));
    expect(keys.pendingRecipients().map(({ id }) => id)).toEqual(["d-1", "d-2", "d-6", "d-7"]);
    await keys.removePendingRecipients(["d-1", "d-6", "d-7"]);
    await keys.addPendingRecipients(declaring("d-4", ["contact"]));
    await other.refresh();
    expect(other.pendingRecipients()).toEqual(keys.pendingRecipients());
    await other.unfreeze();
    const thawed = (await at.store.get("acme"))?.revision;
    await keys.removePendingRecipients(["d-9"]);
    expect((await at.store.get("acme"))?.revision).toBe(thawed);
    expect((await at.store.get("acme"))?.pendingRecipients?.map(({ id }) => id)).toEqual([
      "d-2",
      "d-4",
    ]);
    const forgetting = { at: "2026-01-03T00:00:00.000Z", eventId: "e-1" };
    await keys.forget(forgetting);
    expect(keys.pendingRecipients().map(({ id }) => id)).toEqual(["d-2", "d-4"]);
    await expect(keys.addPendingRecipients(declaring("d-8", ["profile"]))).rejects.toThrow(
      new TenantForgottenError("acme", forgetting.at),
    );
    await keys.removePendingRecipients(["d-2"]);
    expect(keys.pendingRecipients().map(({ id }) => id)).toEqual(["d-4"]);
    await keys.removePendingRecipients(["d-4"]);
    expect(await at.store.get("acme")).not.toHaveProperty("pendingRecipients");
    expect(keys.pendingRecipients()).toEqual([]);
  });

  it("sees a version rotated or a forgetting made elsewhere once its read expires, or on refresh", async () => {
    const at = world();
    const here = await open(at);
    const there = await open(at);
    const { kid } = await here.current();
    const rotated = await there.rotate();
    expect((await here.current()).kid).toBe(kid);
    at.clock.advance(UNWRAPPED_KEY_TTL_MS);
    expect((await here.current()).kid).toBe(rotated);

    // A clock set back reads the record again too.
    const newer = await there.rotate();
    at.clock.set(new Date("2025-12-31T00:00:00.000Z"));
    expect((await here.current()).kid).toBe(newer);

    expect(await here.refresh()).toBeNull();
    await there.forget({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
    expect(here.forgotten()).toBeNull();
    expect(await here.refresh()).toEqual({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
    expect(here.forgotten()).not.toBeNull();
  });

  it("rewraps under the master key in force every version wrapped under a previous one", async () => {
    const at = world();
    const before = await open(at);
    const { kid, key } = await before.current();
    const first = await masterOf("FIRST");
    const second = await masterOf("SECOND", ["FIRST"]);
    const after = await open(at, { master: second });
    expect(after.underPreviousMaster()).toBe(true);
    expect((await after.status()).master).toEqual({
      kid: second.kid,
      previous: [first.kid],
      pending: 1,
    });
    expect(await sameKey(key, (await after.current()).key)).toBe(true);
    const newer = await after.rotate();
    expect(after.underPreviousMaster()).toBe(true);
    expect(await after.status()).toMatchObject({
      kid: newer,
      previous: [kid],
      master: { kid: second.kid, pending: 1 },
    });
    expect(await after.rewrapUnderMaster()).toBe(1);
    expect(await after.rewrapUnderMaster()).toBe(0);
    expect(after.underPreviousMaster()).toBe(false);
    expect((await at.store.get("acme"))?.keys).toEqual([
      expect.objectContaining({ kid: newer, wrappedBy: second.kid }),
      expect.objectContaining({ kid, wrappedBy: second.kid }),
    ]);
    const alone = await open(at, { master: await masterOf("SECOND") });
    expect(await sameKey(key, (await alone.keyOf(kid)) as CryptoKey)).toBe(true);
  });

  it("refuses a version wrapped under a master key it does not know, or that unwraps to another key", async () => {
    const at = world();
    await open(at);
    const stranger = await open(at, { master: await masterOf("SECOND") });
    const { kid } = await masterOf("FIRST");
    await expect(stranger.current()).rejects.toThrow(
      `Tenant acme's key is wrapped under the master key ${kid}, which is neither the key wrapper's key nor one of its previous ones`,
    );
    const record = await at.store.get("acme");
    if (record === null) throw new Error("no record");
    const [version] = record.keys;
    if (version === undefined) throw new Error("no version");
    await at.store.put(
      "acme",
      { ...record, keys: [{ ...version, fingerprint: "tampered" }] },
      record.revision,
    );
    const tampered = await open(at);
    await expect(tampered.current()).rejects.toThrow("does not match its fingerprint");
    // A failed unwrap is not kept: the next call tries again.
    await expect(tampered.current()).rejects.toThrow("does not match its fingerprint");
    const later = await open(at, { master: await masterOf("SECOND", ["FIRST"]) });
    await expect(later.rewrapUnderMaster()).rejects.toThrow("does not match its fingerprint");
  });

  it("unwraps a version once while it keeps it, anew once closed, and keeps a later unwrap over one that fails", async () => {
    const at = world();
    await open(at);
    const master = await masterOf("FIRST");
    let unwraps = 0;
    let timeOut: (() => void) | undefined;
    const slow: CryptoKeyWrapper = {
      ...master,
      unwrap: (args) => {
        unwraps += 1;
        if (unwraps > 1) return master.unwrap(args);
        return new Promise((_, reject) => {
          timeOut = () => reject(new Error("the KMS timed out"));
        });
      },
    };
    const keys = await open(at, { master: slow });
    const failing = keys.current();
    await vi.waitFor(() => expect(unwraps).toBe(1));
    keys.close();
    const next = keys.current();
    await vi.waitFor(() => expect(unwraps).toBe(2));
    timeOut?.();
    await expect(failing).rejects.toThrow("the KMS timed out");
    const { kid } = await next;
    expect((await keys.current()).kid).toBe(kid);
    expect(await keys.keyOf(kid)).not.toBeNull();
    expect(unwraps).toBe(2);
  });

  it("unwraps anew a version gone from the record it read, should a record restored from a backup hold it again", async () => {
    const at = world();
    await open(at);
    const backup = await at.store.get("acme");
    const restore = async () => {
      const now = await at.store.get("acme");
      if (backup === null || now === null) throw new Error("no record");
      await at.store.put("acme", backup, now.revision);
    };
    const master = await masterOf("FIRST");
    let unwraps = 0;
    const counting: CryptoKeyWrapper = {
      ...master,
      unwrap: (args) => {
        unwraps += 1;
        return master.unwrap(args);
      },
    };
    const here = await open(at, { master: counting });
    const { kid } = await here.current();
    expect(unwraps).toBe(1);
    // Forgotten elsewhere.
    await (await open(at)).forget({ at: "2026-01-02T00:00:00.000Z", eventId: "e-1" });
    expect(await here.refresh()).not.toBeNull();
    await restore();
    await here.refresh();
    expect((await here.current()).kid).toBe(kid);
    expect(unwraps).toBe(2);
    // Retired here.
    await here.rotate();
    await here.retire();
    await restore();
    await here.refresh();
    expect((await here.current()).kid).toBe(kid);
    expect(unwraps).toBe(3);
    // Forgotten here.
    await here.forget({ at: "2026-01-03T00:00:00.000Z", eventId: "e-2" });
    await restore();
    await here.refresh();
    expect((await here.current()).kid).toBe(kid);
    expect(unwraps).toBe(4);
  });

  it("unwraps again a version whose unwrap failed, and refuses a record without any version", async () => {
    const at = world();
    await open(at);
    const master = await masterOf("FIRST");
    let failing = true;
    const flaky: CryptoKeyWrapper = {
      ...master,
      unwrap: async (args) => {
        if (failing) {
          failing = false;
          throw new Error("the KMS is unreachable");
        }
        return master.unwrap(args);
      },
    };
    const keys = await open(at, { master: flaky });
    await expect(keys.current()).rejects.toThrow("the KMS is unreachable");
    expect((await keys.current()).key.extractable).toBe(false);

    const record = await at.store.get("acme");
    if (record === null) throw new Error("no record");
    await at.store.put("acme", { ...record, keys: [] }, record.revision);
    const empty = await open(at);
    await expect(empty.current()).rejects.toThrow(
      new ConfigurationError("The tenant key store holds no version of tenant acme's key"),
    );
  });

  it("leaves alone a version another instance rewrapped while it was rewrapping", async () => {
    const at = world();
    await open(at);
    const second = await masterOf("SECOND", ["FIRST"]);
    let gets = 0;
    let meddleAt = Number.POSITIVE_INFINITY;
    const meddling: TenantKeyStore = {
      ...at.store,
      put: at.store.put,
      get: async (tenant) => {
        gets += 1;
        const read = await at.store.get(tenant);
        const [version] = read?.keys ?? [];
        if (gets !== meddleAt || read === null || version === undefined) return read;
        // Another instance wrapped the version anew between this one's read and its write.
        const other = { ...version, key: `${version.key}-elsewhere`, wrappedBy: second.kid };
        await at.store.put(tenant, { ...read, keys: [other] }, read.revision);
        return at.store.get(tenant);
      },
    };
    const keys = await open({ ...at, store: meddling }, { master: second });
    // The rewrap reads the record, rewraps, then reads it again to write: the second read meddles.
    meddleAt = gets + 2;
    const revision = (await at.store.get("acme"))?.revision ?? 0;
    expect(await keys.rewrapUnderMaster()).toBe(0);
    const stored = await at.store.get("acme");
    expect(stored?.keys[0]?.key).toMatch(/-elsewhere$/);
    expect(stored?.revision).toBe(revision + 1);
  });

  it("gives up on a record that keeps changing, and refuses a record gone from the store", async () => {
    const at = world();
    let puts = 0;
    const losing: TenantKeyStore = {
      ...at.store,
      get: at.store.get,
      put: async () => {
        puts += 1;
        return false;
      },
    };
    await expect(open({ ...at, store: losing })).rejects.toThrow(
      "The record of tenant acme's key kept changing while it was read",
    );
    expect(puts).toBe(5);
    const keys = await open(at);
    puts = 0;
    const raced = await open({ ...at, store: losing });
    await expect(raced.rotate()).rejects.toThrow(
      "The record of tenant acme's key kept changing while it was written",
    );
    expect(puts).toBe(5);
    const gone = await open({ ...at, store: { ...at.store, get: async () => null } }).catch(
      (error: unknown) => error,
    );
    expect(gone).toBeInstanceOf(ConfigurationError);
    const vanishing: TenantKeyStore = {
      ...at.store,
      get: async (tenant) => (vanished ? null : at.store.get(tenant)),
      put: at.store.put,
    };
    let vanished = false;
    const watched = await open({ ...at, store: vanishing });
    vanished = true;
    await expect(watched.refresh()).rejects.toThrow(
      "The tenant key store no longer holds a key for tenant acme",
    );
    keys.close();
  });
});
