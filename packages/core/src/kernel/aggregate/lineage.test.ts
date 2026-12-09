import { describe, expect, it } from "vitest";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../../modules/bounda-events.ts";
import type { EventLineage } from "../../modules/lineage.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { PROCESS_EVENTS } from "../process/lifecycle.ts";
import {
  commandsUnderCurrentNames,
  commandTypeOfStored,
  currentNamesIn,
  dispatchUnderCurrentNames,
  failureUnderCurrentName,
  letterUnderCurrentName,
  lineageIdentityOf,
  qualifiedUnderCurrentName,
  typeOfStored,
} from "./lineage.ts";
import type { AggregatesRuntime } from "./runtime.ts";

const lineageOf = (names: Readonly<Record<string, string>>): ReadonlyMap<string, EventLineage> =>
  new Map(
    Object.entries(names).map(([name, type]) => [
      name,
      { type, retired: false, identity: Object.keys(names)[0] ?? type, merged: false },
    ]),
  );

// `order.OrderCreated` became `OrderPlaced`; `invoice.OrderCreated` is an event of its own. The
// command `SettleOrder` of `order` became `PayOrder`.
const payOrder = {
  aggregate: { name: "order" },
  command: { type: "PayOrder", identity: "SettleOrder" },
};
const aggregates = {
  byName: {
    order: { lineage: lineageOf({ OrderCreated: "OrderPlaced", OrderPlaced: "OrderPlaced" }) },
    invoice: { lineage: lineageOf({ OrderCreated: "OrderCreated" }) },
  },
  commandLineage: new Map([
    ["SettleOrder", payOrder],
    ["PayOrder", payOrder],
  ]),
} as unknown as Pick<AggregatesRuntime, "byName" | "commandLineage">;

const event = (overrides: Partial<StoredEvent>): StoredEvent => ({
  id: "e-1",
  aggregateType: "order",
  aggregateId: "o-1",
  version: 1,
  position: 1,
  type: "OrderCreated",
  payload: {},
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
  person: null,
  ...overrides,
});

describe("typeOfStored", () => {
  it("reads a former name as its current event's, and anything else as it is", () => {
    expect(typeOfStored({ aggregates, aggregateType: "order", type: "OrderCreated" })).toBe(
      "OrderPlaced",
    );
    expect(typeOfStored({ aggregates, aggregateType: "invoice", type: "OrderCreated" })).toBe(
      "OrderCreated",
    );
    expect(typeOfStored({ aggregates, aggregateType: "order", type: "OrderShipped" })).toBe(
      "OrderShipped",
    );
    expect(
      typeOfStored({ aggregates, aggregateType: BOUNDA_AGGREGATE, type: "OrderCreated" }),
    ).toBe("OrderCreated");
  });
});

describe("lineageIdentityOf", () => {
  it("keys every name of a lineage by its first, and anything else by itself", () => {
    const of = (aggregateType: string, type: string) =>
      lineageIdentityOf({ aggregates, aggregateType, type });
    expect(of("order", "OrderPlaced")).toBe("OrderCreated");
    expect(of("order", "OrderCreated")).toBe("OrderCreated");
    expect(of("invoice", "OrderCreated")).toBe("OrderCreated");
    expect(of("order", "OrderShipped")).toBe("OrderShipped");
    expect(of(BOUNDA_AGGREGATE, "OrderPlaced")).toBe("OrderPlaced");
  });
});

describe("commandTypeOfStored", () => {
  it("reads a command's former name as its current one, and anything else as it is", () => {
    expect(commandTypeOfStored(aggregates, "SettleOrder")).toBe("PayOrder");
    expect(commandTypeOfStored(aggregates, "PayOrder")).toBe("PayOrder");
    expect(commandTypeOfStored(aggregates, "ArchiveOrder")).toBe("ArchiveOrder");
    expect(commandTypeOfStored(aggregates, "bounda.ProcessDeadline")).toBe(
      "bounda.ProcessDeadline",
    );
  });
});

