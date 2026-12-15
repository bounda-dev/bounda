import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import type { Table } from "../adapter/storage/table.ts";
import { pendingEvent } from "../adapter/testing/fixtures.ts";
import type { RuntimeConfig } from "../config/types.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { ConfigurationError, SchemaAheadError, ValidationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { createSequentialIdGenerator } from "../contracts/ids.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../modules/view.ts";
import { stamped } from "../testing/stamped.ts";
import { type BoundaApp, createApp } from "./app.ts";
import { PROCESS_EVENTS } from "./process/lifecycle.ts";
import { rebuildReadModel } from "./read-model/rebuild.ts";
import { createRecordingLogger, ledgerFor } from "./test-support.ts";

interface OrderState {
  readonly status: string;
  readonly note: string | null;
}

interface OrderRow {
  readonly orderId: string;
  readonly status: string;
}

interface HandlerArgs {
  readonly event: StoredEvent;
  readonly state: OrderState;
  readonly command: { readonly aggregateId: string; readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

const START = new Date("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;

const ran: string[] = [];
let failing = false;

const policy = (name: string, on?: string) => ({
  module: {
    ...(on === undefined ? {} : { on }),
    delay: "1h",
    handler: ({ event }: HandlerArgs) => {
      ran.push(`${name}:${event.type}`);
    },
  },
});

const status =
  (value: string) =>
  async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
    await table.upsert({ orderId: event.aggregateId, status: value });
  };

const orderEvents = {
  orderPlaced: {
    begin: () => ({ status: "placed" }),
  },
  orderPaid: {
    evolve: ({ state }: HandlerArgs) => ({ ...state, status: "paid" }),
  },
};

const orderCommands = {
  placeOrder: {
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({ orderId: notPersonal(z.string()) }),
      handler: ({ events }: HandlerArgs) => [events.orderPlaced?.()],
    },
  },
  payOrder: {
    module: {
      payload: ({ z, notPersonal }: CommandPayloadArgs) =>
        z.object({ orderId: notPersonal(z.string()) }),
      handler: ({ events, state }: HandlerArgs) => {
        if (state.status !== "placed") throw new ValidationError(`order is ${state.status}`, []);
        return [events.orderPaid?.()];
      },
    },
  },
};

const fulfilment = (paymentHandlers: Record<string, unknown>) => ({
  module: {
    config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
      startedBy: [events.order?.OrderPlaced],
      timeout: "30d",
    }),
  },
  handlers: {
    order: {
      orderPlaced: { handler: ({ state }: HandlerArgs) => state },
      orderPaid: { handler: ({ state }: HandlerArgs) => state },
    },
    payment: paymentHandlers,
  },
});

const payment = (events: Record<string, unknown>, retired?: Record<string, unknown>) => ({
  events,
  ...(retired === undefined ? {} : { retired }),
  commands: {
    capturePayment: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ paymentId: notPersonal(z.string()), orderId: notPersonal(z.string()) }),
        handler: ({ events: built, command }: HandlerArgs) => [
          built.paymentCaptured?.({ orderId: command.payload.orderId }),
        ],
      },
    },
  },
  policies: {},
  processes: {},
});

const paymentCaptured = {
  payload: ({ z, notPersonal }: EventPayloadArgs) => z.object({ orderId: notPersonal(z.string()) }),
  evolve: ({ state }: HandlerArgs) => state,
};

const orders = (projections: Record<string, unknown>) => ({
  view: {
    fields: ({ f }: FieldsArgs) => ({
      orderId: f.string().primaryKey().notPersonal(),
      status: f.string().notPersonal(),
    }),
  },
  projections: { order: projections },
  queries: {},
});

// The app before: an order is noted, its note projected and reminded of an hour later, and a
// payment captured moves its fulfilment along, which fails while `failing`.
const before = stamped({
  aggregates: {
    order: {
      state: { initialState: { status: "new", note: null } },
      events: {
        ...orderEvents,
        orderNoted: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ note: notPersonal(z.string()) }),
          evolve: ({ state, event }: HandlerArgs) => ({
            ...state,
            note: (event.payload as { note: string }).note,
          }),
        },
      },
      commands: {
        ...orderCommands,
        noteOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()), note: notPersonal(z.string()) }),
            handler: ({ events, command }: HandlerArgs) => [
              events.orderNoted?.({ note: command.payload.note }),
            ],
          },
        },
      },
      policies: {
        remindOnOrderNoted: policy("remind"),
        chaseOrder: policy("chase", "OrderPlaced"),
        thankOrder: policy("thank", "OrderPlaced"),
      },
      processes: {
        fulfilment: fulfilment({
          paymentCaptured: {
            handler: ({ state }: HandlerArgs) => {
              if (failing) throw new ValidationError("the warehouse refuses", []);
              return state;
            },
          },
        }),
      },
    },
    payment: payment({ paymentCaptured }),
  },
  readModels: {
    orders: orders({
      orderPlaced: { project: status("placed") },
      orderNoted: { project: status("noted") },
    }),
  },
} as unknown as Registry);

