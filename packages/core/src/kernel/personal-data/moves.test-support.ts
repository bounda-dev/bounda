import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { RetentionInput } from "../../contracts/duration.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { isSealed } from "./crypto.ts";

export const DAY = 86_400_000;

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

export const CATEGORIES = {
  invoices: { basis: "legal-obligation", retention: "6y", ...said },
  books: { basis: "legal-obligation", retention: "6y", ...said },
  receipts: { basis: "legal-obligation", retention: "1y", ...said },
  contact: { basis: "consent", retention: "30d", ...said },
  offers: { basis: "consent", retention: "7d", ...said },
  archive: { basis: "legal-obligation", retention: "10y", ...said },
  census: { basis: "public-task", retention: "6y", ...said },
} as const;

export type Category = keyof typeof CATEGORIES;
export type Held = Readonly<Record<string, unknown>>;

export type Upcast = (payload: Held) => Held;

// What a deploy declares of the event `Ordered`: its fields, each in a category, and how upcasts
// make them of those it had before; and a category declared as another.
export interface Shape {
  // `default` for one marked in no category, `null` for one not personal.
  readonly fields: Readonly<Record<string, Category | "default" | null>>;
  readonly upcast?: Upcast | readonly Upcast[];
  readonly as?: Readonly<Partial<Record<Category, Category>>>;
  // The one no field is marked in any more, deleted from the file or retired there.
  readonly dropped?: Category;
  readonly retired?: Category;
  // Whether a read model copies the address of each order, in `contact` wherever the event's is.
  readonly copied?: boolean;
  // Whose row it copies it in, the customer's when it is left out.
  readonly copiedTo?: string;
  // The category of the address a command `remind` takes, which nobody handles.
  readonly reminding?: Category | "default" | null;
  // The fields of a command `remindOf`, which nobody handles either, and what turns the values it
  // held before into those.
  readonly remindingOf?: Pick<Shape, "fields" | "upcast">;
  // The category of the address a process keeps of each order in its state.
  readonly noting?: Category | null;
  // The fields such a process keeps instead, and what turns the state it held before into those.
  readonly notingOf?: Pick<Shape, "fields" | "upcast">;
  // Has it keep the address of the first order it was given instead, told at each order what its
  // state held until then.
  readonly holding?: (held: string | null) => void | Promise<void>;
  // How long that process lasts, the default of the runtime when it is left out.
  readonly notingFor?: `${number}d`;
  // The one an obligation of law keeps through a forgetting the person asks for.
  readonly exempt?: Category;
  // How long the app keeps a person idle, without end when it is left out.
  readonly appRetention?: RetentionInput;
}

export interface Copy {
  readonly orderId: string;
  readonly customerId: string;
  readonly address?: string | null;
}

const copiesTo = (person: string | undefined) => ({
  view: {
    fields: ({ f }: FieldsArgs) => ({
      orderId: f.string().primaryKey().notPersonal(),
      customerId: f.string().person(),
      address: f
        .string()
        .optional()
        .personal({ category: "contact" as never }),
    }),
  },
  projections: {
    customer: {
      ordered: {
        project: ({ event, table }: { event: StoredEvent; table: Table<Copy> }) =>
          table.upsert({
            orderId: event.id,
            customerId: person ?? event.aggregateId,
            address: (event.payload as Pick<Copy, "address">).address ?? null,
          }),
      },
    },
  },
  queries: { copies: { handler: ({ table }: { table: Table<Copy> }) => table.findMany() } },
});

const markedIn = (
  { z, personal, notPersonal }: Pick<EventPayloadArgs, "z" | "personal" | "notPersonal">,
  category: Category | "default" | null,
) =>
  category === null
    ? notPersonal(z.string())
    : category === "default"
      ? personal(z.string())
      : personal(z.string(), { category: category as never });

