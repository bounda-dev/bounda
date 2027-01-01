import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { kindsPassedBy, unsealedAmong } from "./projected-events.ts";

const aggregates = {
  byName: {
    customer: {
      eventsByType: {
        Named: { personal: { person: "customerId", fields: ["name", "nick"] } },
        Renamed: { personal: { person: "customerId", fields: ["name"] } },
        // Of whoever its aggregate names.
        Told: { personal: { person: null, fields: ["name"] } },
        Seen: { personal: null },
      },
    },
  },
} as unknown as Pick<AggregatesRuntime, "byName">;

const readModel = (personal: readonly object[]) =>
  ({
    layout: { personal },
    projectionsByEvent: {
      "customer.Named": [{}],
      "customer.Seen": [{}],
      "customer.Told": [{}],
      "customer.Unknown": [{}],
    },
  }) as unknown as Pick<ReadModelRuntime, "layout" | "projectionsByEvent">;

const event = (position: number, type: string, payload: unknown): StoredEvent =>
  ({ aggregateType: "customer", type, position, payload }) as StoredEvent;

describe("unsealedAmong", () => {
  const events = [
    event(1, "Named", { customerId: "ana", name: "Ana" }),
    event(2, "Named", { customerId: "ana", name: null }),
    event(3, "Named", { customerId: "", name: "nobody's" }),
    event(4, "Seen", { customerId: "ana", name: "Ana" }),
    event(5, "Named", "unreadable"),
    event(6, "Renamed", { customerId: "ana", name: "Ana" }),
    event(7, "Named", { customerId: "bo", name: "Bo", nick: null }),
    event(8, "Named", { customerId: "bo" }),
    event(9, "Told", { name: "Bo" }),
    event(10, "Unknown", { customerId: "ana", name: "Ana" }),
  ];

  it("gives those projected that hold in the clear what is marked, and name whom it is of", () => {
    expect(unsealedAmong(events, readModel([{}]), aggregates)).toEqual([1, 7, 9]);
  });

  it("gives none for a read model that holds nothing personal", () => {
    expect(unsealedAmong(events, readModel([]), aggregates)).toEqual([]);
  });
});

describe("kindsPassedBy", () => {
  const order = {
    eventsByType: {
      Placed: { schemaVersion: 1 },
      Paid: { schemaVersion: 2 },
      Shipped: { schemaVersion: 1 },
    },
    lineage: new Map([
      ["Placed", { type: "Placed" }],
      ["Bought", { type: "Placed" }],
      ["Paid", { type: "Paid" }],
      ["Settled", { type: "Paid" }],
    ]),
  };
  const passedBy = (...types: readonly (readonly [string, string, number?])[]) =>
    kindsPassedBy({
      types: types.map(([aggregateType, type, schemaVersion = 1]) => ({
        aggregateType,
        type,
        schemaVersion,
        opened: true,
      })),
      readModel: {
        projectionsByEvent: { "order.Placed": [{}], "order.Shipped": [] },
      } as unknown as Pick<ReadModelRuntime, "projectionsByEvent">,
      aggregates: { byName: { order, bounda: order } } as unknown as Pick<
        AggregatesRuntime,
        "byName"
      >,
    }).map(({ aggregateType, type }) => `${aggregateType}.${type}`);

  it("gives once each kind no projection takes, under the name it is stored under", () => {
    expect(
      passedBy(["order", "Placed"], ["order", "Paid"], ["order", "Paid", 2], ["order", "Shipped"]),
    ).toEqual(["order.Paid", "order.Shipped"]);
    expect(passedBy(["order", "Bought"], ["order", "Settled"])).toEqual(["order.Settled"]);
  });

  it("gives no kind newer code wrote any event of, nor one this code does not know", () => {
    expect(passedBy(["order", "Paid"], ["order", "Paid", 3], ["order", "Lost"])).toEqual([]);
    expect(passedBy(["order", "Paid", 3], ["order", "Paid", 2], ["other", "Paid"])).toEqual([]);
  });

  it("gives none of the runtime's own events", () => {
    expect(passedBy(["bounda", "Paid"], ["process:order.charge", "ProcessStarted"])).toEqual([]);
  });
});
