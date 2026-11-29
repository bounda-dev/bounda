import { describe, expect, it, vi } from "vitest";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { landedRowFor } from "../test-support.ts";
import {
  type ApplyEntriesAgainArgs,
  applyEntriesAgain,
  type ForgetEntriesAgainArgs,
  forgetEntriesAgain,
} from "./applied-again.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { createForgetIntentions } from "./intention.ts";
import {
  type ApplyEntryAgainArgs,
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_REREAD_MS,
  type ForgetAgainArgs,
} from "./reconciliation.ts";
import type { Redactions } from "./redact.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// What each entry applies is the reconciliation's, pinned where it decides it: here only the order
// of the checks around it and what is told of it.
const applied = vi.hoisted(() => new Map<string, string | null>());
// What each call was given, in turn, and the entries it records first, by id.
const calls = vi.hoisted(() => [] as ApplyEntryAgainArgs[]);
const recording = vi.hoisted(() => new Set<string>());
vi.mock("./reconciliation.ts", async (actual) => ({
  ...(await actual<typeof import("./reconciliation.ts")>()),
  applyEntryAgain: async (args: ApplyEntryAgainArgs) => {
    calls.push(args);
    if (recording.has(args.entry.eventId)) await args.intentions.record(args.entry);
    return applied.get(args.entry.eventId) ?? null;
  },
  // Forgets, once it recorded the entry, the person of an entry `applied` names.
  forgetAgain: async (args: ForgetAgainArgs) => {
    const entry = args.entry as ForgetLedgerEntry;
    await args.intentions.record(entry);
    return applied.has(entry.eventId)
      ? {
          destroyed: 1,
          payload: { personId: entry.personId, cancelledCommands: [], removedDeadLetters: [] },
          event: { id: entry.eventId, metadata: {} },
        }
      : null;
  },
}));

const CURSOR = Date.parse("2026-03-01T00:00:00.000Z");
const READ_FROM = new Date(CURSOR - FORGET_LEDGER_REREAD_MS).toISOString();

const entry = (eventId: string, forgottenAt: string): ForgetLedgerEntry => ({
  personId: `p-${eventId}`,
  categories: null,
  eventId,
  forgottenAt,
  reason: "requested",
});

const storage = {
  eventStore: { readOne: async () => null },
  recipients: { disclosures: async () => [] },
  checkpointStore: {
    get: async (name: string) => (name === FORGET_LEDGER_CURSOR ? CURSOR : 0),
  },
} as unknown as ApplyEntriesAgainArgs["storage"];

