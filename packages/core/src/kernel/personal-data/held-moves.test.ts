import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { parseRetention } from "../../contracts/duration.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "./categories.ts";
import { createDisposableKey, seal } from "./crypto.ts";
import { readDeclarationLedger } from "./declaration-ledger.ts";
import {
  addHeld,
  createHoldingOpen,
  type HeldMoves,
  rewriteWaitsFor,
  sealedBeforeIn,
} from "./held-moves.ts";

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

describe("opening what a reseal moves while its move waits", () => {
  const holding = async (categories: readonly string[] | null) => {
    const key = await createDisposableKey();
    const sealed = await seal({ key, person: "c-1", category: "invoices", value: "1 Main St" });
    const open = createHoldingOpen({
      transaction: {
        acceptedDeclaration: { get: async () => declared(categories), put: async () => {} },
      },
      categories: marking,
      open: async () => ({ value: "1 Main St" }),
      owner: () => FIELD.slice(0, FIELD.lastIndexOf(":")),
    });
    return { open, sealed };
  };

  it.each([
    ["the database has its field in both", ["invoices", "contact"]],
    ["earlier code took its field back to where it was", ["invoices"]],
    ["the database knows nothing of its field yet", null],
  ] as const)(
    "leaves where it is a value moved to a category that keeps less while %s",
    async (_while, categories) => {
      const { open, sealed } = await holding(categories);
      expect(await open.open(sealed, "contact")).toBeNull();
      expect(open.held()).toBe(true);
    },
  );

  it.each([
    ["the move is accepted", ["contact"], "contact"],
    ["it stays in its category", ["invoices", "contact"], "invoices"],
    ["it is not told where it goes", ["invoices", "contact"], undefined],
  ] as const)("opens it when %s", async (_when, categories, into) => {
    const { open, sealed } = await holding(categories);
    expect(await open.open(sealed, into)).toEqual({ value: "1 Main St" });
    expect(open.held()).toBe(false);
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

describe("what a value was sealed under before", () => {
  const sealedIn = (owner: string | null) => {
    let reads = 0;
    const transaction = {
      acceptedDeclaration: {
        get: async () => {
          reads += 1;
          return declared(["contact"]);
        },
        put: async () => {},
      },
    };
    return { of: sealedBeforeIn(transaction, () => owner), reads: () => reads };
  };

  it("tells its keys with when the database accepted its field, and what of its category, read once", async () => {
    const { of, reads } = sealedIn("event:customer.Ordered");
    const address = { field: "address", category: "contact", from: ["f-1"] };
    expect(await of(address)).toEqual({ from: ["f-1"], acceptedAt: AT });
    expect(await of({ field: "note", category: "invoices", from: ["f-1", "f-2"] })).toEqual({
      from: ["f-1", "f-2"],
      acceptedAt: null,
      rule: declared(null).categories.invoices,
    });
    expect(reads()).toBe(1);
    expect(await sealedIn(null).of(address)).toEqual({ from: ["f-1"], acceptedAt: null });
  });

  it("tells nothing of one written in the clear", async () => {
    const { of, reads } = sealedIn("event:customer.Ordered");
    expect(await of({ field: "address", category: "contact", from: [] })).toBeUndefined();
    expect(reads()).toBe(0);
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
