import { describe, expect, it } from "vitest";
import type {
  AcceptedDeclaration,
  AcceptedField,
} from "../../adapter/storage/accepted-declaration-store.ts";
import { parseRetention } from "../../contracts/duration.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "./categories.ts";
import { createDisposableKey, seal } from "./crypto.ts";
import { readDeclarationLedger } from "./declaration-ledger.ts";
import type { EndedTold } from "./ended-told.ts";
import {
  addHeld,
  createHoldingOpen,
  type HeldMoves,
  heldKeyOf,
  type RecordAt,
  rewriteWaitsFor,
  sealedBeforeIn,
} from "./held-moves.ts";
import type { SealedAt } from "./sealed-place.ts";

const AT = "2026-03-01T00:00:00.000Z";

const FIELD = "event:customer.Ordered:address";
const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

// The address is marked in contact, kept 30 days, and the database accepted invoices, kept 6 years
// by law, and the address in `categories`.
const declared = (categories: readonly string[] | null): AcceptedDeclaration => ({
  categories: {
    invoices: {
      retention: parseRetention("6y"),
      survivesRequest: true,
      survivesObjection: true,
      survivesTenant: false,
      acceptedAt: AT,
    },
  },
  ...(categories === null ? {} : { fields: { [FIELD]: { categories, acceptedAt: AT } } }),
});

const marking = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: { basis: "legal-obligation", retention: "6y", ...said },
      contact: { basis: "consent", retention: "30d", ...said },
    },
  } as unknown as PersonalDataModule,
  retention: null,
  fields: new Map([[FIELD, { name: "customer.Ordered.address", category: "contact" }]]),
});

const at: SealedAt = {
  place: ["event", "e-1", "Ordered", "customer", "c-1", "address"],
  named: ["c-1"],
};

describe("opening what a reseal moves while its move waits", () => {
  const holding = async (categories: readonly string[] | null) => {
    const key = await createDisposableKey();
    const sealed = await seal({
      key,
      place: at.place,
      person: "c-1",
      category: "invoices",
      value: "1 Main St",
    });
    const open = createHoldingOpen({
      transaction: {
        acceptedDeclaration: { get: async () => declared(categories), put: async () => {} },
      },
      categories: marking,
      open: async () => ({ value: "1 Main St", key }),
      owner: () => FIELD.slice(0, FIELD.lastIndexOf(":")),
    });
    return { open, sealed, key };
  };

  it.each([
    ["the database has its field in both", ["invoices", "contact"]],
    ["earlier code took its field back to where it was", ["invoices"]],
    ["the database knows nothing of its field yet", null],
  ] as const)(
    "leaves where it is a value moved to a category that keeps less while %s",
    async (_while, categories) => {
      const { open, sealed } = await holding(categories);
      expect(await open.open(sealed, at, "contact")).toBeNull();
      expect(open.held()).toBe(true);
    },
  );

  it.each([
    ["the move is accepted", ["contact"], "contact"],
    ["it stays in its category", ["invoices", "contact"], "invoices"],
    ["it is not told where it goes", ["invoices", "contact"], undefined],
  ] as const)("opens it when %s", async (_when, categories, into) => {
    const { open, sealed, key } = await holding(categories);
    expect(await open.open(sealed, at, into)).toEqual({ value: "1 Main St", key });
    expect(open.held()).toBe(false);
  });

  it.each([
    ["it stays in its category, accepted elsewhere since", "invoices"],
    ["it is not told where its field goes", undefined],
  ] as const)("opens a value of a field when %s", async (_when, into) => {
    const { open, sealed, key } = await holding(["contact"]);
    expect(await open.open(sealed, at, into, "address")).toEqual({ value: "1 Main St", key });
    expect(open.held()).toBe(false);
  });

  it("leaves nothing for later of a value no key opens", async () => {
    const { sealed } = await holding(["invoices"]);
    const holds = createHoldingOpen({
      transaction: {
        acceptedDeclaration: { get: async () => declared(["invoices"]), put: async () => {} },
      },
      categories: marking,
      open: async () => null,
      owner: () => FIELD.slice(0, FIELD.lastIndexOf(":")),
    });
    expect(await holds.open(sealed, at, "contact", "address")).toBeNull();
    expect(holds.held()).toBe(false);
  });

  it("keeps the earliest of what was left", () => {
    expect(addHeld(null, null)).toBeNull();
    expect(addHeld({ position: 3, at: 5 }, null)).toEqual({ position: 3, at: 5 });
    expect(addHeld({ position: 3, at: 5 }, { position: 1, at: 9 })).toEqual({ position: 1, at: 5 });
  });

  it("keeps the earliest of those left whole, and each of them", () => {
    const left = (position: number): HeldMoves => ({
      position,
      at: 5,
      whole: position,
      wholes: new Set([position]),
    });
    const [one, other] = [left(3), left(2)];
    expect(addHeld(one, other)).toEqual({ ...other, wholes: new Set([2, 3]) });
    expect(addHeld(one, { position: 1, at: 5 })).toEqual({ ...one, position: 1 });
  });
});

