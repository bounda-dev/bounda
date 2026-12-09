import { describe, expect, it } from "vitest";
import {
  formerlyOf,
  formerNameProblem,
  lineageOf,
  lineageProblems,
  mergedNameProblem,
  mergedOf,
  mergedReactionProblem,
  reactionNameProblems,
  streamLineageProblems,
} from "./lineage.ts";
import type { Registry } from "./registry.ts";

const noop = (): object => ({});

const aggregates = {
  order: {
    events: { orderPlaced: { evolve: noop }, orderPaid: { evolve: noop } },
    retired: { orderArchived: { retired: true } },
    upcasts: {
      orderPlaced: { formerly: ["OrderCreated", "OrderOpened"], merged: ["OrderImported"] },
      orderPaid: { upcasts: [noop], merged: ["PaymentTaken"] },
      orderArchived: { formerly: ["OrderShelved"], merged: ["OrderClosed"] },
    },
    commands: {},
    policies: {},
    processes: {},
  },
} as unknown as Registry["aggregates"];

describe("lineageOf", () => {
  it("reads every name an aggregate's events were stored under, their own or merged into them, as its current event", () => {
    const placed = { type: "OrderPlaced", retired: false, identity: "OrderCreated" };
    const paid = { type: "OrderPaid", retired: false, identity: "OrderPaid" };
    const archived = { type: "OrderArchived", retired: true, identity: "OrderShelved" };
    expect([...lineageOf(aggregates, "order")]).toEqual([
      ["OrderCreated", { ...placed, merged: false }],
      ["OrderOpened", { ...placed, merged: false }],
      ["OrderImported", { ...placed, merged: true }],
      ["PaymentTaken", { ...paid, merged: true }],
      ["OrderShelved", { ...archived, merged: false }],
      ["OrderClosed", { ...archived, merged: true }],
      ["OrderPlaced", { ...placed, merged: false }],
      ["OrderPaid", { ...paid, merged: false }],
      ["OrderArchived", { ...archived, merged: false }],
    ]);
  });

  it("gives a merge no identity of its own: the event's first own name keeps it, or its name of now", () => {
    const merging = (module: object) =>
      lineageOf(
        { order: { ...aggregates.order, upcasts: { orderPlaced: module } } } as never,
        "order",
      ).get("OrderPlaced")?.identity;
    expect(merging({ formerly: ["OrderCreated"], merged: ["OrderImported"] })).toBe("OrderCreated");
    expect(merging({ merged: ["OrderCreated", "OrderImported"] })).toBe("OrderPlaced");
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

describe("formerlyOf and mergedOf", () => {
  it("give the names a module lists, and none for what is not a list of names", () => {
    expect(formerlyOf({ formerly: ["OrderCreated"], merged: ["OrderImported"] })).toEqual([
      "OrderCreated",
    ]);
    expect(mergedOf({ formerly: ["OrderCreated"], merged: ["OrderImported"] })).toEqual([
      "OrderImported",
    ]);
    expect(formerlyOf({ upcasts: [noop] } as never)).toEqual([]);
    expect(mergedOf({ upcasts: [noop] } as never)).toEqual([]);
    expect(formerlyOf(undefined)).toEqual([]);
    expect(formerlyOf({ formerly: "OrderCreated" } as never)).toEqual([]);
    expect(formerlyOf({ formerly: ["OrderCreated", 4] } as never)).toEqual(["OrderCreated"]);
    expect(mergedOf({ merged: ["OrderImported", 4] } as never)).toEqual(["OrderImported"]);
  });
});

describe("lineageProblems", () => {
  const problemsOf = (
    formerly: Readonly<Record<string, unknown>>,
    merged: Readonly<Record<string, unknown>> = {},
  ) =>
    lineageProblems({
      aggregate: "order",
      declared: Object.fromEntries(
        [...new Set([...Object.keys(formerly), ...Object.keys(merged)])].map((key) => [
          key,
          { formerly: formerly[key], merged: merged[key] },
        ]),
      ),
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

  it("holds merged to the same rules, in the same words", () => {
    expect(problemsOf({}, { orderPlaced: ["OrderImported", "OrderTaken"] })).toEqual([]);
    expect(problemsOf({}, { orderPlaced: [], orderPaid: "PaymentTaken" })).toEqual([
      {
        key: "orderPlaced",
        message: 'export "merged" must be a non-empty array of the event types merged into it',
      },
      {
        key: "orderPaid",
        message: 'export "merged" must be a non-empty array of the event types merged into it',
      },
    ]);
    expect(
      problemsOf(
        {},
        {
          orderPlaced: [
            "order-imported",
            "OrderTaken",
            "OrderTaken",
            "OrderPaid",
            "OrderArchived",
            "ScheduledCommandFailed",
          ],
        },
      ).map(({ message }) => message),
    ).toEqual([
      'merged names "order-imported", which is no event type such as "OrderCreated"',
      'merged names "OrderTaken" twice',
      'merged names "OrderPaid", which is an event of the aggregate "order" now; a name is current or merged',
      'merged names "OrderArchived", which is a retired event of the aggregate "order"; a name is retired or merged',
      `merged names "ScheduledCommandFailed", the runtime's own event`,
    ]);
  });

  it("refuses a name in both formerly and merged of one event, and one two events claim across them", () => {
    expect(
      problemsOf(
        { orderPlaced: ["OrderCreated"], orderArchived: ["OrderShelved"] },
        { orderPlaced: ["OrderCreated", "OrderImported"], orderPaid: ["OrderImported"] },
      ),
    ).toEqual([
      {
        key: "orderPlaced",
        message:
          'merged names "OrderCreated", which formerly names too; a name is former or merged',
      },
      {
        key: "orderPaid",
        message:
          'merged names "OrderImported", which OrderPlaced names too; a stored type reads as one event',
      },
    ]);
    expect(
      problemsOf({ orderPaid: ["OrderImported"] }, { orderArchived: ["OrderImported"] }),
    ).toEqual([
      {
        key: "orderArchived",
        message:
          'merged names "OrderImported", which OrderPaid names too; a stored type reads as one event',
      },
    ]);
  });
});

describe("mergedReactionProblem", () => {
  const args = { name: "EmailChanged", type: "ContactChanged", aggregate: "customer" };

  it("says what a reaction named after a merged name would take, and to fold it into the reaction to the type or tell the events apart", () => {
    expect(mergedReactionProblem({ ...args, reaction: "policy" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a policy named after it would react to every ContactChanged, not only those stored as EmailChanged; fold it into the policy that does the same on ContactChanged, if there is one, or make it tell them apart by the payload and export "on" naming "ContactChanged"',
    );
    expect(mergedReactionProblem({ ...args, reaction: "projection" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a projection named after it would project every ContactChanged, not only those stored as EmailChanged; fold it into the read model\'s projection of ContactChanged, if there is one, or make it tell them apart by the payload and export "on" naming "ContactChanged"',
    );
  });

  it("tells a process handler to take the type's name, or to fold into the handler the process has for it", () => {
    expect(mergedReactionProblem({ ...args, reaction: "handler" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as EmailChanged; make it tell them apart by the payload and rename it on-contact-changed.ts',
    );
    expect(mergedReactionProblem({ ...args, reaction: "handler", handledBy: "contactSet" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so a handler named after it would handle every ContactChanged, not only those stored as EmailChanged; fold it into on-contact-set.ts, the process\'s handler of ContactChanged, and make that tell them apart by the payload',
    );
  });
});

describe("mergedNameProblem", () => {
  const args = {
    name: "EmailChanged",
    type: "ContactChanged",
    aggregate: "customer",
    named: false,
  };

  it("says what naming the type a merged name went into would take, never just to name it", () => {
    expect(mergedNameProblem({ ...args, reaction: "policy" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so naming "ContactChanged" in "on" instead would react to every ContactChanged, not only those stored as EmailChanged; fold it into the policy that does the same on ContactChanged, if there is one, or make it tell them apart by the payload and name "ContactChanged"',
    );
    expect(mergedNameProblem({ ...args, reaction: "projection" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", so naming "ContactChanged" in "on" instead would project every ContactChanged, not only those stored as EmailChanged; fold it into the read model\'s projection of ContactChanged, if there is one, or make it tell them apart by the payload and name "ContactChanged"',
    );
    expect(mergedNameProblem({ ...args, reaction: "process" })).toBe(
      '"customer.EmailChanged" was merged into "customer.ContactChanged", so naming events.customer.ContactChanged instead would take every ContactChanged, not only those stored as EmailChanged; make the process tell them apart by the payload and name events.customer.ContactChanged',
    );
    expect(mergedNameProblem({ ...args, reaction: "correlate" })).toBe(
      '"customer.EmailChanged" was merged into "customer.ContactChanged", so correlating from.customer.ContactChanged(…) instead would correlate every ContactChanged, not only those stored as EmailChanged; correlate from.customer.ContactChanged(…), telling them apart by the payload',
    );
  });

  it("tells what names the type already to take the merged name out, or a correlate to fold into the type's", () => {
    const named = { ...args, named: true };
    expect(mergedNameProblem({ ...named, reaction: "policy" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", and "on" names "ContactChanged" already, so the policy reacts to every ContactChanged, those stored as EmailChanged too; take "EmailChanged" out of it and make the policy tell them apart by the payload',
    );
    expect(mergedNameProblem({ ...named, reaction: "projection" })).toBe(
      '"EmailChanged" was merged into "ContactChanged" in the aggregate "customer", and "on" names "ContactChanged" already, so the projection projects every ContactChanged, those stored as EmailChanged too; take "EmailChanged" out of it and make the projection tell them apart by the payload',
    );
    expect(mergedNameProblem({ ...named, reaction: "process" })).toBe(
      '"customer.EmailChanged" was merged into "customer.ContactChanged", and the same list of the config names events.customer.ContactChanged already, so the process takes every ContactChanged, those stored as EmailChanged too; take events.customer.EmailChanged out of it and make the process tell them apart by the payload',
    );
    expect(mergedNameProblem({ ...named, reaction: "correlate" })).toBe(
      '"customer.EmailChanged" was merged into "customer.ContactChanged", and correlate names from.customer.ContactChanged(…) already, so it correlates every ContactChanged, those stored as EmailChanged too; fold this one into it, telling them apart by the payload',
    );
  });
});

describe("formerNameProblem", () => {
  const args = {
    name: "OrderCreated",
    type: "OrderPlaced",
    aggregate: "order",
    named: false,
  };

  it("says to name the event as it is named now, as each names it", () => {
    expect(formerNameProblem({ ...args, reaction: "policy" })).toBe(
      '"OrderCreated" is now "OrderPlaced" in the aggregate "order"; name that in "on"',
    );
    expect(formerNameProblem({ ...args, reaction: "projection" })).toBe(
      '"OrderCreated" is now "OrderPlaced" in the aggregate "order"; name that in "on"',
    );
    expect(formerNameProblem({ ...args, reaction: "process" })).toBe(
      '"order.OrderCreated" is now "order.OrderPlaced"; name events.order.OrderPlaced',
    );
    expect(formerNameProblem({ ...args, reaction: "correlate" })).toBe(
      '"order.OrderCreated" is now "order.OrderPlaced"; correlate from.order.OrderPlaced(…)',
    );
  });

  it("tells what names the event already to take the former name out", () => {
    const named = { ...args, named: true };
    expect(formerNameProblem({ ...named, reaction: "policy" })).toBe(
      '"OrderCreated" is now "OrderPlaced" in the aggregate "order", which "on" names already; take "OrderCreated" out of it',
    );
    expect(formerNameProblem({ ...named, reaction: "process" })).toBe(
      '"order.OrderCreated" is now "order.OrderPlaced", which the same list of the config names already; take events.order.OrderCreated out of it',
    );
    expect(formerNameProblem({ ...named, reaction: "correlate" })).toBe(
      '"order.OrderCreated" is now "order.OrderPlaced", which correlate names already; take from.order.OrderCreated(…) out of it',
    );
  });
});

describe("streamLineageProblems", () => {
  it("takes the names aggregates had, each claimed once, and those of the processes of one aggregate", () => {
    expect(
      streamLineageProblems({
        of: "aggregate",
        declared: { purchase: ["order", "sale"], invoice: ["bill"] },
        current: ["purchase", "customer"],
        retired: ["invoice"],
        reserved: ["bounda"],
      }),
    ).toEqual([]);
    expect(
      streamLineageProblems({
        of: "process",
        within: "purchase",
        declared: { charge: ["payment"] },
        current: ["charge"],
        retired: ["refund"],
        reserved: [],
      }),
    ).toEqual([]);
  });

  it("refuses what is no list of keys, a key twice, a current, retired, reserved or claimed name, its own included", () => {
    expect(
      streamLineageProblems({
        of: "aggregate",
        declared: {
          purchase: ["order", "order-old", "order", "purchase", "customer", "invoice", "bounda"],
          shipment: ["order"],
          invoice: [],
          customer: "client",
        },
        current: ["purchase", "shipment", "customer"],
        retired: ["invoice"],
        reserved: ["bounda"],
      }),
    ).toEqual(
      [
        [
          "purchase",
          'formerly names "order-old", which is no aggregate\'s name, the camelCase key of its folder such as "order"',
        ],
        ["purchase", 'formerly names "order" twice'],
        [
          "purchase",
          'formerly names "purchase", which is an aggregate of the app now; a name is current or former',
        ],
        [
          "purchase",
          'formerly names "customer", which is an aggregate of the app now; a name is current or former',
        ],
        [
          "purchase",
          'formerly names "invoice", which is a retired aggregate of the app; a name is retired or former',
        ],
        ["purchase", 'formerly names "bounda", the runtime\'s own aggregate'],
        [
          "shipment",
          'formerly names "order", which "purchase" names too; a stored stream reads as one aggregate',
        ],
        [
          "invoice",
          'export "formerly" must be a non-empty array of the names the aggregate had before, oldest first',
        ],
        [
          "customer",
          'export "formerly" must be a non-empty array of the names the aggregate had before, oldest first',
        ],
      ].map(([key, message]) => ({ key, message })),
    );
  });

  it("names the aggregate whose processes it checks", () => {
    expect(
      streamLineageProblems({
        of: "process",
        within: "purchase",
        declared: { charge: ["charge", "refund", "Payment"] },
        current: ["charge"],
        retired: ["refund"],
        reserved: [],
      }).map(({ message }) => message),
    ).toEqual([
      'formerly names "charge", which is a process of the aggregate "purchase" now; a name is current or former',
      'formerly names "refund", which is a retired process of the aggregate "purchase"; a name is retired or former',
      'formerly names "Payment", which is no process\'s name, the camelCase key of its folder such as "orderPayment"',
    ]);
  });
});

describe("reactionNameProblems", () => {
  const why =
    "the events a policy or a process handled stay kept under every name it had, so give the policy another name";

  it("refuses a policy that takes a name a process had, or a retired process's", () => {
    expect(
      reactionNameProblems({
        policies: { notify: null, refund: null, charge: null, ship: null },
        processes: { notifier: ["notify"], charge: [] },
        retiredProcesses: { refund: ["giveBack"] },
      }),
    ).toEqual([
      { key: "notify", message: `"notify" is also a name of the process "notifier": ${why}` },
      { key: "refund", message: `"refund" is also a name of the retired process "refund": ${why}` },
    ]);
    expect(
      reactionNameProblems({
        policies: { giveBack: null },
        processes: {},
        retiredProcesses: { refund: ["giveBack"] },
      }),
    ).toEqual([
      {
        key: "giveBack",
        message: `"giveBack" is also a name of the retired process "refund": ${why}`,
      },
    ]);
  });

  it("refuses a policy of a renamed aggregate's events named, under a name it had, as another policy or a process", () => {
    expect(
      reactionNameProblems({
        policies: {
          customerNotify: { local: "notify", formerly: ["client", "patron"] },
          clientNotify: null,
          customerGreet: { local: "greet", formerly: ["client"] },
        },
        processes: { patronNotify: [] },
        retiredProcesses: {},
      }),
    ).toEqual([
      {
        key: "customerNotify",
        message: `as a policy of "client", a name the aggregate it reacts to had, it is "clientNotify", also a name of the policy "clientNotify": ${why}`,
      },
      {
        key: "customerNotify",
        message: `as a policy of "patron", a name the aggregate it reacts to had, it is "patronNotify", also a name of the process "patronNotify": ${why}`,
      },
    ]);
  });
});
