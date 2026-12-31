import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerDisclosure,
  LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
import type { StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { HeldPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import type { StoredDisclosure } from "../../adapter/storage/recipient-store.ts";
import type { TenantFence } from "../../adapter/storage/tenant-fence.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import {
  BOUNDA_AGGREGATE,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { RESTORE_COVERED, RESTORE_GENERATION } from "../shared/restores.ts";
import { called } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowOf } from "./landing.ts";
import {
  type AppliedStorage,
  type PruneAsAppliedArgs,
  pruneAsApplied,
  type ReconciliationRules,
  strandedEntries,
} from "./ledger-prune.ts";
import { type ReconciledReads, reconciledReadsOf } from "./reconciled-reads.ts";
import { FORGET_LEDGER_CURSOR } from "./reconciliation.ts";
import { refusalRowOf, withdrawalOf } from "./redaction-withdrawal.ts";
import { NO_STORED_MARKS } from "./stored-marks.ts";

const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-11-25T12:00:00.000Z");
const KEEP_FOR_MS = 30 * DAY;
const CUTOFF = new Date(NOW.getTime() - KEEP_FOR_MS).toISOString();

// `days` before the cutoff, so a negative number is younger than `keepFor`.
const at = (days: number): string =>
  new Date(NOW.getTime() - KEEP_FOR_MS - days * DAY).toISOString();

const entry = (
  id: string,
  days: number,
  extra: Partial<ForgetLedgerEntry> = {},
): ForgetLedgerEntry => ({
  personId: `p-${id}`,
  categories: null,
  eventId: `e-${id}`,
  forgottenAt: at(days),
  reason: "requested",
  ...extra,
});

const DISCLOSURE: LedgerDisclosure = {
  port: "mailer",
  implementation: "acme-mail",
  recipient: "Acme Mail",
  laws: { gdpr: { kind: "processor", transfer: null } },
  country: "DE",
  category: "contact",
};

const OPEN: TenantFence = { state: "open" };
const FORGOTTEN: TenantFence = { state: "forgotten", tenant: "acme", since: at(40) };

// What the app decides with: `contact`, which an objection reaches and which is forgotten after
// 30 days idle, and a customer's registration, whose email is personal.
const RULES: ReconciliationRules = {
  categories: buildPersonalCategories({
    module: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "legitimate-interests",
          retention: "30d",
          purposes: ["Reach the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    retention: null,
  }),
  aggregates: {
    byName: {
      customer: {
        eventsByType: {
          CustomerRegistered: {
            personal: { person: "customerId", fields: ["email"], categories: {} },
            schemaVersion: 1,
            upcasts: [],
          },
        },
        retired: new Set(),
        retiredProcesses: new Set(),
        lineage: new Map(),
      },
    },
    commandsByType: {},
    storedMarks: NO_STORED_MARKS,
    categories: new Set(["default"]),
    retiredAggregates: [],
    storedStream: (type: string) => type,
  } as unknown as AggregatesRuntime,
  processes: { byName: {} },
  fingerprint: () => null,
  batchSize: 100,
  addressOf: (address) => address,
};

const prune = (
  args: Omit<PruneAsAppliedArgs, "rules" | "followed"> & Partial<PruneAsAppliedArgs>,
) => pruneAsApplied({ rules: () => RULES, followed: true, ...args });

interface DatabaseArgs {
  // The events of the persons' `bounda` aggregate it holds, by id.
  readonly held?: readonly string[];
  readonly cursor?: number;
  readonly landed?: number;
  readonly fence?: TenantFence;
  readonly disclosures?: readonly StoredDisclosure[];
  readonly events?: readonly StoredEvent[];
  // The keys `p-1` holds.
  readonly keys?: readonly HeldPersonalKey[];
  readonly generation?: number;
  readonly position?: number;
  // When the latest restore it counted was counted, in milliseconds.
  readonly covered?: number;
  // The intentions whose redaction a strict transaction refused there.
  readonly refused?: readonly string[];
  // The events of the app's aggregates it holds.
  readonly stored?: readonly StoredEvent[];
  // When `p-1` was last active as the retention recorded it, and whether it is restricted.
  readonly person?: { readonly lastActiveAt: string };
  // The rows of `p-1`'s restrictions.
  readonly restrictions?: readonly StoredRestriction[];
  readonly accepted?: AcceptedDeclaration;
}

interface Stream {
  readonly aggregateType: string;
  readonly aggregateId: string;
}

// The value of the mark of the store each ledger here keeps its entries in, and when it was raised.
const STORE = 7;
const LATER = "2026-01-01T00:00:00.000Z";

const database = ({
  held = [],
  cursor = 0,
  landed = 0,
  fence = OPEN,
  disclosures = [],
  events = [],
  keys = [],
  generation = 0,
  position = 0,
  covered = 0,
  refused = [],
  stored = [],
  person,
  restrictions = [],
  accepted,
}: DatabaseArgs = {}): AppliedStorage =>
  ({
    checkpointStore: {
      get: async (name: string) =>
        name === FORGET_LEDGER_CURSOR
          ? cursor
          : name === landedRowOf(STORE)
            ? landed
            : name === RESTORE_GENERATION
              ? generation
              : name === RESTORE_COVERED
                ? covered
                : refused.some((id) => name === refusalRowOf(id))
                  ? 1
                  : 0,
    },
    eventStore: {
      // Each entry's event is the person's of the same suffix: `e-1` is `p-1`'s.
      readOne: async ({ aggregateType, aggregateId, eventId }: Stream & { eventId: string }) =>
        aggregateType === BOUNDA_AGGREGATE
          ? aggregateId === eventId.replace("e-", "p-") && held.includes(eventId)
            ? ({ id: eventId } as StoredEvent)
            : null
          : (stored.find(
              (event) =>
                event.aggregateType === aggregateType &&
                event.aggregateId === aggregateId &&
                event.id === eventId,
            ) ?? null),
      readByPerson: async ({ person: asked }: { readonly person: string }) =>
        stored.filter((event) => event.person === asked),
      load: async ({ aggregateType, aggregateId }: Stream) => {
        const own = aggregateType === BOUNDA_AGGREGATE && aggregateId === "p-1" ? events : [];
        return { events: own, version: own.length };
      },
      readAll: async ({ afterPosition = 0 }: { readonly afterPosition?: number }) =>
        stored.filter((event) => event.position > afterPosition),
      lastPosition: async () => position,
    },
    scheduler: { scan: async () => [] },
    deadLetterStore: { scan: async () => [] },
    acceptedDeclaration: { get: async () => accepted ?? null },
    personalKeys: {
      list: async (asked: string) => (asked === "p-1" ? keys : []),
      find: async (asked: string, fingerprint: string) =>
        asked === "p-1" ? (keys.find(({ key }) => key.fingerprint === fingerprint) ?? null) : null,
    },
    persons: {
      get: async (asked: string) =>
        asked === "p-1" && person !== undefined
          ? {
              person: asked,
              lastActiveAt: person.lastActiveAt,
              restrictedSince: restrictions[0]?.since ?? null,
              forgottenAt: null,
            }
          : null,
      restrictions: async (asked: string) => (asked === "p-1" ? restrictions : []),
    },
    recipients: {
      disclosures: async (person: string) => disclosures.filter((held) => held.person === person),
    },
    fence: { read: async () => fence, set: async (asked: TenantFence) => asked },
  }) as unknown as AppliedStorage;

const landedLedgerWith = async (
  entries: readonly ForgetLedgerEntry[],
  fence: TenantFence = OPEN,
) => {
  const ledger = createMemoryForgetLedgers().ledgerOf("acme");
  for (const each of entries) await ledger.append([each]);
  // The store's mark, which tells the database's row of it.
  await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, { value: STORE, raisedAt: LATER });
  if (fence.state !== "open") await ledger.fence.set(fence);
  const { prune } = ledger;
  if (prune === undefined) throw new Error("the memory ledger prunes");
  return { ...ledger, prune };
};

const kept = async (
  ledger: Awaited<ReturnType<typeof landedLedgerWith>>,
): Promise<readonly string[]> => (await ledger.read({ limit: 100 })).map(({ eventId }) => eventId);

// A tenant its tenant key store does not know forgotten.
const unknown = async (): Promise<boolean> => false;

const opening = (storage: AppliedStorage | null) => {
  const opened = { times: 0 };
  return {
    opened,
    withStorage: async <T>(work: (storage: AppliedStorage | null) => Promise<T>): Promise<T> => {
      opened.times += 1;
      return work(storage);
    },
  };
};

describe("pruning a forget ledger with no app running", () => {
  it("removes the entries older than keepFor the database holds, and keeps the younger ones", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", 1), entry("3", -1)]);
    const { withStorage } = opening(database({ held: ["e-1", "e-2", "e-3"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: CUTOFF,
      entries: 2,
      unapplied: false,
    });
    expect(await kept(ledger)).toEqual(["e-3"]);
  });

  it("keeps a record of a hand application keepFor from when it was made, then removes it once the database holds what it applied", async () => {
    // Each applies an entry long older than keepFor, `e-` of the same suffix.
    const record = (id: string, days: number, appliedDays: number): ForgetLedgerEntry => ({
      ...entry(id, days),
      eventId: `r-${id}`,
      appliedAgain: { eventId: `e-${id}`, forgottenAt: at(appliedDays) },
    });
    const pruned = async (held: readonly string[]) => {
      const ledger = await landedLedgerWith([record("1", 2, 50), record("2", -1, 60)]);
      const { withStorage } = opening(database({ held }));
      const result = await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      });
      return { result, kept: await kept(ledger) };
    };
    // The database lacks what the older applied: kept, as a copy taken before it lacks it.
    expect(await pruned(["e-2"])).toEqual({
      result: { before: at(2), entries: 0, unapplied: true },
      kept: ["r-1", "r-2"],
    });
    expect(await pruned(["e-1"])).toEqual({
      result: { before: CUTOFF, entries: 1, unapplied: false },
      kept: ["r-2"],
    });
  });

  it("keeps, from the oldest entry the database lacks on, what its reconciliation has yet to read", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 5),
      entry("2", 3),
      entry("3", 2),
      entry("4", -1),
    ]);
    const { withStorage } = opening(database({ held: ["e-1", "e-3", "e-4"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: at(3),
      entries: 1,
      unapplied: true,
    });
    expect(await kept(ledger)).toEqual(["e-2", "e-3", "e-4"]);
  });

  it("leaves an entry exactly keepFor old, which the database lacks, in a ledger it follows or not", async () => {
    for (const followed of [true, false]) {
      const ledger = await landedLedgerWith([entry("1", 1), entry("2", 0)]);
      const { withStorage } = opening(database({ held: ["e-1"] }));
      expect(
        await prune({
          ledger,
          forgotten: unknown,
          withStorage,
          keepForMs: KEEP_FOR_MS,
          now: NOW,
          followed,
        }),
      ).toEqual({ before: CUTOFF, entries: 1, unapplied: false });
      expect(await kept(ledger)).toEqual(["e-2"]);
    }
  });

  it("keeps, in a ledger the database does not follow, what it lacks however far its cursor read", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 5),
      entry("2", 3),
      entry("3", 2),
      entry("4", -1),
    ]);
    const { withStorage } = opening(database({ held: ["e-1", "e-3"], cursor: Date.parse(at(-1)) }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        followed: false,
      }),
    ).toEqual({ before: at(3), entries: 1, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-2", "e-3", "e-4"]);
  });

  it("reads a ledger the database does not follow from its oldest entry, a page at a time", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 5),
      entry("2", 4),
      entry("3", 3),
      entry("4", 2),
    ]);
    const { withStorage } = opening(database({ held: ["e-1", "e-2", "e-3"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        followed: false,
        pageSize: 1,
      }),
    ).toEqual({ before: at(2), entries: 3, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-4"]);
  });

  it("reads a ledger the database does not follow up to its first short page, whose entries the database all applied", async () => {
    const held = await landedLedgerWith([
      entry("1", 5),
      entry("2", 4),
      entry("3", 3),
      entry("4", 2),
    ]);
    const reads: Parameters<ForgetLedger["read"]>[0][] = [];
    const ledger = {
      ...held,
      read: (args: Parameters<ForgetLedger["read"]>[0]) => {
        called(reads, args);
        return held.read(args);
      },
    };
    const { withStorage } = opening(database({ held: ["e-1", "e-2", "e-3", "e-4"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        followed: false,
        pageSize: 3,
      }),
    ).toEqual({ before: CUTOFF, entries: 4, unapplied: false });
    expect(reads.map(({ limit }) => limit)).toEqual([1, 3, 3]);
  });

  it("removes, by landing, what landed by the database's cursor, and keeps from the oldest unapplied entry landed since, however old", async () => {
    const ledger = await landedLedgerWith([entry("0", 5), entry("3", 3), entry("2", -5)]);
    const [first] = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    // e-0 landed before the cursor; e-3, younger than it, landed after.
    const { withStorage } = opening(database({ landed: (first?.landed ?? 0) + 1 }));
    expect(
      await prune({ ledger, forgotten: unknown, withStorage, keepForMs: KEEP_FOR_MS, now: NOW }),
    ).toEqual({ before: at(3), entries: 1, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-3", "e-2"]);
    // Once the cursor passed every one of them, up to keepFor.
    const read = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    const { withStorage: past } = opening(
      database({ landed: Math.max(...read.map(({ landed }) => landed)) + 1 }),
    );
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage: past,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({ before: CUTOFF, entries: 1, unapplied: false });
    expect(await kept(ledger)).toEqual(["e-2"]);
  });

  it("keeps, by landing, from the oldest of the entries landed since the cursor the database lacks, whatever order they landed in, and skips the younger, those exactly keepFor old and those held", async () => {
    const ledger = await landedLedgerWith([
      entry("0", 9),
      // Landed since: one exactly keepFor old, a younger one, one held, and two the database lacks.
      entry("cut", 0),
      entry("young", -2),
      entry("held", 7),
      entry("1", 2),
      entry("3", 4),
      entry("2", 3),
    ]);
    const [first] = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    const { withStorage } = opening(
      database({ landed: (first?.landed ?? 0) + 1, held: ["e-held", "e-cut"] }),
    );
    expect(
      await prune({ ledger, forgotten: unknown, withStorage, keepForMs: KEEP_FOR_MS, now: NOW }),
    ).toEqual({ before: at(4), entries: 2, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-3", "e-2", "e-1", "e-cut", "e-young"]);
  });

  it("removes, by landing, up to keepFor when only entries younger, or exactly keepFor old, landed since the cursor", async () => {
    const ledger = await landedLedgerWith([entry("old", 5), entry("cut", 0), entry("young", -2)]);
    const [first] = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    const { withStorage } = opening(database({ landed: (first?.landed ?? 0) + 1 }));
    expect(
      await prune({ ledger, forgotten: unknown, withStorage, keepForMs: KEEP_FOR_MS, now: NOW }),
    ).toEqual({ before: CUTOFF, entries: 1, unapplied: false });
    expect(await kept(ledger)).toEqual(["e-cut", "e-young"]);
  });

  it("tells, by landing, an entry kept in a ledger the database does not follow of a database without Bounda's tables", async () => {
    const ledger = await landedLedgerWith([entry("1", 3)]);
    const named = await landedLedgerWith([entry("1", 3)]);
    const { withStorage } = opening(null);
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        followed: false,
        named: (work) => work(named),
      }),
    ).toEqual({ before: at(3), entries: 0, unapplied: true });
  });

  it("removes up to keepFor when the landed cursor stands past every entry", async () => {
    const ledger = await landedLedgerWith([entry("1", 5), entry("2", -1), entry("3", -2)]);
    const last = (await ledger.readLanded({ limit: 10 })).at(-1);
    const { withStorage } = opening(database({ landed: (last?.landed ?? 0) + 1 }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: CUTOFF,
      entries: 1,
      unapplied: false,
    });
    expect(await kept(ledger)).toEqual(["e-2", "e-3"]);
  });

  it("reads the database's entries a page at a time", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 5),
      entry("2", 4),
      entry("3", 3),
      entry("4", 2),
    ]);
    const { withStorage } = opening(database({ held: ["e-1", "e-2", "e-3"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        pageSize: 2,
      }),
    ).toEqual({ before: at(2), entries: 3, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-4"]);
  });

  it("reads on past each page, one entry a page", async () => {
    const ledger = await landedLedgerWith([entry("1", 5), entry("2", 4), entry("3", 3)]);
    const { withStorage } = opening(database({ held: ["e-1", "e-2"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        pageSize: 1,
      }),
    ).toEqual({ before: at(3), entries: 2, unapplied: true });
    expect(await kept(ledger)).toEqual(["e-3"]);
  });

  it("writes nothing when the oldest entry is one the database has yet to apply", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", 2)]);
    const prunes: string[] = [];
    const { withStorage } = opening(database({ held: ["e-2"] }));
    expect(
      await prune({
        ledger: {
          read: ledger.read,
          readLanded: ledger.readLanded,
          readMark: ledger.readMark,
          fence: ledger.fence,
          prune: async ({ before }) => {
            prunes.push(before);
            return 0;
          },
        },
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({ before: at(3), entries: 0, unapplied: true });
    expect(prunes).toEqual([]);
  });

  it("removes every entry older than keepFor across pages when the database applied them all", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 5),
      entry("2", 4),
      entry("3", 3),
      entry("4", 2),
    ]);
    const { withStorage } = opening(database({ held: ["e-1", "e-2", "e-3", "e-4"] }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        pageSize: 2,
      }),
    ).toEqual({ before: CUTOFF, entries: 4, unapplied: false });
    expect(await kept(ledger)).toEqual([]);
  });

  it("opens no database when no entry is older than keepFor, or none is there", async () => {
    for (const entries of [[], [entry("1", -1)], [entry("2", 0)]]) {
      const ledger = await landedLedgerWith(entries);
      const { opened, withStorage } = opening(database());
      expect(
        await prune({
          ledger,
          forgotten: unknown,
          withStorage,
          keepForMs: KEEP_FOR_MS,
          now: NOW,
        }),
      ).toEqual({ before: CUTOFF, entries: 0, unapplied: false });
      expect(opened.times).toBe(0);
      expect(await kept(ledger)).toEqual(entries.map(({ eventId }) => eventId));
    }
  });

  it("prunes a forgotten tenant's ledger past keepFor alone, without opening its database", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", -1)], FORGOTTEN);
    const { opened, withStorage } = opening(database());
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: CUTOFF,
      entries: 1,
      unapplied: false,
    });
    expect(opened.times).toBe(0);
    expect(await kept(ledger)).toEqual(["e-2"]);
  });

  it("prunes past keepFor alone, without opening its database, a tenant forgotten though its ledger's fence is open", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", -1)]);
    const { opened, withStorage } = opening(database());
    expect(
      await prune({
        ledger,
        forgotten: async () => true,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({ before: CUTOFF, entries: 1, unapplied: false });
    expect(opened.times).toBe(0);
    expect(await kept(ledger)).toEqual(["e-2"]);
  });

  it("prunes past keepFor alone a ledger whose database says the tenant was forgotten", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", -1)]);
    const { withStorage } = opening(database({ fence: FORGOTTEN }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: CUTOFF,
      entries: 1,
      unapplied: false,
    });
    expect(await kept(ledger)).toEqual(["e-2"]);
  });

  it("keeps every entry for a database that holds no table yet", async () => {
    const ledger = await landedLedgerWith([entry("1", 3), entry("2", -1)]);
    const { withStorage } = opening(null);
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
      }),
    ).toEqual({
      before: at(3),
      entries: 0,
      unapplied: true,
    });
    expect(await kept(ledger)).toEqual(["e-1", "e-2"]);
  });

  it("removes a disclosure the database holds as it was recorded, and keeps one it lacks", async () => {
    const stored: StoredDisclosure = {
      person: "p-1",
      ...DISCLOSURE,
      firstAt: at(3),
      lastAt: at(3),
    };
    for (const [differing, expected] of [
      [{}, { before: CUTOFF, entries: 1, unapplied: false }],
      [{ port: "other" }, { before: at(3), entries: 0, unapplied: true }],
      [{ recipient: "Other Mail" }, { before: at(3), entries: 0, unapplied: true }],
      [{ laws: {} }, { before: at(3), entries: 0, unapplied: true }],
      [
        { laws: { gdpr: { kind: "third-party", transfer: null } } },
        { before: at(3), entries: 0, unapplied: true },
      ],
      [{ country: "FR" }, { before: at(3), entries: 0, unapplied: true }],
      [
        {
          laws: {
            gdpr: {
              kind: "processor",
              transfer: {
                safeguard: "standard-contractual-clauses",
                article: "46(2)(c)",
                regime: "US",
                partialAdequacy: null,
              },
            },
          },
        },
        { before: at(3), entries: 0, unapplied: true },
      ],
      [{ category: "billing" }, { before: at(3), entries: 0, unapplied: true }],
    ] as const) {
      const ledger = await landedLedgerWith([
        entry("1", 3, { disclosure: DISCLOSURE, committed: false }),
        entry("2", -1),
      ]);
      const { withStorage } = opening(database({ disclosures: [{ ...stored, ...differing }] }));
      expect(
        await prune({
          ledger,
          forgotten: unknown,
          withStorage,
          keepForMs: KEEP_FOR_MS,
          now: NOW,
        }),
      ).toEqual(expected);
    }
  });

  it("removes a committed disclosure a forgetting of its category came after, however late it was written, as it holds no event to tell a restore by", async () => {
    const forgetting = {
      type: "PersonalDataForgotten",
      timestamp: at(2),
      payload: { categories: ["contact"], expired: [] },
    } as unknown as StoredEvent;
    const ledger = await landedLedgerWith([entry("1", 3, { disclosure: DISCLOSURE })]);
    const { withStorage } = opening(database({ events: [forgetting] }));
    expect(
      await prune({ ledger, forgotten: unknown, withStorage, keepForMs: KEEP_FOR_MS, now: NOW }),
    ).toEqual({ before: CUTOFF, unapplied: false, entries: 1 });
  });

  it("removes a disclosure a forgetting of its category came after, which told the recipient", async () => {
    const forgetting = (
      timestamp: string,
      categories: readonly string[],
      expired: readonly string[] = [],
    ) =>
      ({
        type: "PersonalDataForgotten",
        timestamp,
        payload: { categories, expired },
      }) as unknown as StoredEvent;
    for (const [events, expected] of [
      [[forgetting(at(2), ["contact"])], { before: CUTOFF, entries: 1, unapplied: false }],
      [[forgetting(at(2), [], ["contact"])], { before: CUTOFF, entries: 1, unapplied: false }],
      [[forgetting(at(3), ["contact"])], { before: CUTOFF, entries: 1, unapplied: false }],
      [[forgetting(at(4), ["contact"])], { before: at(3), entries: 0, unapplied: true }],
      [[forgetting(at(2), ["billing"])], { before: at(3), entries: 0, unapplied: true }],
    ] as const) {
      const ledger = await landedLedgerWith([
        entry("1", 3, { disclosure: DISCLOSURE, committed: false }),
      ]);
      const { withStorage } = opening(database({ events }));
      expect(
        await prune({
          ledger,
          forgotten: unknown,
          withStorage,
          keepForMs: KEEP_FOR_MS,
          now: NOW,
        }),
      ).toEqual(expected);
    }
  });
});

