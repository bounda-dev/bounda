import type { StoredEvent } from "@bounda-dev/core";
import { memory } from "@bounda-dev/core/memory";
import { createTestApp } from "@bounda-dev/core/testing";
import { registry } from "../../live/.bounda/registry.ts";
import type { ActionName, LiveField, LiveView, Outcome } from "./view.ts";

const CUSTOMERS = ["ada", "bob", "cleo"];
const NOTES = ["Ring twice", "Leave it with the porter", "Mind the dog", "Back door, please"];
const TOTALS = [42, 18, 65, 27, 90];
const DAY = 24 * 60 * 60 * 1000;
const WAIT_DAYS = 2;
const PROCESS_PREFIX = "process:";

// Ids that look drawn at random and never repeat: an odd step walks every four-digit hex number.
const orderIdOf = (index: number): string =>
  ((0x7f3a + index * 0x9e37) % 0x10000).toString(16).padStart(4, "0");

const at = <T>(list: readonly T[], index: number): T => list[index % list.length] as T;

interface Sealed {
  readonly $personal: { readonly person: string; readonly data: string };
}

const isSealed = (value: unknown): value is Sealed =>
  typeof value === "object" && value !== null && "$personal" in value;

// A forgetting destroys the keys of its time: whoever comes back later writes under a new one.
const forgettingsOf = (events: readonly StoredEvent[]): ReadonlyMap<string, number> =>
  new Map(
    events
      .filter(({ type }) => type === "PersonalDataForgotten")
      .map(({ aggregateId, position }) => [aggregateId, position]),
  );

const fieldOf = (name: string, value: unknown, lost: (person: string) => boolean): LiveField =>
  isSealed(value)
    ? { name, text: value.$personal.data, sealed: true, lost: lost(value.$personal.person) }
    : { name, text: String(value), sealed: false, lost: false };

export interface Shop {
  // Runs an action as far as its own write: what reacts to it has not run yet, as in a real app.
  act(action: ActionName): Promise<Outcome>;
  // Lets the projections and the process catch up.
  settle(): Promise<void>;
  view(): Promise<LiveView>;
}

export interface OpenShopFunction {
  (opening: readonly ActionName[]): Promise<Shop>;
}

// The app under `docs/live`, booted on Bounda's in-memory adapter with a clock moved by hand: the
// same runtime a project runs on, here in the reader's tab and, for the first paint, in the build.
export const openShop: OpenShopFunction = async (opening) => {
  const { app, clock } = await createTestApp({
    registry,
    adapter: memory(),
    now: new Date("2026-03-02T09:00:00Z"),
  });
  let placed = 0;
  const latest = (): string => orderIdOf(Math.max(placed - 1, 0));

  const dispatch = async (
    call: string,
    file: string,
    run: () => Promise<{ readonly eventTypes: readonly string[] }>,
  ): Promise<Outcome> => {
    try {
      const { eventTypes } = await run();
      return { call, file, answer: eventTypes.join(", ") || "nothing to do", refused: false };
    } catch (error) {
      if (!(error instanceof Error && "rejected" in error)) throw error;
      return { call, file, answer: `${String(error.rejected)}: ${error.message}`, refused: true };
    }
  };

  const actions: Readonly<Record<ActionName, () => Promise<Outcome>>> = {
    place: () => {
      const orderId = orderIdOf(placed);
      const customerId = at(CUSTOMERS, placed);
      const payload = { orderId, customerId, total: at(TOTALS, placed), note: at(NOTES, placed) };
      placed += 1;
      return dispatch(
        `app.commands.placeOrder({ orderId: "${orderId}", customerId: "${customerId}", … })`,
        "app/domain/order/commands/place-order.ts",
        () => app.commands.placeOrder(payload),
      );
    },
    pay: () =>
      dispatch(
        `app.commands.payOrder({ orderId: "${latest()}" })`,
        "app/domain/order/commands/pay-order.ts",
        () => app.commands.payOrder({ orderId: latest() }),
      ),
    cancel: () =>
      dispatch(
        `app.commands.cancelOrder({ orderId: "${latest()}", reason: "customer" })`,
        "app/domain/order/commands/cancel-order.ts",
        () => app.commands.cancelOrder({ orderId: latest(), reason: "customer" }),
      ),
    wait: async () => {
      clock.advance(WAIT_DAYS * DAY);
      return {
        call: `clock.advance(${WAIT_DAYS} days)`,
        file: "app/domain/order/processes/payment-window/at-timeout.ts",
        answer: "any order unpaid for two days is cancelled",
        refused: false,
      };
    },
    rebuild: async () => {
      const { events } = await app.rebuildReadModel("orders");
      return {
        call: 'app.rebuildReadModel("orders")',
        file: "app/read/orders/projections/order/order-placed.ts",
        answer: `${events} events projected again into a fresh table, then swapped in`,
        refused: false,
      };
    },
    forget: async () => {
      await app.forget("ada");
      return {
        call: 'app.forget("ada")',
        file: "app/read/orders/projections/bounda/personal-data-forgotten.ts",
        answer: "Ada's key is destroyed; not one event was rewritten",
        refused: false,
      };
    },
  };

  const shop: Shop = {
    act: (action) => actions[action](),
    settle: async () => {
      await app.runUntilIdle();
    },
    view: async () => {
      const [events, orders, lag] = [
        await app.events.read({ after: 0 }),
        await app.queries.listOrders(),
        await app.getLag(),
      ];
      const projection = lag.subscribers.find(
        ({ subscriber }) => subscriber === "projection:orders",
      );
      const checkpoint = projection && "position" in projection ? projection.position : 0;
      const forgettings = forgettingsOf(events);
      const firstSeen = new Map(
        events.toReversed().map(({ aggregateId, position }) => [aggregateId, position]),
      );
      return {
        now: clock.now().toISOString(),
        // The processes' own events are none of the read model's.
        behind: events.filter(
          ({ position, aggregateType }) =>
            position > checkpoint && !aggregateType.startsWith(PROCESS_PREFIX),
        ).length,
        events: events.map((event) => {
          const process = event.aggregateType.startsWith(PROCESS_PREFIX);
          const runtime = process || event.aggregateType === "bounda";
          return {
            position: event.position,
            stream: `${event.aggregateType.replace(PROCESS_PREFIX, "")}/${event.aggregateId}`,
            type: event.type,
            runtime,
            fields: runtime
              ? []
              : Object.entries(event.payload as object).map(([name, value]) =>
                  fieldOf(name, value, (person) => (forgettings.get(person) ?? 0) > event.position),
                ),
          };
        }),
        rows: orders
          .map(({ orderId, customerId, status, total, note }) => ({
            orderId,
            customerId,
            status,
            total,
            note: note ?? null,
          }))
          .toSorted((a, b) => (firstSeen.get(a.orderId) ?? 0) - (firstSeen.get(b.orderId) ?? 0)),
      };
    },
  };
  for (const action of opening) {
    await shop.act(action);
    await shop.settle();
  }
  return shop;
};