describe("the move that rewriting a payload in its current shape waits for", () => {
  it("is that of any value it holds, whatever its name, and none of what holds none", async () => {
    const sealed = await seal({
      key: await createDisposableKey(),
      place: at.place,
      person: "c-1",
      category: "invoices",
      value: "1 Main St",
    });
    const waits = (stored: unknown) =>
      rewriteWaitsFor(
        {
          acceptedDeclaration: {
            get: async () => declared(["invoices", "contact"]),
            put: async () => {},
          },
        },
        marking,
        stored,
        ["contact"],
      );
    expect(await waits({ kind: "home", street: sealed })).toEqual({
      from: "invoices",
      into: "contact",
    });
    expect(await waits({ kind: "home" })).toBeNull();
    expect(await waits("a payload of no fields")).toBeNull();
  });
});

const record = (over: Partial<RecordAt> = {}): RecordAt => ({
  id: "e-1",
  written: "2026-02-01T00:00:00.000Z",
  position: 1,
  schemaVersion: 1,
  ...over,
});

describe("what a value was sealed under before", () => {
  const sealedIn = (owner: string | null, accepted = declared(["contact"])) => {
    let reads = 0;
    const transaction = {
      acceptedDeclaration: {
        get: async () => {
          reads += 1;
          return accepted;
        },
        put: async () => {},
      },
    };
    return { of: sealedBeforeIn(transaction, () => owner, record()), reads: () => reads };
  };

  it("tells its keys with when the database accepted its field, and what of its category, read once", async () => {
    const { of, reads } = sealedIn("event:customer.Ordered");
    const address = { field: "address", category: "contact", from: ["f-1"] };
    const ruleOf = expect.any(Function);
    const made = expect.any(Function);
    expect(await of(address)).toEqual({
      into: { field: FIELD, record: "e-1" },
      record: "e-1",
      field: FIELD,
      made,
      from: ["f-1"],
      acceptedAt: AT,
      ruleOf,
    });
    const note = await of({ field: "note", category: "invoices", from: ["f-1", "f-2"] });
    expect(note).toEqual({
      record: "e-1",
      field: "event:customer.Ordered:note",
      made,
      from: ["f-1", "f-2"],
      acceptedAt: null,
      rule: declared(null).categories.invoices,
      ruleOf,
    });
    expect(note?.ruleOf?.("invoices", AT)).toEqual(declared(null).categories.invoices);
    expect(note?.ruleOf?.("nowhere", AT)).toBeUndefined();
    expect(reads()).toBe(1);
    expect(await sealedIn(null).of(address)).toEqual({
      record: "e-1",
      from: ["f-1"],
      acceptedAt: null,
      ruleOf,
    });
  });

  it("names no field, nor what its moves made of it, for a value of several", async () => {
    const { of } = sealedIn("event:customer.Ordered");
    const split = { names: ["address"], written: AT };
    const before = await of({ field: "address", category: "contact", from: ["f-1"], split });
    expect(before).not.toHaveProperty("field");
    expect(before).not.toHaveProperty("made");
  });

  it("tells a move taken in from the ledger", async () => {
    const place = { categories: ["contact"], acceptedAt: AT };
    const address = { field: "address", category: "contact", from: ["f-1"] };
    const of = (field: AcceptedField) =>
      sealedIn("event:customer.Ordered", { categories: {}, fields: { [FIELD]: field } }).of(
        address,
      );
    expect(await of({ ...place, fromLedger: true })).toMatchObject({ fromLedger: true });
    expect(await of({ ...place, before: [{ ...place, fromLedger: true }] })).not.toHaveProperty(
      "fromLedger",
    );
  });

  it("tells only the field of one written in the clear, where the database accepted one", async () => {
    const clear = { field: "address", category: "contact", from: [] };
    const none = { from: [], acceptedAt: null };
    expect(await sealedIn("event:customer.Ordered").of(clear)).toEqual({
      ...none,
      into: { field: FIELD, record: "e-1" },
    });
    expect(await sealedIn("event:customer.Ordered").of({ ...clear, field: "note" })).toEqual(none);
    expect(await sealedIn(null).of(clear)).toEqual(none);
  });
});

