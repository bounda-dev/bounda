import { describe, expect, it } from "vitest";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerRestriction,
  ReadLandedForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowOf } from "./landing.ts";
import {
  eitherReads,
  landedSince,
  type ReconciledReads,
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

// A memory ledger read by landing, each read recorded.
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
  return { landed, reads };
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
  it("reads everything of a database without Bounda's tables", async () => {
    const { landed } = await ledgerWith([entry("e-1", "1970-01-01T00:00:00.000Z")]);
    const byLanding = await reconciledReadsOf({ ledger: landed, checkpoints: null });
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
  it("reads an entry a record of its hand application names where it reads, whatever the entry's own time", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const lost = entry("e-old", "2025-06-01T00:00:00.000Z");
    const record: ForgetLedgerEntry = {
      ...entry("r-1", at),
      appliedAgain: { eventId: lost.eventId, forgottenAt: lost.forgottenAt },
    };
    const { landed } = await ledgerWith([record]);
    const all = await reconciledReadsOf({ ledger: landed, checkpoints: null });
    expect(await all.reads(lost)).toBe(true);
    expect(await all.reads(entry("e-other", lost.forgottenAt))).toBe(false);
    const [{ landed: recorded } = { landed: 0 }] = await landed.readLanded({ limit: 1 });
    const past = await reconciledReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => (name === landedRowOf(7) ? recorded + 1 : 0) },
    });
    expect(await past.reads(lost)).toBe(false);
  });
});

describe("what the reconciliation reads of a change of restrictions", () => {
  it("reads no lift, nor announcement, the ledger never read committed, as a record a hand application left, stopped before its commit, that names none read committed: the reconciliation commits none", async () => {
    const change = (id: string, type: LedgerRestriction["type"]): ForgetLedgerEntry => ({
      ...entry(id, "2025-06-01T00:00:00.000Z"),
      restriction: { type, payload: {} } as LedgerRestriction,
    });
    const recordOf = ({ eventId, forgottenAt, ...applied }: ForgetLedgerEntry) => ({
      ...applied,
      eventId: `r-${eventId}`,
      forgottenAt: "2026-01-01T00:00:00.000Z",
      appliedAgain: { eventId, forgottenAt },
    });
    const lift = change("e-lift", PROCESSING_RESTRICTION_LIFTED_EVENT);
    const announced = change("e-announced", PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT);
    const restricted = change("e-restricted", PROCESSING_RESTRICTED_EVENT);
    const settled = change("e-settled", PROCESSING_RESTRICTION_LIFTED_EVENT);
    const intended = change("e-intended", PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT);
    const { landed } = await ledgerWith([
      ...[lift, announced, restricted, settled].map((each) => ({
        ...recordOf(each),
        committed: false as const,
      })),
      // Its application committed, which the ledger took once it had.
      recordOf(settled),
      { ...intended, committed: false },
    ]);
    const reads = await reconciledReadsOf({ ledger: landed, checkpoints: null });
    const read = async (each: ForgetLedgerEntry) => [each.eventId, await reads.reads(each)];
    expect(await Promise.all([lift, announced, restricted, settled, intended].map(read))).toEqual([
      ["e-lift", false],
      ["e-announced", false],
      ["e-restricted", true],
      ["e-settled", true],
      ["e-intended", false],
    ]);
  });

  it("reads a lift, or an announcement, an entry standing for it names read committed, though that entry is an intention: the reconciliation commits it from there", async () => {
    const change = (id: string, type: LedgerRestriction["type"]): ForgetLedgerEntry => ({
      ...entry(id, "2025-06-01T00:00:00.000Z"),
      restriction: { type, payload: {} } as LedgerRestriction,
    });
    const standingFor = (
      { eventId, forgottenAt, ...applied }: ForgetLedgerEntry,
      committed?: true,
    ): ForgetLedgerEntry => ({
      ...applied,
      eventId: `r-${eventId}`,
      forgottenAt: "2026-01-01T00:00:00.000Z",
      committed: false,
      appliedAgain: { eventId, forgottenAt, ...(committed === undefined ? {} : { committed }) },
    });
    const lift = change("e-lift", PROCESSING_RESTRICTION_LIFTED_EVENT);
    const announced = change("e-announced", PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT);
    const asked = change("e-asked", PROCESSING_RESTRICTION_LIFTED_EVENT);
    const { landed } = await ledgerWith([
      standingFor(lift, true),
      standingFor(announced, true),
      standingFor(asked),
    ]);
    const reads = await reconciledReadsOf({ ledger: landed, checkpoints: null });
    const read = async (each: ForgetLedgerEntry) => [each.eventId, await reads.reads(each)];
    expect(await Promise.all([lift, announced, asked].map(read))).toEqual([
      ["e-lift", true],
      ["e-announced", true],
      ["e-asked", false],
    ]);
  });
});

describe("what the reconciliation reads of a former store", () => {
  it("reads one past the row the database keeps of it", async () => {
    const { landed } = await ledgerWith([entry("e-1"), entry("e-2")]);
    const [first] = (await landed.readLanded({ limit: 1 })) ?? [];
    const rows = new Map([[landedRowOf(7), first?.landed ?? 0]]);
    const past = await reconciledReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => rows.get(name) ?? 0 },
      pageSize: 1,
    });
    // The cursor's own landing is read again.
    expect(await past.reads(entry("e-1"))).toBe(true);
    expect(await past.reads(entry("e-2"))).toBe(true);
    rows.set(landedRowOf(7), Number.MAX_SAFE_INTEGER);
    const none = await reconciledReadsOf({
      ledger: landed,
      checkpoints: { get: async (name) => rows.get(name) ?? 0 },
    });
    expect(await none.reads(entry("e-2"))).toBe(false);
  });

  it("reads an entry in either the ledger named or the former store", async () => {
    const of = (ids: readonly string[]): ReconciledReads => ({
      reads: async ({ eventId }) => ids.includes(eventId),
    });
    const either = eitherReads(of(["a"]), of(["b"]));
    expect(await either.reads(entry("a"))).toBe(true);
    expect(await either.reads(entry("b"))).toBe(true);
    expect(await either.reads(entry("c"))).toBe(false);
  });
});
