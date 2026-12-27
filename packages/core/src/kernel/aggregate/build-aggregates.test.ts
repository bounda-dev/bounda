import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { gdpr } from "../laws/gdpr.ts";
import { NO_STORED_MARKS } from "../personal-data/stored-marks.ts";
import { choosePorts, orderAggregate, orderRegistry } from "../test-support.ts";
import { buildAggregates, byEveryName, isRetiredProcess } from "./build-aggregates.ts";
import { foldState } from "./fold-state.ts";

const ports = choosePorts(
  orderRegistry,
  resolveConfig({ storage: memory(), ports: { order: { notifier: "silent" } } }, [gdpr], null),
);

describe("buildAggregates", () => {
  it("compiles events, commands, schemas and ports", () => {
    const { byName } = buildAggregates({ registry: orderRegistry, ports });
    const order = byName.order;
    expect(order).toBeDefined();
    expect(order?.aggregateIdField).toBe("orderId");
    expect(order?.initialState).toEqual({ status: "new", total: 0 });
    expect(Object.keys(order?.eventsByType ?? {})).toEqual([
      "OrderPlaced",
      "OrderPaid",
      "OrderArchived",
    ]);
    expect(order?.events.orderArchived?.schema).toBeNull();
    expect(order?.events.orderPlaced?.schema).not.toBeNull();
    expect(byName.order?.ports).toHaveProperty("notifier");
    expect(order?.eventBuilders.orderPaid?.({ method: "card" })).toEqual({
      type: "OrderPaid",
      payload: { method: "card" },
    });
  });

  it("takes the schema version of an event from its upcasts", () => {
    const upcast = (payload: unknown): unknown => payload;
    const { byName } = buildAggregates({
      registry: {
        aggregates: {
          order: {
            ...orderRegistry.aggregates.order,
            upcasts: { orderPlaced: { upcasts: [upcast, upcast] } },
          },
        } as Registry["aggregates"],
        readModels: {},
      },
      ports,
    });
    expect(byName.order?.events.orderPlaced).toMatchObject({
      upcasts: [upcast, upcast],
      schemaVersion: 3,
    });
    expect(byName.order?.events.orderPaid).toMatchObject({ upcasts: [], schemaVersion: 1 });
  });

  it("reads every name an event was stored under, current, former and retired, as its current one", () => {
    const upcast = (payload: unknown): unknown => payload;
    const { byName } = buildAggregates({
      registry: {
        aggregates: {
          order: {
            ...orderRegistry.aggregates.order,
            retired: { orderNoted: { retired: true } },
            upcasts: {
              orderPlaced: { formerly: ["OrderCreated"], upcasts: [upcast] },
              orderNoted: { formerly: ["OrderRemarked"] },
            },
          },
        } as Registry["aggregates"],
        readModels: {},
      },
      ports,
    });
    const order = byName.order;
    expect(Object.fromEntries(order?.lineage ?? [])).toEqual({
      OrderCreated: {
        type: "OrderPlaced",
        retired: false,
        identity: "OrderCreated",
        merged: false,
      },
      OrderPlaced: { type: "OrderPlaced", retired: false, identity: "OrderCreated", merged: false },
      OrderPaid: { type: "OrderPaid", retired: false, identity: "OrderPaid", merged: false },
      OrderArchived: {
        type: "OrderArchived",
        retired: false,
        identity: "OrderArchived",
        merged: false,
      },
      OrderRemarked: {
        type: "OrderNoted",
        retired: true,
        identity: "OrderRemarked",
        merged: false,
      },
      OrderNoted: { type: "OrderNoted", retired: true, identity: "OrderRemarked", merged: false },
    });
    // What writes knows only the current names, and the version counts on across the rename.
    expect(Object.keys(order?.eventsByType ?? {})).toEqual([
      "OrderPlaced",
      "OrderPaid",
      "OrderArchived",
    ]);
    expect([...(order?.retired ?? [])]).toEqual(["OrderNoted"]);
    expect(order?.events.orderPlaced?.schemaVersion).toBe(2);
  });

  it("takes a command's schema version from its upcasts, and runs a command stored under any of its names as it", () => {
    const upcast = (payload: unknown): unknown => payload;
    const { byName, commandsByType, commandLineage } = buildAggregates({
      registry: {
        aggregates: {
          order: {
            ...orderAggregate,
            commands: {
              ...orderAggregate.commands,
              placeOrder: {
                ...orderAggregate.commands.placeOrder,
                upcasts: { upcasts: [upcast, upcast], formerly: ["SubmitOrder", "SendOrder"] },
              },
              payOrder: {
                ...orderAggregate.commands.payOrder,
                upcasts: { formerly: ["SettleOrder"] },
              },
            },
          },
        } as Registry["aggregates"],
        readModels: {},
      },
      ports,
    });
    const order = byName.order;
    expect(order?.commands.placeOrder).toMatchObject({
      type: "PlaceOrder",
      upcasts: [upcast, upcast],
      schemaVersion: 3,
      formerly: ["SubmitOrder", "SendOrder"],
      identity: "SubmitOrder",
    });
    expect(order?.commands.payOrder).toMatchObject({
      upcasts: [],
      schemaVersion: 1,
      formerly: ["SettleOrder"],
      identity: "SettleOrder",
    });
    expect(order?.commands.archiveOrder).toMatchObject({
      upcasts: [],
      schemaVersion: 1,
      formerly: [],
      identity: "ArchiveOrder",
    });
    expect(commandsByType.SubmitOrder).toBeUndefined();
    expect(
      Object.fromEntries(
        [...commandLineage].map(([name, of]) => [name, `${of.aggregate.name}.${of.command.key}`]),
      ),
    ).toEqual({
      SubmitOrder: "order.placeOrder",
      SendOrder: "order.placeOrder",
      SettleOrder: "order.payOrder",
      ...Object.fromEntries(
        Object.entries(commandsByType).map(([type, of]) => [type, `order.${of.command.key}`]),
      ),
    });
    expect(commandLineage.get("PlaceOrder")).toBe(commandsByType.PlaceOrder);
  });

  it("defaults the aggregate id field and the initial state without a state module", () => {
    const registry: Registry = {
      aggregates: {
        customer: { events: {}, commands: {}, policies: {}, processes: {}, literals: {} },
      },
      readModels: {},
    };
    const { byName } = buildAggregates({ registry, ports: {} });
    expect(byName.customer?.aggregateIdField).toBe("customerId");
    expect(byName.customer?.initialState).toEqual({});
  });

  it("takes the snapshot settings of the configuration, valid for the registry's fingerprint and the version", () => {
    const registry: Registry = {
      aggregates: { order: { ...orderAggregate, stateFingerprint: "abc" } },
      readModels: {},
    };
    const config = resolveConfig(
      {
        storage: memory(),
        ports: { order: { notifier: "silent" } },
        runtime: { overrides: { order: { snapshot: { every: 50, verify: 0.5, version: 3 } } } },
      },
      [gdpr],
      null,
    );
    expect(buildAggregates({ registry, ports, config }).byName.order?.snapshot).toEqual({
      every: 50,
      verify: 0.5,
      fingerprint: "abc:3",
    });
    expect(buildAggregates({ registry, ports }).byName.order?.snapshot).toBeNull();
    const without = resolveConfig(
      { storage: memory(), ports: { order: { notifier: "silent" } } },
      [gdpr],
      null,
    );
    expect(buildAggregates({ registry, ports, config: without }).byName.order?.snapshot).toBeNull();
  });

  it("refuses snapshots for an aggregate whose registry has no state fingerprint", () => {
    const config = resolveConfig(
      {
        storage: memory(),
        ports: { order: { notifier: "silent" } },
        runtime: { overrides: { order: { snapshot: { every: 50 } } } },
      },
      [gdpr],
      null,
    );
    expect(() => buildAggregates({ registry: orderRegistry, ports, config })).toThrow(
      new ConfigurationError(
        'runtime.overrides.order.snapshot: the registry has no state fingerprint for "order"; run bounda generate',
      ),
    );
  });

  it("rejects payload functions that do not return a schema", () => {
    const registry: Registry = {
      aggregates: {
        order: {
          events: { broken: { payload: (() => "nope") as never, evolve: () => ({}) } },
          commands: {},
          policies: {},
          processes: {},
          literals: {},
        },
      },
      readModels: {},
    };
    expect(() => buildAggregates({ registry, ports: {} })).toThrow(
      new ConfigurationError("aggregates.order.events.broken: payload must return a Zod schema"),
    );
    const brokenCommand: Registry = {
      aggregates: {
        order: {
          events: {},
          commands: { ship: { module: { payload: (() => "nope") as never, handler: () => [] } } },
          policies: {},
          processes: {},
          literals: {},
        },
      },
      readModels: {},
    };
    expect(() => buildAggregates({ registry: brokenCommand, ports: {} })).toThrow(
      new ConfigurationError("aggregates.order.commands.ship: payload must return a Zod schema"),
    );
  });

  it("rejects the same command type in two aggregates", () => {
    const module = { payload: ({ z }: PayloadArgs) => z.object({}), handler: () => [] };
    const registry: Registry = {
      aggregates: {
        order: {
          events: {},
          commands: { archive: { module } },
          policies: {},
          processes: {},
          literals: {},
        },
        customer: {
          events: {},
          commands: { archive: { module } },
          policies: {},
          processes: {},
          literals: {},
        },
      },
      readModels: {},
    };
    expect(() => buildAggregates({ registry, ports: {} })).toThrow(
      'Command "Archive" is defined in both "order" and "customer"',
    );
  });
});

