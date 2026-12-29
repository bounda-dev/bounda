import { placeOrder } from "./orders/actions";

export default function Home() {
  return (
    <form action={placeOrder}>
      <input name="product" aria-label="Product" />
      <button type="submit">Place order</button>
    </form>
  );
}