// The app once `OrderNoted` and `PaymentCaptured` are retired: what reacted to them no longer does,
// `thankOrder` now waits for a payment instead, and `chaseOrder` is unchanged.
const retired = stamped({
  aggregates: {
    order: {
      state: { initialState: { status: "new", note: null } },
      events: orderEvents,
      retired: { orderNoted: { retired: true } },
      commands: orderCommands,
      policies: {
        remindOnOrderNoted: policy("remind", "OrderPaid"),
        chaseOrder: policy("chase", "OrderPlaced"),
        thankOrder: policy("thank", "OrderPaid"),
      },
      processes: { fulfilment: fulfilment({}) },
    },
    payment: payment({}, { paymentCaptured: { retired: true } }),
  },
  readModels: { orders: orders({ orderPlaced: { project: status("placed") } }) },
} as unknown as Registry);

// The app once their modules are deleted without retiring them.
const dropped = stamped({
  ...retired,
  aggregates: {
    order: { ...retired.aggregates.order, retired: undefined },
    payment: payment({}),
  },
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
  failing = false;
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

const configOf = (adapter: Adapter) => ({
  storage: adapter,
  runtime: {
    policies: { retry: { strategy: "none" } },
    processes: { retry: { strategy: "none" } },
    personalData: { forgetLedger: { store: ledgerFor(adapter) } },
  } satisfies RuntimeConfig,
});

const start = async (adapter: Adapter, registry: Registry, at = START) => {
  starts += 1;
  const { logger, entries } = createRecordingLogger("omit");
  const app = await createApp<Registry>({
    registry,
    config: configOf(adapter),
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(at),
    logger,
  });
  stops.push(() => app.stop());
  return { app, entries };
};

const command = (app: BoundaApp<Registry>, type: string, payload: object) =>
  (app.commands as Record<string, (payload: object) => Promise<unknown>>)[type]?.(payload);

// What the app before wrote and left: `o-1` placed and noted, its fulfilment failed on its
// payment; the reminder and the two delayed policies on it due an hour later. `paid` pays the
// order too, which its fulfilment parks behind the failure.
const written = async ({ paid = false } = {}) => {
  const adapter = memory();
  const { app } = await start(adapter, before);
  await command(app, "placeOrder", { orderId: "o-1" });
  await command(app, "noteOrder", { orderId: "o-1", note: "ring twice" });
  await app.runUntilIdle();
  failing = true;
  await command(app, "capturePayment", { paymentId: "p-1", orderId: "o-1" });
  await app.runUntilIdle();
  failing = false;
  if (paid) {
    await command(app, "payOrder", { orderId: "o-1" });
    await app.runUntilIdle();
  }
  await app.stop();
  return adapter;
};

const rowsOf = async (adapter: Adapter): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: { orderId: fieldBuilder.string().primaryKey(), status: fieldBuilder.string() },
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

const fulfilmentOf = async (adapter: Adapter, orderId: string): Promise<readonly string[]> =>
  (
    await (
      await adapter.createStorage()
    ).eventStore.load({
      aggregateType: "process:order.fulfilment",
      aggregateId: orderId,
    })
  ).events.map((event) => event.type);

describe("an app whose store holds events of a type no module names", () => {
  it("refuses to start, naming each and how to retire it, and starts once they are retired", async () => {
    const adapter = await written();
    const refused = start(adapter, dropped);
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(start(adapter, dropped)).rejects.toThrow(
      [
        "The store holds events this code does not account for:",
        '- order.OrderNoted: no module of the aggregate "order" names it. Retire it: add order-noted.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "OrderNoted" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into',
        '- payment.PaymentCaptured: no module of the aggregate "payment" names it. Retire it: add payment-captured.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "PaymentCaptured" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into',
      ].join("\n"),
    );
    await expect(start(adapter, retired)).resolves.toBeDefined();
  });

  it("refuses to restart an instance of older code once newer code wrote a type it has no module for, which it met running as newer code's", async () => {
    const adapter = memory();
    const { app: older } = await start(adapter, dropped);
    await command(older, "placeOrder", { orderId: "o-1" });
    const { app: newer } = await start(adapter, before);
    await command(newer, "noteOrder", { orderId: "o-1", note: "ring twice" });
    await expect(command(older, "payOrder", { orderId: "o-1" })).rejects.toThrow(SchemaAheadError);
    await older.stop();
    await expect(start(adapter, dropped)).rejects.toThrow(
      'order.OrderNoted: no module of the aggregate "order" names it',
    );
  });

  it("refuses a rebuild of a read model just as it refuses the start", async () => {
    const adapter = await written();
    const rebuild = (registry: Registry) =>
      rebuildReadModel({ registry, config: configOf(adapter), name: "orders" });
    await expect(rebuild(dropped)).rejects.toThrow(
      'order.OrderNoted: no module of the aggregate "order" names it',
    );
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", status: "noted" }]);
    await rebuild(retired);
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", status: "placed" }]);
  });
});

describe("an app whose store holds events of a retired type no start recorded marks for", () => {
  it("refuses a rebuild of a read model just as it refuses the start, until a start with its module", async () => {
    const adapter = memory();
    await (await adapter.createStorage()).eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({ aggregateType: "order", aggregateId: "o-1", version: 1, payload: {} }),
        pendingEvent({
          aggregateType: "order",
          aggregateId: "o-1",
          version: 2,
          type: "OrderNoted",
          payload: { note: "ring twice" },
        }),
      ],
    });
    const rebuild = () =>
      rebuildReadModel({ registry: retired, config: configOf(adapter), name: "orders" });
    const refusal =
      "order.OrderNoted is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it";
    await expect(rebuild()).rejects.toThrow(refusal);
    await expect(start(adapter, retired)).rejects.toThrow(refusal);
    await (await start(adapter, before)).app.stop();
    await rebuild();
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", status: "placed" }]);
  });
});

