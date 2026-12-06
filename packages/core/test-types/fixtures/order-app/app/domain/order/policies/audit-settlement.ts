import type { Policy } from "./+types/audit-settlement";

export const on = ["OrderPaid", "OrderCancelled"] as const;

export const handler = async ({ event, mailer }: Policy.HandlerArgs) => {
  const settled = event.type === "OrderPaid" ? `paid by ${event.payload.method}` : "cancelled";
  await mailer.send(event.aggregateId, `order ${settled}`);
};