describe("commandsUnderCurrentNames", () => {
  it("names the commands a forgetting cancelled and those whose letters it removed as they run now, keeping the payload when none changes", () => {
    const payload = {
      personId: "c-1",
      cancelledCommands: [
        { commandId: "k-1", type: "SettleOrder" },
        { commandId: "k-2", type: "ArchiveOrder" },
      ],
      removedDeadLetters: [{ id: "l-1", commandType: "SettleOrder" }],
    };
    expect(commandsUnderCurrentNames(aggregates, payload)).toEqual({
      personId: "c-1",
      cancelledCommands: [
        { commandId: "k-1", type: "PayOrder" },
        { commandId: "k-2", type: "ArchiveOrder" },
      ],
      removedDeadLetters: [{ id: "l-1", commandType: "PayOrder" }],
    });
    const current = { personId: "c-1", cancelledCommands: [], removedDeadLetters: [] };
    expect(commandsUnderCurrentNames(aggregates, current)).toBe(current);
    const named = {
      cancelledCommands: [{ commandId: "k-1", type: "PayOrder" }],
      removedDeadLetters: [{ id: "l-1", commandType: "ArchiveOrder" }],
    };
    expect(commandsUnderCurrentNames(aggregates, named)).toBe(named);
    expect(
      commandsUnderCurrentNames(aggregates, {
        ...named,
        removedDeadLetters: [{ id: "l-1", commandType: "SettleOrder" }],
      }),
    ).toEqual({ ...named, removedDeadLetters: [{ id: "l-1", commandType: "PayOrder" }] });
  });
});

describe("qualifiedUnderCurrentName", () => {
  it("names a qualified former name under its current one, and leaves anything else as it is", () => {
    expect(qualifiedUnderCurrentName(aggregates, "order.OrderCreated")).toBe("order.OrderPlaced");
    expect(qualifiedUnderCurrentName(aggregates, "order.OrderPlaced")).toBe("order.OrderPlaced");
    expect(qualifiedUnderCurrentName(aggregates, "invoice.OrderCreated")).toBe(
      "invoice.OrderCreated",
    );
    expect(qualifiedUnderCurrentName(aggregates, "process:order.fulfilment.ProcessHandled")).toBe(
      "process:order.fulfilment.ProcessHandled",
    );
    expect(qualifiedUnderCurrentName(aggregates, "OrderCreated")).toBe("OrderCreated");
  });
});

