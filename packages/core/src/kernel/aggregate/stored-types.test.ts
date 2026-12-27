import { describe, expect, it } from "vitest";
import type {
  LineageName,
  LineageRole,
  StoredEventTypeMarks,
} from "../../adapter/storage/event-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  BOUNDA_EVENTS,
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
  TENANT_FORGOTTEN_EVENT,
} from "../../modules/bounda-events.ts";
import type { Registry } from "../../modules/registry.ts";
import { streamNamesOf } from "../events/stream-lineage.ts";
import { gdpr } from "../laws/gdpr.ts";
import { NO_STORED_MARKS, storedMarksOf } from "../personal-data/stored-marks.ts";
import {
  PROCESS_EVENTS,
  PROCESS_STATE_EVENTS,
  processAggregateType,
} from "../process/lifecycle.ts";
import { RUNTIME_EVENT_TYPES } from "../system-events.ts";
import { choosePorts, defaultPorts, orderAggregateEntry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import {
  checkRetiredMarks,
  checkStoredTypes,
  knownVersionOf,
  processStateHistory,
  stateHistoryOf,
  storedTypesOf,
} from "./stored-types.ts";

const registry = {
  aggregates: {
    order: { ...orderAggregateEntry(), retired: { orderNoteAdded: { retired: true } } },
  },
  readModels: {},
} satisfies Registry;

const aggregates = buildAggregates({
  registry,
  ports: choosePorts(
    registry,
    resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
  ),
});

const PROCESS = processAggregateType("order.payment");

// The order aggregate with two processes: `orderPayment`, once `settlement`, whose state has had
// three versions, and `reminder`, whose state never changed; and `gone`, retired.
const withProcesses = buildAggregates({
  registry: {
    ...registry,
    aggregates: {
      order: {
        ...registry.aggregates.order,
        processes: {
          orderPayment: {
            module: { config: () => ({ startedBy: [] }), formerly: ["settlement"] },
            handlers: {},
            stateUpcasts: { upcasts: [(state: unknown) => state, (state: unknown) => state] },
          },
          reminder: { module: { config: () => ({ startedBy: [] }) }, handlers: {} },
        },
        retiredProcesses: { gone: { retired: true } },
      },
    },
  } as unknown as Registry,
  ports: choosePorts(
    registry,
    resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
  ),
});

const PAYMENT = processAggregateType("order.orderPayment");
const SETTLEMENT = processAggregateType("order.settlement");
const REMINDER = processAggregateType("order.reminder");
const GONE = processAggregateType("order.gone");

const step = (key: string, formerly: readonly string[] = []) => ({
  name: `order.${key}`,
  aggregate: "order",
  key,
  identity: `order.${formerly[0] ?? key}`,
  formerly,
});

// The streams of `withProcesses`.
const processStreams = streamNamesOf({
  aggregates: { byName: withProcesses.byName, retiredAggregates: [] },
  processes: {
    all: [step("orderPayment", ["settlement"]), step("reminder")],
    retired: [step("gone")],
  },
});

// What the store's record of the lineages refuses of a store that recorded none.
const NO_PROBLEMS = { problems: [] };

// `invoice` is retired, as is the process `order.gone`.
const streams = streamNamesOf({
  aggregates: {
    byName: aggregates.byName,
    retiredAggregates: [{ name: "invoice", identity: "invoice", formerly: [] }],
  },
  processes: {
    all: [
      {
        name: "order.payment",
        aggregate: "order",
        key: "payment",
        identity: "order.payment",
        formerly: [],
      },
    ],
    retired: [
      { name: "order.gone", aggregate: "order", key: "gone", identity: "order.gone", formerly: [] },
    ],
  },
});

// A name the store recorded, as its lineage's own identity.
const lineageName = (
  kind: string,
  scope: string,
  name: string,
  role: LineageRole,
): LineageName => ({
  kind,
  scope,
  name,
  identity: name,
  role,
});

const kind = (aggregateType: string, type: string, schemaVersion = 1, opened = false) => ({
  aggregateType,
  type,
  schemaVersion,
  opened,
});

// The order aggregate once a stream may also open with `OrderImported`, whose `begin` sets its
// state up, and `OrderOpened` is retired.
const beginning = buildAggregates({
  registry: {
    aggregates: {
      order: {
        ...orderAggregateEntry(),
        events: {
          ...orderAggregateEntry().events,
          orderImported: { begin: () => ({ status: "placed", total: 0 }) },
        },
        retired: { orderOpened: { retired: true }, orderNoteAdded: { retired: true } },
      },
    },
    readModels: {},
    // Retired, its whole declaration kept: a retired type's recorded marks may still seal in it.
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        invoices: {
          basis: "legal-obligation",
          retention: "6y",
          purposes: ["Bill the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
          retired: true,
        },
      },
    },
  } as unknown as Registry,
  ports: choosePorts(
    registry,
    resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
  ),
});

