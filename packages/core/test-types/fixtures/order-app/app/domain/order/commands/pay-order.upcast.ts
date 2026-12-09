import type { Command } from "./+types/pay-order";

interface PayloadV1 {
  readonly method: "card" | "transfer";
  readonly paymentReference: string;
}

export const formerly = ["SettleOrder"];

export const upcasts = [
  (payload: PayloadV1, context) => ({
    orderId: context.aggregateId,
    method: payload.method,
    reference: payload.paymentReference,
  }),
] satisfies Command.Upcasts;
