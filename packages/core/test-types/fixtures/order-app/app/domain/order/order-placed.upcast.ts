import type { Event } from "./+types/order-placed";

interface LineV1 {
  readonly sku: string;
  readonly quantity: number;
  readonly price: number;
}

interface PayloadV0 {
  readonly lines: readonly LineV1[];
}

interface PayloadV1 {
  readonly customerId: string;
  readonly lines: readonly LineV1[];
}

export const formerly = ["OrderCreated"];

export const merged = ["OrderSubmitted"];

export const upcasts = [
  (payload: PayloadV0, context) => ({ customerId: context.aggregateId, lines: payload.lines }),
  (payload: PayloadV1) => ({
    customerId: payload.customerId,
    lines: payload.lines.map(({ sku, quantity, price }) => ({ sku, quantity, unitPrice: price })),
  }),
] satisfies Event.Upcasts;
