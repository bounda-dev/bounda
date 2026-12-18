import type { PersonalDataChangePreview } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { formatPersonalDataChange, formatPreview } from "./declaration-output.ts";

const preview = (
  counts: Partial<Pick<PersonalDataChangePreview, "persons" | "restricted" | "recipients">>,
): PersonalDataChangePreview => ({
  category: "invoices",
  acceptedAt: "2026-03-01T00:00:00.000Z",
  retention: { accepted: "6y", declared: "30d" },
  erasedBy: [],
  moved: null,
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