describe("currentNamesIn", () => {
  it("names the commands of a forgetting as they run now, and of no app's event that holds lists of the same names", () => {
    const payload = {
      cancelledCommands: [{ commandId: "k-1", type: "SettleOrder" }],
      removedDeadLetters: [{ id: "l-1", commandType: "SettleOrder" }],
    };
    expect(
      currentNamesIn(
        event({ aggregateType: BOUNDA_AGGREGATE, type: PERSONAL_DATA_FORGOTTEN_EVENT, payload }),
        { aggregates },
      ),
    ).toEqual({
      cancelledCommands: [{ commandId: "k-1", type: "PayOrder" }],
      removedDeadLetters: [{ id: "l-1", commandType: "PayOrder" }],
    });
    for (const [aggregateType, type] of [
      ["order", PERSONAL_DATA_FORGOTTEN_EVENT],
      [BOUNDA_AGGREGATE, "OrderArchived"],
    ] as const) {
      const kept = event({ aggregateType, type, payload });
      expect(currentNamesIn(kept, { aggregates })).toBe(kept.payload);
    }
  });

  const processes = (takes: readonly string[]) =>
    ({
      byName: {
        "order.fulfilment": {
          startedBy: new Set(takes),
          completedBy: new Set<string>(),
          handlers: {},
        },
      },
    }) as unknown as Pick<ProcessesRuntime, "byName">;
  const handled = (eventType: string) =>
    event({
      aggregateType: "process:order.fulfilment",
      type: PROCESS_EVENTS.handled,
      payload: { state: {}, eventId: "e-1", eventType },
    });

  it("names a parked event under its aggregate's current name", () => {
    const parked = {
      eventId: "e-1",
      eventType: "OrderCreated",
      aggregateType: "order",
      aggregateId: "o-1",
    };
    expect(
      currentNamesIn(
        event({
          aggregateType: "process:order.fulfilment",
          type: PROCESS_EVENTS.eventParked,
          payload: parked,
        }),
        { aggregates },
      ),
    ).toEqual({ ...parked, eventType: "OrderPlaced" });
  });

  it("names a handled event by the one source of the process that reads it as an event the process takes", () => {
    expect(
      currentNamesIn(handled("OrderCreated"), {
        aggregates,
        processes: processes(["order.OrderPlaced"]),
      }),
    ).toEqual({ state: {}, eventId: "e-1", eventType: "OrderPlaced" });
    // Two sources read it apart, one takes no event of that name, or the process is unknown.
    for (const takes of [["order.OrderPlaced", "invoice.OrderCreated"], ["order.OrderShipped"]]) {
      const kept = handled("OrderCreated");
      expect(currentNamesIn(kept, { aggregates, processes: processes(takes) })).toBe(kept.payload);
    }
    const unknown = handled("OrderCreated");
    expect(currentNamesIn(unknown, { aggregates })).toBe(unknown.payload);
    // A source of no aggregate this code has reads nothing.
    expect(
      currentNamesIn(handled("OrderCreated"), {
        aggregates,
        processes: processes(["order.OrderPlaced", "payment.PaymentTaken"]),
      }),
    ).toEqual({ state: {}, eventId: "e-1", eventType: "OrderPlaced" });
  });

  it("keeps the payload, by identity, of a parked event already under its current name", () => {
    const parked = event({
      aggregateType: "process:order.fulfilment",
      type: PROCESS_EVENTS.eventParked,
      payload: {
        eventId: "e-1",
        eventType: "OrderPlaced",
        aggregateType: "order",
        aggregateId: "o-1",
      },
    });
    expect(currentNamesIn(parked, { aggregates })).toBe(parked.payload);
  });

  it("names the command of a ScheduledCommandFailed and those of a PersonalDataForgotten as they run now", () => {
    const failed = event({
      type: SCHEDULED_COMMAND_FAILED_EVENT,
      payload: { commandType: "SettleOrder", errorName: "ValidationError", attempts: 1 },
    });
    expect(currentNamesIn(failed, { aggregates })).toEqual({
      commandType: "PayOrder",
      errorName: "ValidationError",
      attempts: 1,
    });
    for (const kept of [
      event({ type: SCHEDULED_COMMAND_FAILED_EVENT, payload: { commandType: "PayOrder" } }),
      event({ type: SCHEDULED_COMMAND_FAILED_EVENT, payload: {} }),
    ]) {
      expect(currentNamesIn(kept, { aggregates })).toBe(kept.payload);
    }
    const forgotten = event({
      aggregateType: BOUNDA_AGGREGATE,
      type: PERSONAL_DATA_FORGOTTEN_EVENT,
      payload: {
        personId: "c-1",
        cancelledCommands: [{ commandId: "k-1", type: "SettleOrder" }],
        removedDeadLetters: [],
      },
    });
    expect(currentNamesIn(forgotten, { aggregates })).toEqual({
      personId: "c-1",
      cancelledCommands: [{ commandId: "k-1", type: "PayOrder" }],
      removedDeadLetters: [],
    });
    // An app's event named as one of the runtime's names no command.
    const named = event({
      type: PERSONAL_DATA_FORGOTTEN_EVENT,
      payload: { cancelledCommands: [{ commandId: "k-1", type: "SettleOrder" }] },
    });
    expect(currentNamesIn(named, { aggregates })).toBe(named.payload);
  });

  it("leaves every other event's payload alone", () => {
    const other = event({
      payload: { events: [{ aggregateType: "order", type: "OrderCreated" }] },
    });
    expect(currentNamesIn(other, { aggregates })).toBe(other.payload);
    // An app's event named as one of the runtime's, and another of the runtime's, alike.
    const named = (aggregateType: string, type: string, payload: object) =>
      event({ aggregateType, type, payload });
    const events = [{ id: "e-1", aggregateType: "order", type: "OrderCreated", fields: [] }];
    const parked = { eventId: "e-1", eventType: "OrderCreated", aggregateType: "order" };
    for (const kept of [
      named("order", PERSONAL_DATA_REDACTED_EVENT, { personId: "c-1", events }),
      named(BOUNDA_AGGREGATE, "PersonalDataForgotten", { personId: "c-1", events }),
      named("order", PROCESS_EVENTS.eventParked, parked),
      named("order", PROCESS_EVENTS.handled, { eventId: "e-1", eventType: "OrderCreated" }),
      named("process:order.fulfilment", PROCESS_EVENTS.started, { eventType: "OrderCreated" }),
    ]) {
      expect(
        currentNamesIn(kept, { aggregates, processes: processes(["order.OrderPlaced"]) }),
      ).toBe(kept.payload);
    }
  });
});

