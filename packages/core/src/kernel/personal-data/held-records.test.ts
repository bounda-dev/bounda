import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import type { PlacedValuesArgs } from "./held-records.ts";
import { eventRecord } from "./held-records.ts";

const aggregates = buildAggregates({
  registry: {
    aggregates: {
      order: {
        events: {
          orderPlaced: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ note: personal(z.string()) }),
            evolve: () => ({}),
          },
          orderPaid: {
            payload: ({ z }: EventPayloadArgs) => z.object({ total: z.number() }),
            evolve: () => ({}),
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry,
  ports: {},
});

const declared = {
  aggregates,
  processes: { byName: { "order.shipping": { name: "order.shipping", personal: null } } },
} as unknown as PlacedValuesArgs;

const record = (type: string, payload: unknown, aggregateType = "order") =>
  eventRecord(declared, {
    ...pendingEvent({ aggregateId: "o-1", version: 1, type, payload }),
    aggregateType,
    position: 1,
  });

describe("eventRecord", () => {
  it("holds what a marked event holds, and nothing for an event or a state that marks nothing", () => {
    expect(record("OrderPlaced", { note: "ring" })?.held).toEqual({ note: "ring" });
    expect(record("OrderPaid", { total: 1 })).toBeNull();
    expect(record("ProcessHandled", { state: { total: 1 } }, "process:order.shipping")).toBeNull();
  });
});
