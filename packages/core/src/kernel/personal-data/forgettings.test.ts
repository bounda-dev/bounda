import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import {
  coverOf,
  type Forgetting,
  firstCovering,
  forgettingsAmong,
  keptUnder,
  onlyKept,
} from "./forgettings.ts";

const payload = (
  did: Partial<Record<"whole" | "categories" | "retained" | "fingerprints", unknown>>,
) =>
  ({
    whole: false,
    categories: [],
    retained: [],
    expired: [],
    ...did,
  }) as unknown as PersonalDataForgottenPayload;

const forgetting = (did: Parameters<typeof payload>[0]): Forgetting => ({
  position: 1,
  timestamp: "2026-01-01T00:00:00.000Z",
  payload: payload(did),
});

describe("forgettingsAmong", () => {
  it("keeps the forgettings among a person's own events, in order, each with where and when it was recorded", () => {
    const event = (position: number, type: string, held: unknown): StoredEvent => ({
      ...pendingEvent({ aggregateType: "bounda", aggregateId: "ana", version: position, type }),
      payload: held,
      position,
      timestamp: `2026-01-0${position}T00:00:00.000Z`,
    });
    const first = payload({ categories: ["contact"] });
    expect(
      forgettingsAmong([
        event(1, "PersonalDataForgotten", first),
        event(2, "ProcessingRestricted", {}),
        event(3, "PersonalDataForgotten", "unreadable"),
      ]),
    ).toEqual([
      { position: 1, timestamp: "2026-01-01T00:00:00.000Z", payload: first },
      { position: 3, timestamp: "2026-01-03T00:00:00.000Z", payload: null },
    ]);
  });
});

describe("coverOf", () => {
  it("says a category was forgotten when the forgetting names it, or forgot the person as a whole without keeping it", () => {
    expect(coverOf(forgetting({ categories: ["contact"] }), "contact")).toBe("forgot");
    expect(coverOf(forgetting({ categories: ["contact"] }), "invoices")).toBeNull();
    expect(coverOf(forgetting({ whole: true }), "declared-since")).toBe("forgot");
  });

  it("says a category was kept when the forgetting retained it, as a whole or not", () => {
    expect(coverOf(forgetting({ retained: ["invoices"] }), "invoices")).toBe("retained");
    expect(coverOf(forgetting({ whole: true, retained: ["invoices"] }), "invoices")).toBe(
      "retained",
    );
  });

  it("says a category was forgotten when the forgetting destroyed its key in force, though one an earlier forgetting kept still stands", () => {
    expect(
      coverOf(forgetting({ categories: ["invoices"], retained: ["invoices"] }), "invoices"),
    ).toBe("forgot");
  });

  it("takes one recorded before categories, or without a payload it can read, as forgetting every category", () => {
    expect(coverOf({ ...forgetting({}), payload: null }, "contact")).toBe("forgot");
    expect(coverOf(forgetting({ categories: undefined }), "contact")).toBe("forgot");
  });

  it("leaves a category alone when the forgetting only ended what an earlier one kept of it", () => {
    expect(coverOf(forgetting({}), "invoices")).toBeNull();
  });
});

const recorded = (position: number, did: Parameters<typeof payload>[0]): Forgetting => ({
  ...forgetting(did),
  position,
});

describe("firstCovering", () => {
  const kept = recorded(3, { retained: ["invoices"] });
  const forgot = recorded(7, { categories: ["invoices"] });
  const all = [recorded(1, { categories: ["contact"] }), kept, forgot];

  it("finds the first one after the position to forget or keep the category, and says which", () => {
    expect(firstCovering(all, "invoices", 0)).toEqual({ forgetting: kept, cover: "retained" });
    expect(firstCovering(all, "invoices", 2)).toEqual({ forgetting: kept, cover: "retained" });
    expect(firstCovering(all, "invoices", 3)).toEqual({ forgetting: forgot, cover: "forgot" });
  });

  it("finds none once the position is past every one that covers the category", () => {
    expect(firstCovering(all, "invoices", 7)).toBeNull();
    expect(firstCovering(all, "contact", 1)).toBeNull();
  });
});

