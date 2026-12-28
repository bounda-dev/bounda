import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  reason: f.string().notPersonal(),
  refund: f.number(),
  returnedAt: f.date(),
});
