import type { Policy } from "./+types/archive-on-order-created";

export const handler = async ({ event, mailer }: Policy.HandlerArgs) => {
  await mailer.send(event.payload.customerId, `order ${event.aggregateId} archived`);
};
