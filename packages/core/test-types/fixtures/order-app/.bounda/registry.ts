/* eslint-disable */
// biome-ignore-all lint: written by bounda generate
// biome-ignore-all format: written by bounda generate
// biome-ignore-all assist/source/organizeImports: written by bounda generate
import type { ImplementationModule, Registry } from "@bounda-dev/core";
// @ts-ignore
import * as registerCustomer from "../app/domain/customer/commands/register-customer.ts";
// @ts-ignore
import * as customerRegistered from "../app/domain/customer/customer-registered.ts";
// @ts-ignore
import * as customerState from "../app/domain/customer/state.ts";
// @ts-ignore
import * as invoiceState from "../app/domain/invoice/state.ts";
import type * as orderAuditLog from "../app/domain/order/audit-log.ts";
// @ts-ignore
import * as cancelOrder from "../app/domain/order/commands/cancel-order.ts";
// @ts-ignore
import * as payOrder from "../app/domain/order/commands/pay-order.ts";
// @ts-ignore
import * as payOrderUpcasts from "../app/domain/order/commands/pay-order.upcast.ts";
// @ts-ignore
import * as placeOrder from "../app/domain/order/commands/place-order.ts";
// @ts-ignore
import * as orderContacts from "../app/domain/order/contacts.ts";
// @ts-ignore
import * as orderAuditLogMemory from "../app/domain/order/infrastructure/audit-log/memory.ts";
// @ts-ignore
import * as orderContactsMemory from "../app/domain/order/infrastructure/contacts/memory.ts";
// @ts-ignore
import * as orderInventoryFake from "../app/domain/order/infrastructure/inventory/fake.ts";
// @ts-ignore
import * as orderInventoryHttp from "../app/domain/order/infrastructure/inventory/http.ts";
// @ts-ignore
import * as orderInventoryMemory from "../app/domain/order/infrastructure/inventory/memory.ts";
// @ts-ignore
import * as orderMailerMemory from "../app/domain/order/infrastructure/mailer/memory.ts";
// @ts-ignore
import * as orderMailerPostmark from "../app/domain/order/infrastructure/mailer/postmark.ts";
// @ts-ignore
import * as orderRemindersFake from "../app/domain/order/infrastructure/reminders/fake.ts";
import type * as orderInventory from "../app/domain/order/inventory.ts";
// @ts-ignore
import * as orderMailer from "../app/domain/order/mailer.ts";
// @ts-ignore
import * as orderCancelled from "../app/domain/order/order-cancelled.ts";
// @ts-ignore
import * as orderNoteAdded from "../app/domain/order/order-note-added.ts";
// @ts-ignore
import * as orderNoteAddedUpcasts from "../app/domain/order/order-note-added.upcast.ts";
// @ts-ignore
import * as orderPaid from "../app/domain/order/order-paid.ts";
// @ts-ignore
import * as orderPlaced from "../app/domain/order/order-placed.ts";
// @ts-ignore
import * as orderPlacedUpcasts from "../app/domain/order/order-placed.upcast.ts";
// @ts-ignore
import * as archiveOnOrderCreated from "../app/domain/order/policies/archive-on-order-created.ts";
// @ts-ignore
import * as auditSettlement from "../app/domain/order/policies/audit-settlement.ts";
// @ts-ignore
import * as boundaAuditOnPersonalDataForgotten from "../app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts";
// @ts-ignore
import * as boundaAuditOnProcessingRestrictionLifted from "../app/domain/order/policies/bounda/audit-on-processing-restriction-lifted.ts";
// @ts-ignore
import * as customerGreetOnCustomerRegistered from "../app/domain/order/policies/customer/greet-on-customer-registered.ts";
// @ts-ignore
import * as notifyOnOrderPlaced from "../app/domain/order/policies/notify-on-order-placed.ts";
// @ts-ignore
import * as sendReceiptOnOrderPaid from "../app/domain/order/policies/send-receipt-on-order-paid.ts";
// @ts-ignore
import * as orderPaymentAtNextReminder from "../app/domain/order/processes/order-payment/at-next-reminder.ts";
// @ts-ignore
import * as orderPaymentAtTimeout from "../app/domain/order/processes/order-payment/at-timeout.ts";
// @ts-ignore
import * as orderPaymentOnCustomerCustomerRegistered from "../app/domain/order/processes/order-payment/customer/on-customer-registered.ts";
// @ts-ignore
import * as orderPayment from "../app/domain/order/processes/order-payment/index.ts";
// @ts-ignore
import * as orderPaymentOnOrderCreated from "../app/domain/order/processes/order-payment/on-order-created.ts";
// @ts-ignore
import * as orderPaymentOnOrderPaid from "../app/domain/order/processes/order-payment/on-order-paid.ts";
// @ts-ignore
import * as orderPaymentStateUpcasts from "../app/domain/order/processes/order-payment/state.upcast.ts";
// @ts-ignore
import * as orderRefund from "../app/domain/order/processes/order-refund/index.ts";
import type * as orderReminders from "../app/domain/order/reminders.ts";
// @ts-ignore
import * as orderState from "../app/domain/order/state.ts";
// @ts-ignore
import * as customerDirectoryOnBoundaPersonalDataForgotten from "../app/read/customer-directory/projections/bounda/personal-data-forgotten.ts";
// @ts-ignore
import * as customerDirectoryOnCustomerCustomerRegistered from "../app/read/customer-directory/projections/customer/customer-registered.ts";
// @ts-ignore
import * as customerDirectoryOnOrderOrderCreated from "../app/read/customer-directory/projections/order/order-created.ts";
// @ts-ignore
import * as customerDirectoryOnOrderOrderSubmitted from "../app/read/customer-directory/projections/order/order-submitted.ts";
// @ts-ignore
import * as getCustomer from "../app/read/customer-directory/queries/get-customer.ts";
// @ts-ignore
import * as customerDirectoryView from "../app/read/customer-directory/view.ts";
// @ts-ignore
import * as orderSummaryRatesFixed from "../app/read/order-summary/infrastructure/rates/fixed.ts";
// @ts-ignore
import * as orderSummaryOnBoundaPersonalDataForgotten from "../app/read/order-summary/projections/bounda/personal-data-forgotten.ts";
// @ts-ignore
import * as orderSummaryOnBoundaProcessingRestricted from "../app/read/order-summary/projections/bounda/processing-restricted.ts";
// @ts-ignore
import * as orderSummaryOnOrderOrderClosed from "../app/read/order-summary/projections/order/order-closed.ts";
// @ts-ignore
import * as orderSummaryOnOrderOrderPaid from "../app/read/order-summary/projections/order/order-paid.ts";
// @ts-ignore
import * as orderSummaryOnOrderOrderPlaced from "../app/read/order-summary/projections/order/order-placed.ts";
// @ts-ignore
import * as customerOverview from "../app/read/order-summary/queries/customer-overview.ts";
// @ts-ignore
import * as getOrder from "../app/read/order-summary/queries/get-order.ts";
// @ts-ignore
import * as listUnpaidOrders from "../app/read/order-summary/queries/list-unpaid-orders.ts";
import type * as orderSummaryRates from "../app/read/order-summary/rates.ts";
// @ts-ignore
import * as orderSummaryView from "../app/read/order-summary/view.ts";
// @ts-ignore
import * as audit from "../bounda.audit.ts";
// @ts-ignore
import * as personalData from "../bounda.personal-data.ts";

