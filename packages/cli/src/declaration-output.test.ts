import type { PersonalDataChangePreview } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { formatPreview } from "./declaration-output.ts";

const preview = (
  counts: Partial<Pick<PersonalDataChangePreview, "persons" | "restricted" | "recipients">>,
): PersonalDataChangePreview => ({
  category: "invoices",
  acceptedAt: "2026-03-01T00:00:00.000Z",
  retention: { accepted: "6y", declared: "30d" },
  erasedBy: [],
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
          { port: "customer.billing", persons: 12 },
          { port: "customer.crm", persons: 3 },
        ],
      },
      "once accepted, destroys the data of 12 persons now, telling customer.billing of 12, customer.crm of 3; that of 2 restricted persons once their restriction is lifted",
    ],
  ])("says of %j what accepting it destroys", (counts, text) => {
    expect(formatPreview(preview(counts))).toBe(text);
  });
});
