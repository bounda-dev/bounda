"use client";

import { useActionState } from "react";
import { placeOrder } from "./actions";

export function OrderForm({ customerId }: { readonly customerId: string }) {
  const [state, action, pending] = useActionState(placeOrder, null);
  const errors = Object.entries(state?.errors ?? {});
  return (
    <form action={action}>
      <label>
        Customer
        <input name="customerId" defaultValue={state?.customerId ?? customerId} required />
      </label>
      <label>
        Total
        <input
          name="total"
          type="number"
          min="0.01"
          step="0.01"
          defaultValue={state?.total ?? "42"}
          required
        />
      </label>
      <button type="submit" disabled={pending}>
        {pending ? "Placing…" : "Place order"}
      </button>
      {state && (
        <p className="error" role="alert">
          {errors.map(([field, messages]) => `${field}: ${messages?.join(", ")}`).join("; ") ||
            state.message}
        </p>
      )}
    </form>
  );
}
