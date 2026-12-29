import { beforeEach, describe, expect, it } from "vitest";
import { resolveConfig } from "../../config/schema.ts";
import type { TenantConfigArgs } from "../../config/types.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { gdpr } from "../../kernel/laws/gdpr.ts";
import { defineForgetLedger } from "../../kernel/personal-data/forget-ledger.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowIn } from "../../kernel/personal-data/landing.ts";
import {
  clearLedgersLeft,
  discloseLeftAgain,
  reachLedgersLeft,
} from "../../kernel/personal-data/ledgers-left.ts";
import { memory } from "../../memory/index.ts";
import {
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerMark,
  type ForgetLedgerPosition,
  LANDED_PER_MS,
  type LandedForgetLedgerEntry,
} from "../storage/forget-ledger.ts";
import type { TenantFence } from "../storage/tenant-fence.ts";

export interface ForgetLedgerContractArgs {
  /**
   * An empty backing store, as what opens a ledger for each tenant over it.
   */
  readonly create: () => Promise<(tenant: string) => Promise<ForgetLedger>>;
}

export interface ForgetLedgerContractFunction {
  (args: ForgetLedgerContractArgs): void;
}

const entry = (
  personId: string,
  eventId: string,
  minute: number,
  categories: readonly string[] | null = null,
): ForgetLedgerEntry => ({
  personId,
  eventId,
  forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, minute)).toISOString(),
  categories,
  reason: "requested",
  fingerprints: [`k-${personId}`],
});

const FROZEN: TenantFence = {
  state: "frozen",
  tenant: "acme",
  since: new Date(Date.UTC(2026, 10, 7, 13)).toISOString(),
};
const FORGOTTEN: TenantFence = { ...FROZEN, state: "forgotten" };

// A value raised under a mark some seconds into the day.
const mark = (value: number, second: number): ForgetLedgerMark => ({
  value,
  raisedAt: new Date(Date.UTC(2026, 10, 7, 12, 0, second)).toISOString(),
});

const highest = async (ledger: ForgetLedger, name: string): Promise<number> =>
  (await ledger.readMark(name))[0]?.value ?? 0;
const LATER = new Date(Date.UTC(2026, 10, 7, 14)).toISOString();

const landedAll = async (ledger: ForgetLedger, limit = 2): Promise<LandedForgetLedgerEntry[]> => {
  const all: LandedForgetLedgerEntry[] = [];
  for (;;) {
    const last = all.at(-1);
    const page = await ledger.readLanded({ limit, ...(last === undefined ? {} : { after: last }) });
    all.push(...page);
    if (page.length < limit) return all;
  }
};

const readAll = async (ledger: ForgetLedger, limit = 2): Promise<ForgetLedgerEntry[]> => {
  const all: ForgetLedgerEntry[] = [];
  for (;;) {
    const last = all.at(-1);
    const page = await ledger.read({ limit, ...(last === undefined ? {} : { after: last }) });
    all.push(...page);
    if (page.length < limit) return all;
  }
};

/**
 * The behaviour every forget ledger must exhibit. Call it inside a `describe` of the ledger's
 * test file with a factory that empties a store and opens ledgers over it.
 */
