import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  const { customerId, total, note } = event.payload;
  await table.upsert({
    orderId: event.aggregateId,
    customerId,
    status: "placed",
    total,
    ...(note == null ? {} : { note }),
  });
};
