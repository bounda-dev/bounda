import type { Projection } from "./+types/order-created";

export const project = async ({ event, table }: Projection.Args) => {
  await table.update({ customerId: event.payload.customerId }, { tier: "regular" });
};
