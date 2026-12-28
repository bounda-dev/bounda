import type { Event } from "./+types/order-shipped";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ carrier: notPersonal(z.string()), trackingCode: notPersonal(z.string()) });

export const evolve = () => ({ status: "shipped" });
