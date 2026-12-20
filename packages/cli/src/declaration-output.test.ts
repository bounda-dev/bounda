import type { PersonalDataChangePreview } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import {
  formatPersonalDataChange,
  formatPersonalDataChanges,
  formatPreview,
} from "./declaration-output.ts";

const preview = (
  counts: Partial<Pick<PersonalDataChangePreview, "persons" | "restricted" | "recipients">>,
): PersonalDataChangePreview => ({
  category: "invoices",
  acceptedAt: "2026-03-01T00:00:00.000Z",
  retention: { accepted: "6y", declared: "30d" },
  erasedBy: [],
  moved: null,
  laws: [],
  persons: 0,
  restricted: 0,
  recipients: [],
  ...counts,
});

describe("formatPreview", () => {
  it.each([
    [{}, "once accepted, destroys no one's data now"],
    [{ persons: 1 }, "once accepted, destroys the data of 1 person now"],
    [
      { restricted: 1 },
      "once accepted, destroys no one's data now; that of 1 restricted person once their restriction is lifted",
    ],
    [
      {
        persons: 12,
        restricted: 2,
        recipients: [
          { port: "customer.billing", implementation: "brevo", persons: 12 },
          { port: "customer.billing", implementation: "mailchimp", persons: 3 },
        ],
      },
      "once accepted, destroys the data of 12 persons now, telling customer.billing.brevo of 12, customer.billing.mailchimp of 3; that of 2 restricted persons once their restriction is lifted",
    ],
  ])("says of %j what accepting it destroys", (counts, text) => {
    expect(formatPreview(preview(counts))).toBe(text);
  });
});

describe("formatPersonalDataChange", () => {
  it("names the fields moved to the category and the one they come from", () => {
    expect(
      formatPersonalDataChange({
        ...preview({}),
        category: "contact",
        erasedBy: ["requested"],
        moved: { from: "invoices", fields: ["customer.Ordered.address", "customer.Paid.iban"] },
      }),
    ).toBe(
      "contact  takes customer.Ordered.address, customer.Paid.iban from invoices: kept 30d instead of 6y, no longer kept past a forgetting on request (in force since 2026-03-01T00:00:00.000Z)",
    );
  });
});

describe("formatPersonalDataChanges", () => {
  const IN_FORCE = "(in force since 2026-03-01T00:00:00.000Z)";
  const NO_ONE = "once accepted, destroys no one's data now";

  it("lists each change and, once counted, what accepting it destroys under it", () => {
    const { persons: _, restricted: __, recipients: ___, ...listed } = preview({});
    expect(
      formatPersonalDataChanges([preview({ persons: 1 }), { ...listed, category: "contact" }]),
    ).toEqual([
      `invoices  kept 30d instead of 6y ${IN_FORCE}`,
      "  once accepted, destroys the data of 1 person now",
      `contact  kept 30d instead of 6y ${IN_FORCE}`,
    ]);
    expect(formatPersonalDataChanges([])).toEqual([]);
  });

  it("lists first, under each law the database has not accepted, what that law does not let the app keep", () => {
    const ended = { retention: null, erasedBy: ["requested"] } as const;
    expect(
      formatPersonalDataChanges([
        preview({}),
        { ...preview({}), ...ended, category: "records", laws: ["gdpr"] },
        { ...preview({}), ...ended, category: "claims", laws: ["other" as "gdpr", "gdpr"] },
      ]),
    ).toEqual([
      "+ gdpr",
      "  kept data that gdpr does not let you keep",
      `    records  no longer kept past a forgetting on request ${IN_FORCE}`,
      `      ${NO_ONE}`,
      `    claims  no longer kept past a forgetting on request ${IN_FORCE}`,
      `      ${NO_ONE}`,
      "+ other",
      "  kept data that other does not let you keep",
      `    claims  no longer kept past a forgetting on request ${IN_FORCE}`,
      `      ${NO_ONE}`,
      `invoices  kept 30d instead of 6y ${IN_FORCE}`,
      `  ${NO_ONE}`,
    ]);
  });
});
