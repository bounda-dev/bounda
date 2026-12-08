import { describe, expect, it } from "vitest";
import { forgetLedgerCarryAge } from "./ledger-carry.ts";

describe("forgetLedgerCarryAge", () => {
  it("is half of keepFor while reconcileEvery is at most the other half", () => {
    expect(forgetLedgerCarryAge({ keepForMs: 120_000, reconcileEveryMs: 60_000 })).toBe(60_000);
    expect(forgetLedgerCarryAge({ keepForMs: 120_000, reconcileEveryMs: 10_000 })).toBe(60_000);
  });

  it("is keepFor less reconcileEvery once that comes sooner, so the round after still finds the entry", () => {
    expect(forgetLedgerCarryAge({ keepForMs: 480_000, reconcileEveryMs: 300_000 })).toBe(180_000);
  });
});
