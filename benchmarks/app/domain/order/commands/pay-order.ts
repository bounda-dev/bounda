import type { Command } from "./+types/pay-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    method: notPersonal(z.string()),
    reference: notPersonal(z.string()),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderPaid(recorded)];
};