describe("knownVersionOf", () => {
  it("reads every event of the runtime's aggregate, and every lifecycle event of a process that carries no state, in the runtime's version", () => {
    for (const type of RUNTIME_EVENT_TYPES.filter((t) => t !== SCHEDULED_COMMAND_FAILED_EVENT)) {
      expect(knownVersionOf({ aggregates, aggregateType: BOUNDA_AGGREGATE, type }), type).toBe(
        RUNTIME_SCHEMA_VERSION,
      );
    }
    for (const type of Object.values(PROCESS_EVENTS).filter(
      (t) => !(PROCESS_STATE_EVENTS as readonly string[]).includes(t),
    )) {
      for (const aggregateType of [PROCESS, PAYMENT, REMINDER]) {
        expect(knownVersionOf({ aggregates: withProcesses, aggregateType, type }), type).toBe(
          RUNTIME_SCHEMA_VERSION,
        );
      }
    }
  });

  it("reads the lifecycle events that carry a process's state in the state's version, one more than its upcasts, under any key the process had, and those of a process this code has no state of in any", () => {
    expect(PROCESS_STATE_EVENTS).toEqual([
      "ProcessStarted",
      "ProcessHandled",
      "ProcessDeadlineReached",
      "ProcessTimedOut",
    ]);
    for (const type of PROCESS_STATE_EVENTS) {
      const known = (aggregateType: string) =>
        knownVersionOf({ aggregates: withProcesses, aggregateType, type });
      expect(known(PAYMENT), type).toBe(3);
      expect(known(SETTLEMENT), type).toBe(3);
      expect(known(REMINDER), type).toBe(1);
      expect(known(GONE), type).toBe(Number.POSITIVE_INFINITY);
      expect(known(PROCESS), type).toBe(Number.POSITIVE_INFINITY);
      expect(known(processAggregateType("invoice.payment")), type).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it("reads in no version a type of the runtime's aggregate or of a process's lifecycle this core does not know", () => {
    for (const aggregateType of [BOUNDA_AGGREGATE, PROCESS]) {
      expect(knownVersionOf({ aggregates, aggregateType, type: "SomethingNewer" })).toBeNull();
      expect(knownVersionOf({ aggregates, aggregateType, type: "OrderPlaced" })).toBeNull();
      expect(
        knownVersionOf({ aggregates, aggregateType, type: SCHEDULED_COMMAND_FAILED_EVENT }),
      ).toBeNull();
    }
  });

  it("reads an app's event in its module's version, and a kind with no module in none", () => {
    expect(knownVersionOf({ aggregates, aggregateType: "order", type: "OrderPlaced" })).toBe(1);
    expect(knownVersionOf({ aggregates, aggregateType: "order", type: "OrderLost" })).toBeNull();
    expect(
      knownVersionOf({ aggregates, aggregateType: "invoice", type: "OrderPlaced" }),
    ).toBeNull();
  });

  it("reads a scheduled command's failure, on any stream, in the runtime's version", () => {
    for (const aggregateType of ["order", "invoice"]) {
      expect(
        knownVersionOf({ aggregates, aggregateType, type: SCHEDULED_COMMAND_FAILED_EVENT }),
      ).toBe(RUNTIME_SCHEMA_VERSION);
    }
  });

  it("knows every event a module of the runtime's aggregate names, and the tenant's forgetting", () => {
    for (const type of [...Object.values(BOUNDA_EVENTS), TENANT_FORGOTTEN_EVENT]) {
      expect(RUNTIME_EVENT_TYPES as readonly string[], type).toContain(type);
    }
  });
});

describe("stateHistoryOf", () => {
  it("gives the state a process's lifecycle event carries, under any key the process had, and none to an aggregate's own event, whatever it is named, nor to a retired process's", () => {
    for (const aggregateType of [PAYMENT, SETTLEMENT]) {
      expect(
        stateHistoryOf({ aggregates: withProcesses, aggregateType, type: "ProcessStarted" })
          ?.schemaVersion,
      ).toBe(3);
    }
    expect(processStateHistory(withProcesses, GONE)).toBeNull();
    expect(
      stateHistoryOf({ aggregates: withProcesses, aggregateType: "order", type: "ProcessStarted" }),
    ).toBeNull();
    expect(processStateHistory(withProcesses, "order")).toBeNull();
  });
});

describe("checkStoredTypes", () => {
  it("accepts every kind this code reads at or below its version, a retired type in any version, and any type of a retired aggregate or process", () => {
    const stored = checkStoredTypes({
      streams,
      lineage: NO_PROBLEMS,
      aggregates,
      types: [
        kind("order", "OrderPlaced"),
        kind("order", "OrderNoteAdded", 1),
        kind("order", "OrderNoteAdded", 9),
        kind("invoice", "InvoiceSent", 3),
        kind(BOUNDA_AGGREGATE, TENANT_FORGOTTEN_EVENT),
        kind("order", SCHEDULED_COMMAND_FAILED_EVENT),
        kind(PROCESS, PROCESS_EVENTS.abandoned),
        kind(processAggregateType("order.gone"), PROCESS_EVENTS.started),
      ],
    });
    expect(stored.has(kind("invoice", "InvoiceSent", 3))).toBe(true);
    expect(stored.has(kind("invoice", "InvoiceSent", 2))).toBe(false);
    expect(stored.has(kind("invoice", "InvoiceSen", 3))).toBe(false);
    expect(stored.has(kind("invoic", "InvoiceSent", 3))).toBe(false);
  });

  it("refuses the start, once for each, for the streams of an aggregate or a process no aggregate or process of the code names", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates,
        types: [
          kind("shipment", "ShipmentSent"),
          kind("shipment", "ShipmentLost", 2),
          kind(processAggregateType("order.lost"), PROCESS_EVENTS.started),
          kind(processAggregateType("shipment.tracking"), PROCESS_EVENTS.started),
        ],
      }),
    ).toThrow(
      new ConfigurationError(
        [
          "The store holds events this code does not account for:",
          '- the store holds instances of the process "order.lost", which no process of this code names. Retire it: keep its folder in app/domain/order/processes/ with only an index.ts exporting `export const retired = true`; or, if it was renamed, add "lost" to `formerly` in the index.ts of the process it became; or, if newer code added it, deploy that code: roll forward, never back',
          '- the store holds instances of the process "shipment.tracking", which no process of this code names. Retire it: keep its folder in app/domain/shipment/processes/ with only an index.ts exporting `export const retired = true`; or, if it was renamed, add "tracking" to `formerly` in the index.ts of the process it became; or, if newer code added it, deploy that code: roll forward, never back',
          '- the store holds streams of the aggregate "shipment", which no aggregate of this code names. Retire it: keep app/domain/shipment/ with only a state.ts exporting `export const retired = true`; or, if it was renamed, add "shipment" to `formerly` in the state.ts of the aggregate it became; or, if newer code added it, deploy that code: roll forward, never back',
        ].join("\n"),
      ),
    );
  });

  it("refuses the start for a type of an aggregate of the app that no module names, naming each and how to retire it", () => {
    const check = () =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates,
        types: [
          kind("order", "OrderLost", 7),
          kind("order", "OrderPlaced"),
          kind("order", "OrderCancelledByCustomer"),
          kind("order", "OrderLost", 1),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events this code does not account for:",
        '- order.OrderCancelledByCustomer: no module of the aggregate "order" names it. Retire it: add order-cancelled-by-customer.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "OrderCancelledByCustomer" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into',
        '- order.OrderLost: no module of the aggregate "order" names it. Retire it: add order-lost.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "OrderLost" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into',
      ].join("\n"),
    );
  });

  it("refuses the start in the same list, first, for what the store's record of the lineages refuses", () => {
    const check = () =>
      checkStoredTypes({
        streams,
        lineage: { problems: ["order.OrderPlaced: the lineage"] },
        aggregates,
        types: [kind("order", "OrderLost")],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      "The store holds events this code does not account for:\n- order.OrderPlaced: the lineage\n- order.OrderLost: no module",
    );
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: { problems: ["order.OrderPlaced: the lineage"] },
        aggregates,
        types: [],
      }),
    ).toThrow(
      "The store holds events this code does not account for:\n- order.OrderPlaced: the lineage",
    );
  });

  it("refuses the start, naming in code-point order every kind newer code wrote, each version past the one this code reads in order", () => {
    const check = () =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates,
        types: [
          kind("order", "OrderPlaced", 3),
          kind(PROCESS, "ProcessExploded"),
          kind("order", "OrderPlaced", 1),
          kind("order", "OrderPlaced", 2),
          kind(BOUNDA_AGGREGATE, "PersonalDataForgotten", 2),
          kind(BOUNDA_AGGREGATE, "apple"),
          kind(BOUNDA_AGGREGATE, "Zed"),
          kind("Order", "OrderPlaced", 9),
          kind("order", SCHEDULED_COMMAND_FAILED_EVENT, 2),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events this code does not account for:",
        '- the store holds streams of the aggregate "Order", which no aggregate of this code names. Retire it: keep app/domain/-order/ with only a state.ts exporting `export const retired = true`; or, if it was renamed, add "Order" to `formerly` in the state.ts of the aggregate it became; or, if newer code added it, deploy that code: roll forward, never back',
        "- bounda.PersonalDataForgotten was written in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- bounda.Zed is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
        "- bounda.apple is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
        "- order.OrderPlaced was written in schema version 2, 3, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- order.ScheduledCommandFailed was written in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- process:order.payment.ProcessExploded is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it",
      ].join("\n"),
    );
  });

  it("refuses the start for a process state newer code wrote, naming the process, and accepts a retired process's in any version", () => {
    const accepted = [
      kind(PAYMENT, PROCESS_EVENTS.started, 1),
      kind(PAYMENT, PROCESS_EVENTS.handled, 3),
      kind(PAYMENT, PROCESS_EVENTS.completed, 1),
      kind(REMINDER, PROCESS_EVENTS.timedOut, 1),
      kind(GONE, PROCESS_EVENTS.deadlineReached, 9),
    ];
    expect(() =>
      checkStoredTypes({
        streams: processStreams,
        lineage: NO_PROBLEMS,
        aggregates: withProcesses,
        types: accepted,
      }),
    ).not.toThrow();
    const check = () =>
      checkStoredTypes({
        streams: processStreams,
        lineage: NO_PROBLEMS,
        aggregates: withProcesses,
        types: [
          ...accepted,
          kind(PAYMENT, PROCESS_EVENTS.handled, 5),
          kind(PAYMENT, PROCESS_EVENTS.handled, 4),
          kind(REMINDER, PROCESS_EVENTS.started, 2),
          kind(PAYMENT, PROCESS_EVENTS.completed, 2),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events this code does not account for:",
        "- process:order.orderPayment.ProcessCompleted was written in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- process:order.orderPayment.ProcessHandled carries the state of the process order.orderPayment in schema version 4, 5, past the 3 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
        "- process:order.reminder.ProcessStarted carries the state of the process order.reminder in schema version 2, past the 1 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
      ].join("\n"),
    );
  });

  it("refuses retiring a type that opened streams of an aggregate whose state begin sets up, naming it and keeping its module as the way out", () => {
    const check = () =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: beginning,
        types: [
          kind("order", "OrderOpened", 1, false),
          kind("order", "OrderOpened", 2, true),
          kind("order", "OrderNoteAdded", 1, false),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events this code does not account for:",
        '- order.OrderOpened is retired, but it opened streams of "order", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
      ].join("\n"),
    );
  });

  it("accepts retiring a type that opened streams of an aggregate without begin, or that opened none of one with it", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates,
        types: [kind("order", "OrderNoteAdded", 1, true)],
      }),
    ).not.toThrow();
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: beginning,
        types: [kind("order", "OrderOpened", 1, false), kind("order", "OrderImported", 1, true)],
      }),
    ).not.toThrow();
  });

  it("refuses retiring a type that opened streams and that a start recorded exporting begin, though no event of the aggregate exports it any more", () => {
    const recorded = (begins: boolean): StoredEventTypeMarks => ({
      aggregateType: "order",
      type: "OrderNoteAdded",
      fingerprint: "f",
      marks: null,
      begins,
      firstSeenAt: "2026-01-01T00:00:00.000Z",
      sealedThrough: null,
    });
    const check = (begins: boolean) => () =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: { ...aggregates, storedMarks: storedMarksOf([recorded(begins)], aggregates) },
        types: [kind("order", "OrderNoteAdded", 1, true)],
      });
    expect(aggregates.byName.order?.opensWithBegin).toBe(false);
    expect(check(true)).toThrow(
      '- order.OrderNoteAdded is retired, but it opened streams of "order", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
    );
    expect(check(false)).not.toThrow();
  });

  it("accepts an empty catalogue", () => {
    expect(
      checkStoredTypes({ streams, lineage: NO_PROBLEMS, aggregates, types: [] }).has(
        kind("order", "OrderPlaced"),
      ),
    ).toBe(false);
  });
});

