import { describe, expect, it, vi } from "vitest";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { landedRowFor, unrecordedCategories } from "../test-support.ts";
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
  type ForgetAgainArgs,
} from "./reconciliation.ts";
import type { Redactions } from "./redact.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

// What each entry applies is the reconciliation's, pinned where it decides it: here only the order
// of the checks around it and what is told of it.
const applied = vi.hoisted(() => new Map<string, string | { readonly waits: Error } | null>());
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
// A while before the cursor.
const EARLIER = new Date(CURSOR - 15 * 60_000).toISOString();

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
  it("marks committed the record of what it applied, and leaves an intention that of what applied nothing", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const clock = createFixedClock(new Date(CURSOR));
    const ids = createSequentialIdGenerator({ prefix: "r" });
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
      ids,
      clock,
      logger: silentLogger,
    });
    for (const id of ["nothing", "forgot"]) recording.add(id);
    applied.set("forgot", "forgetting");
    const lost = "2026-01-01T00:00:00.000Z";
    await applyEntriesAgain({
      formers: async () => [],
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

  it("tells each person it forgot, and leaves to the reconciliation, as intentions, the redactions that wait or that this code can never apply whole, and one no code can as applying nothing", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    const clock = createFixedClock(new Date(CURSOR));
    const ids = createSequentialIdGenerator({ prefix: "w" });
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
      ids,
      clock,
      logger: silentLogger,
    });
    const outcomes = {
      "w-forgot": "forgetting",
      "w-redacted": "redaction",
      "w-waiting": { waits: new Error("it waits") },
      "w-blocked": "blocked",
      "w-outdated": "outdated",
    } as const;
    for (const [id, outcome] of Object.entries(outcomes)) {
      recording.add(id);
      applied.set(id, outcome);
    }
    const lost = "2026-01-01T00:00:00.000Z";
    const redaction = (id: string): ForgetLedgerEntry => ({
      ...entry(id, lost),
      redaction: { events: [] },
    });
    const forgotten: string[] = [];
    const done = await applyEntriesAgain({
      formers: async () => [],
      storage,
      ledger,
      intentions,
      ids,
      clock,
      logger: silentLogger,
      entries: [
        entry("w-forgot", lost),
        redaction("w-redacted"),
        redaction("w-waiting"),
        redaction("w-blocked"),
        redaction("w-outdated"),
      ],
      actor: undefined,
      forgotten: (personId: string) => forgotten.push(personId),
    } as unknown as ApplyEntriesAgainArgs);
    expect(done.map(({ eventId, kind, outcome }) => [eventId, kind, outcome])).toEqual([
      ["w-forgot", "forgetting", "applied"],
      ["w-redacted", "redaction", "applied"],
      ["w-waiting", "redaction", "reconciled"],
      ["w-blocked", "redaction", "reconciled"],
      ["w-outdated", "redaction", "inapplicable"],
    ]);
    expect(forgotten).toEqual(["p-w-forgot"]);
    expect(
      (await ledger.read({ limit: 10 })).map(({ appliedAgain, committed }) => [
        appliedAgain?.eventId,
        committed ?? true,
      ]),
    ).toEqual([
      ["w-forgot", true],
      ["w-redacted", true],
      ["w-waiting", false],
      ["w-blocked", false],
      ["w-outdated", false],
    ]);
  });

  it("hands what redacts the records' intentions in place of its own, and nothing without it", async () => {
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: null,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(new Date(CURSOR)),
      logger: silentLogger,
    });
    const redactions = { intentions } as unknown as Redactions;
    for (const given of [redactions, undefined]) {
      calls.length = 0;
      await applyEntriesAgain({
        formers: async () => [],
        storage,
        ledger: null,
        intentions,
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(new Date(CURSOR)),
        logger: silentLogger,
        redactions: given,
        entries: [entry("e-1", EARLIER)],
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
          categories: unrecordedCategories,
          ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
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
      formers: async () => [],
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
        formers: async () => [],
        storage,
        ledger: null,
        entries: [entry("", EARLIER), { ...entry("x", EARLIER), personId: "" }],
        actor: undefined,
        forgotten: () => undefined,
      } as unknown as ApplyEntriesAgainArgs),
    ).rejects.toThrow(/applyAgain/);
  });
});
