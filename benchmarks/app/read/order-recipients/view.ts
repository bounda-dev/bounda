import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  customerId: f.string().index().person(),
  shipTo: f.string().personal({ category: "delivery" }),
  status: f.string().index().notPersonal(),
  total: f.number(),
  lineCount: f.number(),
  placedAt: f.date(),
  changedAt: f.date(),
});
