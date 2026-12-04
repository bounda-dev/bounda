import { describe, expect, it } from "vitest";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { isWithdrawal, withdrawalOf, withdrawn } from "./redaction-withdrawal.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const AT = "2026-03-01T00:00:00.000Z";

const REDACTION = {
  events: [
    {
      id: "e-1",
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "CustomerRegistered",
      fields: ["email"],
    },
  ],
};

const intention = (eventId: string, extra: Partial<ForgetLedgerEntry> = {}): ForgetLedgerEntry => ({
  personId: "ana",
  categories: null,
  eventId,
  forgottenAt: AT,
  reason: "requested",
  redaction: REDACTION,
  committed: false,
  ...extra,
});

// The entry without `key`, as one written without it.
const without = (entry: ForgetLedgerEntry, key: "committed" | "redaction"): ForgetLedgerEntry => {
  const { [key]: _, ...rest } = entry;
  return rest;
};

const ledgerWith = async (entries: readonly ForgetLedgerEntry[]) => {
  const ledger = await memory().createForgetLedger({ tenant: DEFAULT_TENANT });
  await ledger.append(entries);
  return ledger;
};

describe("withdrawn", () => {
  it("finds the withdrawal past every entry the ledger orders between, a page at a time", async () => {
    // Ids that sort between the intention's and its withdrawal's, as sequential ones do.
    const between = Array.from({ length: 40 }, (_, index) => intention(`1${index}`));
    const ledger = await ledgerWith([
      intention("1"),
      ...between,
      { ...withdrawalOf(intention("1")), committed: false },
    ]);

    expect(await withdrawn(ledger, intention("1"))).toBe(true);
    expect(await withdrawn(ledger, intention("10"))).toBe(false);
  });

  it("finds none for an entry that is not a redaction's intention, or a withdrawal another tells", async () => {
    const withdrawal = { ...withdrawalOf(intention("1")), committed: false as const };
    const ledger = await ledgerWith([
      intention("1"),
      withdrawal,
      intention("2"),
      // Under the id of a withdrawal: at a later time, of another person, or naming events.
      { ...withdrawalOf(intention("2")), forgottenAt: "2026-03-02T00:00:00.000Z" },
      intention("3"),
      { ...withdrawalOf(intention("3")), personId: "bo" },
      intention("4"),
      { ...withdrawalOf(intention("4")), redaction: REDACTION },
    ]);

    expect(await withdrawn(ledger, without(intention("1"), "committed"))).toBe(false);
    expect(await withdrawn(ledger, without(intention("1"), "redaction"))).toBe(false);
    expect(await withdrawn(ledger, withdrawal)).toBe(false);
    for (const id of ["2", "3", "4", "5"]) {
      expect(await withdrawn(ledger, intention(id))).toBe(false);
    }
  });
});

describe("isWithdrawal", () => {
  it("tells a redaction of no event, and nothing else", () => {
    expect(isWithdrawal(withdrawalOf(intention("1")))).toBe(true);
    expect(isWithdrawal(intention("1"))).toBe(false);
    expect(isWithdrawal(without(intention("1"), "redaction"))).toBe(false);
  });
});
