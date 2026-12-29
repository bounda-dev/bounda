/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type { Registry } from "@bounda-dev/core";
// @ts-ignore
import * as payOrder from "../app/domain/order/commands/pay-order.ts";
// @ts-ignore
import * as placeOrder from "../app/domain/order/commands/place-order.ts";
// @ts-ignore
import * as orderCancelled from "../app/domain/order/order-cancelled.ts";
// @ts-ignore
import * as orderNoteAdded from "../app/domain/order/order-note-added.ts";
// @ts-ignore
import * as orderPaid from "../app/domain/order/order-paid.ts";
// @ts-ignore
import * as orderPlaced from "../app/domain/order/order-placed.ts";
// @ts-ignore
import * as reminderSent from "../app/domain/order/reminder-sent.ts";
// @ts-ignore
import * as orderState from "../app/domain/order/state.ts";

export const registry = {
  aggregates: {
    order: {
      state: orderState,
      stateFingerprint: "6ba1e7672f2ccefc",
      events: { orderCancelled, orderPaid, orderPlaced, reminderSent },
      retired: { orderNoteAdded },
      commands: { payOrder: { module: payOrder }, placeOrder: { module: placeOrder } },
      policies: {},
      processes: {},
      literals: {
        state: { formerly: ["purchase"] },
      },
    },
  },
  readModels: {},
} as const satisfies Registry;

export type Modules = [
  typeof import("../app/domain/order/commands/pay-order.ts"),
  typeof import("../app/domain/order/commands/place-order.ts"),
  typeof import("../app/domain/order/order-cancelled.ts"),
  typeof import("../app/domain/order/order-note-added.ts"),
  typeof import("../app/domain/order/order-paid.ts"),
  typeof import("../app/domain/order/order-placed.ts"),
  typeof import("../app/domain/order/reminder-sent.ts"),
  typeof import("../app/domain/order/state.ts"),
];