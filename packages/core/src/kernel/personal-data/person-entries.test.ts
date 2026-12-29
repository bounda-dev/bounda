import { describe, expect, it } from "vitest";
import type {
  ForgetLedgerEntry,
  LedgerDisclosure,
  LedgerRestriction,
  ReadForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { entryAgain } from "./applied-record.ts";
import { askedBefore, entriesOfPerson, forgets, PERSON_PAGE } from "./person-entries.ts";

const at = (minute: number): string => new Date(Date.UTC(2026, 2, 1, 0, minute)).toISOString();

const entry = (eventId: string, minute: number, personId = "c-1"): ForgetLedgerEntry => ({
  personId,
  eventId,
  forgottenAt: at(minute),
  categories: null,
  reason: "requested",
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

  it("that forget are given up to one of them by when each was asked for, a copy carried by the time of what it stands for", () => {
    const [first, second, third, same] = [
      entry("e-1", 1),
      entry("e-2", 2),
      entry("e-3", 3),
      entry("e-0", 3),
    ];
    const carried = entryAgain(first, { eventId: "again", forgottenAt: at(9) });
    expect(askedBefore([...others, second, third, same, carried], third)).toEqual([
      carried,
      second,
    ]);
    expect(askedBefore([first, second], carried)).toEqual([]);
  });

  it("that forget are ordered by where the database stood when each was asked, over clocks that run apart, and only those the ledger read committed count", () => {
    const stood = (eventId: string, minute: number, generation: number, position: number) => ({
      ...entry(eventId, minute),
      reached: { generation, position },
    });
    const [first, second, third] = [
      stood("e-1", 9, 1, 5),
      stood("e-2", 1, 1, 6),
      stood("e-3", 5, 2, 1),
    ];
    expect(askedBefore([third, second, first], third)).toEqual([first, second]);
    expect(askedBefore([third, second], first)).toEqual([]);
    // Where nothing tells them apart, by time.
    const same = stood("e-4", 8, 1, 5);
    expect(askedBefore([same], first)).toEqual([same]);
    expect(askedBefore([entry("e-5", 2)], first)).toHaveLength(1);
    // One standing for another stood there as it was made.
    const carried = {
      ...entryAgain(second, { eventId: "again", forgottenAt: at(20) }),
      reached: { generation: 9, position: 9 },
    };
    expect(askedBefore([carried], first)).toEqual([carried]);
    expect(askedBefore([{ ...entry("e-6", 0), committed: false }], first)).toEqual([]);
  });
});
