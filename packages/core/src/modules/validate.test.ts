import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import type { ReadModelLiterals, Registry } from "./registry.ts";
import { validateRegistry } from "./validate.ts";

const noop = (): object => ({});

const order: Registry["aggregates"][string] = {
  state: { initialState: { status: "new" } },
  events: { orderPlaced: { evolve: noop } },
  commands: {
    placeOrder: { module: { handler: noop } },
  },
  policies: { notifyOnOrderPlaced: { module: { handler: noop } } },
  processes: {
    orderPayment: {
      module: { config: () => ({ startedBy: ["order.OrderPlaced"] }) },
      handlers: { order: { orderPaid: { handler: noop } } },
      deadlines: { timeout: { handler: noop } },
    },
  },
  literals: {},
};

const orderSummary: Registry["readModels"][string] = {
  view: { fields: () => ({}) },
  projections: { order: { orderPlaced: { project: noop } } },
  queries: { getOrder: { handler: noop } },
  literals: {},
};

const validRegistry: Registry = {
  aggregates: { order },
  readModels: { orderSummary },
};

// The order's payment process, declaring the names it had.
const renamedPayment = (
  formerly: readonly string[],
): Registry["aggregates"][string]["processes"][string] => {
  const payment = order.processes
    .orderPayment as Registry["aggregates"][string]["processes"][string];
  return { ...payment, module: { ...payment.module, formerly } };
};

const withOrder = (patch: Partial<Registry["aggregates"][string]>): Registry => ({
  aggregates: { order: { ...order, ...patch } },
  readModels: { orderSummary },
});

