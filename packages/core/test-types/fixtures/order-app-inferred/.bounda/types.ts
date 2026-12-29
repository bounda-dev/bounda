/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
/// <reference path="./register.d.ts" />
import type * as core from "@bounda-dev/core";

export type OrderCreatedState = {
  readonly cancellation?: unknown;
  readonly customerId: string;
  readonly lines: readonly import("../app/domain/order/order-placed.ts").Line[];
  readonly paidWith?: "card" | "transfer";
  readonly placedAt: Date;
  readonly reminders: number;
  readonly status: "cancelled" | "paid" | "placed";
};
export type OrderState = core.NotCreated<OrderCreatedState> | OrderCreatedState;
export type OrderEvents = {
  readonly orderCancelled: typeof import("../app/domain/order/order-cancelled.ts");
  readonly orderPaid: typeof import("../app/domain/order/order-paid.ts");
  readonly orderPlaced: typeof import("../app/domain/order/order-placed.ts");
  readonly reminderSent: typeof import("../app/domain/order/reminder-sent.ts");
};
export type OrderPorts = core.EmptyPayload;
export type OrderClassification = [
  Expect<core.ClassifiesPayload<"order.OrderCancelled", typeof import("../app/domain/order/order-cancelled.ts")>>,
  Expect<core.ClassifiesPayload<"order.OrderPaid", typeof import("../app/domain/order/order-paid.ts")>>,
  Expect<core.ClassifiesPayload<"order.OrderPlaced", typeof import("../app/domain/order/order-placed.ts")>>,
  Expect<core.ClassifiesPayload<"order.ReminderSent", typeof import("../app/domain/order/reminder-sent.ts")>>,
  Expect<core.ClassifiesPayload<"order.payOrder", typeof import("../app/domain/order/commands/pay-order.ts")>>,
  Expect<core.ClassifiesPayload<"order.placeOrder", typeof import("../app/domain/order/commands/place-order.ts")>>,
];

export type Events = {
  readonly order: OrderEvents;
};

export type PortsConfig = Readonly<Record<string, never>>;

export type TestPorts = Readonly<Record<string, never>>;

export type Commands = core.CommandsFacadeOf<{
  readonly payOrder: typeof import("../app/domain/order/commands/pay-order.ts");
  readonly placeOrder: typeof import("../app/domain/order/commands/place-order.ts");
}>;

export type ReactionCommands = core.ReactionCommandsFacadeOf<{
  readonly payOrder: typeof import("../app/domain/order/commands/pay-order.ts");
  readonly placeOrder: typeof import("../app/domain/order/commands/place-order.ts");
}>;

type Expect<Check extends true> = Check;

export type PersonalCategory = never;
export type RetiredPersonalCategory = never;
export type DeclaredLaws = ["gdpr"];

export type ForgettingReadModel = never;

export type Queries = core.QueriesFacadeOf<Record<never, never>>;