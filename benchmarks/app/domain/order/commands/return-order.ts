import type { Command } from "./+types/return-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.string()), reason: notPersonal(z.string()), refund: z.int() });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderReturned(recorded)];
};
