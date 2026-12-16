import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { createRecordingLogger } from "../test-support.ts";
import { blockedRowOf } from "./redaction-parts.ts";
import { waitsRowOf } from "./redaction-waits.ts";
import {
  isWithdrawal,
  refusalRowOf,
  tidyRedactionRows,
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

describe("tidyRedactionRows", () => {
  const EARLIER = "2026-02-28T00:00:00.000Z";
  const rowsOf = (entries: readonly (readonly [string, number])[]) => {
    const rows = new Map(entries);
    return {
      rows,
      checkpoints: {
        list: async () => [...rows].map(([subscriber, position]) => ({ subscriber, position })),
        remove: async (subscriber: string) => {
          rows.delete(subscriber);
        },
      },
    };
  };
  const formersOf =
    (...ledgers: Pick<ForgetLedger, "read">[]) =>
    async () => ({ ledgers: ledgers.map((ledger) => ({ ledger })), failure: null });
  const { logger, entries: logged } = createRecordingLogger("omit");

  it("removes the rows whose intention no ledger the database reads holds, in force or former, and keeps the rest", async () => {
    const { rows, checkpoints } = rowsOf([
      [refusalRowOf("1"), Date.parse(AT)],
      [refusalRowOf("2"), Date.parse(AT)],
      [refusalRowOf("3"), Date.parse(AT)],
      [refusalRowOf("4"), Number.MAX_VALUE],
      ["forget-ledger:landed", 4],
    ]);
    // After an entry of an earlier time; past more than a page of entries at its time; and one of
    // another time under the third's id.
    const inForce = counted(
      await ledgerWith([intention("e", { forgottenAt: EARLIER }), intention("0"), intention("1")]),
    );
    const former = counted(
      await ledgerWith([
        ...Array.from({ length: 20 }, (_, index) => intention(`1${index}`)),
        intention("2"),
        intention("3", { forgottenAt: WITHDRAWN_AT }),
      ]),
    );

    expect(
      await tidyRedactionRows({
        checkpoints,
        inForce: inForce.ledger,
        formers: formersOf(former.ledger),
        logger,
      }),
    ).toBe(1);
    expect([...rows.keys()]).toEqual([
      refusalRowOf("1"),
      refusalRowOf("2"),
      refusalRowOf("4"),
      "forget-ledger:landed",
    ]);
    // A page each for the first and the second, two in the former for the second, the third's
    // first, and a short page for the rest.
    expect([inForce.reads.pages, former.reads.pages]).toEqual([3, 4]);

    expect(
      await tidyRedactionRows({
        checkpoints,
        inForce: null,
        formers: formersOf(former.ledger),
        logger,
      }),
    ).toBe(1);
    expect([...rows.keys()]).toEqual([
      refusalRowOf("2"),
      refusalRowOf("4"),
      "forget-ledger:landed",
    ]);
    expect(
      await tidyRedactionRows({ checkpoints, inForce: inForce.ledger, formers: undefined, logger }),
    ).toBe(1);
    expect([...rows.keys()]).toEqual([refusalRowOf("4"), "forget-ledger:landed"]);
  });

  it("finds an intention past the ids of its time a ledger orders before it by code point", async () => {
    // U+FF01 comes before U+1F600 by code point, after it by UTF-16 code unit.
    const { rows, checkpoints } = rowsOf([[refusalRowOf("\u{1F600}"), Date.parse(AT)]]);
    const inForce = await ledgerWith([intention("！"), intention("\u{1F600}")]);
    expect(await tidyRedactionRows({ checkpoints, inForce, formers: undefined, logger })).toBe(0);
    expect([...rows.keys()]).toEqual([refusalRowOf("\u{1F600}")]);
  });

  it("removes the rows of a redaction applied in part and of one that waits, by the intention they name, and keeps any other", async () => {
    const waiting = (eventId: string) => waitsRowOf({ eventId, forgottenAt: AT }, "e-1");
    const { rows, checkpoints } = rowsOf([
      [blockedRowOf("1"), Date.parse(AT)],
      [blockedRowOf("2"), Date.parse(AT)],
      [waiting("1"), 7],
      [waiting("2"), 7],
      ["redaction-waits:not named", 7],
      ["redaction-waits:[1,2,3]", 7],
    ]);
    const inForce = await ledgerWith([intention("1")]);

    expect(await tidyRedactionRows({ checkpoints, inForce, formers: undefined, logger })).toBe(2);
    expect([...rows.keys()]).toEqual([
      blockedRowOf("1"),
      waiting("1"),
      "redaction-waits:not named",
      "redaction-waits:[1,2,3]",
    ]);
  });

  it("keeps every row while a former store cannot be opened, or a ledger cannot be read, and says so for the latter", async () => {
    const { rows, checkpoints } = rowsOf([[refusalRowOf("1"), Date.parse(AT)]]);
    const failing = async () => ({ ledgers: [], failure: { error: new Error("down") } });

    expect(await tidyRedactionRows({ checkpoints, inForce: null, formers: failing, logger })).toBe(
      0,
    );
    expect(rows.size).toBe(1);
    expect(logged).toEqual([]);
    const unreadable = { read: () => Promise.reject(new Error("ledger down")) };
    expect(
      await tidyRedactionRows({ checkpoints, inForce: unreadable, formers: undefined, logger }),
    ).toBe(0);
    expect(rows.size).toBe(1);
    expect(logged).toEqual([
      {
        level: "error",
        message: "rows of redactions could not be tidied",
        fields: expect.objectContaining({ errorName: "Error" }),
      },
    ]);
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
