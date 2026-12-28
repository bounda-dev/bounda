import type { Event } from "./+types/order-paid";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ method: notPersonal(z.string()), reference: notPersonal(z.string()) });

export const evolve = () => ({ status: "paid" });
