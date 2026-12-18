import type { ImplementationModule, Registry } from "@bounda-dev/core";
import * as registerCustomer from "../app/domain/customer/commands/register-customer.ts";
import * as customerRegistered from "../app/domain/customer/customer-registered.ts";
import * as customerState from "../app/domain/customer/state.ts";
import * as invoiceState from "../app/domain/invoice/state.ts";
import type * as orderAuditLog from "../app/domain/order/audit-log.ts";
import * as cancelOrder from "../app/domain/order/commands/cancel-order.ts";
import * as payOrder from "../app/domain/order/commands/pay-order.ts";
import * as payOrderUpcasts from "../app/domain/order/commands/pay-order.upcast.ts";
import * as placeOrder from "../app/domain/order/commands/place-order.ts";
import * as orderContacts from "../app/domain/order/contacts.ts";
import * as orderAuditLogMemory from "../app/domain/order/infrastructure/audit-log/memory.ts";
import * as orderContactsMemory from "../app/domain/order/infrastructure/contacts/memory.ts";
import * as orderInventoryFake from "../app/domain/order/infrastructure/inventory/fake.ts";
import * as orderInventoryHttp from "../app/domain/order/infrastructure/inventory/http.ts";
import * as orderInventoryMemory from "../app/domain/order/infrastructure/inventory/memory.ts";
import * as orderMailerMemory from "../app/domain/order/infrastructure/mailer/memory.ts";
import * as orderMailerPostmark from "../app/domain/order/infrastructure/mailer/postmark.ts";
import * as orderRemindersFake from "../app/domain/order/infrastructure/reminders/fake.ts";
import type * as orderInventory from "../app/domain/order/inventory.ts";
import * as orderMailer from "../app/domain/order/mailer.ts";
import * as orderCancelled from "../app/domain/order/order-cancelled.ts";
import * as orderNoteAdded from "../app/domain/order/order-note-added.ts";
import * as orderNoteAddedUpcasts from "../app/domain/order/order-note-added.upcast.ts";
import * as orderPaid from "../app/domain/order/order-paid.ts";
import * as orderPlaced from "../app/domain/order/order-placed.ts";
import * as orderPlacedUpcasts from "../app/domain/order/order-placed.upcast.ts";
import * as archiveOnOrderCreated from "../app/domain/order/policies/archive-on-order-created.ts";
import * as auditSettlement from "../app/domain/order/policies/audit-settlement.ts";
import * as boundaAuditOnPersonalDataForgotten from "../app/domain/order/policies/bounda/audit-on-personal-data-forgotten.ts";
import * as boundaAuditOnProcessingRestrictionLifted from "../app/domain/order/policies/bounda/audit-on-processing-restriction-lifted.ts";
import * as customerGreetOnCustomerRegistered from "../app/domain/order/policies/customer/greet-on-customer-registered.ts";
import * as notifyOnOrderPlaced from "../app/domain/order/policies/notify-on-order-placed.ts";
import * as sendReceiptOnOrderPaid from "../app/domain/order/policies/send-receipt-on-order-paid.ts";
import * as orderPaymentAtNextReminder from "../app/domain/order/processes/order-payment/at-next-reminder.ts";
import * as orderPaymentAtTimeout from "../app/domain/order/processes/order-payment/at-timeout.ts";
import * as orderPaymentOnCustomerCustomerRegistered from "../app/domain/order/processes/order-payment/customer/on-customer-registered.ts";
import * as orderPayment from "../app/domain/order/processes/order-payment/index.ts";
import * as orderPaymentOnOrderCreated from "../app/domain/order/processes/order-payment/on-order-created.ts";
import * as orderPaymentOnOrderPaid from "../app/domain/order/processes/order-payment/on-order-paid.ts";
import * as orderPaymentStateUpcasts from "../app/domain/order/processes/order-payment/state.upcast.ts";
import * as orderRefund from "../app/domain/order/processes/order-refund/index.ts";
import type * as orderReminders from "../app/domain/order/reminders.ts";
import * as orderState from "../app/domain/order/state.ts";
import * as customerDirectoryOnBoundaPersonalDataForgotten from "../app/read/customer-directory/projections/bounda/personal-data-forgotten.ts";
import * as customerDirectoryOnCustomerCustomerRegistered from "../app/read/customer-directory/projections/customer/customer-registered.ts";
import * as customerDirectoryOnOrderOrderCreated from "../app/read/customer-directory/projections/order/order-created.ts";
import * as customerDirectoryOnOrderOrderSubmitted from "../app/read/customer-directory/projections/order/order-submitted.ts";
import * as getCustomer from "../app/read/customer-directory/queries/get-customer.ts";
import * as customerDirectoryView from "../app/read/customer-directory/view.ts";
import * as orderSummaryRatesFixed from "../app/read/order-summary/infrastructure/rates/fixed.ts";
import * as orderSummaryOnBoundaPersonalDataForgotten from "../app/read/order-summary/projections/bounda/personal-data-forgotten.ts";
import * as orderSummaryOnBoundaProcessingRestricted from "../app/read/order-summary/projections/bounda/processing-restricted.ts";
import * as orderSummaryOnOrderOrderClosed from "../app/read/order-summary/projections/order/order-closed.ts";
import * as orderSummaryOnOrderOrderPaid from "../app/read/order-summary/projections/order/order-paid.ts";
import * as orderSummaryOnOrderOrderPlaced from "../app/read/order-summary/projections/order/order-placed.ts";
import * as customerOverview from "../app/read/order-summary/queries/customer-overview.ts";
import * as getOrder from "../app/read/order-summary/queries/get-order.ts";
import * as listUnpaidOrders from "../app/read/order-summary/queries/list-unpaid-orders.ts";
import type * as orderSummaryRates from "../app/read/order-summary/rates.ts";
import * as orderSummaryView from "../app/read/order-summary/view.ts";
import * as audit from "../bounda.audit.ts";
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
