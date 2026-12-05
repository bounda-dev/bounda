import { describe, expect, it } from "vitest";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import {
  isWithdrawal,
  withdrawalOf,
  withdrawn,
  withdrawnAmong,
  withoutWithdrawalIds,
} from "./redaction-withdrawal.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const AT = "2026-03-01T00:00:00.000Z";
// A millisecond after AT, where the withdrawal of an intention at AT is.
const WITHDRAWN_AT = "2026-03-01T00:00:00.001Z";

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

describe("withdrawalOf", () => {
  it("withdraws an intention a millisecond after it, so nothing that lets entries go by their time lets the withdrawal go first", () => {
    expect(withdrawalOf(intention("1"))).toEqual({
      personId: "ana",
      categories: null,
      eventId: "1:refused",
      forgottenAt: WITHDRAWN_AT,
      reason: "requested",
      redaction: { events: [] },
    });
  });
});

describe("withdrawn", () => {
  it("finds the withdrawal past every entry the ledger orders between, a page at a time", async () => {
    // Ids that sort between the intention's and its withdrawal's at its time, as sequential ones do.
    const between = Array.from({ length: 40 }, (_, index) =>
      intention(`1${index}`, { forgottenAt: WITHDRAWN_AT }),
    );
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
      // Under the id of a withdrawal: at a later time, at the intention's own, of another person,
      // or naming events.
      { ...withdrawalOf(intention("2")), forgottenAt: "2026-03-02T00:00:00.000Z" },
      intention("3"),
      { ...withdrawalOf(intention("3")), personId: "bo" },
      intention("4"),
      { ...withdrawalOf(intention("4")), redaction: REDACTION },
      intention("6"),
      { ...withdrawalOf(intention("6")), forgottenAt: AT },
    ]);

    expect(await withdrawn(ledger, without(intention("1"), "committed"))).toBe(false);
    expect(await withdrawn(ledger, without(intention("1"), "redaction"))).toBe(false);
    expect(await withdrawn(ledger, withdrawal)).toBe(false);
    expect(await withdrawn(ledger, intention("1", { forgottenAt: "no time" }))).toBe(false);
    for (const id of ["2", "3", "4", "5", "6"]) {
      expect(await withdrawn(ledger, intention(id))).toBe(false);
    }
  });
});

describe("isWithdrawal", () => {
  it("tells a redaction of no event under an id that ends as a withdrawal's, and nothing else", () => {
    expect(isWithdrawal(withdrawalOf(intention("1")))).toBe(true);
    expect(isWithdrawal(intention("1"))).toBe(false);
    expect(isWithdrawal(intention("1:refused"))).toBe(false);
    expect(isWithdrawal(without(intention("1"), "redaction"))).toBe(false);
    expect(isWithdrawal({ ...withdrawalOf(intention("1")), eventId: "1" })).toBe(false);
    expect(isWithdrawal({ ...withdrawalOf(intention("1")), eventId: "1:refused:x" })).toBe(false);
    expect(isWithdrawal(without(withdrawalOf(intention("1")), "redaction"))).toBe(false);
  });
});

describe("withdrawnAmong", () => {
  it("tells an intention whose withdrawal the list holds, of its person and at its time", () => {
    const withdrawal = { ...withdrawalOf(intention("1")), committed: false as const };
    const listed = withdrawnAmong([
      intention("1"),
      withdrawal,
      { ...withdrawalOf(intention("2")), personId: "bo" },
      { ...withdrawalOf(intention("3")), forgottenAt: "2026-03-02T00:00:00.000Z" },
      { ...withdrawalOf(intention("4")), redaction: REDACTION },
      { ...withdrawalOf(intention("6")), forgottenAt: AT },
    ]);

    expect(listed(intention("1"))).toBe(true);
    expect(listed(without(intention("1"), "committed"))).toBe(false);
    expect(listed(without(intention("1"), "redaction"))).toBe(false);
    expect(listed(withdrawal)).toBe(false);
    expect(listed(intention("1", { forgottenAt: "no time" }))).toBe(false);
    for (const id of ["2", "3", "4", "5", "6"]) expect(listed(intention(id))).toBe(false);
  });
});

describe("withoutWithdrawalIds", () => {
  it("hands out the ids it is given, and refuses one that ends as a withdrawal's", () => {
    const given = ["1", "2:refused-not", "3:refused"];
    const ids = withoutWithdrawalIds({ next: () => given.shift() ?? "" });

    expect(ids.next()).toBe("1");
    expect(ids.next()).toBe("2:refused-not");
    expect(() => ids.next()).toThrow(ConfigurationError);
  });
});
