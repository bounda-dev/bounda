import { describe, expect, it } from "vitest";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowOf } from "./landing.ts";
import {
  eitherReads,
  formerReadsOf,
  holds,
  landedSince,
  type ReconciledReads,
  readsByTime,
  reconciledReadsOf,
} from "./reconciled-reads.ts";
import { FORGET_LEDGER_CURSOR } from "./reconciliation.ts";

const entry = (eventId: string, forgottenAt = "2026-01-01T00:00:00.000Z"): ForgetLedgerEntry => ({
  personId: `p-${eventId}`,
  categories: null,
  eventId,
  forgottenAt,
  reason: "requested",
});

// A memory ledger read by landing, each read recorded; a time ledger without `readLanded`.
const ledgerWith = async (entries: readonly ForgetLedgerEntry[]) => {
  const inner = createMemoryForgetLedgers().ledgerOf("acme");
  for (const each of entries) await inner.append([each]);
  // The store's mark, which tells the database's row of it.
  await inner.raiseMark(FORGET_LEDGER_STORE_MARK, {
    value: 7,
    raisedAt: "2026-01-01T00:00:00.000Z",
  });
  const reads: ReadLandedForgetLedgerArgs[] = [];
  const readLanded = inner.readLanded as NonNullable<ForgetLedger["readLanded"]>;
  const landed = {
    ...inner,
    readLanded: (args: ReadLandedForgetLedgerArgs) => {
      reads.push(args);
      return readLanded.call(inner, args);
    },
  };
  const { readLanded: _, ...byTime } = inner;
  return { landed, byTime, reads };
};

describe("the pages of a ledger by landing", () => {
  it("reads past each page's last landing, once more after a full one, and stops at a short page", async () => {
    // Event ids that do not follow the landing order.
    const { landed, reads } = await ledgerWith([entry("d"), entry("c"), entry("b"), entry("a")]);
    const pages: string[][] = [];
    for await (const page of landedSince(landed, undefined, 2)) {
      pages.push(page.map(({ eventId }) => eventId));
    }
    expect(pages).toEqual([["d", "c"], ["b", "a"], []]);
    const all = await landed.readLanded({ limit: 10 });
    expect(reads.slice(0, 3)).toEqual([
      { limit: 2 },
      { after: { landed: all[1]?.landed, eventId: "c" }, limit: 2 },
      { after: { landed: all[3]?.landed, eventId: "a" }, limit: 2 },
    ]);
    const short: string[][] = [];
    for await (const page of landedSince(landed, all[0], 4)) {
      short.push(page.map(({ eventId }) => eventId));
    }
    expect(short).toEqual([["c", "b", "a"]]);
    // Pages of three, each past its own last entry.
    const { landed: six } = await ledgerWith(["f", "e", "d", "c", "b", "a"].map((id) => entry(id)));
    const threes: string[][] = [];
    for await (const page of landedSince(six, undefined, 3)) {
      threes.push(page.map(({ eventId }) => eventId));
    }
    expect(threes).toEqual([["f", "e", "d"], ["c", "b", "a"], []]);
  });
});

