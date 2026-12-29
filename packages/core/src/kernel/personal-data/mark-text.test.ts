import { describe, expect, it } from "vitest";
import { spelled, spelledIn } from "./mark-text.ts";

describe("text kept in marks", () => {
  it.each(["", "a", '["customer.mailer","mailchimp"]', "señal 🔑 ключ", "x".repeat(1_000)])(
    "reads back as it was written: %s",
    (text) => {
      const values = spelled(text);
      expect(values.every((value) => Number.isSafeInteger(value) && value >= 0)).toBe(true);
      expect(spelledIn(values)).toBe(text);
    },
  );
});