describe("checkStoredTypes of renamed types", () => {
  const upcast = (payload: unknown): unknown => payload;
  const ports = choosePorts(
    registry,
    resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
  );
  const renamed = (begins: boolean) =>
    buildAggregates({
      registry: {
        aggregates: {
          order: {
            ...orderAggregateEntry(),
            events: {
              ...orderAggregateEntry().events,
              ...(begins
                ? { orderImported: { begin: () => ({ status: "placed", total: 0 }) } }
                : {}),
            },
            retired: { orderNoteAdded: { retired: true } },
            upcasts: {
              orderPlaced: {
                formerly: ["OrderCreated", "OrderOpened"],
                merged: ["OrderCopied"],
                upcasts: [upcast],
              },
              orderNoteAdded: { formerly: ["OrderRemarked"], merged: ["OrderCommented"] },
            },
          },
        },
        readModels: {},
      } as unknown as Registry,
      ports,
    });

  it("reads a former or merged name in its current event's version", () => {
    const lineage = renamed(false);
    for (const type of ["OrderCreated", "OrderCopied"]) {
      expect(knownVersionOf({ aggregates: lineage, aggregateType: "order", type })).toBe(2);
    }
    for (const type of ["OrderRemarked", "OrderCommented"]) {
      expect(knownVersionOf({ aggregates: lineage, aggregateType: "order", type })).toBeNull();
    }
  });

  it("accepts former and merged names in any version their current event reads, and those of a retired event in any", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: renamed(false),
        types: [
          kind("order", "OrderCreated", 1, true),
          kind("order", "OrderOpened", 2, true),
          kind("order", "OrderCopied", 1, true),
          kind("order", "OrderPlaced", 2, true),
          kind("order", "OrderRemarked", 9, true),
          kind("order", "OrderCommented", 4, true),
        ],
      }),
    ).not.toThrow();
  });

  it("refuses a former or merged name written in a version past its current event's, as upcasters left behind rather than newer code, which a merge must tell apart", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: renamed(false),
        types: [
          kind("order", "OrderCopied", 3),
          kind("order", "OrderCreated", 3),
          kind("order", "OrderCreated", 4),
          kind("order", "OrderPlaced", 3),
        ],
      }),
    ).toThrow(
      [
        "The store holds events this code does not account for:",
        "- order.OrderCopied was written in schema version 3, past the 2 OrderPlaced, the event it is now, reads: the schema version counts on across a rename or a merge, so the upcasters of OrderPlaced must reach it. It was merged in, so they read OrderPlaced's own events too: make those in order-placed.upcast.ts tell the payloads apart by the context's type",
        "- order.OrderCreated was written in schema version 3, 4, past the 2 OrderPlaced, the event it is now, reads: the schema version counts on across a rename or a merge, so the upcasters of OrderPlaced must reach it. Carry those OrderCreated had into order-placed.upcast.ts",
        "- order.OrderPlaced was written in schema version 3, past the 2 this code reads: newer code wrote it. Deploy that code; roll forward, never back",
      ].join("\n"),
    );
  });

  it("refuses a former name of a retired event that opened streams whose state begin sets up", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: renamed(true),
        types: [kind("order", "OrderRemarked", 1, true)],
      }),
    ).toThrow(
      '- order.OrderRemarked is retired, but it opened streams of "order", whose state begin sets up',
    );
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: renamed(true),
        types: [kind("order", "OrderRemarked", 1, false)],
      }),
    ).not.toThrow();
  });

  const recorded = (type: string, begins = false): StoredEventTypeMarks => ({
    aggregateType: "order",
    type,
    fingerprint: "f",
    marks: { person: null, fields: ["note"], categories: { note: "default" } },
    begins,
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    sealedThrough: null,
  });
  const withSets = (begins: boolean, ...sets: StoredEventTypeMarks[]) => {
    const lineage = renamed(begins);
    return { ...lineage, storedMarks: storedMarksOf(sets, lineage) };
  };

  it("refuses a retired event that opened streams by a set of a former name that said its module exported begin", () => {
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: withSets(false, recorded("OrderRemarked", true)),
        types: [kind("order", "OrderNoteAdded", 1, true)],
      }),
    ).toThrow(
      '- order.OrderNoteAdded is retired, but it opened streams of "order", whose state begin sets up',
    );
    expect(() =>
      checkStoredTypes({
        streams,
        lineage: NO_PROBLEMS,
        aggregates: withSets(false, recorded("OrderRemarked")),
        types: [kind("order", "OrderNoteAdded", 1, true)],
      }),
    ).not.toThrow();
  });

  it("refuses, once under the name it was retired as, a retired event the store holds under any of its names with no set recorded under any, and seals by the sets of a former name", () => {
    const unrecorded = () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: withSets(false),
        types: [kind("order", "OrderRemarked", 1), kind("order", "OrderNoteAdded", 1)],
      });
    expect(unrecorded).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        "- order.OrderNoteAdded is retired, but no start has recorded what it marks personal yet",
      ].join("\n"),
    );
    expect(unrecorded).not.toThrow("- order.OrderRemarked");
    expect(() =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: withSets(false),
        types: [kind("order", "OrderRemarked", 1)],
      }),
    ).toThrow("- order.OrderNoteAdded is retired, but no start has recorded");
    for (const type of ["OrderRemarked", "OrderNoteAdded"]) {
      expect(() =>
        checkRetiredMarks({
          lineageNames: [],
          aggregates: withSets(false, recorded(type)),
          types: [kind("order", "OrderRemarked", 1), kind("order", "OrderNoteAdded", 1)],
        }),
      ).not.toThrow();
    }
  });
});

