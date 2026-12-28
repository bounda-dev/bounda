import type { Event } from "./+types/order-note-added";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ note: notPersonal(z.string()) });

export const evolve = () => ({});
