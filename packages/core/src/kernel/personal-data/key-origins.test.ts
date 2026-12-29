import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { clearBy, mergedOrigins, originsUnder, sameOrigins, untoldOrigins } from "./key-origins.ts";

const FIELD = "event:customer.Ordered:address";
const origin = (category: string, ...from: readonly (string | null)[]) => ({
  category,
  field: FIELD,
  from,
});

describe("mergedOrigins", () => {
  it("names each field of a category once, with every key, in one order whatever the one given", () => {
    const other = { ...origin("contact", "k-9"), field: "event:customer.Ordered:email" };
    const merged = [origin("archive", "k-3"), origin("contact", null, "k-1", "k-2"), other];
    expect(
      mergedOrigins([
        other,
        origin("contact", "k-2", null),
        origin("archive", "k-3"),
        origin("contact", "k-1", "k-2"),
      ]),
    ).toEqual(merged);
    expect(mergedOrigins([])).toEqual([]);
  });

  it("tells two that say the same in another order as the same", () => {
    expect(
      sameOrigins(
        [origin("contact", "k-1", "k-2")],
        [origin("contact", "k-2"), origin("contact", "k-1")],
      ),
    ).toBe(true);
    expect(sameOrigins([origin("contact", "k-1")], [origin("contact", "k-1", null)])).toBe(false);
  });
});

describe("the origins an entry names", () => {
  it("are those of every key it names", () => {
    expect(
      originsUnder([
        { origins: [origin("contact", "k-1")] },
        {},
        { origins: [origin("contact", null)] },
      ]),
    ).toEqual([origin("contact", null, "k-1")]);
  });

  it("lack those the keys took since it was written", () => {
    const keys = [{ origins: [origin("contact", "k-1", "k-2")] }];
    expect(untoldOrigins(keys, undefined)).toEqual([origin("contact", "k-1", "k-2")]);
    expect(untoldOrigins(keys, [origin("contact", "k-1")])).toHaveLength(1);
    expect(untoldOrigins(keys, [origin("archive", "k-1", "k-2")])).toHaveLength(1);
    expect(untoldOrigins(keys, [origin("contact", "k-1", "k-2", null)])).toEqual([]);
  });
});

describe("clearBy", () => {
  it("names the category of what came from the clear, of a field the database accepted", () => {
    const declaration = {
      categories: {},
      fields: { [FIELD]: { categories: ["contact"], acceptedAt: "2026-01-01T00:00:00.000Z" } },
    } as unknown as AcceptedDeclaration;
    expect([...clearBy(declaration, [origin("contact", "k-1", null)])]).toEqual(["contact"]);
    expect([...clearBy(declaration, [origin("contact", "k-1")])]).toEqual([]);
    expect([...clearBy({ ...declaration, fields: {} }, [origin("contact", null)])]).toEqual([]);
    expect([...clearBy(null, [origin("contact", null)])]).toEqual([]);
  });
});