describe("validateRegistry", () => {
  it("checks upcast modules against the events and their shape", () => {
    const upcast = (payload: unknown): unknown => payload;
    expect(() =>
      validateRegistry(withOrder({ upcasts: { orderPlaced: { upcasts: [upcast] } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          upcasts: {
            orderShipped: { upcasts: [upcast] },
            orderPlaced: { upcasts: [] as never },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderShipped: there is no event "orderShipped" to upcast',
          '  aggregates.order.upcasts.orderPlaced: export "upcasts" must be a non-empty array of functions, oldest version first',
        ].join("\n"),
      ),
    );
    expect(() =>
      validateRegistry(
        withOrder({ upcasts: { orderPlaced: { upcasts: [upcast, "v2"] as never } } }),
      ),
    ).toThrow(/must be a non-empty array of functions/);
    expect(() =>
      validateRegistry(withOrder({ upcasts: { orderPlaced: { upcasts: "nope" as never } } })),
    ).toThrow(/must be a non-empty array of functions/);
  });

  it("takes a process's state upcast module only with a non-empty upcasts, beside a state, with deadlines as an object of names, and with nothing an event's exports", () => {
    const upcast = (state: unknown): unknown => state;
    const payment = order.processes
      .orderPayment as Registry["aggregates"][string]["processes"][string];
    const withState = (stateUpcasts: object, declaresState = true): Registry =>
      withOrder({
        processes: {
          orderPayment: {
            ...payment,
            module: { ...payment.module, ...(declaresState ? { state: noop } : {}) },
            stateUpcasts: stateUpcasts as never,
          },
        },
      });
    expect(() => validateRegistry(withState({ upcasts: [upcast] }))).not.toThrow();
    const path = "  aggregates.order.processes.orderPayment.stateUpcasts";
    expect(() =>
      validateRegistry(
        withState({ upcasts: [upcast], formerly: ["OrderPayment"], retired: true }, false),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          `${path}: exports "formerly", "retired": state.upcast.ts exports only "upcasts" and "deadlines", the schema history of the process's state`,
          `${path}: the process declares no state to upcast`,
        ].join("\n"),
      ),
    );
    expect(() => validateRegistry(withState({ merged: ["OrderPayment"] }))).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          `${path}: exports "merged": state.upcast.ts exports only "upcasts" and "deadlines", the schema history of the process's state`,
          `${path}: missing export "upcasts"`,
        ].join("\n"),
      ),
    );
    for (const upcasts of [[], [upcast, "v2"], "nope"]) {
      expect(() => validateRegistry(withState({ upcasts }))).toThrow(
        new ConfigurationError(
          `Invalid registry:\n${path}: export "upcasts" must be a non-empty array of functions, oldest version first`,
        ),
      );
    }
    expect(() =>
      validateRegistry(withState({ upcasts: [upcast], deadlines: { reminder: "nudge" } })),
    ).not.toThrow();
    for (const deadlines of [
      ["nudge"],
      { reminder: 1 },
      { reminder: "nudge", nudge: 1 },
      "reminder",
      null,
    ]) {
      expect(() => validateRegistry(withState({ upcasts: [upcast], deadlines }))).toThrow(
        new ConfigurationError(
          `Invalid registry:\n${path}: export "deadlines" must be an object of the names deadlines had before to the ones they have now`,
        ),
      );
    }
  });

  it("takes a retired event type only as a module exporting retired true, and no other module of that name", () => {
    const upcast = (payload: unknown): unknown => payload;
    expect(() =>
      validateRegistry(withOrder({ retired: { orderNoteAdded: { retired: true } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          retired: {
            orderNoteAdded: { retired: false } as never,
            orderLost: {} as never,
            orderPlaced: { retired: true },
          },
          upcasts: { orderNoteAdded: { upcasts: [upcast] } },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.retired.orderNoteAdded: export "retired" must be true',
          '  aggregates.order.retired.orderLost: export "retired" must be true',
          "  aggregates.order.retired.orderPlaced: is also aggregates.order.events.orderPlaced; an event is current or retired",
          '  aggregates.order.upcasts.orderNoteAdded: "orderNoteAdded" is retired, and a retired event is read as stored: its upcast module exports only "formerly" and "merged"',
        ].join("\n"),
      ),
    );
  });

  it("takes an upcast module that only renames or merges, next to a current or a retired event", () => {
    const upcast = (payload: unknown): unknown => payload;
    expect(() =>
      validateRegistry(
        withOrder({
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: { formerly: ["OrderCreated"] },
            orderNoteAdded: { formerly: ["OrderRemarked"] },
          },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: { merged: ["OrderCreated", "OrderImported"] },
            orderNoteAdded: { formerly: ["OrderRemarked"], merged: ["OrderCommented"] },
          },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          upcasts: { orderPlaced: { formerly: ["OrderCreated"], upcasts: [upcast] } },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          retired: { orderNoteAdded: { retired: true }, orderLost: { retired: true } },
          upcasts: {
            orderPlaced: {} as never,
            orderNoteAdded: { formerly: ["OrderRemarked"], upcasts: [upcast] },
            orderLost: {} as never,
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: missing export "upcasts", "formerly" or "merged"',
          '  aggregates.order.upcasts.orderNoteAdded: "orderNoteAdded" is retired, and a retired event is read as stored: its upcast module exports only "formerly" and "merged"',
          '  aggregates.order.upcasts.orderLost: missing export "formerly" or "merged"',
        ].join("\n"),
      ),
    );
  });

  it("refuses a former name that is malformed, repeated, current, retired, claimed twice or the runtime's", () => {
    expect(() =>
      validateRegistry(
        withOrder({
          events: { orderPlaced: { evolve: noop }, orderPaid: { evolve: noop } },
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: {
              formerly: ["order-created", "OrderOpened", "OrderOpened", "OrderPlaced"],
            },
            orderPaid: { formerly: ["OrderOpened", "OrderNoteAdded", "ScheduledCommandFailed"] },
            orderNoteAdded: { formerly: [] as never },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: formerly names "order-created", which is no event type such as "OrderCreated"',
          '  aggregates.order.upcasts.orderPlaced: formerly names "OrderOpened" twice',
          '  aggregates.order.upcasts.orderPlaced: formerly names "OrderPlaced", which is an event of the aggregate "order" now; a name is current or former',
          '  aggregates.order.upcasts.orderPaid: formerly names "OrderOpened", which OrderPlaced names too; a stored type reads as one event',
          '  aggregates.order.upcasts.orderPaid: formerly names "OrderNoteAdded", which is a retired event of the aggregate "order"; a name is retired or former',
          `  aggregates.order.upcasts.orderPaid: formerly names "ScheduledCommandFailed", the runtime's own event`,
          '  aggregates.order.upcasts.orderNoteAdded: export "formerly" must be a non-empty array of the event types it was stored under, oldest first',
        ].join("\n"),
      ),
    );
  });

  it("refuses a merged name by the rules of a former one, and one formerly or another event names too", () => {
    expect(() =>
      validateRegistry(
        withOrder({
          events: { orderPlaced: { evolve: noop }, orderPaid: { evolve: noop } },
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: {
              formerly: ["OrderCreated"],
              merged: ["order-imported", "OrderCreated", "OrderPaid", "OrderNoteAdded"],
            },
            orderPaid: { merged: ["OrderCreated", "ScheduledCommandFailed", "PaymentTaken"] },
            orderNoteAdded: { merged: [] as never },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: merged names "order-imported", which is no event type such as "OrderCreated"',
          '  aggregates.order.upcasts.orderPlaced: merged names "OrderCreated", which formerly names too; a name is former or merged',
          '  aggregates.order.upcasts.orderPlaced: merged names "OrderPaid", which is an event of the aggregate "order" now; a name is current or merged',
          '  aggregates.order.upcasts.orderPlaced: merged names "OrderNoteAdded", which is a retired event of the aggregate "order"; a name is retired or merged',
          '  aggregates.order.upcasts.orderPaid: merged names "OrderCreated", which OrderPlaced names too; a stored type reads as one event',
          `  aggregates.order.upcasts.orderPaid: merged names "ScheduledCommandFailed", the runtime's own event`,
          '  aggregates.order.upcasts.orderNoteAdded: export "merged" must be a non-empty array of the event types merged into it',
        ].join("\n"),
      ),
    );
  });

  it("refuses a projection named after a merged name unless its on names the event, and hands the event's other files the merged events", () => {
    const registry = (projections: Registry["readModels"][string]["projections"]): Registry => ({
      aggregates: {
        order: {
          ...order,
          events: { ...order.events, contactChanged: { evolve: noop } },
          upcasts: {
            contactChanged: { formerly: ["ContactSet"], merged: ["EmailChanged", "PhoneChanged"] },
          },
        },
      },
      readModels: { orderSummary: { ...orderSummary, projections } },
    });
    expect(() =>
      validateRegistry(
        registry({
          order: {
            emailChanged: { project: noop },
            phoneChanged: { on: "PhoneChanged", project: noop },
            contactChanged: { project: noop },
            contacts: { on: ["ContactChanged", "EmailChanged"], project: noop },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          `  readModels.orderSummary.projections.order.emailChanged: "EmailChanged" was merged into "ContactChanged" in the aggregate "order", so a projection named after it would project every ContactChanged, not only those stored as EmailChanged; fold it into the read model's projection of ContactChanged, if there is one, or make it tell them apart by the payload and export "on" naming "ContactChanged"`,
          `  readModels.orderSummary.projections.order.phoneChanged: "PhoneChanged" was merged into "ContactChanged" in the aggregate "order", so naming "ContactChanged" in "on" instead would project every ContactChanged, not only those stored as PhoneChanged; fold it into the read model's projection of ContactChanged, if there is one, or make it tell them apart by the payload and name "ContactChanged"`,
          `  readModels.orderSummary.projections.order.contacts: "EmailChanged" was merged into "ContactChanged" in the aggregate "order", and "on" names "ContactChanged" already, so the projection projects every ContactChanged, those stored as EmailChanged too; take "EmailChanged" out of it and make the projection tell them apart by the payload`,
        ].join("\n"),
      ),
    );
    expect(() =>
      validateRegistry(
        registry({ order: { emailChanged: { on: "ContactChanged", project: noop } } }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(registry({ order: { contactSet: { project: noop } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(registry({ order: { contactChanged: { project: noop } } })),
    ).not.toThrow();
  });

  it("projects the current event for a file named after a former name, and refuses an on that names one", () => {
    const registry = (projections: Registry["readModels"][string]["projections"]): Registry => ({
      aggregates: {
        order: {
          ...order,
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: { formerly: ["OrderCreated"] },
            orderNoteAdded: { formerly: ["OrderRemarked"] },
          },
        },
      },
      readModels: { orderSummary: { ...orderSummary, projections } },
    });
    expect(() =>
      validateRegistry(registry({ order: { orderCreated: { project: noop } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        registry({
          order: {
            byOn: { on: ["OrderPlaced", "OrderCreated"], project: noop },
            created: { on: "OrderCreated", project: noop },
            orderRemarked: { project: noop },
            remarks: { on: "OrderRemarked", project: noop },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.byOn: "OrderCreated" is now "OrderPlaced" in the aggregate "order", which "on" names already; take "OrderCreated" out of it',
          '  readModels.orderSummary.projections.order.created: "OrderCreated" is now "OrderPlaced" in the aggregate "order"; name that in "on"',
          '  readModels.orderSummary.projections.order.orderRemarked: "OrderRemarked" is now "OrderNoteAdded", a retired event of the aggregate "order", which nothing projects',
          '  readModels.orderSummary.projections.order.remarks: "OrderRemarked" is now "OrderNoteAdded", a retired event of the aggregate "order", which nothing projects',
        ].join("\n"),
      ),
    );
  });

  it("refuses two projections of one read model named after two names of one event, but not two by on", () => {
    const registry = (projections: Registry["readModels"][string]["projections"]): Registry => ({
      aggregates: {
        order: {
          ...order,
          events: { ...order.events, contactChanged: { evolve: noop } },
          retired: { orderNoteAdded: { retired: true } },
          upcasts: {
            orderPlaced: { formerly: ["OrderCreated"] },
            contactChanged: { formerly: ["ContactSet", "ContactUpdated"] },
            orderNoteAdded: { formerly: ["OrderRemarked"] },
          },
        },
      },
      readModels: { orderSummary: { ...orderSummary, projections } },
    });
    expect(() =>
      validateRegistry(
        registry({
          order: {
            orderCreated: { project: noop },
            orderPlaced: { project: noop },
            contactSet: { project: noop },
            contactUpdated: { project: noop },
            contactChanged: { project: noop },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.orderPlaced: "OrderPlaced" is projected by readModels.orderSummary.projections.order.orderCreated too, named after another of its names; keep one of them',
          '  readModels.orderSummary.projections.order.contactUpdated: "ContactChanged" is projected by readModels.orderSummary.projections.order.contactSet too, named after another of its names; keep one of them',
          '  readModels.orderSummary.projections.order.contactChanged: "ContactChanged" is projected by readModels.orderSummary.projections.order.contactSet too, named after another of its names; keep one of them',
        ].join("\n"),
      ),
    );
    expect(() =>
      validateRegistry(
        registry({
          order: {
            orderPlaced: { project: noop },
            totals: { on: "OrderPlaced", project: noop },
            counts: { on: ["OrderPlaced"], project: noop },
          },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        registry({
          order: { orderNoteAdded: { project: noop }, orderRemarked: { project: noop } },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.orderNoteAdded: "OrderNoteAdded" is a retired event of the aggregate "order", which nothing projects',
          '  readModels.orderSummary.projections.order.orderRemarked: "OrderRemarked" is now "OrderNoteAdded", a retired event of the aggregate "order", which nothing projects',
        ].join("\n"),
      ),
    );
  });

  it("refuses a projection of a retired event type, by its file or its on", () => {
    const registry: Registry = {
      aggregates: { order: { ...order, retired: { orderNoteAdded: { retired: true } } } },
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: {
            order: {
              orderNoteAdded: { project: noop },
              byOn: { on: ["OrderPlaced", "OrderNoteAdded"], project: noop },
            },
          },
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.orderNoteAdded: "OrderNoteAdded" is a retired event of the aggregate "order", which nothing projects',
          '  readModels.orderSummary.projections.order.byOn: "OrderNoteAdded" is a retired event of the aggregate "order", which nothing projects',
        ].join("\n"),
      ),
    );
  });

  it("checks a command's upcast module: its shape, what the generator read of its formerly, and neither merged nor retired", () => {
    const upcast = (payload: unknown): unknown => payload;
    const withUpcasts = (
      upcasts: unknown,
      literals: Registry["aggregates"][string]["literals"] = {},
    ): Registry =>
      withOrder({
        commands: { placeOrder: { module: { handler: noop }, upcasts: upcasts as never } },
        literals,
      });
    for (const upcasts of [
      { upcasts: [upcast] },
      { formerly: ["SubmitOrder"] },
      { upcasts: [upcast, upcast], formerly: ["SubmitOrder", "SendOrder"] },
    ]) {
      expect(() => validateRegistry(withUpcasts(upcasts))).not.toThrow();
    }
    expect(() =>
      validateRegistry(
        withUpcasts(
          { formerly: ["SubmitOrder"] },
          { commands: { placeOrder: { formerly: null } } },
        ),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.commands.placeOrder.upcasts: exports formerly = ["SubmitOrder"] but bounda generate read none: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
        ].join("\n"),
      ),
    );
    expect(() =>
      validateRegistry(
        withUpcasts(
          { formerly: ["SubmitOrder"] },
          { commands: { placeOrder: { formerly: ["SubmitOrder"] } } },
        ),
      ),
    ).not.toThrow();
    const refused = (upcasts: unknown) => () => validateRegistry(withUpcasts(upcasts));
    expect(refused({ upcasts: [] })).toThrow(
      new ConfigurationError(
        'Invalid registry:\n  aggregates.order.commands.placeOrder.upcasts: export "upcasts" must be a non-empty array of functions, oldest version first',
      ),
    );
    expect(refused({ upcasts: [upcast, "v2"] })).toThrow(/must be a non-empty array of functions/);
    expect(refused({})).toThrow(
      new ConfigurationError(
        'Invalid registry:\n  aggregates.order.commands.placeOrder.upcasts: missing export "upcasts" or "formerly"',
      ),
    );
    expect(refused({ formerly: ["SubmitOrder"], merged: ["SendOrder"], retired: true })).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.commands.placeOrder.upcasts: exports "merged", but commands are not merged: a command\'s upcast module exports "upcasts", "formerly" or both',
          '  aggregates.order.commands.placeOrder.upcasts: exports "retired", but commands are not retired, only removed with their module: a command\'s upcast module exports "upcasts", "formerly" or both',
        ].join("\n"),
      ),
    );
  });

  it("refuses a command's former name that is malformed, repeated, a command's now or another's former, across the app", () => {
    const command = (formerly?: unknown) => ({
      module: { handler: noop },
      ...(formerly === undefined ? {} : { upcasts: { formerly } as never }),
    });
    expect(() =>
      validateRegistry({
        aggregates: {
          order: {
            ...order,
            commands: {
              placeOrder: command([
                "submit-order",
                ["Ship"],
                "SubmitOrder",
                "SubmitOrder",
                "RegisterUser",
              ]),
              payOrder: command(),
            },
          },
          customer: {
            events: { customerRegistered: { evolve: noop } },
            commands: {
              registerCustomer: command(["SubmitOrder", "PayOrder", "SignUp"]),
              renameCustomer: command([]),
              registerUser: command(["SignUp"]),
            },
            policies: {},
            processes: {},
            literals: {},
          },
        },
        readModels: { orderSummary },
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.commands.placeOrder.upcasts: formerly names "submit-order", which is no command type such as "PlaceOrder"',
          '  aggregates.order.commands.placeOrder.upcasts: formerly names ["Ship"], which is no command type such as "PlaceOrder"',
          '  aggregates.order.commands.placeOrder.upcasts: formerly names "SubmitOrder" twice',
          '  aggregates.order.commands.placeOrder.upcasts: formerly names "RegisterUser", which is a command of the aggregate "customer" now; a name is current or former',
          '  aggregates.customer.commands.registerCustomer.upcasts: formerly names "SubmitOrder", which PlaceOrder names too; a stored command runs as one command',
          '  aggregates.customer.commands.registerCustomer.upcasts: formerly names "PayOrder", which is a command of the aggregate "order" now; a name is current or former',
          '  aggregates.customer.commands.renameCustomer.upcasts: export "formerly" must be a non-empty array of the command types it was stored under, oldest first',
          '  aggregates.customer.commands.registerUser.upcasts: formerly names "SignUp", which RegisterCustomer names too; a stored command runs as one command',
        ].join("\n"),
      ),
    );
  });

  it("takes rejections only as a function", () => {
    const rejections = () => ({ AlreadyPlaced: "Order already placed" });
    expect(() =>
      validateRegistry(
        withOrder({ commands: { placeOrder: { module: { handler: noop, rejections } } } }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          commands: {
            placeOrder: {
              module: {
                handler: noop,
                rejections: { AlreadyPlaced: "Order already placed" } as never,
              },
            },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.commands.placeOrder: export "rejections" must be a function returning a message for each code',
        ].join("\n"),
      ),
    );
  });

  it("takes payload, repository, state and correlate only as functions", () => {
    const schema = { parse: noop } as never;
    const registry: Registry = {
      aggregates: {
        order: {
          ...order,
          events: { orderPlaced: { evolve: noop, payload: schema } },
          commands: { placeOrder: { module: { handler: noop, payload: schema } } },
          processes: {
            orderPayment: {
              ...(order.processes
                .orderPayment as Registry["aggregates"][string]["processes"][string]),
              module: {
                config: () => ({ startedBy: ["order.OrderPlaced"] }),
                state: schema,
                correlate: schema,
              },
            },
          },
        },
      },
      readModels: {
        orderSummary: {
          ...orderSummary,
          queries: { getOrder: { handler: noop, payload: schema, repository: schema } },
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.events.orderPlaced: export "payload" must be a function',
          '  aggregates.order.commands.placeOrder: export "payload" must be a function',
          '  aggregates.order.processes.orderPayment: export "state" must be a function',
          '  aggregates.order.processes.orderPayment: export "correlate" must be a function',
          '  readModels.orderSummary.queries.getOrder: export "payload" must be a function',
          '  readModels.orderSummary.queries.getOrder: export "repository" must be a function',
        ].join("\n"),
      ),
    );
  });

  it("refuses a module that exports other than what the generator read of on, formerly or merged", () => {
    const registry = (
      exported: {
        readonly policy?: string | readonly string[];
        readonly projection?: string | readonly string[];
        readonly formerly?: readonly string[];
        readonly merged?: readonly string[];
      },
      read: {
        readonly policy: string | readonly string[] | null;
        readonly projection: string | readonly string[] | null;
        readonly formerly: readonly string[] | null;
        readonly merged: readonly string[] | null;
      },
    ): Registry => ({
      aggregates: {
        order: {
          ...order,
          upcasts: {
            orderPlaced: {
              upcasts: [noop],
              ...(exported.formerly === undefined ? {} : { formerly: exported.formerly }),
              ...(exported.merged === undefined ? {} : { merged: exported.merged }),
            },
          },
          policies: {
            notifyOnOrderPlaced: {
              module: {
                handler: noop,
                ...(exported.policy === undefined ? {} : { on: exported.policy }),
              },
            },
          },
          literals: {
            upcasts: { orderPlaced: { formerly: read.formerly, merged: read.merged } },
            policies: { notifyOnOrderPlaced: { on: read.policy } },
          },
        },
      },
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: {
            order: {
              orderPlaced: {
                project: noop,
                ...(exported.projection === undefined ? {} : { on: exported.projection }),
              },
            },
          },
          literals: { projections: { order: { orderPlaced: { on: read.projection } } } },
        },
      },
    });
    const asRead = {
      policy: ["OrderPlaced"],
      projection: "OrderPlaced",
      formerly: ["OrderCreated"],
      merged: ["OrderImported"],
    } as const;
    expect(() => validateRegistry(registry(asRead, asRead))).not.toThrow();
    expect(() =>
      validateRegistry(
        registry({}, { policy: null, projection: null, formerly: null, merged: null }),
      ),
    ).not.toThrow();
    // Changed after its declaration, declared since the generator ran, or no longer declared.
    expect(() =>
      validateRegistry(
        registry(
          {
            policy: ["OrderPlaced", "OrderPlaced"],
            projection: ["OrderPlaced"],
            merged: ["OrderImported"],
          },
          { ...asRead, merged: null },
        ),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: exports no formerly but bounda generate read ["OrderCreated"]: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.order.upcasts.orderPlaced: exports merged = ["OrderImported"] but bounda generate read none: run bounda generate again if the module changed since it ran; otherwise declare merged alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.order.policies.notifyOnOrderPlaced: exports on = ["OrderPlaced", "OrderPlaced"] but bounda generate read ["OrderPlaced"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
          '  readModels.orderSummary.projections.order.orderPlaced: exports on = ["OrderPlaced"] but bounda generate read "OrderPlaced": run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
        ].join("\n"),
      ),
    );
    expect(() =>
      validateRegistry(
        registry(
          { ...asRead, policy: ["OrderPaid"], formerly: ["OrderOpened"], merged: [] },
          asRead,
        ),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: exports formerly = ["OrderOpened"] but bounda generate read ["OrderCreated"]: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.order.upcasts.orderPlaced: exports merged = [] but bounda generate read ["OrderImported"]: run bounda generate again if the module changed since it ran; otherwise declare merged alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.order.upcasts.orderPlaced: export "merged" must be a non-empty array of the event types merged into it',
          '  aggregates.order.policies.notifyOnOrderPlaced: exports on = ["OrderPaid"] but bounda generate read ["OrderPlaced"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
        ].join("\n"),
      ),
    );
  });

  it("shows what a module exports in the refusal, whatever it is", () => {
    const refusal = (on: unknown) => {
      try {
        validateRegistry(
          withOrder({
            policies: { notify: { module: { handler: noop, on: on as never } } },
            literals: { policies: { notify: { on: "OrderPlaced" } } },
          }),
        );
      } catch (error) {
        return (error as ConfigurationError).message.split("\n")[1];
      }
      return undefined;
    };
    expect(refusal("OrderPaid")).toBe(
      '  aggregates.order.policies.notify: exports on = "OrderPaid" but bounda generate read "OrderPlaced": run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
    );
    expect(refusal(noop)).toContain("exports on = function but");
    expect(refusal(1n)).toContain("exports on = bigint but");
    expect(refusal(["OrderPlaced"])).toContain('exports on = ["OrderPlaced"] but');
  });

  it("refuses a registry without the generator's stamp before anything else it would refuse", () => {
    const older = {
      events: {},
      commands: {},
      policies: { notify: { module: {} as never } },
      processes: {},
    } as unknown as Registry["aggregates"][string];
    expect(() => validateRegistry({ aggregates: { order: older }, readModels: {} })).toThrow(
      new ConfigurationError(
        ".bounda/ was written by an older bounda generate: run bounda generate",
      ),
    );
  });

  it("checks no module a registry records nothing of", () => {
    const changed = { handler: noop, on: ["OrderPlaced", "OrderPaid"] };
    expect(() =>
      validateRegistry(
        withOrder({
          policies: { notify: { module: changed }, other: { module: { handler: noop } } },
          literals: { policies: { other: { on: null } } },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        withOrder({
          upcasts: { orderPlaced: { formerly: ["OrderCreated"] } },
          literals: { policies: {} },
        }),
      ),
    ).not.toThrow();
    // A record of the upcasts alone, or of no projection of the aggregate, says nothing of them.
    expect(() =>
      validateRegistry(withOrder({ policies: { notify: { module: changed } }, literals: {} })),
    ).not.toThrow();
    const projecting = (literals: ReadModelLiterals): Registry => ({
      ...validRegistry,
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: { order: { orderPlaced: { project: noop, on: ["OrderPlaced"] } } },
          literals,
        },
      },
    });
    expect(() => validateRegistry(projecting({}))).not.toThrow();
    expect(() => validateRegistry(projecting({ projections: {} }))).not.toThrow();
  });

  it("refuses a list that holds other names than those the generator read, though as many and some alike", () => {
    expect(() =>
      validateRegistry(
        withOrder({
          policies: {
            notify: { module: { handler: noop, on: ["OrderPlaced", "OrderPaid"] } },
          },
          literals: { policies: { notify: { on: ["OrderPlaced", "OrderShipped"] } } },
        }),
      ),
    ).toThrow(
      'aggregates.order.policies.notify: exports on = ["OrderPlaced", "OrderPaid"] but bounda generate read ["OrderPlaced", "OrderShipped"]',
    );
  });

  it("compares the copy it returns, which every build takes, not a read of the module that may differ", () => {
    // An array whose iterator gives other names than its indexes hold.
    const iteratingAs = (declared: string[], iterated: readonly string[]): string[] =>
      Object.defineProperty(declared, Symbol.iterator, {
        value: function* () {
          yield* iterated;
        },
      });
    expect(() =>
      validateRegistry(
        withOrder({
          policies: {
            notify: {
              module: { handler: noop, on: iteratingAs(["OrderPlaced"], ["OrderPaid"]) },
            },
          },
          upcasts: { orderPlaced: { formerly: iteratingAs(["OrderCreated"], ["OrderOpened"]) } },
          literals: {
            policies: { notify: { on: ["OrderPlaced"] } },
            upcasts: { orderPlaced: { formerly: ["OrderCreated"], merged: null } },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.upcasts.orderPlaced: exports formerly = ["OrderOpened"] but bounda generate read ["OrderCreated"]: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.order.policies.notify: exports on = ["OrderPaid"] but bounda generate read ["OrderPlaced"]: run bounda generate again if the module changed since it ran; otherwise declare on alone, as a literal of what the module exports, and change it nowhere',
        ].join("\n"),
      ),
    );
    const on = ["OrderPlaced"];
    const checked = validateRegistry(
      withOrder({
        policies: { notify: { module: { handler: noop, on } } },
        literals: { policies: { notify: { on: ["OrderPlaced"] } } },
      }),
    );
    on.push("OrderPaid");
    expect(checked.aggregates.order?.policies.notify?.module.on).toEqual(["OrderPlaced"]);
    const formerly = ["SubmitOrder"];
    const withCommand = validateRegistry(
      withOrder({
        commands: { placeOrder: { module: { handler: noop }, upcasts: { formerly } } },
        literals: { commands: { placeOrder: { formerly: ["SubmitOrder"] } } },
      }),
    );
    formerly.push("SendOrder");
    expect(withCommand.aggregates.order?.commands.placeOrder?.upcasts?.formerly).toEqual([
      "SubmitOrder",
    ]);
    expect(() =>
      validateRegistry(
        withOrder({
          commands: {
            placeOrder: {
              module: { handler: noop },
              upcasts: { formerly: iteratingAs(["SubmitOrder"], ["SendOrder"]) },
            },
          },
          literals: { commands: { placeOrder: { formerly: ["SubmitOrder"] } } },
        }),
      ),
    ).toThrow(/exports formerly = \["SendOrder"\] but bounda generate read \["SubmitOrder"\]/);
  });

  it("takes a state fingerprint only with something in it", () => {
    expect(() =>
      validateRegistry({
        ...validRegistry,
        aggregates: { order: { ...order, stateFingerprint: "" } },
      }),
    ).toThrow("aggregates.order.stateFingerprint: must not be empty");
    expect(() =>
      validateRegistry({
        ...validRegistry,
        aggregates: { order: { ...order, stateFingerprint: "abc" } },
      }),
    ).not.toThrow();
  });

  it("rejects an event named after the runtime's own", () => {
    expect(() =>
      validateRegistry(
        withOrder({ events: { ...order.events, scheduledCommandFailed: { evolve: noop } } }),
      ),
    ).toThrow(
      `aggregates.order.events.scheduledCommandFailed: "ScheduledCommandFailed" is the runtime's own event; give yours another name`,
    );
  });

  it("accepts a well-formed registry", () => {
    expect(() => validateRegistry(validRegistry)).not.toThrow();
  });

  it("takes an event that opens the aggregate with begin, evolve or both, each a function", () => {
    expect(() =>
      validateRegistry(withOrder({ events: { orderPlaced: { begin: noop } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(withOrder({ events: { orderPlaced: { begin: noop, evolve: noop } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(withOrder({ events: { orderPlaced: { begin: "nope" as never } } })),
    ).toThrow('aggregates.order.events.orderPlaced: missing export "begin" (expected a function)');
  });

  it("reports every problem with its registry path", () => {
    const registry: Registry = {
      aggregates: {
        order: {
          ...order,
          events: { orderPlaced: {} as never },
          commands: {
            placeOrder: { module: {} as never },
          },
          ports: { inventory: {} },
        },
      },
      readModels: {
        orderSummary: { ...orderSummary, queries: { getOrder: {} as never } },
      },
    };

    let error: unknown;
    try {
      validateRegistry(registry);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigurationError);
    const message = (error as ConfigurationError).message;
    expect(message).toContain(
      'aggregates.order.events.orderPlaced: missing export "begin" or "evolve" (expected a function)',
    );
    expect(message).toContain('aggregates.order.commands.placeOrder: missing export "handler"');
    expect(message).toContain("aggregates.order.ports.inventory: has no implementations");
    expect(message).toContain('readModels.orderSummary.queries.getOrder: missing export "handler"');
  });

  it("checks the implementations of a read model's ports as an aggregate's", () => {
    const registry: Registry = {
      aggregates: {},
      readModels: {
        orderSummary: {
          view: { fields: () => ({}) },
          projections: {},
          queries: {},
          ports: { rates: {}, fees: { both: { default: noop, create: noop } as never } },
          literals: {},
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      [
        "Invalid registry:",
        "  readModels.orderSummary.ports.rates: has no implementations",
        '  readModels.orderSummary.ports.fees.both: exports both "default" and "create" (expected one)',
      ].join("\n"),
    );
  });

  it("checks policy handlers and that every implementation of a port exports default or create", () => {
    const registry = withOrder({
      policies: {
        notifyOnOrderPlaced: { module: {} as never },
      },
      ports: {
        mailer: {},
        gateway: {
          stripe: {} as never,
          sdk: null as never,
          fake: { default: {} },
          http: { create: () => ({}) },
          both: { default: {}, create: () => ({}) } as never,
          broken: { create: "nope" } as never,
        },
      },
    });
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          "  aggregates.order.ports.mailer: has no implementations",
          '  aggregates.order.ports.gateway.stripe: missing export "default" or "create"',
          '  aggregates.order.ports.gateway.sdk: missing export "default" or "create"',
          '  aggregates.order.ports.gateway.both: exports both "default" and "create" (expected one)',
          '  aggregates.order.ports.gateway.broken: export "create" must be a function',
          '  aggregates.order.policies.notifyOnOrderPlaced: missing export "handler" (expected a function)',
        ].join("\n"),
      ),
    );
  });

  it("takes an aggregate renamed or retired, and processes renamed or retired, as their modules declare them", () => {
    const registry: Registry = {
      aggregates: {
        purchase: {
          ...order,
          state: { initialState: {}, aggregateId: "orderId", formerly: ["order"] },
          processes: {
            charge: renamedPayment(["orderPayment"]),
          },
          retiredProcesses: { refund: { retired: true } },
          literals: {
            state: { formerly: ["order"] },
            processes: { charge: { formerly: ["orderPayment"] }, refund: { formerly: null } },
          },
        },
      },
      retiredAggregates: {
        invoice: {
          state: { retired: true, formerly: ["bill"] },
          literals: { state: { formerly: ["bill"] } },
        },
      },
      readModels: {},
    };
    expect(() => validateRegistry(registry)).not.toThrow();
  });

  it("refuses a rename without the field commands read the id from, and what a retired aggregate or process does not export", () => {
    expect(() =>
      validateRegistry({
        aggregates: {
          purchase: {
            ...order,
            state: { formerly: ["order", "sale", "deal"] },
            retiredProcesses: {
              orderPayment: { retired: true },
              refund: { retired: false } as never,
            },
          },
        },
        retiredAggregates: {
          purchase: { state: { retired: true }, literals: {} },
          invoice: { state: {} as never, literals: {} },
        },
        readModels: {},
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.purchase.state: exports "formerly" but no "aggregateId": commands would read the aggregate\'s id from "purchaseId" from now on, the field named after it; export the field they read it from, aggregateId = "dealId" if it is the one of its last name',
          "  aggregates.purchase.retiredProcesses.orderPayment: is also aggregates.purchase.processes.orderPayment; a process is current or retired",
          '  aggregates.purchase.retiredProcesses.refund: export "retired" must be true',
          "  retiredAggregates.purchase: is also aggregates.purchase; an aggregate is current or retired",
          '  retiredAggregates.invoice.state: export "retired" must be true',
        ].join("\n"),
      ),
    );
  });

  it("refuses names an aggregate or a process had that another one claims, or that differ from what bounda generate read", () => {
    expect(() =>
      validateRegistry({
        aggregates: {
          purchase: {
            ...order,
            state: { aggregateId: "orderId", formerly: ["order"] },
            processes: {
              charge: renamedPayment(["refund"]),
            },
            retiredProcesses: { refund: { retired: true } },
            literals: { state: { formerly: ["sale"] } },
          },
        },
        retiredAggregates: {
          invoice: { state: { retired: true, formerly: ["order"] }, literals: {} },
        },
        readModels: {},
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.purchase.state: exports formerly = ["order"] but bounda generate read ["sale"]: run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere',
          '  aggregates.purchase.processes.charge: formerly names "refund", which is a retired process of the aggregate "purchase"; a name is retired or former',
          '  retiredAggregates.invoice.state: formerly names "order", which "purchase" names too; a stored stream reads as one aggregate',
        ].join("\n"),
      ),
    );
  });

  it("refuses a formerly bounda generate read otherwise, of a process, current or retired, or of a retired aggregate", () => {
    const why =
      "run bounda generate again if the module changed since it ran; otherwise declare formerly alone, as a literal of what the module exports, and change it nowhere";
    expect(() =>
      validateRegistry({
        aggregates: {
          purchase: {
            ...order,
            processes: { charge: renamedPayment(["payment"]) },
            retiredProcesses: { refund: { retired: true, formerly: ["rebate"] } },
            literals: { processes: { charge: { formerly: ["fee"] }, refund: { formerly: null } } },
          },
        },
        retiredAggregates: {
          invoice: {
            state: { retired: true, formerly: ["bill"] },
            literals: { state: { formerly: ["receipt"] } },
          },
        },
        readModels: {},
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          `  aggregates.purchase.processes.charge: exports formerly = ["payment"] but bounda generate read ["fee"]: ${why}`,
          `  aggregates.purchase.retiredProcesses.refund: exports formerly = ["rebate"] but bounda generate read none: ${why}`,
          `  retiredAggregates.invoice.state: exports formerly = ["bill"] but bounda generate read ["receipt"]: ${why}`,
        ].join("\n"),
      ),
    );
  });

  it("refuses a former name at the path of the aggregate or the retired process that lists it", () => {
    expect(() =>
      validateRegistry({
        aggregates: {
          purchase: {
            ...order,
            state: { aggregateId: "orderId", formerly: ["invoice"] },
            processes: { charge: renamedPayment(["payment"]) },
            retiredProcesses: { refund: { retired: true, formerly: ["charge"] } },
          },
        },
        retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
        readModels: {},
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.purchase.retiredProcesses.refund: formerly names "charge", which is a process of the aggregate "purchase" now; a name is current or former',
          '  aggregates.purchase.state: formerly names "invoice", which is a retired aggregate of the app; a name is retired or former',
        ].join("\n"),
      ),
    );
  });

  it("rejects an aggregateId that names no payload field", () => {
    expect(() =>
      validateRegistry(withOrder({ state: { initialState: {}, aggregateId: 7 as never } })),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  aggregates.order.state: export "aggregateId" must be the name of a payload field',
        ].join("\n"),
      ),
    );
  });

  it("takes a policy of the runtime's own events kept in its folder", () => {
    const registry = withOrder({
      policies: {
        ...order.policies,
        boundaAuditOnPersonalDataForgotten: {
          module: { handler: noop },
          source: "bounda",
          key: "auditOnPersonalDataForgotten",
        },
      },
    });
    expect(() => validateRegistry(registry)).not.toThrow();
  });

  it("refuses a projection of a retired aggregate's events", () => {
    expect(() =>
      validateRegistry({
        ...validRegistry,
        retiredAggregates: { billing: { state: { retired: true }, literals: {} } },
        readModels: {
          orderSummary: {
            ...orderSummary,
            projections: { ...orderSummary.projections, billing: { invoiced: { project: noop } } },
          },
        },
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.billing: the aggregate "billing" is retired, and nothing projects or reacts to a retired aggregate\'s events',
        ].join("\n"),
      ),
    );
  });

  it("requires every projection folder to name an aggregate of the app", () => {
    const registry: Registry = {
      aggregates: { order },
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: { ...orderSummary.projections, billing: { invoiced: { project: noop } } },
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.billing: there is no aggregate "billing" whose events to project',
        ].join("\n"),
      ),
    );
  });

  it("requires a projection's event, from its file or its on, to be one of its aggregate", () => {
    const registry: Registry = {
      aggregates: { order },
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: {
            order: {
              orderPlaced: { project: noop },
              orderPlcaed: { project: noop },
              byOn: { on: ["OrderPlaced", "OrderPaid"], project: noop },
              renamed: { on: "OrderPlaced", project: noop },
            },
          },
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.orderPlcaed: "OrderPlcaed" is not an event of the aggregate "order"; name the file after one or export "on"',
          '  readModels.orderSummary.projections.order.byOn: "OrderPaid" is not an event of the aggregate "order"; name the file after one or export "on"',
        ].join("\n"),
      ),
    );
  });

  it("refuses a projection whose on names no event, or one more than once, and reports each name once", () => {
    const registry: Registry = {
      aggregates: { order },
      readModels: {
        orderSummary: {
          ...orderSummary,
          projections: {
            order: {
              none: { on: [], project: noop },
              twice: {
                on: ["OrderPlaced", "OrderPlaced", "OrderShipped", "OrderShipped"],
                project: noop,
              },
            },
          },
        },
      },
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.order.none: "on" names no event, so nothing ever triggers it; name at least one',
          '  readModels.orderSummary.projections.order.twice: "on" names "OrderPlaced" more than once',
          '  readModels.orderSummary.projections.order.twice: "on" names "OrderShipped" more than once',
          '  readModels.orderSummary.projections.order.twice: "OrderShipped" is not an event of the aggregate "order"; name the file after one or export "on"',
        ].join("\n"),
      ),
    );
  });

  it("takes projections of the runtime's own events, and only of those", () => {
    const projecting = (projections: Registry["readModels"][string]["projections"]): Registry => ({
      aggregates: { order },
      readModels: { orderSummary: { ...orderSummary, projections } },
    });
    expect(() =>
      validateRegistry(projecting({ bounda: { personalDataForgotten: { project: noop } } })),
    ).not.toThrow();
    expect(() =>
      validateRegistry(
        projecting({
          bounda: {
            personalDataLost: { project: noop },
            byOn: { on: "OrderPlaced", project: noop },
          },
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          '  readModels.orderSummary.projections.bounda.personalDataLost: "PersonalDataLost" is not an event of the aggregate "bounda"; name the file after one or export "on"',
          '  readModels.orderSummary.projections.bounda.byOn: "OrderPlaced" is not an event of the aggregate "bounda"; name the file after one or export "on"',
        ].join("\n"),
      ),
    );
  });

  it("rejects a process named like a policy of its aggregate", () => {
    const registry = withOrder({
      policies: { ...order.policies, orderPayment: { module: { handler: noop } } },
    });
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          "  aggregates.order.processes.orderPayment: is also the name of aggregates.order.policies.orderPayment; give one of them another name",
        ].join("\n"),
      ),
    );
  });

  it("rejects a policy that takes a name a process of its aggregate had, or a retired one has", () => {
    const why =
      "the events a policy or a process handled stay kept under every name it had, so give the policy another name";
    const registry: Registry = {
      aggregates: {
        order: {
          ...order,
          policies: {
            ...order.policies,
            payment: { module: { handler: noop } },
            refund: { module: { handler: noop } },
          },
          processes: { orderPayment: renamedPayment(["payment"]) },
          retiredProcesses: { refund: { retired: true } },
        },
      },
      readModels: {},
    };
    expect(() => validateRegistry(registry)).toThrow(
      new ConfigurationError(
        [
          "Invalid registry:",
          `  aggregates.order.policies.payment: "payment" is also a name of the process "orderPayment": ${why}`,
          `  aggregates.order.policies.refund: "refund" is also a name of the retired process "refund": ${why}`,
        ].join("\n"),
      ),
    );
  });

  it("refuses the runtime's own aggregate as a former name of yours", () => {
    expect(() =>
      validateRegistry(
        withOrder({ state: { aggregateId: "orderId", formerly: ["bounda"] }, literals: {} }),
      ),
    ).toThrow(`aggregates.order.state: formerly names "bounda", the runtime's own aggregate`);
  });

  it("holds a policy of another aggregate's events to the names that aggregate had", () => {
    const mirrored = { module: { handler: noop }, source: "purchase", key: "mirror" };
    expect(() =>
      validateRegistry({
        aggregates: {
          purchase: {
            ...order,
            state: { aggregateId: "orderId", formerly: ["order"] },
            policies: {},
            processes: {},
          },
          shipment: {
            ...order,
            policies: {
              purchaseMirror: mirrored,
              orderMirror: { module: { handler: noop } },
            },
            processes: {},
          },
        },
        readModels: {},
      }),
    ).toThrow(
      'aggregates.shipment.policies.purchaseMirror: as a policy of "order", a name the aggregate it reacts to had, it is "orderMirror", also a name of the policy "orderMirror"',
    );
  });

  it("refuses a read model whose view declares no fields", () => {
    expect(() =>
      validateRegistry({
        ...validRegistry,
        readModels: { orderSummary: { ...orderSummary, view: {} as never } },
      }),
    ).toThrow('readModels.orderSummary.view: missing export "fields"');
  });

  it("rejects a state module whose initialState is not an object", () => {
    const registry = withOrder({ state: { initialState: "new" as never } });
    expect(() => validateRegistry(registry)).toThrow('export "initialState" must be an object');
  });

  it("checks process config, handlers and deadline handlers", () => {
    const registry = withOrder({
      processes: {
        orderPayment: {
          module: {} as never,
          handlers: { order: { orderPaid: {} as never } },
          deadlines: { timeout: {} as never },
        },
      },
    });
    expect(() => validateRegistry(registry)).toThrow(
      /processes\.orderPayment: missing export "config"/,
    );
    expect(() => validateRegistry(registry)).toThrow(
      /handlers\.order\.orderPaid: missing export "handler"/,
    );
    expect(() => validateRegistry(registry)).toThrow(
      /orderPayment\.deadlines\.timeout: missing export "handler"/,
    );
  });
});