const key = (
  fingerprint: string,
  category = "default",
  retainedSince: string | null = null,
): HeldPersonalKey => ({
  category,
  key: { key: "wrapped", fingerprint, kid: null },
  retainedSince,
  lastActiveAt: null,
});

// `p-1`'s intention whose commit the database lacks, older than keepFor, and an entry younger.
const pruneIntention = async (
  intention: { readonly [Key in keyof ForgetLedgerEntry]?: ForgetLedgerEntry[Key] | undefined },
  args: DatabaseArgs,
  rules: ReconciliationRules = RULES,
): Promise<unknown> => {
  const ledger = await landedLedgerWith([
    entry("1", 3, { committed: false, fingerprints: ["f-1"], ...intention } as ForgetLedgerEntry),
    entry("2", -1),
  ]);
  const { withStorage } = opening(database(args));
  return prune({
    ledger,
    forgotten: unknown,
    withStorage,
    keepForMs: KEEP_FOR_MS,
    now: NOW,
    rules: () => rules,
  });
};

const REMOVED = { before: CUTOFF, entries: 1, unapplied: false };
const KEPT = { before: at(3), entries: 0, unapplied: true };

describe("pruning intentions nothing applies, with no app running", () => {
  it("removes a forgetting's intention when the person holds no key it covers and names, as the app's categories read it", async () => {
    for (const [intention, keys, expected] of [
      [{}, [], REMOVED],
      [{}, [key("f-1")], KEPT],
      [{}, [key("f-2")], REMOVED],
      [{ fingerprints: ["f-2", "f-1"] }, [key("f-1")], KEPT],
      [{ fingerprints: undefined }, [key("f-2")], KEPT],
      // A category the app no longer has holds no key to forget.
      [{ categories: ["billing"] }, [key("f-1", "billing")], REMOVED],
      [{ categories: ["contact", "billing"] }, [key("f-1", "billing")], REMOVED],
      [{ categories: ["contact"] }, [key("f-1", "contact")], KEPT],
      // What an earlier forgetting kept, an objection ends, and a request does not.
      [{ categories: ["contact"], reason: "objection" }, [key("f-1", "contact", at(10))], KEPT],
      [{ categories: ["contact"] }, [key("f-1", "contact", at(10))], REMOVED],
      [{ categories: null, reason: "objection" }, [key("f-1", "default", at(10))], REMOVED],
      [{ categories: [] }, [key("f-1")], REMOVED],
    ] as const) {
      expect(await pruneIntention(intention, { keys })).toEqual(expected);
    }
  });

  it("keeps a forgetting's intention that reached, where its field was then, a value under a key it does not name", async () => {
    const registered = {
      aggregateType: "customer",
      aggregateId: "p-1",
      type: "CustomerRegistered",
      position: 1,
      timestamp: at(10),
      person: "p-1",
      payload: {
        email: { $personal: { person: "p-1", category: "default", key: "f-2", iv: "", data: "" } },
      },
      metadata: { schemaVersion: 1 },
    } as unknown as StoredEvent;
    const { customer } = RULES.aggregates.byName;
    const rules = {
      ...RULES,
      aggregates: {
        ...RULES.aggregates,
        byName: { customer: { ...customer, identity: "customer" } },
      },
    } as ReconciliationRules;
    const wasIn = (category: string): AcceptedDeclaration => ({
      categories: {},
      fields: {
        "event:customer.CustomerRegistered:email": {
          categories: ["default"],
          acceptedAt: at(2),
          before: [{ categories: [category], acceptedAt: at(20) }],
        },
      },
    });
    for (const [category, expected] of [
      ["contact", KEPT],
      ["default", REMOVED],
    ] as const) {
      const args = { keys: [key("f-2")], stored: [registered], accepted: wasIn(category) };
      expect(await pruneIntention({ categories: ["contact"] }, args, rules)).toEqual(expected);
    }
  });

  // A prune opens no value, so nothing tells which field one stored in an older shape gives.
  it("keeps a forgetting's intention that may have reached, where any field was then, a value stored in an older shape", async () => {
    const stored = {
      aggregateType: "customer",
      aggregateId: "p-1",
      type: "CustomerRegistered",
      position: 1,
      timestamp: at(10),
      person: "p-1",
      payload: {
        mail: { $personal: { person: "p-1", category: "default", key: "f-2", iv: "", data: "" } },
      },
      metadata: { schemaVersion: 1 },
    } as unknown as StoredEvent;
    const { customer } = RULES.aggregates.byName;
    const shouted = ({ mail }: { readonly mail: string }) => ({ email: mail.toUpperCase() });
    const rules = {
      ...RULES,
      aggregates: {
        ...RULES.aggregates,
        byName: {
          customer: {
            ...customer,
            identity: "customer",
            eventsByType: {
              CustomerRegistered: {
                personal: { person: null, fields: ["email"], categories: {} },
                schemaVersion: 2,
                upcasts: [shouted],
              },
            },
          },
        },
      },
    } as unknown as ReconciliationRules;
    for (const [category, expected] of [
      ["contact", KEPT],
      ["default", REMOVED],
    ] as const) {
      const accepted: AcceptedDeclaration = {
        categories: {},
        fields: {
          "event:customer.CustomerRegistered:email": {
            categories: ["default"],
            acceptedAt: at(2),
            before: [{ categories: [category], acceptedAt: at(20) }],
          },
        },
      };
      const args = { keys: [key("f-2")], stored: [stored], accepted };
      expect(await pruneIntention({ categories: ["contact"] }, args, rules)).toEqual(expected);
    }
  });

  it("keeps a forgetting's intention that reached a value the database holds in the clear, though its field was renamed since", async () => {
    const stored = {
      aggregateType: "customer",
      aggregateId: "p-1",
      type: "CustomerRegistered",
      position: 1,
      timestamp: at(30),
      person: "p-1",
      payload: { mail: "ana@example.com" },
      metadata: { schemaVersion: 1 },
    } as unknown as StoredEvent;
    const field = "event:customer.CustomerRegistered:email";
    const { customer } = RULES.aggregates.byName;
    const rules = {
      ...RULES,
      categories: { ...RULES.categories, fields: new Map([[field, { category: "contact" }]]) },
      aggregates: {
        ...RULES.aggregates,
        byName: {
          customer: {
            ...customer,
            identity: "customer",
            eventsByType: {
              CustomerRegistered: {
                personal: { person: null, fields: ["email"], categories: { email: "contact" } },
                schemaVersion: 2,
                upcasts: [({ mail }: { readonly mail: string }) => ({ email: mail })],
              },
            },
          },
        },
      },
    } as unknown as ReconciliationRules;
    const accepted: AcceptedDeclaration = {
      categories: {},
      fields: { [field]: { categories: ["contact"], acceptedAt: at(2) } },
    };
    for (const [was, expected] of [
      ["mail", KEPT],
      ["phone", REMOVED],
    ] as const) {
      const origins = [
        { category: "contact", field: `event:customer.CustomerRegistered:${was}`, from: [null] },
      ];
      const intention = { categories: ["contact"], origins };
      const args = { stored: [stored], position: 1, accepted };
      expect(await pruneIntention(intention, args, rules)).toEqual(expected);
    }
  });

  it("keeps a forgetting's intention that names a category only newer code declares, which only that code can tell applied", async () => {
    const newer: ReconciliationRules = {
      ...RULES,
      categories: { ...RULES.categories, ahead: (name) => name === "billing" },
    };
    for (const intention of [{ categories: ["billing"] }, { categories: ["contact", "billing"] }]) {
      expect(await pruneIntention(intention, { keys: [key("f-1", "billing")] }, newer)).toEqual(
        KEPT,
      );
    }
  });

  it("keeps an intention that records a field, or a change of restrictions, only newer code knows, which only that code can tell applied", async () => {
    for (const intention of [
      { consent: { purpose: "marketing" } },
      { restriction: { type: "ProcessingRestrictionPaused", payload: { personId: "c-1" } } },
    ]) {
      expect(await pruneIntention(intention as never, { keys: [] })).toEqual(KEPT);
    }
  });

  it("removes a commit the database lacks that nothing applies once the latest restore counted tells it, and keeps it while it tells a restore or something applies", async () => {
    for (const [args, expected] of [
      [{ covered: Date.parse(at(2)) }, REMOVED],
      // Written at the time that restore was counted: what it lost.
      [{ covered: Date.parse(at(3)) }, REMOVED],
      [{ covered: Date.parse(at(4)) }, KEPT],
      [{ covered: Date.parse(at(2)), keys: [key("f-1")] }, KEPT],
    ] as const) {
      expect(await pruneIntention({ committed: undefined }, args)).toEqual(expected);
    }
  });

  it("removes a copy carried of a commit the database lacks that nothing applies, which tells no restore however late, and keeps it while something applies", async () => {
    const copy = {
      appliedAgain: { eventId: "e-0", forgottenAt: at(10), committed: true as const },
    };
    // Counted before the copy was made, after the commit it names.
    for (const [args, expected] of [
      [{ covered: Date.parse(at(4)) }, REMOVED],
      [{ covered: Date.parse(at(4)), keys: [key("f-1")] }, KEPT],
    ] as const) {
      expect(await pruneIntention(copy, args)).toEqual(expected);
    }
  });

  it("removes a retention's intention whose keys the retention would not have forgotten then, as the app's retention reads them", async () => {
    const idle = (days: number) => ({
      ...key("f-1", "contact"),
      // Before the intention, which `pruneIntention` dates `at(3)`.
      lastActiveAt: at(3 + days),
    });
    const only = (category: string | null): StoredRestriction => ({
      ground: "accuracy-contested",
      category,
      since: at(1),
      by: "r-1",
    });
    for (const [intention, args, expected] of [
      // Past `contact`'s 30 days, and recorded as the retention reads it: due.
      [{ categories: ["contact"] }, { keys: [idle(31)] }, KEPT],
      [{ categories: ["contact"] }, { keys: [idle(29)] }, REMOVED],
      // A restriction holds it only when it covers the category.
      [{ categories: ["contact"] }, { keys: [idle(31)], restrictions: [only("contact")] }, REMOVED],
      [{ categories: ["contact"] }, { keys: [idle(31)], restrictions: [only(null)] }, REMOVED],
      [{ categories: ["contact"] }, { keys: [idle(31)], restrictions: [only("default")] }, KEPT],
      // The person as a whole, under the app's retention, which this app does not set.
      [{ categories: null }, { keys: [idle(31)], person: { lastActiveAt: at(43) } }, REMOVED],
    ] as const) {
      expect(await pruneIntention({ reason: "retention", ...intention }, args)).toEqual(expected);
    }
  });

  it("removes a forgetting's intention whose keys a later forgetting destroyed in a ledger the database does not follow", async () => {
    const ledger = await landedLedgerWith([
      entry("1", 3, { committed: false, fingerprints: ["f-1"] }),
      entry("2", -1),
    ]);
    const { withStorage } = opening(database({ cursor: Date.parse(at(-1)) }));
    expect(
      await prune({
        ledger,
        forgotten: unknown,
        withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        followed: false,
      }),
    ).toEqual(REMOVED);
  });

  it("keeps a committed entry the database lacks, though the person holds no key it names", async () => {
    expect(await pruneIntention({ committed: undefined }, {})).toEqual(KEPT);
  });

  it("keeps an intention written where the database stood further than it stands now", async () => {
    const reached = { generation: 2, position: 10 };
    for (const [generation, position, expected] of [
      [2, 9, KEPT],
      [1, 50, KEPT],
      [2, 10, REMOVED],
      [2, 11, REMOVED],
      // Holding fewer events than then, however far the generation moved.
      [3, 0, KEPT],
      [3, 10, REMOVED],
    ] as const) {
      expect(await pruneIntention({ reached }, { generation, position })).toEqual(expected);
    }
  });

  it("keeps a restriction's intention whatever change the database holds after it, and removes it once the database holds its event", async () => {
    const change = (type: string, id: string, timestamp: string) =>
      ({ type, id, timestamp }) as unknown as StoredEvent;
    const restriction: LedgerRestriction = {
      type: PROCESSING_RESTRICTED_EVENT,
      payload: {
        personId: "p-1",
        ground: "accuracy-contested",
        categories: null,
        callsOff: [],
        restrictions: [{ ground: "accuracy-contested", categories: null, since: at(3) }],
      },
    };
    for (const [events, held, expected] of [
      [[], [], KEPT],
      [[change(PROCESSING_RESTRICTION_LIFTED_EVENT, "e-later", at(2))], [], KEPT],
      [[change(PROCESSING_RESTRICTED_EVENT, "e-9", at(3))], [], KEPT],
      [[change(PROCESSING_RESTRICTION_LIFTED_EVENT, "e-earlier", at(4))], [], KEPT],
      [[change(PROCESSING_RESTRICTED_EVENT, "e-1", at(3))], ["e-1"], REMOVED],
    ] as const) {
      expect(
        await pruneIntention({ restriction, fingerprints: undefined }, { events, held }),
      ).toEqual(expected);
    }
  });

  it("keeps a restriction's intention though the person is restricted the same already, and removes a lift's and an announcement's, which nothing applies", async () => {
    const ground = "accuracy-contested";
    const lifting = { personId: "p-1", grounds: [ground], categories: null } as const;
    const restricted: LedgerRestriction = {
      type: PROCESSING_RESTRICTED_EVENT,
      payload: {
        personId: "p-1",
        ground,
        categories: null,
        callsOff: [],
        restrictions: [{ ground, categories: null, since: at(3) }],
      },
    };
    const lifted: LedgerRestriction = {
      type: PROCESSING_RESTRICTION_LIFTED_EVENT,
      payload: { ...lifting, lifts: [], restrictions: [] },
    };
    const announced: LedgerRestriction = {
      type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
      payload: { ...lifting, liftsAt: at(-7), lifts: [], replaces: [] },
    };
    // Held since before the intention, by a change it was not planned on.
    const row: StoredRestriction = { ground, category: null, since: at(4), by: "r-1" };
    for (const [restriction, rows, expected] of [
      [restricted, [], KEPT],
      [restricted, [row], KEPT],
      [lifted, [row], REMOVED],
      [lifted, [], REMOVED],
      [announced, [row], REMOVED],
      [announced, [], REMOVED],
    ] as const) {
      expect(
        await pruneIntention({ restriction, fingerprints: undefined }, { restrictions: rows }),
      ).toEqual(expected);
    }
  });

  it("removes a redaction's intention once it would make no field unreadable, as the app's aggregates mark them", async () => {
    const sealed = (person: string, fingerprint: string) => ({
      $personal: { person, key: fingerprint, iv: "iv", data: "data" },
    });
    const registered = (email: unknown, type = "CustomerRegistered") =>
      ({
        id: "c-1",
        aggregateType: "customer",
        aggregateId: "c-1",
        type,
        person: "p-1",
        payload: { customerId: "c-1", email },
        metadata: { schemaVersion: 1 },
      }) as unknown as StoredEvent;
    const redaction = {
      events: [
        {
          id: "c-1",
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "CustomerRegistered",
          fields: ["email", "customerId"],
        },
      ],
    };
    for (const [stored, keys, expected] of [
      [[registered(sealed("p-1", "f-1"))], [key("f-1")], KEPT],
      // Kept past a forgetting, it still opens what it sealed.
      [[registered(sealed("p-1", "f-1"))], [key("f-1", "default", at(10))], KEPT],
      [[registered("ana@example.com")], [], KEPT],
      // Its key gone, or sealed for good by a redaction since, it reads as redacted already.
      [[registered(sealed("p-1", "f-1"))], [], REMOVED],
      [[registered(sealed("p-1", "f-1"))], [key("f-2")], REMOVED],
      [[registered(sealed("p-2", "f-1"))], [key("f-1")], REMOVED],
      [[registered(null)], [key("f-1")], REMOVED],
      [[registered(sealed("p-1", "f-1"), "CustomerRenamed")], [key("f-1")], REMOVED],
      [
        [{ ...registered(sealed("p-1", "f-1")), person: "p-2" } as StoredEvent],
        [key("f-1")],
        REMOVED,
      ],
      [[], [key("f-1")], REMOVED],
    ] as const) {
      expect(
        await pruneIntention({ redaction, fingerprints: undefined }, { stored, keys }),
      ).toEqual(expected);
    }
  });

  it("removes a redaction's intention, with its withdrawal, once the ledger holds that its transaction refused it", async () => {
    const intention = entry("1", 3, {
      committed: false,
      redaction: {
        events: [
          {
            id: "c-1",
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "CustomerRegistered",
            fields: ["email"],
          },
        ],
      },
    });
    const registered = {
      id: "c-1",
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "CustomerRegistered",
      person: "p-1",
      payload: {
        customerId: "c-1",
        email: { $personal: { person: "p-1", key: "f-1", iv: "iv", data: "data" } },
      },
      metadata: { schemaVersion: 1 },
    } as unknown as StoredEvent;
    const held = { stored: [registered], keys: [key("f-1")] };
    const pruned = async (
      entries: readonly ForgetLedgerEntry[],
      refused: readonly string[] = [],
    ) => {
      const ledger = await landedLedgerWith([...entries, entry("2", -1)]);
      return prune({
        ledger,
        forgotten: unknown,
        withStorage: opening(database({ ...held, refused })).withStorage,
        keepForMs: KEEP_FOR_MS,
        now: NOW,
        rules: () => RULES,
      });
    };

    expect(await pruned([intention])).toEqual(KEPT);
    expect(await pruned([intention, { ...withdrawalOf(intention), committed: false }])).toEqual({
      ...REMOVED,
      entries: 2,
    });
    // Its refusal row in the database, though the ledger never took the withdrawal.
    expect(await pruned([intention], [intention.eventId])).toEqual(REMOVED);
  });
});

