import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  await table.upsert({
    orderId: event.aggregateId,
    product: event.payload.product,
    placedBy: event.metadata.actor ?? "nobody",
  });
};
