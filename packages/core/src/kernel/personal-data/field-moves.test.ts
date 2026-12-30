import { describe, expect, it } from "vitest";
import type { AcceptedField } from "../../adapter/storage/accepted-declaration-store.ts";
import {
  broughtIn,
  inPlace,
  movedTo,
  renamedThrough,
  sealedThrough,
  sealedUnderItsName,
} from "./field-moves.ts";

const day = (at: number): string => new Date(Date.UTC(2026, 2, 1 + at)).toISOString();

// A field in each category since the day beside it.
type Place = readonly [category: string, since: number, renamed?: "renamed"];

const field = (...places: readonly Place[]): AcceptedField => {
  const all: readonly AcceptedField[] = places.map(([category, at, renamed]) => ({
    categories: [category],
    acceptedAt: day(at),
    ...(renamed === undefined ? {} : { renamed: day(at) }),
  }));
  const last = all.at(-1) as AcceptedField;
  return all.length === 1 ? last : { ...last, before: all.slice(0, -1) };
};

const placesOf = (
  names: readonly (AcceptedField | undefined)[],
  written = day(0),
  tell = renamedThrough,
) => {
  const through = tell(names, written);
  return (
    through &&
    [...(through.before ?? []), through].map(
      ({ categories, acceptedAt }) =>
        `${categories.join()}@${(Date.parse(acceptedAt) - Date.parse(day(0))) / 86_400_000}`,
    )
  );
};

describe("where a value sealed under another name was", () => {
  const taken = field(["contact", 0], ["invoices", 2, "renamed"]);

  it("is where the first name the code marked is, for one held in the clear under those before", () => {
    const next = field(["offers", 1], ["books", 2]);
    expect(placesOf([undefined, undefined, next], day(0), sealedThrough)).toEqual([
      "offers@1",
      "books@2",
    ]);
  });

  it("is where every name it had was, for one the code marked from the first", () => {
    expect(placesOf([field(["news", 0]), taken], day(0), sealedThrough)).toEqual([
      "news@0",
      "invoices@2",
    ]);
  });

  it("is not where the places that name took over are, which were of another", () => {
    expect(placesOf([undefined, taken], day(0), sealedThrough)).toEqual(["invoices@2"]);
  });

  it("follows that name through every move since, in their order", () => {
    const moved = field(["offers", 0], ["contact", 2, "renamed"], ["books", 4], ["invoices", 6]);
    expect(placesOf([undefined, moved], day(0), sealedThrough)).toEqual([
      "contact@2",
      "books@4",
      "invoices@6",
    ]);
  });

  it("is where its own name was, whatever waited there, unless it took over another's places", () => {
    const waiting = { ...field(["contact", 0]), categories: ["contact", "offers"] };
    expect(sealedUnderItsName(waiting)).toBe(waiting);
    expect(sealedUnderItsName({ ...waiting, renamed: day(1) }).categories).toEqual(["offers"]);
  });

  it("is told by nothing where none was marked", () => {
    expect(placesOf([undefined], day(0), sealedThrough)).toBe(null);
  });
});

