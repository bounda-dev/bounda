import type { Event } from "./+types/order-returned";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ reason: notPersonal(z.string()), refund: z.int() });

export const evolve = () => ({ status: "returned" });
