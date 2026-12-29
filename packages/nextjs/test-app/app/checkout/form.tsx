"use client";

import { useActionState } from "react";
import { checkOut } from "./actions";

export interface CheckoutFormProps {
  readonly orderId: string;
  readonly idempotencyKey: string;
}

export const CheckoutForm = ({ orderId, idempotencyKey }: CheckoutFormProps) => {
  const [state, action, pending] = useActionState(checkOut, null);
  return (
    <form action={action}>
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <input name="product" aria-label="Product" />
      {state && <p role="alert">{state.errors.product?.[0] ?? state.message}</p>}
      <button type="submit" disabled={pending}>
        Check out
      </button>
    </form>
  );
};