describe("where a database had a value a copy holds in the clear", () => {
  const on = (day: number): string => `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  // As the ledger tells it, once its walk went through every value.
  const place = (category: string | readonly string[], day: number, renamed?: number) => ({
    categories: [category].flat(),
    acceptedAt: on(day),
    walked: 9,
    fromLedger: true as const,
    ...(renamed === undefined ? {} : { renamed: on(renamed) }),
  });
  type Place = ReturnType<typeof place>;
  const moved = (places: readonly Place[]): AcceptedField => {
    const before = places.slice(0, -1);
    return { ...(places.at(-1) as Place), ...(before.length === 0 ? {} : { before }) };
  };
  const told = async (
    fields: Readonly<Record<string, readonly Place[]>>,
    namedAs?: readonly (readonly string[] | null)[],
    held = record(),
    left = false,
  ) => {
    const before = await sealedBeforeIn(
      {
        acceptedDeclaration: {
          get: async () => ({
            categories: {},
            fields: Object.fromEntries(
              Object.entries(fields).map(([name, places]) => [
                `event:customer.Ordered:${name}`,
                moved(places),
              ]),
            ),
          }),
          put: async () => {},
        },
      },
      () => "event:customer.Ordered",
      held,
    )({
      field: "address",
      category: "invoices",
      from: [],
      ...(namedAs === undefined ? {} : { namedAs: () => namedAs, leftInClear: () => left }),
    });
    return {
      was: (day: number) => before.clearWas?.(on(day)),
      went: (day: number) => before.clearWent?.(on(day)).map(({ category }) => category),
      waits: before.waits,
    };
  };
  const thrice = [place("contact", 2), place("offers", 5), place("invoices", 8)];

  it("tells where it was at a time, and where it went from then on but for where it is", async () => {
    const { was, went, waits } = await told({ address: thrice });
    expect([was(1), was(3), was(6), was(9)]).toEqual([
      ["contact"],
      ["contact"],
      ["offers"],
      ["invoices"],
    ]);
    expect([went(1), went(3), went(6)]).toEqual([["contact", "offers"], ["offers"], []]);
    expect([waits?.("invoices"), waits?.("offers")]).toEqual([true, false]);
  });

  it("says nothing of a field that never moved, nor of one the ledger told nothing of", async () => {
    expect((await told({ address: [place("contact", 2)] })).was(3)).toBeUndefined();
    const { fromLedger: _, ...own } = place("contact", 2);
    const moves = [own, { ...own, acceptedAt: on(4) }] as unknown as readonly Place[];
    expect((await told({ address: moves })).was(3)).toBeUndefined();
  });

  it("has it nowhere when it was written after every move, or its names do not tell", async () => {
    const late = await told({ address: thrice }, undefined, record({ written: on(20) }));
    expect([late.was(21), late.went(1)]).toEqual([[], []]);
    expect((await told({ address: thrice }, [null])).was(6)).toEqual([]);
    expect((await told({ address: thrice }, [["street"]])).was(6)).toEqual([]);
  });

  it("follows each value it is made of by the names it went by", async () => {
    const fields = {
      street: [place("contact", 2)],
      address: [place("contact", 2, 5), place("invoices", 8)],
    };
    expect((await told(fields, [["street", "address"], ["address"]])).was(3)).toEqual([
      "contact",
      "contact",
    ]);
  });

  it("leaves out the places of a name the code dropped that was another value's", async () => {
    const address = [place("offers", 2), place("contact", 4, 6), place("invoices", 8)];
    expect((await told({ address })).was(3)).toEqual(["contact"]);
    // Nothing tells of `street`: the places are its own, unless they are those of `email`.
    expect((await told({ address }, [["street", "address"]])).was(3)).toEqual(["offers"]);
    const email = [place("offers", 2)];
    expect((await told({ address, email }, [["street", "address"]])).was(3)).toEqual(["contact"]);
  });

  it("is told by nothing, of one sealed under a name it was split from, for a field never accepted", async () => {
    const was = async (...names: readonly string[]) =>
      (
        await sealedBeforeIn(
          {
            acceptedDeclaration: {
              get: async () => ({
                categories: {},
                fields: { [FIELD]: moved([place("contact", 2), place("invoices", 5)]) },
              }),
              put: async () => {},
            },
          },
          () => "event:customer.Ordered",
          record(),
        )({
          field: "line",
          category: "invoices",
          from: ["contact"],
          split: { names, written: on(3) },
        })
      ).was;
    expect((await was("address"))?.("contact", on(6))?.category).toBe("invoices");
    expect(await was("address", "line")).toBeUndefined();
  });

  it("is where its field was, in an older shape too, though another's move waited", async () => {
    const waiting = [place(["contact", "offers"], 2), place("archive", 5), place("invoices", 8)];
    expect((await told({ address: waiting })).was(3)).toEqual(["offers"]);
    expect((await told({ address: waiting }, [["address"]])).was(3)).toEqual(["offers"]);
    const all = [place(["contact", "offers"], 2), place("invoices", 8)];
    expect((await told({ address: all }, [["address"]])).was(3)).toEqual(["offers"]);
  });

  it("passes over the first places where another's move waited, for one it left in the clear", async () => {
    const was = async (places: readonly Place[]) =>
      (await told({ address: places }, [["address"]], record(), true)).was(3);
    const waiting = place(["contact", "offers"], 2);
    expect(await was([waiting, place("archive", 5), place("invoices", 8)])).toEqual(["archive"]);
    expect(await was([waiting, place("invoices", 8)])).toEqual(["invoices"]);
    expect(await was([place("contact", 2), place("invoices", 8)])).toEqual(["contact"]);
  });
});

describe("the moves that may have ended a value a copy holds", () => {
  const on = (day: number): string => `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const place = (category: string, day: number, over: Partial<AcceptedField> = {}) => ({
    categories: [category],
    acceptedAt: on(day),
    ...over,
  });
  const told = { fromLedger: true, whole: true } as const;
  const NOTHING: EndedTold = { names: () => false, complete: () => false };
  const madeOf = async (
    field: AcceptedField | undefined,
    { from = "contact", at: held = record(), says = NOTHING } = {},
  ) => {
    const before = await sealedBeforeIn(
      {
        acceptedDeclaration: {
          get: async () => ({
            categories: declared(null).categories,
            fields: field === undefined ? {} : { [FIELD]: field },
          }),
          put: async () => {},
        },
      },
      () => "event:customer.Ordered",
      held,
    )({ field: "address", category: "invoices", from: ["f-1"] });
    const moves = before?.made?.(from, "c-1", says);
    return (
      moves?.map(({ acceptedAt, category }) => `${category}@${acceptedAt.slice(8, 10)}`) ?? null
    );
  };
  const first = place("contact", 1);

  it("is each it went through, from the category it was in until then", async () => {
    const field = { ...place("invoices", 20), before: [first, place("offers", 10)] };
    // Where no walk says it brought it on, it may be in either.
    expect(await madeOf(field)).toEqual(["contact@10", "contact@20", "offers@20"]);
    const walked = { ...place("offers", 10), walked: 1 };
    expect(await madeOf({ ...field, before: [first, walked] })).toEqual([
      "contact@10",
      "offers@20",
    ]);
    expect(
      await madeOf({ ...field, before: [first, walked] }, { at: record({ position: 2 }) }),
    ).toEqual(["contact@10", "contact@20", "offers@20"]);
    // Written once it was in `offers`.
    expect(await madeOf(field, { from: "offers", at: record({ written: on(12) }) })).toEqual([
      "offers@20",
    ]);
  });

  it("is nothing known of one written since, of a field never accepted, nor of one an entry names", async () => {
    const field = { ...place("invoices", 20, { own: true }), before: [first] };
    expect(await madeOf(undefined)).toBeNull();
    expect(await madeOf(field, { at: record({ written: on(21) }) })).toBeNull();
    const asked: unknown[][] = [];
    const names = (...args: unknown[]) => asked.push(args) > 0;
    expect(await madeOf(field, { says: { ...NOTHING, names } })).toBeNull();
    expect(asked).toEqual([[on(20), "c-1", "e-1", ["invoices"]]]);
    const { own: _, ...none } = field;
    expect(await madeOf(none, { says: { ...NOTHING, names } })).toEqual(["contact@20"]);
  });

  it("is nothing known of one written before the code marked its field in place of others", async () => {
    const renamed = place("offers", 10, { ...told, renamed: on(10) });
    const field = { ...place("invoices", 20, told), before: [first, renamed] };
    expect(await madeOf(field)).toBeNull();
    const since = { from: "offers", at: record({ written: on(11) }) };
    expect(await madeOf(field, since)).toEqual([]);
  });

  it("is none of those the ledger tells whole, of the field or by every name", async () => {
    const field = (over: Partial<AcceptedField>) => ({
      ...place("invoices", 20, over),
      before: [first],
    });
    expect(await madeOf(field(told))).toEqual([]);
    expect(await madeOf(field({ whole: true }))).toEqual(["contact@20"]);
    expect(await madeOf(field({ fromLedger: true }))).toEqual(["contact@20"]);
    const own = field({ ...told, own: true });
    expect(await madeOf(own)).toEqual(["contact@20"]);
    const complete = (acceptedAt: string) => acceptedAt === on(20);
    expect(await madeOf(own, { says: { ...NOTHING, complete } })).toEqual([]);
    // What went on by one is where that one took it at the next.
    expect(
      await madeOf({ ...place("invoices", 20), before: [first, place("offers", 10, told)] }),
    ).toEqual(["offers@20"]);
  });

  it("is from where the database had it, of one the copy brought there itself", async () => {
    const field = (over: Partial<AcceptedField>) => ({
      ...place("invoices", 20, over),
      before: [first],
    });
    const written = { from: "invoices", at: record({ written: on(2) }) };
    expect(await madeOf(field({ fromLedger: true }), written)).toEqual(["contact@20"]);
    expect(await madeOf(field(told), written)).toEqual([]);
    expect(await madeOf(field({}), written)).toEqual([]);
  });
});