describe("applying entries again", () => {
  it("leaves to the reconciliation one the ledger holds from where it reads, and tells each person forgotten", async () => {
    // Read by time, as a ledger of your own without `readLanded` is.
    const { readLanded: _, ...ledger } = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const atReadFrom = entry("at", READ_FROM);
    const before = entry("before", new Date(Date.parse(READ_FROM) - 1).toISOString());
    const restricted = entry("restricted", "2026-01-01T00:00:00.000Z");
    await ledger.append([atReadFrom, before]);
    applied.set("before", "forgetting");
    applied.set("restricted", "restriction");
    const forgotten: string[] = [];
    const done = await applyEntriesAgain({
      storage,
      ledger,
      entries: [atReadFrom, before, restricted],
      actor: undefined,
      forgotten: (personId: string) => forgotten.push(personId),
    } as unknown as ApplyEntriesAgainArgs);
    expect(done).toEqual([
      { personId: "p-at", eventId: "at", kind: "forgetting", outcome: "reconciled" },
      { personId: "p-before", eventId: "before", kind: "forgetting", outcome: "applied" },
      // What it applied says what it was.
      { personId: "p-restricted", eventId: "restricted", kind: "restriction", outcome: "applied" },
    ]);
    expect(forgotten).toEqual(["p-before"]);
  });

  it("marks committed the record of what it applied, and leaves an intention that of what applied nothing", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const clock = createFixedClock(new Date(CURSOR));
    const ids = createSequentialIdGenerator({ prefix: "r" });
    const intentions = createForgetIntentions({
      ledger: { store: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }), strict: true },
      ids,
      clock,
      logger: silentLogger,
    });
    for (const id of ["nothing", "forgot"]) recording.add(id);
    applied.set("forgot", "forgetting");
    const lost = "2026-01-01T00:00:00.000Z";
    await applyEntriesAgain({
      storage,
      ledger,
      intentions,
      ids,
      clock,
      logger: silentLogger,
      entries: [entry("nothing", lost), entry("forgot", lost)],
      actor: undefined,
      forgotten: () => undefined,
    } as unknown as ApplyEntriesAgainArgs);
    expect(
      (await ledger.read({ limit: 10 })).map(({ appliedAgain, committed }) => ({
        applied: appliedAgain?.eventId,
        committed: committed ?? true,
      })),
    ).toEqual([
      { applied: "nothing", committed: false },
      { applied: "forgot", committed: true },
    ]);
  });

  it("hands what redacts the records' intentions in place of its own, and nothing without it", async () => {
    const intentions = createForgetIntentions({
      ledger: null,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(new Date(CURSOR)),
      logger: silentLogger,
    });
    const redactions = { intentions } as unknown as Redactions;
    for (const given of [redactions, undefined]) {
      calls.length = 0;
      await applyEntriesAgain({
        storage,
        ledger: null,
        intentions,
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(new Date(CURSOR)),
        logger: silentLogger,
        redactions: given,
        entries: [entry("e-1", READ_FROM)],
        actor: undefined,
        forgotten: () => undefined,
      } as unknown as ApplyEntriesAgainArgs);
      const [call] = calls;
      if (given === undefined) expect(call?.redactions).toBeUndefined();
      else {
        expect(call?.redactions?.intentions).toBe(call?.intentions);
        expect(call?.intentions).not.toBe(intentions);
      }
    }
  });

  it("forgets again from elsewhere, marking committed the record of a forgetting it committed alone", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const clock = createFixedClock(new Date(CURSOR));
    const ids = createSequentialIdGenerator({ prefix: "f" });
    applied.set("f-forgot", "forgetting");
    const lost = "2026-01-01T00:00:00.000Z";
    const forgotten: string[] = [];
    expect(
      await forgetEntriesAgain({
        storage,
        ledger,
        intentions: createForgetIntentions({
          ledger: { store: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }), strict: true },
          ids,
          clock,
          logger: silentLogger,
        }),
        ids,
        clock,
        logger: silentLogger,
        entries: [entry("f-nothing", lost), entry("f-forgot", lost)],
        actor: undefined,
        forgotten: (personId: string) => forgotten.push(personId),
      } as unknown as ForgetEntriesAgainArgs),
    ).toEqual(["p-f-forgot"]);
    expect(forgotten).toEqual(["p-f-forgot"]);
    expect(
      (await ledger.read({ limit: 10 })).map(({ appliedAgain, committed }) => ({
        applied: appliedAgain?.eventId,
        committed: committed ?? true,
      })),
    ).toEqual([
      { applied: "f-nothing", committed: false },
      { applied: "f-forgot", committed: true },
    ]);
  });

  it("leaves to the reconciliation, by landing, one that landed since the database's cursor, however old its time", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const read = entry("read", "2026-02-01T00:00:00.000Z");
    const late = entry("late", "2026-01-01T00:00:00.000Z");
    await ledger.append([read]);
    const [{ landed } = { landed: 0 }] = (await ledger.readLanded?.({ limit: 1 })) ?? [];
    await ledger.append([late]);
    const row = await landedRowFor(ledger);
    applied.set("read", "forgetting");
    const done = await applyEntriesAgain({
      storage: {
        ...storage,
        checkpointStore: {
          get: async (name: string) => (name === row ? landed + 1 : 0),
        },
      },
      ledger,
      entries: [read, late],
      actor: undefined,
      forgotten: () => undefined,
    } as unknown as ApplyEntriesAgainArgs);
    expect(done.map(({ eventId, outcome }) => [eventId, outcome])).toEqual([
      ["read", "applied"],
      ["late", "reconciled"],
    ]);
  });

  it("names the operation that refuses an entry without a person's id", async () => {
    await expect(
      applyEntriesAgain({
        storage,
        ledger: null,
        entries: [entry("", READ_FROM), { ...entry("x", READ_FROM), personId: "" }],
        actor: undefined,
        forgotten: () => undefined,
      } as unknown as ApplyEntriesAgainArgs),
    ).rejects.toThrow(/applyAgain/);
  });
});