export const registryOf = ({
  fields,
  upcast,
  as = {},
  dropped,
  retired,
  copied = false,
  copiedTo,
  reminding,
  remindingOf,
  noting,
  notingOf,
  holding,
  notingFor,
  exempt,
}: Shape): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: Object.fromEntries(
        Object.entries(CATEGORIES)
          .filter(([name]) => name !== dropped)
          .map(([name, declared]) => {
            const other = as[name as Category];
            return [
              name,
              {
                ...(other === undefined ? declared : CATEGORIES[other]),
                ...(name === retired ? { retired: true } : {}),
                ...(name === exempt ? { exemptions: ["legal-obligation"] } : {}),
              },
            ];
          }),
      ),
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: (args: EventPayloadArgs) =>
              args.z.object(
                Object.fromEntries(
                  Object.entries(fields).map(([field, category]) => [
                    field,
                    markedIn(args, category),
                  ]),
                ),
              ),
            evolve: () => ({}),
          },
        },
        ...(upcast === undefined ? {} : { upcasts: { ordered: { upcasts: [upcast].flat() } } }),
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: unknown) => unknown> }) => [
                events.ordered?.(
                  Object.fromEntries(Object.keys(fields).map((field) => [field, `the ${field}`])),
                ),
              ],
            },
          },
          ...(reminding === undefined
            ? {}
            : {
                remind: {
                  module: {
                    payload: (args: CommandPayloadArgs) =>
                      args.z.object({
                        customerId: args.notPersonal(args.z.string()),
                        address: markedIn(args, reminding),
                      }),
                    handler: () => {
                      throw new Error("nobody reminds");
                    },
                  },
                },
              }),
          ...(remindingOf === undefined
            ? {}
            : {
                remindOf: {
                  module: {
                    payload: (args: CommandPayloadArgs) =>
                      args.z.object({
                        customerId: args.notPersonal(args.z.string()),
                        ...Object.fromEntries(
                          Object.entries(remindingOf.fields).map(([field, category]) => [
                            field,
                            markedIn(args, category),
                          ]),
                        ),
                      }),
                    handler: () => {
                      throw new Error("nobody reminds");
                    },
                  },
                  ...(remindingOf.upcast === undefined
                    ? {}
                    : { upcasts: { upcasts: [remindingOf.upcast].flat() } }),
                },
              }),
        },
        policies: {},
        processes:
          noting === undefined && notingOf === undefined
            ? {}
            : {
                notes: {
                  module: {
                    config: ({ events }: { events: { customer: Record<string, string> } }) => ({
                      startedBy: [events.customer.Ordered],
                      ...(notingFor === undefined ? {} : { timeout: notingFor }),
                    }),
                    state: (args: EventPayloadArgs) =>
                      args.z.object(
                        Object.fromEntries(
                          Object.entries(notingOf?.fields ?? { address: noting ?? null }).map(
                            ([field, category]) => [
                              field,
                              markedIn(args, category).nullable().default(null),
                            ],
                          ),
                        ),
                      ),
                  },
                  handlers: {
                    customer: {
                      ordered: {
                        handler: async ({
                          event,
                          state,
                        }: {
                          event: StoredEvent;
                          state: Partial<Copy>;
                        }) => {
                          if (holding === undefined) return { address: "the addr" };
                          await holding(state.address ?? null);
                          const given = event.payload as Partial<Copy>;
                          return { address: state.address ?? given.address };
                        },
                      },
                    },
                  },
                  ...(notingOf?.upcast === undefined
                    ? {}
                    : { upcasts: { upcasts: [notingOf.upcast].flat() } }),
                },
              },
      },
    },
    readModels: copied ? { copies: copiesTo(copiedTo) } : {},
  } as unknown as Registry);

export const address = (category: Category): Shape => ({ fields: { address: category } });

// One that runs while the app works, as outside a test.
export const runningClock = (): FixedClock => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const still = clock.now;
  clock.now = () => {
    clock.advance(1);
    return still();
  };
  return clock;
};

export const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let starts = 0;

