import type { Command } from "./+types/place-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()), product: notPersonal(z.string().min(1)) });

export const handler = ({ command, events }: Command.HandlerArgs) => [
  events.orderPlaced({ product: command.payload.product }),
];