export const registry = {
  aggregates: {
    customer: {
      state: customerState,
      stateFingerprint: "85ba63ac08d5d6e4",
      events: { customerRegistered },
      commands: { registerCustomer: { module: registerCustomer } },
      policies: {},
      processes: {},
      literals: {
        state: { formerly: ["client"] },
      },
    },
    order: {
      state: orderState,
      stateFingerprint: "399292c30656e1a5",
      events: { orderCancelled, orderPaid, orderPlaced },
      upcasts: { orderPlaced: orderPlacedUpcasts, orderNoteAdded: orderNoteAddedUpcasts },
      retired: { orderNoteAdded },
      ports: {
        auditLog: {
          memory: orderAuditLogMemory satisfies ImplementationModule<orderAuditLog.AuditLog>,
        },
        contacts: {
          memory: orderContactsMemory satisfies ImplementationModule<orderContacts.Contacts>,
        },
        inventory: {
          fake: orderInventoryFake satisfies ImplementationModule<orderInventory.Inventory>,
          http: orderInventoryHttp satisfies ImplementationModule<orderInventory.Inventory>,
          memory: orderInventoryMemory satisfies ImplementationModule<orderInventory.Inventory>,
        },
        mailer: {
          memory: orderMailerMemory satisfies ImplementationModule<orderMailer.Mailer>,
          postmark: orderMailerPostmark satisfies ImplementationModule<orderMailer.Mailer>,
        },
        reminders: {
          fake: orderRemindersFake satisfies ImplementationModule<orderReminders.Reminders>,
        },
      },
      recipients: { mailer: orderMailer },
      returns: { contacts: orderContacts },
      commands: { cancelOrder: { module: cancelOrder }, payOrder: { module: payOrder, upcasts: payOrderUpcasts }, placeOrder: { module: placeOrder } },
      policies: { archiveOnOrderCreated: { module: archiveOnOrderCreated }, auditSettlement: { module: auditSettlement }, boundaAuditOnPersonalDataForgotten: { module: boundaAuditOnPersonalDataForgotten, source: "bounda", key: "auditOnPersonalDataForgotten" }, boundaAuditOnProcessingRestrictionLifted: { module: boundaAuditOnProcessingRestrictionLifted, source: "bounda", key: "auditOnProcessingRestrictionLifted" }, customerGreetOnCustomerRegistered: { module: customerGreetOnCustomerRegistered, source: "customer", key: "greetOnCustomerRegistered" }, notifyOnOrderPlaced: { module: notifyOnOrderPlaced }, sendReceiptOnOrderPaid: { module: sendReceiptOnOrderPaid } },
      processes: {
        orderPayment: {
          module: orderPayment,
          handlers: { order: { orderCreated: orderPaymentOnOrderCreated, orderPaid: orderPaymentOnOrderPaid }, customer: { customerRegistered: orderPaymentOnCustomerCustomerRegistered } },
          deadlines: { nextReminder: orderPaymentAtNextReminder, timeout: orderPaymentAtTimeout },
          stateUpcasts: orderPaymentStateUpcasts,
        },
      },
      retiredProcesses: { orderRefund },
      literals: {
        state: { formerly: null },
        upcasts: { orderPlaced: { formerly: ["OrderCreated"], merged: ["OrderSubmitted"] }, orderNoteAdded: { formerly: ["OrderCommented"], merged: null } },
        commands: { payOrder: { formerly: ["SettleOrder"] } },
        policies: { archiveOnOrderCreated: { on: null }, auditSettlement: { on: ["OrderPaid", "OrderCancelled"] }, boundaAuditOnPersonalDataForgotten: { on: null }, boundaAuditOnProcessingRestrictionLifted: { on: null }, customerGreetOnCustomerRegistered: { on: null }, notifyOnOrderPlaced: { on: null }, sendReceiptOnOrderPaid: { on: null } },
        processes: { orderPayment: { formerly: ["payment"] }, orderRefund: { formerly: null } },
      },
    },
  },
  retiredAggregates: {
    invoice: {
      state: invoiceState,
      literals: {
        state: { formerly: ["bill"] },
      },
    },
  },
  readModels: {
    customerDirectory: {
      view: customerDirectoryView,
      projections: { bounda: { personalDataForgotten: customerDirectoryOnBoundaPersonalDataForgotten }, customer: { customerRegistered: customerDirectoryOnCustomerCustomerRegistered }, order: { orderCreated: customerDirectoryOnOrderOrderCreated, orderSubmitted: customerDirectoryOnOrderOrderSubmitted } },
      queries: { getCustomer },
      literals: {
        projections: { bounda: { personalDataForgotten: { on: null } }, customer: { customerRegistered: { on: null } }, order: { orderCreated: { on: null }, orderSubmitted: { on: "OrderPlaced" } } },
      },
    },
    orderSummary: {
      view: orderSummaryView,
      ports: {
        rates: {
          fixed: orderSummaryRatesFixed satisfies ImplementationModule<orderSummaryRates.Rates>,
        },
      },
      projections: { bounda: { personalDataForgotten: orderSummaryOnBoundaPersonalDataForgotten, processingRestricted: orderSummaryOnBoundaProcessingRestricted }, order: { orderClosed: orderSummaryOnOrderOrderClosed, orderPaid: orderSummaryOnOrderOrderPaid, orderPlaced: orderSummaryOnOrderOrderPlaced } },
      queries: { customerOverview, getOrder, listUnpaidOrders },
      literals: {
        projections: { bounda: { personalDataForgotten: { on: null }, processingRestricted: { on: null } }, order: { orderClosed: { on: ["OrderPaid", "OrderCancelled"] }, orderPaid: { on: null }, orderPlaced: { on: null } } },
      },
    },
  },
  audit,
  personalData,
} as const satisfies Registry;

