"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";

export const checkOut = async (_state: Failure | null, form: FormData): Promise<Failure> => {
  const orderId = String(form.get("orderId"));
  try {
    await bounda.commands.placeOrder(
      { orderId, product: String(form.get("product")) },
      { idempotencyKey: String(form.get("idempotencyKey") ?? "") },
    );
    redirect(`/orders/${orderId}`);
  } catch (error) {
    return failure(error);
  }
};
