import type { Projection } from "./+types/order-returned";

export const project = async ({ event, table }: Projection.Args) => {
  await table.upsert({
    orderId: event.aggregateId,
    reason: event.payload.reason,
    refund: event.payload.refund,
    returnedAt: new Date(event.timestamp),
  });
};
