import type { Command } from "./+types/cancel-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.string()), reason: z.enum(["customer", "unpaid"]) });

export const rejections = ({ state }: Command.RejectionsArgs) => ({
  NotOpen: `Only a placed order can be cancelled; this one is ${state.status ?? "new"}`,
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.status === "cancelled") return [];
  if (state.status !== "placed") return reject("NotOpen");
  return [events.orderCancelled({ reason: command.payload.reason })];
};
