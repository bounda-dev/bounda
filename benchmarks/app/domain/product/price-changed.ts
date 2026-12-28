import type { Event } from "./+types/price-changed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ price: z.int(), reason: notPersonal(z.string()) });

export const evolve = ({ event }: Event.EvolveArgs) => ({ price: event.payload.price });
