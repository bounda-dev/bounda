import { beforeEach, describe, expect, it } from "vitest";
import type { PersonStore } from "../storage/person-store.ts";

export interface PersonStoreContractArgs {
  readonly create: () => Promise<PersonStore>;
}

export interface PersonStoreContractFunction {
  (args: PersonStoreContractArgs): void;
}

const since = new Date("2026-01-01T00:00:00.000Z");
const later = new Date("2026-01-02T00:00:00.000Z");
const latest = new Date("2026-01-03T00:00:00.000Z");
const at = (day: number): string => new Date(Date.UTC(2026, 1, 1 + day)).toISOString();

/**
 * The behaviour every person store must exhibit. Call it inside a `describe` of the adapter's
 * test file with a factory that returns a fresh, empty store.
 */
export const personStoreContract: PersonStoreContractFunction = ({ create }) => {
  describe("person store contract", () => {
    let store: PersonStore;

    beforeEach(async () => {
      store = await create();
    });

    it("knows nothing of a person it never met, and lifting changes nothing for them", async () => {
      expect(await store.get("c-1")).toBeNull();
      expect(await store.restrictions("c-1")).toEqual([]);
      expect(
        await store.unrestrict("c-1", [{ ground: "legal-claims", category: null, by: "r-1" }]),
      ).toEqual([]);
      expect(await store.get("c-1")).toBeNull();
    });

    it("lists a person's rows oldest first, then by ground, category and change, the oldest their restrictedSince", async () => {
      await store.restrict("c-1", {
        ground: "objection-pending",
        categories: ["marketing", "invoices"],
        since: later,
        by: "r-1",
      });
      await store.restrict("c-1", {
        ground: "legal-claims",
        categories: null,
        since: later,
        by: "r-2",
      });
      await store.restrict("c-1", {
        ground: "accuracy-contested",
        categories: ["profile"],
        since,
        by: "r-3",
      });
      await store.restrict("c-1", {
        ground: "objection-pending",
        categories: ["profile", "invoices"],
        since: later,
        by: "r-0",
      });
      expect(await store.restrictions("c-1")).toEqual([
        {
          ground: "accuracy-contested",
          category: "profile",
          since: since.toISOString(),
          by: "r-3",
        },
        { ground: "legal-claims", category: null, since: later.toISOString(), by: "r-2" },
        {
          ground: "objection-pending",
          category: "invoices",
          since: later.toISOString(),
          by: "r-0",
        },
        {
          ground: "objection-pending",
          category: "invoices",
          since: later.toISOString(),
          by: "r-1",
        },
        {
          ground: "objection-pending",
          category: "marketing",
          since: later.toISOString(),
          by: "r-1",
        },
        { ground: "objection-pending", category: "profile", since: later.toISOString(), by: "r-0" },
      ]);
      expect((await store.get("c-1"))?.restrictedSince).toBe(since.toISOString());
      expect(
        await store.unrestrict("c-1", [
          { ground: "objection-pending", category: "contact", by: "r-1" },
        ]),
      ).toEqual([]);
      expect(await store.restrictions("c-1")).toHaveLength(6);
    });

    it("lists a person's rows of one ground at once by category, then change, by code point", async () => {
      // In code point order, which neither UTF-16 nor a locale's collation follows.
      const byCodePoint = ["B", "a", "é", "！", "\u{1F600}"];
      const shuffled = ["é", "\u{1F600}", "a", "！", "B"];
      for (const name of shuffled) {
        await store.restrict("c-1", {
          ground: "objection-pending",
          categories: [name],
          since,
          by: "r-1",
        });
        await store.restrict("c-2", {
          ground: "objection-pending",
          categories: ["profile"],
          since,
          by: name,
        });
      }
      expect((await store.restrictions("c-1")).map(({ category }) => category)).toEqual(
        byCodePoint,
      );
      expect((await store.restrictions("c-2")).map(({ by }) => by)).toEqual(byCodePoint);
    });

    it("adds a change's rows once, telling the second time apart, and another change's beside them, the person dated from the first", async () => {
      const whole = (by: string, moment: Date) =>
        store.restrict("c-1", {
          ground: "accuracy-contested",
          categories: null,
          since: moment,
          by,
        });
      expect(await whole("r-1", since)).toBe(true);
      expect(await whole("r-1", later)).toBe(false);
      expect(await store.restrictions("c-1")).toEqual([
        { ground: "accuracy-contested", category: null, since: since.toISOString(), by: "r-1" },
      ]);
      expect(await whole("r-2", later)).toBe(true);
      expect(await store.restrictions("c-1")).toEqual([
        { ground: "accuracy-contested", category: null, since: since.toISOString(), by: "r-1" },
        { ground: "accuracy-contested", category: null, since: later.toISOString(), by: "r-2" },
      ]);
      expect(await store.get("c-1")).toEqual({
        person: "c-1",
        restrictedSince: "2026-01-01T00:00:00.000Z",
        lastActiveAt: null,
        position: 0,
        forgottenAt: null,
        hold: null,
      });
      expect(await store.get("c-2")).toBeNull();
    });

    it("lifts a restriction once, keeps the row, and restricts the person again from a new moment", async () => {
      await store.restrict("c-1", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-1",
      });
      expect(await store.unrestrict("c-1", await store.restrictions("c-1"))).toEqual([
        "accuracy-contested",
      ]);
      expect(await store.unrestrict("c-1", await store.restrictions("c-1"))).toEqual([]);
      expect(await store.get("c-1")).toMatchObject({ person: "c-1", restrictedSince: null });
      expect(
        await store.restrict("c-1", {
          ground: "accuracy-contested",
          categories: null,
          since: later,
          by: "r-2",
        }),
      ).toBe(true);
      expect(await store.get("c-1")).toMatchObject({
        person: "c-1",
        restrictedSince: "2026-01-02T00:00:00.000Z",
      });
    });

    it("restricts categories on a ground, a category another change holds and one under the person as a whole included, and lifts the rows of a ground named", async () => {
      const row = (ground: string, category: string | null, moment: Date, by: string) => ({
        ground,
        category,
        since: moment.toISOString(),
        by,
      });
      expect(
        await store.restrict("c-1", {
          ground: "objection-pending",
          categories: ["marketing", "profile"],
          since,
          by: "r-1",
        }),
      ).toBe(true);
      expect(
        await store.restrict("c-1", {
          ground: "objection-pending",
          categories: ["profile"],
          since: later,
          by: "r-2",
        }),
      ).toBe(true);
      expect(
        await store.restrict("c-1", {
          ground: "legal-claims",
          categories: ["invoices"],
          since: later,
          by: "r-3",
        }),
      ).toBe(true);
      expect(
        await store.restrict("c-1", {
          ground: "objection-pending",
          categories: null,
          since: latest,
          by: "r-4",
        }),
      ).toBe(true);
      expect(
        await store.restrict("c-1", {
          ground: "objection-pending",
          categories: ["contact"],
          since: latest,
          by: "r-5",
        }),
      ).toBe(true);
      const held = await store.restrictions("c-1");
      expect(held).toEqual([
        row("objection-pending", "marketing", since, "r-1"),
        row("objection-pending", "profile", since, "r-1"),
        row("legal-claims", "invoices", later, "r-3"),
        row("objection-pending", "profile", later, "r-2"),
        row("objection-pending", null, latest, "r-4"),
        row("objection-pending", "contact", latest, "r-5"),
      ]);
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: since.toISOString() });
      expect(
        await store.unrestrict(
          "c-1",
          held.filter(({ ground }) => ground === "objection-pending"),
        ),
      ).toEqual(["objection-pending"]);
      expect(await store.restrictions("c-1")).toEqual([
        row("legal-claims", "invoices", later, "r-3"),
      ]);
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: later.toISOString() });
    });

    it("lifts the rows named by ground, category and change, and no other, answering the grounds it lifted, and keeps the oldest left as the row's", async () => {
      await store.restrict("c-1", {
        ground: "accuracy-contested",
        categories: ["marketing", "profile"],
        since,
        by: "r-1",
      });
      await store.restrict("c-1", {
        ground: "legal-claims",
        categories: null,
        since: later,
        by: "r-2",
      });
      expect(
        await store.unrestrict("c-1", [
          { ground: "objection-pending", category: "profile", by: "r-1" },
          { ground: "accuracy-contested", category: "contact", by: "r-1" },
          { ground: "accuracy-contested", category: "profile", by: "r-2" },
          { ground: "accuracy-contested", category: null, by: "r-1" },
          { ground: "legal-claims", category: null, by: "r-1" },
        ]),
      ).toEqual([]);
      expect(await store.restrictions("c-1")).toHaveLength(3);
      expect(
        await store.unrestrict("c-1", [
          { ground: "accuracy-contested", category: "profile", by: "r-1" },
          { ground: "accuracy-contested", category: "contact", by: "r-1" },
        ]),
      ).toEqual(["accuracy-contested"]);
      expect(await store.restrictions("c-1")).toEqual([
        {
          ground: "accuracy-contested",
          category: "marketing",
          since: since.toISOString(),
          by: "r-1",
        },
        { ground: "legal-claims", category: null, since: later.toISOString(), by: "r-2" },
      ]);
      expect(await store.unrestrict("c-1", [])).toEqual([]);
      expect(
        await store.unrestrict("c-1", [
          { ground: "accuracy-contested", category: "marketing", by: "r-1" },
        ]),
      ).toEqual(["accuracy-contested"]);
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: later.toISOString() });
      expect(
        await store.unrestrict("c-1", [{ ground: "legal-claims", category: null, by: "r-2" }]),
      ).toEqual(["legal-claims"]);
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: null });
      expect(await store.restrictions("c-1")).toEqual([]);
    });

    it("answers the grounds it lifted in their order, each once", async () => {
      await store.restrict("c-1", {
        ground: "objection-pending",
        categories: ["profile"],
        since,
        by: "r-1",
      });
      await store.restrict("c-1", {
        ground: "legal-claims",
        categories: ["profile", "invoices"],
        since,
        by: "r-2",
      });
      await store.restrict("c-1", {
        ground: "accuracy-contested",
        categories: null,
        since,
        by: "r-3",
      });
      expect(await store.unrestrict("c-1", await store.restrictions("c-1"))).toEqual([
        "accuracy-contested",
        "legal-claims",
        "objection-pending",
      ]);
    });

    it("keeps one person's restrictions apart from another's", async () => {
      await store.restrict("c-1", { ground: "legal-claims", categories: null, since, by: "r-1" });
      await store.restrict("c-2", {
        ground: "legal-claims",
        categories: ["invoices"],
        since,
        by: "r-2",
      });
      expect(await store.unrestrict("c-2", await store.restrictions("c-2"))).toEqual([
        "legal-claims",
      ]);
      expect(await store.restrictions("c-1")).toEqual([
        { ground: "legal-claims", category: null, since: since.toISOString(), by: "r-1" },
      ]);
    });

    it("keeps a row for each change that restricts a category, lifts each by its change, and dates the person from the oldest left", async () => {
      const restrict = (by: string, categories: readonly string[], moment: Date) =>
        store.restrict("c-1", { ground: "objection-pending", categories, since: moment, by });
      const row = (category: string, moment: Date, by: string) => ({
        ground: "objection-pending" as const,
        category,
        since: moment.toISOString(),
        by,
      });
      expect(await restrict("r-2", ["marketing"], since)).toBe(true);
      expect(await restrict("r-1", ["marketing", "profile"], since)).toBe(true);
      expect(await restrict("r-3", ["profile", "contact"], later)).toBe(true);
      expect(await restrict("r-3", ["profile", "contact"], later)).toBe(false);
      expect(await store.restrictions("c-1")).toEqual([
        row("marketing", since, "r-1"),
        row("marketing", since, "r-2"),
        row("profile", since, "r-1"),
        row("contact", later, "r-3"),
        row("profile", later, "r-3"),
      ]);
      expect(await store.unrestrict("c-1", [row("marketing", since, "r-2")])).toEqual([
        "objection-pending",
      ]);
      expect(await store.restrictions("c-1")).toEqual([
        row("marketing", since, "r-1"),
        row("profile", since, "r-1"),
        row("contact", later, "r-3"),
        row("profile", later, "r-3"),
      ]);
      expect(
        await store.unrestrict("c-1", [
          row("marketing", since, "r-1"),
          row("profile", since, "r-1"),
        ]),
      ).toEqual(["objection-pending"]);
      expect(await store.restrictions("c-1")).toEqual([
        row("contact", later, "r-3"),
        row("profile", later, "r-3"),
      ]);
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: later.toISOString() });
    });

    it("records a person's activity and their forgetting, keeping the last activity when only a forget comes", async () => {
      await store.record({ person: "c-1", position: 3, lastActiveAt: at(1), forgottenAt: null });
      expect(await store.get("c-1")).toEqual({
        person: "c-1",
        restrictedSince: null,
        lastActiveAt: at(1),
        position: 3,
        forgottenAt: null,
        hold: null,
      });
      await store.record({ person: "c-1", position: 5, forgottenAt: at(2) });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(1), forgottenAt: at(2) });
      await store.record({ person: "c-1", position: 8, lastActiveAt: at(3), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(3), forgottenAt: null });
      await store.record({ person: "c-2", position: 9, forgottenAt: at(4) });
      expect(await store.get("c-2")).toEqual({
        person: "c-2",
        restrictedSince: null,
        lastActiveAt: null,
        position: 9,
        forgottenAt: at(4),
        hold: null,
      });
    });

    it("scans every person's row by id, by code point, a page at a time, whatever made it", async () => {
      for (const person of ["b", "\u{1F600}", "a", "！"]) {
        await store.record({ person, position: 1, lastActiveAt: at(1), forgottenAt: null });
      }
      await store.restrict("B", { ground: "legal-claims", categories: null, since, by: "r-1" });
      await store.unrestrict("B", await store.restrictions("B"));
      await store.unrestrict("never", await store.restrictions("never"));
      const personsOf = (page: readonly { readonly person: string }[]) =>
        page.map(({ person }) => person);
      expect(personsOf(await store.scan({ limit: 10 }))).toEqual([
        "B",
        "a",
        "b",
        "！",
        "\u{1F600}",
      ]);
      expect(personsOf(await store.scan({ limit: 2 }))).toEqual(["B", "a"]);
      expect(personsOf(await store.scan({ after: "a", limit: 2 }))).toEqual(["b", "！"]);
      expect(personsOf(await store.scan({ after: "！", limit: 2 }))).toEqual(["\u{1F600}"]);
      expect(await store.scan({ after: "\u{1F600}", limit: 2 })).toEqual([]);
      expect(await store.scan({ after: "", limit: 1 })).toEqual([
        {
          person: "B",
          restrictedSince: null,
          lastActiveAt: null,
          position: 0,
          forgottenAt: null,
          hold: null,
        },
      ]);
      expect((await store.scan({ after: "B", limit: 1 }))[0]).toEqual(await store.get("a"));
    });

    it("ignores a record of a position the row has recorded already, or one before it", async () => {
      await store.record({ person: "c-1", position: 5, lastActiveAt: at(2), forgottenAt: null });
      await store.record({ person: "c-1", position: 5, lastActiveAt: at(9), forgottenAt: at(9) });
      await store.record({ person: "c-1", position: 4, lastActiveAt: at(1), forgottenAt: at(1) });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(2), forgottenAt: null });
      await store.record({ person: "c-1", position: 6, lastActiveAt: at(3), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(3) });
    });

    it("keeps a restriction through a record, and a record through a restriction and its lift", async () => {
      await store.restrict("c-1", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-1",
      });
      await store.record({ person: "c-1", position: 2, lastActiveAt: at(1), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({
        restrictedSince: since.toISOString(),
        lastActiveAt: at(1),
      });
      await store.unrestrict("c-1", await store.restrictions("c-1"));
      expect(await store.get("c-1")).toMatchObject({ restrictedSince: null, lastActiveAt: at(1) });
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(0), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(1) });
    });

    it("lists the persons a retention may forget, least recently active first, up to the limit", async () => {
      await store.record({ person: "c-3", position: 1, lastActiveAt: at(3), forgottenAt: null });
      await store.record({ person: "c-2", position: 2, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-1", position: 3, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-4", position: 4, lastActiveAt: at(2), forgottenAt: null });
      expect((await store.listIdle({ limit: 10 })).map(({ person }) => person)).toEqual([
        "c-1",
        "c-2",
        "c-4",
        "c-3",
      ]);
      expect((await store.listIdle({ limit: 2 })).map(({ person }) => person)).toEqual([
        "c-1",
        "c-2",
      ]);
      expect(
        (await store.listIdle({ activeBefore: new Date(at(2)), limit: 10 })).map(
          ({ person }) => person,
        ),
      ).toEqual(["c-1", "c-2", "c-4"]);
      expect(await store.listIdle({ activeBefore: new Date(at(0)), limit: 10 })).toEqual([]);
      expect(await store.listIdle({ limit: 1 })).toEqual([
        {
          person: "c-1",
          restrictedSince: null,
          lastActiveAt: at(1),
          position: 3,
          forgottenAt: null,
          hold: null,
        },
      ]);
    });

    it("leaves out of the idle the persons restricted, forgotten since their activity, or never active", async () => {
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 2, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 3, forgottenAt: at(2) });
      await store.record({ person: "c-3", position: 4, lastActiveAt: at(1), forgottenAt: null });
      await store.restrict("c-3", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-1",
      });
      await store.record({ person: "c-4", position: 5, forgottenAt: at(2) });
      await store.restrict("c-5", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-2",
      });
      await store.restrict("c-6", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-3",
      });
      await store.unrestrict("c-6", await store.restrictions("c-6"));
      expect((await store.listIdle({ limit: 10 })).map(({ person }) => person)).toEqual(["c-1"]);
      await store.unrestrict("c-3", await store.restrictions("c-3"));
      await store.record({ person: "c-2", position: 6, lastActiveAt: at(3), forgottenAt: null });
      expect((await store.listIdle({ limit: 10 })).map(({ person }) => person)).toEqual([
        "c-1",
        "c-3",
        "c-2",
      ]);
    });

    it("holds a person, lists them again once the hold ends, and clears the hold with a record", async () => {
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 2, lastActiveAt: at(2), forgottenAt: null });
      const hold = { until: at(5), attempts: 2 };
      await store.hold("c-1", at(1), hold);
      await store.hold("c-9", at(1), hold);
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(1), hold });
      expect(await store.get("c-9")).toBeNull();
      const names = async (args: { readonly releasedBy?: Date; readonly activeBefore?: Date }) =>
        (await store.listIdle({ ...args, limit: 10 })).map(({ person }) => person);
      expect(await names({ releasedBy: new Date(Date.parse(at(5)) - 1) })).toEqual(["c-2"]);
      expect(await names({ releasedBy: new Date(at(5)) })).toEqual(["c-1", "c-2"]);
      expect(await names({})).toEqual(["c-1", "c-2"]);
      expect(await names({ activeBefore: new Date(at(1)), releasedBy: new Date(at(4)) })).toEqual(
        [],
      );
      expect(await store.nextHoldEnd(new Date(at(4)))).toEqual(new Date(at(5)));
      expect(await store.nextHoldEnd(new Date(at(5)))).toBeNull();
      await store.hold("c-1", at(1), { until: at(6), attempts: 3 });
      expect(await store.get("c-1")).toMatchObject({ hold: { until: at(6), attempts: 3 } });
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(3), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({ hold: { until: at(6), attempts: 3 } });
      await store.record({ person: "c-1", position: 3, lastActiveAt: at(3), forgottenAt: null });
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(3), hold: null });
      expect(await store.nextHoldEnd(new Date(at(0)))).toBeNull();
    });

    it("counts the persons a retention may forget, held or not, and clears every hold at once", async () => {
      expect(await store.countIdle({})).toBe(0);
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 2, lastActiveAt: at(2), forgottenAt: null });
      await store.record({ person: "c-3", position: 3, lastActiveAt: at(3), forgottenAt: null });
      await store.record({ person: "c-4", position: 4, lastActiveAt: at(1), forgottenAt: null });
      await store.restrict("c-4", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-1",
      });
      await store.hold("c-1", at(1), { until: at(5), attempts: 2 });
      await store.hold("c-2", at(2), { until: at(6), attempts: 1 });
      expect(await store.countIdle({})).toBe(3);
      expect(await store.countIdle({ activeBefore: new Date(at(2)) })).toBe(2);
      expect(await store.countIdle({ activeBefore: new Date(at(0)) })).toBe(0);
      expect(await store.releaseHolds()).toBe(2);
      expect(await store.get("c-1")).toMatchObject({ lastActiveAt: at(1), hold: null });
      expect(await store.get("c-2")).toMatchObject({ lastActiveAt: at(2), hold: null });
      expect(await store.nextHoldEnd(new Date(at(0)))).toBeNull();
      expect(await store.releaseHolds()).toBe(0);
    });

    it("keeps a hold through a restriction, and names no hold of a person a sweep would not list", async () => {
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 2, lastActiveAt: at(1), forgottenAt: null });
      await store.hold("c-1", at(1), { until: at(6), attempts: 1 });
      await store.hold("c-2", at(1), { until: at(5), attempts: 1 });
      await store.restrict("c-2", {
        ground: "accuracy-contested",
        categories: null,
        since: since,
        by: "r-1",
      });
      expect(await store.get("c-2")).toMatchObject({ hold: { until: at(5), attempts: 1 } });
      expect(await store.nextHoldEnd(new Date(at(0)))).toEqual(new Date(at(6)));
      await store.unrestrict("c-2", await store.restrictions("c-2"));
      expect(await store.nextHoldEnd(new Date(at(0)))).toEqual(new Date(at(5)));
      await store.record({ person: "c-3", position: 3, lastActiveAt: at(1), forgottenAt: null });
      await store.hold("c-3", at(1), { until: at(7), attempts: 1 });
      expect(await store.nextHoldEnd(new Date(at(0)))).toEqual(new Date(at(5)));
    });

    it("never holds a person active since the hold was decided, or forgotten since", async () => {
      await store.record({ person: "c-1", position: 1, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-1", position: 2, lastActiveAt: at(3), forgottenAt: null });
      await store.hold("c-1", at(1), { until: at(5), attempts: 1 });
      expect((await store.get("c-1"))?.hold).toBeNull();
      await store.record({ person: "c-2", position: 3, lastActiveAt: at(1), forgottenAt: null });
      await store.record({ person: "c-2", position: 4, forgottenAt: at(2) });
      await store.hold("c-2", at(1), { until: at(5), attempts: 1 });
      expect((await store.get("c-2"))?.hold).toBeNull();
      await store.hold("c-1", at(3), { until: at(5), attempts: 1 });
      expect((await store.get("c-1"))?.hold).toEqual({ until: at(5), attempts: 1 });
    });

    it("lets one of several writers of a change restricting a person at once through", async () => {
      const changed = await Promise.all(
        [since, later, later].map((moment) =>
          store.restrict("c-1", {
            ground: "accuracy-contested",
            categories: null,
            since: moment,
            by: "r-1",
          }),
        ),
      );
      expect(changed.filter(Boolean)).toHaveLength(1);
      expect((await store.get("c-1"))?.restrictedSince).not.toBeNull();
    });
  });
};
