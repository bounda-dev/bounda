import { describe, expect, it } from "vitest";
import { formerlyOf, formerlyProblems, lineageOf } from "./lineage.ts";
import type { Registry } from "./registry.ts";

const noop = (): object => ({});

const aggregates = {
  order: {
    events: { orderPlaced: { evolve: noop }, orderPaid: { evolve: noop } },
    retired: { orderArchived: { retired: true } },
    upcasts: {
      orderPlaced: { formerly: ["OrderCreated", "OrderOpened"] },
      orderPaid: { upcasts: [noop] },
      orderArchived: { formerly: ["OrderShelved"] },
    },
    commands: {},
    policies: {},
    processes: {},
  },
} as unknown as Registry["aggregates"];

describe("lineageOf", () => {
  it("reads every name an aggregate's events were stored under as its current event", () => {
    expect([...lineageOf(aggregates, "order")]).toEqual([
      ["OrderCreated", { type: "OrderPlaced", retired: false, identity: "OrderCreated" }],
      ["OrderOpened", { type: "OrderPlaced", retired: false, identity: "OrderCreated" }],
      ["OrderShelved", { type: "OrderArchived", retired: true, identity: "OrderShelved" }],
      ["OrderPlaced", { type: "OrderPlaced", retired: false, identity: "OrderCreated" }],
      ["OrderPaid", { type: "OrderPaid", retired: false, identity: "OrderPaid" }],
      ["OrderArchived", { type: "OrderArchived", retired: true, identity: "OrderShelved" }],
    ]);
  });

  it("knows no name of an aggregate the registry lacks", () => {
    expect(lineageOf(aggregates, "bounda").size).toBe(0);
    expect(lineageOf(aggregates, "invoice").size).toBe(0);
  });

  it("lets a current name win over the same name claimed as former", () => {
    const claimed = {
      order: {
        ...aggregates.order,
        upcasts: { orderPaid: { formerly: ["OrderPlaced"] } },
      },
    } as unknown as Registry["aggregates"];
    expect(lineageOf(claimed, "order").get("OrderPlaced")?.type).toBe("OrderPlaced");
  });
});

describe("formerlyOf", () => {
  it("gives the names a module lists, and none for what is not a list of names", () => {
    expect(formerlyOf({ formerly: ["OrderCreated"] })).toEqual(["OrderCreated"]);
    expect(formerlyOf({ upcasts: [noop] })).toEqual([]);
    expect(formerlyOf(undefined)).toEqual([]);
    expect(formerlyOf({ formerly: "OrderCreated" } as never)).toEqual([]);
    expect(formerlyOf({ formerly: ["OrderCreated", 4] } as never)).toEqual(["OrderCreated"]);
  });
});

describe("formerlyProblems", () => {
  const problemsOf = (formerly: Readonly<Record<string, unknown>>) =>
    formerlyProblems({
      aggregate: "order",
      formerly,
      events: ["orderPlaced", "orderPaid"],
      retired: ["orderArchived"],
      reserved: ["ScheduledCommandFailed"],
    });

  it("takes names of event types no event of the aggregate has now, each claimed once", () => {
    expect(
      problemsOf({ orderPlaced: ["OrderCreated", "OrderOpened"], orderPaid: ["OrderSettled"] }),
    ).toEqual([]);
  });

  it("refuses a formerly that is no list of names, or an empty one", () => {
    const message =
      'export "formerly" must be a non-empty array of the event types it was stored under, oldest first';
    expect(problemsOf({ orderPlaced: "OrderCreated", orderPaid: [] })).toEqual([
      { key: "orderPlaced", message },
      { key: "orderPaid", message },
    ]);
  });

  it("refuses what is no event type, and a name listed twice", () => {
    expect(
      problemsOf({ orderPlaced: ["orderCreated", "Order-Created", 3, "OrderCreated"] }),
    ).toEqual([
      {
        key: "orderPlaced",
        message: 'formerly names "orderCreated", which is no event type such as "OrderCreated"',
      },
      {
        key: "orderPlaced",
        message: 'formerly names "Order-Created", which is no event type such as "OrderCreated"',
      },
      {
        key: "orderPlaced",
        message: 'formerly names 3, which is no event type such as "OrderCreated"',
      },
    ]);
    expect(problemsOf({ orderPlaced: ["OrderCreated", "OrderCreated"] })).toEqual([
      { key: "orderPlaced", message: 'formerly names "OrderCreated" twice' },
    ]);
    // Not a name, though it reads as one as text.
    expect(problemsOf({ orderPlaced: [["OrderCreated"]] })).toEqual([
      {
        key: "orderPlaced",
        message: 'formerly names ["OrderCreated"], which is no event type such as "OrderCreated"',
      },
    ]);
  });

  it("refuses a current, retired or reserved name, its own included", () => {
    expect(
      problemsOf({
        orderPlaced: ["OrderPlaced", "OrderPaid"],
        orderPaid: ["OrderArchived", "ScheduledCommandFailed"],
      }),
    ).toEqual([
      {
        key: "orderPlaced",
        message:
          'formerly names "OrderPlaced", which is an event of the aggregate "order" now; a name is current or former',
      },
      {
        key: "orderPlaced",
        message:
          'formerly names "OrderPaid", which is an event of the aggregate "order" now; a name is current or former',
      },
      {
        key: "orderPaid",
        message:
          'formerly names "OrderArchived", which is a retired event of the aggregate "order"; a name is retired or former',
      },
      {
        key: "orderPaid",
        message: `formerly names "ScheduledCommandFailed", the runtime's own event`,
      },
    ]);
  });

  it("refuses a name two events claim, a retired one among them", () => {
    expect(problemsOf({ orderPlaced: ["OrderCreated"], orderArchived: ["OrderCreated"] })).toEqual([
      {
        key: "orderArchived",
        message:
          'formerly names "OrderCreated", which OrderPlaced names too; a stored type reads as one event',
      },
    ]);
  });
});
