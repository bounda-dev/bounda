"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";

// Anyone can call an action, not only this app's form: once people sign in, check here that
// whoever calls it may.
export const placeOrder = async (_state: Failure | null, form: FormData): Promise<Failure> => {
  const customerId = String(form.get("customerId") ?? "");
  try {
    await bounda.commands.placeOrder({
      orderId: crypto.randomUUID(),
      customerId,
      total: Number(form.get("total")),
    });
  } catch (error) {
    return failure(error);
  }
  redirect(`/?customer=${encodeURIComponent(customerId)}`);
};
