import { describe, expect, it } from "vitest";
import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import { categoriesNamedBy, categoriesOfEntry } from "./named-categories.ts";

describe("categoriesNamedBy", () => {
  it("names every category a runtime event's payload names, each once, in code point order", () => {
    expect(
      categoriesNamedBy({
        categories: ["profile", "Contact"],
        retained: ["invoices"],
        expired: ["marketing"],
        restrictions: [
          { ground: "accuracy-contested", categories: ["profile", "loyalty"] },
          { ground: "accuracy-contested", categories: null },
        ],
        recipients: [
          {
            port: "crm",
            implementation: "mailchimp",
            categories: ["contact"],
            retained: ["billing"],
          },
          { port: "mailer", implementation: "mailchimp", categories: ["contact"] },
        ],
      }),
    ).toEqual(["Contact", "billing", "contact", "invoices", "loyalty", "marketing", "profile"]);
  });

  it("names the category of each restriction a lift or its announcement names, though the change's own categories are null", () => {
    expect(
      categoriesNamedBy({
        grounds: ["legal-claims", "objection-pending"],
        categories: null,
        lifts: [
          { by: "r-1", ground: "objection-pending", category: "marketing" },
          { by: "r-2", ground: "legal-claims", category: null },
          { by: "r-3", ground: "legal-claims", category: "marketing" },
        ],
        callsOff: ["a-1"],
        replaces: ["a-2"],
      }),
    ).toEqual(["marketing"]);
  });

  it("names none where a payload names none, or names them in no list", () => {
    for (const payload of [
      undefined,
      null,
      "profile",
      ["profile"],
      {},
      { categories: null, restrictions: [{ categories: null }], recipients: null },
      { categories: "profile", retained: [1, null], restrictions: ["profile"], recipients: [3] },
      { lifts: null, callsOff: ["profile"], replaces: ["profile"] },
      { lifts: [{ category: null }, { category: ["profile"] }, { category: 3 }, "profile", null] },
    ]) {
      expect(categoriesNamedBy(payload)).toEqual([]);
    }
  });
});

describe("categoriesOfEntry", () => {
  const entry = {
    personId: "c-1",
    categories: null,
    eventId: "e-1",
    forgottenAt: "2026-03-01T00:00:00.000Z",
    reason: "requested",
  } as const;

  it("names those an entry forgets, those its restriction names and its disclosure's, each once", () => {
    expect(
      categoriesOfEntry({
        ...entry,
        categories: ["profile", "contact"],
        restriction: {
          type: PROCESSING_RESTRICTED_EVENT,
          payload: {
            personId: "c-1",
            ground: "accuracy-contested",
            categories: ["profile"],
            callsOff: [],
            restrictions: [
              {
                ground: "accuracy-contested",
                categories: ["marketing"],
                since: "2026-03-01T00:00:00.000Z",
              },
            ],
          },
        },
        disclosure: {
          port: "crm",
          implementation: "acme",
          recipient: "Acme",
          laws: { gdpr: { kind: "processor", transfer: null } },
          country: "ES",
          category: "billing",
        },
      }),
    ).toEqual(["billing", "contact", "marketing", "profile"]);
  });

  it("names the category of each restriction a lift's entry lifts", () => {
    expect(
      categoriesOfEntry({
        ...entry,
        restriction: {
          type: PROCESSING_RESTRICTION_LIFTED_EVENT,
          payload: {
            personId: "c-1",
            grounds: ["objection-pending"],
            categories: null,
            lifts: [{ by: "r-1", ground: "objection-pending", category: "marketing" }],
            restrictions: [],
          },
        },
      }),
    ).toEqual(["marketing"]);
  });

  it("names none for an entry that forgets the whole person and records nothing else", () => {
    expect(categoriesOfEntry(entry)).toEqual([]);
  });
});