export type Modules = [
  typeof import("../app/domain/customer/commands/register-customer.ts"),
  typeof import("../app/domain/customer/customer-registered.ts"),
  typeof import("../app/domain/customer/state.ts"),
  typeof import("../app/domain/invoice/state.ts"),
  typeof import("../app/domain/order/commands/cancel-order.ts"),
  typeof import("../app/domain/order/commands/pay-order.ts"),
  typeof import("../app/domain/order/commands/pay-order.upcast.ts"),
  typeof import("../app/domain/order/commands/place-order.ts"),
  typeof import("../app/domain/order/contacts.ts"),
  typeof import("../app/domain/order/infrastructure/audit-log/memory.ts"),
  typeof import("../app/domain/order/infrastructure/contacts/memory.ts"),
  typeof import("../app/domain/order/infrastructure/inventory/fake.ts"),
  typeof import("../app/domain/order/infrastructure/inventory/http.ts"),
  typeof import("../app/domain/order/infrastructure/inventory/memory.ts"),
  typeof import("../app/domain/order/infrastructure/mailer/memory.ts"),
  typeof import("../app/domain/order/infrastructure/mailer/postmark.ts"),
  typeof import("../app/domain/order/infrastructure/reminders/fake.ts"),
  typeof import("../app/domain/order/mailer.ts"),
  typeof import("../app/domain/order/order-cancelled.ts"),
  typeof import("../app/domain/order/order-note-added.ts"),
  typeof import("../app/domain/order/order-note-added.upcast.ts"),
  typeof import("../app/domain/order/order-paid.ts"),
  typeof import("../app/domain/order/order-placed.ts"),
  typeof import("../app/domain/order/order-placed.upcast.ts"),
  typeof import("../app/domain/order/policies/archive-on-order-created.ts"),
  typeof import("../app/domain/order/policies/audit-settlement.ts"),
  typeof import("../app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts"),
  typeof import("../app/domain/order/policies/bounda/audit-on-processing-restriction-lifted.ts"),
  typeof import("../app/domain/order/policies/customer/greet-on-customer-registered.ts"),
  typeof import("../app/domain/order/policies/notify-on-order-placed.ts"),
  typeof import("../app/domain/order/policies/send-receipt-on-order-paid.ts"),
  typeof import("../app/domain/order/processes/order-payment/at-next-reminder.ts"),
  typeof import("../app/domain/order/processes/order-payment/at-timeout.ts"),
  typeof import("../app/domain/order/processes/order-payment/customer/on-customer-registered.ts"),
  typeof import("../app/domain/order/processes/order-payment/index.ts"),
  typeof import("../app/domain/order/processes/order-payment/on-order-created.ts"),
  typeof import("../app/domain/order/processes/order-payment/on-order-paid.ts"),
  typeof import("../app/domain/order/processes/order-payment/state.upcast.ts"),
  typeof import("../app/domain/order/processes/order-refund/index.ts"),
  typeof import("../app/domain/order/state.ts"),
  typeof import("../app/read/customer-directory/projections/bounda/personal-data-forgotten.ts"),
  typeof import("../app/read/customer-directory/projections/customer/customer-registered.ts"),
  typeof import("../app/read/customer-directory/projections/order/order-created.ts"),
  typeof import("../app/read/customer-directory/projections/order/order-submitted.ts"),
  typeof import("../app/read/customer-directory/queries/get-customer.ts"),
  typeof import("../app/read/customer-directory/view.ts"),
  typeof import("../app/read/order-summary/infrastructure/rates/fixed.ts"),
  typeof import("../app/read/order-summary/projections/bounda/personal-data-forgotten.ts"),
  typeof import("../app/read/order-summary/projections/bounda/processing-restricted.ts"),
  typeof import("../app/read/order-summary/projections/order/order-closed.ts"),
  typeof import("../app/read/order-summary/projections/order/order-paid.ts"),
  typeof import("../app/read/order-summary/projections/order/order-placed.ts"),
  typeof import("../app/read/order-summary/queries/customer-overview.ts"),
  typeof import("../app/read/order-summary/queries/get-order.ts"),
  typeof import("../app/read/order-summary/queries/list-unpaid-orders.ts"),
  typeof import("../app/read/order-summary/view.ts"),
  typeof import("../bounda.audit.ts"),
  typeof import("../bounda.personal-data.ts"),
];