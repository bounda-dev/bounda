import type { Command } from "./+types/receive-stock";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    productId: notPersonal(z.string()),
    supplier: notPersonal(z.string()),
    quantity: z.int(),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { productId: _, ...recorded } = command.payload;
  return [events.stockReceived(recorded)];
};