describe("what the reconciliation of a database reads", () => {
  it("reads by time, from its cursor less what it reads again, the entries the ledger holds at their time, whatever their id", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const { byTime } = await ledgerWith([entry("A-upper", at), entry("e-lower", at)]);
    const reads = readsByTime(byTime, at, 1);
    expect(reads.before).toBe(at);
    expect(await reads.reads(entry("A-upper", at))).toBe(true);
    expect(await reads.reads(entry("e-lower", at))).toBe(true);
    expect(await reads.reads(entry("e-other", at))).toBe(false);
    expect(await reads.reads(entry("A-upper", "2025-12-31T23:59:59.999Z"))).toBe(false);
    // Held only at another time, the entry is not there.
    expect(await holds(byTime, entry("e-lower", "2025-12-31T23:59:59.999Z"))).toBe(false);
  });

  it("reads everything of a database without Bounda's tables, by time or by landing", async () => {
    const { landed, byTime } = await ledgerWith([entry("e-1", "1970-01-01T00:00:00.000Z")]);
    const timed = await reconciledReadsOf({ ledger: byTime, checkpoints: null });
    expect(timed.before).toBe(new Date(-15 * 60_000).toISOString());
    expect(await timed.reads(entry("e-1", "1970-01-01T00:00:00.000Z"))).toBe(true);
    const byLanding = await reconciledReadsOf({ ledger: landed, checkpoints: null });
    expect(byLanding.before).toBeUndefined();
    expect(await byLanding.reads(entry("e-1"))).toBe(true);
  });

  it("walks what landed since the cursor a page at a time for each entry asked, holding nothing more, and stops at the page that holds it", async () => {
    const { landed, reads } = await ledgerWith(["a", "b", "c", "d", "e"].map((id) => entry(id)));
    const asked = await reconciledReadsOf({ ledger: landed, checkpoints: null, pageSize: 2 });
    // Nothing read before an entry is asked.
    expect(reads).toEqual([]);
    expect(await asked.reads(entry("c"))).toBe(true);
    expect(reads.map(({ limit }) => limit)).toEqual([2, 2]);
    reads.length = 0;
    expect(await asked.reads(entry("z"))).toBe(false);
    // Every page, two entries at most each, up to the short one.
    expect(reads.map(({ limit }) => limit)).toEqual([2, 2, 2]);
  });

  it("reads by landing what landed since the database's landed cursor, whatever its time, and nothing by its time cursor", async () => {
    const { landed } = await ledgerWith([entry("read", "2026-02-01T00:00:00.000Z")]);
    const [first] = await landed.readLanded({ limit: 1 });
    await landed.append([entry("late", "2026-01-01T00:00:00.000Z")]);
    const checkpoints = {
      get: async (name: string) =>
        name === landedRowOf(7)
          ? (first?.landed ?? 0) + 1
          : name === FORGET_LEDGER_CURSOR
            ? Date.parse("2027-01-01T00:00:00.000Z")
            : 0,
    };
    const reads = await reconciledReadsOf({ ledger: landed, checkpoints });
    expect(await reads.reads(entry("late"))).toBe(true);
    expect(await reads.reads(entry("read"))).toBe(false);
  });
  it("reads an entry a record of its hand application names where it reads, by time or by landing, whatever the entry's own time", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const lost = entry("e-old", "2025-06-01T00:00:00.000Z");
    const record: ForgetLedgerEntry = {
      ...entry("r-1", at),
      appliedAgain: { eventId: lost.eventId, forgottenAt: lost.forgottenAt },
    };
    const { landed, byTime } = await ledgerWith([record]);
    const timed = readsByTime(byTime, at, 1);
    expect(await timed.reads(lost)).toBe(true);
    expect(await timed.reads(entry("e-other", lost.forgottenAt))).toBe(false);
    // A record before where it reads tells it nothing.
    expect(await readsByTime(byTime, "2026-01-01T00:00:00.001Z", 1).reads(lost)).toBe(false);
    expect(await (await reconciledReadsOf({ ledger: landed, checkpoints: null })).reads(lost)).toBe(
      true,
    );
    const [{ landed: recorded } = { landed: 0 }] = await landed.readLanded({ limit: 1 });
    const past = await reconciledReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => (name === landedRowOf(7) ? recorded + 1 : 0) },
    });
    expect(await past.reads(lost)).toBe(false);
  });
});

describe("what the reconciliation reads of a former store", () => {
  it("reads one without readLanded whole, and one with it past the row the database keeps of it", async () => {
    const { landed, byTime } = await ledgerWith([entry("e-1"), entry("e-2")]);
    const whole = await formerReadsOf({ ledger: byTime, checkpoints: null });
    expect(await whole.reads(entry("anything"))).toBe(true);
    expect(whole.before).toBeUndefined();
    const [first] = (await landed.readLanded({ limit: 1 })) ?? [];
    const rows = new Map([[landedRowOf(7), first?.landed ?? 0]]);
    const past = await formerReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => rows.get(name) ?? 0 },
      pageSize: 1,
    });
    // The cursor's own landing is read again.
    expect(await past.reads(entry("e-1"))).toBe(true);
    expect(await past.reads(entry("e-2"))).toBe(true);
    rows.set(landedRowOf(7), Number.MAX_SAFE_INTEGER);
    const none = await formerReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => rows.get(name) ?? 0 },
    });
    expect(await none.reads(entry("e-2"))).toBe(false);
  });

  it("reads an entry in either the ledger named or the former store, before as the named says", async () => {
    const of = (ids: readonly string[], before?: string): ReconciledReads => ({
      reads: async ({ eventId }) => ids.includes(eventId),
      before,
    });
    const either = eitherReads(of(["a"], "2026-01-01T00:00:00.000Z"), of(["b"]));
    expect(await either.reads(entry("a"))).toBe(true);
    expect(await either.reads(entry("b"))).toBe(true);
    expect(await either.reads(entry("c"))).toBe(false);
    expect(either.before).toBe("2026-01-01T00:00:00.000Z");
  });
});
