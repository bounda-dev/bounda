import type { RedactedFields, RedactionTarget, Registry, UpcastContext } from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { UpcastsModule } from "../src/modules/upcast.ts";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type * as orderNoteAddedUpcasts from "./fixtures/order-app/app/domain/order/order-note-added.upcast.ts";
import type * as orderPlacedUpcasts from "./fixtures/order-app/app/domain/order/order-placed.upcast.ts";

describe("formerly", () => {
  it("is an upcast module of its own, or sits next to upcasts", () => {
    expectTypeOf<typeof orderNoteAddedUpcasts>().toExtend<UpcastsModule>();
    expectTypeOf<typeof orderPlacedUpcasts>().toExtend<UpcastsModule>();
    expectTypeOf<{ readonly formerly: readonly ["OrderCreated"] }>().toExtend<UpcastsModule>();
  });

  it("lists names as strings, oldest first, in an array", () => {
    expectTypeOf<NonNullable<UpcastsModule["formerly"]>>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<{ readonly formerly: "OrderCreated" }>().not.toExtend<UpcastsModule>();
    expectTypeOf<{ readonly formerly: readonly number[] }>().not.toExtend<UpcastsModule>();
  });

  it("or upcasts is required: a module with neither is no upcast module", () => {
    expectTypeOf<Record<never, never>>().not.toExtend<UpcastsModule>();
    expectTypeOf<{ readonly upcasts: undefined }>().not.toExtend<UpcastsModule>();
  });

  it("is in the registry for a retired event too", () => {
    expectTypeOf<typeof registry>().toExtend<Registry>();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["upcasts"]["orderNoteAdded"]["formerly"]
    >().toEqualTypeOf<string[]>();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["upcasts"]["orderPlaced"]["formerly"]
    >().toEqualTypeOf<string[]>();
  });

  it("tells an upcast the name the event was stored under", () => {
    expectTypeOf<UpcastContext["type"]>().toEqualTypeOf<string>();
  });

  it("leaves redaction to name current and retired types only: the runtime resolves a former one", () => {
    expectTypeOf<RedactedFields<"order", "OrderPlaced", "note">>().toExtend<
      RedactionTarget<typeof registry>
    >();
    expectTypeOf<RedactedFields<"order", "OrderNoteAdded", string>>().toExtend<
      RedactionTarget<typeof registry>
    >();
    expectTypeOf<RedactedFields<"order", "OrderCreated", "note">>().not.toExtend<
      RedactionTarget<typeof registry>
    >();
    expectTypeOf<RedactedFields<"order", "OrderCommented", string>>().not.toExtend<
      RedactionTarget<typeof registry>
    >();
  });
});