describe("where the part of a split value was", () => {
  const on = (day: number): string => `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  const wasOf = async (accepted: AcceptedField | undefined, names: readonly string[]) => {
    const before = await sealedBeforeIn(
      {
        acceptedDeclaration: {
          get: async () => ({
            ...declared(null),
            fields: accepted === undefined ? {} : { [FIELD]: accepted },
          }),
          put: async () => {},
        },
      },
      () => "event:customer.Ordered",
      record(),
    )({
      field: "address",
      category: "invoices",
      from: ["f-1"],
      split: { names, written: on(2) },
    });
    return before?.was;
  };

  it("is where each move took it by then, with what was accepted of it there", async () => {
    const was = await wasOf(
      {
        categories: ["invoices"],
        acceptedAt: on(10),
        before: [{ categories: ["contact"], acceptedAt: on(1) }],
      },
      ["address"],
    );
    expect(was?.("contact", on(5))).toEqual({ category: "contact" });
    expect(was?.("contact", on(15))).toEqual({
      category: "invoices",
      rule: declared(null).categories.invoices,
      since: on(10),
    });
  });

  it("is told by nothing past a move that waits from elsewhere", async () => {
    const was = await wasOf(
      {
        categories: ["books", "invoices"],
        acceptedAt: on(10),
        before: [{ categories: ["contact"], acceptedAt: on(1) }],
      },
      ["address"],
    );
    expect(was?.("contact", on(5))).toEqual({ category: "contact" });
    expect(was?.("contact", on(15))).toBeUndefined();
  });

  it("is that of its key where every name dropped with its own may have been", async () => {
    const was = await wasOf(
      {
        categories: ["invoices"],
        acceptedAt: on(20),
        renamed: on(10),
        before: [
          { categories: ["contact"], acceptedAt: on(1) },
          { categories: ["books", "offers"], acceptedAt: on(1) },
          { categories: ["invoices"], acceptedAt: on(10), renamed: on(10) },
        ],
      },
      ["address"],
    );
    expect(was?.("books", on(5))).toEqual({ category: "books", fromHere: true });
    expect(was?.("elsewhere", on(5))).toBeUndefined();
  });

  it("is told by nothing while the database knows none of its names", async () => {
    expect(await wasOf(undefined, ["addr", "address"])).toBeUndefined();
  });
});

describe("the fields a forget ledger holds of an accepted declaration", () => {
  it("gives back each field's categories in order, of those the reader knows", async () => {
    const ledger = await memory().createForgetLedger({ tenant: "default" });
    const written = await readDeclarationLedger({ ledger });
    await written.record({
      categories: {},
      fields: {
        "event:customer.Ordered:address": { categories: ["invoices", "contact"], acceptedAt: AT },
        "event:customer.Ordered:email": { categories: ["contact"], acceptedAt: AT },
      },
    });
    const read = await readDeclarationLedger({ ledger });
    expect(
      await read.fields(
        [
          "event:customer.Ordered:address",
          "event:customer.Ordered:email",
          "event:customer.Ordered:note",
        ],
        ["contact", "invoices"],
      ),
    ).toEqual(
      new Map([
        ["event:customer.Ordered:address", { categories: ["invoices", "contact"], acceptedAt: AT }],
        ["event:customer.Ordered:email", { categories: ["contact"], acceptedAt: AT }],
      ]),
    );
    expect(await read.fields(["event:customer.Ordered:address"], ["contact"])).toEqual(
      new Map([["event:customer.Ordered:address", { categories: ["contact"], acceptedAt: AT }]]),
    );
  });
});

describe("sealedBeforeIn of a value in the clear", () => {
  it("tells whether a field was marked in a category at a time, by what the database accepted until then", async () => {
    const on = (day: number): string => `2026-03-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    const place = (category: string, day: number) => ({
      categories: [category],
      acceptedAt: on(day),
      fromLedger: true as const,
    });
    const before = await sealedBeforeIn(
      {
        acceptedDeclaration: {
          get: async () => ({
            categories: declared(null).categories,
            fields: {
              [FIELD]: { ...place("invoices", 20), before: [place("contact", 5)] },
              "event:customer.Ordered:phone": place("offers", 10),
            },
          }),
          put: async () => {},
        },
      },
      () => "event:customer.Ordered",
      { id: "e-1", written: on(1), position: 1 } as RecordAt,
    )({ field: "address", category: "invoices", from: [] });
    const marked = (category: string, days: readonly number[]) =>
      days.map((day) => before?.wasMarked?.(category, on(day)));
    expect(marked("contact", [4, 5, 19, 20])).toEqual([false, true, true, false]);
    expect(marked("invoices", [19, 20, 21])).toEqual([false, true, true]);
    expect(marked("offers", [9, 10])).toEqual([false, true]);
  });
});

