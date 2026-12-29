import { describe, expect, it } from "vitest";
import type {
  ForgetLedgerEntry,
  LedgerDisclosure,
  LedgerRestriction,
  ReadForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { entryAgain } from "./applied-record.ts";
import {
  askedBefore,
  disclosedBefore,
  entriesOfPerson,
  forgets,
  PERSON_PAGE,
  redactionsBeside,
  sealedBy,
} from "./person-entries.ts";

const at = (minute: number): string => new Date(Date.UTC(2026, 2, 1, 0, minute)).toISOString();

const entry = (eventId: string, minute: number, personId = "c-1"): ForgetLedgerEntry => ({
  personId,
  eventId,
  forgottenAt: at(minute),
  categories: null,
  reason: "requested",
  fingerprints: [],
});

const others = [
  { ...entry("restriction", 0), restriction: {} as LedgerRestriction },
  { ...entry("redaction", 0), redaction: { events: [] } },
  { ...entry("disclosure", 0), disclosure: {} as LedgerDisclosure },
];

describe("the entries of a person in a ledger", () => {
  it("are read to the last page, theirs alone though the ledger hands out others'", async () => {
    const ledger = await memory().createForgetLedger({ tenant: "default" });
    const theirs = Array.from({ length: PERSON_PAGE }, (_, index) => entry(`e-${index}`, index));
    await ledger.append([...theirs, entry("o-1", 0, "c-2"), entry("o-2", 5_000, "c-2")]);
    const reads: ReadForgetLedgerArgs[] = [];
    const whole = {
      read: async ({ personId: _, ...args }: ReadForgetLedgerArgs) => {
        reads.push(args);
        return ledger.read(args);
      },
    };
    expect(await entriesOfPerson(whole, "c-1")).toEqual(theirs);
    expect(reads).toHaveLength(2);
    expect(await entriesOfPerson(ledger, "c-2")).toHaveLength(2);
  });

  it("forget when they record no other thing", () => {
    expect(forgets(entry("e-1", 0))).toBe(true);
    expect(others.map(forgets)).toEqual([false, false, false]);
  });

  it("that forget or redact are given up to one of them by when each was asked for, a copy carried by the time of what it stands for", () => {
    const [first, second, third, same] = [
      entry("e-1", 1),
      entry("e-2", 2),
      entry("e-3", 3),
      entry("e-0", 3),
    ];
    const carried = entryAgain(first, { eventId: "again", forgottenAt: at(9) });
    expect(askedBefore([...others, second, third, same, carried], third)).toEqual([
      others[1],
      carried,
      second,
    ]);
    expect(askedBefore([first, second], carried)).toEqual([]);
    const { fingerprints: _, ...nameless } = first;
    expect(askedBefore([nameless], second)).toEqual([]);
  });

  it("are left where they landed when never read committed, or when the database stood further by then, whatever the clocks say", () => {
    const stood = (eventId: string, minute: number, generation: number, position: number) => ({
      ...entry(eventId, minute),
      reached: { generation, position },
    });
    const given = stood("e-1", 9, 1, 5);
    const behind = [stood("e-2", 1, 1, 4), stood("e-3", 2, 0, 9), stood("e-4", 3, 1, 5)];
    const past = [stood("e-5", 1, 1, 6), stood("e-6", 1, 2, 1)];
    // Asked later by the clock, wherever it stood.
    const later = stood("e-7", 10, 0, 1);
    expect(askedBefore([...past, ...behind, later], given)).toEqual(behind);
    expect(askedBefore([entry("e-8", 2)], given)).toHaveLength(1);
    // One standing for another stood there as it was made.
    const carried = {
      ...entryAgain(entry("e-9", 1), { eventId: "again", forgottenAt: at(20) }),
      reached: { generation: 9, position: 9 },
    };
    expect(askedBefore([carried], given)).toEqual([carried]);
    expect(askedBefore([{ ...entry("e-10", 0), committed: false }], given)).toEqual([]);
  });

  it("that redact beside one are those that name an event it does, or another of them, each once, as it committed", () => {
    const redaction = (eventId: string, minute: number, ...events: readonly string[]) => ({
      ...entry(eventId, minute),
      redaction: {
        events: events.map((id) => ({
          id,
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "Ordered",
          fields: ["address"],
        })),
      },
    });
    const given = redaction("r-1", 1, "a");
    const [far, near, apart] = [
      redaction("r-2", 2, "c"),
      redaction("r-3", 3, "a", "b", "c"),
      redaction("r-4", 4, "d"),
    ];
    const asked = { ...near, committed: false as const };
    const carried = entryAgain(given, { eventId: "again", forgottenAt: at(9) });
    expect(
      redactionsBeside([entry("e-1", 0), far, asked, near, asked, apart, given, carried], given),
    ).toEqual([far, near]);
    expect(redactionsBeside([given, apart], given)).toEqual([]);
  });

  it("that redact leave nothing to one that names fields others named, in the same shape of the same events", () => {
    const redaction = (...events: readonly [string, number, readonly string[]][]) => ({
      ...entry("e-1", 1),
      redaction: {
        events: events.map(([id, schemaVersion, fields]) => ({
          id,
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "Ordered",
          fields,
          schemaVersion,
        })),
      },
    });
    const asked = redaction(["o-1", 1, ["name", "alias"]]);
    expect(
      sealedBy(asked, [redaction(["o-1", 1, ["name"]]), redaction(["o-1", 1, ["alias"]])]),
    ).toBe(true);
    expect(sealedBy(asked, [redaction(["o-1", 1, ["name"]])])).toBe(false);
    expect(sealedBy(asked, [redaction(["o-1", 2, ["name", "alias"]])])).toBe(false);
    expect(sealedBy(asked, [redaction(["o-2", 1, ["name", "alias"]])])).toBe(false);
  });

  it("that disclose are given up to the last of some redactions, and to the first forgetting the database lacks, but those it holds", async () => {
    const disclosed = (eventId: string, minute: number) => ({
      ...entry(eventId, minute),
      disclosure: {} as LedgerDisclosure,
    });
    const [first, held, second, late] = [
      disclosed("d-1", 1),
      disclosed("d-2", 2),
      disclosed("d-3", 4),
      disclosed("d-4", 9),
    ];
    const redaction = { ...entry("r-1", 8), redaction: { events: [] } };
    const entries = [late, second, entry("f-1", 3), held, first, redaction];
    const given = (...holds: readonly string[]) =>
      disclosedBefore(entries, [redaction], async ({ eventId }) => holds.includes(eventId));
    expect(await given("d-2")).toEqual([first]);
    expect(await given("d-2", "f-1")).toEqual([second, first]);
  });
});
