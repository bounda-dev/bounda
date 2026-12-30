import { describe, expect, it } from "vitest";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import {
  besideIn,
  firstMarked,
  hasBeside,
  isNamedSince,
  itsDatabaseTookApart,
  markedSince,
  tookApart,
} from "./copied-fields.ts";

const OWNER = "event:customer.Ordered";
const day = (at: number): string => new Date(Date.UTC(2026, 2, 1 + at)).toISOString();

type Place = Partial<AcceptedField> & { readonly in: readonly string[]; readonly since: number };

const field = (...places: readonly Place[]): AcceptedField => {
  const all = places.map(({ in: categories, since, ...rest }) => ({
    categories: [...categories],
    acceptedAt: day(since),
    ...rest,
  }));
  const last = all.at(-1) as AcceptedField;
  return all.length === 1 ? last : { ...last, before: all.slice(0, -1) };
};
const declared = (fields: Readonly<Record<string, AcceptedField>>): AcceptedDeclaration =>
  ({
    categories: {},
    fields: Object.fromEntries(
      Object.entries(fields).map(([name, one]) => [
        name.includes(":") ? name : `${OWNER}:${name}`,
        one,
      ]),
    ),
  }) as unknown as AcceptedDeclaration;
const told = { fromLedger: true } as const;

describe("a field marked beside others of its owner", () => {
  const beside = {
    a: field({ in: ["books"], since: 0, ...told }),
    b: field({ in: ["contact"], since: 5 }),
  };

  it("is told in a copy alone, by when each was first marked", () => {
    expect(hasBeside(declared(beside))).toBe(true);
    expect(hasBeside(declared({ ...beside, a: field({ in: ["books"], since: 0 }) }))).toBe(false);
    expect(hasBeside(declared({ a: beside.a, "event:customer.Paid:b": beside.b }))).toBe(false);
    expect(hasBeside(null)).toBe(false);
  });

  it("was first marked in the first of its places, and never where the database holds none", () => {
    const moved = field({ in: ["books"], since: 1 }, { in: ["contact"], since: 5 });
    const declaration = declared({ a: moved });
    expect(firstMarked(declaration, `${OWNER}:a`)).toBe(day(1));
    expect(firstMarked(declaration, `${OWNER}:b`)).toBe("");
  });
});

describe("since when the code marks a field of an event", () => {
  const declaration = declared({ a: field({ in: ["books"], since: 3 }) });
  const since = (id: string, named: boolean, written: number) =>
    markedSince(declaration, `${OWNER}:${id}`, named, { timestamp: day(written) });

  it("is when it first did, for an event from before or one that has it under that name", () => {
    expect(since("a", false, 1)).toBe(day(3));
    expect(since("a", true, 4)).toBe(day(3));
  });

  it("is told by nothing for one that took over another's value, nor for one never accepted", () => {
    expect(since("a", false, 4)).toBe(null);
    expect(since("b", true, 1)).toBe(null);
  });
});

describe("whether a database took apart what an event holds", () => {
  const all = { owner: OWNER, during: () => true };
  const split = (b: AcceptedField, others: Readonly<Record<string, AcceptedField>> = {}) =>
    declared({ a: field({ in: ["books"], since: 0 }), b, ...others });

  it("did once every field the value gives was marked and none waited", () => {
    const declaration = split(field({ in: ["contact"], since: 5 }));
    expect(tookApart({ ...all, declaration, marks: [day(0), day(5)] })).toBe(true);
    expect(tookApart({ ...all, declaration, marks: [day(6)] })).toBe(false);
    expect(tookApart({ ...all, declaration, marks: [] })).toBe(true);
    expect(tookApart({ ...all, declaration: null, marks: [] })).toBe(false);
  });

  it("did not while a move waited to take what it holds where one of its fields is", () => {
    const waiting = split(field({ in: ["books", "contact"], since: 5 }), {
      c: field({ in: ["contact"], since: 0 }),
    });
    expect(tookApart({ ...all, declaration: waiting, marks: [day(5)] })).toBe(false);
  });

  it("did under one of those that tell alone", () => {
    const declaration = split(field({ in: ["contact"], since: 5 }));
    const during = ({ acceptedAt }: { readonly acceptedAt: string }) => acceptedAt < day(5);
    expect(tookApart({ ...all, declaration, marks: [day(5)], during })).toBe(false);
  });

  it("did not while another of its fields was on its way, which the walk says", () => {
    const declaration = split(
      field({ in: ["books"], since: 0 }, { in: ["contact"], since: 5, walked: 1 }),
    );
    const asked = { ...all, declaration, marks: [day(5)] };
    expect(tookApart({ ...asked, walked: () => false })).toBe(false);
    expect(tookApart({ ...asked, walked: ({ walked = 0 }) => walked >= 1 })).toBe(true);
  });

  it("did where the ledger says the walk of that move went whole", () => {
    const declaration = split(
      field({ in: ["books"], since: 0 }, { in: ["contact"], since: 5, whole: true }),
    );
    expect(tookApart({ ...all, declaration, marks: [day(5)], walked: () => false })).toBe(true);
  });
});