describe("keptUnder", () => {
  const first = recorded(3, { retained: ["invoices"], fingerprints: ["f1"] });
  const standing = recorded(5, { whole: true, retained: ["invoices"], fingerprints: [] });
  const second = recorded(7, { retained: ["invoices"], fingerprints: ["f2"] });
  const on = { forgettings: [first, standing, second], category: "invoices" };
  const held = (key: string, names: readonly string[] = [key], retainedSince = "2026-02-01") => ({
    key,
    names,
    retainedSince,
  });

  it("is the key the forgetting names, whatever order they are held in", () => {
    for (const kept of [
      [held("f1"), held("f2")],
      [held("f2"), held("f1")],
    ]) {
      expect(keptUnder({ ...on, by: first, kept })).toBe("f1");
      expect(keptUnder({ ...on, by: second, kept })).toBe("f2");
    }
  });

  it("is the key an earlier forgetting names when it names none, never one a later forgetting does", () => {
    expect(keptUnder({ ...on, by: standing, kept: [held("f1"), held("f2")] })).toBe("f1");
    expect(keptUnder({ ...on, by: standing, kept: [held("f2")] })).toBeNull();
    expect(keptUnder({ ...on, by: first, kept: [] })).toBeNull();
  });

  it("is the key a reseal replaced the one named by", () => {
    const kept = [held("f2"), held("f9", ["f9", "f1"])];
    expect(keptUnder({ ...on, by: first, kept })).toBe("f9");
  });

  it("takes a key no forgetting names as kept before all that are, the latest kept among several", () => {
    const unnamed = [held("new", ["new"], "2026-01-02"), held("old", ["old"], "2026-01-01")];
    expect(keptUnder({ ...on, by: first, kept: unnamed })).toBe("new");
    expect(keptUnder({ ...on, by: first, kept: unnamed.toReversed() })).toBe("new");
    expect(keptUnder({ ...on, by: first, kept: [...unnamed, held("f1")] })).toBe("f1");
    expect(
      keptUnder({
        ...on,
        forgettings: [{ ...first, payload: null }],
        by: first,
        kept: [held("f1")],
      }),
    ).toBe("f1");
  });

  it("tells keys kept by forgettings recorded before they named any apart by when each was kept", () => {
    const dated = (position: number, month: string, category = "invoices"): Forgetting => ({
      ...recorded(position, { retained: [category] }),
      timestamp: `2026-${month}-01`,
    });
    const [january, march] = [dated(3, "01"), dated(7, "03")];
    const older = {
      forgettings: [january, march, dated(9, "03", "contact")],
      category: "invoices",
    };
    const kept = [held("k1", ["k1"], "2026-01-02"), held("k2", ["k2"], "2026-03-02")];
    for (const keys of [kept, kept.toReversed()]) {
      expect(keptUnder({ ...older, by: january, kept: keys })).toBe("k1");
      expect(keptUnder({ ...older, by: march, kept: keys })).toBe("k2");
    }
    // Once its own is gone, never the one a later forgetting kept.
    expect(keptUnder({ ...older, by: january, kept: kept.slice(1) })).toBeNull();
  });

  it("needs no names for the one key kept of a category, unless a later forgetting may have kept it", () => {
    expect(onlyKept({ ...on, by: second, kept: ["k"] })).toBe("k");
    expect(onlyKept({ ...on, by: first, kept: ["k"] })).toBeNull();
    expect(onlyKept({ ...on, by: second, kept: ["k", "l"] })).toBeNull();
    expect(onlyKept({ ...on, by: second, kept: [] })).toBeNull();
    const forgot = recorded(9, { categories: ["invoices"] });
    const elsewhere = recorded(10, { retained: ["contact"] });
    const forgettings = [...on.forgettings, forgot, elsewhere];
    expect(onlyKept({ ...on, forgettings, by: second, kept: ["k"] })).toBe("k");
  });
});
