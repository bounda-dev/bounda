import type { Event } from "./+types/order-cancelled";

export const payload = ({ z }: Event.PayloadArgs) =>
  z.object({ reason: z.enum(["customer", "unpaid"]) });

export const evolve = () => ({ status: "cancelled" as const });
