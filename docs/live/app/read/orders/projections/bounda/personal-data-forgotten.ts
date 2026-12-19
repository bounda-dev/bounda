import type { Projection } from "./+types/personal-data-forgotten";

// The orders stay; what the customer wrote on them goes.
export const project = async ({ event, table }: Projection.Args) => {
  for (const order of await table.findMany({ where: { customerId: event.payload.personId } })) {
    const { note: _, ...rest } = order;
    await table.upsert(rest);
  }
};
