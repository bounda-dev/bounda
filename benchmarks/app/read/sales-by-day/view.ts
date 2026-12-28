import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  day: f.string().primaryKey().notPersonal(),
  orders: f.number(),
  sold: f.number(),
});

// A count of orders and a sum: nobody's.
export const holdsPersonalData = false;