describe("the key of a value a rotation has replaced", () => {
  const keyed = (fingerprint: string, from?: string) => ({
    category: "offers",
    key: { fingerprint, key: "", kid: null },
    createdAt: AT,
    lastActiveAt: AT,
    retainedSince: null,
    ...(from === undefined
      ? {}
      : { origins: [{ category: "offers", field: FIELD, from: [from] }] }),
  });
  const keys = {
    predecessors: async (_person: string, [of]: readonly string[]) =>
      of === "shared-2" ? ["shared-1"] : [],
  };

  it("is the one in its place, while the one it was under before waits for its turn", async () => {
    const shared = keyed("shared-2", "kept-1");
    const kept = keyed("kept-1");
    const keyOf = await heldKeyOf(keys, "c-1", [shared, kept]);
    expect(keyOf("shared-1")).toBe(shared);
    expect(keyOf("shared-2")).toBe(shared);
    expect(keyOf("kept-1")).toBe(kept);
    expect(keyOf("gone")).toBeUndefined();
  });

  it("asks nothing where no key says where its values were", async () => {
    const keyOf = await heldKeyOf(
      { predecessors: () => Promise.reject(new Error("asked")) },
      "c-1",
      [keyed("shared-2")],
    );
    expect(keyOf("shared-2")).toBeDefined();
  });
});