describe("dispatchUnderCurrentNames", () => {
  it("names a stored dispatch's events as they read now, and leaves a scheduled one alone", () => {
    const stored = {
      scheduled: false as const,
      aggregateType: "order",
      aggregateId: "o-1",
      version: 2,
      eventIds: ["e-1", "e-2"],
      eventTypes: ["OrderCreated", "OrderPaid"],
      position: 2,
    };
    expect(dispatchUnderCurrentNames(aggregates, stored)).toEqual({
      ...stored,
      eventTypes: ["OrderPlaced", "OrderPaid"],
    });
    const current = { ...stored, eventTypes: ["OrderPlaced"] };
    expect(dispatchUnderCurrentNames(aggregates, current)).toBe(current);
    const scheduled = {
      scheduled: true as const,
      aggregateType: "order",
      aggregateId: "o-1",
      executeAt: "2026-01-01T00:00:00.000Z",
    };
    expect(dispatchUnderCurrentNames(aggregates, scheduled)).toBe(scheduled);
  });
});

describe("letterUnderCurrentName", () => {
  it("names a policy's or process's letter's event as it reads now, and no other letter's", () => {
    const letter = { handler: "h", aggregateType: "order", eventType: "OrderCreated" };
    for (const kind of ["policy", "process"] as const) {
      expect(letterUnderCurrentName(aggregates, { ...letter, kind })).toEqual({
        ...letter,
        kind,
        eventType: "OrderPlaced",
      });
    }
    for (const kind of ["scheduled", "recipient"] as const) {
      const kept = { ...letter, kind };
      expect(letterUnderCurrentName(aggregates, kept)).toBe(kept);
    }
  });

  it("names a scheduled command's letter's command as it runs now, and its aggregate when it was filed without one", () => {
    const letter = {
      kind: "scheduled" as const,
      handler: "SettleOrder",
      aggregateType: "order",
      eventType: "SettleOrder",
    };
    const current = { ...letter, handler: "PayOrder", eventType: "PayOrder" };
    expect(letterUnderCurrentName(aggregates, letter)).toEqual(current);
    expect(letterUnderCurrentName(aggregates, { ...letter, aggregateType: "" })).toEqual(current);
    expect(letterUnderCurrentName(aggregates, { ...current, aggregateType: "" })).toEqual(current);
    for (const kept of [
      current,
      { ...letter, handler: "ArchiveOrder", eventType: "ArchiveOrder", aggregateType: "" },
    ]) {
      expect(letterUnderCurrentName(aggregates, kept)).toBe(kept);
    }
  });
});

describe("failureUnderCurrentName", () => {
  const stored = async () => {
    const eventStore = (await memory().createStorage()).eventStore;
    await eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [{ ...event({}), person: null }],
    });
    return eventStore;
  };

  it("names a failure's event by the aggregate of the event at its position", async () => {
    const eventStore = await stored();
    const named = failureUnderCurrentName({ eventStore, aggregates });
    expect(await named({ position: 1, eventId: "e-1", eventType: "OrderCreated" })).toEqual({
      position: 1,
      eventId: "e-1",
      eventType: "OrderPlaced",
    });
  });

  it("keeps a failure's name when the event at its position cannot be read", async () => {
    const named = failureUnderCurrentName({
      eventStore: { readAll: () => Promise.reject(new Error("newer code wrote it")) },
      aggregates,
    });
    const failure = { position: 1, eventId: "e-1", eventType: "OrderCreated" };
    expect(await named(failure)).toBe(failure);
  });

  it("reads nothing for a name no lineage holds as former, a current one included, and keeps one whose event is gone", async () => {
    const eventStore = await stored();
    const reads: unknown[] = [];
    const spying: Pick<EventStore, "readAll"> = {
      readAll: (args) => {
        reads.push(args);
        return eventStore.readAll(args);
      },
    };
    const named = failureUnderCurrentName({ eventStore: spying, aggregates });
    const current = { position: 1, eventId: "e-1", eventType: "OrderPaid" };
    expect(await named(current)).toBe(current);
    const renamed = { position: 1, eventId: "e-1", eventType: "OrderPlaced" };
    expect(await named(renamed)).toBe(renamed);
    expect(reads).toEqual([]);
    const gone = { position: 1, eventId: "e-9", eventType: "OrderCreated" };
    expect(await named(gone)).toBe(gone);
    expect(reads).toEqual([{ afterPosition: 0, limit: 1 }]);
  });
});
