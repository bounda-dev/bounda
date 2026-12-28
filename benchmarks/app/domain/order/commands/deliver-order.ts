import type { Command } from "./+types/deliver-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    attempts: z.int(),
    leftAt: notPersonal(z.string()),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderDelivered(recorded)];
};