describe("where a value stored under another name was", () => {
  it("is where that name was until the field took it over, whatever else the field was renamed from", () => {
    expect(
      placesOf([
        field(["news", 0], ["contact", 1]),
        field(["books", 0], ["invoices", 2, "renamed"]),
      ]),
    ).toEqual(["news@0", "contact@1", "invoices@2"]);
  });

  it("goes through every name it had, each from when the last one to take it did", () => {
    expect(
      placesOf([
        field(["contact", 0]),
        field(["news", 0], ["receipts", 1, "renamed"]),
        field(["news", 0], ["receipts", 1, "renamed"], ["invoices", 2, "renamed"], ["books", 3]),
      ]),
    ).toEqual(["contact@0", "receipts@1", "invoices@2", "books@3"]);
  });

  it("ends where a name went on for what else it gives", () => {
    expect(
      placesOf([
        field(["contact", 0], ["invoices", 1], ["books", 2]),
        field(["contact", 0], ["offers", 1, "renamed"], ["books", 3]),
      ]),
    ).toEqual(["contact@0", "offers@1", "books@3"]);
  });

  it("was walked as far as either name tells, as a copy from before that walk knows less of one", () => {
    const walkedIn = (former: number, latter: number): number | undefined => {
      const name = field(["contact", 0], ["archive", 1]);
      const taken = field(["contact", 0], ["archive", 1], ["invoices", 2, "renamed"]);
      const [first, second] = taken.before as readonly AcceptedField[];
      const through = renamedThrough(
        [
          { ...name, walked: former },
          {
            ...taken,
            before: [first as AcceptedField, { ...(second as AcceptedField), walked: latter }],
          },
        ],
        day(0),
      );
      return through?.before?.[1]?.walked;
    };
    expect(walkedIn(0, 4)).toBe(4);
    expect(walkedIn(4, 2)).toBe(4);
  });

  it("keeps when the code first marked a name another tells the walk of further", () => {
    const taking = field(["news", 0], ["receipts", 1, "renamed"]);
    const [news, receipts] = [...(taking.before ?? []), field(["receipts", 1, "renamed"])];
    const later = field(["invoices", 2, "renamed"]);
    const through = renamedThrough(
      [taking, { ...later, before: [news, { ...receipts, walked: 3 }] as AcceptedField[] }],
      day(0),
    );
    expect(through?.before?.[1]).toMatchObject({ walked: 3, renamed: day(1) });
  });

  it("is told by nothing for a name nothing is known of, nor one the code marked all along", () => {
    const taken = field(["contact", 0], ["invoices", 2, "renamed"]);
    expect(placesOf([field(["contact", 0]), undefined, taken])).toBe(null);
    expect(placesOf([undefined, taken])).toBe(null);
    expect(placesOf([field(["contact", 0]), field(["books", 0], ["invoices", 2])])).toBe(null);
  });

  describe("in a copy, by a field its database marked beside the one the value was in", () => {
    const former = field(["contact", 0]);
    const beside = field(["books", 2], ["invoices", 4]);
    const asked =
      (took: boolean): typeof renamedThrough =>
      (names, written) =>
        renamedThrough(names, written, () => took);

    it("is where that field is from when it was marked, and tells nothing in any other database", () => {
      expect(placesOf([former, beside], day(1), asked(true))).toEqual([
        "contact@0",
        "books@2",
        "invoices@4",
      ]);
      expect(placesOf([former, beside], day(1))).toBe(null);
    });

    it("passes over a name nothing is known of, as the ledger is told of none that moved nothing", () => {
      expect(placesOf([former, undefined, beside], day(1), asked(true))).toEqual([
        "contact@0",
        "books@2",
        "invoices@4",
      ]);
    });

    it("was walked to that field's first place once its database took the two apart there", () => {
      const skipped = { first: 2, last: 5, version: 1 };
      const walkedTo = (took: boolean, next: AcceptedField) =>
        asked(took)([former, next], day(1))?.before?.at(-1);
      expect(walkedTo(true, beside)).toEqual({
        categories: ["books"],
        acceptedAt: day(2),
        walked: Number.MAX_SAFE_INTEGER,
      });
      expect(walkedTo(true, { ...beside, skipped })).toMatchObject({ skipped });
      expect(walkedTo(false, beside)).toEqual({ categories: ["books"], acceptedAt: day(2) });
    });
  });

  it("is told by nothing for a name taken before the one it was taken from was there", () => {
    const taken = field(["news", 0], ["invoices", 2, "renamed"]);
    expect(placesOf([field(["contact", 1]), taken])).toEqual(["contact@1", "invoices@2"]);
    expect(placesOf([field(["contact", 2]), taken])).toBe(null);
    expect(placesOf([field(["contact", 0], ["offers", 2, "renamed"]), taken])).toBe(null);
  });

  it("is told by nothing once the code had its name again by when it was written", () => {
    const back = field(["news", 0], ["invoices", 3]);
    const taken = field(["news", 0], ["contact", 1, "renamed"]);
    expect(placesOf([back, taken], day(2))).toEqual(["news@0", "contact@1"]);
    expect(placesOf([back, taken], day(3))).toBe(null);
  });
});

