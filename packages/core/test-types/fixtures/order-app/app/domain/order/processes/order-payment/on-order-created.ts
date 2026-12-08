import type { Process } from "./+types/on-order-created";

export const handler = ({ event }: Process.HandlerArgs) => ({
  customerId: event.payload.customerId,
});
