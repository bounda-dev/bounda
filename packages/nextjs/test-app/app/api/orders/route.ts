import { bounda } from "@/lib/bounda";

export const POST = async (request: Request) => {
  const orderId = crypto.randomUUID();
  const { product } = (await request.json()) as { readonly product: string };
  await bounda.as("partner").commands.placeOrder({ orderId, product });
  return Response.json(await bounda.queries.orderDetails({ orderId }));
};
