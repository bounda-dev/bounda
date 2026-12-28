import { describe, expect, it } from "vitest";
import { pendingEvent, testMetadata } from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { gdpr } from "../laws/gdpr.ts";
import { NO_STORED_MARKS, storedMarksOf } from "../personal-data/stored-marks.ts";
import { choosePorts, orderRegistry } from "../test-support.ts";
import { buildAggregates } from "./build-aggregates.ts";
import { foldState } from "./fold-state.ts";

const NO_LINEAGE = { byName: {} };

import type { AggregateRuntime } from "./runtime.ts";

const ports = choosePorts(
  orderRegistry,
  resolveConfig({ storage: memory(), ports: { order: { notifier: "silent" } } }, [gdpr], null),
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
        storedMarks: NO_STORED_MARKS,
        aggregate: retiring,
        events: [
          stored(1, "OrderNoteAdded", { note: "ring" }),
          stored(2, "OrderPlaced", { total: 5 }),
          stored(3, "OrderNoteAdded", { status: "lost" }),
          stored(4, "OrderPaid", { method: "card" }),
        ],
      }),
    ).toEqual({
      state: { status: "paid", total: 5 },
      created: true,
      opened: true,
      openedWithout: null,
    });
    expect(
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate: retiring,
        events: [stored(1, "OrderNoteAdded", { note: "ring" })],
      }),
    ).toEqual({
      state: { status: "new", total: 0 },
      created: false,
      opened: true,
      openedWithout: null,
    });
  });

  it("refuses one a start recorded exporting begin where it opened the stream, after only the runtime's own events, from a snapshot of those too, and skips it anywhere else", () => {
    const begun = storedMarksOf(
      [
        {
          aggregateType: "order",
          type: "OrderNoteAdded",
          fingerprint: "f",
          marks: null,
          begins: true,
          firstSeenAt: "2026-01-01T00:00:00.000Z",
          sealedThrough: null,
        },
      ],
      NO_LINEAGE,
    );
    const opening = () =>
      foldState({
        storedMarks: begun,
        aggregate: retiring,
        events: [
          {
            ...stored(1, "ScheduledCommandFailed", {}),
            metadata: { ...testMetadata, system: true },
          },
          stored(2, "OrderNoteAdded", { note: "ring" }),
          stored(3, "OrderPlaced", { total: 5 }),
        ],
      });
    expect(opening).toThrow(ConfigurationError);
    expect(opening).toThrow(
      'order.OrderNoteAdded is retired, but it opened streams of "order", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
    );
    expect(
      foldState({
        storedMarks: begun,
        aggregate: retiring,
        events: [stored(1, "OrderPlaced", { total: 5 }), stored(2, "OrderNoteAdded", {})],
      }),
    ).toMatchObject({ created: true });
    expect(
      foldState({
        storedMarks: begun,
        aggregate: retiring,
        events: [stored(3, "OrderNoteAdded", {})],
        from: {
          state: { status: "placed", total: 5 },
          created: true,
          opened: true,
          openedWithout: null,
        },
      }),
    ).toEqual({
      state: { status: "placed", total: 5 },
      created: true,
      opened: true,
      openedWithout: null,
    });
    const initial = { status: "new", total: 0 };
    expect(() =>
      foldState({
        storedMarks: begun,
        aggregate: retiring,
        events: [stored(2, "OrderNoteAdded", {})],
        from: { state: initial, created: false, opened: false, openedWithout: null },
      }),
    ).toThrow(ConfigurationError);
    expect(
      foldState({
        storedMarks: begun,
        aggregate: retiring,
        events: [stored(2, "OrderNoteAdded", {})],
        from: { state: initial, created: false, opened: true, openedWithout: null },
      }),
    ).toEqual({ state: initial, created: false, opened: true, openedWithout: null });
  });

  it("refuses an event no module names that its aggregate did not retire", () => {
    expect(() =>
      foldState({
        storedMarks: NO_STORED_MARKS,
        aggregate,
        events: [stored(1, "OrderNoteAdded", { note: "ring" })],
      }),
    ).toThrow('Aggregate "order" has no event module for stored event "OrderNoteAdded"');
  });
});

describe("foldState over events with begin, evolve, or both", () => {
  const basket = buildAggregates({
    registry: {
      aggregates: {
        basket: {
          state: { initialState: { log: "" } },
          events: {
            basketOpened: { begin: () => ({ log: "opened" }) },
            basketFilled: {
              begin: () => ({ log: "begun by filling" }),
              evolve: ({ state }: { state: { log: string } }) => ({ log: `${state.log}, filled` }),
            },
            basketSeen: { evolve: () => undefined },
          },
          commands: {},
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry,
    ports: {},
  }).byName.basket as AggregateRuntime;
  const folded = (...types: readonly string[]) =>
    foldState({
      storedMarks: NO_STORED_MARKS,
      aggregate: basket,
      events: types.map((type, index) => stored(index + 1, type, {})),
    }).state;

  it("opens with begin where it has one, and goes on with evolve where it has one", () => {
    expect(folded("BasketFilled", "BasketFilled")).toEqual({ log: "begun by filling, filled" });
    expect(folded("BasketOpened", "BasketFilled", "BasketOpened")).toEqual({ log: "opened" });
    // With no begin, its evolve opens it.
    expect(folded("BasketSeen", "BasketFilled")).toEqual({ log: ", filled" });
  });

  it("leaves the state as it was for a fold that returns nothing", () => {
    expect(folded("BasketOpened", "BasketSeen")).toEqual({ log: "opened" });
  });
});

describe("foldState from a snapshot", () => {
  it("folds the events after it over its state, keeping how the aggregate opened", () => {
    const from = {
      state: { status: "placed", total: 5, extra: "kept" },
      created: true,
      opened: true,
      openedWithout: "OrderPlaced",
    };
    const folded = foldState({
      storedMarks: NO_STORED_MARKS,
      aggregate,
      events: [stored(3, "OrderPaid", { method: "card" })],
      from,
    });
    expect(folded).toEqual({
      state: { status: "paid", total: 5, extra: "kept" },
      created: true,
      opened: true,
      openedWithout: "OrderPlaced",
    });
    expect(from.state).toEqual({ status: "placed", total: 5, extra: "kept" });
  });

  it("is the snapshot itself when nothing came after it", () => {
    const from = {
      state: { status: "placed", total: 5 },
      created: true,
      opened: true,
      openedWithout: null,
    };
    expect(foldState({ storedMarks: NO_STORED_MARKS, aggregate, events: [], from })).toEqual(from);
  });
});
