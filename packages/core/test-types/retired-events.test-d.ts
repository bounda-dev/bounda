import type { RedactedFields, RedactionTarget, Registry } from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { OrderEvents } from "./fixtures/order-app/.bounda/types.ts";
import type { Command as PlaceOrder } from "./fixtures/order-app/app/domain/order/commands/+types/place-order.ts";

describe("a retired event type", () => {
  it("is no event of its aggregate: no builder and no member of its events", () => {
    expectTypeOf<keyof OrderEvents>().toEqualTypeOf<
      "orderCancelled" | "orderPaid" | "orderPlaced"
    >();
    const build = (events: PlaceOrder.HandlerArgs["events"]) => {
      // @ts-expect-error A retired event has no builder: nothing writes it any more.
      events.orderNoteAdded();
      return events.orderPlaced;
    };
    expectTypeOf(build).toBeFunction();
  });

  it("is in the registry as the module that retires it", () => {
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["retired"]["orderNoteAdded"]["retired"]
    >().toEqualTypeOf<true>();
  });

  it("is reached by redact with any of the fields it sealed", () => {
    expectTypeOf<RedactedFields<"order", "OrderNoteAdded", string>>().toExtend<
      RedactionTarget<typeof registry>
    >();
    expectTypeOf<RedactedFields<"order", "OrderLost", string>>().not.toExtend<
      RedactionTarget<typeof registry>
    >();
  });

  it("is retired only by a module that exports retired as true", () => {
    const entry = { events: {}, commands: {}, policies: {}, processes: {}, literals: {} };
    const retiring = {
      aggregates: { order: { ...entry, retired: { orderNoteAdded: { retired: true } } } },
      readModels: {},
    } as const satisfies Registry;
    expectTypeOf(retiring).toExtend<Registry>();
    const kept = {
      aggregates: { order: { ...entry, retired: { orderNoteAdded: { retired: false } } } },
      readModels: {},
    } as const;
    // @ts-expect-error A module that exports retired as false retires nothing.
    expectTypeOf(kept).toExtend<Registry>();
  });
});
