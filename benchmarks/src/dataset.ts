// The history every measurement rebuilds from, as the commands that write it, one event each. The
// same number of events gives the same commands, whatever the machine.

export type Step =
  | {
      readonly command: "placeOrder";
      readonly payload: {
        readonly orderId: string;
        readonly customerId: string;
        readonly shipTo: string;
        readonly lines: readonly {
          readonly productId: string;
          readonly name: string;
          readonly quantity: number;
          readonly price: number;
        }[];
        readonly total: number;
      };
    }
  | {
      readonly command: "payOrder";
      readonly payload: {
        readonly orderId: string;
        readonly method: string;
        readonly reference: string;
      };
    }
  | {
      readonly command: "packOrder";
      readonly payload: {
        readonly orderId: string;
        readonly warehouse: string;
        readonly parcels: number;
      };
    }
  | {
      readonly command: "shipOrder";
      readonly payload: {
        readonly orderId: string;
        readonly carrier: string;
        readonly trackingCode: string;
      };
    }
  | {
      readonly command: "deliverOrder";
      readonly payload: {
        readonly orderId: string;
        readonly attempts: number;
        readonly leftAt: string;
      };
    }
  | {
      readonly command: "cancelOrder";
      readonly payload: { readonly orderId: string; readonly reason: string };
    }
  | {
      readonly command: "returnOrder";
      readonly payload: {
        readonly orderId: string;
        readonly reason: string;
        readonly refund: number;
      };
    }
  | {
      readonly command: "addOrderNote";
      readonly payload: { readonly orderId: string; readonly note: string };
    }
  | {
      readonly command: "receiveStock";
      readonly payload: {
        readonly productId: string;
        readonly supplier: string;
        readonly quantity: number;
      };
    }
  | {
      readonly command: "changePrice";
      readonly payload: {
        readonly productId: string;
        readonly price: number;
        readonly reason: string;
      };
    };

export interface StreamOfFunction {
  (step: Step): string;
}

export const streamOf: StreamOfFunction = ({ payload }) =>
  "orderId" in payload ? payload.orderId : payload.productId;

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
  (events: number): Generator<Step, void>;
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

  const life = (orderId: string): Step[] => {
    const lines = Array.from({ length: 1 + below(8) }, () => ({
      productId: product(),
      name: text(5),
      quantity: 1 + below(3),
      price: 100 + below(20_000),
    }));
    const total = lines.reduce((sum, { quantity, price }) => sum + quantity * price, 0);
    const placed: Step = {
      command: "placeOrder",
      payload: {
        orderId,
        customerId: `customer-${below(customers)}`,
        shipTo: `${1 + below(200)} ${text(3)}, ${below(100_000)}`,
        lines,
        total,
      },
    };
    const paid: Step = {
      command: "payOrder",
      payload: { orderId, method: pick(["card", "transfer", "wallet"]), reference: code(24) },
    };
    const notes = Array.from(
      { length: Math.floor(random() ** 6 * 12) },
      (): Step => ({ command: "addOrderNote", payload: { orderId, note: text(20 + below(60)) } }),
    );
    if (random() < 0.1) {
      const cancelled: Step = { command: "cancelOrder", payload: { orderId, reason: text(6) } };
      return [placed, ...notes, cancelled];
    }
    const returned: Step[] =
      random() < 0.08
        ? [{ command: "returnOrder", payload: { orderId, reason: text(8), refund: total } }]
        : [];
    return [
      placed,
      paid,
      ...notes,
      { command: "packOrder", payload: { orderId, warehouse: code(4), parcels: 1 + below(3) } },
      {
        command: "shipOrder",
        payload: { orderId, carrier: pick(["north", "south"]), trackingCode: code(20) },
      },
      { command: "deliverOrder", payload: { orderId, attempts: 1 + below(3), leftAt: text(4) } },
      ...returned,
    ];
  };

  const open: Step[][] = [];
  let orders = 0;
  for (let written = 0; written < events; written += 1) {
    if (random() < PRODUCT_SHARE) {
      yield random() < 0.7
        ? {
            command: "receiveStock",
            payload: { productId: product(), supplier: code(12), quantity: 1 + below(500) },
          }
        : {
            command: "changePrice",
            payload: { productId: product(), price: 100 + below(20_000), reason: text(6) },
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
    yield order.shift() as Step;
  }
};
