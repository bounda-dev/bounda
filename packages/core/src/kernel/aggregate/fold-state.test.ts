import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { choosePorts, orderRegistry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { foldState } from "./fold-state.ts";
import type { AggregateRuntime } from "./runtime.ts";

const ports = choosePorts(
  orderRegistry,
  resolveConfig({ storage: memory(), ports: { order: { notifier: "silent" } } }),
);
const aggregate = buildAggregates({ registry: orderRegistry, ports }).byName.order;
if (aggregate === undefined) throw new Error("no order aggregate");

const stored = (version: number, type: string, payload: unknown) => ({
  ...pendingEvent({ aggregateId: "1", version, type, payload }),
  position: version,
});

describe("foldState over a retired event type", () => {
  const retiring = buildAggregates({
    registry: {
      ...orderRegistry,
      aggregates: {
        order: {
          ...orderRegistry.aggregates.order,
          retired: { orderNoteAdded: { retired: true } },
        } as Registry["aggregates"][string],
      },
    },
    ports,
  }).byName.order as AggregateRuntime;

  it("skips its events wherever they stand, so they never open the aggregate", () => {
    expect(
      foldState({
        aggregate: retiring,
        events: [
          stored(1, "OrderNoteAdded", { note: "ring" }),
          stored(2, "OrderPlaced", { total: 5 }),
          stored(3, "OrderNoteAdded", { status: "lost" }),
          stored(4, "OrderPaid", { method: "card" }),
        ],
      }),
    ).toEqual({ state: { status: "paid", total: 5 }, created: true, openedWithout: null });
    expect(
      foldState({ aggregate: retiring, events: [stored(1, "OrderNoteAdded", { note: "ring" })] }),
    ).toEqual({ state: { status: "new", total: 0 }, created: false, openedWithout: null });
  });

  it("refuses an event no module names that its aggregate did not retire", () => {
    expect(() =>
      foldState({ aggregate, events: [stored(1, "OrderNoteAdded", { note: "ring" })] }),
    ).toThrow('Aggregate "order" has no event module for stored event "OrderNoteAdded"');
  });
});

describe("foldState from a snapshot", () => {
  it("folds the events after it over its state, keeping how the aggregate opened", () => {
    const from = {
      state: { status: "placed", total: 5, extra: "kept" },
      created: true,
      openedWithout: "OrderPlaced",
    };
    const folded = foldState({
      aggregate,
      events: [stored(3, "OrderPaid", { method: "card" })],
      from,
    });
    expect(folded).toEqual({
      state: { status: "paid", total: 5, extra: "kept" },
      created: true,
      openedWithout: "OrderPlaced",
    });
    expect(from.state).toEqual({ status: "placed", total: 5, extra: "kept" });
  });

  it("is the snapshot itself when nothing came after it", () => {
    const from = { state: { status: "placed", total: 5 }, created: true, openedWithout: null };
    expect(foldState({ aggregate, events: [], from })).toEqual(from);
  });
});
