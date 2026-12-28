import type { Event } from "./+types/order-placed";

export const payload = ({ z, person, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    shipTo: personal(z.string(), { category: "delivery" }),
    lines: notPersonal(
      z.array(
        z.object({ productId: z.string(), name: z.string(), quantity: z.int(), price: z.int() }),
      ),
    ),
    total: z.int(),
  });

export const begin = () => ({ status: "placed" });