describe("checkRetiredMarks", () => {
  const marks = (aggregateType: string, type: string, fields: readonly string[] | null) => ({
    aggregateType,
    type,
    fingerprint: JSON.stringify(fields),
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    sealedThrough: null,
    begins: false,
    marks:
      fields === null
        ? null
        : {
            person: null,
            fields,
            categories: Object.fromEntries(fields.map((field) => [field, "default"])),
          },
  });

  it("refuses a retired type the store holds events of with no marks recorded, naming each and the way out", () => {
    const check = () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: {
          ...beginning,
          storedMarks: storedMarksOf([marks("order", "OrderPlaced", [])], aggregates),
        },
        types: [
          kind("order", "OrderOpened", 1),
          kind("order", "OrderOpened", 2),
          kind("order", "OrderNoteAdded", 1),
          kind("order", "OrderPlaced", 1),
        ],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        "- order.OrderNoteAdded is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it",
        "- order.OrderOpened is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it",
      ].join("\n"),
    );
  });

  it("tells to take a retired type with no marks recorded back under another name once a start recorded it retired, an event's name of the aggregate, and to deploy its module while none did", () => {
    const check = () =>
      checkRetiredMarks({
        lineageNames: [
          lineageName("event", "order", "OrderNoteAdded", "retired"),
          lineageName("event", "order", "OrderOpened", "current"),
          lineageName("event", "invoice", "OrderOpened", "retired"),
          lineageName("process", "order", "OrderOpened", "retired"),
        ],
        aggregates: { ...beginning, storedMarks: NO_STORED_MARKS },
        types: [kind("order", "OrderNoteAdded", 1), kind("order", "OrderOpened", 1)],
      });
    expect(check).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        '- order.OrderNoteAdded is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance\'s first pass since. Let an instance that started with its module on the frozen tenant run that pass, or take it back for one deploy under another name, with "OrderNoteAdded" in its formerly, on a tenant that is not frozen, then retire it under that name: a start recorded "OrderNoteAdded" retired, so no event takes its name again',
        "- order.OrderOpened is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it",
      ].join("\n"),
    );
  });

  it("accepts a retired type with a set recorded, one that marks nothing too, a current type with none, and a retired type the store holds no event of", () => {
    expect(() =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: {
          ...beginning,
          storedMarks: storedMarksOf(
            [marks("order", "OrderOpened", null), marks("order", "OrderNoteAdded", ["note"])],
            aggregates,
          ),
        },
        types: [
          kind("order", "OrderOpened", 1),
          kind("order", "OrderNoteAdded", 1),
          kind("order", "OrderPlaced", 1),
          kind("invoice", "InvoiceSent", 1),
        ],
      }),
    ).not.toThrow();
    expect(() =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: { ...beginning, storedMarks: NO_STORED_MARKS },
        types: [kind("order", "OrderPlaced", 1)],
      }),
    ).not.toThrow();
  });

  it("names each retired type by aggregate, then by the name it was retired as, whichever name the store holds it under", () => {
    const twoAggregates = {
      aggregates: {
        account: {
          state: { initialState: {} },
          events: {},
          commands: {},
          processes: {},
          retired: { zeta: { retired: true } },
        },
        order: {
          ...orderAggregateEntry(),
          retired: { alpha: { retired: true }, beta: { retired: true } },
          upcasts: { alpha: { formerly: ["Omega"] } },
        },
      },
      readModels: {},
    } as unknown as Registry;
    const lineage = buildAggregates({
      registry: twoAggregates,
      ports: choosePorts(
        twoAggregates,
        resolveConfig({ storage: memory(), ports: defaultPorts(twoAggregates) }, [gdpr], null),
      ),
    });
    const check = () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: lineage,
        types: [kind("order", "Omega", 1), kind("order", "Beta", 1), kind("account", "Zeta", 1)],
      });
    expect(check).toThrow(
      /\n- account\.Zeta is retired[^\n]*\n- order\.Alpha is retired[^\n]*\n- order\.Beta is retired[^\n]*$/,
    );
  });

  it("refuses a retired type whose recorded marks seal in a category bounda.personal-data.ts neither declares nor retires, naming the type and each category", () => {
    const sealedIn = (
      categories: Readonly<Record<string, string>>,
      sealedThrough: number | null,
    ) => ({
      ...marks("order", "OrderNoteAdded", Object.keys(categories)),
      fingerprint: JSON.stringify(categories),
      sealedThrough,
      begins: false,
      marks: { person: null, fields: Object.keys(categories), categories },
    });
    const check = () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: {
          ...aggregates,
          storedMarks: storedMarksOf(
            [
              sealedIn({ note: "invoices", phone: "default" }, 3),
              sealedIn({ note: "billing" }, null),
            ],
            aggregates,
          ),
        },
        types: [kind("order", "OrderNoteAdded", 1)],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        '- order.OrderNoteAdded is retired, and its recorded marks seal values in the category "billing", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true',
        '- order.OrderNoteAdded is retired, and its recorded marks seal values in the category "invoices", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true',
      ].join("\n"),
    );
    // The same sets, with the category retired and the other one declared, and a walk settling.
    expect(() =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: {
          ...beginning,
          categories: new Set([...beginning.categories, "billing"]),
          storedMarks: storedMarksOf(
            [
              sealedIn({ note: "invoices", phone: "default" }, 3),
              sealedIn({ note: "billing" }, null),
            ],
            aggregates,
          ),
        },
        types: [kind("order", "OrderNoteAdded", 1)],
      }),
    ).not.toThrow();
  });
});