// `validateRegistry` refuses a former name that is in use; built all the same, what has the name
// now keeps it.
describe("a former name another has now", () => {
  it("stays with the aggregate of that name", () => {
    const account = { name: "account", identity: "account", formerly: [] };
    const customer = { name: "customer", identity: "account", formerly: ["account", "client"] };
    expect(byEveryName([account, customer])).toEqual({ account, customer, client: customer });
  });

  it("stays with the state of that process", () => {
    const registry = {
      aggregates: {
        order: {
          ...orderAggregate,
          processes: {
            billing: { module: {} },
            payment: {
              module: { formerly: ["billing", "charge"] },
              stateUpcasts: { upcasts: [{ upcast: () => ({}) }] },
            },
          },
        },
      },
      readModels: {},
    } as unknown as Registry;
    const states = buildAggregates({ registry, ports }).byName.order?.processStates;
    expect(states?.billing?.schemaVersion).toBe(1);
    expect(states?.charge).toBe(states?.payment);
  });
});

describe("isRetiredProcess", () => {
  it("is never true of a name that says no aggregate", () => {
    const retiredAggregates = [{ name: "shipment", identity: "shipment", formerly: [] }];
    expect(isRetiredProcess({ byName: {}, retiredAggregates }, "shipment.dispatch")).toBe(true);
    expect(isRetiredProcess({ byName: {}, retiredAggregates }, "shipments")).toBe(false);
  });
});

