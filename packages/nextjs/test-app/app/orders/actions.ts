"use server";

import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";

export const placeOrder = async (form: FormData) => {
  const orderId = crypto.randomUUID();
  await bounda.commands.placeOrder({ orderId, product: String(form.get("product")) });
  redirect(`/orders/${orderId}`);
};
