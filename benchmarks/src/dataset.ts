// The history every measurement rebuilds from. The same number of events gives the same ones,
// whatever the machine.

export interface OrderPlaced {
  readonly customerId: string;
  readonly shipTo: string;
  readonly lines: {
    readonly productId: string;
    readonly name: string;
    readonly quantity: number;
    readonly price: number;
  }[];
  readonly total: number;
}

interface OrderPayloads {
  readonly OrderPlaced: OrderPlaced;
  readonly OrderPaid: { readonly method: string; readonly reference: string };
  readonly OrderPacked: { readonly warehouse: string; readonly parcels: number };
  readonly OrderShipped: { readonly carrier: string; readonly trackingCode: string };
  readonly OrderDelivered: { readonly attempts: number; readonly leftAt: string };
  readonly OrderCancelled: { readonly reason: string };
  readonly OrderReturned: { readonly reason: string; readonly refund: number };
  readonly OrderNoteAdded: { readonly note: string };
}

interface ProductPayloads {
  readonly StockReceived: { readonly supplier: string; readonly quantity: number };
  readonly PriceChanged: { readonly price: number; readonly reason: string };
}

type EventsOf<AggregateType extends string, Payloads> = {
  readonly [Type in keyof Payloads]: {
    readonly aggregateType: AggregateType;
    readonly aggregateId: string;
    readonly type: Type;
    readonly payload: Payloads[Type];
  };
}[keyof Payloads];

type OrderEvent = EventsOf<"order", OrderPayloads>;

export type PlannedEvent = OrderEvent | EventsOf<"product", ProductPayloads>;

// Orders under way at once: the events of one order lie this far apart in the global stream, as
// they do in a shop, so a batch seldom holds two of them.
const OPEN_ORDERS = 2_000;
const PRODUCT_SHARE = 0.2;
const EVENTS_PER_CUSTOMER = 20;
const EVENTS_PER_PRODUCT = 50;

interface Random {
  // In [0, 1).
  (): number;
}

// Mulberry32: a few lines, and the same sequence on every machine.
const randomFrom = (seed: number): Random => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const WORDS =
  "please leave the parcel with a neighbour if nobody answers the door and call before noon because the bell does not work since last week".split(
    " ",
  );

export interface PlanHistoryFunction {
  (events: number): Generator<PlannedEvent, void>;
}

export const planHistory: PlanHistoryFunction = function* (events) {
  const random = randomFrom(events);
  const below = (limit: number): number => Math.floor(random() * limit);
  const pick = <T>(choices: readonly T[]): T => choices[below(choices.length)] as T;
  const text = (words: number): string =>
    Array.from({ length: words }, () => pick(WORDS)).join(" ");
  const code = (length: number): string =>
    Array.from({ length }, () => below(36).toString(36)).join("");
  const customers = Math.max(1, Math.floor(events / EVENTS_PER_CUSTOMER));
  const products = Math.max(1, Math.floor(events / EVENTS_PER_PRODUCT));
  // Squared, so a few products hold long streams and most hold short ones.
  const product = (): string => `product-${Math.floor(random() ** 2 * products)}`;

  const life = (aggregateId: string): OrderEvent[] => {
    const order = { aggregateType: "order", aggregateId } as const;
    const lines = Array.from({ length: 1 + below(8) }, () => ({
      productId: product(),
      name: text(5),
      quantity: 1 + below(3),
      price: 100 + below(20_000),
    }));
    const total = lines.reduce((sum, { quantity, price }) => sum + quantity * price, 0);
    const placed: OrderEvent = {
      ...order,
      type: "OrderPlaced",
      payload: {
        customerId: `customer-${below(customers)}`,
        shipTo: `${1 + below(200)} ${text(3)}, ${below(100_000)}`,
        lines,
        total,
      },
    };
    const notes = Array.from(
      { length: Math.floor(random() ** 6 * 12) },
      (): OrderEvent => ({
        ...order,
        type: "OrderNoteAdded",
        payload: { note: text(20 + below(60)) },
      }),
    );
    if (random() < 0.1) {
      return [placed, ...notes, { ...order, type: "OrderCancelled", payload: { reason: text(6) } }];
    }
    const delivered: OrderEvent[] = [
      placed,
      {
        ...order,
        type: "OrderPaid",
        payload: { method: pick(["card", "transfer", "wallet"]), reference: code(24) },
      },
      ...notes,
      { ...order, type: "OrderPacked", payload: { warehouse: code(4), parcels: 1 + below(3) } },
      {
        ...order,
        type: "OrderShipped",
        payload: { carrier: pick(["north", "south"]), trackingCode: code(20) },
      },
      { ...order, type: "OrderDelivered", payload: { attempts: 1 + below(3), leftAt: text(4) } },
    ];
    return random() < 0.08
      ? [
          ...delivered,
          { ...order, type: "OrderReturned", payload: { reason: text(8), refund: total } },
        ]
      : delivered;
  };

  const open: OrderEvent[][] = [];
  let orders = 0;
  for (let written = 0; written < events; written += 1) {
    if (random() < PRODUCT_SHARE) {
      const of = { aggregateType: "product", aggregateId: product() } as const;
      yield random() < 0.7
        ? {
            ...of,
            type: "StockReceived",
            payload: { supplier: code(12), quantity: 1 + below(500) },
          }
        : {
            ...of,
            type: "PriceChanged",
            payload: { price: 100 + below(20_000), reason: text(6) },
          };
      continue;
    }
    const slot = below(OPEN_ORDERS);
    let order = open[slot];
    if (order === undefined || order.length === 0) {
      orders += 1;
      order = life(`order-${orders}`);
      open[slot] = order;
    }
    yield order.shift() as OrderEvent;
  }
};
