import { bounda } from "@/lib/bounda";

export default async function OrderPage({ params }: PageProps<"/orders/[orderId]">) {
  const order = await bounda.queries.orderDetails({ orderId: (await params).orderId });
  return <p>{order === null ? "no order" : `${order.product} for ${order.placedBy}`}</p>;
}
