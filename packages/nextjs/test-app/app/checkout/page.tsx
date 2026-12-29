import { connection } from "next/server";
import { CheckoutForm } from "./form";

export default async function CheckoutPage() {
  // Prerendered, the page would give every visitor the same key.
  await connection();
  return <CheckoutForm orderId={crypto.randomUUID()} idempotencyKey={crypto.randomUUID()} />;
}
