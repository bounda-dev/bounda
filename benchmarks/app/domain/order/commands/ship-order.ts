import type { Command } from "./+types/ship-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    carrier: notPersonal(z.string()),
    trackingCode: notPersonal(z.string()),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderShipped(recorded)];
};
