import { describe, expect, it } from "vitest";
import { lineageOf } from "./lineage.ts";

const event = (key: string, typeName: string, formerly: readonly string[] | null) => ({
  key,
  typeName,
  path: `/project/app/domain/order/${key}.ts`,
  relativePath: `app/domain/order/${key}.ts`,
  upcasts:
    formerly === null
      ? null
      : {
          path: `/project/app/domain/order/${key}.upcast.ts`,
          relativePath: `app/domain/order/${key}.upcast.ts`,
          chain: false,
          formerly,
        },
});

describe("lineageOf", () => {
  it("names every event under its own name and each of its former names, and nothing else", () => {
    const lineage = lineageOf({
      events: [
        event("orderPlaced", "OrderPlaced", ["OrderCreated"]),
        event("orderPaid", "OrderPaid", null),
      ],
      retired: [event("orderNoted", "OrderNoted", null)],
    });
    expect([...lineage]).toEqual([
      ["OrderCreated", { key: "orderPlaced", typeName: "OrderPlaced", retired: false }],
      ["OrderPlaced", { key: "orderPlaced", typeName: "OrderPlaced", retired: false }],
      ["OrderPaid", { key: "orderPaid", typeName: "OrderPaid", retired: false }],
      ["OrderNoted", { key: "orderNoted", typeName: "OrderNoted", retired: true }],
    ]);
  });
});