describe("an app with retired event types", () => {
  it("folds a stream past its retired events", async () => {
    const adapter = await written();
    const { app } = await start(adapter, retired);
    expect(await command(app, "payOrder", { orderId: "o-1" })).toMatchObject({ version: 3 });
  });

  it("drops a delayed policy run whose policy no longer handles its event's type, retired or not, settling it with a warning", async () => {
    const adapter = await written();
    const { app, entries } = await start(adapter, retired, new Date(START.getTime() + 2 * HOUR));
    await app.runUntilIdle();
    expect(ran).toEqual(["chase:OrderPlaced"]);
    expect(
      entries
        .filter(({ message }) => message.startsWith("delayed policy run dropped"))
        .map(({ fields }) => [fields?.policy, fields?.eventType]),
    ).toEqual(
      expect.arrayContaining([
        ["order.remindOnOrderNoted", "order.OrderNoted"],
        ["order.thankOrder", "order.OrderPlaced"],
      ]),
    );
    expect(await app.deadLetters.count({ kind: "policy" })).toBe(0);
    await app.runUntilIdle();
    expect(ran).toEqual(["chase:OrderPlaced"]);
  });

  it("retries a process that failed on an event of another aggregate whose type it retired, letting the event through", async () => {
    const adapter = await written();
    const { app } = await start(adapter, retired);
    const [letter] = await app.deadLetters.list({ kind: "process" });
    expect(letter).toMatchObject({
      handler: "order.fulfilment",
      eventType: "PaymentCaptured",
      aggregateType: "payment",
      instanceId: "o-1",
      status: "failed",
    });
    expect(await app.deadLetters.retry(letter?.id ?? "")).toMatchObject({
      status: "retried",
      parked: 0,
    });
    expect(await fulfilmentOf(adapter, "o-1")).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.resumed,
    ]);
  });

  it("counts the events parked behind such a process's failure, and drains them on its retry", async () => {
    const adapter = await written({ paid: true });
    const { app } = await start(adapter, retired);
    const [letter] = await app.deadLetters.list({ kind: "process" });
    expect(letter?.parked).toBe(1);
    expect(await app.deadLetters.retry(letter?.id ?? "")).toMatchObject({
      status: "retried",
      parked: 0,
    });
    expect(await fulfilmentOf(adapter, "o-1")).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.resumed,
    ]);
  });

  it("abandons such a process when its letter is discarded", async () => {
    const adapter = await written();
    const { app } = await start(adapter, retired);
    const [letter] = await app.deadLetters.list({ kind: "process" });
    await app.deadLetters.discard(letter?.id ?? "");
    expect(await fulfilmentOf(adapter, "o-1")).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.abandoned,
    ]);
  });
});
