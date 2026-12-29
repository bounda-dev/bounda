import { bounda } from "@/lib/bounda";
import { OrderForm } from "./order-form";

export default async function Home({ searchParams }: PageProps<"/">) {
  const customerId = String((await searchParams).customer || "ada");
  const { orders, total } = await bounda.queries.listOrders({ customerId });
  return (
    <>
      <h1>Orders</h1>
      <OrderForm customerId={customerId} />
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
