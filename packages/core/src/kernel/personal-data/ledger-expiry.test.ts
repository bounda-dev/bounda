import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import type { RecordAccessArgs } from "./access.ts";
import { expiringLedger, expiryOf } from "./ledger-expiry.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");
const DAY = 86_400_000;

const entry = (eventId: string, daysAgo: number): ForgetLedgerEntry => ({
  personId: "c-1",
  categories: null,
  eventId,
  forgottenAt: new Date(NOW.getTime() - daysAgo * DAY).toISOString(),
  reason: "requested",
});

describe("expiryOf", () => {
  it("counts the expirations, and the first and the last of them", () => {
    expect(expiryOf([3_000, 1_000, 2_000])).toEqual({
      entries: 3,
      expiresFrom: new Date(1_000).toISOString(),
      expiresUntil: new Date(3_000).toISOString(),
    });
    expect(expiryOf([])).toEqual({ entries: 0, expiresFrom: null, expiresUntil: null });
  });
});

describe("a ledger that erases its entries on its own", () => {
  const recording = () => {
    const records: RecordAccessArgs<"expireForgetLedger">[] = [];
    const hook = { fails: false };
    return {
      records,
      hook,
      recordAccess: async (args: unknown) => {
        if (hook.fails) throw new Error("sink down");
        records.push(args as RecordAccessArgs<"expireForgetLedger">);
      },
    };
  };

  it("records each append once it landed, with when what it wrote goes, and what is already past keepFor nowhere", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const { records, recordAccess } = recording();
    const ledger = expiringLedger({
      ledger: inner,
      keepForMs: 2 * DAY,
      clock: createFixedClock(NOW),
      recordAccess,
    });
    await ledger.append([entry("e-1", 1), entry("e-2", 0), entry("e-3", 2)]);
    await ledger.append([entry("e-4", 3)]);
    expect(records).toEqual([
      {
        operation: "expireForgetLedger",
        detail: {
          entries: 2,
          expiresFrom: new Date(NOW.getTime() + DAY).toISOString(),
          expiresUntil: new Date(NOW.getTime() + 2 * DAY).toISOString(),
        },
        actor: undefined,
        persons: [],
        personCount: 0,
        outcome: "ok",
        error: undefined,
      },
    ]);
    // Every other member is the ledger's own.
    expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toHaveLength(4);
    expect(ledger.prune).toBe(inner.prune);
  });

  it("lands each append past where it is told, as the ledger it wraps does", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const ledger = expiringLedger({
      ledger: inner,
      keepForMs: 2 * DAY,
      clock: createFixedClock(NOW),
      recordAccess: async () => undefined,
    });
    await ledger.append([entry("e-1", 1)], { landedAfter: 10 ** 18 });
    expect((await inner.readLanded?.({ limit: 10 }))?.map(({ landed }) => landed)).toEqual([
      10 ** 18 + 1,
    ]);
  });

  it("records an append that rejected as failed, since one given up on may land, and rejects with it", async () => {
    const down = new Error("KV is down");
    const inner = {
      ...createMemoryForgetLedgers().ledgerOf("acme"),
      append: () => Promise.reject(down),
    } as ForgetLedger;
    const { records, recordAccess } = recording();
    const ledger = expiringLedger({
      ledger: inner,
      keepForMs: DAY,
      clock: createFixedClock(NOW),
      recordAccess,
    });
    await expect(ledger.append([entry("e-1", 0)])).rejects.toBe(down);
    expect(records).toEqual([
      expect.objectContaining({
        outcome: "failed",
        error: down,
        detail: expect.objectContaining({ entries: 1 }),
      }),
    ]);
  });

  it("goes on when the hook fails to take a record", async () => {
    const inner = createMemoryForgetLedgers().ledgerOf("acme");
    const { hook, recordAccess } = recording();
    hook.fails = true;
    const ledger = expiringLedger({
      ledger: inner,
      keepForMs: DAY,
      clock: createFixedClock(NOW),
      recordAccess,
    });
    await ledger.append([entry("e-1", 0)]);
    expect(await inner.read({ limit: 10 })).toHaveLength(1);
  });
});