// One deployment: a clock, a forget ledger and keys, whichever database its deploys run on.
export const deployment = (
  store: Adapter = memory(),
  clock: FixedClock = runningClock(),
  keys: Partial<ReturnType<typeof createTestKeys>> = createTestKeys(),
  logger: Logger = silentLogger,
) => {
  return async (
    adapter: Adapter,
    shape: Shape,
    ledger: Adapter = store,
    formers: readonly Adapter[] = [],
  ) => {
    starts += 1;
    const app = await createApp({
      registry: registryOf(shape),
      config: {
        storage: adapter,
        runtime: {
          dispatcher: { batchSize: 1 },
          personalData: {
            ...keys,
            forgetLedger: { store: ledger },
            formerForgetLedgers: formers,
            ...(shape.appRetention === undefined ? {} : { retention: shape.appRetention }),
          },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock,
      logger,
    });
    cleanups.push(() => app.stop());
    const ordered = async (customer = "c-1"): Promise<StoredEvent> => {
      const events = await (await adapter.createStorage()).eventStore.readAll({
        afterPosition: 0,
        limit: 1000,
      });
      const found = events.find(
        ({ type, aggregateId }) => type === "Ordered" && aggregateId === customer,
      );
      if (found === undefined) throw new Error(`${customer} ordered nothing`);
      return found;
    };
    return {
      app,
      ordered,
      order: async (customerId = "c-1"): Promise<void> => {
        await (
          app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
        ).order?.({ customerId });
      },
      pass: async (days = 1): Promise<void> => {
        clock.set(new Date(clock.now().getTime() + days * DAY));
        await app.runUntilIdle();
      },
      // The person as a whole when it names no category.
      forget: (customer: string, ...categories: readonly Category[]) =>
        app.forget(
          customer,
          categories.length === 0 ? undefined : { categories: categories as never },
        ),
      redact: async (...fields: readonly string[]) => {
        const { id, aggregateType, aggregateId, type } = await ordered();
        return app.redact("c-1", {
          events: [{ id, aggregateType, aggregateId, type, fields }] as never,
        });
      },
      asked: async (): Promise<readonly string[]> =>
        (await app.personalDataChanges()).map(
          ({ moved, category }) => `${moved?.from}->${category}`,
        ),
      // Whether an export of the customer's data gives the text.
      exports: async (text: string, customer = "c-1"): Promise<boolean> =>
        JSON.stringify(await app.exportPersonalData(customer)).includes(text),
      // The category each field of the customer's first order is in, `null` once no key opens it.
      held: async (customer = "c-1"): Promise<Readonly<Record<string, string | null>>> => {
        const { payload } = await ordered(customer);
        const held = await (await adapter.createStorage()).personalKeys.list(customer);
        return Object.fromEntries(
          Object.entries(payload as Held).map(([field, value]) => {
            if (!isSealed(value)) throw new Error(`${field} is in the clear`);
            const { key, category } = value.$personal;
            return [
              field,
              held.some((each) => each.key.fingerprint === key) ? (category ?? "default") : null,
            ];
          }),
        );
      },
    };
  };
};

// A database whose walk stops for good past a position.
export const stoppingPast = (adapter: Adapter, position: number): Adapter => ({
  ...adapter,
  createStorage: async (...args) => {
    const opened = await adapter.createStorage(...args);
    return {
      ...opened,
      transact: (work) =>
        opened.transact((transaction) =>
          work({
            ...transaction,
            eventStore: {
              ...transaction.eventStore,
              reseal: (events) =>
                events.some((event) => event.position > position)
                  ? Promise.reject(new Error("the process stopped"))
                  : transaction.eventStore.reseal(events),
            },
          }),
        ),
    };
  },
});

// A database on which something happens once the walk has read every event, and whose walk seals
// nothing from then on.
export const onceAllRead = (adapter: Adapter, happens: () => Promise<unknown>): Adapter => {
  let happened = false;
  const stopping = stoppingPast(adapter, 0);
  return {
    ...adapter,
    createStorage: async (...args) => {
      const [opened, stopped] = [
        await adapter.createStorage(...args),
        await stopping.createStorage(...args),
      ];
      return {
        ...opened,
        transact: (work) => (happened ? stopped : opened).transact(work),
        checkpointStore: {
          ...opened.checkpointStore,
          // What it reads next, before it goes through the commands and the dead letters.
          get: async (subscriber) => {
            if (subscriber.endsWith(":stores") && !happened) {
              happened = true;
              await happens();
            }
            return opened.checkpointStore.get(subscriber);
          },
        },
      };
    },
  };
};

// Databases in files, which a copy is taken of as a backup takes it.
export const files = () => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-unwalked-moves-"));
  const databases: { readonly close: () => void }[] = [];
  // Windows removes no file that is open.
  cleanups.push(() => {
    for (const database of databases) database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = (name: string) => {
    const { adapter, db } = createNodeSqliteAdapter(join(directory, name));
    databases.push(db);
    return { adapter, db };
  };
  const live = open("live.db");
  return {
    adapter: live.adapter,
    copy: (name = "copy"): Adapter => {
      live.db.exec(`VACUUM INTO '${join(directory, `${name}.db`)}'`);
      return open(`${name}.db`).adapter;
    },
  };
};

// Databases in files, their deploys, a clock and a ledger.
export const setup = (ledger: Adapter = memory(), logger: Logger = silentLogger) => {
  const { adapter, copy } = files();
  const clock = runningClock();
  const deploy = deployment(ledger, clock, undefined, logger);
  return {
    adapter,
    copy,
    deploy,
    // Days with no process running.
    stopped: (days: number) => {
      clock.set(new Date(clock.now().getTime() + days * DAY));
    },
  };
};

// The category of each field of each order of c-1, `kept` past a forgetting, `gone` with its key.
export const ordersOf = async (adapter: Adapter) => {
  const { eventStore, personalKeys } = await adapter.createStorage();
  const keys = new Map(
    (await personalKeys.list("c-1")).map((held) => [held.key.fingerprint, held]),
  );
  const events = await eventStore.readAll({ afterPosition: 0, limit: 1000 });
  return events
    .filter(({ type }) => type === "Ordered")
    .map(({ payload }) =>
      Object.values(payload as object).map((value) => {
        if (!isSealed(value)) return "in the clear";
        const key = keys.get(value.$personal.key);
        if (key === undefined) return "gone";
        return key.retainedSince === null ? key.category : `${key.category}, kept`;
      }),
    );
};

// A ledger that hands out no entry.
export const unread = (store: Adapter): Adapter => ({
  ...store,
  createForgetLedger: async (args) => ({
    ...(await store.createForgetLedger(args)),
    readLanded: async () => [],
    read: async () => [],
  }),
});

// A database whose process dies right after the walk sealed the first values it moved.
export const dyingOnceSealed = (adapter: Adapter): Adapter => {
  let sealed = false;
  const unlessDead = async <T>(work: () => Promise<T>): Promise<T> => {
    if (sealed) throw new Error("the process died");
    return work();
  };
  return {
    ...adapter,
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      const { checkpointStore } = opened;
      return {
        ...opened,
        transact: (work) =>
          unlessDead(async () => {
            let sealing = false;
            const done = await opened.transact((transaction) =>
              work({
                ...transaction,
                eventStore: {
                  ...transaction.eventStore,
                  reseal: (events) => {
                    sealing ||= events.length > 0;
                    return transaction.eventStore.reseal(events);
                  },
                },
              }),
            );
            sealed ||= sealing;
            return done;
          }),
        checkpointStore: {
          ...checkpointStore,
          set: (...given) => unlessDead(() => checkpointStore.set(...given)),
          compareAndSet: (...given) => unlessDead(() => checkpointStore.compareAndSet(...given)),
        },
      };
    },
  };
};
