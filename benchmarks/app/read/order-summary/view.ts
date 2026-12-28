import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  status: f.string().index().notPersonal(),
  total: f.number(),
  lineCount: f.number(),
  placedAt: f.date(),
  changedAt: f.date(),
});

// Without whose the order is: `orderRecipients` is this read model with the customer's address.
export const holdsPersonalData = false;