// A database without Bounda's tables decides nothing with the app's rules.
// What a reconciliation that read the ledger from `readFrom` on would read, as a stub of where it
// reads: an entry held there at its own time, or one a record from then on applied.
const readsFrom = (ledger: Pick<ForgetLedger, "read">, readFrom: string): ReconciledReads => ({
  reads: async ({ eventId, forgottenAt }) =>
    (await ledger.read({ limit: Number.MAX_SAFE_INTEGER })).some(
      (held) =>
        held.forgottenAt >= readFrom &&
        ((held.eventId === eventId && held.forgottenAt === forgottenAt) ||
          held.appliedAgain?.eventId === eventId),
    ),
});

const NO_TABLES = (): ReconciliationRules => {
  throw new Error("no rules are read for a database without tables");
};

describe("a refused redaction in a database without Bounda's tables", () => {
  it("is listed neither as its intention nor as its withdrawal, though one alone is", async () => {
    const intention = entry("1", 5, {
      redaction: {
        events: [
          {
            id: "c-1",
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "CustomerRegistered",
            fields: ["email"],
          },
        ],
      },
      committed: false,
    });
    const listed = async (entries: readonly ForgetLedgerEntry[]) =>
      strandedEntries({
        storage: null,
        rules: NO_TABLES,
        now: NOW,
        ledger: await landedLedgerWith(entries),
        reads: { reads: async () => false },
        limit: 10,
      });

    expect(await listed([intention, { ...withdrawalOf(intention), committed: false }])).toEqual([]);
    expect(await listed([intention])).toEqual([intention]);
  });
});

