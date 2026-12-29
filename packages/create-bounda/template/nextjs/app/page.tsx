import { bounda } from "@/lib/bounda";
import { OrderForm } from "./order-form";

export default async function Home({ searchParams }: PageProps<"/">) {
  const customerId = String((await searchParams).customer || "ada");
  const { orders, total } = await bounda.queries.listOrders({ customerId });
  return (
    <>
      <h1>Orders</h1>
      {/* One form for each customer, so what was typed for one never stays under another. */}
      <OrderForm key={customerId} customerId={customerId} />
      <h2>
        {customerId}: {orders.length} order(s), {total} in total
      </h2>
      <ul>
        {orders.map((order) => (
          <li key={order.orderId}>
            <code>{order.orderId}</code> — {order.total}
          </li>
        ))}
      </ul>
    </>
  );
}
