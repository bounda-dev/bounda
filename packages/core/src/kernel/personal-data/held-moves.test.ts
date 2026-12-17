import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { memory } from "../../memory/index.ts";
import { createDisposableKey, seal } from "./crypto.ts";
import { readDeclarationLedger } from "./declaration-ledger.ts";
import { addHeld, createHoldingOpen } from "./held-moves.ts";

const AT = "2026-03-01T00:00:00.000Z";

const declared = (categories: readonly string[]): AcceptedDeclaration => ({
  categories: {},
  fields: { "event:customer.Ordered:address": { categories, acceptedAt: AT } },
});

describe("opening what a reseal moves while its move waits", () => {
  const holding = async (categories: readonly string[]) => {
    const key = await createDisposableKey();
    const sealed = await seal({ key, person: "c-1", category: "invoices", value: "1 Main St" });
    const open = createHoldingOpen({
      transaction: {
        acceptedDeclaration: { get: async () => declared(categories), put: async () => {} },
      },
      open: async () => ({ value: "1 Main St" }),
    });
    return { open, sealed };
  };

  it("leaves where it is a value whose move the database has yet to accept", async () => {
    const { open, sealed } = await holding(["invoices", "contact"]);
    expect(await open.open(sealed, "contact")).toBeNull();
    expect(open.held()).toBe(true);
  });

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
