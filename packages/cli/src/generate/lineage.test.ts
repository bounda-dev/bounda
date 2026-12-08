import { describe, expect, it } from "vitest";
import { lineageOf } from "./lineage.ts";

const event = (
  key: string,
  typeName: string,
  names: { readonly formerly?: readonly string[]; readonly merged?: readonly string[] } | null,
) => ({
  key,
  typeName,
  path: `/project/app/domain/order/${key}.ts`,
  relativePath: `app/domain/order/${key}.ts`,
  upcasts:
    names === null
      ? null
      : {
          path: `/project/app/domain/order/${key}.upcast.ts`,
          relativePath: `app/domain/order/${key}.upcast.ts`,
          chain: false,
          formerly: names.formerly ?? [],
          merged: names.merged ?? [],
        },
});

describe("lineageOf", () => {
  it("names every event under its own name, each of its former names and each type merged into it, and nothing else", () => {
    const lineage = lineageOf({
      events: [
        event("orderPlaced", "OrderPlaced", {
          formerly: ["OrderCreated"],
          merged: ["OrderImported"],
        }),
        event("orderPaid", "OrderPaid", null),
      ],
      retired: [event("orderNoted", "OrderNoted", { merged: ["OrderRemarked"] })],
    });
    const placed = { key: "orderPlaced", typeName: "OrderPlaced", retired: false };
    const noted = { key: "orderNoted", typeName: "OrderNoted", retired: true };
    expect([...lineage]).toEqual([
      ["OrderCreated", { ...placed, merged: false }],
      ["OrderImported", { ...placed, merged: true }],
      ["OrderRemarked", { ...noted, merged: true }],
      ["OrderPlaced", { ...placed, merged: false }],
      ["OrderPaid", { key: "orderPaid", typeName: "OrderPaid", retired: false, merged: false }],
      ["OrderNoted", { ...noted, merged: false }],
    ]);
  });
});