describe("checkRetiredMarks of retired processes and aggregates", () => {
  // `order` retired its process `gone`, and the app retired the aggregate `invoice`, whose
  // `reminder` was a process.
  const retiring = {
    aggregates: {
      order: { ...orderAggregateEntry(), retiredProcesses: { gone: { retired: true } } },
    },
    retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
    readModels: {},
  } as unknown as Registry;
  const runtime = buildAggregates({
    registry: retiring,
    ports: choosePorts(
      retiring,
      resolveConfig({ storage: memory(), ports: defaultPorts(retiring) }, [gdpr], null),
    ),
  });
  const GONE = processAggregateType("order.gone");
  const REMINDER = processAggregateType("invoice.reminder");
  const stored = [
    kind("invoice", "InvoiceSent", 1),
    kind(REMINDER, PROCESS_EVENTS.started, 1),
    kind(GONE, PROCESS_EVENTS.started, 1),
    kind(GONE, PROCESS_EVENTS.handled, 1),
    kind(GONE, PROCESS_EVENTS.completed, 1),
  ];
  const recorded = (aggregateType: string, type: string, categories: Record<string, string>) => ({
    aggregateType,
    type,
    fingerprint: JSON.stringify(categories),
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    sealedThrough: null,
    begins: false,
    marks: { person: null, fields: Object.keys(categories), categories },
  });
  const noMarks = (way: string, back: string) =>
    `no start has recorded what its state marks personal yet: a start records what the state of every process it runs marks, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with ${way} on the frozen tenant run that pass, or ${back}`;

  it("refuses the state of a retired process, and every type and process of a retired aggregate, the store holds with no marks recorded, once each, telling to deploy what marks it", () => {
    const check = () => checkRetiredMarks({ lineageNames: [], aggregates: runtime, types: stored });
    expect(check).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        "- invoice.InvoiceSent is retired with its aggregate, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with the aggregate's modules on the frozen tenant run that pass, or deploy once with the aggregate's modules on a tenant that is not frozen, then retire the aggregate",
        `- the process "invoice.reminder" is retired with its aggregate, but ${noMarks("the aggregate's modules", "deploy once with the aggregate's modules on a tenant that is not frozen, then retire the aggregate")}`,
        `- the process "order.gone" is retired, but ${noMarks("its modules", "deploy once with its modules on a tenant that is not frozen, then retire it")}`,
      ].join("\n"),
    );
  });

  it("tells to take a retired process or aggregate back under another name once a start recorded it retired", () => {
    expect(() =>
      checkRetiredMarks({
        lineageNames: [
          lineageName("aggregate", "", "invoice", "retired"),
          lineageName("process", "order", "gone", "retired"),
        ],
        aggregates: runtime,
        types: [kind(REMINDER, PROCESS_EVENTS.started, 1), kind(GONE, PROCESS_EVENTS.started, 1)],
      }),
    ).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        `- the process "invoice.reminder" is retired with its aggregate, but ${noMarks("the aggregate's modules", 'take the aggregate back for one deploy under another name, with "invoice" in the formerly of its state.ts, on a tenant that is not frozen, then retire it under that name: a start recorded the aggregate "invoice" retired, so no aggregate takes its name again')}`,
        `- the process "order.gone" is retired, but ${noMarks("its modules", 'take it back for one deploy under another key, with "gone" in the formerly of its index.ts, on a tenant that is not frozen, then retire it under that key: a start recorded "gone" retired, so no process takes its key again')}`,
      ].join("\n"),
    );
  });

  it("accepts them once a set is recorded for each, and refuses a field of a retired process's state the sets give different categories while one may have left it in the clear", () => {
    const states = (categories: Record<string, string> | null) =>
      [PROCESS_EVENTS.started, PROCESS_EVENTS.handled].map((type) =>
        categories === null
          ? { ...recorded(GONE, type, {}), fingerprint: "null", marks: null }
          : recorded(GONE, type, categories),
      );
    const check = (more: readonly StoredEventTypeMarks[]) => () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: {
          ...runtime,
          categories: new Set([...runtime.categories, "invoices"]),
          storedMarks: storedMarksOf(
            [
              recorded("invoice", "InvoiceSent", {}),
              recorded(REMINDER, PROCESS_EVENTS.started, {}),
              ...states({ contact: "default" }),
              ...more,
            ],
            runtime,
          ),
        },
        types: stored,
      });
    expect(check([])).not.toThrow();
    expect(check([...states({ contact: "invoices" }), ...states(null)])).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        '- the process "order.gone" is retired, but its recorded marks give "contact" different categories (default, invoices), some of its lifecycle events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its modules declaring contact in its state, optional and marked in the category to keep, let the backfill catch up, then retire it',
      ].join("\n"),
    );
  });
});

