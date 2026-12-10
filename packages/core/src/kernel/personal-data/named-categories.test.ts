import { describe, expect, it } from "vitest";
import { PROCESSING_RESTRICTED_EVENT } from "../../modules/bounda-events.ts";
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
          { port: "crm", categories: ["contact"], retained: ["billing"] },
          { port: "mailer", categories: ["contact"] },
        ],
      }),
    ).toEqual(["Contact", "billing", "contact", "invoices", "loyalty", "marketing", "profile"]);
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
          recipient: "Acme",
          kind: "processor",
          country: "ES",
          transfer: null,
          category: "billing",
        },
      }),
    ).toEqual(["billing", "contact", "marketing", "profile"]);
  });

  it("names none for an entry that forgets the whole person and records nothing else", () => {
    expect(categoriesOfEntry(entry)).toEqual([]);
  });
});
