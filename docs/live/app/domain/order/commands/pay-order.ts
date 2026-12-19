import type { Command } from "./+types/pay-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.string()) });

export const rejections = ({ state }: Command.RejectionsArgs) => ({
  NotOpen: `Only a placed order can be paid; this one is ${state.status ?? "new"}`,
});

export const handler = ({ state, events, reject }: Command.HandlerArgs) => {
  if (state.status !== "placed") return reject("NotOpen");
  return [events.orderPaid()];
};
