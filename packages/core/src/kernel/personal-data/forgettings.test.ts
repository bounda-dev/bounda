import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import { coverOf, type Forgetting, forgettingsAmong } from "./forgettings.ts";

const payload = (did: Partial<Record<"whole" | "categories" | "retained", unknown>>) =>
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

  it("takes one recorded before categories, or without a payload it can read, as forgetting every category", () => {
    expect(coverOf({ ...forgetting({}), payload: null }, "contact")).toBe("forgot");
    expect(coverOf(forgetting({ categories: undefined }), "contact")).toBe("forgot");
  });

  it("leaves a category alone when the forgetting only ended what an earlier one kept of it", () => {
    expect(coverOf(forgetting({}), "invoices")).toBeNull();
  });
});
