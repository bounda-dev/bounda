import type {
  ProcessModule,
  ProcessStateEventType,
  RedactedFields,
  RedactionTarget,
  Registry,
  RetiredProcessModule,
  RetiredStateModule,
  StateModule,
} from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { registry } from "./fixtures/order-app/.bounda/registry.ts";
import type { CustomerState } from "./fixtures/order-app/.bounda/types.ts";
import type { OrderCreatedState } from "./fixtures/order-app-inferred/.bounda/types.ts";

describe("an aggregate renamed or retired", () => {
  it("declares the names it had in its state.ts, with or without initialState", () => {
    expectTypeOf<{
      readonly initialState: { readonly email: string };
      readonly aggregateId: "customerId";
      readonly formerly: readonly ["client"];
    }>().toExtend<StateModule<{ readonly email: string }>>();
    expectTypeOf<{
      readonly aggregateId: "orderId";
      readonly formerly: readonly ["purchase"];
    }>().toExtend<StateModule>();
    expectTypeOf<{ readonly formerly: "client" }>().not.toExtend<StateModule>();
  });

  it("keeps the state it has, declared or inferred, when it declares the names it had", () => {
    expectTypeOf<CustomerState>().toEqualTypeOf<{ email: string; active: boolean }>();
    expectTypeOf<OrderCreatedState["status"]>().toEqualTypeOf<"cancelled" | "paid" | "placed">();
    expectTypeOf<
      (typeof registry)["aggregates"]["customer"]["literals"]["state"]["formerly"]
    >().toEqualTypeOf<readonly ["client"]>();
  });

  it("is retired only by a state.ts that exports retired as true, and nothing else but formerly", () => {
    expectTypeOf<{
      readonly retired: true;
      readonly formerly: readonly ["bill"];
    }>().toExtend<RetiredStateModule>();
    expectTypeOf<{ readonly retired: false }>().not.toExtend<RetiredStateModule>();
    expectTypeOf<
      (typeof registry)["retiredAggregates"]["invoice"]["state"]["retired"]
    >().toEqualTypeOf<true>();
    const retiring = {
      aggregates: {},
      retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
      readModels: {},
    } as const satisfies Registry;
    expectTypeOf(retiring).toExtend<Registry>();
    const kept = {
      aggregates: {},
      retiredAggregates: { invoice: { state: { retired: false }, literals: {} } },
      readModels: {},
    } as const;
    // @ts-expect-error A state.ts that exports retired as false retires nothing.
    expectTypeOf(kept).toExtend<Registry>();
  });

  it("is reached by redact with any of its event types and any field they sealed", () => {
    expectTypeOf<RedactedFields<"invoice", "InvoiceSent", string>>().toExtend<
      RedactionTarget<typeof registry>
    >();
    expectTypeOf<RedactedFields<"bill", "InvoiceSent", string>>().not.toExtend<
      RedactionTarget<typeof registry>
    >();
  });
});

describe("a process renamed or retired", () => {
  it("declares the names it had in its index.ts", () => {
    expectTypeOf<{ readonly formerly: readonly ["payment"] }>().toExtend<
      Pick<ProcessModule, "formerly">
    >();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["literals"]["processes"]["orderPayment"]["formerly"]
    >().toEqualTypeOf<readonly ["payment"]>();
  });

  it("is retired only by an index.ts that exports retired as true", () => {
    expectTypeOf<{ readonly retired: true }>().toExtend<RetiredProcessModule>();
    expectTypeOf<{ readonly retired: false }>().not.toExtend<RetiredProcessModule>();
    expectTypeOf<
      (typeof registry)["aggregates"]["order"]["retiredProcesses"]["orderRefund"]["retired"]
    >().toEqualTypeOf<true>();
  });

  it("is reached by redact on the lifecycle events that carry its state, with any field it sealed", () => {
    expectTypeOf<
      RedactedFields<"process:order.orderRefund", ProcessStateEventType, string>
    >().toExtend<RedactionTarget<typeof registry>>();
    expectTypeOf<
      RedactedFields<"process:order.orderLost", ProcessStateEventType, string>
    >().not.toExtend<RedactionTarget<typeof registry>>();
  });
});