describe("whether the database of a copy took it apart", () => {
  const fields = {
    a: field({ in: ["books"], since: 0, ...told }),
    b: field({ in: ["contact"], since: 5, ...told }),
    c: field({ in: ["contact"], since: 9 }),
  };
  const asked = (marks: readonly number[], written = 1) =>
    itsDatabaseTookApart({
      declaration: declared(fields),
      owner: OWNER,
      marks: marks.map(day),
      written: day(written),
    });

  it("is told by what the ledger told, and not by what the copy itself marked since", () => {
    expect(asked([0, 5])).toBe(true);
    expect(asked([0, 5, 9])).toBe(true);
    // All but what the copy marked was there when the event was written.
    expect(asked([0, 9])).toBe(false);
    expect(asked([5, 9], 6)).toBe(false);
  });

  it("is told by nothing without a ledger", () => {
    const declaration = declared({ a: field({ in: ["books"], since: 0 }) });
    const args = { owner: OWNER, marks: [day(0)], written: day(1) };
    expect(itsDatabaseTookApart({ ...args, declaration })).toBe(false);
    expect(itsDatabaseTookApart({ ...args, declaration: null })).toBe(false);
  });

  it("is asked in a copy alone, of when the field was where it left", () => {
    const beside = besideIn(declared(fields), OWNER);
    expect(beside?.(day(5), day(7))).toBe(true);
    expect(beside?.(day(5), day(5))).toBe(false);
    expect(besideIn(declared({ c: fields.c }), OWNER)).toBeUndefined();
  });
});

describe("whether a field is what the code calls a former one since", () => {
  const former = field({ in: ["books"], since: 0 });
  const taken = field({ in: ["books"], since: 0, renamed: day(5) });
  const isNow = (
    fields: Readonly<Record<string, AcceptedField>>,
    marked: readonly string[] = ["b"],
  ) =>
    isNamedSince(declared(fields), {
      fields: new Map(
        marked.map((name) => [`${OWNER}:${name}`, { category: "books" }]),
      ) as unknown as Parameters<typeof isNamedSince>[1]["fields"],
    });

  it("is, where it took over its places with its name", () => {
    expect(isNow({ a: former, b: taken })(`${OWNER}:a`, `${OWNER}:b`)).toBe(true);
  });

  it("is not where the code still has the former, never named it anew, or the two began apart", () => {
    expect(isNow({ a: former, b: taken }, ["a", "b"])(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
    expect(isNow({ a: former, b: former })(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
    expect(isNow({ a: former })(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
    const later = field({ in: ["books"], since: 2, renamed: day(5) });
    expect(isNow({ a: former, b: later })(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
  });

  it("is not told of two named together, nor of one of several the code dropped at once", () => {
    const named = isNow({ a: former, x: former, b: taken, d: taken }, ["b", "d"]);
    expect(named(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
    expect(isNow({ a: former, x: former, b: taken })(`${OWNER}:a`, `${OWNER}:b`)).toBe(false);
  });

  it("is, through every name the code gave it in turn, and never one before", () => {
    const last = field({ in: ["books"], since: 0, renamed: day(8) });
    const named = isNow({ a: former, b: taken, c: last }, ["c"]);
    expect(named(`${OWNER}:a`, `${OWNER}:c`)).toBe(true);
    expect(named(`${OWNER}:b`, `${OWNER}:c`)).toBe(true);
    expect(named(`${OWNER}:b`, `${OWNER}:a`)).toBe(false);
  });

  it("is not one of another event", () => {
    const other = "event:customer.Paid:b";
    expect(isNow({ a: former, [other]: taken })(`${OWNER}:a`, other)).toBe(false);
  });
});
