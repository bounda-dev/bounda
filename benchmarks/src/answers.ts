import type { Step } from "./dataset.ts";

export const READ_MODELS = ["orderSummary", "orderRecipients", "salesByDay", "returns"] as const;

export type ReadModelName = (typeof READ_MODELS)[number];

// What each read model's check query answers once it holds the whole history.
export type Answers = Readonly<Record<ReadModelName, Readonly<Record<string, number | boolean>>>>;

export interface AnswersOfFunction {
  (history: Iterable<Step>): Answers;
}

// Worked out from the commands, so a rebuild that skipped or repeated an event does not count as
// a fast one.
export const answersOf: AnswersOfFunction = (history) => {
  const status = new Map<string, Step["command"]>();
  let sold = 0;
  let returned = 0;
  for (const step of history) {
    if (!("orderId" in step.payload) || step.command === "addOrderNote") continue;
    status.set(step.payload.orderId, step.command);
    if (step.command === "placeOrder") sold += step.payload.total;
    if (step.command === "returnOrder") returned += 1;
  }
  const orders = {
    rows: status.size,
    delivered: [...status.values()].filter((command) => command === "deliverOrder").length,
  };
  return {
    orderSummary: orders,
    orderRecipients: { ...orders, readable: true },
    salesByDay: { orders: status.size, sold },
    returns: { rows: returned },
  };
};
