import { beforeEach, describe, expect, it } from "vitest";
import type { Storage } from "../adapter.ts";
import {
  DEFAULT_PERSONAL_CATEGORY as D,
  type PersonalKeyStore,
} from "../storage/personal-key-store.ts";
import { testPersonalKey as stored, testWrappedPersonalKey as wrapped } from "./fixtures.ts";

export interface PersonalKeyStoreContractArgs {
  /**
   * A fresh, empty storage: the keys, and the persons whose restriction `listDue` reads.
   */
  readonly create: () => Promise<Pick<Storage, "personalKeys" | "persons" | "indexKeys">>;
}

export interface PersonalKeyStoreContractFunction {
  (args: PersonalKeyStoreContractArgs): void;
}

/**
 * The behaviour every personal key store must exhibit. Call it inside a `describe` of the
 * adapter's test file with a factory that returns a fresh, empty store.
 */
export const personalKeyStoreContract: PersonalKeyStoreContractFunction = ({ create }) => {
  describe("personal key store contract", () => {
    let store: PersonalKeyStore;
    let persons: Storage["persons"];
    let indexKeys: Storage["indexKeys"];

    beforeEach(async () => {
      ({ personalKeys: store, persons, indexKeys } = await create());
    });

    it("keeps the first key of the blind indexes added, and rewraps it only while it is the one read", async () => {
      const at = new Date("2026-01-01T00:00:00.000Z");
      expect(await indexKeys.get()).toBeNull();
      const first = { key: "a2V5", fingerprint: "ZnA=", kid: null };
      expect(await indexKeys.add(first, at)).toEqual(first);
      expect(await indexKeys.add({ key: "b3RoZXI=", fingerprint: "b2Zw", kid: "k-1" }, at)).toEqual(
        first,
      );
      expect(
        await indexKeys.rewrap({ ...first, key: "c3RhbGU=" }, { key: "eA==", kid: "k-2" }),
      ).toBe(false);
      expect(
        await indexKeys.rewrap({ ...first, fingerprint: "b2Zw" }, { key: "eA==", kid: "k-2" }),
      ).toBe(false);
      expect(await indexKeys.rewrap(first, { key: "eA==", kid: "k-2" })).toBe(true);
      expect(await indexKeys.get()).toEqual({ key: "eA==", fingerprint: "ZnA=", kid: "k-2" });
    });

    it("has no key for a person it never met", async () => {
      expect(await store.get("c-1", D)).toBeNull();
      expect(await store.find("c-1", "f-first")).toBeNull();
      expect(await store.list("c-1")).toEqual([]);
      expect(await store.remove("c-1", "f-first")).toBe(false);
    });

    it("keeps the first key added for a person, with its fingerprint, and answers every add with it", async () => {
      expect(await store.add("c-1", D, stored("first"))).toEqual(stored("first"));
      expect(await store.add("c-1", D, stored("second"))).toEqual(stored("first"));
      expect(await store.get("c-1", D)).toEqual(stored("first"));
      expect(await store.add("c-2", D, stored("other"))).toEqual(stored("other"));
      expect(await store.get("c-2", D)).toEqual(stored("other"));
    });

    it("keeps one key when several writers add one at once", async () => {
      const added = await Promise.all(
        ["a", "b", "c"].map((name) => store.add("c-1", D, stored(name))),
      );
      const kept = await store.get("c-1", D);
      expect(kept).not.toBeNull();
      expect(added).toEqual([kept, kept, kept]);
    });

    it("records each category a key is added in once, in order, and keeps it once its keys go", async () => {
      expect(await store.recordedCategories()).toEqual([]);
      await store.add("c-1", D, stored("first"));
      await Promise.all(
        ["c-1", "c-2"].map((person) => store.add(person, "invoices", stored(person))),
      );
      await store.add("c-1", D, stored("second"));
      await store.add("c-3", "contact", stored("contact"));
      expect(await store.recordedCategories()).toEqual(["contact", D, "invoices"]);
      expect(await store.remove("c-3", "f-contact")).toBe(true);
      expect(await store.recordedCategories()).toEqual(["contact", D, "invoices"]);
      await store.clear();
      expect(await store.categories()).toEqual([]);
      expect(await store.recordedCategories()).toEqual(["contact", D, "invoices"]);
    });

    it("records categories no key is added in with those keys are, each once, and keeps them", async () => {
      await store.recordCategories(["marketing", "contact", "marketing"]);
      expect(await store.recordedCategories()).toEqual(["contact", "marketing"]);
      await store.add("c-1", "contact", stored("contact"));
      await Promise.all([store.recordCategories(["profile"]), store.recordCategories(["profile"])]);
      await store.recordCategories([]);
      expect(await store.categories()).toEqual(["contact"]);
      expect(await store.recordedCategories()).toEqual(["contact", "marketing", "profile"]);
      await store.clear();
      expect(await store.recordedCategories()).toEqual(["contact", "marketing", "profile"]);
    });

    it("lists the categories its keys are in, each once, in order", async () => {
      await store.add("c-1", "profile", stored("1"));
      await store.add("c-2", "contact", stored("2"));
      await store.add("c-2", "profile", stored("3"));
      await store.add("c-3", "billing", stored("4"));
      expect(await store.categories()).toEqual(["billing", "contact", "profile"]);
    });

    it("forgets a key for good, and takes a new one for the same person afterwards", async () => {
      await store.add("c-1", D, stored("first"));
      expect(await store.remove("c-1", "f-first")).toBe(true);
      expect(await store.get("c-1", D)).toBeNull();
      expect(await store.remove("c-1", "f-first")).toBe(false);
      expect(await store.add("c-1", D, stored("again"))).toEqual(stored("again"));
      expect(await store.get("c-1", D)).toEqual(stored("again"));
    });

    it("scans the persons who hold a key, in force or kept, each once, by code point, a page at a time", async () => {
      for (const person of ["b", "\u{1F600}", "a", "！", "gone"]) {
        await store.add(person, D, stored(person));
      }
      await store.add("a", "invoices", stored("a-invoices"));
      await store.add("B", "invoices", stored("B"));
      await store.retain("B", "f-B", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-15T00:00:00.000Z",
      });
      await store.remove("gone", "f-gone");
      expect(await store.persons({ limit: 10 })).toEqual(["B", "a", "b", "！", "\u{1F600}"]);
      expect(await store.persons({ limit: 2 })).toEqual(["B", "a"]);
      expect(await store.persons({ after: "a", limit: 2 })).toEqual(["b", "！"]);
      expect(await store.persons({ after: "！", limit: 2 })).toEqual(["\u{1F600}"]);
      expect(await store.persons({ after: "\u{1F600}", limit: 2 })).toEqual([]);
      expect(await store.persons({ after: "", limit: 1 })).toEqual(["B"]);
    });

    it("keeps the id of the key a key is wrapped under", async () => {
      await store.add("c-1", D, wrapped("first", "kid-1"));
      expect(await store.get("c-1", D)).toEqual(wrapped("first", "kid-1"));
    });

    it("lists the keys of several persons at once, as list does for each, leaving out a person without one, past what a statement binds", async () => {
      await store.add("c-1", D, stored("1b"));
      await store.add("c-1", "profile", stored("1a"));
      await store.add("c-2", D, stored("2"));
      // With the three above, exactly two statements' worth.
      const many = Array.from({ length: 177 }, (_, index) => `m-${index}`);
      for (const person of many) await store.add(person, D, stored(person));
      const listed = await store.listMany(["c-1", "c-2", "c-3", "c-1", ...many]);
      expect([...listed.keys()].sort()).toEqual(["c-1", "c-2", ...many].sort());
      expect(listed.get("c-1")).toEqual(await store.list("c-1"));
      expect(listed.get("c-1")?.map(({ category }) => category)).toEqual(
        (await store.list("c-1")).map(({ category }) => category),
      );
      expect(listed.get("c-2")).toEqual(await store.list("c-2"));
      expect(listed.get("m-176")).toEqual(await store.list("m-176"));
      expect(listed.has("c-3")).toBe(false);
      expect(await store.listMany([])).toEqual(new Map());
    });

    it("lists the keys wrapped under the ids asked for, unwrapped ones with null, by person and up to the limit", async () => {
      await store.add("c-3", D, wrapped("3", "kid-1"));
      await store.add("c-1", D, wrapped("1", "kid-1"));
      await store.add("c-2", D, wrapped("2", "kid-2"));
      await store.add("c-4", D, stored("4"));
      await store.add("c-5", D, wrapped("5", "kid-3"));
      expect(await store.listWrappedUnder({ kids: ["kid-1"], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("1", "kid-1"), hold: null },
        { person: "c-3", category: D, key: wrapped("3", "kid-1"), hold: null },
      ]);
      expect(await store.listWrappedUnder({ kids: ["kid-2", null], limit: 10 })).toEqual([
        { person: "c-2", category: D, key: wrapped("2", "kid-2"), hold: null },
        { person: "c-4", category: D, key: stored("4"), hold: null },
      ]);
      expect(await store.listWrappedUnder({ kids: ["kid-1", "kid-2"], limit: 2 })).toEqual([
        { person: "c-1", category: D, key: wrapped("1", "kid-1"), hold: null },
        { person: "c-2", category: D, key: wrapped("2", "kid-2"), hold: null },
      ]);
      expect(await store.listWrappedUnder({ kids: [null], limit: 10 })).toEqual([
        { person: "c-4", category: D, key: stored("4"), hold: null },
      ]);
      expect(await store.listWrappedUnder({ kids: [], limit: 10 })).toEqual([]);
      expect(await store.listWrappedUnder({ kids: ["kid-9"], limit: 10 })).toEqual([]);
    });

    it("rewraps a key the person still holds, keeping its fingerprint", async () => {
      await store.add("c-1", D, wrapped("first", "kid-1"));
      expect(
        await store.rewrap("c-1", wrapped("first", "kid-1"), {
          key: "w-first-kid-2",
          kid: "kid-2",
        }),
      ).toBe(true);
      expect(await store.get("c-1", D)).toEqual(wrapped("first", "kid-2"));
      // Another rewrap read the key before this one: it holds the same fingerprint, another text.
      expect(
        await store.rewrap("c-1", wrapped("first", "kid-1"), { key: "stale", kid: "kid-3" }),
      ).toBe(false);
      expect(await store.get("c-1", D)).toEqual(wrapped("first", "kid-2"));
      expect(await store.listWrappedUnder({ kids: ["kid-1"], limit: 10 })).toEqual([]);
      expect(await store.listWrappedUnder({ kids: ["kid-2"], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("first", "kid-2"), hold: null },
      ]);
    });

    it("holds a key the person still holds, lists it again once the hold ends, and clears it with a rewrap", async () => {
      const first = wrapped("1", "kid-1");
      await store.add("c-1", D, first);
      await store.add("c-2", D, wrapped("2", "kid-1"));
      await store.add("c-3", D, stored("3"));
      const hold = { until: "2026-02-01T00:00:30.000Z", attempts: 2 };
      await store.hold("c-1", first, hold);
      await store.hold("c-3", stored("3"), { until: "2026-02-01T00:00:20.000Z", attempts: 1 });
      const before = new Date("2026-02-01T00:00:29.999Z");
      const end = new Date(hold.until);
      expect(
        await store.listWrappedUnder({ kids: ["kid-1"], releasedBy: before, limit: 10 }),
      ).toEqual([{ person: "c-2", category: D, key: wrapped("2", "kid-1"), hold: null }]);
      expect(await store.listWrappedUnder({ kids: ["kid-1"], releasedBy: end, limit: 10 })).toEqual(
        [
          { person: "c-1", category: D, key: first, hold },
          { person: "c-2", category: D, key: wrapped("2", "kid-1"), hold: null },
        ],
      );
      expect(await store.listWrappedUnder({ kids: ["kid-1"], limit: 1 })).toEqual([
        { person: "c-1", category: D, key: first, hold },
      ]);
      expect(await store.get("c-1", D)).toEqual(first);
      expect(await store.nextHoldEnd({ kids: ["kid-1"], after: before })).toEqual(end);
      expect(
        await store.nextHoldEnd({
          kids: ["kid-1", null],
          after: new Date("2026-02-01T00:00:00.000Z"),
        }),
      ).toEqual(new Date("2026-02-01T00:00:20.000Z"));
      expect(
        await store.nextHoldEnd({ kids: [null], after: new Date("2026-02-01T00:00:20.000Z") }),
      ).toBeNull();
      expect(await store.nextHoldEnd({ kids: ["kid-1"], after: end })).toBeNull();
      expect(await store.nextHoldEnd({ kids: ["kid-2"], after: before })).toBeNull();
      expect(await store.nextHoldEnd({ kids: [], after: before })).toBeNull();
      await store.hold("c-1", first, { ...hold, attempts: 3 });
      expect((await store.listWrappedUnder({ kids: ["kid-1"], limit: 1 }))[0]?.hold).toEqual({
        ...hold,
        attempts: 3,
      });
      expect(await store.rewrap("c-1", first, { key: "w-1-kid-2", kid: "kid-2" })).toBe(true);
      expect(await store.listWrappedUnder({ kids: ["kid-2"], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("1", "kid-2"), hold: null },
      ]);
      expect(await store.nextHoldEnd({ kids: ["kid-1", "kid-2"], after: before })).toBeNull();
    });

    it("counts the keys wrapped under the ids asked for, held or not, and clears every hold at once", async () => {
      await store.add("c-1", D, wrapped("1", "kid-1"));
      await store.add("c-2", D, wrapped("2", "kid-1"));
      await store.add("c-3", D, stored("3"));
      await store.add("c-4", D, wrapped("4", "kid-2"));
      await store.hold("c-1", wrapped("1", "kid-1"), {
        until: "2026-02-01T00:00:30.000Z",
        attempts: 2,
      });
      await store.hold("c-3", stored("3"), { until: "2026-02-01T00:00:20.000Z", attempts: 1 });
      expect(await store.countWrappedUnder({ kids: ["kid-1"] })).toBe(2);
      expect(await store.countWrappedUnder({ kids: ["kid-1", null] })).toBe(3);
      expect(await store.countWrappedUnder({ kids: [null] })).toBe(1);
      expect(await store.countWrappedUnder({ kids: [] })).toBe(0);
      expect(await store.releaseHolds()).toBe(2);
      expect(await store.listWrappedUnder({ kids: ["kid-1", null], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("1", "kid-1"), hold: null },
        { person: "c-2", category: D, key: wrapped("2", "kid-1"), hold: null },
        { person: "c-3", category: D, key: stored("3"), hold: null },
      ]);
      expect(await store.releaseHolds()).toBe(0);
    });

    it("never holds a key forgotten or replaced since it was read, and forgets a hold with its key", async () => {
      const read = wrapped("first", "kid-1");
      const hold = { until: "2026-02-01T00:00:30.000Z", attempts: 1 };
      await store.hold("c-1", read, hold);
      expect(await store.get("c-1", D)).toBeNull();
      await store.add("c-1", D, wrapped("again", "kid-1"));
      await store.hold("c-1", read, hold);
      await store.hold("c-1", { ...wrapped("again", "kid-1"), fingerprint: "f-other" }, hold);
      expect(await store.listWrappedUnder({ kids: ["kid-1"], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("again", "kid-1"), hold: null },
      ]);
      await store.hold("c-1", wrapped("again", "kid-1"), hold);
      await store.remove("c-1", "f-again");
      await store.add("c-1", D, wrapped("again", "kid-1"));
      expect(await store.listWrappedUnder({ kids: ["kid-1"], limit: 10 })).toEqual([
        { person: "c-1", category: D, key: wrapped("again", "kid-1"), hold: null },
      ]);
    });

    it("never writes a rewrap back over a key forgotten or replaced since it was read", async () => {
      const read = wrapped("first", "kid-1");
      const to = { key: "w-first-kid-2", kid: "kid-2" };
      expect(await store.rewrap("c-1", read, to)).toBe(false);
      expect(await store.get("c-1", D)).toBeNull();
      await store.add("c-1", D, read);
      await store.remove("c-1", "f-first");
      expect(await store.rewrap("c-1", read, to)).toBe(false);
      expect(await store.get("c-1", D)).toBeNull();
      await store.add("c-1", D, wrapped("again", "kid-1"));
      expect(await store.rewrap("c-1", read, to)).toBe(false);
      expect(await store.get("c-1", D)).toEqual(wrapped("again", "kid-1"));
      await store.add("c-2", D, read);
      expect(await store.rewrap("c-2", { ...read, fingerprint: "f-other" }, to)).toBe(false);
      expect(await store.get("c-2", D)).toEqual(read);
    });

    it("keeps a key in force per person and category, each found by its fingerprint", async () => {
      expect(await store.add("c-1", D, stored("1"))).toEqual(stored("1"));
      expect(await store.add("c-1", "invoices", stored("2"))).toEqual(stored("2"));
      expect(await store.add("c-1", "invoices", stored("3"))).toEqual(stored("2"));
      expect(await store.get("c-1", D)).toEqual(stored("1"));
      expect(await store.get("c-1", "invoices")).toEqual(stored("2"));
      expect(await store.get("c-1", "profile")).toBeNull();
      expect(await store.find("c-1", "f-2")).toEqual({
        category: "invoices",
        key: stored("2"),
        retainedSince: null,
        lastActiveAt: null,
      });
      expect(await store.find("c-2", "f-2")).toBeNull();
      expect((await store.list("c-1")).map(({ category }) => category)).toEqual([D, "invoices"]);
      expect(await store.remove("c-1", "f-2")).toBe(true);
      expect(await store.get("c-1", "invoices")).toBeNull();
      expect(await store.get("c-1", D)).toEqual(stored("1"));
    });

    it("starts a new key from the person's last activity, unless they were forgotten since", async () => {
      await persons.record({
        person: "c-1",
        position: 1,
        lastActiveAt: "2026-01-01T00:00:00.000Z",
        forgottenAt: null,
      });
      await persons.record({
        person: "c-2",
        position: 2,
        lastActiveAt: "2026-01-01T00:00:00.000Z",
        forgottenAt: null,
      });
      await persons.record({ person: "c-2", position: 3, forgottenAt: "2026-01-02T00:00:00.000Z" });
      await store.add("c-1", "profile", stored("1"));
      await store.add("c-2", "profile", stored("2"));
      await store.add("c-3", "profile", stored("3"));
      expect((await store.find("c-1", "f-1"))?.lastActiveAt).toBe("2026-01-01T00:00:00.000Z");
      expect((await store.find("c-2", "f-2"))?.lastActiveAt).toBeNull();
      expect((await store.find("c-3", "f-3"))?.lastActiveAt).toBeNull();
    });

    it("retains a key in force past a forgetting, keeps it findable, and takes a new one for its category", async () => {
      await store.add("c-1", "invoices", stored("old"));
      const kept = { since: "2026-02-01T00:00:00.000Z", lastActiveAt: "2026-01-15T00:00:00.000Z" };
      expect(await store.retain("c-1", "f-old", kept)).toBe(true);
      expect(await store.retain("c-1", "f-old", kept)).toBe(false);
      expect(await store.retain("c-1", "f-none", kept)).toBe(false);
      expect(await store.get("c-1", "invoices")).toBeNull();
      expect(await store.find("c-1", "f-old")).toEqual({
        category: "invoices",
        key: stored("old"),
        retainedSince: kept.since,
        lastActiveAt: kept.lastActiveAt,
      });
      expect(await store.add("c-1", "invoices", stored("new"))).toEqual(stored("new"));
      expect(await store.get("c-1", "invoices")).toEqual(stored("new"));
      expect((await store.list("c-1")).map(({ key }) => key.fingerprint)).toEqual([
        "f-new",
        "f-old",
      ]);
    });

    it("refuses to keep a key the person holds already, in force or kept, and leaves it as it is", async () => {
      const args = { since: "2026-02-01T00:00:00.000Z", lastActiveAt: "2026-01-15T00:00:00.000Z" };
      const later = { ...args, since: "2026-04-01T00:00:00.000Z" };
      await store.add("c-1", "invoices", stored("held"));
      await store.keep("c-1", "invoices", stored("moved"), args);
      const before = await store.list("c-1");
      for (const name of ["held", "moved"]) {
        await expect(store.keep("c-1", "invoices", stored(name), later)).rejects.toThrow();
      }
      expect(await store.list("c-1")).toEqual(before);
      expect(await store.get("c-1", "invoices")).toEqual(stored("held"));
      await store.keep("c-2", "invoices", stored("held"), args);
      expect(await store.list("c-2")).toHaveLength(1);
    });

    it("keeps a key as one a forgetting already kept, beside the key in force and others kept, never in force itself", async () => {
      const earlier = {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-15T00:00:00.000Z",
      };
      const later = { since: "2026-04-01T00:00:00.000Z", lastActiveAt: "2026-03-15T00:00:00.000Z" };
      await store.keep("c-1", "invoices", wrapped("moved", "kid-1"), earlier);
      expect(await store.get("c-1", "invoices")).toBeNull();
      expect(await store.find("c-1", "f-moved")).toEqual({
        category: "invoices",
        key: wrapped("moved", "kid-1"),
        retainedSince: earlier.since,
        lastActiveAt: earlier.lastActiveAt,
      });
      expect(await store.recordedCategories()).toEqual(["invoices"]);
      expect(await store.add("c-1", "invoices", stored("new"))).toEqual(stored("new"));
      await store.keep("c-1", "invoices", stored("other"), later);
      expect(await store.get("c-1", "invoices")).toEqual(stored("new"));
      await store.touch("c-1", "2026-05-01T00:00:00.000Z");
      expect(
        (await store.list("c-1")).map(({ key, lastActiveAt }) => [key.fingerprint, lastActiveAt]),
      ).toEqual([
        ["f-moved", earlier.lastActiveAt],
        ["f-new", "2026-05-01T00:00:00.000Z"],
        ["f-other", later.lastActiveAt],
      ]);
      const listed = (name: string, { since, lastActiveAt }: typeof earlier) => ({
        person: "c-1",
        category: "invoices",
        fingerprint: `f-${name}`,
        lastActiveAt,
        retainedSince: since,
        hold: null,
      });
      expect(await store.listRetained({ except: [], limit: 10 })).toEqual([
        listed("moved", earlier),
        listed("other", later),
      ]);
      expect(
        await store.listDue({
          category: "invoices",
          activeBefore: new Date(earlier.lastActiveAt),
          limit: 10,
        }),
      ).toEqual([listed("moved", earlier)]);
      expect(await store.remove("c-1", "f-moved")).toBe(true);
      expect(await store.find("c-1", "f-moved")).toBeNull();
    });

    it("records the last activity on the keys in force, never moving it back", async () => {
      await store.add("c-1", D, stored("1"));
      await store.add("c-1", "invoices", stored("2"));
      await store.retain("c-1", "f-2", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      });
      await store.touch("c-1", "2026-03-01T00:00:00.000Z");
      await store.touch("c-1", "2026-02-01T00:00:00.000Z");
      expect((await store.find("c-1", "f-1"))?.lastActiveAt).toBe("2026-03-01T00:00:00.000Z");
      expect((await store.find("c-1", "f-2"))?.lastActiveAt).toBe("2026-01-01T00:00:00.000Z");
    });

    it("lists the keys of a category by last activity, kept ones too, leaving out the restricted and the never active", async () => {
      for (const person of ["c-1", "c-2", "c-3", "c-4", "c-6"]) {
        await store.add(person, "profile", stored(person.slice(2)));
      }
      await store.add("c-5", D, stored("5"));
      await store.touch("c-1", "2026-01-03T00:00:00.000Z");
      await store.touch("c-2", "2026-01-01T00:00:00.000Z");
      await store.touch("c-3", "2026-01-02T00:00:00.000Z");
      await store.touch("c-5", "2026-01-01T00:00:00.000Z");
      await store.touch("c-6", "2026-01-01T00:00:00.000Z");
      await store.retain("c-3", "f-3", {
        since: "2026-01-04T00:00:00.000Z",
        lastActiveAt: "2026-01-02T00:00:00.000Z",
      });
      await persons.restrict("c-6", {
        ground: "accuracy-contested",
        categories: null,
        since: new Date("2026-01-05T00:00:00.000Z"),
        by: "r-1",
      });
      const due = (person: string, lastActiveAt: string, retainedSince: string | null = null) => ({
        person,
        category: "profile",
        fingerprint: `f-${person.slice(2)}`,
        lastActiveAt,
        retainedSince,
        hold: null,
      });
      expect(await store.listDue({ category: "profile", limit: 10 })).toEqual([
        due("c-2", "2026-01-01T00:00:00.000Z"),
        due("c-3", "2026-01-02T00:00:00.000Z", "2026-01-04T00:00:00.000Z"),
        due("c-1", "2026-01-03T00:00:00.000Z"),
      ]);
      expect(
        await store.listDue({
          category: "profile",
          activeBefore: new Date("2026-01-02T00:00:00.000Z"),
          limit: 10,
        }),
      ).toEqual([
        due("c-2", "2026-01-01T00:00:00.000Z"),
        due("c-3", "2026-01-02T00:00:00.000Z", "2026-01-04T00:00:00.000Z"),
      ]);
      expect(await store.listDue({ category: "profile", limit: 1 })).toEqual([
        due("c-2", "2026-01-01T00:00:00.000Z"),
      ]);
      expect(await store.listDue({ category: "invoices", limit: 10 })).toEqual([]);
      // A restriction of another category leaves this one due; one of this category does not.
      await persons.restrict("c-2", {
        ground: "legal-claims",
        categories: ["invoices"],
        since: new Date("2026-01-05T00:00:00.000Z"),
        by: "r-2",
      });
      expect((await store.listDue({ category: "profile", limit: 10 }))[0]?.person).toBe("c-2");
      await persons.restrict("c-2", {
        ground: "legal-claims",
        categories: ["profile"],
        since: new Date("2026-01-05T00:00:00.000Z"),
        by: "r-3",
      });
      expect(
        (await store.listDue({ category: "profile", limit: 10 })).map(({ person }) => person),
      ).toEqual(["c-3", "c-1"]);
      expect(await store.countDue({ category: "profile" })).toBe(2);
    });

    it("holds a due key only while it records the activity it was listed with, and touching it again clears the hold", async () => {
      await store.add("c-1", "profile", stored("1"));
      await store.add("c-2", "profile", stored("2"));
      await store.touch("c-1", "2026-01-01T00:00:00.000Z");
      await store.touch("c-2", "2026-01-02T00:00:00.000Z");
      const hold = { until: "2026-02-01T00:00:30.000Z", attempts: 2 };
      await store.holdDue("c-1", "f-1", "2026-01-01T00:00:00.000Z", hold);
      await store.holdDue("c-2", "f-2", "2025-12-31T00:00:00.000Z", hold);
      const before = new Date("2026-02-01T00:00:29.999Z");
      const end = new Date(hold.until);
      expect(
        (await store.listDue({ category: "profile", releasedBy: before, limit: 10 })).map(
          ({ person }) => person,
        ),
      ).toEqual(["c-2"]);
      expect(
        (await store.listDue({ category: "profile", releasedBy: end, limit: 10 })).map(
          ({ person, hold: held }) => [person, held],
        ),
      ).toEqual([
        ["c-1", hold],
        ["c-2", null],
      ]);
      expect(await store.nextDueHoldEnd({ category: "profile", after: before })).toEqual(end);
      expect(await store.nextDueHoldEnd({ category: "profile", after: end })).toBeNull();
      expect(await store.nextDueHoldEnd({ category: "invoices", after: before })).toBeNull();
      // Touched with the activity it records, it keeps the hold.
      await store.touch("c-1", "2026-01-01T00:00:00.000Z");
      expect(await store.nextDueHoldEnd({ category: "profile", after: before })).toEqual(end);
      await store.holdDue("c-9", "f-9", "2026-01-01T00:00:00.000Z", hold);
      await store.touch("c-1", "2026-01-05T00:00:00.000Z");
      expect(await store.nextDueHoldEnd({ category: "profile", after: before })).toBeNull();
    });

    it("lists the keys last active at once, and those kept at once, by person, then fingerprint, after those before", async () => {
      const active = "2026-01-01T00:00:00.000Z";
      const since = "2026-02-01T00:00:00.000Z";
      // Added, and fingerprinted, out of the persons' order.
      await store.add("c-3", "profile", stored("a3"));
      await store.add("c-1", "profile", stored("z1b"));
      await store.retain("c-1", "f-z1b", { since, lastActiveAt: active });
      await store.add("c-1", "profile", stored("z1a"));
      await store.add("c-2", "profile", stored("m2"));
      for (const person of ["c-3", "c-1", "c-2"]) await store.touch(person, active);
      for (const [person, name] of [
        ["c-5", "b5"],
        ["c-4", "y4"],
      ] as const) {
        await store.add(person, "billing", stored(name));
        await store.retain(person, `f-${name}`, { since, lastActiveAt: active });
      }
      // Later, though the first of the persons.
      await store.add("c-0", "profile", stored("q0"));
      await store.touch("c-0", "2026-01-02T00:00:00.000Z");
      await store.add("c-0", "billing", stored("r0"));
      await store.retain("c-0", "f-r0", {
        since: "2026-02-02T00:00:00.000Z",
        lastActiveAt: "2026-01-02T00:00:00.000Z",
      });
      expect(
        (await store.listDue({ category: "profile", limit: 10 })).map(({ person, fingerprint }) => [
          person,
          fingerprint,
        ]),
      ).toEqual([
        ["c-1", "f-z1a"],
        ["c-1", "f-z1b"],
        ["c-2", "f-m2"],
        ["c-3", "f-a3"],
        ["c-0", "f-q0"],
      ]);
      expect(
        (await store.listRetained({ except: [], limit: 10 })).map(({ person }) => person),
      ).toEqual(["c-1", "c-4", "c-5", "c-0"]);
    });

    const AT = "2026-03-01T00:00:00.000Z";
    // In code point order, which neither UTF-16 nor a locale's collation follows.
    const BY_CODE_POINT = ["B", "a", "é", "！", "\u{1F600}"];
    const SHUFFLED = ["é", "\u{1F600}", "a", "！", "B"];

    it("lists a person's keys by fingerprint, and the categories, by code point", async () => {
      for (const name of SHUFFLED) await store.add("c-1", name, stored(name));
      const fingerprints = BY_CODE_POINT.map((name) => `f-${name}`);
      expect((await store.list("c-1")).map(({ key }) => key.fingerprint)).toEqual(fingerprints);
      expect((await store.listMany(["c-1"])).get("c-1")?.map(({ key }) => key.fingerprint)).toEqual(
        fingerprints,
      );
      expect(await store.categories()).toEqual(BY_CODE_POINT);
      expect(await store.recordedCategories()).toEqual(BY_CODE_POINT);
      for (const name of SHUFFLED) {
        await store.supersede("c-1", stored(name), { ...stored(`new-${name}`), at: AT });
      }
      expect(
        await store.predecessors(
          "c-1",
          SHUFFLED.map((name) => `f-new-${name}`),
        ),
      ).toEqual(fingerprints);
    });

    it("lists the keys of persons due, kept or wrapped at once by person, by code point", async () => {
      const active = "2026-01-01T00:00:00.000Z";
      const since = "2026-02-01T00:00:00.000Z";
      for (const person of SHUFFLED) {
        await store.add(person, "profile", stored(person));
        await store.add(person, "billing", stored(`${person}-kept`));
        await store.retain(person, `f-${person}-kept`, { since, lastActiveAt: active });
        await store.touch(person, active);
      }
      expect(
        (await store.listDue({ category: "profile", limit: 10 })).map(({ person }) => person),
      ).toEqual(BY_CODE_POINT);
      expect(
        (await store.listRetained({ except: [], limit: 10 })).map(({ person }) => person),
      ).toEqual(BY_CODE_POINT);
      expect(
        (await store.listWrappedUnder({ kids: [null], limit: 10 })).map(
          ({ person, key }) => `${person} ${key.fingerprint}`,
        ),
      ).toEqual(
        BY_CODE_POINT.flatMap((person) => [`${person} f-${person}`, `${person} f-${person}-kept`]),
      );
    });

    it("lists the keys a forgetting kept outside the categories given, kept longest first, leaving out the restricted", async () => {
      const kept = async (person: string, category: string, since: string) => {
        await store.add(person, category, stored(person.slice(2)));
        await store.retain(person, `f-${person.slice(2)}`, {
          since,
          lastActiveAt: "2026-01-01T00:00:00.000Z",
        });
      };
      await kept("c-1", "invoices", "2026-02-03T00:00:00.000Z");
      await kept("c-2", "billing", "2026-02-02T00:00:00.000Z");
      await kept("c-3", "orders", "2026-02-01T00:00:00.000Z");
      await kept("c-4", "billing", "2026-02-01T00:00:00.000Z");
      await store.add("c-5", "billing", stored("5"));
      await persons.restrict("c-4", {
        ground: "accuracy-contested",
        categories: null,
        since: new Date("2026-02-05T00:00:00.000Z"),
        by: "r-4",
      });
      const listed = await store.listRetained({ except: ["invoices"], limit: 10 });
      expect(listed.map(({ person }) => person)).toEqual(["c-3", "c-2"]);
      expect(listed[0]).toEqual({
        person: "c-3",
        category: "orders",
        fingerprint: "f-3",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
        retainedSince: "2026-02-01T00:00:00.000Z",
        hold: null,
      });
      expect(
        (await store.listRetained({ except: [], limit: 10 })).map(({ person }) => person),
      ).toEqual(["c-3", "c-2", "c-1"]);
      expect(await store.listRetained({ except: ["invoices"], limit: 1 })).toHaveLength(1);
      // A restriction of another category leaves this one listed; one of this category does not.
      const restrict = (person: string, category: string) =>
        persons.restrict(person, {
          ground: "legal-claims",
          categories: [category],
          since: new Date("2026-02-05T00:00:00.000Z"),
          by: `r-${category}`,
        });
      await restrict("c-3", "billing");
      await restrict("c-1", "invoices");
      expect(
        (await store.listRetained({ except: [], limit: 10 })).map(({ person }) => person),
      ).toEqual(["c-3", "c-2"]);
      expect(await store.countRetained({ except: [] })).toBe(2);
      const hold = { until: "2026-03-01T00:00:00.000Z", attempts: 1 };
      await store.holdDue("c-3", "f-3", "2026-01-01T00:00:00.000Z", hold);
      const before = new Date("2026-02-28T00:00:00.000Z");
      expect(
        (await store.listRetained({ except: ["invoices"], releasedBy: before, limit: 10 })).map(
          ({ person }) => person,
        ),
      ).toEqual(["c-2"]);
      expect(await store.nextRetainedHoldEnd({ except: ["invoices"], after: before })).toEqual(
        new Date(hold.until),
      );
      expect(await store.nextRetainedHoldEnd({ except: ["orders"], after: before })).toBeNull();
      expect(
        await store.nextRetainedHoldEnd({ except: [], after: new Date(hold.until) }),
      ).toBeNull();
    });

    it("counts what the retention lists, held or not, and clears the retention's holds alone", async () => {
      for (const person of ["c-1", "c-2", "c-3", "c-4"]) {
        await store.add(person, "profile", stored(person.slice(2)));
        await store.touch(person, `2026-01-0${person.slice(2)}T00:00:00.000Z`);
      }
      await store.add("c-5", "billing", stored("5"));
      await store.retain("c-5", "f-5", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      });
      await store.add("c-6", "invoices", stored("6"));
      await store.retain("c-6", "f-6", {
        since: "2026-02-01T00:00:00.000Z",
        lastActiveAt: "2026-01-01T00:00:00.000Z",
      });
      await persons.restrict("c-4", {
        ground: "accuracy-contested",
        categories: null,
        since: new Date("2026-02-05T00:00:00.000Z"),
        by: "r-5",
      });
      const hold = { until: "2026-03-01T00:00:00.000Z", attempts: 1 };
      await store.holdDue("c-1", "f-1", "2026-01-01T00:00:00.000Z", hold);
      await store.holdDue("c-5", "f-5", "2026-01-01T00:00:00.000Z", hold);
      await store.hold("c-2", stored("2"), hold);
      expect(await store.countDue({ category: "profile" })).toBe(3);
      expect(
        await store.countDue({
          category: "profile",
          activeBefore: new Date("2026-01-02T00:00:00.000Z"),
        }),
      ).toBe(2);
      expect(await store.countDue({ category: "billing" })).toBe(1);
      expect(await store.countRetained({ except: ["invoices"] })).toBe(1);
      expect(await store.countRetained({ except: ["invoices", "billing"] })).toBe(0);
      expect(await store.countRetained({ except: [] })).toBe(2);
      expect(await store.releaseDueHolds()).toBe(2);
      expect(await store.releaseDueHolds()).toBe(0);
      expect(
        (await store.listDue({ category: "profile", limit: 10 })).map(({ hold: held }) => held),
      ).toEqual([null, null, null]);
      expect(
        await store.listWrappedUnder({ kids: [null], releasedBy: new Date(0), limit: 10 }),
      ).toHaveLength(5);
      expect(await store.releaseHolds()).toBe(1);
    });

    const superseding = (name: string, kid = "k-new") => ({ ...wrapped(name, kid), at: AT });

    it("supersedes a key the person still holds, in force or retained, finding the old one beside the new", async () => {
      await store.add("c-1", D, stored("old"));
      await store.add("c-1", "invoices", stored("kept"));
      const kept = { since: "2026-02-01T00:00:00.000Z", lastActiveAt: "2026-01-15T00:00:00.000Z" };
      await store.retain("c-1", "f-kept", kept);
      expect(await store.supersede("c-1", stored("old"), superseding("new"))).toBe(true);
      expect(await store.supersede("c-1", stored("kept"), superseding("kept-new"))).toBe(true);
      expect(await store.get("c-1", D)).toEqual(wrapped("new", "k-new"));
      expect((await store.list("c-1")).map(({ key }) => key.fingerprint)).toEqual([
        "f-kept-new",
        "f-new",
      ]);
      expect(await store.find("c-1", "f-old")).toEqual({
        category: D,
        key: stored("old"),
        retainedSince: null,
        lastActiveAt: null,
        successor: "f-new",
      });
      expect(await store.find("c-1", "f-kept")).toEqual({
        category: "invoices",
        key: stored("kept"),
        retainedSince: kept.since,
        lastActiveAt: kept.lastActiveAt,
        successor: "f-kept-new",
      });
      expect(await store.find("c-1", "f-none")).toBeNull();
      expect(await store.find("c-1", "f-kept-new")).toEqual({
        category: "invoices",
        key: wrapped("kept-new", "k-new"),
        retainedSince: kept.since,
        lastActiveAt: kept.lastActiveAt,
      });
      expect(
        (await store.listMany(["c-1"]))
          .get("c-1")
          ?.map(({ key, successor }) => [key.fingerprint, successor ?? null])
          .sort(),
      ).toEqual(
        [
          ["f-kept", "f-kept-new"],
          ["f-kept-new", null],
          ["f-new", null],
          ["f-old", "f-new"],
        ].sort(),
      );
      expect(await store.countSuperseded()).toBe(2);
      expect([...(await store.kids())].sort()).toEqual(["k-new", null].sort());
      expect(await store.predecessors("c-1", ["f-new", "f-kept-new", "f-none"])).toEqual([
        "f-kept",
        "f-old",
      ]);
      expect(await store.predecessors("c-1", [])).toEqual([]);
      // Another person's keys are theirs alone.
      await store.add("c-2", D, stored("other"));
      await store.supersede("c-2", stored("other"), superseding("other-new"));
      expect(await store.predecessors("c-1", ["f-other-new"])).toEqual([]);
      const many = await store.listMany(["c-1", "c-2"]);
      expect(
        many.get("c-2")?.map(({ key, successor }) => [key.fingerprint, successor ?? null]),
      ).toEqual(
        expect.arrayContaining([
          ["f-other-new", null],
          ["f-other", "f-other-new"],
        ]),
      );
      expect(many.get("c-2")).toHaveLength(2);
      expect(many.get("c-1")).toHaveLength(4);
    });

    it("keeps what moves ended under a key, as last noted, for as long as it keeps the key", async () => {
      const first = { acceptedAt: "2026-01-02T00:00:00.000Z", category: D, records: ["e-1"] };
      const second = {
        acceptedAt: "2026-01-03T00:00:00.000Z",
        category: 'it\'s "quoted"',
        records: ["e-1", "e-2"],
      };
      const movesOf = async () =>
        (await store.list("c-1")).map(({ key, endedMoves }) => [key.fingerprint, endedMoves]);
      await store.add("c-1", D, stored("old"));
      await store.add("c-1", "invoices", stored("other"));
      await store.add("c-2", D, stored("old"));
      for (const moves of [[second], [first, second]]) {
        await store.noteEnded("c-1", "f-old", moves);
      }
      // Of a key they do not hold.
      await store.noteEnded("c-1", "f-none", [first]);
      expect(await movesOf()).toEqual([
        ["f-old", [first, second]],
        ["f-other", undefined],
      ]);
      expect((await store.find("c-1", "f-old"))?.endedMoves).toEqual([first, second]);
      expect((await store.find("c-2", "f-old"))?.endedMoves).toBeUndefined();
      await store.supersede("c-1", stored("old"), superseding("new"));
      await store.retain("c-1", "f-new", { since: AT, lastActiveAt: AT });
      expect(await movesOf()).toEqual([
        ["f-new", [first, second]],
        ["f-other", undefined],
      ]);
      expect((await store.find("c-1", "f-old"))?.endedMoves).toEqual([first, second]);
      expect(
        (await store.listMany(["c-1"])).get("c-1")?.filter(({ endedMoves }) => endedMoves),
      ).toHaveLength(2);
      await store.remove("c-1", "f-new");
      await store.add("c-1", D, stored("again"));
      expect(await movesOf()).toEqual([
        ["f-again", undefined],
        ["f-other", undefined],
      ]);
    });

    it("keeps where what a key seals was before, as last noted, for as long as it keeps the key", async () => {
      const first = { category: D, field: "event:order.Placed:address", from: [null, "f-1"] };
      const second = {
        category: 'it\'s "quoted"',
        field: "command:order.place:name",
        from: ["f-2"],
      };
      const originsOf = async () =>
        (await store.list("c-1")).map(({ key, origins }) => [key.fingerprint, origins]);
      await store.add("c-1", D, stored("old"));
      await store.add("c-1", "invoices", stored("other"));
      await store.add("c-2", D, stored("old"));
      for (const origins of [[second], [first, second]]) {
        await store.noteOrigins("c-1", "f-old", origins);
      }
      // Of a key they do not hold.
      await store.noteOrigins("c-1", "f-none", [first]);
      expect(await originsOf()).toEqual([
        ["f-old", [first, second]],
        ["f-other", undefined],
      ]);
      expect((await store.find("c-1", "f-old"))?.origins).toEqual([first, second]);
      expect((await store.find("c-2", "f-old"))?.origins).toBeUndefined();
      await store.supersede("c-1", stored("old"), superseding("new"));
      await store.retain("c-1", "f-new", { since: AT, lastActiveAt: AT });
      expect(await originsOf()).toEqual([
        ["f-new", [first, second]],
        ["f-other", undefined],
      ]);
      expect((await store.find("c-1", "f-old"))?.origins).toEqual([first, second]);
      expect(
        (await store.listMany(["c-1"])).get("c-1")?.filter(({ origins }) => origins),
      ).toHaveLength(2);
      // As once the values left it.
      await store.noteOrigins("c-1", "f-new", []);
      expect(await originsOf()).toEqual([
        ["f-new", undefined],
        ["f-other", undefined],
      ]);
      await store.noteOrigins("c-1", "f-new", [first]);
      await store.remove("c-1", "f-new");
      await store.add("c-1", D, stored("again"));
      expect(await originsOf()).toEqual([
        ["f-again", undefined],
        ["f-other", undefined],
      ]);
    });

    it("never supersedes a key forgotten or replaced since it was read", async () => {
      await store.add("c-1", D, stored("old"));
      expect(
        await store.supersede("c-1", { ...stored("old"), key: "stale" }, superseding("a")),
      ).toBe(false);
      expect(await store.supersede("c-2", stored("old"), superseding("b"))).toBe(false);
      expect(await store.supersede("c-1", stored("old"), superseding("new"))).toBe(true);
      expect(await store.supersede("c-1", stored("old"), superseding("again"))).toBe(false);
      expect(await store.get("c-1", D)).toEqual(wrapped("new", "k-new"));
    });

    it("keeps each superseded key naming the key in force when one supersedes the next", async () => {
      await store.add("c-1", D, stored("1"));
      await store.supersede("c-1", stored("1"), superseding("2"));
      await store.supersede("c-1", wrapped("2", "k-new"), superseding("3", "k-third"));
      expect((await store.find("c-1", "f-1"))?.successor).toBe("f-3");
      expect((await store.find("c-1", "f-2"))?.successor).toBe("f-3");
      expect(await store.predecessors("c-1", ["f-3"])).toEqual(["f-1", "f-2"]);
    });

    it("forgets the superseded keys with the key in their place, and all of them when it clears", async () => {
      await store.add("c-1", D, stored("old"));
      await store.add("c-2", D, stored("other"));
      await store.supersede("c-1", stored("old"), superseding("new"));
      await store.supersede("c-2", stored("other"), superseding("other-new"));
      expect(await store.remove("c-1", "f-new")).toBe(true);
      expect(await store.find("c-1", "f-old")).toBeNull();
      expect(await store.predecessors("c-1", ["f-new"])).toEqual([]);
      expect(await store.countSuperseded()).toBe(1);
      expect(await store.clear()).toBe(1);
      expect(await store.find("c-2", "f-other")).toBeNull();
      expect(await store.countSuperseded()).toBe(0);
    });

    it("destroys every superseded key, keeping its fingerprint only", async () => {
      await store.add("c-1", D, stored("old"));
      await store.supersede("c-1", stored("old"), superseding("new"));
      expect(await store.destroySuperseded()).toBe(1);
      expect(await store.destroySuperseded()).toBe(0);
      expect(await store.countSuperseded()).toBe(0);
      expect(await store.find("c-1", "f-old")).toBeNull();
      expect(await store.kids()).toEqual(["k-new"]);
      expect(await store.predecessors("c-1", ["f-new"])).toEqual(["f-old"]);
      expect(await store.find("c-1", "f-new")).not.toBeNull();
    });

    it("keeps the previous key of the blind indexes beside the one in force once superseded, until dropped", async () => {
      const at = new Date("2026-01-01T00:00:00.000Z");
      const first = { key: "a2V5", fingerprint: "ZnA=", kid: "k-1" };
      const next = { key: "bmV4dA==", fingerprint: "bnA=", kid: "k-2" };
      await indexKeys.add(first, at);
      expect(await indexKeys.previous()).toBeNull();
      expect(
        await indexKeys.supersede(
          { ...first, key: "c3RhbGU=" },
          next,
          { key: "eA==", kid: "k-2" },
          at,
        ),
      ).toBe(false);
      expect(await indexKeys.supersede(first, next, { key: "eA==", kid: "k-2" }, at)).toBe(true);
      expect(await indexKeys.get()).toEqual(next);
      const previous = { key: "eA==", fingerprint: "ZnA=", kid: "k-2" };
      expect(await indexKeys.previous()).toEqual(previous);
      expect(
        await indexKeys.supersede(
          next,
          { ...next, fingerprint: "b3Q=" },
          { key: "eQ==", kid: "k-2" },
          at,
        ),
      ).toBe(false);
      expect(await indexKeys.rewrap(previous, { key: "eg==", kid: "k-3" })).toBe(true);
      expect(await indexKeys.previous()).toEqual({ ...previous, key: "eg==", kid: "k-3" });
      expect(await indexKeys.dropPrevious(previous)).toBe(false);
      expect(await indexKeys.dropPrevious({ ...previous, key: "eg==", kid: "k-3" })).toBe(true);
      expect(await indexKeys.previous()).toBeNull();
      expect(await indexKeys.get()).toEqual(next);
      await indexKeys.supersede(next, first, { key: "eA==", kid: "k-2" }, at);
      await indexKeys.clear();
      expect(await indexKeys.get()).toBeNull();
      expect(await indexKeys.previous()).toBeNull();
    });
  });
};
