import { describe, expect, it } from "vitest";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import type { EndedMove } from "../../adapter/storage/ended-moves.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { addEnded, createEndedTold, endedDigest } from "./ended-told.ts";

const FIRST = "2026-03-01T00:00:00.000Z";
const SECOND = "2026-04-01T00:00:00.000Z";
const KNOWN = ["contact", "offers"];

const sumOf = (...values: readonly (readonly [string, string, string])[]): number =>
  addEnded(
    0,
    values.map((value) => endedDigest(...value)),
  );

const place = (over: Partial<AcceptedField> = {}): AcceptedField => ({
  categories: ["census"],
  acceptedAt: FIRST,
  fromLedger: true,
  whole: true,
  own: true,
  ...over,
});

const declaring = (...fields: readonly AcceptedField[]): AcceptedDeclaration => ({
  categories: {},
  fields: Object.fromEntries(fields.map((field, at) => [`event:customer.Ordered:${at}`, field])),
});

const ledgerOf = async (...entries: readonly (readonly [string, readonly EndedMove[]])[]) => {
  const store = await memory().createForgetLedger({ tenant: "t-1" });
  let reads = 0;
  const append = (more: typeof entries, from = 0) =>
    store.append(
      more.map(
        ([personId, endedMoves], at): ForgetLedgerEntry => ({
          personId,
          eventId: `e-${from + at}`,
          forgottenAt: SECOND,
          categories: null,
          reason: "retention",
          endedMoves,
        }),
      ),
    );
  await append(entries);
  return {
    append,
    reads: () => reads,
    ledger: {
      readLanded: (args: Parameters<typeof store.readLanded>[0]) => {
        reads += 1;
        return store.readLanded(args);
      },
    },
  };
};

const move = (records: readonly string[], category = "contact", acceptedAt = FIRST): EndedMove => ({
  acceptedAt,
  category,
  records,
});