describe("where the database a copy was taken from had brought what the copy holds", () => {
  const inCopy: AcceptedField = { categories: ["contact"], acceptedAt: day(0), walked: 4 };
  const ledger = (...places: readonly Partial<AcceptedField>[]): AcceptedField => {
    const all = places.map((place, at) => ({ categories: [], acceptedAt: day(at), ...place }));
    const last = all.at(-1) as AcceptedField;
    return { ...last, before: all.slice(0, -1) };
  };
  // The copy holds the events up to the position 5.
  const brought = (...places: readonly Partial<AcceptedField>[]) =>
    Object.fromEntries(broughtIn(inCopy, ledger(inCopy, ...places), 5));

  it("is where each move a walk began for took it, and no further", () => {
    expect(
      brought({ categories: ["invoices"], walked: 9 }, { categories: ["books"], walked: 5 }),
    ).toEqual({ contact: [{ there: "books", as: "books" }] });
    expect(brought({ categories: ["invoices"], walked: 9 }, { categories: ["books"] })).toEqual({
      contact: [{ there: "invoices", as: "books" }],
    });
    expect(brought({ categories: ["invoices"], walked: 0 })).toEqual({
      contact: [{ there: "contact", as: "invoices" }],
    });
  });

  it("is where it was while it waits, and where a move left unanswered found it", () => {
    expect(brought({ categories: ["contact", "offers"], walked: 9 })).toEqual({
      contact: [{ there: "contact", as: "contact" }],
    });
    expect(brought({ categories: ["offers"], walked: 9, unanswered: true })).toEqual({
      contact: [{ there: "contact", as: "contact" }],
    });
  });

  it("is where it was as well where a walk left some events of the copy behind", () => {
    const books = { there: "books", as: "books" };
    expect(brought({ categories: ["invoices"], walked: 4 })).toEqual({
      contact: [
        { there: "contact", as: "invoices" },
        { there: "invoices", as: "invoices" },
      ],
    });
    expect(
      brought({ categories: ["invoices"], walked: 4 }, { categories: ["books"], walked: 9 }),
    ).toEqual({ contact: [books] });
    const skipped = { first: 2, last: 2, version: 1 };
    expect(brought({ categories: ["books"], walked: 9, skipped })).toEqual({
      contact: [{ there: "contact", as: "books" }, books],
    });
  });

  it("is where it was in a copy that holds no event, until a walk went there", () => {
    const of = (walked: number) =>
      broughtIn(inCopy, ledger({ ...inCopy, walked: 0 }, { categories: ["books"], walked }), 0);
    expect(of(0).get("contact")).toEqual([{ there: "contact", as: "books" }]);
    expect(of(1).get("contact")).toEqual([{ there: "books", as: "books" }]);
  });

  it("goes by where the walk the copy was taken in left each value, as it may have gone on", () => {
    const between: AcceptedField = {
      categories: ["invoices"],
      acceptedAt: day(1),
      walked: 2,
      behind: { contact: "invoices" },
    };
    const { behind: __, ...place } = between;
    expect(
      Object.fromEntries(
        broughtIn(
          between,
          ledger(
            inCopy,
            { ...place, walked: 6 },
            { categories: ["invoices", "offers"], walked: 9 },
          ),
          5,
        ),
      ),
    ).toEqual({
      contact: [{ there: "invoices", as: "invoices" }],
      invoices: [{ there: "invoices", as: "invoices" }],
    });
  });

  it("is told of where the field is alone, not of where it moves on to, nor of where it was", () => {
    const place: AcceptedField = { categories: ["invoices", "offers"], acceptedAt: day(2) };
    const told: AcceptedField = { ...place, brought: { contact: ["invoices"] } };
    expect(movedTo(told, ["books"], day(3))).toEqual(movedTo(place, ["books"], day(3)));
    const held = new Map([["contact", "invoices"]]);
    expect(inPlace(told, held)).toEqual(inPlace(place, held));
  });
});
