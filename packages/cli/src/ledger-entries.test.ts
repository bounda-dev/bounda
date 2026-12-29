import type { ForgetLedgerEntry } from "@bounda-dev/core/adapter";
import { describe, expect, it } from "vitest";
import {
  formatApplied,
  formatAppliedCount,
  formatLedgerLine,
  parseLedgerEntries,
} from "./ledger-entries.ts";

const AT = "2026-11-01T00:00:00.000Z";

const base: ForgetLedgerEntry = {
  personId: "c-1",
  categories: null,
  eventId: "e-1",
  forgottenAt: AT,
  reason: "requested",
};

const restricted = {
  type: "ProcessingRestricted",
  payload: {
    personId: "c-1",
    ground: "legal-claims",
    categories: ["contact"],
    callsOff: ["e-announced"],
    restrictions: [{ ground: "legal-claims", categories: ["contact"], since: AT }],
  },
};

const LIFTS = [
  { by: "e-0", ground: "legal-claims", category: null },
  { by: "e-0", ground: "legal-claims", category: "contact" },
];

const announced = {
  type: "ProcessingRestrictionLiftAnnounced",
  payload: {
    personId: "c-1",
    grounds: ["legal-claims"],
    categories: null,
    liftsAt: AT,
    lifts: LIFTS,
    replaces: ["e-announced"],
  },
};

const lifted = {
  type: "ProcessingRestrictionLifted",
  payload: {
    personId: "c-1",
    grounds: ["legal-claims"],
    categories: null,
    lifts: LIFTS,
    restrictions: [],
  },
};

// A change's payload without the lists it names.
const unnamed = (
  { type, payload }: { readonly type: string; readonly payload: object },
  ...names: readonly string[]
) => ({
  type,
  payload: Object.fromEntries(Object.entries(payload).filter(([name]) => !names.includes(name))),
});

const redaction = {
  events: [
    { id: "e-0", aggregateType: "customer", aggregateId: "c-1", type: "Registered", fields: ["a"] },
  ],
};

const disclosure = {
  port: "customer.mailer",
  implementation: "acme-mail",
  recipient: "Acme Mail",
  laws: { gdpr: { kind: "processor", transfer: null } },
  country: "DE",
  category: "contact",
};

const scc = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

// The laws of a recipient whose transfer is `transfer`.
const under = (transfer: unknown) => ({ gdpr: { kind: "processor", transfer } });

// Each entry as `bounda forget-ledger stranded` prints it, with the tenant whose it is.
const lines = (...entries: readonly unknown[]): string =>
  entries
    .map((entry) =>
      JSON.stringify(
        typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? { tenant: "acme", ...entry }
          : entry,
      ),
    )
    .join("\n");

const parsed = (text: string) => parseLedgerEntries(text).map(({ entry }) => entry);

const NOT_AN_ENTRY =
  'line 2 is not a forget ledger\'s entry: it needs "personId", "eventId", "forgottenAt" as a time, "reason" and "categories", with "fingerprints" only as a list of strings, "actor" only as a string, "committed" only as false, "reached" only as a position and a generation, "appliedAgain" only as an "eventId" and a "forgottenAt", with "committed" only as true, "endedMoves" only as a list of moves, each with "acceptedAt" as a time, a "category" and "records" as a list of ids, "origins" only as a list, each with a "category", a "field" and "from" as a list of strings and nulls, "waitsForLift" only as true, and "outcome" only as "forgotten" and "retained", lists of strings';

const NOT_ONE_KIND =
  'line 2 records at most one of a "restriction", a "redaction" and a "disclosure", each as a forget ledger keeps it';