describe("foldState", () => {
  const { byName } = buildAggregates({ registry: orderRegistry, ports });
  const order = byName.order as NonNullable<(typeof byName)["order"]>;
  const stored = (type: string, payload: unknown, version: number) => ({
    id: `e${version}`,
    aggregateType: "order",
    aggregateId: "o-1",
    version,
    position: version,
    type,
    payload,
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: false },
    person: null,
  });

  it("applies events in order from the initial state", () => {
    const { state } = foldState({
      storedMarks: NO_STORED_MARKS,
      aggregate: order,
      events: [stored("OrderPlaced", { total: 10 }, 1), stored("OrderPaid", { method: "card" }, 2)],
    });
    expect(state).toEqual({ status: "paid", total: 10 });
    expect(foldState({ storedMarks: NO_STORED_MARKS, aggregate: order, events: [] })).toEqual({
      state: { status: "new", total: 0 },
      created: false,
      opened: false,
      openedWithout: null,
    });
  });

  interface Ticket {
    readonly status: string;
    readonly tags: readonly string[];
    readonly note?: string;
  }
  const ticket = buildAggregates({
    registry: {
      aggregates: {
        ticket: {
          events: {
            ticketOpened: {
              begin: ({ event }: { event: { payload: { title: string } } }) => ({
                status: "open",
                title: event.payload.title,
                tags: [],
              }),
            },
            ticketTagged: {
              evolve: ({
                state,
                event,
              }: {
                state: Ticket;
                event: { payload: { tag: string } };
              }) => ({
                tags: [...state.tags, event.payload.tag],
                note: `tagged ${event.payload.tag}`,
              }),
            },
            ticketClosed: { evolve: () => ({ status: "closed", note: undefined }) },
            ticketImported: { begin: () => ({ status: "imported", tags: [] }) },
            ticketBroken: { evolve: () => "closed" as never },
          },
          commands: {},
          policies: {},
          processes: {},
          literals: {},
        },
      },
      readModels: {},
    },
    ports: {},
  }).byName.ticket as NonNullable<ReturnType<typeof buildAggregates>["byName"][string]>;
  const system = (version: number) => {
    const event = stored("ScheduledCommandFailed", {}, version);
    return { ...event, metadata: { ...event.metadata, system: true } };
  };

  it("opens the aggregate with begin and merges what each evolve returns over the state", () => {
    expect(ticket.opensWithBegin).toBe(true);
    expect(order.opensWithBegin).toBe(false);
    expect(
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: ticket,
        events: [
          stored("TicketOpened", { title: "Broken login" }, 1),
          stored("TicketTagged", { tag: "auth" }, 2),
          stored("TicketClosed", {}, 3),
        ],
      }),
    ).toEqual({
      state: { status: "closed", title: "Broken login", tags: ["auth"], note: "tagged auth" },
      created: true,
      opened: true,
      openedWithout: null,
    });
  });

  it("leaves the aggregate unopened by a system event, which may come first", () => {
    expect(
      foldState({ storedMarks: NO_STORED_MARKS, aggregate: ticket, events: [system(1)] }),
    ).toEqual({
      state: {},
      created: false,
      opened: false,
      openedWithout: null,
    });
    expect(
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: ticket,
        events: [system(1), stored("TicketOpened", { title: "A" }, 2)],
      }),
    ).toMatchObject({
      state: { status: "open", title: "A" },
      created: true,
      opened: true,
      openedWithout: null,
    });
  });

  it("applies an opening event without begin, and names it, for a stream older than begin", () => {
    expect(
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: ticket,
        events: [stored("TicketClosed", {}, 1)],
      }),
    ).toEqual({
      state: { status: "closed" },
      created: true,
      opened: true,
      openedWithout: "TicketClosed",
    });
  });

  it("folds an event that only exports begin on an aggregate that exists over its state", () => {
    expect(
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: ticket,
        events: [stored("TicketOpened", { title: "A" }, 1), stored("TicketImported", {}, 2)],
      }).state,
    ).toEqual({ status: "imported", title: "A", tags: [] });
  });

  it("fails on an evolve that returns something other than an object", () => {
    expect(() =>
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: ticket,
        events: [stored("TicketOpened", { title: "A" }, 1), stored("TicketBroken", {}, 2)],
      }),
    ).toThrow('Aggregate "ticket" folded "TicketBroken" into a state that is not an object');
  });

  it("fails on a stored event the aggregate no longer defines", () => {
    expect(() =>
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: order,
        events: [stored("OrderShipped", {}, 1)],
      }),
    ).toThrow('Aggregate "order" has no event module for stored event "OrderShipped"');
  });
});