describe("a lift whose application by hand stopped once it recorded it", () => {
  it("is listed again while its record names it no read commit, since the reconciliation commits nothing of that record, and no more once the record names one or is committed", async () => {
    const lift = entry("1", 5, {
      restriction: {
        type: PROCESSING_RESTRICTION_LIFTED_EVENT,
        payload: {
          personId: "p-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [{ by: "e-0", ground: "legal-claims", category: null }],
          restrictions: [],
        },
      },
    });
    const record = entry("1", 1, {
      eventId: "r-1",
      ...(lift.restriction === undefined ? {} : { restriction: lift.restriction }),
      appliedAgain: { eventId: lift.eventId, forgottenAt: lift.forgottenAt },
    });
    const listed = async (named: ForgetLedgerEntry) =>
      strandedEntries({
        storage: null,
        rules: NO_TABLES,
        now: NOW,
        ledger: await landedLedgerWith([lift]),
        reads: await reconciledReadsOf({
          ledger: await landedLedgerWith([named]),
          checkpoints: null,
        }),
        limit: 10,
      });
    expect(await listed({ ...record, committed: false })).toEqual([lift]);
    expect(await listed(record)).toEqual([]);
    expect(
      await listed({
        ...record,
        committed: false,
        appliedAgain: { eventId: lift.eventId, forgottenAt: lift.forgottenAt, committed: true },
      }),
    ).toEqual([]);
  });
});

