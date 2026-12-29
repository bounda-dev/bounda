"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";

// React empties a form once its action ends, so a refused order goes back to it with what was typed.
export interface RefusedOrder extends Failure {
  readonly customerId: string;
  readonly total: string;
}

// Anyone can call an action, not only this app's form: once people sign in, check here that
// whoever calls it may.
export const placeOrder = async (
  _state: RefusedOrder | null,
  form: FormData,
): Promise<RefusedOrder> => {
  const customerId = String(form.get("customerId") ?? "");
  const total = String(form.get("total") ?? "");
  try {
    await bounda.commands.placeOrder({
      orderId: crypto.randomUUID(),
      customerId,
      total: Number(total),
    });
  } catch (error) {
    return { ...failure(error), customerId, total };
  }
  redirect(`/?customer=${encodeURIComponent(customerId)}`);
};
