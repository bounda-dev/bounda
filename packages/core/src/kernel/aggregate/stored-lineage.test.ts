import { describe, expect, it } from "vitest";
import type {
  LineageName,
  LineageRole,
  RecordLineageArgs,
  StoredEventType,
} from "../../adapter/storage/event-store.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import { orderAggregateEntry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { COMMAND_LINEAGE } from "./command-lineage.ts";
import {
  AGGREGATE_LINEAGE,
  EVENT_LINEAGE,
  recordLineages,
  storedLineageOf,
} from "./stored-lineage.ts";

// `OrderPlaced` was stored as `OrderCreated`, then `OrderMade`, and took `OrderImported` in;
// `OrderNoted`, once `NoteAdded`, is retired. `PayOrder` was scheduled as `ChargeOrder`, then
// `SettleOrder`.
const aggregates = buildAggregates({
  registry: {
    aggregates: {
      order: {
        ...orderAggregateEntry(),
        commands: {
          ...orderAggregateEntry().commands,
          payOrder: {
            ...orderAggregateEntry().commands.payOrder,
            upcasts: { formerly: ["ChargeOrder", "SettleOrder"] },
          },
        },
        retired: { orderNoted: { retired: true } },
        upcasts: {
          orderPlaced: { formerly: ["OrderCreated", "OrderMade"], merged: ["OrderImported"] },
          orderNoted: { formerly: ["NoteAdded"] },
        },
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const processes = { all: [], retired: [] };

const row = (name: string, identity: string, role: LineageRole): LineageName => ({
  kind: EVENT_LINEAGE,
  scope: "order",
  name,
  identity,
  role,
});

const command = (name: string, identity: string, role: LineageRole): LineageName => ({
  kind: COMMAND_LINEAGE,
  scope: "",
  name,
  identity,
  role,
});

// Every command's lineage as the store records it once a start passed on a store that held none.
const COMMANDS = [
  command("ArchiveOrder", "ArchiveOrder", "current"),
  command("BreakOrder", "BreakOrder", "current"),
  command("ChargeOrder", "ChargeOrder", "former"),
  command("PayOrder", "ChargeOrder", "current"),
  command("PlaceOrder", "PlaceOrder", "current"),
  command("SettleOrder", "ChargeOrder", "former"),
  command("TouchOrder", "TouchOrder", "current"),
];

const identities = (resolved: ReturnType<typeof storedLineageOf>) =>
  Object.fromEntries(
    [...(resolved.aggregates.byName.order?.lineage ?? [])].map(([name, of]) => [name, of.identity]),
  );

describe("storedLineageOf", () => {
  it("records every name of each aggregate's, event's and command's lineage, by its role, on a store that recorded none, and keys each as before", () => {
    const resolved = storedLineageOf({ aggregates, processes, names: [], types: [] });
    expect(resolved.aggregates).toBe(aggregates);
    expect(resolved.problems).toEqual([]);
    expect(resolved.commandProblems).toEqual([]);
    expect(aggregates.commandsByType.PayOrder?.command.identity).toBe("ChargeOrder");
    expect(aggregates.commandsByType.PlaceOrder?.command.identity).toBe("PlaceOrder");
    expect(resolved.changes).toEqual([
      { kind: AGGREGATE_LINEAGE, scope: "", name: "order", identity: "order", role: "current" },
      ...COMMANDS,
      row("NoteAdded", "NoteAdded", "former"),
      row("OrderArchived", "OrderArchived", "current"),
      row("OrderCreated", "OrderCreated", "former"),
      row("OrderImported", "OrderCreated", "merged"),
      row("OrderMade", "OrderCreated", "former"),
      row("OrderNoted", "NoteAdded", "retired"),
      row("OrderPaid", "OrderPaid", "current"),
      row("OrderPlaced", "OrderCreated", "current"),
    ]);
  });

  it("keys every name of a lineage by the identity the store recorded for it, what commands reach included", () => {
    // `OrderMade`, renamed `OrderPlaced`, then `OrderCreated`, then back.
    const names = [
      row("OrderMade", "OrderMade", "former"),
      row("OrderPlaced", "OrderMade", "former"),
      row("OrderCreated", "OrderMade", "current"),
      row("NoteAdded", "NoteAdded", "former"),
      row("OrderNoted", "NoteAdded", "retired"),
    ];
    const resolved = storedLineageOf({ aggregates, processes, names, types: [] });
    expect(resolved.problems).toEqual([]);
    expect(identities(resolved)).toEqual({
      OrderCreated: "OrderMade",
      OrderMade: "OrderMade",
      OrderImported: "OrderMade",
      OrderPlaced: "OrderMade",
      NoteAdded: "NoteAdded",
      OrderNoted: "NoteAdded",
      OrderPaid: "OrderPaid",
      OrderArchived: "OrderArchived",
    });
    const order = resolved.aggregates.byName.order;
    expect(resolved.aggregates.commandsByType.PlaceOrder?.aggregate).toBe(order);
    expect(resolved.aggregates.storedMarks).toBe(aggregates.storedMarks);
    const again = storedLineageOf({ aggregates: resolved.aggregates, processes, names, types: [] });
    expect(again.aggregates).toBe(resolved.aggregates);
    expect(again.changes).toEqual(resolved.changes);
  });

  it("keys each command by the identity the store recorded for its lineage, wherever the runtime reaches it", () => {
    // `SettleOrder` was scheduled before `ChargeOrder`'s name was listed first.
    const names = [command("SettleOrder", "SettleOrder", "current")];
    const resolved = storedLineageOf({ aggregates, processes, names, types: [] });
    expect(resolved.commandProblems).toEqual([]);
    const order = resolved.aggregates.byName.order;
    expect(order?.commands.payOrder?.identity).toBe("SettleOrder");
    expect(resolved.aggregates.commandsByType.PayOrder?.command.identity).toBe("SettleOrder");
    expect(resolved.aggregates.commandsByType.PayOrder?.aggregate).toBe(order);
    for (const name of ["ChargeOrder", "PayOrder", "SettleOrder"]) {
      expect(resolved.aggregates.commandLineage.get(name)?.command).toBe(order?.commands.payOrder);
    }
    expect(resolved.aggregates.commandsByType.PlaceOrder?.command.identity).toBe("PlaceOrder");
    expect(identities(resolved)).toEqual(
      identities(storedLineageOf({ aggregates, processes, names: [], types: [] })),
    );
    expect(resolved.changes.filter(({ kind }) => kind === COMMAND_LINEAGE)).toEqual([
      command("ArchiveOrder", "ArchiveOrder", "current"),
      command("BreakOrder", "BreakOrder", "current"),
      command("ChargeOrder", "SettleOrder", "former"),
      command("PayOrder", "SettleOrder", "current"),
      command("PlaceOrder", "PlaceOrder", "current"),
      command("SettleOrder", "SettleOrder", "former"),
      command("TouchOrder", "TouchOrder", "current"),
    ]);
  });

  it("says what of the commands' lineages refuses, apart from the events', and leaves a command removed alone", () => {
    const problemsOf = (names: readonly LineageName[]) => {
      const resolved = storedLineageOf({ aggregates, processes, names, types: [] });
      expect(resolved.problems).toEqual([]);
      return resolved.commandProblems;
    };
    expect(problemsOf([command("CancelOrder", "CancelOrder", "current")])).toEqual([]);
    expect(
      problemsOf([
        command("PlaceOrder", "PlaceOrder", "former"),
        command("TouchOrder", "PlaceOrder", "current"),
      ]),
    ).toEqual([
      'PlaceOrder, TouchOrder: the store holds "PlaceOrder" and "TouchOrder" as names of one command, so two commands cannot take them: keep each in the formerly of one command, and give a new command a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problemsOf([
        command("ChargeOrder", "ChargeOrder", "current"),
        command("SettleOrder", "SettleOrder", "current"),
      ]),
    ).toEqual([
      'PayOrder: the store holds "ChargeOrder" and "SettleOrder" as names of different commands: list in formerly only the names the command had itself',
    ]);
    expect(
      problemsOf([
        command("ArchiveOrder", "ArchiveOrder", "former"),
        command("ShelveOrder", "ArchiveOrder", "current"),
      ]),
    ).toEqual([
      'ArchiveOrder: it takes "ArchiveOrder", which the store holds as a name of the command "ShelveOrder", which this code does not declare: if ArchiveOrder is that command renamed back, list "ShelveOrder" in its formerly; if it is a new command, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problemsOf([
        command("ChargeOrder", "ChargeOrder", "former"),
        command("SettleOrder", "ChargeOrder", "former"),
        command("RefundOrder", "ChargeOrder", "current"),
      ]),
    ).toEqual([
      'PayOrder: it takes "ChargeOrder" and "SettleOrder", which the store holds as names of the command "RefundOrder", which this code does not declare: if PayOrder is that command renamed back, list "RefundOrder" in its formerly; if it is a new command, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(problemsOf([command("BreakOrder", "BreakOrder", "retired")])).toEqual([
      'BreakOrder: the store holds "BreakOrder" as retired, which only a newer Bounda records of a command: deploy the newer code: roll forward, never back',
    ]);
  });

  it("lists what refuses several commands in code-point order", () => {
    const resolved = storedLineageOf({
      aggregates,
      processes,
      names: [
        command("TouchOrder", "TouchOrder", "retired"),
        command("BreakOrder", "BreakOrder", "retired"),
        command("ChargeOrder", "ChargeOrder", "current"),
        command("SettleOrder", "SettleOrder", "current"),
      ],
      types: [],
    });
    expect(resolved.commandProblems.map((problem) => problem.split(":")[0])).toEqual([
      "BreakOrder",
      "PayOrder",
      "TouchOrder",
    ]);
  });

  it("says what refuses each conflict, naming the aggregate and the event, in code-point order", () => {
    const problems = (names: readonly LineageName[]) =>
      storedLineageOf({ aggregates, processes, names, types: [] }).problems;
    expect(
      problems([
        row("OrderPaid", "OrderPlaced", "former"),
        row("OrderPlaced", "OrderPlaced", "current"),
      ]),
    ).toEqual([
      'order.OrderPaid, order.OrderPlaced: the store holds "OrderPaid" and "OrderPlaced" as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderCreated", "OrderCreated", "current"),
        row("OrderMade", "OrderMade", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: the store holds "OrderCreated" and "OrderMade" as names of different events: list in merged the names of an event it takes in, and in formerly only those it had itself',
    ]);
    expect(
      problems([
        row("OrderPaid", "OrderPaid", "former"),
        row("OrderSettled", "OrderPaid", "current"),
      ]),
    ).toEqual([
      'order.OrderPaid: it takes "OrderPaid", which the store holds as a name of the event "OrderSettled", which this code does not declare: if OrderPaid is that event renamed back, list "OrderSettled" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderCreated", "OrderCreated", "former"),
        row("OrderImported", "OrderCreated", "merged"),
        row("OrderMade", "OrderCreated", "former"),
        row("OrderBooked", "OrderCreated", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: it takes "OrderCreated", "OrderImported" and "OrderMade", which the store holds as names of the event "OrderBooked", which this code does not declare: if OrderPlaced is that event renamed back, list "OrderBooked" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    ]);
    expect(
      problems([
        row("OrderImported", "OrderBought", "former"),
        row("OrderBought", "OrderBought", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: merged takes in "OrderImported", which the store holds as a name of the event "OrderBought": list "OrderBought" in merged too, since a merge takes in a whole event',
    ]);
    expect(problems([row("OrderArchived", "OrderArchived", "retired")])).toEqual([
      'order.OrderArchived: "OrderArchived" was retired, so no event takes its name again: give the event another, with "OrderArchived" in its formerly if it reads the events retired under it',
    ]);
    expect(
      problems([
        row("OrderMade", "OrderPlaced", "merged"),
        row("OrderImported", "OrderPlaced", "former"),
        row("OrderPlaced", "OrderPlaced", "current"),
      ]),
    ).toEqual([
      'order.OrderPlaced: the store holds "OrderImported" as a name of this event itself, not of one merged into it: list it in formerly, not in merged',
      'order.OrderPlaced: the store holds "OrderMade" as merged into "OrderPlaced", so it stays in merged: list it there, never in formerly nor as an event\'s name',
    ]);
  });
});

describe("recordLineages", () => {
  // A store whose lineages read as `names`, and its catalogue as `types`, which keeps what each
  // call records.
  const storeOf = (names: readonly LineageName[], types: readonly StoredEventType[] = []) => {
    const recorded: RecordLineageArgs[] = [];
    return {
      recorded,
      eventStore: {
        lineageNames: async () => names,
        types: async () => types,
        recordLineage: async (args: RecordLineageArgs) => {
          recorded.push(args);
        },
      },
    };
  };

  it("records what the store holds otherwise as it reads now, not as a start read it", async () => {
    // Another start recorded `OrderPaid` and every name of `OrderPlaced`'s lineage since.
    const { recorded, eventStore } = storeOf([
      ...COMMANDS,
      row("OrderCreated", "OrderCreated", "former"),
      row("OrderImported", "OrderCreated", "merged"),
      row("OrderMade", "OrderCreated", "former"),
      row("OrderPaid", "OrderPaid", "current"),
      row("OrderPlaced", "OrderCreated", "current"),
    ]);
    await recordLineages({ eventStore, aggregates, processes, logger: silentLogger });
    expect(recorded).toEqual([
      {
        names: [
          { kind: AGGREGATE_LINEAGE, scope: "", name: "order", identity: "order", role: "current" },
          row("NoteAdded", "NoteAdded", "former"),
          row("OrderArchived", "OrderArchived", "current"),
          row("OrderNoted", "NoteAdded", "retired"),
        ],
      },
    ]);
  });

  it("records each aggregate the store recorded no name of under the one the store holds its streams under as it reads now", async () => {
    const renamed = buildAggregates({
      registry: {
        aggregates: {
          purchase: {
            ...orderAggregateEntry(),
            state: { initialState: {}, aggregateId: "orderId", formerly: ["sale", "order"] },
          },
        },
        readModels: {},
      } as unknown as Registry,
      ports: {},
    });
    const { recorded, eventStore } = storeOf(
      [],
      [{ aggregateType: "order", type: "OrderPlaced", schemaVersion: 1, opened: true }],
    );
    await recordLineages({ eventStore, aggregates: renamed, processes, logger: silentLogger });
    expect(
      recorded
        .flatMap(({ names }) => names)
        .filter(({ kind }) => kind === AGGREGATE_LINEAGE)
        .map(({ name, identity }) => `${name}:${identity}`),
    ).toEqual(["order:order", "purchase:order", "sale:order"]);
  });

  it("records nothing when the store holds every lineage as declared", async () => {
    const { recorded, eventStore } = storeOf(
      storedLineageOf({ aggregates, processes, names: [], types: [] }).changes,
    );
    await recordLineages({ eventStore, aggregates, processes, logger: silentLogger });
    expect(recorded).toEqual([]);
  });

  it("records nothing over lineages recorded since that refuse the code, and warns saying so", async () => {
    // A start since retired `OrderArchived`, and renamed `ArchiveOrder` `ShelveOrder`.
    const { recorded, eventStore } = storeOf([
      row("OrderArchived", "OrderArchived", "retired"),
      command("ArchiveOrder", "ArchiveOrder", "former"),
      command("ShelveOrder", "ArchiveOrder", "current"),
    ]);
    const warnings: unknown[] = [];
    await recordLineages({
      eventStore,
      aggregates,
      processes,
      logger: { ...silentLogger, warn: (message, fields) => warnings.push([message, fields]) },
    });
    expect(recorded).toEqual([]);
    expect(warnings).toEqual([
      [
        "the lineages recorded since this instance started refuse its code, which records none of its own: deploy the newer code",
        {
          problems: [
            'order.OrderArchived: "OrderArchived" was retired, so no event takes its name again: give the event another, with "OrderArchived" in its formerly if it reads the events retired under it',
            'ArchiveOrder: it takes "ArchiveOrder", which the store holds as a name of the command "ShelveOrder", which this code does not declare: if ArchiveOrder is that command renamed back, list "ShelveOrder" in its formerly; if it is a new command, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
          ],
        },
      ],
    ]);
  });
});

describe("storedLineageOf of aggregates and processes", () => {
  // `purchase` was `order`, `sale` is retired, and `purchase`'s process `payment` was
  // `orderPayment`, its `refund` retired.
  const renamed = buildAggregates({
    registry: {
      aggregates: {
        purchase: {
          ...orderAggregateEntry(),
          state: { initialState: {}, aggregateId: "orderId", formerly: ["order"] },
        },
      },
      retiredAggregates: { sale: { state: { retired: true }, literals: {} } },
      readModels: {},
    } as unknown as Registry,
    ports: {},
  });
  const steps = {
    all: [
      {
        name: "purchase.payment",
        aggregate: "purchase",
        key: "payment",
        identity: "order.orderPayment",
        formerly: ["orderPayment"],
      },
    ],
    retired: [
      {
        name: "purchase.refund",
        aggregate: "purchase",
        key: "refund",
        identity: "order.refund",
        formerly: [],
      },
    ],
  };
  const stream = (kind: string, scope: string, name: string, identity: string, role: LineageRole) =>
    ({ kind, scope, name, identity, role }) as LineageName;

  it("keeps a renamed aggregate's streams, its processes' and its events' lineages under the identity of its first name", () => {
    const resolved = storedLineageOf({
      aggregates: renamed,
      processes: steps,
      names: [],
      types: [],
    });
    expect(resolved.problems).toEqual([]);
    expect(resolved.aggregates.byName.purchase?.identity).toBe("order");
    expect(resolved.aggregates.byName.order).toBe(resolved.aggregates.byName.purchase);
    expect(resolved.processes).toEqual(
      new Map([
        ["purchase.payment", "order.orderPayment"],
        ["purchase.refund", "order.refund"],
      ]),
    );
    const recorded = resolved.changes.filter(
      ({ kind }) => kind !== EVENT_LINEAGE && kind !== COMMAND_LINEAGE,
    );
    expect(recorded).toEqual([
      stream("aggregate", "", "order", "order", "former"),
      stream("aggregate", "", "purchase", "order", "current"),
      stream("aggregate", "", "sale", "sale", "retired"),
      stream("process", "order", "orderPayment", "orderPayment", "former"),
      stream("process", "order", "payment", "orderPayment", "current"),
      stream("process", "order", "refund", "refund", "retired"),
    ]);
    expect(
      resolved.changes
        .filter(({ kind }) => kind === EVENT_LINEAGE)
        .every(({ scope }) => scope === "order"),
    ).toBe(true);
    // A command's lineage is the app's, whatever its aggregate is named.
    expect(
      resolved.changes
        .filter(({ kind }) => kind === COMMAND_LINEAGE)
        .every(({ scope, name, identity }) => scope === "" && identity === name),
    ).toBe(true);
  });

  it("names an event it refuses after the aggregate's name now, though the store holds it under its first", () => {
    const { problems } = storedLineageOf({
      aggregates: renamed,
      processes: steps,
      names: [row("OrderArchived", "OrderArchived", "retired")],
      types: [],
    });
    expect(problems.map((problem) => problem.split(":")[0])).toEqual(["purchase.OrderArchived"]);
  });

  it("keeps each command of a renamed aggregate under the identity the store recorded, and tells a conflict of its commands apart from one of its aggregate", () => {
    // `purchase`, once `order`, whose `PayOrder` was scheduled as `SettleOrder` before.
    const paying = buildAggregates({
      registry: {
        aggregates: {
          purchase: {
            ...orderAggregateEntry(),
            state: { initialState: {}, aggregateId: "orderId", formerly: ["order"] },
            commands: {
              ...orderAggregateEntry().commands,
              payOrder: {
                ...orderAggregateEntry().commands.payOrder,
                upcasts: { formerly: ["SettleOrder"] },
              },
            },
          },
        },
        readModels: {},
      } as unknown as Registry,
      ports: {},
    });
    const before = [
      stream("aggregate", "", "order", "order", "current"),
      stream(COMMAND_LINEAGE, "", "PayOrder", "SettleOrder", "current"),
      stream(COMMAND_LINEAGE, "", "SettleOrder", "SettleOrder", "former"),
    ];
    const resolved = storedLineageOf({ aggregates: paying, processes, names: before, types: [] });
    expect([resolved.problems, resolved.commandProblems]).toEqual([[], []]);
    const purchase = resolved.aggregates.byName.purchase;
    expect(purchase?.identity).toBe("order");
    expect(purchase?.commands.payOrder?.identity).toBe("SettleOrder");
    for (const name of ["PayOrder", "SettleOrder"]) {
      expect(resolved.aggregates.commandLineage.get(name)?.aggregate).toBe(purchase);
    }
    expect(resolved.aggregates.commandsByType.PayOrder?.aggregate).toBe(purchase);
    const conflicting = storedLineageOf({
      aggregates: paying,
      processes,
      names: [
        stream("aggregate", "", "order", "order", "current"),
        stream("aggregate", "", "purchase", "purchase", "current"),
        stream(COMMAND_LINEAGE, "", "PayOrder", "PayOrder", "current"),
        stream(COMMAND_LINEAGE, "", "SettleOrder", "SettleOrder", "current"),
      ],
      types: [],
    });
    expect(conflicting.problems).toEqual([
      'purchase: the store holds "order" and "purchase" as names of different aggregates: list in formerly only the names it had itself',
    ]);
    expect(conflicting.commandProblems).toEqual([
      'PayOrder: the store holds "PayOrder" and "SettleOrder" as names of different commands: list in formerly only the names the command had itself',
    ]);
  });

  // The store's catalogue, with a kind of event of each stream as it keeps them.
  const catalogue = (...aggregateTypes: readonly string[]): readonly StoredEventType[] =>
    aggregateTypes.map((aggregateType) => ({
      aggregateType,
      type: "OrderPlaced",
      schemaVersion: 1,
      opened: true,
    }));
  // `purchase`, with `formerly`, and its process `payment`, once `charge`.
  const purchase = (formerly: readonly string[]) =>
    buildAggregates({
      registry: {
        aggregates: {
          purchase: {
            ...orderAggregateEntry(),
            state: { initialState: {}, aggregateId: "orderId", formerly },
          },
        },
        readModels: {},
      } as unknown as Registry,
      ports: {},
    });
  const payment = {
    all: [
      {
        name: "purchase.payment",
        aggregate: "purchase",
        key: "payment",
        identity: "sale.charge",
        formerly: ["charge"],
      },
    ],
    retired: [],
  };

  it("keeps an aggregate or a process the store recorded no name of under the one it holds its streams under, an aggregate's under its processes' too", () => {
    const resolvedOf = (formerly: readonly string[], ...types: readonly string[]) =>
      storedLineageOf({
        aggregates: purchase(formerly),
        processes: payment,
        names: [],
        types: catalogue(...types),
      });
    const held = resolvedOf(["sale", "order"], "order", "invoice");
    expect(held.problems).toEqual([]);
    expect(held.aggregates.byName.purchase?.identity).toBe("order");
    expect(held.processes.get("purchase.payment")).toBe("order.charge");
    expect(
      held.changes.filter(({ kind }) => kind === AGGREGATE_LINEAGE || kind === "process"),
    ).toEqual([
      stream("aggregate", "", "order", "order", "former"),
      stream("aggregate", "", "purchase", "order", "current"),
      stream("aggregate", "", "sale", "order", "former"),
      stream("process", "order", "charge", "charge", "former"),
      stream("process", "order", "payment", "charge", "current"),
    ]);
    expect(resolvedOf(["sale"], "purchase").aggregates.byName.purchase?.identity).toBe("purchase");
    const processes = resolvedOf(["sale", "order"], "process:order.payment");
    expect(processes.aggregates.byName.purchase?.identity).toBe("order");
    expect(processes.processes.get("purchase.payment")).toBe("order.payment");
    // The instances of a process of another aggregate are none of its own.
    expect(
      resolvedOf(["sale", "order"], "order", "process:invoice.payment").processes.get(
        "purchase.payment",
      ),
    ).toBe("order.charge");
    // With no stream, its oldest former name.
    expect(resolvedOf(["sale", "order"]).aggregates.byName.purchase?.identity).toBe("sale");
  });

  it("refuses an aggregate or a process the store recorded no name of that it holds streams under two names of, and keeps one it recorded as recorded", () => {
    const problemsOf = (names: readonly LineageName[], ...types: readonly string[]) =>
      storedLineageOf({
        aggregates: purchase(["sale", "order"]),
        processes: payment,
        names,
        types: catalogue(...types),
      }).problems;
    expect([
      ...problemsOf([], "order", "sale"),
      ...problemsOf([], "order", "process:order.charge", "process:order.payment"),
    ]).toEqual([
      'purchase: the store holds streams under "order" and "sale", and has recorded no name of this aggregate: they are the streams of different aggregates, not of one renamed. Take out of formerly each name whose streams it does not read, and retire that aggregate: a folder of its name holding only its state.ts, exporting `export const retired = true`',
      'purchase.payment: the store holds streams under "charge" and "payment", and has recorded no name of this process: they are the streams of different processes, not of one renamed. Take out of formerly each name whose streams it does not read, and retire that process: a folder of its name holding only its index.ts, exporting `export const retired = true`',
    ]);
    expect(
      problemsOf(
        [
          stream("aggregate", "", "sale", "sale", "current"),
          stream("process", "sale", "charge", "charge", "current"),
        ],
        "order",
        "sale",
        "process:sale.charge",
        "process:sale.payment",
      ),
    ).toEqual([]);
  });

  it("keeps the aggregates as they are when the store holds them as declared, and a retired one's identity as the store recorded it", () => {
    const retiring = buildAggregates({
      registry: {
        aggregates: { order: orderAggregateEntry() },
        retiredAggregates: {
          sale: { state: { retired: true, formerly: ["shop"] }, literals: {} },
        },
        readModels: {},
      } as unknown as Registry,
      ports: {},
    });
    const declared = storedLineageOf({ aggregates: retiring, processes, names: [], types: [] });
    expect(declared.problems).toEqual([]);
    expect(declared.aggregates).toBe(retiring);
    const back = storedLineageOf({
      aggregates: retiring,
      processes,
      names: [
        stream("aggregate", "", "sale", "sale", "former"),
        stream("aggregate", "", "shop", "sale", "current"),
      ],
      types: [],
    });
    expect(back.problems).toEqual([]);
    expect(back.aggregates.retiredAggregates.map(({ identity }) => identity)).toEqual(["sale"]);
  });

  it("keeps the identity the store recorded for an aggregate renamed back", () => {
    const names = [
      stream("aggregate", "", "purchase", "purchase", "former"),
      stream("aggregate", "", "order", "purchase", "current"),
    ];
    const resolved = storedLineageOf({ aggregates: renamed, processes: steps, names, types: [] });
    expect(resolved.problems).toEqual([]);
    expect(resolved.aggregates.byName.purchase?.identity).toBe("purchase");
    expect(resolved.processes.get("purchase.payment")).toBe("purchase.orderPayment");
  });

  it("refuses two aggregates or processes taking the names of one, one taking those of several, and a name the store holds as merged, naming each as it is now", () => {
    const registryOf = (states: Readonly<Record<string, object>>) =>
      buildAggregates({
        registry: {
          aggregates: Object.fromEntries(
            Object.entries(states).map(([name, state], index) => [
              name,
              {
                ...orderAggregateEntry(),
                ...(index === 0 ? {} : { commands: {} }),
                state: { initialState: {}, aggregateId: "orderId", ...state },
              },
            ]),
          ),
          readModels: {},
        } as unknown as Registry,
        ports: {},
      });
    // A process of `purchase`, once `order`.
    const step = (key: string) => ({
      name: `purchase.${key}`,
      aggregate: "purchase",
      key,
      identity: `order.${key}`,
      formerly: [],
    });
    const problemsOf = (
      states: Readonly<Record<string, object>>,
      all: readonly ReturnType<typeof step>[],
      names: readonly LineageName[],
    ) =>
      storedLineageOf({
        aggregates: registryOf(states),
        processes: { all, retired: [] },
        names,
        types: [],
      }).problems;
    expect([
      ...problemsOf(
        { order: {}, purchase: {} },
        [],
        [
          stream("aggregate", "", "order", "order", "current"),
          stream("aggregate", "", "purchase", "order", "former"),
        ],
      ),
      ...problemsOf(
        { purchase: { formerly: ["order"] } },
        [step("charge"), step("payment")],
        [
          stream("aggregate", "", "order", "order", "former"),
          stream("aggregate", "", "purchase", "order", "current"),
          stream("process", "order", "payment", "payment", "current"),
          stream("process", "order", "charge", "payment", "former"),
        ],
      ),
      ...problemsOf(
        { order: { formerly: ["purchase", "sale"] } },
        [],
        [
          stream("aggregate", "", "purchase", "purchase", "current"),
          stream("aggregate", "", "sale", "sale", "current"),
        ],
      ),
      ...problemsOf(
        { purchase: { formerly: ["order"] } },
        [],
        [
          stream("aggregate", "", "order", "order", "former"),
          stream("aggregate", "", "purchase", "order", "former"),
          stream("aggregate", "", "shop", "order", "current"),
        ],
      ),
      ...problemsOf({ order: {} }, [], [stream("aggregate", "", "order", "order", "merged")]),
      ...problemsOf(
        { order: {}, purchase: {} },
        [{ ...step("charge"), name: "order.charge", aggregate: "order" }, step("payment")],
        [
          stream("aggregate", "", "order", "order", "current"),
          stream("aggregate", "", "purchase", "order", "former"),
          stream("process", "order", "payment", "payment", "current"),
          stream("process", "order", "charge", "payment", "former"),
        ],
      ),
    ]).toEqual([
      'order, purchase: the store holds "order" and "purchase" as names of one aggregate, so two aggregates cannot take them: keep each in the formerly of one aggregate\'s state.ts, and give a new aggregate a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
      'purchase.charge, purchase.payment: the store holds "charge" and "payment" as names of one process, so two processes cannot take them: keep each in the formerly of one process\'s index.ts, and give a new process a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
      'order: the store holds "purchase" and "sale" as names of different aggregates: list in formerly only the names it had itself',
      'purchase: it takes "order" and "purchase", which the store holds as names of the aggregate "shop", which this code does not declare: if purchase is that aggregate renamed back, list "shop" in the formerly of its state.ts; if it is a new aggregate, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
      'order: the store holds "order" as merged, which no aggregate is',
      'order, purchase: the store holds "order" and "purchase" as names of one aggregate, so two aggregates cannot take them: keep each in the formerly of one aggregate\'s state.ts, and give a new aggregate a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
      'order.charge, purchase.payment: the store holds "charge" and "payment" as names of one process, so two processes cannot take them: keep each in the formerly of one process\'s index.ts, and give a new process a name the store never held; if this code is older than a rename of them, deploy the newer code: roll forward, never back',
    ]);
  });

  it("refuses code older than a rename, and a retired aggregate's or process's name taken again", () => {
    const older = buildAggregates({
      registry: {
        aggregates: {
          order: orderAggregateEntry(),
          sale: { ...orderAggregateEntry(), commands: {} },
        },
        readModels: {},
      } as unknown as Registry,
      ports: {},
    });
    const olderSteps = {
      all: [
        {
          name: "order.refund",
          aggregate: "order",
          key: "refund",
          identity: "order.refund",
          formerly: [],
        },
      ],
      retired: [],
    };
    const names = storedLineageOf({
      aggregates: renamed,
      processes: steps,
      names: [],
      types: [],
    }).changes;
    expect(
      storedLineageOf({ aggregates: older, processes: olderSteps, names, types: [] }).problems,
    ).toEqual([
      'order.refund: "refund" was retired, so no process takes its name again: give the process another, with "refund" in the formerly of its index.ts if it reads the streams retired under it',
      'order: it takes "order", which the store holds as a name of the aggregate "purchase", which this code does not declare: if order is that aggregate renamed back, list "purchase" in the formerly of its state.ts; if it is a new aggregate, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
      'sale: "sale" was retired, so no aggregate takes its name again: give the aggregate another, with "sale" in the formerly of its state.ts if it reads the streams retired under it',
    ]);
  });
});