describe("entries kept in a ledger the database does not follow", () => {
  const first = entry("1", 5);
  const second = entry("2", 3);
  const third = entry("3", 3, { eventId: "e-3b" });
  const young = entry("4", -1);
  // Exactly keepFor old, as the younger ones, is not asked.
  const atCutoff = entry("5", 0);
  const kept: readonly ForgetLedgerEntry[] = [first, second, third, atCutoff, young];

  it("are read by no app when the ledger the configuration names lacks one older than keepFor, from where the prune stopped, or holds it before where the reconciliation reads", async () => {
    const cases: readonly (readonly [
      readonly ForgetLedgerEntry[],
      string,
      string,
      number,
      boolean,
    ])[] = [
      [kept, at(5), at(6), 1, true],
      [[second, third], at(3), at(6), 1, true],
      // Younger than keepFor, or older than where the prune stopped: not asked.
      [[first, second, third], at(5), at(6), 1, true],
      [[second, third, young], at(3), at(6), 100, true],
      [[first, third], at(5), at(6), 100, false],
      [[first, second], at(5), at(6), 1, false],
      // At the same time, another id, before or after it.
      [[first, entry("2", 3, { eventId: "e-1" }), third], at(5), at(6), 1, false],
      [[first, entry("2", 3, { eventId: "e-9" }), third], at(5), at(6), 1, false],
      [[first, entry("x", 4), second, third], at(5), at(6), 1, true],
      [[], at(-2), at(6), 100, true],
      // Before what the reconciliation reads again, it is read nowhere.
      [kept, at(5), at(4), 100, false],
      [kept, at(3), at(3), 100, true],
      // Another entry of another time comes next: it is not there.
      [[first, young], at(5), at(6), 100, false],
    ];
    for (const [named, before, readFrom, pageSize, expected] of cases) {
      const stranded = await strandedEntries({
        storage: null,
        rules: NO_TABLES,
        now: NOW,
        ledger: await landedLedgerWith(kept),
        reads: readsFrom(await landedLedgerWith(named), readFrom),
        after: { forgottenAt: before, eventId: "" },
        until: CUTOFF,
        limit: 1,
        pageSize,
      });
      expect(stranded.length === 0).toBe(expected);
    }
  });
});

