import type { Command } from "./+types/place-order";

export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    customerId: person(z.string()),
    shipTo: personal(z.string(), { category: "delivery" }),
    lines: notPersonal(
      z.array(
        z.object({ productId: z.string(), name: z.string(), quantity: z.int(), price: z.int() }),
      ),
    ),
    total: z.int(),
  });

export const handler = ({ command, events }: Command.HandlerArgs) => {
  const { orderId: _, ...order } = command.payload;
  return [events.orderPlaced(order)];
};
