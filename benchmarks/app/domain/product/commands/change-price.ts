import type { Command } from "./+types/change-price";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ productId: notPersonal(z.string()), price: z.int(), reason: notPersonal(z.string()) });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { productId: _, ...recorded } = command.payload;
  return [events.priceChanged(recorded)];
};
