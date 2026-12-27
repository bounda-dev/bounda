/// <reference lib="esnext.disposable" />
import {
  type CommandPayloadArgs,
  type CreateArgs,
  DomainError,
  type EventPayloadArgs,
  type FieldsArgs,
  type Instant,
  type PayloadArgs,
  type ProcessAfterFunction,
  type ProcessStateArgs,
  type Registry,
  type RejectFunction,
  type Rejection,
  type Table,
  ValidationError,
} from "@bounda-dev/core";

interface OrderState {
  readonly status: "new" | "placed" | "paid" | "archived";
}

interface OrderRow {
  readonly orderId: string;
  readonly status: string;
  readonly total: number;
  readonly note?: string;
}

interface CustomerRow {
  readonly customer: string;
  readonly lastOrderId: string;
}

type Events = Record<string, (payload?: unknown) => unknown>;

/**
 * Outages the tests switch on and off. While `archive` is down, the policy refuses an order whose
 * id starts with "fail" as invalid, which dead-letters it at once; while `projection` is down, the
 * read model fails to project a placed order.
 */
export const outage = { archive: true, projection: false };

/**
 * A small order app: place, pay and archive, a remark no read model projects, a note whose
 * handler lets another app's rejection through, a policy that archives paid orders, fails for an order whose id starts with "fail"
 * while the archive is down and times out for one whose id starts with "flaky", which it retries,
 * and a read model with one query.
 */
export const registry = {
  aggregates: {
    order: {
      state: { initialState: { status: "new" } satisfies OrderState },
      events: {
        orderPlaced: {
          payload: ({ z, personal, person }: EventPayloadArgs) =>
            z.object({
              total: z.number(),
              customer: person(z.string()),
              note: personal(z.string()).optional(),
            }),
          evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "placed" as const }),
        },
        orderPaid: {
          evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "paid" as const }),
        },
        orderArchived: {
          evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "archived" as const }),
        },
        orderRemarked: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ remark: notPersonal(z.string()) }),
          evolve: ({ state }: { state: OrderState }) => state,
        },
      },
      commands: {
        placeOrder: {
          module: {
            payload: ({ z, person, notPersonal }: EventPayloadArgs) =>
              z.object({
                orderId: notPersonal(z.string()),
                total: z.number(),
                customer: person(z.string()),
                note: notPersonal(z.string().optional()),
              }),
            rejections: () => ({ AlreadyPlaced: "Order already placed" }),
            handler: ({
              command,
              state,
              events,
              reject,
            }: {
              command: { payload: { total: number; customer: string; note?: string } };
              state: OrderState;
              events: Events;
              reject: RejectFunction<"AlreadyPlaced">;
            }) => {
              if (state.status !== "new") return reject("AlreadyPlaced");
              const { total, customer, note } = command.payload;
              return [
                events.orderPlaced?.({ total, customer, ...(note === undefined ? {} : { note }) }),
              ];
            },
          },
        },
        payOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            rejections: () => ({ NotPlaced: "Only placed orders can be paid" }),
            handler: ({
              state,
              events,
              reject,
            }: {
              state: OrderState;
              events: Events;
              reject: RejectFunction<"NotPlaced">;
            }) => {
              if (state.status !== "placed") return reject("NotPlaced");
              return [events.orderPaid?.()];
            },
          },
        },
        archiveOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Events }) => [events.orderArchived?.()],
          },
        },
        remarkOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()), remark: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { remark: string } };
              events: Events;
            }) => [events.orderRemarked?.({ remark: command.payload.remark })],
          },
        },
        noteOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            handler: () => {
              throw new DomainError({
                code: "Elsewhere",
                message: "Another app said no",
              } as Rejection);
            },
          },
        },
      },
      policies: {
        archiveOnOrderPaid: {
          module: {
            handler: async ({
              event,
              commands,
            }: {
              event: { aggregateId: string };
              commands: { archiveOrder: (payload: { orderId: string }) => Promise<unknown> };
            }) => {
              if (event.aggregateId.startsWith("fail") && outage.archive)
                throw new ValidationError("archive is down", []);
              if (event.aggregateId.startsWith("flaky")) throw new Error("archive timed out");
              await commands.archiveOrder({ orderId: event.aggregateId });
            },
          },
        },
      },
      processes: {},
      literals: {},
    },
  },
  readModels: {
    orders: {
      literals: {},
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey().notPersonal(),
          status: f.string().notPersonal(),
          total: f.number(),
          note: f.string().optional().notPersonal(),
        }),
        // Wrongly: it keeps the note in the clear, which a test of redaction catches.
        holdsPersonalData: false,
      },
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { total: number; note?: string | null } };
              table: Table<OrderRow>;
            }) => {
              if (outage.projection) throw new Error("projection is down");
              const { total, note } = event.payload;
              await table.upsert({
                orderId: event.aggregateId,
                status: "placed",
                total,
                ...(note === undefined || note === null ? {} : { note }),
              });
            },
          },
          orderPaid: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string };
              table: Table<OrderRow>;
            }) => {
              await table.update({ orderId: event.aggregateId }, { status: "paid" });
            },
          },
          orderArchived: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string };
              table: Table<OrderRow>;
            }) => {
              await table.update({ orderId: event.aggregateId }, { status: "archived" });
            },
          },
        },
      },
      queries: {
        getOrder: {
          payload: ({ z }: PayloadArgs) => z.object({ orderId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { orderId: string } };
            table: Table<OrderRow>;
          }) => table.findOne({ orderId: query.payload.orderId }),
        },
      },
    },
  },
} satisfies Registry;