describe("checkRetiredMarks of marks that disagree", () => {
  const noted = (
    categories: Readonly<Record<string, string>>,
    sealedThrough: number | null,
    person: string | null = null,
    holds?: readonly string[],
  ) => ({
    aggregateType: "order",
    type: "OrderNoteAdded",
    fingerprint: JSON.stringify([person, categories]),
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    sealedThrough,
    begins: false,
    marks: {
      person,
      fields: Object.keys(categories),
      categories,
      ...(holds === undefined ? {} : { holds }),
    },
  });
  const check =
    (...sets: StoredEventTypeMarks[]) =>
    () =>
      checkRetiredMarks({
        lineageNames: [],
        aggregates: { ...beginning, storedMarks: storedMarksOf(sets, aggregates) },
        types: [kind("order", "OrderNoteAdded", 1)],
      });
  const refusal = (field: string, categories: string) =>
    [
      "The store holds events of retired types this code cannot seal:",
      `- order.OrderNoteAdded is retired, but its recorded marks give "${field}" different categories (${categories}), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its module declaring ${field}, optional and marked in the category to keep, let the backfill catch up, then retire it`,
    ].join("\n");

  it("tells to take it back under another name, declaring the field, once a start recorded it retired", () => {
    expect(() =>
      checkRetiredMarks({
        lineageNames: [lineageName("event", "order", "OrderNoteAdded", "retired")],
        aggregates: {
          ...beginning,
          storedMarks: storedMarksOf(
            [
              noted({ note: "invoices" }, null),
              noted({ note: "default" }, null),
              noted({ topic: "default" }, null),
            ],
            aggregates,
          ),
        },
        types: [kind("order", "OrderNoteAdded", 1)],
      }),
    ).toThrow(
      [
        "The store holds events of retired types this code cannot seal:",
        '- order.OrderNoteAdded is retired, but its recorded marks give "note" different categories (default, invoices), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: take it back for one deploy under another name, with "OrderNoteAdded" in its formerly, declaring note, optional and marked in the category to keep, let the backfill catch up, then retire it under that name: a start recorded "OrderNoteAdded" retired, so no event takes its name again',
      ].join("\n"),
    );
  });

  it("refuses a field the sets give different categories that no walk sealed under one of them and a set may have left in the clear, naming each", () => {
    const refused = check(
      noted({ note: "invoices", phone: "default" }, null),
      noted({ note: "default", phone: "invoices" }, null),
      noted({ topic: "default" }, null),
    );
    expect(refused).toThrow(ConfigurationError);
    expect(refused).toThrow(
      `${refusal("note", "default, invoices")}\n${refusal("phone", "default, invoices").split("\n")[1]}`,
    );
  });

  it("refuses one the set a walk sealed under last does not mark", () => {
    expect(
      check(
        noted({ note: "invoices" }, null),
        noted({ note: "default" }, null),
        noted({ topic: "default" }, 7),
      ),
    ).toThrow(refusal("note", "default, invoices"));
  });

  it("refuses one a set holds without marking it, or may hold, recorded before sets said what they hold, whatever the set a walk sealed under last holds", () => {
    const holding = (fields: readonly string[], sealedThrough: number | null = null) =>
      noted({ topic: "default" }, sealedThrough, null, fields);
    expect(
      check(noted({ note: "invoices" }, null), noted({ note: "default" }, null), holding(["note"])),
    ).toThrow(refusal("note", "default, invoices"));
    expect(
      check(
        noted({ note: "invoices" }, null),
        noted({ note: "default" }, null),
        noted({ topic: "default" }, null, "authorId"),
        holding(["topic"], 7),
      ),
    ).toThrow(refusal("note", "default, invoices"));
  });

  it("accepts one no set may have left in the clear: each set marks it, or says it holds no such field, with or without a walk", () => {
    const holding = (fields: readonly string[], sealedThrough: number | null = null) =>
      noted({ topic: "default" }, sealedThrough, null, fields);
    expect(
      check(noted({ note: "invoices" }, null), noted({ note: "default" }, null)),
    ).not.toThrow();
    expect(
      check(
        noted({ note: "invoices" }, null, null, ["note"]),
        noted({ note: "default" }, null),
        holding(["topic"]),
      ),
    ).not.toThrow();
    expect(
      check(noted({ note: "invoices" }, null), noted({ note: "default" }, null), holding([], 7)),
    ).not.toThrow();
  });

  it("accepts them once a walk sealed under one that marks the field last, whatever person field the others name, and sets that agree with none", () => {
    expect(check(noted({ note: "invoices" }, null), noted({ note: "default" }, 3))).not.toThrow();
    expect(check(noted({ note: "invoices" }, 3), noted({ note: "default" }, null))).not.toThrow();
    expect(
      check(noted({ note: "invoices" }, 7), noted({ note: "default" }, null, "authorId")),
    ).not.toThrow();
    expect(
      check(noted({ note: "invoices" }, null), noted({ note: "invoices", phone: "default" }, null)),
    ).not.toThrow();
  });
});

describe("storedTypesOf", () => {
  it("tells a kind apart by aggregate type, type and schema version together", () => {
    const stored = storedTypesOf([kind("a", "b", 1), kind("ab", "", 2)]);
    expect(stored.has(kind("a", "b", 1))).toBe(true);
    expect(stored.has(kind("a", "b", 2))).toBe(false);
    expect(stored.has(kind("ab", "", 2))).toBe(true);
  });
});