export const forgetLedgerContract: ForgetLedgerContractFunction = ({ create }) => {
  describe("forget ledger contract", () => {
    let ledgerFor: (tenant: string) => Promise<ForgetLedger>;
    let ledger: ForgetLedger;

    beforeEach(async () => {
      ledgerFor = await create();
      ledger = await ledgerFor("tenant-a");
    });

    it("shows every write it accepted to the next read, from a handle opened after it, and declares no delay", async () => {
      expect(ledger).not.toHaveProperty("visibilityDelayMs");
      const intended: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      await ledger.append([intended]);
      expect(await (await ledgerFor("tenant-a")).read({ limit: 10 })).toEqual([intended]);
      const { committed: _, ...committed } = intended;
      await ledger.append([committed, entry("c-2", "e-2", 2)]);
      const fresh = await ledgerFor("tenant-a");
      expect(await fresh.read({ limit: 10 })).toEqual([committed, entry("c-2", "e-2", 2)]);
      expect(
        (await fresh.readLanded({ limit: 10 })).map(({ eventId, committed: kept }) => [
          eventId,
          kept,
        ]),
      ).toEqual([
        ["e-1", undefined],
        ["e-2", undefined],
      ]);
      await ledger.raiseMark("restore:generation", mark(4, 1));
      expect(await (await ledgerFor("tenant-a")).readMark("restore:generation")).toEqual([
        mark(4, 1),
      ]);
      if (ledger.prune !== undefined) {
        await ledger.prune({ before: entry("c-2", "e-2", 2).forgottenAt });
        expect(await (await ledgerFor("tenant-a")).read({ limit: 10 })).toEqual([
          entry("c-2", "e-2", 2),
        ]);
      }
      await ledger.fence.set(FROZEN);
      expect(await (await ledgerFor("tenant-a")).fence.read()).toEqual(FROZEN);
      await ledger.fence.set({ state: "open" });
      while (!(await ledger.clear()));
      const cleared = await ledgerFor("tenant-a");
      expect(await cleared.read({ limit: 10 })).toEqual([]);
      expect(await cleared.readMark("restore:generation")).toEqual([]);
    });

    it("keeps the categories each forgetting asked for, none for a person forgotten as a whole", async () => {
      const entries = [
        entry("p-1", "e-1", 1),
        entry("p-2", "e-2", 2, ["marketing"]),
        entry("p-3", "e-3", 3, ["marketing", "invoices"]),
        entry("p-4", "e-4", 4, []),
      ];
      await ledger.append(entries);
      expect(await readAll(ledger, 10)).toEqual(entries);
    });

    it("keeps the reason each forgetting was asked with", async () => {
      const entries: ForgetLedgerEntry[] = [
        entry("p-1", "e-1", 1),
        { ...entry("p-2", "e-2", 2, ["marketing"]), reason: "objection" },
        { ...entry("p-3", "e-3", 3, ["marketing"]), reason: "retention" },
      ];
      await ledger.append(entries);
      expect((await readAll(ledger, 10)).map(({ reason }) => reason)).toEqual([
        "requested",
        "objection",
        "retention",
      ]);
    });

    it("keeps the change of restrictions an entry records, in order with the forgettings", async () => {
      const restrictions = Array.from({ length: 40 }, (_, index) => ({
        ground: "accuracy-contested" as const,
        categories: [`category-with-a-long-name-${index}`],
        since: "2026-11-07T12:00:00.000Z",
      }));
      const entries: ForgetLedgerEntry[] = [
        entry("p-1", "e-1", 1),
        {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 2)).toISOString(),
          categories: null,
          reason: "requested",
          restriction: {
            type: "ProcessingRestricted",
            payload: {
              personId: "p-2",
              ground: "accuracy-contested",
              categories: restrictions.flatMap(({ categories }) => categories),
              callsOff: [],
              restrictions,
            },
          },
        },
        {
          personId: "p-2",
          eventId: "e-3",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 3)).toISOString(),
          categories: null,
          reason: "requested",
          restriction: {
            type: "ProcessingRestrictionLiftAnnounced",
            payload: {
              personId: "p-2",
              grounds: ["accuracy-contested"],
              categories: null,
              lifts: [],
              replaces: [],
              liftsAt: "2026-11-14T12:03:00.000Z",
            },
          },
        },
      ];
      await ledger.append(entries);
      expect(await readAll(ledger, 10)).toEqual(entries);
    });

    it("keeps the redaction an entry records, however many events it names, with the schema version each names its fields in, and the current shape's names beside", async () => {
      const events = Array.from({ length: 40 }, (_, index) => ({
        id: `event-with-a-long-id-${index}`,
        aggregateType: "customer",
        aggregateId: "p-2",
        type: "CustomerRegistered",
        fields: ["email", "phone"],
        ...(index % 2 === 0 ? { schemaVersion: index + 1 } : {}),
        ...(index % 4 === 0 ? { current: { schemaVersion: index + 2, fields: ["contact"] } } : {}),
      }));
      const entries: ForgetLedgerEntry[] = [
        entry("p-1", "e-1", 1),
        {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 2)).toISOString(),
          categories: null,
          reason: "requested",
          redaction: { events },
        },
        {
          personId: "p-3",
          eventId: "e-3",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 3)).toISOString(),
          categories: null,
          reason: "requested",
          redaction: { events: events.slice(0, 1) },
        },
      ];
      await ledger.append(entries);
      expect(await readAll(ledger, 10)).toEqual(entries);
    });

    it("keeps the withdrawal of a refused redaction, one of no event under its intention's id a millisecond after it, past those its id sorts after, and prunes it no earlier than the intention", async () => {
      const at = new Date(Date.UTC(2026, 10, 7, 12, 2)).toISOString();
      const withdrawnAt = new Date(Date.UTC(2026, 10, 7, 12, 2, 0, 1)).toISOString();
      const intention: ForgetLedgerEntry = {
        personId: "p-2",
        eventId: "e-2",
        forgottenAt: at,
        categories: null,
        reason: "requested",
        redaction: {
          events: [
            {
              id: "event-1",
              aggregateType: "customer",
              aggregateId: "p-2",
              type: "CustomerRegistered",
              fields: ["email"],
            },
          ],
        },
        committed: false,
      };
      const withdrawal: ForgetLedgerEntry = {
        ...intention,
        eventId: "e-2:refused",
        forgottenAt: withdrawnAt,
        redaction: { events: [] },
      };
      // Ids that sort, by code point, between the intention's and its withdrawal's, at its time.
      const between = ["e-2-0", "e-20"].map((eventId) => ({
        ...entry("p-3", eventId, 2),
        forgottenAt: withdrawnAt,
      }));
      await ledger.append([withdrawal, ...between, entry("p-1", "e-1", 1), intention]);
      const kept = [entry("p-1", "e-1", 1), intention, ...between, withdrawal];
      expect(await readAll(ledger)).toEqual(kept);
      expect((await landedAll(ledger)).map(({ landed: _, ...held }) => held)).toEqual(
        expect.arrayContaining(kept),
      );
      if (ledger.prune === undefined) return;
      expect(await ledger.prune({ before: at })).toBe(1);
      expect(await ledger.prune({ before: withdrawnAt })).toBe(1);
      expect(await readAll(ledger)).toEqual([...between, withdrawal]);
      expect(await ledger.prune({ before: LATER })).toBe(3);
      expect(await ledger.read({ limit: 10 })).toEqual([]);
    });

    it("keeps the disclosure an entry records", async () => {
      const entries: ForgetLedgerEntry[] = [
        entry("p-1", "e-1", 1),
        {
          personId: "p-2",
          eventId: "e-2",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 2)).toISOString(),
          categories: null,
          reason: "requested",
          disclosure: {
            port: "customer.mailer",
            implementation: "mailchimp",
            recipient: "Mailchimp",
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
            country: "US",
            category: "contact",
          },
        },
        {
          personId: "p-3",
          eventId: "e-3",
          forgottenAt: new Date(Date.UTC(2026, 10, 7, 12, 3)).toISOString(),
          categories: null,
          reason: "requested",
          disclosure: {
            port: "order.crm",
            implementation: "brevo",
            recipient: "Brevo",
            laws: { gdpr: { kind: "third-party", transfer: null } },
            country: "FR",
            category: "default",
          },
        },
      ];
      await ledger.append(entries);
      expect(await readAll(ledger, 10)).toEqual(entries);
    });

    it("reads nothing from an empty ledger", async () => {
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      expect(
        await ledger.read({
          after: { forgottenAt: entry("c-1", "e-1", 0).forgottenAt, eventId: "" },
          limit: 10,
        }),
      ).toEqual([]);
    });

    it("reads entries in order of time, then of event id, whatever order they came in", async () => {
      await ledger.append([entry("c-3", "e-9", 5), entry("c-1", "e-2", 1)]);
      await ledger.append([entry("c-2", "e-10", 5), entry("c-4", "e-1", 1)]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        entry("c-4", "e-1", 1),
        entry("c-1", "e-2", 1),
        entry("c-2", "e-10", 5),
        entry("c-3", "e-9", 5),
      ]);
    });

    it("orders event ids and tenants by code point, a read past a position and a person's too", async () => {
      // In code point order, which neither UTF-16 nor a locale's collation follows.
      const byCodePoint = ["B", "a", "é", "！", "\u{1F600}"];
      const shuffled = ["é", "\u{1F600}", "a", "！", "B"];
      await ledger.append(shuffled.map((eventId) => entry("c-1", eventId, 1)));
      const ordered = byCodePoint.map((eventId) => entry("c-1", eventId, 1));
      expect(await readAll(ledger)).toEqual(ordered);
      expect(
        await ledger.read({ personId: "c-1", after: ordered[2] as ForgetLedgerEntry, limit: 10 }),
      ).toEqual(ordered.slice(3));
      if (ledger.tenants === undefined) return;
      for (const tenant of shuffled)
        await (await ledgerFor(tenant)).append([entry("c-1", "e-1", 1)]);
      expect(await ledger.tenants()).toEqual(["B", "a", "tenant-a", "é", "！", "\u{1F600}"]);
    });

    it("reads past a position in bounded pages, the position's own entry left out", async () => {
      const entries = [1, 2, 3, 4, 5].map((minute) => entry(`c-${minute}`, `e-${minute}`, minute));
      await ledger.append(entries);
      expect(await readAll(ledger)).toEqual(entries);
      expect(await ledger.read({ after: entries[1] as ForgetLedgerEntry, limit: 2 })).toEqual(
        entries.slice(2, 4),
      );
      expect(
        await ledger.read({
          after: { forgottenAt: (entries[2] as ForgetLedgerEntry).forgottenAt, eventId: "" },
          limit: 10,
        }),
      ).toEqual(entries.slice(2));
      expect(await ledger.read({ after: entries[4] as ForgetLedgerEntry, limit: 2 })).toEqual([]);
    });

    it("keeps an event's entry once, however often it is appended", async () => {
      await ledger.append([entry("c-1", "e-1", 1)]);
      await ledger.append([entry("c-1", "e-1", 1), entry("c-2", "e-2", 2)]);
      await ledger.append([entry("c-1", "e-1", 1)]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        entry("c-1", "e-1", 1),
        entry("c-2", "e-2", 2),
      ]);
    });

    it("keeps an intention uncommitted however often it is appended until its committed copy comes, and committed for good after", async () => {
      const intention: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      await ledger.append([intention]);
      await ledger.append([intention]);
      await ledger.append([{ ...entry("c-2", "e-2", 2), committed: false }]);
      await ledger.append([{ ...entry("c-2", "e-2", 2), committed: false }, intention]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        intention,
        { ...entry("c-2", "e-2", 2), committed: false },
      ]);
      await ledger.append([entry("c-1", "e-1", 1)]);
      await ledger.append([intention]);
      const [read] = await ledger.read({ limit: 10 });
      expect(read).toEqual(entry("c-1", "e-1", 1));
      expect(read).not.toHaveProperty("committed");
      expect(read).not.toHaveProperty("restriction");
    });

    it("keeps where the database stood with an intention, as large as a position gets, and reads it committed after", async () => {
      const reached = { position: Number.MAX_SAFE_INTEGER, generation: 3 };
      const intention: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false, reached };
      await ledger.append([intention]);
      expect(await ledger.read({ limit: 10 })).toEqual([intention]);
      await ledger.append([entry("c-1", "e-1", 1)]);
      const [read] = await ledger.read({ limit: 10 });
      expect(read).not.toHaveProperty("committed");
      expect(read).toMatchObject(entry("c-1", "e-1", 1));
    });

    it("keeps committed an entry appended committed and as an intention in one call, either way round", async () => {
      const first: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      const second: ForgetLedgerEntry = { ...entry("c-2", "e-2", 2), committed: false };
      await ledger.append([first, entry("c-1", "e-1", 1)]);
      await ledger.append([entry("c-2", "e-2", 2), second]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        entry("c-1", "e-1", 1),
        entry("c-2", "e-2", 2),
      ]);
    });

    it("keeps of an intention turned committed the change of restrictions the entry that turned it names, in one call or two, and nothing of what is appended after", async () => {
      // Asked naming no lift, and committed calling off those in `callsOff`, announced since.
      const restricted = (
        eventId: string,
        minute: number,
        callsOff: readonly string[],
      ): ForgetLedgerEntry => ({
        ...entry("c-1", eventId, minute),
        restriction: {
          type: "ProcessingRestricted",
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: null,
            callsOff,
            restrictions: [],
          },
        },
      });
      const asked = (eventId: string, minute: number): ForgetLedgerEntry => ({
        ...restricted(eventId, minute, []),
        committed: false,
      });
      await ledger.append([asked("e-1", 1)]);
      await ledger.append([restricted("e-1", 1, ["a-1"])]);
      await ledger.append([asked("e-2", 2), restricted("e-2", 2, ["a-2"])]);
      await ledger.append([restricted("e-3", 3, ["a-3"]), asked("e-3", 3)]);
      // Turned by an entry that names no change, it keeps the one it was asked with.
      await ledger.append([asked("e-4", 4)]);
      await ledger.append([entry("c-1", "e-4", 4)]);
      await ledger.append([asked("e-5", 5), entry("c-1", "e-5", 5)]);
      // Appended committed twice in one call, it is the first.
      await ledger.append([restricted("e-6", 6, ["a-6"]), restricted("e-6", 6, ["a-7"])]);
      const committed = [
        restricted("e-1", 1, ["a-1"]),
        restricted("e-2", 2, ["a-2"]),
        restricted("e-3", 3, ["a-3"]),
        restricted("e-4", 4, []),
        restricted("e-5", 5, []),
        restricted("e-6", 6, ["a-6"]),
      ];
      expect(await ledger.read({ limit: 10 })).toEqual(committed);
      await ledger.append([
        asked("e-1", 1),
        restricted("e-2", 2, []),
        restricted("e-3", 3, ["a-9"]),
        restricted("e-4", 4, ["a-4"]),
      ]);
      expect(await ledger.read({ limit: 10 })).toEqual(committed);
    });

    it("keeps who asked for each change of restrictions, through its commit, and nobody for one asked by nobody named", async () => {
      const restricted = (eventId: string, minute: number): ForgetLedgerEntry => ({
        ...entry("c-1", eventId, minute),
        restriction: {
          type: "ProcessingRestricted",
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: null,
            callsOff: [],
            restrictions: [],
          },
        },
      });
      await ledger.append([{ ...restricted("e-1", 1), actor: "ops-ana", committed: false }]);
      await ledger.append([{ ...restricted("e-1", 1), actor: "ops-ana" }]);
      await ledger.append([{ ...restricted("e-2", 2), committed: false }]);
      await ledger.append([restricted("e-2", 2)]);
      await ledger.append([{ ...restricted("e-3", 3), actor: "ops-bo" }]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        { ...restricted("e-1", 1), actor: "ops-ana" },
        restricted("e-2", 2),
        { ...restricted("e-3", 3), actor: "ops-bo" },
      ]);
    });

    it("keeps each entry's reason and the keys it names, none, or none recorded", async () => {
      const retained: ForgetLedgerEntry = {
        ...entry("c-1", "e-1", 1),
        reason: "retention",
        fingerprints: ["k-1", "k-2"],
      };
      const keyless: ForgetLedgerEntry = { ...entry("c-2", "e-2", 2), fingerprints: [] };
      const { fingerprints: _, ...unrecorded } = entry("c-3", "e-3", 3);
      await ledger.append([retained, keyless, unrecorded]);
      const read = await ledger.read({ limit: 10 });
      expect(read).toEqual([retained, keyless, unrecorded]);
      expect(read[2]).not.toHaveProperty("fingerprints");
    });

    it("reads one person's entries alone, in its order, past a position in bounded pages, the position another person's or its own", async () => {
      const entries = [
        entry("c-2", "e-1", 1),
        entry("c-1", "e-3", 1),
        entry("c-1", "e-2", 2),
        entry("c-2", "e-4", 2),
        entry("c-1", "e-5", 3),
        entry("c-3", "e-6", 4),
        entry("c-1", "e-7", 5),
      ];
      await ledger.append(entries);
      await (await ledgerFor("tenant-b")).append([entry("c-1", "e-8", 1)]);
      const ofC1 = entries.filter(({ personId }) => personId === "c-1");
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual(ofC1);
      const paged: ForgetLedgerEntry[] = [];
      for (;;) {
        const last = paged.at(-1);
        const page = await ledger.read({
          personId: "c-1",
          limit: 2,
          ...(last === undefined ? {} : { after: last }),
        });
        paged.push(...page);
        if (page.length < 2) break;
      }
      expect(paged).toEqual(ofC1);
      expect(
        await ledger.read({ personId: "c-1", after: entries[3] as ForgetLedgerEntry, limit: 10 }),
      ).toEqual(ofC1.slice(2));
      expect(
        await ledger.read({ personId: "c-1", after: entries[1] as ForgetLedgerEntry, limit: 1 }),
      ).toEqual([entries[2]]);
      expect(
        await ledger.read({ personId: "c-1", after: entries[6] as ForgetLedgerEntry, limit: 10 }),
      ).toEqual([]);
      expect(await ledger.read({ personId: "c-9", limit: 10 })).toEqual([]);
    });

    it("shows a person's write to the next read of that person as to a read of every person's", async () => {
      const ofC1 = async (): Promise<readonly ForgetLedgerEntry[]> =>
        (await (await ledgerFor("tenant-a")).read({ limit: 10 })).filter(
          ({ personId }) => personId === "c-1",
        );
      const intended: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      const applied: ForgetLedgerEntry = {
        ...entry("c-1", "r-1", 3),
        appliedAgain: { eventId: "e-0", forgottenAt: entry("c-1", "e-0", 0).forgottenAt },
      };
      await ledger.append([intended, entry("c-2", "e-2", 2), applied]);
      expect(await (await ledgerFor("tenant-a")).read({ personId: "c-1", limit: 10 })).toEqual(
        await ofC1(),
      );
      expect(await ofC1()).toEqual([intended, applied]);
      const { committed: _, ...committed } = intended;
      await ledger.append([committed]);
      expect(await (await ledgerFor("tenant-a")).read({ personId: "c-1", limit: 10 })).toEqual([
        committed,
        applied,
      ]);
      expect(await ofC1()).toEqual([committed, applied]);
    });

    it("keeps one person's forgettings apart, each under its event", async () => {
      await ledger.append([entry("c-1", "e-1", 1), entry("c-1", "e-2", 2)]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        entry("c-1", "e-1", 1),
        entry("c-1", "e-2", 2),
      ]);
    });

    it("appends nothing for no entries, and many at once", async () => {
      await ledger.append([]);
      const many = Array.from({ length: 60 }, (_, index) =>
        entry(`c-${index}`, `e-${String(index).padStart(2, "0")}`, 1),
      );
      await ledger.append(many);
      expect(await readAll(ledger, 25)).toEqual(many);
    });

    it("prunes the entries older than a time, the rest and other tenants' left as they were, and says how many it removed", async (context) => {
      if (ledger.prune === undefined) context.skip("the ledger expires entries on its own");
      const other = await ledgerFor("tenant-b");
      const entries = [1, 2, 3].map((minute) => entry(`c-${minute}`, `e-${minute}`, minute));
      await ledger.append(entries);
      await other.append(entries);
      expect(await ledger.prune?.({ before: (entries[1] as ForgetLedgerEntry).forgottenAt })).toBe(
        1,
      );
      expect(await ledger.read({ limit: 10 })).toEqual(entries.slice(1));
      expect(await other.read({ limit: 10 })).toEqual(entries);
      expect(await ledger.prune?.({ before: entry("c-0", "e-0", 0).forgottenAt })).toBe(0);
      expect(await ledger.read({ limit: 10 })).toEqual(entries.slice(1));
      expect(await ledger.prune?.({ before: entry("c-9", "e-9", 9).forgottenAt })).toBe(2);
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      await ledger.append([entries[0] as ForgetLedgerEntry]);
      expect(await ledger.read({ limit: 10 })).toEqual(entries.slice(0, 1));
    });

    it("lists every tenant whose entries the store holds, in code-point order, as entries come and go", async (context) => {
      if (ledger.tenants === undefined) context.skip("the ledger cannot list its tenants");
      expect(await ledger.tenants?.()).toEqual([]);
      const others = await Promise.all(["tenant-B", "tenant-a b", "tenant-ä"].map(ledgerFor));
      // A mark, a fence and a ledger opened hold no entry.
      await others[0]?.raiseMark("restore:generation", mark(1, 1));
      await others[1]?.fence.set(FROZEN);
      expect(await ledger.tenants?.()).toEqual([]);
      await others[1]?.fence.set({ state: "open" });
      await ledger.append([entry("c-1", "e-1", 1)]);
      for (const other of others) await other.append([entry("c-2", "e-2", 2)]);
      expect(await ledger.tenants?.()).toEqual(["tenant-B", "tenant-a", "tenant-a b", "tenant-ä"]);
      expect(await others[2]?.tenants?.()).toEqual(await ledger.tenants?.());
      await ledger.prune?.({ before: entry("c-9", "e-9", 9).forgottenAt });
      await others[2]?.clear();
      expect(await ledger.tenants?.()).toEqual(
        ledger.prune === undefined
          ? ["tenant-B", "tenant-a", "tenant-a b"]
          : ["tenant-B", "tenant-a b"],
      );
    });

    it("tells its store by one storeId, whichever tenant a ledger over it is opened for", async (context) => {
      if (ledger.storeId === undefined) context.skip("the ledger does not tell its store");
      const others = await Promise.all(["tenant-a", "tenant-b"].map(ledgerFor));
      expect(others.map(({ storeId }) => storeId)).toEqual([ledger.storeId, ledger.storeId]);
    });

    it("opens by forTenant the same store for another tenant, whose entries it keeps apart", async (context) => {
      const { forTenant } = ledger;
      if (forTenant === undefined) context.skip("the ledger opens no other tenant's");
      if (forTenant === undefined) return;
      const given = await forTenant.call(ledger, "tenant-b");
      const other = await ledgerFor("tenant-b");
      try {
        expect(given.storeId).toBe(ledger.storeId);
        await ledger.append([entry("c-1", "e-1", 1)]);
        await given.append([entry("c-2", "e-2", 2)]);
        expect(await ledger.read({ limit: 10 })).toEqual([entry("c-1", "e-1", 1)]);
        expect(await given.read({ limit: 10 })).toEqual([entry("c-2", "e-2", 2)]);
        if (other.storeId === ledger.storeId) {
          expect(await other.read({ limit: 10 })).toEqual([entry("c-2", "e-2", 2)]);
        }
      } finally {
        await given.close?.();
        await other.close?.();
      }
    });

    it("keeps the entry a record of a hand application applied, as it was appended", async () => {
      const record: ForgetLedgerEntry = {
        ...entry("c-1", "r-1", 2),
        appliedAgain: { eventId: "e-1", forgottenAt: entry("c-1", "e-1", 1).forgottenAt },
      };
      await ledger.append([record, { ...record, eventId: "r-2", committed: false }]);
      await ledger.append([record]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        record,
        { ...record, eventId: "r-2", committed: false },
      ]);
    });

    it("keeps whether the entry another stands for was read committed, as it was appended, once the one standing for it is committed too", async () => {
      const stands: ForgetLedgerPosition = {
        eventId: "e-1",
        forgottenAt: entry("c-1", "e-1", 1).forgottenAt,
      };
      const copy: ForgetLedgerEntry = {
        ...entry("c-1", "r-1", 2),
        committed: false,
        appliedAgain: { ...stands, committed: true },
      };
      const record: ForgetLedgerEntry = { ...entry("c-1", "r-2", 3), appliedAgain: stands };
      await ledger.append([copy, record]);
      expect(await ledger.read({ limit: 10 })).toEqual([copy, record]);
      expect(
        (await ledger.readLanded({ limit: 10 })).map(({ appliedAgain }) => appliedAgain),
      ).toEqual([copy.appliedAgain, record.appliedAgain]);
      const { committed: _, ...committed } = copy;
      await ledger.append([committed]);
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual([committed, record]);
    });

    it("keeps what moves had ended under a forgetting's keys, as it was appended, once it is committed too", async () => {
      const endedMoves = [entry("c-1", "m-1", 1), entry("c-1", "m-2", 2)].map(
        ({ eventId, forgottenAt }) => ({
          acceptedAt: forgottenAt,
          category: "contact",
          records: [eventId, `other-${eventId}`],
        }),
      );
      const intention: ForgetLedgerEntry = {
        ...entry("c-1", "e-1", 3),
        committed: false,
        endedMoves,
      };
      const without = entry("c-1", "e-2", 4);
      await ledger.append([intention, without]);
      expect(await ledger.read({ limit: 10 })).toEqual([intention, without]);
      // As the stream appends the commit, which its event says nothing of them.
      const { committed: _, endedMoves: __, ...committed } = intention;
      await ledger.append([committed]);
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual([
        { ...committed, endedMoves },
        without,
      ]);
      expect(
        (await ledger.readLanded({ limit: 10 })).map(({ eventId, endedMoves }) => [
          eventId,
          endedMoves,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["e-1", endedMoves],
          ["e-2", undefined],
        ]),
      );
    });

    it("keeps where what a forgetting's keys sealed was before, as it was appended, once it is committed too", async () => {
      const origins = [
        { category: "contact", field: "event:order.Placed:address", from: [null, "f-0"] },
        { category: 'it\'s "quoted"', field: "command:order.place:address", from: ["f-1"] },
      ];
      const intention: ForgetLedgerEntry = {
        ...entry("c-1", "e-1", 3),
        committed: false,
        origins,
      };
      const without = entry("c-1", "e-2", 4);
      await ledger.append([intention, without]);
      expect(await ledger.read({ limit: 10 })).toEqual([intention, without]);
      // As the stream appends the commit, which its event says nothing of it.
      const { committed: _, origins: __, ...committed } = intention;
      await ledger.append([committed]);
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual([
        { ...committed, origins },
        without,
      ]);
      expect(
        (await ledger.readLanded({ limit: 10 })).map(({ eventId, origins }) => [eventId, origins]),
      ).toEqual(
        expect.arrayContaining([
          ["e-1", origins],
          ["e-2", undefined],
        ]),
      );
    });

    it("keeps that a forgetting waits for a lift, as it was appended, once it is committed too", async () => {
      const intention: ForgetLedgerEntry = {
        ...entry("c-1", "e-1", 1),
        committed: false,
        waitsForLift: true,
      };
      const without: ForgetLedgerEntry = { ...entry("c-1", "e-2", 2), committed: false };
      await ledger.append([intention, without]);
      expect(await ledger.read({ limit: 10 })).toEqual([intention, without]);
      const { committed: _, waitsForLift: __, ...committed } = intention;
      await ledger.append([committed]);
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual([
        { ...committed, waitsForLift: true },
        without,
      ]);
      expect(
        (await ledger.readLanded({ limit: 10 })).map(({ eventId, waitsForLift }) => [
          eventId,
          waitsForLift,
        ]),
      ).toEqual([
        ["e-2", undefined],
        ["e-1", true],
      ]);
    });

    it("takes what a forgetting did from the entry that turns it committed, and keeps it from then on", async () => {
      const outcome = { forgotten: ["contact"], retained: ["orders"] };
      const intention: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      const both: ForgetLedgerEntry = { ...entry("c-1", "e-2", 2), committed: false };
      await ledger.append([intention, both, { ...entry("c-1", "e-2", 2), outcome }]);
      expect(await ledger.read({ limit: 10 })).toEqual([
        intention,
        { ...entry("c-1", "e-2", 2), outcome },
      ]);
      await ledger.append([{ ...entry("c-1", "e-1", 1), outcome }]);
      const other = { forgotten: ["orders"], retained: [] };
      await ledger.append([
        { ...entry("c-1", "e-1", 1), outcome: other },
        { ...entry("c-1", "e-2", 2), committed: false },
        entry("c-1", "e-3", 3),
      ]);
      expect(await ledger.read({ personId: "c-1", limit: 10 })).toEqual([
        { ...entry("c-1", "e-1", 1), outcome },
        { ...entry("c-1", "e-2", 2), outcome },
        entry("c-1", "e-3", 3),
      ]);
      expect(
        (await ledger.readLanded({ limit: 10 })).map(({ eventId, outcome: did }) => [eventId, did]),
      ).toEqual([
        ["e-2", outcome],
        ["e-1", outcome],
        ["e-3", undefined],
      ]);
    });

    it("keeps each tenant's entries apart", async () => {
      const other = await ledgerFor("tenant-b");
      const third = await ledgerFor("tenant-c");
      await ledger.append([entry("c-1", "e-1", 1)]);
      await other.append([entry("c-2", "e-2", 2), entry("c-1", "e-1", 1)]);
      expect(await ledger.read({ limit: 10 })).toEqual([entry("c-1", "e-1", 1)]);
      expect(await other.read({ limit: 10 })).toEqual([
        entry("c-1", "e-1", 1),
        entry("c-2", "e-2", 2),
      ]);
      expect(await third.read({ limit: 10 })).toEqual([]);
    });

    it("raises a mark only upward, keeps it apart from the entries, and each tenant's apart", async () => {
      const other = await ledgerFor("tenant-b");
      expect(await ledger.readMark("restore:generation")).toEqual([]);
      await ledger.raiseMark("restore:generation", mark(7, 1));
      await ledger.raiseMark("restore:generation", mark(5, 2));
      expect(await highest(ledger, "restore:generation")).toBe(7);
      await ledger.raiseMark("restore:generation", mark(9, 3));
      // Raised again, a value reads first at the time it was first raised at.
      await ledger.raiseMark("restore:generation", mark(9, 4));
      expect((await ledger.readMark("restore:generation"))[0]).toEqual(mark(9, 3));
      expect(await ledger.readMark("another")).toEqual([]);
      expect(await other.readMark("restore:generation")).toEqual([]);
      expect(await ledger.read({ limit: 10 })).toEqual([]);
    });

    it("keeps what a mark says a walk ended, up to what a digest holds, until the same value is raised at the same time saying anything else", async () => {
      const most = 2 ** 48 - 1;
      const own = { ended: most, endedOwn: true } as const;
      // What each raise says, in order, and what the mark says after them.
      const cases = [
        [[own], own],
        [[own, own], own],
        [[{ ended: 0 }, { ended: 0 }], { ended: 0 }],
        [[own, { ended: most }], {}],
        [[{ ended: most }, own], {}],
        [[own, { ...own, ended: 5 }], {}],
        [[own, {}], {}],
        [[{}, own], {}],
        [[{ ended: 0 }, {}], {}],
        // Whatever it is told after.
        [[own, {}, own], {}],
        [[own, { ...own, ended: 5 }, { ...own, ended: 5 }], {}],
      ] as const;
      for (const [at, [raised, said]] of cases.entries()) {
        for (const each of raised)
          await ledger.raiseMark(`walked:${at}`, { ...mark(7, 1), ...each });
        expect(await ledger.readMark(`walked:${at}`)).toEqual([{ ...mark(7, 1), ...said }]);
      }
      // Of another value, nothing.
      await ledger.raiseMark("walked:0", { ...mark(9, 1), ended: 5 });
      expect((await ledger.readMark("walked:0"))[0]).toEqual({ ...mark(9, 1), ended: 5 });
      if (ledger.pruneMarks === undefined) return;
      expect((await ledger.readMark("walked:0"))[1]).toEqual({ ...mark(7, 1), ...own });
    });

    it("keeps the highest value alone, with the time it was first raised, when it cannot prune its marks", async (context) => {
      if (ledger.pruneMarks !== undefined) context.skip("the ledger keeps every value");
      await ledger.raiseMark("restore:generation", mark(7, 1));
      await ledger.raiseMark("restore:generation", mark(9, 3));
      await ledger.raiseMark("restore:generation", mark(5, 4));
      await ledger.raiseMark("restore:generation", mark(9, 5));
      expect(await ledger.readMark("restore:generation")).toEqual([mark(9, 3)]);
    });

    it("keeps every value with each time it was raised, the highest first, each at its earliest first, until pruned", async (context) => {
      if (ledger.pruneMarks === undefined) context.skip("the ledger keeps the highest value alone");
      const other = await ledgerFor("tenant-b");
      await ledger.raiseMark("restore:count", mark(7, 1));
      await ledger.raiseMark("restore:count", mark(9, 3));
      await ledger.raiseMark("restore:count", mark(5, 2));
      await ledger.raiseMark("restore:count", mark(9, 4));
      // At the same time, once.
      await ledger.raiseMark("restore:count", mark(9, 4));
      await other.raiseMark("restore:count", mark(1, 1));
      expect(await ledger.readMark("restore:count")).toEqual([
        mark(9, 3),
        mark(9, 4),
        mark(7, 1),
        mark(5, 2),
      ]);
      // Reopened, as another instance reads them.
      expect(await (await ledgerFor("tenant-a")).readMark("restore:count")).toHaveLength(4);
      // Of the values raised before, the highest stays, at its earliest time.
      await ledger.pruneMarks?.("restore:count", mark(0, 3).raisedAt);
      expect(await ledger.readMark("restore:count")).toEqual([mark(9, 3), mark(9, 4), mark(7, 1)]);
      // Behind a fence, what was compared still goes.
      await ledger.fence.set(FROZEN);
      await ledger.pruneMarks?.("restore:count", mark(0, 9).raisedAt);
      expect(await ledger.readMark("restore:count")).toEqual([mark(9, 3)]);
      expect(await other.readMark("restore:count")).toEqual([mark(1, 1)]);
      // Nothing raised before: nothing goes.
      await other.pruneMarks?.("restore:count", mark(0, 1).raisedAt);
      expect(await other.readMark("restore:count")).toEqual([mark(1, 1)]);
      // A mark never raised stays so.
      await other.pruneMarks?.("never", mark(0, 9).raisedAt);
      expect(await other.readMark("never")).toEqual([]);
    });

    it("hands its entries out in the order it took them, each landed past every one before and no earlier than its time, in bounded pages", async () => {
      const readLanded = ledger.readLanded.bind(ledger);
      expect(await readLanded({ limit: 10 })).toEqual([]);
      const before = Date.now() * LANDED_PER_MS;
      const appended = [3, 1, 2].map((minute) => entry(`c-${minute}`, `e-${minute}`, minute));
      for (const each of appended) await ledger.append([each]);
      const all = await landedAll(ledger);
      expect(all.map(({ landed: _, ...rest }) => rest)).toEqual(appended);
      for (const [index, { landed }] of all.entries()) {
        expect(landed).toBeGreaterThanOrEqual(before);
        if (index > 0) expect(landed).toBeGreaterThanOrEqual(all[index - 1]?.landed ?? 0);
      }
      // Past a landing, its own entry left out.
      const [first] = all;
      expect(
        (await readLanded({ after: first as LandedForgetLedgerEntry, limit: 10 })).map(
          ({ eventId }) => eventId,
        ),
      ).toEqual(["e-1", "e-2"]);
      // Another tenant's are its own.
      expect(await (await ledgerFor("tenant-b")).readLanded({ limit: 10 })).toEqual([]);
    });

    it("lands again an intention turned committed, past every entry taken before, and leaves one appended again unchanged where it landed", async () => {
      const intended: ForgetLedgerEntry = { ...entry("c-1", "e-1", 1), committed: false };
      await ledger.append([intended]);
      await ledger.append([entry("c-2", "e-2", 2)]);
      const [kept] = await landedAll(ledger);
      await ledger.append([intended]);
      await ledger.append([entry("c-2", "e-2", 2)]);
      expect((await landedAll(ledger)).map(({ eventId }) => eventId)).toEqual(["e-1", "e-2"]);
      expect((await landedAll(ledger))[0]?.landed).toBe(kept?.landed);
      const { committed: _, ...committed } = intended;
      await ledger.append([committed]);
      const after = await landedAll(ledger);
      expect(after.map(({ eventId }) => eventId)).toEqual(["e-2", "e-1"]);
      expect(after[1]?.committed).toBeUndefined();
    });

    it("lands a write taken after a read past every landing that read handed out, however old its time, and past entries pruned or cleared", async () => {
      await ledger.append([entry("c-5", "e-5", 50), entry("c-6", "e-6", 55)]);
      const read = await landedAll(ledger);
      const latest = Math.max(...read.map(({ landed }) => landed));
      // Older than everything read, as a write given up for its timeout lands late.
      await ledger.append([entry("c-1", "e-1", 1)]);
      const late = await ledger.readLanded({
        after: { landed: latest, eventId: "\uffff" },
        limit: 10,
      });
      expect(late?.map(({ eventId }) => eventId)).toEqual(["e-1"]);
      // The latest landing pruned, the next lands past it all the same.
      await ledger.prune?.({ before: entry("c-9", "e-9", 59).forgottenAt });
      await ledger.append([entry("c-2", "e-2", 2)]);
      while (!(await ledger.clear()));
      await ledger.append([entry("c-3", "e-3", 3)]);
      const [after] = await ledger.readLanded({ limit: 10 });
      expect(after?.landed).toBeGreaterThan(
        Math.max(latest, ...(late ?? []).map(({ landed }) => landed)),
      );
    });

    it("lands every write past the landing it is appended after, though the writer's clock runs behind it, as one in a store the ledger moved to does", async () => {
      // A database that read up to an hour ahead of this writer's clock, in the store before.
      const ahead = (Date.now() + 3_600_000) * LANDED_PER_MS;
      await ledger.append([entry("c-1", "e-1", 1), entry("c-2", "e-2", 2)], {
        landedAfter: ahead,
      });
      await ledger.append([{ ...entry("c-3", "e-3", 3), committed: false }], {
        landedAfter: ahead + 5,
      });
      const landed = await landedAll(ledger);
      expect(landed.map(({ eventId }) => eventId).sort()).toEqual(["e-1", "e-2", "e-3"]);
      for (const { eventId, landed: at } of landed) {
        expect(at).toBeGreaterThan(eventId === "e-3" ? ahead + 5 : ahead);
      }
      // A landing far behind the clock leaves it to the clock.
      const before = Date.now() * LANDED_PER_MS;
      await ledger.append([entry("c-4", "e-4", 4)], { landedAfter: 1 });
      const [late] = (await landedAll(ledger)).filter(({ eventId }) => eventId === "e-4");
      expect(late?.landed).toBeGreaterThanOrEqual(before);
      // Past every write taken before, whatever it is appended after.
      expect(late?.landed).toBeGreaterThan(ahead + 5);
      expect(landed.map(({ eventId }) => eventId)).toEqual(["e-1", "e-2", "e-3"]);
    });

    it("keeps the highest of the marks the instances of one store raise at once, whatever each read before", async () => {
      const elsewhere = await ledgerFor("tenant-a");
      await ledger.raiseMark("restore:generation", mark(4, 1));
      await Promise.all([
        ledger.raiseMark("restore:generation", mark(9, 2)),
        elsewhere.raiseMark("restore:generation", mark(6, 2)),
        ledger.raiseMark("restore:generation", mark(5, 2)),
      ]);
      expect(await highest(ledger, "restore:generation")).toBe(9);
      await elsewhere.raiseMark("restore:generation", mark(7, 3));
      expect(await highest(elsewhere, "restore:generation")).toBe(9);
      expect(await ledger.readMark("restore:count")).toEqual([]);
    });

    it("reads committed, alone, an entry whose intention lands after its committed copy, as a call given up for its timeout may", async () => {
      const committed = entry("c-1", "e-1", 1);
      await ledger.append([committed]);
      await ledger.append([{ ...committed, committed: false }]);
      expect(await ledger.read({ limit: 10 })).toEqual([committed]);
      expect(await ledger.read({ limit: 10 })).toEqual([committed]);
    });

    it("clears every entry and mark of its store, other stores' left as they were, and keeps again after", async () => {
      const other = await ledgerFor("tenant-b");
      const entries = [1, 2, 3].map((minute) => entry(`c-${minute}`, `e-${minute}`, minute));
      await ledger.append(entries);
      await other.append(entries);
      await ledger.raiseMark("restore:generation", mark(7, 1));
      await ledger.raiseMark("another", mark(3, 1));
      await other.raiseMark("restore:generation", mark(5, 1));
      // Called again while it removed part only, as the runtime does.
      while (!(await ledger.clear()));
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      expect(await ledger.readMark("restore:generation")).toEqual([]);
      expect(await ledger.readMark("another")).toEqual([]);
      expect(await other.read({ limit: 10 })).toEqual(entries);
      expect(await other.readMark("restore:generation")).toEqual([mark(5, 1)]);
      expect(await ledger.clear()).toBe(true);
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      await ledger.append([entries[0] as ForgetLedgerEntry]);
      await ledger.raiseMark("restore:generation", mark(2, 2));
      expect(await ledger.read({ limit: 10 })).toEqual(entries.slice(0, 1));
      expect(await ledger.readMark("restore:generation")).toEqual([mark(2, 2)]);
      // Reopened, as a restart opens it again.
      expect(await (await ledgerFor("tenant-a")).read({ limit: 10 })).toEqual(entries.slice(0, 1));
    });

    it("refuses appends and raised marks behind its fence, keeping nothing of them, and lets the rest through", async () => {
      const other = await ledgerFor("tenant-b");
      const kept = entry("c-1", "e-1", 1);
      await ledger.append([kept]);
      await ledger.raiseMark("restore:generation", mark(2, 1));
      expect(await ledger.fence.read()).toEqual({ state: "open" });
      expect(await ledger.fence.set(FROZEN)).toEqual(FROZEN);
      // Reopened, as another instance opens it.
      const again = await ledgerFor("tenant-a");
      for (const fenced of [ledger, again]) {
        expect(await fenced.fence.read()).toEqual(FROZEN);
        await expect(fenced.append([entry("c-2", "e-2", 2)])).rejects.toMatchObject({
          code: "TENANT_FROZEN",
          tenant: "acme",
          frozenAt: FROZEN.since,
        });
        await expect(fenced.raiseMark("restore:generation", mark(5, 2))).rejects.toMatchObject({
          code: "TENANT_FROZEN",
        });
      }
      expect(await ledger.read({ limit: 10 })).toEqual([kept]);
      expect(await ledger.readMark("restore:generation")).toEqual([mark(2, 1)]);
      // Frozen again, it keeps the first time.
      expect(await ledger.fence.set({ ...FROZEN, since: LATER })).toEqual(FROZEN);
      // Another store's fence is its own.
      expect(await other.fence.read()).toEqual({ state: "open" });
      await other.append([entry("c-3", "e-3", 3)]);
      await ledger.prune?.({ before: entry("c-9", "e-9", 9).forgottenAt });
      expect(await ledger.read({ limit: 10 })).toEqual(ledger.prune === undefined ? [kept] : []);
      expect(await ledger.fence.set({ state: "open" })).toEqual({ state: "open" });
      await again.append([entry("c-2", "e-2", 2)]);
      await again.raiseMark("restore:generation", mark(5, 3));
      expect((await ledger.read({ limit: 10 })).map(({ eventId }) => eventId)).toContain("e-2");
      expect(await highest(ledger, "restore:generation")).toBe(5);
    });

    it("sets its fence with `expected` only while it stands as expected, token included, each tenant's apart", async () => {
      const other = await ledgerFor("tenant-b");
      const raised: TenantFence = { ...FROZEN, token: "raised" };
      const opened: TenantFence = { state: "open", token: "opened" };
      expect(await ledger.fence.set(raised, { expected: { state: "open" } })).toEqual(raised);
      // Reopened, as another instance opens it.
      const again = await ledgerFor("tenant-a");
      expect(await again.fence.read()).toEqual(raised);
      expect(await again.fence.set({ state: "open" }, { expected: FROZEN })).toEqual(raised);
      expect(await other.fence.set(opened, { expected: raised })).toEqual({ state: "open" });
      expect(await again.fence.set(opened, { expected: raised })).toEqual(opened);
      // Open under a token, it takes appends.
      await ledger.append([entry("c-1", "e-1", 1)]);
      expect(await ledger.fence.set({ state: "open" }, { expected: opened })).toEqual({
        state: "open",
      });
      // Expected as it stood before, it is left as it stands.
      expect(await ledger.fence.set(raised, { expected: opened })).toEqual({ state: "open" });
      expect(await other.fence.read()).toEqual({ state: "open" });
    });

    // The store under test as the configuration hands it over: the walk closes what it opens.
    const unclosed = (tenant: string) => async (): Promise<ForgetLedger> => {
      const { close: _, ...opened } = await ledgerFor(tenant);
      return opened;
    };
    const former = () => defineForgetLedger(({ tenant }) => unclosed(tenant)());
    const LONG_AGO = { at: "2026-01-01T00:00:00.000Z", eventId: "tenant-forgotten" };

    it("is reached as a ledger a tenant's configuration names among formerForgetLedgers, and as one another tenant names in force", async () => {
      const source = former();
      const other = await ledgerFor("tenant-b");
      await ledger.append([entry("c-1", "e-1", 1)]);
      await other.append([entry("c-2", "e-2", 2)]);
      const config = ({ tenant }: TenantConfigArgs) => ({
        storage: memory(),
        runtime: {
          personalData:
            tenant === "tenant-a"
              ? { forgetLedger: { store: memory() }, formerForgetLedgers: [source] }
              : { forgetLedger: { store: source } },
        },
      });
      for (const project of [undefined, { config, tenants: ["tenant-b"] }]) {
        const left = await reachLedgersLeft({
          laws: [gdpr],
          project,
          config: resolveConfig(config({ tenant: "tenant-a" }), [gdpr], null),
          env: {},
          tenant: "tenant-a",
          named: null,
        });
        expect(left.unreached).toEqual([]);
        expect(left.stores.map(({ namedBy, former: isFormer }) => [namedBy, isFormer])).toEqual([
          ["tenant-a", true],
        ]);
        const [store] = left.stores;
        if (store === undefined) throw new Error("no store reached");
        const opened = await store.open();
        try {
          expect(await opened.ledger.read({ limit: 10 })).toEqual([entry("c-1", "e-1", 1)]);
        } finally {
          await opened.close();
        }
      }
    });

    it("has a forgotten tenant's disclosures read again, then its entries and marks cleared behind its fence as a store left behind, others' kept", async () => {
      const source = former();
      const other = await ledgerFor("tenant-b");
      const disclosure: ForgetLedgerEntry = {
        ...entry("c-1", "e-2", 2),
        disclosure: {
          port: "customer.crm",
          implementation: "crm",
          recipient: "CRM",
          laws: { gdpr: { kind: "processor", transfer: null } },
          country: "DE",
          category: "contact",
        },
      };
      await ledger.append([entry("c-1", "e-1", 1), disclosure]);
      await ledger.raiseMark("restore:generation", mark(2, 1));
      await other.append([entry("c-3", "e-3", 3)]);
      // Each tenant's mark of the store, which its database's row of the store is named after.
      await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, mark(11, 1));
      await other.raiseMark(FORGET_LEDGER_STORE_MARK, mark(13, 1));
      const otherRow = await landedRowIn(other);
      const left = () =>
        reachLedgersLeft({
          laws: [gdpr],
          project: undefined,
          config: resolveConfig(
            {
              storage: memory(),
              runtime: { personalData: { formerForgetLedgers: [source] } },
            },
            [gdpr],
            null,
          ),
          env: {},
          tenant: "tenant-a",
          named: null,
        });
      const storage = await memory().createStorage();
      expect(
        await discloseLeftAgain({
          storage,
          left,
          concurrencyRetries: 3,
          addressOf: (address) => address,
        }),
      ).toBeNull();
      expect((await storage.recipients.disclosures("c-1")).map(({ port }) => port)).toEqual([
        "customer.crm",
      ]);
      const records: unknown[] = [];
      let again: Date | null = new Date(0);
      // Called again while it removed part only, as the runtime does.
      while (again !== null) {
        again = await clearLedgersLeft({
          left,
          tenant: "tenant-a",
          forgetting: LONG_AGO,
          now: new Date(),
          recordClear: async ({ outcome, namedBy, former }) => {
            records.push([outcome, { namedBy, former }]);
          },
          logger: silentLogger,
        });
      }
      expect(records).toEqual([["ok", { namedBy: "tenant-a", former: true }]]);
      const reopened = await ledgerFor("tenant-a");
      expect(await reopened.read({ limit: 10 })).toEqual([]);
      expect(await reopened.readMark("restore:generation")).toEqual([]);
      expect(await reopened.fence.read()).toEqual({
        state: "forgotten",
        tenant: "tenant-a",
        since: LONG_AGO.at,
      });
      await expect(reopened.append([entry("c-4", "e-4", 4)])).rejects.toMatchObject({
        code: "TENANT_FORGOTTEN",
      });
      expect(await other.read({ limit: 10 })).toEqual([entry("c-3", "e-3", 3)]);
      // The cleared tenant's store mark goes with the rest; another tenant's, and so the row its
      // database reads the store from, stays.
      expect(await reopened.readMark(FORGET_LEDGER_STORE_MARK)).toEqual([]);
      expect(await other.readMark(FORGET_LEDGER_STORE_MARK)).toEqual([mark(13, 1)]);
      expect(await landedRowIn(other)).toBe(otherRow);
    });

    it("keeps the fence of a forgotten tenant for good, past a clear", async () => {
      await ledger.append([entry("c-1", "e-1", 1)]);
      await ledger.raiseMark("restore:generation", mark(2, 1));
      await ledger.fence.set(FROZEN);
      expect(await ledger.fence.set(FORGOTTEN)).toEqual(FORGOTTEN);
      while (!(await ledger.clear()));
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      expect(await ledger.readMark("restore:generation")).toEqual([]);
      expect(await ledger.fence.set({ state: "open" })).toEqual(FORGOTTEN);
      expect(await ledger.fence.set(FROZEN)).toEqual(FORGOTTEN);
      const again = await ledgerFor("tenant-a");
      expect(await again.fence.read()).toEqual(FORGOTTEN);
      await expect(again.append([entry("c-2", "e-2", 2)])).rejects.toMatchObject({
        code: "TENANT_FORGOTTEN",
        tenant: "acme",
        forgottenAt: FORGOTTEN.since,
      });
      await expect(again.raiseMark("restore:generation", mark(3, 2))).rejects.toMatchObject({
        code: "TENANT_FORGOTTEN",
      });
      expect(await ledger.read({ limit: 10 })).toEqual([]);
      expect(await ledger.readMark("restore:generation")).toEqual([]);
    });
  });
};
