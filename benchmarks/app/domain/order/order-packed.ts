import type { Event } from "./+types/order-packed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ warehouse: notPersonal(z.string()), parcels: z.int() });

export const evolve = () => ({ status: "packed" });
