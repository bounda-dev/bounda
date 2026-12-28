import type { Command } from "./+types/pack-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    warehouse: notPersonal(z.string()),
    parcels: z.int(),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderPacked(recorded)];
};
