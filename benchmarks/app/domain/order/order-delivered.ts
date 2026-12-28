import type { Event } from "./+types/order-delivered";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ attempts: z.int(), leftAt: notPersonal(z.string()) });

export const evolve = () => ({ status: "delivered" });
