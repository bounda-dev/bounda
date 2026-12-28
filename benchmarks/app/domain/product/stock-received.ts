import type { Event } from "./+types/stock-received";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ supplier: notPersonal(z.string()), quantity: z.int() });

export const evolve = ({ state, event }: Event.EvolveArgs) => ({
  stock: state.stock + event.payload.quantity,
});
