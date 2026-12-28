import type { Command } from "./+types/add-order-note";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.string()), note: notPersonal(z.string()) });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...recorded } = command.payload;
  return [events.orderNoteAdded(recorded)];
};
