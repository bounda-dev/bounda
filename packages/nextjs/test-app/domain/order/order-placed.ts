import type { Event } from "./+types/order-placed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ product: notPersonal(z.string()) });

export const begin = () => ({ status: "placed" as "placed" | "confirmed" });
