import type { PlannedEvent } from "./dataset.ts";

export const READ_MODELS = ["orderSummary", "orderRecipients", "salesByDay", "returns"] as const;

export type ReadModelName = (typeof READ_MODELS)[number];

// What each read model's check query answers once it holds the whole history.
export type Answers = Readonly<Record<ReadModelName, Readonly<Record<string, number | boolean>>>>;

export interface AnswersOfFunction {
  (history: Iterable<PlannedEvent>): Answers;
}

// Worked out from what was to be written, so a rebuild that skipped or repeated an event does not count as
// a fast one.
export const answersOf: AnswersOfFunction = (history) => {
  const last = new Map<string, PlannedEvent["type"]>();
  let sold = 0;
  let returned = 0;
  for (const event of history) {
    if (event.aggregateType !== "order" || event.type === "OrderNoteAdded") continue;
    last.set(event.aggregateId, event.type);
    if (event.type === "OrderPlaced") sold += event.payload.total;
    if (event.type === "OrderReturned") returned += 1;
  }
  const orders = {
    rows: last.size,
    delivered: [...last.values()].filter((type) => type === "OrderDelivered").length,
  };
  return {
    orderSummary: orders,
    orderRecipients: { ...orders, readable: true },
    salesByDay: { orders: last.size, sold },
    returns: { rows: returned },
  };
};
