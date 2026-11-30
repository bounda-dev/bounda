import { describe, expect, it } from "vitest";
import type {
  ForgetLedgerEntry,
  ForgetLedgerMark,
  PruneForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import type { TenantFence } from "../../adapter/storage/tenant-fence.ts";
import { createRecordingLogger } from "../test-support.ts";
import type { LedgerClearRecord, LedgerPruneRecord } from "./access.ts";
import { createForgottenLedger } from "./forgotten-ledger.ts";
import { HOLD_MS } from "./hold.ts";

const FORGETTING = { at: "2026-11-23T10:00:00.000Z", eventId: "tenant-forgotten" };
const AT = new Date(FORGETTING.at);
const MINUTE = 60_000;

const later = (ms: number): Date => new Date(AT.getTime() + ms);

// A ledger that holds nothing, for what these cases do not read.
const unread = {
  read: async () => [],
  readMark: async () => [],
  fence: {
    read: async (): Promise<TenantFence> => ({ state: "open" }),
    set: async (fence: TenantFence) => fence,
  },
};

describe("the forget ledger of a forgotten tenant", () => {
  it("clears the ledger at once when its reads show every write, and says so", async () => {
    let cleared = 0;
    const recording = createRecordingLogger();
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        clear: async () => {
          cleared += 1;
          return true;
        },
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.clear(FORGETTING, AT)).toBeNull();
    expect(cleared).toBe(1);
    expect(recording.entries).toEqual([
      {
        level: "warn",
        message: "tenant forgotten: its recipients are told, and its forget ledger cleared",
        fields: { tenant: "acme" },
      },
    ]);
  });

  it("raises the tenant's fence before it clears, so nothing lands after, and holds when it cannot", async () => {
    const steps: string[] = [];
    let failing = true;
    const recording = createRecordingLogger();
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        fence: {
          read: unread.fence.read,
          set: async (fence) => {
            steps.push(`fence ${fence.state} ${fence.state === "open" ? "" : fence.since}`);
            if (failing) throw new Error("ledger down");
            return fence;
          },
        },
        clear: async () => {
          steps.push("clear");
          return true;
        },
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.clear(FORGETTING, AT)).toEqual(later(HOLD_MS));
    expect(steps).toEqual([`fence forgotten ${FORGETTING.at}`]);
    expect(recording.entries[0]).toMatchObject({
      level: "error",
      message: "the forgotten tenant's forget ledger could not be cleared",
    });
    failing = false;
    expect(await ledger.clear(FORGETTING, later(HOLD_MS))).toBeNull();
    expect(steps).toEqual([
      `fence forgotten ${FORGETTING.at}`,
      `fence forgotten ${FORGETTING.at}`,
      "clear",
    ]);
  });

  it("waits until every entry written before the forgetting shows in a ledger whose reads lag", async () => {
    let cleared = 0;
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        visibilityDelayMs: MINUTE,
        clear: async () => {
          cleared += 1;
          return true;
        },
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: createRecordingLogger().logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.clear(FORGETTING, later(MINUTE - 1))).toEqual(later(MINUTE));
    expect(cleared).toBe(0);
    expect(await ledger.clear(FORGETTING, later(MINUTE))).toBeNull();
    expect(cleared).toBe(1);
  });

  it("asks to be run again at the next pass after a clear that removed part only, and says nothing yet", async () => {
    const recording = createRecordingLogger();
    const ledger = createForgottenLedger({
      ledger: { ...unread, clear: async () => false },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.clear(FORGETTING, later(5))).toEqual(later(6));
    expect(recording.entries).toEqual([]);
  });

  it("logs a clear that failed, and asks to be run again after a hold", async () => {
    const recording = createRecordingLogger();
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        clear: () => Promise.reject(new Error("ledger down")),
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.clear(FORGETTING, later(5))).toEqual(later(5 + HOLD_MS));
    expect(recording.entries).toEqual([
      {
        level: "error",
        message: "the forgotten tenant's forget ledger could not be cleared",
        fields: expect.objectContaining({ tenant: "acme", errorName: "Error" }),
      },
    ]);
  });

  it("records each clear that went through or failed, partial ones not", async () => {
    const records: LedgerClearRecord[] = [];
    const outcomes = [
      async (): Promise<boolean> => {
        throw new Error("ledger down");
      },
      async () => false,
      async () => true,
    ];
    const ledger = createForgottenLedger({
      ledger: { ...unread, clear: () => (outcomes.shift() as () => Promise<boolean>)() },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      logger: createRecordingLogger().logger,
      recordPrune: async () => undefined,
      recordClear: async (record) => {
        records.push(record);
      },
    });
    expect(await ledger.clear(FORGETTING, later(5))).toEqual(later(5 + HOLD_MS));
    expect(await ledger.clear(FORGETTING, later(HOLD_MS))).toEqual(later(HOLD_MS + 1));
    expect(await ledger.clear(FORGETTING, later(HOLD_MS + 1))).toBeNull();
    expect(records).toEqual([
      { outcome: "failed", error: new Error("ledger down"), namedBy: "acme", former: false },
      { outcome: "ok", error: undefined, namedBy: "acme", former: false },
    ]);
  });

  it("prunes past keepFor at most once every reconcileEvery, as a running tenant's reconciliation does", async () => {
    const pruned: PruneForgetLedgerArgs[] = [];
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        clear: async () => true,
        prune: async (args) => {
          pruned.push(args);
          return 0;
        },
      },
      keepForMs: 10 * MINUTE,
      reconcileEveryMs: 5 * MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: createRecordingLogger().logger,
      recordClear: async () => undefined,
    });
    await ledger.retain(AT);
    await ledger.retain(later(5 * MINUTE - 1));
    await ledger.retain(later(5 * MINUTE));
    expect(pruned).toEqual([
      { before: later(-10 * MINUTE).toISOString() },
      { before: later(-5 * MINUTE).toISOString() },
    ]);
  });

  it("hands each prune to its record, with how many it removed, and one that rejected as failed", async () => {
    const records: LedgerPruneRecord[] = [];
    const removed = [0, 2];
    const down = new Error("down");
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        clear: async () => true,
        prune: async () => {
          const next = removed.shift();
          if (next === undefined) throw down;
          return next;
        },
      },
      keepForMs: 10 * MINUTE,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      logger: createRecordingLogger().logger,
      recordPrune: async (record) => {
        records.push(record);
      },
      recordClear: async () => undefined,
    });
    await ledger.retain(AT);
    await ledger.retain(later(MINUTE));
    await ledger.retain(later(2 * MINUTE));
    expect(records).toEqual([
      { outcome: "ok", error: undefined, before: later(-10 * MINUTE).toISOString(), entries: 0 },
      {
        outcome: "ok",
        error: undefined,
        before: later(MINUTE - 10 * MINUTE).toISOString(),
        entries: 2,
      },
      {
        outcome: "failed",
        error: down,
        before: later(2 * MINUTE - 10 * MINUTE).toISOString(),
        entries: 0,
      },
    ]);
  });

  it("prunes nothing without keepFor, nor in a ledger that expires its entries itself", async () => {
    const pruned: PruneForgetLedgerArgs[] = [];
    const kept = createForgottenLedger({
      ledger: {
        ...unread,
        clear: async () => true,
        prune: async (args) => {
          pruned.push(args);
          return 0;
        },
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: createRecordingLogger().logger,
      recordClear: async () => undefined,
    });
    await kept.retain(AT);
    expect(pruned).toEqual([]);
    const recording = createRecordingLogger();
    const expiring = createForgottenLedger({
      ledger: { ...unread, clear: async () => true },
      keepForMs: MINUTE,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    await expect(expiring.retain(AT)).resolves.toBeUndefined();
    expect(recording.entries).toEqual([]);
  });

  it("logs a prune that failed, and prunes again only once reconcileEvery has passed", async () => {
    const recording = createRecordingLogger();
    let calls = 0;
    const ledger = createForgottenLedger({
      ledger: {
        ...unread,
        clear: async () => true,
        prune: () => {
          calls += 1;
          return Promise.reject(new Error("ledger down"));
        },
      },
      keepForMs: MINUTE,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: recording.logger,
      recordClear: async () => undefined,
    });
    await ledger.retain(AT);
    await ledger.retain(later(1));
    expect(calls).toBe(1);
    expect(recording.entries).toEqual([
      {
        level: "error",
        message: "the forgotten tenant's forget ledger could not be pruned",
        fields: expect.objectContaining({ tenant: "acme", errorName: "Error" }),
      },
    ]);
  });

  it("says the ledger is cleared only once it holds no entry and no mark, reading one entry at most", async () => {
    const limits: number[] = [];
    let entries: readonly ForgetLedgerEntry[] = [];
    let mark: readonly ForgetLedgerMark[] = [];
    const ledger = createForgottenLedger({
      ledger: {
        clear: async () => true,
        read: async ({ limit }) => {
          limits.push(limit);
          return entries;
        },
        readMark: async () => mark,
        fence: unread.fence,
      },
      keepForMs: null,
      reconcileEveryMs: MINUTE,
      tenant: "acme",
      recordPrune: async () => undefined,
      logger: createRecordingLogger().logger,
      recordClear: async () => undefined,
    });
    expect(await ledger.cleared()).toBe(true);
    mark = [{ value: 3, raisedAt: "2026-01-01T00:00:00.000Z" }];
    expect(await ledger.cleared()).toBe(false);
    mark = [];
    entries = [
      {
        personId: "c-1",
        categories: null,
        eventId: "e-1",
        forgottenAt: FORGETTING.at,
        reason: "requested",
      },
    ];
    expect(await ledger.cleared()).toBe(false);
    expect(limits).toEqual([1, 1, 1]);
  });
});
