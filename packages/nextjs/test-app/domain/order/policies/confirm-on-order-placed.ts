import type { Policy } from "./+types/confirm-on-order-placed";

export const handler = async ({ event, commands }: Policy.HandlerArgs) => {
  await commands.confirmOrder({ orderId: event.aggregateId }, { delay: "5s" });
};