describe("entries no app of the tenant applies", () => {
  const applies = entry("1", 5, { fingerprints: ["f-1"] });
  const later = entry("1", 3, { eventId: "e-1b", fingerprints: ["f-1"] });
  const nobody = entry("2", 4);
  const retained = entry("1", 4, { eventId: "e-1c", reason: "retention" });
  const storage = database({ keys: [key("f-1")] });

  // `named`, the ledger the configuration names, `null` when `ledger` is that one.
  const stranded = async ({
    readFrom,
    named,
    ...args
  }: Partial<Omit<Parameters<typeof strandedEntries>[0], "reads">> &
    Pick<Parameters<typeof strandedEntries>[0], "ledger"> & {
      readonly named: Pick<ForgetLedger, "read"> | null;
      readonly readFrom: string;
    }) =>
    (
      await strandedEntries({
        storage,
        rules: () => RULES,
        now: NOW,
        limit: Number.POSITIVE_INFINITY,
        reads: readsFrom(named ?? args.ledger, readFrom),
        ...args,
      })
    ).map(({ eventId }) => eventId);

  it("lists, in the ledger the configuration names, those before where its reconciliation reads that something still applies", async () => {
    const ledger = await landedLedgerWith([applies, nobody, retained, later]);
    expect(await stranded({ ledger, named: null, readFrom: at(-1) })).toEqual(["e-1", "e-1b"]);
    expect(await stranded({ ledger, named: null, readFrom: at(4) })).toEqual(["e-1"]);
    expect(await stranded({ ledger, named: null, readFrom: at(4), until: at(5) })).toEqual([]);
    // Read again from before what is asked: what the reconciliation reads is not stranded.
    expect(await stranded({ ledger, named: null, readFrom: at(4), until: at(-1) })).toEqual([
      "e-1",
    ]);
    expect(await stranded({ ledger, named: null, readFrom: at(-1), limit: 1 })).toEqual(["e-1"]);
    // What the database holds is applied.
    expect(
      await stranded({
        ledger,
        named: null,
        readFrom: at(-1),
        storage: database({ keys: [key("f-1")], held: ["e-1"] }),
      }),
    ).toEqual(["e-1b"]);
  });

  it("reads the ledger a page at a time, up to the first short one", async () => {
    const held = await landedLedgerWith([applies, nobody, retained, later]);
    const reads: Parameters<ForgetLedger["read"]>[0][] = [];
    const ledger = {
      ...held,
      read: (args: Parameters<ForgetLedger["read"]>[0]) => {
        called(reads, args);
        return held.read(args);
      },
    };
    expect(await stranded({ ledger, named: held, readFrom: at(-1), pageSize: 3 })).toEqual([
      "e-1",
      "e-1b",
    ]);
    expect(reads).toHaveLength(2);
  });

  it("lists a record of a hand application by what it applied, as it sits in the ledger", async () => {
    const record: ForgetLedgerEntry = {
      ...applies,
      eventId: "r-1",
      forgottenAt: at(2),
      appliedAgain: { eventId: applies.eventId, forgottenAt: at(40) },
    };
    const ledger = await landedLedgerWith([record]);
    expect(await stranded({ ledger, named: await landedLedgerWith([]), readFrom: at(6) })).toEqual([
      "r-1",
    ]);
    expect(
      await stranded({
        ledger,
        named: await landedLedgerWith([]),
        readFrom: at(6),
        storage: database({ keys: [key("f-1")], held: ["e-1"] }),
      }),
    ).toEqual([]);
    // Nothing applies it: the person holds no key it names.
    expect(
      await stranded({
        ledger,
        named: await landedLedgerWith([]),
        readFrom: at(6),
        storage: database(),
      }),
    ).toEqual([]);
    // Where the reconciliation reads the ledger the configuration names, by where the record sits.
    expect(
      await stranded({ ledger, named: await landedLedgerWith([record]), readFrom: at(3) }),
    ).toEqual([]);
  });

  it("lists no entry a record of its application names where the reconciliation reads, whatever the entry's time", async () => {
    const record: ForgetLedgerEntry = {
      ...applies,
      eventId: "r-1",
      forgottenAt: at(2),
      appliedAgain: { eventId: applies.eventId, forgottenAt: applies.forgottenAt },
    };
    // In the ledger the configuration names, its record read from readFrom on.
    const own = await landedLedgerWith([applies, record]);
    expect(await stranded({ ledger: own, named: null, readFrom: at(3) })).toEqual([]);
    // Read past the record too, both are stranded.
    expect(await stranded({ ledger: own, named: null, readFrom: at(1) })).toEqual(["e-1", "r-1"]);
    // In another store, the ledger the configuration names holding the record.
    const left = await landedLedgerWith([applies]);
    expect(
      await stranded({ ledger: left, named: await landedLedgerWith([record]), readFrom: at(3) }),
    ).toEqual([]);
    expect(
      await stranded({ ledger: left, named: await landedLedgerWith([record]), readFrom: at(1) }),
    ).toEqual(["e-1"]);
  });

  it("lists no disclosure the database holds", async () => {
    const disclosed = entry("1", 5, { disclosure: DISCLOSURE, committed: false });
    const ledger = await landedLedgerWith([disclosed]);
    expect(
      await stranded({
        ledger,
        named: await landedLedgerWith([]),
        readFrom: at(6),
        storage: database({
          disclosures: [{ ...{ person: "p-1", ...DISCLOSURE }, firstAt: at(5), lastAt: at(5) }],
        }),
      }),
    ).toEqual([]);
    expect(await stranded({ ledger, named: await landedLedgerWith([]), readFrom: at(6) })).toEqual([
      "e-1",
    ]);
  });

  it("lists no disclosure made by a port since renamed that the database holds under either key", async () => {
    const disclosed = entry("1", 5, { disclosure: DISCLOSURE, committed: false });
    const ledger = await landedLedgerWith([disclosed]);
    const addressOf: CurrentAddressFunction = (address) =>
      address.port === "mailer" ? { ...address, port: "newsletter" } : address;
    const renamed = { ...RULES, addressOf };
    const under = (port: string) =>
      database({
        disclosures: [{ ...{ person: "p-1", ...DISCLOSURE, port }, firstAt: at(5), lastAt: at(5) }],
      });
    const listed = async (port: string, rules: ReconciliationRules) =>
      stranded({
        ledger,
        named: await landedLedgerWith([]),
        readFrom: at(6),
        storage: under(port),
        rules: () => rules,
      });

    // Not moved yet, as a frozen tenant's store keeps it; and moved, kept apart or joined.
    expect(await listed("mailer", renamed)).toEqual([]);
    expect(await listed("newsletter", renamed)).toEqual([]);
    // Under the new key, to code that knows no rename, it is another port's.
    expect(await listed("newsletter", RULES)).toEqual(["e-1"]);
  });

  it("lists, in another store, those the ledger the configuration names lacks, or holds only before where its reconciliation reads", async () => {
    const ledger = await landedLedgerWith([applies, nobody, retained, later]);
    expect(
      await stranded({ ledger, named: await landedLedgerWith([later]), readFrom: at(6) }),
    ).toEqual(["e-1"]);
    expect(
      await stranded({ ledger, named: await landedLedgerWith([applies, later]), readFrom: at(4) }),
    ).toEqual(["e-1"]);
    expect(
      await stranded({
        ledger,
        named: await landedLedgerWith([later]),
        readFrom: at(6),
        after: { forgottenAt: at(4), eventId: "" },
      }),
    ).toEqual([]);
  });
});
