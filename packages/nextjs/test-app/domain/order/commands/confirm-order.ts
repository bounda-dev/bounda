import type { Command } from "./+types/confirm-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()) });

export const handler = ({ state, events }: Command.HandlerArgs) =>
  state.status === "placed" ? [events.orderConfirmed({ attempts: 1 })] : [];
