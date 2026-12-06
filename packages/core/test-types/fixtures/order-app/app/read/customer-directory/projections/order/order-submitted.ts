import type { Projection } from "./+types/order-submitted";

export const on = "OrderPlaced";

export const project = async ({ event, table }: Projection.Args) => {
  await table.update({ customerId: event.payload.customerId }, { newsletter: true });
};