interface SettlementState {
  readonly remind: Instant | null;
}

/**
 * The order app with a process besides its policy: started by the order, it pays it at a
 * reminder an hour later and completes once the policy has archived it.
 */
export const processRegistry = {
  ...registry,
  aggregates: {
    order: {
      ...registry.aggregates.order,
      processes: {
        settlement: {
          module: {
            config: ({
              events,
            }: {
              events: { order: { OrderPlaced: string; OrderArchived: string } };
            }) => ({
              startedBy: [events.order.OrderPlaced],
              completedBy: [events.order.OrderArchived],
              timeout: "2h",
            }),
            state: ({ z, deadline }: ProcessStateArgs) => z.object({ remind: deadline() }),
          },
          handlers: {
            order: {
              orderPlaced: {
                handler: ({
                  state,
                  after,
                }: {
                  state: SettlementState;
                  after: ProcessAfterFunction;
                }) => ({ ...state, remind: after("1h") }),
              },
            },
          },
          deadlines: {
            remind: {
              handler: async ({
                state,
                aggregateId,
                commands,
              }: {
                state: SettlementState;
                aggregateId: string;
                commands: { payOrder: (payload: { orderId: string }) => Promise<unknown> };
              }) => {
                await commands.payOrder({ orderId: aggregateId });
                return { ...state, remind: null };
              },
            },
          },
        },
      },
    },
  },
} satisfies Registry;

/**
 * The order app without its policy or processes: commands and a read model only.
 */
export const quietRegistry = {
  ...registry,
  aggregates: { order: { ...registry.aggregates.order, policies: {}, processes: {} } },
} satisfies Registry;

/**
 * The order app without policies or processes, with a second read model, of customers, which the
 * projection outage leaves alone.
 */
export const slicedRegistry = {
  ...quietRegistry,
  readModels: {
    ...quietRegistry.readModels,
    customers: {
      literals: {},
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customer: f.string().primaryKey().person(),
          lastOrderId: f.string().notPersonal(),
        }),
      },
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { customer: string } };
              table: Table<CustomerRow>;
            }) => {
              await table.upsert({
                customer: event.payload.customer,
                lastOrderId: event.aggregateId,
              });
            },
          },
        },
        bounda: {
          personalDataForgotten: {
            project: async ({
              event,
              table,
            }: {
              event: { payload: { personId: string } };
              table: Table<CustomerRow>;
            }) => {
              await table.delete({ customer: event.payload.personId });
            },
          },
        },
      },
      queries: {
        getCustomer: {
          payload: ({ z }: PayloadArgs) => z.object({ customer: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { customer: string } };
            table: Table<CustomerRow>;
          }) => table.findOne({ customer: query.payload.customer }),
        },
      },
    },
  },
} satisfies Registry;

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

/**
 * A customer whose invoice holds data in two categories: `contact`, kept an hour after their last
 * activity, and `records`, kept two.
 */
export const categorizedRegistry = {
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      contact: { basis: "consent", retention: "1h", ...said },
      records: { basis: "contract", retention: "2h", ...said },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerInvoiced: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string(), { category: "contact" as never }),
              taxId: personal(z.string(), { category: "records" as never }),
            }),
          evolve: () => ({}),
        },
      },
      commands: {
        invoiceCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Events }) => [
              events.customerInvoiced?.({ email: "ada@example.com", taxId: "T-1" }),
            ],
          },
        },
      },
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {},
} as unknown as Registry;

/**
 * The same customer in an app under two laws, of which the GDPR alone requires `records` kept.
 */
export const twoLawsRegistry = {
  ...categorizedRegistry,
  personalData: {
    laws: ["gdpr", "lgpd"],
    automatedDecisions: {},
    categories: {
      contact: { basis: "consent", retention: "1y", ...said },
      records: {
        basis: { gdpr: "legal-obligation", otherwise: "contract" },
        retention: "6y",
        ...said,
      },
    },
  },
} as unknown as Registry;

const placeOrder = quietRegistry.aggregates.order.commands.placeOrder.module.handler;

/**
 * What the `region` port saw: the orders it recorded, prefixed with the binding and the tenant its
 * `create` read, and when it was closed.
 */
export const regionLog: string[] = [];

/**
 * The order app with an implementation built by `create` from a variable of the Worker's `env`.
 */
export const regionRegistry = {
  ...quietRegistry,
  aggregates: {
    order: {
      ...quietRegistry.aggregates.order,
      ports: {
        region: {
          binding: {
            create: ({ env, tenant }: CreateArgs) => ({
              record: (orderId: string) =>
                regionLog.push(`${env.STORE_REGION}:${tenant}:${orderId}`),
              [Symbol.asyncDispose]: async () => void regionLog.push("closed"),
            }),
          },
        },
      },
      commands: {
        ...quietRegistry.aggregates.order.commands,
        placeOrder: {
          module: {
            ...quietRegistry.aggregates.order.commands.placeOrder.module,
            handler: (
              args: Parameters<typeof placeOrder>[0] & {
                command: { aggregateId: string };
                region: { record: (orderId: string) => void };
              },
            ) => {
              args.region.record(args.command.aggregateId);
              return placeOrder(args);
            },
          },
        },
      },
    },
  },
} satisfies Registry;

/**
 * How many events of an order `SnapshotStore` lets pass between two snapshots.
 */
export const SNAPSHOT_EVERY = 10;
