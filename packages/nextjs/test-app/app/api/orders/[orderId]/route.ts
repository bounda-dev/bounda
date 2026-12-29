import { failure } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";

export const PUT = async (
  request: Request,
  { params }: { readonly params: Promise<{ readonly orderId: string }> },
) => {
  const { orderId } = await params;
  const { product } = (await request.json()) as { readonly product: string };
  try {
    await bounda.as("partner").commands.placeOrder({ orderId, product });
  } catch (error) {
    return Response.json(failure(error), { status: 422 });
  }
  return new Response(null, { status: 204 });
};