describe("parseLedgerEntries", () => {
  it("reads every kind of entry as a forget ledger keeps it, skipping blank lines", () => {
    const entries = [
      { ...base, fingerprints: ["k-1"], categories: ["contact"], reason: "retention" },
      { ...base, eventId: "e-2", restriction: restricted, actor: "ops-ana", committed: false },
      { ...base, eventId: "e-3", restriction: announced, reached: { position: 4, generation: 1 } },
      { ...base, eventId: "e-4", restriction: lifted, actor: "ops-bo" },
      { ...base, eventId: "e-5", redaction },
      {
        ...base,
        eventId: "e-5b",
        redaction: { events: [{ ...redaction.events[0], schemaVersion: 2 }] },
      },
      // Named as stored, and in the current shape beside.
      {
        ...base,
        eventId: "e-5c",
        redaction: {
          events: [
            {
              ...redaction.events[0],
              schemaVersion: 1,
              current: { schemaVersion: 2, fields: ["email"] },
            },
          ],
        },
      },
      // The withdrawal of a refused redaction: one of no event, under its intention's id.
      { ...base, eventId: "e-5:refused", redaction: { events: [] } },
      { ...base, eventId: "e-6", disclosure, committed: false },
      // Kept with what the lists would not derive now: read as kept.
      {
        ...base,
        eventId: "e-7",
        disclosure: { ...disclosure, laws: under({ ...scc, regime: "CA" }) },
      },
      { ...base, eventId: "e-8", appliedAgain: { eventId: "e-0", forgottenAt: AT } },
      // A copy carried of an entry the ledger read committed, which says so.
      {
        ...base,
        eventId: "e-9",
        restriction: lifted,
        committed: false,
        appliedAgain: { eventId: "e-0", forgottenAt: AT, committed: true },
      },
      {
        ...base,
        eventId: "e-10",
        fingerprints: ["k-1"],
        endedMoves: [{ acceptedAt: AT, category: "contact", records: ["e-0"] }],
        origins: [
          { category: "contact", field: "event:customer.Ordered:address", from: ["k-0", null] },
        ],
      },
      { ...base, eventId: "e-11", committed: false, waitsForLift: true },
      { ...base, eventId: "e-12", outcome: { forgotten: ["contact"], retained: ["orders"] } },
    ];
    expect(parseLedgerEntries(`\n${lines(...entries)}\n\n`)).toStrictEqual(
      entries.map((entry, index) => ({ line: index + 2, tenant: "acme", entry })),
    );
  });

  it("keeps a change of restrictions written before changes named what they call off, lift or replace without those lists, which the app reads", () => {
    const changes = [
      unnamed(restricted, "callsOff"),
      unnamed(announced, "lifts", "replaces"),
      unnamed(lifted, "lifts"),
    ];
    expect(
      parsed(lines(...changes.map((restriction) => ({ ...base, restriction })))).map(
        ({ restriction }) => restriction,
      ),
    ).toStrictEqual(changes);
  });

  it("reads a lift, and its announcement, of a restriction made before restrictions kept the change that made it", () => {
    const lifts = [{ ...LIFTS[0], by: "" }, LIFTS[1]];
    const changes = [
      { ...announced, payload: { ...announced.payload, lifts } },
      { ...lifted, payload: { ...lifted.payload, lifts } },
    ];
    expect(
      parsed(lines(...changes.map((restriction) => ({ ...base, restriction })))).map(
        ({ restriction }) => restriction,
      ),
    ).toStrictEqual(changes);
  });

  it("reads back each line bounda forget-ledger stranded prints, with whose entry it is", () => {
    for (const appliedAgain of [
      { eventId: "e-0", forgottenAt: AT },
      { eventId: "e-0", forgottenAt: AT, committed: true as const },
    ]) {
      const entry = { ...base, appliedAgain };
      expect(parseLedgerEntries(formatLedgerLine("globex", entry))).toStrictEqual([
        { line: 1, tenant: "globex", entry },
      ]);
    }
  });

  it("leaves out what a field holds that is not the entry's", () => {
    expect(
      parsed(lines({ ...base, appliedAgain: { eventId: "e-0", forgottenAt: AT, x: 1 } })),
    ).toStrictEqual([{ ...base, appliedAgain: { eventId: "e-0", forgottenAt: AT } }]);
  });

  it("refuses a line holding a field, or a change of restrictions, only newer code knows, naming the line and the field, before reading it as any kind", () => {
    const newer = (holds: string) =>
      `line 2 holds ${holds} this version of Bounda does not know: newer code wrote it, and only that code applies it`;
    for (const [entry, holds] of [
      [{ ...base, consent: { purpose: "marketing" } }, '"consent", a field'],
      [{ ...base, extra: "x" }, '"extra", a field'],
      // Read first: as it is, it is no entry of this version's.
      [{ ...base, personId: 3, consent: null }, '"consent", a field'],
      [{ ...base, restriction: restricted, consent: {} }, '"consent", a field'],
      [
        { ...base, restriction: { ...lifted, type: "ProcessingRestrictionPaused" } },
        '"restriction.type" "ProcessingRestrictionPaused", a change of restrictions',
      ],
      [
        { ...base, restriction: { ...restricted, type: "PersonalDataForgotten" } },
        '"restriction.type" "PersonalDataForgotten", a change of restrictions',
      ],
    ] as const) {
      expect(() => parseLedgerEntries(lines(base, entry))).toThrow(newer(holds));
    }
  });

  it("refuses a line that names no tenant, naming it", () => {
    for (const tenant of [undefined, "", 3]) {
      expect(() =>
        parseLedgerEntries(`${lines(base)}\n${JSON.stringify({ ...base, tenant })}`),
      ).toThrow(
        'line 2 names no "tenant": apply what bounda forget-ledger stranded printed, which names whose entry each line is',
      );
    }
  });

  it("refuses a line that is not a forget ledger's entry, naming it and never what it holds", () => {
    for (const entry of [
      "a person",
      null,
      3,
      [],
      { ...base, personId: 3 },
      { ...base, personId: "" },
      { ...base, eventId: undefined },
      { ...base, eventId: "" },
      { ...base, forgottenAt: "yesterday" },
      { ...base, forgottenAt: 3 },
      { ...base, reason: "restored" },
      { ...base, categories: undefined },
      { ...base, categories: "contact" },
      { ...base, categories: [""] },
      { ...base, categories: ["contact", ""] },
      { ...base, fingerprints: "k-1" },
      { ...base, fingerprints: [1] },
      { ...base, restriction: restricted, actor: "" },
      { ...base, restriction: restricted, actor: 7 },
      { ...base, committed: true },
      { ...base, reached: { position: 1 } },
      { ...base, reached: { position: 1.5, generation: 0 } },
      { ...base, appliedAgain: "e-0" },
      { ...base, appliedAgain: { eventId: "", forgottenAt: AT } },
      { ...base, appliedAgain: { eventId: "e-0", forgottenAt: "yesterday" } },
      { ...base, appliedAgain: { forgottenAt: AT } },
      { ...base, appliedAgain: { eventId: "e-0", forgottenAt: AT, committed: false } },
      { ...base, appliedAgain: { eventId: "e-0", forgottenAt: AT, committed: "true" } },
      { ...base, endedMoves: AT },
      { ...base, waitsForLift: false },
      { ...base, outcome: { forgotten: ["contact"] } },
      { ...base, endedMoves: [AT] },
      { ...base, endedMoves: [{ acceptedAt: "yesterday", category: "contact", records: ["e-0"] }] },
      { ...base, endedMoves: [{ acceptedAt: AT, category: "", records: ["e-0"] }] },
      { ...base, endedMoves: [{ acceptedAt: AT, category: "contact", records: [7] }] },
      { ...base, origins: "contact" },
      { ...base, origins: [{ category: "contact", from: ["k-0"] }] },
      { ...base, origins: [{ category: "", field: "event:a.B:c", from: ["k-0"] }] },
      { ...base, origins: [{ category: "contact", field: "event:a.B:c", from: [] }] },
      { ...base, origins: [{ category: "contact", field: "event:a.B:c", from: [7] }] },
    ]) {
      expect(() => parseLedgerEntries(lines(base, entry))).toThrow(NOT_AN_ENTRY);
    }
    expect(() => parseLedgerEntries(`${lines(base)}\n{not json`)).toThrow("line 2 is not JSON");
  });

  it("refuses an entry of more than one kind, or one whose kind is not as a ledger keeps it", () => {
    const payload = restricted.payload;
    for (const entry of [
      { ...base, restriction: restricted, redaction },
      { ...base, disclosure, redaction },
      { ...base, restriction: { ...restricted, type: 3 } },
      { ...base, restriction: { ...restricted, payload: { ...payload, personId: "c-2" } } },
      { ...base, restriction: { ...restricted, payload: "restricted" } },
      { ...base, restriction: { ...restricted, payload: { ...payload, ground: "none" } } },
      { ...base, restriction: { ...restricted, payload: { ...payload, categories: "a" } } },
      { ...base, restriction: { ...restricted, payload: { ...payload, restrictions: {} } } },
      ...[
        { ground: "none", categories: null, since: AT },
        { ground: "legal-claims", categories: "a", since: AT },
        { ground: "legal-claims", categories: null, since: "soon" },
      ].map((bad) => ({
        ...base,
        restriction: {
          ...restricted,
          payload: { ...payload, restrictions: [payload.restrictions[0], bad] },
        },
      })),
      {
        ...base,
        restriction: {
          ...restricted,
          payload: { ...payload, restrictions: [{ ground: "legal-claims", categories: null }] },
        },
      },
      {
        ...base,
        restriction: { ...announced, payload: { ...announced.payload, grounds: [] } },
      },
      {
        ...base,
        restriction: { ...announced, payload: { ...announced.payload, grounds: ["none"] } },
      },
      {
        ...base,
        restriction: {
          ...announced,
          payload: { ...announced.payload, grounds: ["legal-claims", "none"] },
        },
      },
      {
        ...base,
        restriction: { ...announced, payload: { ...announced.payload, categories: "a" } },
      },
      {
        ...base,
        restriction: { ...announced, payload: { ...announced.payload, liftsAt: "soon" } },
      },
      { ...base, restriction: { ...lifted, payload: { ...lifted.payload, grounds: "a" } } },
      { ...base, restriction: { ...lifted, payload: { ...lifted.payload, restrictions: null } } },
      // What a change names, present and not as it names it.
      ...[
        { change: restricted, name: "callsOff" },
        { change: announced, name: "replaces" },
      ].flatMap(({ change, name }) =>
        [null, "e-announced", [""], ["e-announced", 1]].map((bad) => ({
          ...base,
          restriction: { ...change, payload: { ...change.payload, [name]: bad } },
        })),
      ),
      ...[announced, lifted].flatMap((change) =>
        [
          null,
          LIFTS[0],
          [null],
          [{ ...LIFTS[0], by: null }],
          [{ ...LIFTS[0], by: undefined }],
          [{ ...LIFTS[0], ground: "none" }],
          [LIFTS[0], { ...LIFTS[0], category: "" }],
          [{ ...LIFTS[0], category: undefined }],
        ].map((lifts) => ({
          ...base,
          restriction: { ...change, payload: { ...change.payload, lifts } },
        })),
      ),
      // Of no event, under an id no withdrawal has.
      { ...base, redaction: { events: [] } },
      { ...base, eventId: "e-5:refused:x", redaction: { events: [] } },
      { ...base, redaction: { events: [{ ...redaction.events[0], fields: "a" }] } },
      { ...base, redaction: { events: [{ ...redaction.events[0], id: "" }] } },
      { ...base, redaction: { events: [redaction.events[0], { ...redaction.events[0], id: "" }] } },
      { ...base, redaction: { events: [{ ...redaction.events[0], schemaVersion: "2" }] } },
      { ...base, redaction: { events: [{ ...redaction.events[0], schemaVersion: 0 }] } },
      ...[
        null,
        "email",
        { fields: ["email"] },
        { schemaVersion: 0, fields: ["email"] },
        { schemaVersion: "2", fields: ["email"] },
        { schemaVersion: 2 },
        { schemaVersion: 2, fields: "email" },
        { schemaVersion: 2, fields: [""] },
      ].map((current) => ({
        ...base,
        redaction: { events: [{ ...redaction.events[0], current }] },
      })),
      { ...base, disclosure: { ...disclosure, port: "" } },
      // One written before disclosures named the implementation, which nothing tells any more.
      { ...base, disclosure: { ...disclosure, implementation: undefined } },
      { ...base, disclosure: { ...disclosure, laws: under({ ...scc, article: 46 }) } },
      {
        ...base,
        disclosure: { ...disclosure, laws: under({ ...scc, partialAdequacy: undefined }) },
      },
      { ...base, disclosure: { ...disclosure, laws: { elsewhere: under(scc).gdpr } } },
      // One written before disclosures kept the laws, which nothing derives any more.
      { ...base, disclosure: { ...disclosure, laws: undefined } },
      { ...base, disclosure: { ...disclosure, laws: undefined, kind: "processor", transfer: scc } },
      {
        ...base,
        disclosure: { ...disclosure, laws: undefined, kind: "processor", transfer: null },
      },
    ]) {
      expect(() => parseLedgerEntries(lines(base, entry))).toThrow(NOT_ONE_KIND);
    }
  });
});

describe("formatApplied", () => {
  it("says what applying each entry again did", () => {
    const of = { personId: "c-1", eventId: "e-1", kind: "restriction" } as const;
    expect(
      (["applied", "held", "reconciled", "inapplicable"] as const).map((outcome) =>
        formatApplied({ ...of, outcome }),
      ),
    ).toEqual([
      "applied again: the restriction e-1 of c-1",
      "held already: the restriction e-1 of c-1",
      "left to the reconciliation, which reads it in the ledger: the restriction e-1 of c-1",
      "refused, nothing of it applies to the database as it stands: the restriction e-1 of c-1",
    ]);
  });
});

describe("formatAppliedCount", () => {
  it("counts what applying a list again did, by outcome", () => {
    const of = { personId: "c-1", eventId: "e-1", kind: "forgetting" } as const;
    const outcomes = ["applied", "held", "held", "reconciled", "inapplicable"] as const;
    expect(
      formatAppliedCount(
        outcomes.map((outcome) => ({ ...of, outcome })),
        6,
      ),
    ).toBe(
      "applied again 1 of 6 listed; 2 held already, 1 left to the reconciliation, 1 refused as applying nothing",
    );
  });
});
