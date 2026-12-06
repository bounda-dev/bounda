import type { Projection } from "./+types/order-closed";

export const on = ["OrderPaid", "OrderCancelled"] as const;

export const project = async ({ event, table }: Projection.Args) => {
  if (event.type === "OrderCancelled") {
    await table.update({ orderId: event.aggregateId }, { status: "cancelled" });
  }
};
