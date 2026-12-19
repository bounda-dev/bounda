import type { Command } from "./+types/place-order";

export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.string()),
    customerId: person(z.string()),
    total: z.number().positive(),
    note: personal(z.string()),
  });

export const rejections = () => ({ AlreadyPlaced: "This order was already placed" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.status !== undefined) return reject("AlreadyPlaced");
  const { customerId, total, note } = command.payload;
  return [events.orderPlaced({ customerId, total, note })];
};
