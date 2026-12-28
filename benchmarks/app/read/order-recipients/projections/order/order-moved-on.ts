import type { Projection } from "./+types/order-moved-on";

export const on = [
  "OrderPaid",
  "OrderPacked",
  "OrderShipped",
  "OrderDelivered",
  "OrderCancelled",
  "OrderReturned",
];

export const project = async ({ event, table }: Projection.Args) => {
  await table.update(
    { orderId: event.aggregateId },
    {
      status: event.type.slice("Order".length).toLowerCase(),
      changedAt: new Date(event.timestamp),
    },
  );
};