describe("what the entries of the ledger tell of what a move taken in from it ended", () => {
  it("adds up to a digest whatever the order, below what a mark holds", () => {
    const values = [["c-1", "contact", "e-1"] as const, ["c-2", "offers", "e-1"] as const];
    expect(sumOf(...values)).toBe(sumOf(...values.toReversed()));
    expect(sumOf(...values)).not.toBe(sumOf(["c-1", "offers", "e-1"], ["c-2", "contact", "e-1"]));
    expect(addEnded(2 ** 48 - 1, [3])).toBe(2);
    expect(endedDigest("c-1", "contact", "e-1")).toBeLessThan(2 ** 48);
  });

  it("is every value once they name as many as the database said it ended, each once however many name it", async () => {
    const { ledger } = await ledgerOf(
      ["c-1", [move(["e-1", "e-2"])]],
      ["c-1", [move(["e-2"])]],
      ["c-2", [move(["e-3"], "offers"), move(["e-9"], "contact", SECOND)]],
    );
    const told = createEndedTold({ ledger });
    const ended = sumOf(
      ["c-1", "contact", "e-1"],
      ["c-1", "contact", "e-2"],
      ["c-2", "offers", "e-3"],
    );
    await told.read(declaring(place({ ended })), true);
    expect(told.complete(FIRST)).toBe(true);
    expect(told.complete(SECOND)).toBe(false);
    expect(told.names(FIRST, "c-1", "e-2", KNOWN)).toBe(true);
    expect(told.names(FIRST, "c-2", "e-3", KNOWN)).toBe(true);
    expect(told.names(FIRST, "c-2", "e-3", ["contact"])).toBe(false);
    expect(told.names(FIRST, "c-1", "e-3", KNOWN)).toBe(false);
    expect(told.names(SECOND, "c-2", "e-9", KNOWN)).toBe(false);
  });

  it("is not every value while they name others than those, as many as they may be, though each named ended", async () => {
    const { ledger } = await ledgerOf(["c-1", [move(["e-1"])]]);
    const told = createEndedTold({ ledger });
    await told.read(declaring(place({ ended: sumOf(["c-1", "contact", "e-2"]) })), true);
    expect(told.complete(FIRST)).toBe(false);
    expect(told.names(FIRST, "c-1", "e-1", KNOWN)).toBe(true);
  });

  it("is not every value while the walk of any field moved then has not ended whole, or says otherwise", async () => {
    const { ledger } = await ledgerOf(["c-1", [move(["e-1"])]]);
    const ended = sumOf(["c-1", "contact", "e-1"]);
    const completeWith = async (...others: readonly AcceptedField[]) => {
      const told = createEndedTold({ ledger });
      await told.read(declaring(place({ ended }), ...others), true);
      return told.complete(FIRST);
    };
    const { own: _, ...another } = place({ ended });
    const { whole: __, ...walking } = another;
    expect(await completeWith(another)).toBe(true);
    expect(await completeWith(walking)).toBe(false);
    expect(await completeWith({ ...another, ended: ended + 1 })).toBe(false);
    // One the field was in before counts as well, and one of another time does not.
    const later = place({ acceptedAt: SECOND, ended: 5 });
    expect(await completeWith({ ...later, before: [another] })).toBe(true);
    expect(await completeWith({ ...later, before: [walking] })).toBe(false);
  });

  it("reads the ledger only for a database that took in from it a move that ended some of its field, once until asked again", async () => {
    const { ledger, reads, append } = await ledgerOf(["c-1", [move(["e-1"])]]);
    const told = createEndedTold({ ledger });
    const { fromLedger: _, ...accepted } = place();
    const { own: __, ...none } = place();
    const { whole: ___, ...walking } = place();
    await told.read(null, true);
    for (const field of [accepted, none, walking]) await told.read(declaring(field), true);
    // None ended any of its field and ended whole: one walks, and one ended none.
    await told.read(declaring(walking, none), true);
    expect(reads()).toBe(0);
    const ended = sumOf(["c-1", "contact", "e-1"], ["c-1", "contact", "e-2"]);
    const declaration = declaring(place({ ended }));
    await told.read(declaration, false);
    await told.read(declaration, false);
    expect(reads()).toBe(1);
    expect(told.complete(FIRST)).toBe(false);
    await append([["c-1", [move(["e-2"])]]], 1);
    await told.read(declaration, true);
    expect(reads()).toBe(2);
    expect(told.complete(FIRST)).toBe(true);
    // Another move it took in since.
    await told.read(declaring(place({ ended }), place({ acceptedAt: SECOND })), false);
    expect(reads()).toBe(3);
    await told.read(declaring(accepted), false);
    expect(told.names(FIRST, "c-1", "e-1", KNOWN)).toBe(false);
    expect(reads()).toBe(3);
  });

  it("reads every page of the ledger", async () => {
    const entries = Array.from({ length: 2_001 }, (_, at) => [`c-${at}`, [move(["e-1"])]] as const);
    const { ledger, reads } = await ledgerOf(...entries);
    const told = createEndedTold({ ledger });
    const ended = sumOf(...entries.map(([person]) => [person, "contact", "e-1"] as const));
    await told.read(declaring(place({ ended })), true);
    expect(told.complete(FIRST)).toBe(true);
    expect(reads()).toBe(3);
  });

  it("keeps what it knew while the ledger does not answer", async () => {
    const { ledger } = await ledgerOf(["c-1", [move(["e-1"])]]);
    const answers = { up: true };
    const told = createEndedTold({
      ledger: {
        readLanded: async (args) => {
          if (!answers.up) throw new Error("the ledger is down");
          return ledger.readLanded(args);
        },
      },
    });
    const declaration = declaring(place({ ended: sumOf(["c-1", "contact", "e-1"]) }));
    await told.read(declaration, true);
    answers.up = false;
    await expect(told.read(declaration, true)).rejects.toThrow("the ledger is down");
    expect(told.complete(FIRST)).toBe(true);
  });

  it("holds no names of a move past its bound, nor of the one that takes the tenant past its own, and claims nothing of them", async () => {
    const many = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, at) => `${prefix}-${at}`);
    const { ledger } = await ledgerOf(
      ["c-1", [move(many(3, "a"))]],
      ["c-1", [move(many(2, "b"), "contact", SECOND)]],
      ["c-2", [move(["b-9"], "contact", SECOND)]],
    );
    const sum = (person: string, records: readonly string[]) =>
      records.map((record) => [person, "contact", record] as const);
    const declaration = declaring(
      place({ ended: sumOf(...sum("c-1", many(3, "a"))) }),
      place({
        acceptedAt: SECOND,
        ended: sumOf(...sum("c-1", many(2, "b")), ...sum("c-2", ["b-9"])),
      }),
    );
    const claimed = async (bounds: { perMove?: number; perTenant?: number }) => {
      const told = createEndedTold({ ledger, ...bounds });
      await told.read(declaration, true);
      return [
        [told.complete(FIRST), told.names(FIRST, "c-1", "a-0", KNOWN)],
        [told.complete(SECOND), told.names(SECOND, "c-1", "b-0", KNOWN)],
      ];
    };
    const both = [
      [true, true],
      [true, true],
    ];
    expect(await claimed({ perMove: 3, perTenant: 6 })).toEqual(both);
    expect(await claimed({ perMove: 2 })).toEqual([
      [false, false],
      [false, false],
    ]);
    expect(await claimed({ perTenant: 5 })).toEqual([both[0], [false, false]]);
  });
});
