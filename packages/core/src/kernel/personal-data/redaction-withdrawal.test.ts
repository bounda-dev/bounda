import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import {
  isWithdrawal,
  refusalRowOf,
  tidyRefusalRows,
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

// The ledger, counting the pages read of it.
const counted = (ledger: Pick<ForgetLedger, "read">) => {
  const reads = { pages: 0 };
  return {
    reads,
    ledger: {
      read: (args: Parameters<ForgetLedger["read"]>[0]) => {
        reads.pages += 1;
        return ledger.read(args);
      },
    },
  };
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

    const { reads, ledger: reading } = counted(ledger);
    expect(await withdrawn(reading, intention("1"))).toBe(true);
    // The 40 between and the withdrawal, a page of 16 at a time.
    expect(reads.pages).toBe(3);
    expect(await withdrawn(ledger, intention("10"))).toBe(false);
  });

  it("reads no further than the first entry past where the withdrawal would be, or a page shorter than asked", async () => {
    // Ids that sort after the withdrawal's at its time, more than a page of them.
    const after = Array.from({ length: 20 }, (_, index) =>
      intention(`1;${index}`, { forgottenAt: WITHDRAWN_AT }),
    );
    const past = counted(await ledgerWith([intention("1"), ...after]));
    expect(await withdrawn(past.ledger, intention("1"))).toBe(false);
    expect(past.reads.pages).toBe(1);

    const short = counted(
      await ledgerWith([intention("1"), intention("10", { forgottenAt: WITHDRAWN_AT })]),
    );
    expect(await withdrawn(short.ledger, intention("1"))).toBe(false);
    expect(short.reads.pages).toBe(1);

    const alone = counted(await ledgerWith([intention("1")]));
    expect(await withdrawn(alone.ledger, intention("1"))).toBe(false);
    expect(alone.reads.pages).toBe(1);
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
      // Past an entry of a later time whose id sorts before it, at a later time still.
      intention("7"),
      intention("0", { forgottenAt: "2026-03-02T00:00:00.000Z" }),
      { ...withdrawalOf(intention("7")), forgottenAt: "2026-03-03T00:00:00.000Z" },
    ]);

    expect(await withdrawn(ledger, without(intention("1"), "committed"))).toBe(false);
    expect(await withdrawn(ledger, without(intention("1"), "redaction"))).toBe(false);
    expect(await withdrawn(ledger, withdrawal)).toBe(false);
    expect(await withdrawn(ledger, intention("1", { forgottenAt: "no time" }))).toBe(false);
    for (const id of ["2", "3", "4", "5", "6", "7"]) {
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

describe("tidyRefusalRows", () => {
  it("removes the rows whose intention no ledger the database reads holds, and keeps every one while one cannot be read", async () => {
    const rows = new Map<string, number>([
      [refusalRowOf("1"), Date.parse(AT)],
      [refusalRowOf("2"), Date.parse(AT)],
      [refusalRowOf("3"), Date.parse(AT)],
      ["forget-ledger:landed", 4],
    ]);
    const checkpoints = {
      list: async () => [...rows].map(([subscriber, position]) => ({ subscriber, position })),
      remove: async (subscriber: string) => {
        rows.delete(subscriber);
      },
    };
    const inForce = await ledgerWith([intention("0"), intention("1")]);
    // Past more than a page of entries at its time, and one of another time under the third's id.
    const former = await ledgerWith([
      ...Array.from({ length: 20 }, (_, index) => intention(`1${index}`)),
      intention("2"),
      intention("3", { forgottenAt: WITHDRAWN_AT }),
    ]);

    expect(await tidyRefusalRows({ checkpoints, ledgers: null })).toBe(0);
    expect(rows.size).toBe(4);
    expect(await tidyRefusalRows({ checkpoints, ledgers: [inForce, former] })).toBe(1);
    expect([...rows.keys()]).toEqual([
      refusalRowOf("1"),
      refusalRowOf("2"),
      "forget-ledger:landed",
    ]);
    expect(await tidyRefusalRows({ checkpoints, ledgers: [inForce] })).toBe(1);
    expect([...rows.keys()]).toEqual([refusalRowOf("1"), "forget-ledger:landed"]);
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
