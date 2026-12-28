import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  const day = event.timestamp.slice(0, "2025-01-01".length);
  const known = await table.findOne({ day });
  await table.upsert({
    day,
    orders: (known?.orders ?? 0) + 1,
    sold: (known?.sold ?? 0) + event.payload.total,
  });
};
