import { Suspense } from "react";
import { bounda } from "@/lib/bounda";
import { OrderForm } from "./order-form";

async function CustomerOrders({ searchParams }: Pick<PageProps<"/">, "searchParams">) {
  const customerId = String((await searchParams).customer || "ada");
  const { orders, total } = await bounda.queries.listOrders({ customerId });
  return (
    <>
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

// With `cacheComponents`, what reads the request or the data goes inside <Suspense>: Next.js
// prerenders the rest, sends it at once and streams this in. Outside one, the build fails.
export default function Home({ searchParams }: PageProps<"/">) {
  return (
    <>
      <h1>Orders</h1>
      <Suspense fallback={<p>Loading the orders…</p>}>
        <CustomerOrders searchParams={searchParams} />
      </Suspense>
    </>
  );
}
