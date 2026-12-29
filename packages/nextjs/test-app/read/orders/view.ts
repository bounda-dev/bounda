import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  product: f.string().notPersonal(),
  placedBy: f.string().notPersonal(),
});
