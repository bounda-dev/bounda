import type { Registry } from "@bounda-dev/core";
import * as payOrder from "../app/domain/order/commands/pay-order.ts";
import * as placeOrder from "../app/domain/order/commands/place-order.ts";
import * as orderCancelled from "../app/domain/order/order-cancelled.ts";
import * as orderNoteAdded from "../app/domain/order/order-note-added.ts";
import * as orderPaid from "../app/domain/order/order-paid.ts";
import * as orderPlaced from "../app/domain/order/order-placed.ts";
import * as reminderSent from "../app/domain/order/reminder-sent.ts";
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
