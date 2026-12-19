import type { Event } from "./+types/order-placed";

export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    total: z.number().positive(),
    note: personal(z.string()),
  });

export const begin = ({ event }: Event.BeginArgs) => ({
  status: "placed" as const,
  total: event.payload.total,
});
