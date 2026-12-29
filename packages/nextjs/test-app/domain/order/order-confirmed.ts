import type { Event } from "./+types/order-confirmed";

export const payload = ({ z }: Event.PayloadArgs) => z.object({ attempts: z.number() });

export const evolve = () => ({ status: "confirmed" as const });
