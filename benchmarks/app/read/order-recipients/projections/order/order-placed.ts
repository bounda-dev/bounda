import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  await table.upsert({
    orderId: event.aggregateId,
    customerId: event.payload.customerId,
    shipTo: event.payload.shipTo,
    status: "placed",
    total: event.payload.total,
    lineCount: event.payload.lines.length,
    placedAt: new Date(event.timestamp),
    changedAt: new Date(event.timestamp),
  });
};
