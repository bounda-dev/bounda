import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";
import { unsealedAmong } from "./projected-events.ts";

const aggregates = {
  byName: {
    customer: {
      eventsByType: {
        Named: { personal: { person: "customerId", fields: ["name"] } },
        Seen: { personal: null },
      },
    },
  },
} as unknown as Pick<AggregatesRuntime, "byName">;

const readModel = (personal: readonly object[]) =>
  ({
    layout: { personal },
    projectionsByEvent: { "customer.Named": [{}], "customer.Seen": [{}] },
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
    event(7, "Named", { customerId: "bo", name: "Bo" }),
  ];

  it("gives those projected that hold in the clear what is marked, and name whom it is of", () => {
    expect(unsealedAmong(events, readModel([{}]), aggregates)).toEqual([1, 7]);
  });

  it("gives none for a read model that holds nothing personal", () => {
    expect(unsealedAmong(events, readModel([]), aggregates)).toEqual([]);
  });
});
