import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { isSealed } from "./crypto.ts";

// What a deploy asks, forgets and redacts of values that are not where the code marks their field:
// the walk did not bring them there yet, or their move waits.

const DAY = 86_400_000;

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

const CATEGORIES = {
  invoices: { basis: "legal-obligation", retention: "6y", ...said },
  books: { basis: "legal-obligation", retention: "6y", ...said },
  receipts: { basis: "legal-obligation", retention: "1y", ...said },
  contact: { basis: "consent", retention: "30d", ...said },
  offers: { basis: "consent", retention: "7d", ...said },
  census: { basis: "public-task", retention: "6y", ...said },
} as const;

type Category = keyof typeof CATEGORIES;
type Held = Readonly<Record<string, unknown>>;

type Upcast = (payload: Held) => Held;

// What a deploy declares of the event `Ordered`: its fields, each in a category, and how upcasts
// make them of those it had before; and a category declared as another.
interface Shape {
  readonly fields: Readonly<Record<string, Category>>;
  readonly upcast?: Upcast | readonly Upcast[];
  readonly as?: Readonly<Partial<Record<Category, Category>>>;
  // Whether a read model copies the address of each order, in `contact` wherever the event's is.
  readonly copied?: boolean;
}

interface Copy {
  readonly orderId: string;
  readonly customerId: string;
  readonly address?: string | null;
}

const copies = {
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
            customerId: event.aggregateId,
            address: (event.payload as Pick<Copy, "address">).address ?? null,
          }),
      },
    },
  },
  queries: { copies: { handler: ({ table }: { table: Table<Copy> }) => table.findMany() } },
};

const registryOf = ({ fields, upcast, as = {}, copied = false }: Shape): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: Object.fromEntries(
        Object.entries(CATEGORIES).map(([name, declared]) => {
          const other = as[name as Category];
          return [name, other === undefined ? declared : CATEGORIES[other]];
        }),
      ),
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object(
                Object.fromEntries(
                  Object.entries(fields).map(([field, category]) => [
                    field,
                    personal(z.string(), { category: category as never }),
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
        },
        policies: {},
        processes: {},
      },
    },
    readModels: copied ? { copies } : {},
  } as unknown as Registry);

const address = (category: Category): Shape => ({ fields: { address: category } });

// One that runs while the app works, as outside a test.
const runningClock = (): FixedClock => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const still = clock.now;
  clock.now = () => {
    clock.advance(1);
    return still();
  };
  return clock;
};

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let starts = 0;

// One deployment: a clock, a forget ledger and keys, whichever database its deploys run on.
const deployment = (
  store: Adapter = memory(),
  clock: FixedClock = runningClock(),
  keys: Partial<ReturnType<typeof createTestKeys>> = createTestKeys(),
) => {
  return async (adapter: Adapter, shape: Shape, ledger: Adapter = store) => {
    starts += 1;
    const app = await createApp({
      registry: registryOf(shape),
      config: {
        storage: adapter,
        runtime: {
          dispatcher: { batchSize: 1 },
          personalData: { ...keys, forgetLedger: { store: ledger } },
        },
      },
      ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
      clock,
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
const stoppingPast = (adapter: Adapter, position: number): Adapter => ({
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

// A database whose process dies right after the walk sealed the first values it moved.
const dyingOnceSealed = (adapter: Adapter): Adapter => {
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

// A forget ledger that stops taking marks once it took some of a declaration.
const stoppingLedger = (store: Adapter): Adapter => ({
  ...store,
  createForgetLedger: async (...args) => {
    const opened = await store.createForgetLedger(...args);
    let taken = 0;
    return {
      ...opened,
      raiseMark: (name, mark) => {
        if (name.startsWith("personal-data:declaration")) taken += 1;
        return taken > 3
          ? Promise.reject(new Error("the ledger is down"))
          : opened.raiseMark(name, mark);
      },
    };
  },
});

// A database on which something happens once the walk has read every event, and whose walk seals
// nothing from then on.
const onceAllRead = (adapter: Adapter, happens: () => Promise<unknown>): Adapter => {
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

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a field moved before its values followed, on %s", (_name, adapterOf) => {
  it.each([
    ["contact", 31],
    ["receipts", 400],
  ] as const)(
    "asks to move them to %s from where they still are, and keeps them until then",
    async (into, days) => {
      const adapter = adapterOf();
      const deploy = deployment();
      const first = await deploy(adapter, address("invoices"));
      await first.order();
      await first.app.stop();
      await (await deploy(adapter, address("books"))).app.stop();
      const last = await deploy(adapter, address(into));
      expect(await last.asked()).toEqual([`invoices->${into}`]);
      await last.pass(days);
      expect(await last.held()).toEqual({ address: "invoices" });

      await last.app.acceptPersonalDataChanges();
      await last.pass();
      expect(await last.held()).toEqual({ address: null });
      expect(await last.asked()).toEqual([]);
    },
  );

  it("keeps what a forgetting kept before it, until the move is accepted", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    await first.app.forget("c-1");
    await first.app.stop();
    await (await deploy(adapter, address("books"))).app.stop();
    const last = await deploy(adapter, address("contact"));
    await last.pass();
    expect(await last.held()).toEqual({ address: "invoices" });
    expect(await last.app.previewPersonalDataChanges()).toMatchObject({
      changes: [{ moved: { from: "invoices" }, category: "contact", persons: 1 }],
    });
  });

  it("asks from both categories once the walk stopped halfway", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order("c-1");
    const { position } = await first.ordered("c-1");
    await first.order("c-2");
    await first.app.stop();
    const second = await deploy(stoppingPast(adapter, position), address("books"));
    await second.app.runUntilIdle();
    await second.app.stop();
    const last = await deploy(adapter, address("contact"));
    expect(await last.asked()).toEqual(["books->contact", "invoices->contact"]);
    await last.pass(31);
    expect([await last.held("c-1"), await last.held("c-2")]).toEqual([
      { address: "books" },
      { address: "invoices" },
    ]);
  });

  it("asks of a field renamed in the same deploy from everywhere the one it was may be", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    await first.app.stop();
    await (await deploy(adapter, address("books"))).app.stop();
    const last = await deploy(adapter, {
      fields: { street: "contact" },
      upcast: ({ address: held }) => ({ street: held }),
    });
    expect(await last.asked()).toEqual(["invoices->contact"]);
    await last.pass(31);
    expect(await last.held()).toEqual({ address: "invoices" });
  });

  it("asks only from where they went once the walk reached the end", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order("c-1");
    // Another field's, or another person's, may stay in the category it left.
    await first.app.stop();
    const second = await deploy(adapter, address("books"));
    await second.pass();
    await second.app.stop();
    const back = await deploy(adapter, address("invoices"));
    await back.order("c-2");
    await back.pass();
    await back.app.stop();
    const again = await deploy(adapter, address("books"));
    await again.pass();
    await again.app.stop();
    const last = await deploy(adapter, address("contact"));
    expect(await last.asked()).toEqual(["books->contact"]);
  });

  it("asks from where the walk left an event whole, for another field's move that waits", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const upcast = ({ mail, ...rest }: Held) => ({ email: mail, ...rest });
    const first = await deploy(adapter, { fields: { mail: "invoices", address: "invoices" } });
    await first.order();
    await first.app.stop();
    const second = await deploy(adapter, {
      fields: { email: "books", address: "contact" },
      upcast,
    });
    await second.pass();
    expect(await second.held()).toEqual({ mail: "invoices", address: "invoices" });
    await second.app.stop();
    const last = await deploy(adapter, { fields: { email: "offers", address: "contact" }, upcast });
    expect(await last.asked()).toEqual(["invoices->contact", "invoices->offers"]);
  });

  it.each(["books", "contact"] as const)(
    "asks from where they still are when what they were moved to keeps less since, the field now in %s",
    async (into) => {
      const adapter = adapterOf();
      const deploy = deployment();
      const first = await deploy(adapter, address("invoices"));
      await first.order();
      await first.app.stop();
      await (await deploy(adapter, address("books"))).app.stop();
      const last = await deploy(adapter, { ...address(into), as: { books: "contact" } });
      expect(await last.asked()).toEqual(["undefined->books", `invoices->${into}`]);
      await last.pass(31);
      expect(await last.held()).toEqual({ address: "invoices" });

      await last.app.acceptPersonalDataChanges();
      await last.pass();
      expect(await last.held()).toEqual({ address: null });
    },
  );

  it("hold the category they are on their way to as it was accepted, however often it starts", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.app.stop();
    await (await deploy(adapter, address("books"))).app.stop();
    const shorter = { ...address("books"), as: { books: "offers" } } as const;
    for (const _ of [1, 2, 3]) {
      const next = await deploy(adapter, shorter);
      const changes = await next.app.personalDataChanges();
      expect(
        changes.map(({ category, retention, moved }) => [category, retention, moved?.from]),
      ).toEqual([
        ["books", { accepted: "6y", declared: "7d" }, undefined],
        ["books", { accepted: "30d", declared: "7d" }, "contact"],
      ]);
      await next.pass(1);
      await next.app.stop();
    }
    const last = await deploy(adapter, shorter);
    await last.forget("c-1", "contact");
    expect(await last.held()).toEqual({ address: "contact" });

    await last.app.acceptPersonalDataChanges();
    await last.pass();
    expect(await last.asked()).toEqual([]);
    expect(await last.held()).toEqual({ address: null });
  });

  // Which field a key's values are of, the start cannot tell.
  it("hold the category they may be on their way to, though only another field's are where they left", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const both = (category: Category): Shape => ({
      fields: { email: "contact", address: category },
    });
    const first = await deploy(adapter, { fields: { email: "contact" } });
    await first.order();
    await first.app.stop();
    for (const category of ["contact", "books"] as const) {
      await (await deploy(adapter, both(category))).app.stop();
    }
    const last = await deploy(adapter, { ...both("books"), as: { books: "offers" } });
    expect(await last.asked()).toEqual(["undefined->books", "contact->books"]);
    await last.order("c-2");
    await last.pass(8);
    expect(await last.held("c-2")).toEqual({ email: "contact", address: "books" });

    await last.app.acceptPersonalDataChanges();
    await last.pass();
    expect(await last.asked()).toEqual([]);
    expect(await last.held("c-2")).toEqual({ email: "contact", address: null });
  });

  it("are left where they are by the walk of the code before, still running beside", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.app.stop();
    const before = await deploy(adapter, address("books"));
    const now = await deploy(adapter, address("invoices"));
    await before.pass(0.001);
    expect(await before.held()).toEqual({ address: "contact" });
    await before.app.stop();
    await now.pass(0.001);
    expect(await now.held()).toEqual({ address: "invoices" });
  });

  it("asks nothing to come back to where they never left", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("contact"));
    await first.order();
    await first.app.stop();
    await (await deploy(adapter, address("books"))).app.stop();
    const last = await deploy(adapter, address("contact"));
    expect(await last.asked()).toEqual([]);
    await last.pass(31);
    expect(await last.held()).toEqual({ address: null });
  });

  it("asks again past a move accepted, and not yet walked, for one to what keeps still less", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    await first.app.stop();
    const second = await deploy(adapter, address("contact"));
    await second.app.acceptPersonalDataChanges();
    await second.app.stop();
    // As long as what was accepted: nothing to ask.
    const same = await deploy(adapter, address("contact"));
    expect(await same.asked()).toEqual([]);
    await same.app.stop();
    const last = await deploy(adapter, address("offers"));
    expect(await last.asked()).toEqual(["invoices->offers"]);
    await last.pass(8);
    expect(await last.held()).toEqual({ address: "invoices" });
  });

  it("asks of a move accepted while the walk, which left its values, reached the end", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    await first.app.stop();
    const operator = await deploy(adapter, address("contact"));
    const second = await deploy(
      onceAllRead(adapter, () => operator.app.acceptPersonalDataChanges()),
      address("contact"),
    );
    await second.pass();
    expect(await second.asked()).toEqual([]);
    expect(await second.held()).toEqual({ address: "invoices" });
    await second.app.stop();
    await operator.app.stop();
    const last = await deploy(adapter, address("offers"));
    expect(await last.asked()).toEqual(["invoices->offers"]);
  });

  it("asks from where a forgetting applied again put a value while the walk reached the end", async () => {
    const adapter = adapterOf();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    const { timestamp: forgottenAt } = await first.ordered();
    await first.app.stop();
    const operator = await deploy(adapter, address("books"));
    const entry = {
      personId: "c-1",
      eventId: "forgotten-1",
      forgottenAt,
      reason: "requested",
    } as const;
    const second = await deploy(
      onceAllRead(adapter, () => operator.app.forgetAgain([entry])),
      address("books"),
    );
    await second.pass();
    expect(await second.held()).toEqual({ address: "invoices" });
    await second.app.stop();
    await operator.app.stop();
    const last = await deploy(adapter, address("contact"));
    expect(await last.asked()).toEqual(["books->contact", "invoices->contact"]);
  });
});

describe.each(adapters)(
  "a database behind the forget ledger, its field moved since, on %s",
  (_name, adapterOf) => {
    // The database that went on and one as a copy of it from before, both with the order of `c-1`
    // under the last of some deploys. A key store of theirs would take them for two databases.
    const both = async (clock: FixedClock, ...shapes: readonly Shape[]) => {
      const deploy = deployment(memory(), clock, {});
      const [live, behind] = [adapterOf(), adapterOf()];
      for (const shape of shapes) {
        for (const adapter of [live, behind]) await (await deploy(adapter, shape)).app.stop();
      }
      clock.advance(1000);
      for (const adapter of [live, behind]) {
        const { order, app } = await deploy(adapter, shapes.at(-1) as Shape);
        await order();
        await app.stop();
      }
      return { deploy, live, behind };
    };

    it("goes on keeping what the category holds of others for its own retention, as it has nothing to accept", async () => {
      const moved = (to: Category): Shape => ({ fields: { email: "contact", address: to } });
      const { deploy, live, behind } = await both(runningClock(), moved("contact"));
      const first = await deploy(live, moved("contact"));
      await first.forget("c-1");
      await first.app.stop();
      // What each keeps for less than the one before it has nobody's data to ask about.
      for (const category of ["books", "census"] as const) {
        const next = await deploy(live, moved(category));
        await next.pass();
        await next.app.stop();
      }
      const restored = await deploy(behind, moved("census"));
      await restored.pass();
      expect(await restored.held()).toEqual({ email: null, address: null });
      await restored.order("c-2");
      await restored.pass(29);
      expect(await restored.held("c-2")).toEqual({ email: "contact", address: "census" });
      expect(await restored.app.personalDataChanges()).toEqual([]);
      await restored.pass(2);
      expect(await restored.held("c-2")).toEqual({ email: null, address: "census" });
    });

    // Out to what the law keeps longer and back, the way back not accepted, and the person forgotten
    // while the field was in one of them.
    const outAndBack = async (asked: "before" | "out" | "back") => {
      const { deploy, live, behind } = await both(runningClock(), address("receipts"));
      for (const [at, category] of [
        ["before", "receipts"],
        ["out", "books"],
        ["back", "receipts"],
      ] as const) {
        const next = await deploy(live, address(category));
        await next.pass(0.01);
        if (asked === at) await next.forget("c-1");
        await next.app.stop();
      }
      return { deploy, live, behind };
    };

    it.each(["before", "out", "back"] as const)(
      "keeps where it waits what a forgetting kept, asked %s, until the way back is accepted",
      async (asked) => {
        const { deploy, live } = await outAndBack(asked);
        for (const days of [31, 400]) {
          const waiting = await deploy(live, address("receipts"));
          await waiting.pass(days);
          expect(await waiting.held()).toEqual({ address: "books" });
          expect(await waiting.asked()).toEqual(["books->receipts"]);
          await waiting.app.stop();
        }
        const last = await deploy(live, address("receipts"));
        await last.app.acceptPersonalDataChanges();
        await last.pass();
        expect(await last.held()).toEqual({ address: null });
        expect(await last.asked()).toEqual([]);
      },
    );

    it.each(["out", "back"] as const)(
      "waits in a copy from before too, where a forgetting asked %s found the values",
      async (asked) => {
        const { deploy, behind } = await outAndBack(asked);
        const restored = await deploy(behind, address("receipts"));
        await restored.pass(400);
        expect(await restored.held()).toEqual({ address: "books" });
        expect(await restored.asked()).toEqual(["books->receipts"]);
        await restored.app.acceptPersonalDataChanges();
        await restored.pass();
        expect(await restored.held()).toEqual({ address: null });
      },
    );

    it("waits for nothing in a copy whose values a forgetting found where the field is again", async () => {
      const { deploy, behind } = await outAndBack("before");
      const restored = await deploy(behind, address("receipts"));
      await restored.pass(31);
      expect(await restored.held()).toEqual({ address: "receipts" });
      expect(await restored.asked()).toEqual([]);
    });

    it("destroys what was where the field went, though it left the one before the moment it was first accepted", async () => {
      const { deploy, live, behind } = await both(
        createFixedClock(new Date("2026-03-01T00:00:00.000Z")),
        address("invoices"),
        address("contact"),
      );
      const first = await deploy(live, address("contact"));
      await first.forget("c-1");
      expect(await first.held()).toEqual({ address: null });
      const restored = await deploy(behind, address("contact"));
      expect(await restored.held()).toEqual({ address: null });
    });
  },
);

// Before the worker gets to the event, which still holds each value under the name it had.
describe.each([
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
] as const)(
  "forgetting a category right after a deploy moved a value out of it, on %s",
  (_, open) => {
    const deployed = async (from: Shape, to: Shape) => {
      const adapter = open();
      const deploy = deployment();
      const first = await deploy(adapter, from);
      await first.order();
      await first.pass(0.01);
      await first.app.stop();
      return deploy(adapter, to);
    };

    it.each([
      ["as it is", (addr: unknown) => addr],
      ["made over", (addr: unknown) => String(addr ?? "").toUpperCase()],
    ])("keeps one an upcast renames %s", async (_made, made) => {
      const live = await deployed(
        { fields: { addr: "contact" } },
        { fields: { address: "invoices" }, upcast: ({ addr }) => ({ address: made(addr) }) },
      );
      await live.forget("c-1", "contact");
      await live.pass(31);
      expect(await live.held()).toEqual({ address: "invoices" });
      expect(await live.exports(made("the addr") as string)).toBe(true);
    });

    const split: Upcast = ({ addr }) => ({ street: addr, city: addr });

    it.each([
      ["first", { street: "invoices", city: "contact" }, { street: "invoices", city: null }],
      ["last", { street: "contact", city: "invoices" }, { street: null, city: "invoices" }],
      [
        "first, the other moved too",
        { street: "invoices", city: "offers" },
        { street: "invoices", city: null },
      ],
      [
        "last, the other moved too",
        { street: "offers", city: "invoices" },
        { street: null, city: "invoices" },
      ],
    ] as const)(
      "keeps one that gives two fields in the one that keeps it more, the %s",
      async (_which, fields, held) => {
        const live = await deployed({ fields: { addr: "contact" } }, { fields, upcast: split });
        await live.forget("c-1", "contact", "offers");
        await live.pass(31);
        expect(await live.held()).toEqual(held);
        expect(await live.exports("the addr")).toBe(true);
      },
    );

    it.each([
      ["first", { street: "invoices", city: "receipts" }],
      ["last", { street: "receipts", city: "invoices" }],
    ] as const)(
      "keeps one that gives two fields the forgetting reaches neither of where it is kept for longer, the %s",
      async (_which, fields) => {
        const live = await deployed({ fields: { addr: "contact" } }, { fields, upcast: split });
        await live.forget("c-1", "contact");
        expect(await live.held()).toEqual({ addr: "invoices" });
      },
    );

    it.each([
      [
        { street: "invoices", city: "contact" },
        "invoices",
        { street: "invoices", city: "contact" },
      ],
      [{ street: "offers", city: "contact" }, "offers", { street: null, city: "contact" }],
      [{ street: "contact", city: "offers" }, "contact", { street: null, city: "offers" }],
    ] as const)("of %j, forgets %s alone", async (fields, forgotten, held) => {
      const live = await deployed({ fields: { addr: "books" } }, { fields, upcast: split });
      await live.app.acceptPersonalDataChanges();
      await live.forget("c-1", forgotten);
      await live.pass(0.01);
      expect(await live.held()).toEqual(held);
    });

    // The law keeps it in `books`, for the operator to answer whether it goes to `contact`.
    it.each([
      ["books", null],
      ["contact", "contact"],
    ] as const)(
      "moves none it also gives a field whose move waits, as %s is forgotten",
      async (forgotten, city) => {
        const live = await deployed(
          { fields: { addr: "books" } },
          { fields: { street: "invoices", city: "contact" }, upcast: split },
        );
        await live.forget("c-1", forgotten);
        await live.pass(0.01);
        expect(await live.held()).toEqual({ addr: "books" });
        expect(await live.exports("the addr")).toBe(true);
        expect(await live.asked()).toContain("books->contact");
        await live.app.acceptPersonalDataChanges();
        await live.pass(0.01);
        expect(await live.asked()).toEqual([]);
        expect(await live.held()).toEqual({ street: "invoices", city });
      },
    );

    const parts: Upcast = ({ addr }) => ({ street: `${addr}, street`, city: `${addr}, city` });

    it("destroys the part of one kept for another field, though it waits for what else the deploy dropped", async () => {
      const live = await deployed(
        { fields: { name: "books", addr: "contact" } },
        { fields: { street: "books", city: "contact" }, upcast: parts },
      );
      await live.forget("c-1", "contact");
      await live.pass(0.01);
      expect(await live.asked()).toContain("books->contact");
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
      expect(await live.held()).toEqual({ street: "books", city: null });
      expect(await live.exports("the addr, street")).toBe(true);
      expect(await live.exports("the addr, city")).toBe(false);
    });

    // `invoices` keeps the whole value for the part the law keeps there.
    describe("the part of one kept for another field, readable while a move waits", () => {
      const ended = async () => {
        const live = await deployed(
          { fields: { addr: "receipts" } },
          { fields: { street: "invoices", city: "contact" }, upcast: parts },
        );
        // The worker leaves it where the move waits, and no one forgets it: the year ends.
        await live.pass(0.01);
        await live.pass(400);
        return live;
      };
      const forgotten = async () => {
        const adapter = open();
        const deploy = deployment();
        const first = await deploy(adapter, { fields: { addr: "contact" } });
        await first.order();
        await first.app.stop();
        const fields = { street: "invoices", city: "contact" } as const;
        const second = await deploy(adapter, { fields, upcast: parts });
        await second.forget("c-1", "contact");
        await second.app.stop();
        const live = await deploy(adapter, {
          fields: { ...fields, street: "receipts" },
          upcast: parts,
        });
        await live.pass(400);
        return live;
      };

      it.each([
        ["its own, past its retention", ended, "receipts->contact", "invoices"],
        ["the other's, once forgotten", forgotten, "invoices->receipts", null],
      ] as const)(
        "is destroyed as the move is accepted: %s",
        async (_which, kept, asks, street) => {
          const live = await kept();
          expect(await live.held()).toEqual({ addr: "invoices" });
          expect(await live.asked()).toContain(asks);
          expect(await live.exports("the addr, city")).toBe(true);
          await live.app.acceptPersonalDataChanges();
          await live.pass(0.01);
          expect(await live.held()).toMatchObject({ city: null });
          expect(await live.exports("the addr, city")).toBe(false);
          await live.pass(0.001);
          expect(await live.held()).toEqual({ street, city: null });
        },
      );

      it.each([
        ["its own, past its retention", ended],
        ["the other's, once forgotten", forgotten],
      ] as const)("ends with the other when nobody accepts it: %s", async (_which, kept) => {
        const live = await kept();
        await live.pass(6 * 366 - 400);
        expect(await live.held()).toEqual({ addr: null });
        expect(await live.exports("the addr, city")).toBe(false);
      });
    });

    it("destroys the part of one kept for another field, though its field moved again before the worker got there", async () => {
      const adapter = open();
      const deploy = deployment();
      const first = await deploy(adapter, { fields: { addr: "contact" } });
      await first.order();
      await first.app.stop();
      const second = await deploy(adapter, {
        fields: { street: "books", city: "contact" },
        upcast: parts,
      });
      await second.forget("c-1", "contact");
      await second.app.stop();
      const live = await deploy(adapter, {
        fields: { street: "books", city: "books" },
        upcast: parts,
      });
      await live.pass(0.01);
      expect(await live.held()).toEqual({ street: "books", city: null });
      expect(await live.exports("the addr, city")).toBe(false);
    });

    it("destroys at an objection the part of one kept for another field", async () => {
      const live = await deployed(
        { fields: { addr: "census" } },
        { fields: { street: "books", city: "census" }, upcast: parts },
      );
      await live.app.forget("c-1", { objection: true });
      await live.pass(0.01);
      expect(await live.held()).toEqual({ street: "books", city: null });
      expect(await live.exports("the addr, street")).toBe(true);
      expect(await live.exports("the addr, city")).toBe(false);
    });

    it("keeps one the code before the deploy still writes once the deploy moved it", async () => {
      const adapter = open();
      const deploy = deployment();
      const before = await deploy(adapter, { fields: { addr: "contact" } });
      const live = await deploy(adapter, {
        fields: { address: "invoices" },
        upcast: ({ addr }) => ({ address: addr }),
      });
      await before.order();
      await before.app.stop();
      await live.forget("c-1", "contact");
      await live.pass(31);
      expect(await live.held()).toEqual({ address: "invoices" });
      expect(await live.exports("the addr")).toBe(true);
    });

    it("destroys one the code before the deploy still writes where the deploy keeps it for less", async () => {
      const adapter = open();
      const deploy = deployment();
      const before = await deploy(adapter, { fields: { addr: "receipts" } });
      const live = await deploy(adapter, {
        fields: { address: "contact" },
        upcast: ({ addr }) => ({ address: addr }),
      });
      await before.order();
      await before.app.stop();
      await live.forget("c-1", "receipts");
      await live.pass(0.01);
      expect(await live.held()).toEqual({ address: null });
      expect(await live.exports("the addr")).toBe(false);
    });

    it("takes none past a move that waits when its name was another value's", async () => {
      const live = await deployed(
        { fields: { b: "books", c: "receipts" } },
        { fields: { b: "contact" }, upcast: ({ c }) => ({ b: c }) },
      );
      await live.forget("c-1", "receipts");
      await live.pass(0.01);
      expect(await live.held()).toEqual({ b: "books", c: "receipts" });
      expect(await live.asked()).toContain("books->contact");
      await live.app.acceptPersonalDataChanges();
      await live.pass(0.01);
      expect(await live.held()).toEqual({ b: null });
      expect(await live.exports("the c")).toBe(false);
    });

    it("keeps the two an upcast makes one of", async () => {
      const live = await deployed(
        { fields: { first: "contact", last: "contact" } },
        {
          fields: { name: "invoices" },
          upcast: ({ first, last }) => ({ name: `${first}, ${last}` }),
        },
      );
      await live.forget("c-1", "contact");
      await live.pass(31);
      expect(await live.held()).toEqual({ name: "invoices" });
      expect(await live.exports("the first, the last")).toBe(true);
    });

    it("keeps none of one only the field that stayed gives", async () => {
      const live = await deployed(
        { fields: { addr: "contact", email: "contact" } },
        {
          fields: { address: "invoices", email: "contact" },
          upcast: ({ addr, ...rest }) => ({ ...rest, address: addr }),
        },
      );
      await live.forget("c-1", "contact");
      await live.pass();
      expect(await live.held()).toEqual({ address: "invoices", email: null });
      expect(await live.exports("the email")).toBe(false);
    });
  },
);

describe("a copy from before a field moved, restored, on SQLite (node:sqlite)", () => {
  // Databases in files, which a copy is taken of as a backup takes it.
  const files = () => {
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

  it("asks again what nobody accepted, two moves later", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    const before = copy();
    await first.app.stop();
    const second = await deploy(adapter, address("books"));
    await second.pass();
    await second.app.stop();
    const third = await deploy(adapter, address("contact"));
    await third.pass();
    expect(await third.asked()).toEqual(["books->contact"]);
    await third.app.stop();
    const restored = await deploy(before, address("contact"));
    expect(await restored.asked()).toEqual(["invoices->contact"]);
    await restored.pass(31);
    expect(await restored.held()).toEqual({ address: "invoices" });
  });

  it("asks again what nobody accepted, restored twice", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    const before = copy("before");
    const restored = copy("restored");
    await first.app.stop();
    const second = await deploy(adapter, address("contact"));
    await second.pass();
    await second.app.stop();
    for (const each of [before, restored]) {
      const again = await deploy(each, address("contact"));
      expect(await again.asked()).toEqual(["invoices->contact"]);
      await again.pass(31);
      expect(await again.held()).toEqual({ address: "invoices" });
      await again.app.stop();
    }
  });

  it("asks again what nobody accepted, past a restore of a copy with nothing to ask of", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    const empty = copy("empty");
    await first.order();
    const before = copy("before");
    await first.app.stop();
    const second = await deploy(adapter, address("contact"));
    await second.pass();
    await second.app.stop();
    const nothing = await deploy(empty, address("contact"));
    expect(await nothing.asked()).toEqual([]);
    await nothing.app.stop();
    const restored = await deploy(before, address("contact"));
    expect(await restored.asked()).toEqual(["invoices->contact"]);
    await restored.pass(31);
    expect(await restored.held()).toEqual({ address: "invoices" });
  });

  it("asks nothing again of a move accepted, two moves later", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    const before = copy();
    await first.app.stop();
    const second = await deploy(adapter, address("books"));
    await second.pass();
    await second.app.stop();
    const third = await deploy(adapter, address("contact"));
    await third.app.acceptPersonalDataChanges();
    await third.pass();
    await third.app.stop();
    const restored = await deploy(before, address("contact"));
    expect(await restored.asked()).toEqual([]);
    await restored.pass(31);
    expect(await restored.held()).toEqual({ address: null });
  });

  // Each starts in the first category, where the copy is taken, and does nothing of the walk before
  // the end but what a forgetting does, unless it says so.
  const forgetting = (...forget: readonly Category[]) => ({ forget });
  const moving = (email: Category, address: Category) => ({ email, address });
  it.each([
    [
      "reached nothing, the move undone since",
      moving("contact", "contact"),
      [
        moving("invoices", "contact"),
        forgetting("books"),
        moving("contact", "contact"),
        forgetting("contact"),
      ],
      { email: null, address: null },
    ],
    [
      "reached another field's values alone",
      moving("contact", "offers"),
      [
        moving("books", "invoices"),
        forgetting("books"),
        moving("offers", "offers"),
        forgetting("offers"),
      ],
      { email: "books", address: null },
    ],
    [
      "was of where the move waited to go, and accepted since",
      moving("books", "invoices"),
      [moving("books", "offers"), forgetting("offers"), "accept"],
      { email: "books", address: "offers" },
    ],
    [
      "was of where the move waited to go, undone since in part",
      moving("invoices", "invoices"),
      [
        moving("books", "invoices"),
        moving("contact", "books"),
        forgetting("contact"),
        moving("books", "contact"),
      ],
      { email: "books", address: "invoices" },
    ],
    [
      "found it kept where its move was accepted to leave",
      moving("contact", "invoices"),
      [
        forgetting("invoices"),
        moving("books", "offers"),
        "accept",
        forgetting("contact", "offers"),
        moving("offers", "contact"),
      ],
      { email: "books", address: null },
    ],
    [
      "saved what the walk had brought to a category its field left since",
      moving("offers", "invoices"),
      [
        moving("contact", "invoices"),
        "walk",
        moving("books", "invoices"),
        forgetting("contact"),
        moving("offers", "invoices"),
        forgetting("offers"),
      ],
      { email: "books", address: "invoices" },
    ],
    [
      "saved what had left for where the move waits since",
      moving("offers", "books"),
      [
        moving("contact", "offers"),
        forgetting("offers"),
        moving("books", "offers"),
        forgetting("contact"),
        moving("contact", "offers"),
        forgetting("contact"),
      ],
      { email: "books", address: "books" },
    ],
  ] as const)(
    "holds what the database it was copied from does, where a forgetting %s",
    async (_what, from, steps, expected) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const ordered = (fields: ReturnType<typeof moving>) => deploy(adapter, { fields });
      let fields = from as ReturnType<typeof moving>;
      let live = await ordered(fields);
      await live.order();
      const before = copy();
      for (const step of steps) {
        if (step === "accept") await live.app.acceptPersonalDataChanges();
        else if (step === "walk") await live.pass();
        else if ("forget" in step) await live.forget("c-1", ...step.forget);
        else {
          await live.app.stop();
          fields = step;
          live = await ordered(fields);
        }
      }
      await live.pass();
      expect(await live.held()).toEqual(expected);
      await live.app.stop();
      const restored = await deploy(before, { fields });
      await restored.pass();
      await restored.pass();
      expect(await restored.held()).toEqual(expected);
    },
  );

  // A value in `contact`, copied, which a deploy moves to `books`; one back, which waits; and the
  // person forgotten, whom the law keeps it of.
  const movedAndBack = async (
    ledger: Adapter,
    move: (
      deploy: ReturnType<typeof deployment>,
      adapter: Adapter,
    ) => Promise<{ readonly app: { readonly stop: () => Promise<void> } }>,
  ) => {
    const { adapter, copy } = files();
    const deploy = deployment(ledger);
    const first = await deploy(adapter, address("contact"));
    await first.order();
    const before = copy();
    await first.app.stop();
    await (await move(deploy, adapter)).app.stop();
    const back = await deploy(adapter, address("contact"));
    expect(await back.asked()).toEqual(["books->contact"]);
    await back.app.forget("c-1");
    await back.pass();
    const live = await back.held();
    await back.app.stop();
    const restored = await deploy(before, address("contact"));
    await restored.pass();
    return { live, restored: await restored.held() };
  };
  const kept = { live: { address: "books" }, restored: { address: "books" } };

  it("keeps what a walk moved before its process died, noting no more", async () => {
    const held = await movedAndBack(memory(), async (deploy, adapter) => {
      const moving = await deploy(dyingOnceSealed(adapter), address("books"));
      await moving.app.runUntilIdle().catch(() => {});
      return moving;
    });
    expect(held).toEqual(kept);
  });

  it("keeps what a walk moved among events it left whole, and forgets what it left there", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const upcast = (payload: Held) => ({ ...payload });
    const shape = (email: Category): Shape => ({ fields: { email, address: "contact" }, upcast });
    const first = await deploy(adapter, { fields: { email: "contact", address: "invoices" } });
    await first.order();
    const second = await deploy(adapter, shape("contact"));
    await second.order("c-2");
    await first.order("c-3");
    await first.app.stop();
    await second.pass();
    const before = copy();
    await second.app.stop();
    const third = await deploy(adapter, shape("books"));
    await third.pass();
    for (const customer of ["c-1", "c-3"]) {
      expect(await third.held(customer)).toEqual({ email: "contact", address: "invoices" });
    }
    await third.app.stop();
    const back = await deploy(adapter, shape("contact"));
    for (const customer of ["c-1", "c-2"]) await back.app.forget(customer);
    await back.pass();
    const held = ({ held }: typeof back) => Promise.all(["c-1", "c-2"].map(held));
    const live = await held(back);
    expect(live).toEqual([
      { email: null, address: "invoices" },
      { email: "books", address: null },
    ]);
    await back.app.stop();
    const restored = await deploy(before, shape("contact"));
    await restored.pass();
    expect(await held(restored)).toEqual(live);
  });

  // What tells the ones left whole is where they are and the newest of their versions.
  it.fails("keeps what a walk moved of an event in an older shape, between two it left whole", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const upcast = [
      (payload: Held) => ({ ...payload, address: "the address" }),
      (payload: Held) => ({ ...payload }),
    ];
    const shape = (email: Category): Shape => ({ fields: { email, address: "contact" }, upcast });
    const first = await deploy(adapter, { fields: { email: "contact" } });
    const second = await deploy(adapter, {
      fields: { email: "contact", address: "invoices" },
      upcast: upcast.slice(0, 1),
    });
    await second.order();
    await first.order("c-2");
    await second.order("c-3");
    await first.app.stop();
    await second.app.stop();
    const before = copy();
    const third = await deploy(adapter, shape("books"));
    await third.pass();
    await third.app.stop();
    const back = await deploy(adapter, shape("contact"));
    await back.app.forget("c-2");
    await back.pass();
    const live = await back.held("c-2");
    await back.app.stop();
    const restored = await deploy(before, shape("contact"));
    await restored.pass();
    expect([live, await restored.held("c-2")]).toEqual([
      { email: "books", address: null },
      { email: "books", address: null },
    ]);
  });

  it("keeps what a walk moved though the ledger holds its place from before", async () => {
    const ledger = memory();
    const held = await movedAndBack(ledger, async (deploy, adapter) => {
      await (await deploy(adapter, address("books"), stoppingLedger(ledger))).app.stop();
      const moving = await deploy(adapter, address("books"));
      await moving.pass();
      return moving;
    });
    expect(held).toEqual(kept);
  });

  it("asks from where the copy has the values of a field renamed since", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, address("invoices"));
    await first.order();
    await first.app.stop();
    const second = await deploy(adapter, address("books"));
    await second.pass();
    const before = copy();
    await second.app.stop();
    const renamed: Shape = {
      fields: { street: "contact" },
      upcast: (payload) => ({ street: payload.address }),
    };
    await (await deploy(adapter, renamed)).app.stop();
    const restored = await deploy(before, renamed);
    expect(await restored.asked()).toEqual(["books->contact"]);
    await restored.pass(31);
    expect(await restored.held()).toEqual({ address: "books" });
  });

  it("destroys the part of a value kept for another field, though its field moved since", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const upcast: Upcast = ({ addr }) => ({ street: `${addr}, street`, city: `${addr}, city` });
    const first = await deploy(adapter, { fields: { addr: "contact" } });
    await first.order();
    const taken = copy();
    await first.app.stop();
    const split = await deploy(adapter, { fields: { street: "books", city: "contact" }, upcast });
    await split.forget("c-1", "contact");
    await split.pass(0.01);
    expect(await split.held()).toEqual({ street: "books", city: null });
    await split.app.stop();
    const restored = await deploy(taken, { fields: { street: "books", city: "books" }, upcast });
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ street: "books", city: null });
    expect(await restored.exports("the addr, street")).toBe(true);
    expect(await restored.exports("the addr, city")).toBe(false);
  });

  it("destroys a value renamed twice, whatever else those deploys dropped", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const upcast: readonly Upcast[] = [
      ({ addr }) => ({ address: addr }),
      (payload) => ({ street: payload.address }),
      ({ street }) => ({ home: street }),
    ];
    const first = await deploy(adapter, { fields: { addr: "contact", name: "books" } });
    await first.order("c-2");
    await first.app.stop();
    const second = await deploy(adapter, {
      fields: { address: "contact" },
      upcast: upcast.slice(0, 1),
    });
    await second.order();
    await second.app.stop();
    const third = await deploy(adapter, {
      fields: { street: "contact" },
      upcast: upcast.slice(0, 2),
    });
    await third.pass(0.01);
    expect(await third.held()).toEqual({ street: "contact" });
    await third.app.stop();
    const last: Shape = { fields: { home: "contact" }, upcast };
    const live = await deploy(adapter, last);
    const taken = copy();
    await live.forget("c-1", "contact");
    await live.app.stop();
    const restored = await deploy(taken, last);
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ home: null });
    expect(await restored.exports("the address")).toBe(false);
  });

  describe("once its field was renamed as it moved to what the law keeps", () => {
    const taxed = { tax: "books" } as const;
    const before: Shape = { fields: { ...taxed, addr: "contact" } };
    const after: Shape = {
      fields: { ...taxed, address: "invoices" },
      upcast: ({ addr, ...rest }) => ({ ...rest, address: addr }),
    };

    it.each([
      ["nobody was forgotten", null],
      ["the person was forgotten", []],
      ["the category it left was forgotten", ["contact"]],
    ] as const)(
      "keeps the value past what the category it left kept it, when %s",
      async (_, forgotten) => {
        const { adapter, copy } = files();
        const deploy = deployment();
        const first = await deploy(adapter, before);
        await first.order();
        await first.pass(0.01);
        const taken = copy();
        await first.app.stop();
        const live = await deploy(adapter, after);
        await live.pass(0.01);
        if (forgotten !== null) await live.forget("c-1", ...forgotten);
        await live.pass(31);
        expect(await live.held()).toEqual({ tax: "books", address: "invoices" });
        expect(await live.exports("the addr")).toBe(true);
        await live.app.stop();
        const restored = await deploy(taken, after);
        await restored.pass();
        expect(await restored.held()).toEqual({ tax: "books", address: "invoices" });
        expect(await restored.exports("the addr")).toBe(true);
        expect(await restored.asked()).toEqual([]);
      },
    );
  });

  // Each of the first deploy's fields by the one it is renamed to.
  const renaming =
    (names: Readonly<Record<string, string>>): Upcast =>
    (payload) =>
      Object.fromEntries(
        Object.entries(payload).map(([field, value]) => [names[field] ?? field, value]),
      );
  const tookItsName = renaming({ address: "contact", tax: "address" });
  const both = renaming({ a: "x", b: "y" });
  const swapped = renaming({ a: "b", b: "a" });

  it.each<readonly [string, readonly Shape[], string, string | null]>([
    [
      "a name another value took",
      [
        { fields: { address: "contact", tax: "invoices" } },
        { fields: { contact: "contact", address: "invoices" }, upcast: tookItsName },
      ],
      "the address",
      "the tax",
    ],
    [
      "one of two names that changed at once",
      [
        { fields: { a: "contact", b: "books" } },
        { fields: { x: "invoices", y: "books" }, upcast: both },
      ],
      "the a",
      "the b",
    ],
    [
      "one of two names that changed at once, the other moved before",
      [
        { fields: { a: "contact", b: "offers" } },
        { fields: { a: "contact", b: "invoices" } },
        { fields: { x: "books", y: "invoices" }, upcast: both },
      ],
      "the a",
      "the b",
    ],
    [
      "a name that changed twice, as its field moved",
      [
        { fields: { a: "contact" } },
        { fields: { b: "receipts" }, upcast: renaming({ a: "b" }) },
        {
          fields: { c: "invoices" },
          upcast: [renaming({ a: "b" }), renaming({ b: "c" })],
        },
      ],
      "the a",
      null,
    ],
    [
      "two names swapped as both moved",
      [
        { fields: { a: "contact", b: "books" } },
        { fields: { a: "invoices", b: "receipts" }, upcast: swapped },
      ],
      "the a",
      "the b",
    ],
  ])(
    "forgets again under its own name what was forgotten before the deploy: %s",
    async (_, shapes, text, beside) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const [one, ...others] = shapes as [Shape, ...Shape[]];
      const first = await deploy(adapter, one);
      await first.order();
      await first.pass(0.01);
      const before = copy();
      await first.forget("c-1", "contact");
      await first.pass(0.01);
      let live = first;
      for (const shape of others) {
        await live.app.stop();
        live = await deploy(adapter, shape);
        await live.pass(0.01);
      }
      const held = await live.held();
      expect(await live.exports(text)).toBe(false);
      await live.app.stop();
      const restored = await deploy(before, others.at(-1) as Shape);
      await restored.pass(0.01);
      expect(await restored.exports(text)).toBe(false);
      await restored.pass(31);
      expect(await restored.held()).toEqual(held);
      expect(await restored.exports(text)).toBe(false);
      if (beside !== null) expect(await restored.exports(beside)).toBe(true);
    },
  );

  it.each<readonly [string, Shape, Shape]>([
    [
      "its field moved and was then renamed",
      { fields: { a: "receipts" } },
      { fields: { x: "invoices" }, upcast: renaming({ a: "x" }) },
    ],
    [
      "its field was renamed twice as it moved",
      { fields: { b: "receipts" }, upcast: renaming({ a: "b" }) },
      { fields: { x: "invoices" }, upcast: [renaming({ a: "b" }), renaming({ b: "x" })] },
    ],
  ])(
    "keeps what was out of the category when that was forgotten, once %s",
    async (_, then, now) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, { fields: { a: "contact" } });
      await first.order();
      await first.pass(0.01);
      const before = copy();
      await first.app.stop();
      const second = await deploy(adapter, then);
      await second.pass(0.01);
      await second.forget("c-1", "contact");
      await second.app.stop();
      const live = await deploy(adapter, now);
      await live.pass(0.01);
      expect(await live.held()).toEqual({ x: "invoices" });
      await live.app.stop();
      const restored = await deploy(before, now);
      await restored.pass(0.01);
      expect(await restored.held()).toEqual({ x: "invoices" });
      expect(await restored.exports("the a")).toBe(true);
    },
  );

  it("takes a value where its move waited once accepted, whatever else the deploy dropped", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, { fields: { old: "offers", tax: "receipts" } });
    await first.order();
    const before = copy();
    await first.app.stop();
    const renamed: Shape = { fields: { mail: "contact" }, upcast: ({ tax }) => ({ mail: tax }) };
    const live = await deploy(adapter, renamed);
    await live.forget("c-1", "contact");
    await live.app.stop();
    const restored = await deploy(before, renamed);
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ old: "offers", tax: "receipts" });
    expect(await restored.asked()).toContain("receipts->contact");
    await restored.app.acceptPersonalDataChanges();
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ mail: "contact" });
    expect(await restored.exports("the tax")).toBe(true);
  });

  it("forgets in the field that stayed what it also gives one that moved, as the database does", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, { fields: { email: "contact", addr: "contact" } });
    await first.order();
    await first.pass(0.01);
    const before = copy();
    await first.app.stop();
    const billed: Shape = {
      fields: { email: "contact", billing: "invoices" },
      upcast: ({ email, addr }) => ({ email, billing: `${addr}, ${email}` }),
    };
    const live = await deploy(adapter, billed);
    await live.forget("c-1", "contact");
    await live.pass(0.01);
    expect(await live.held()).toEqual({ email: null, billing: "invoices" });
    expect(await live.exports("the addr, the email")).toBe(true);
    await live.app.stop();
    const restored = await deploy(before, billed);
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ email: null, billing: "invoices" });
    expect(await restored.exports("the addr, the email")).toBe(true);
  });

  it("shows again in a read model, as the database does, what a redaction applied again rebuilds it with", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const moved = (to: Category): Shape => ({
      fields: { email: "contact", address: to },
      copied: true,
    });
    // The address each order of `c-1` shows, the first one's first.
    const shown = async ({ app }: Awaited<ReturnType<typeof deploy>>) =>
      (
        (await (
          app.queries as unknown as Record<string, () => Promise<readonly Copy[]>>
        ).copies?.()) ?? []
      )
        .filter(({ customerId }) => customerId === "c-1")
        .sort((one, other) => one.orderId.localeCompare(other.orderId))
        .map(({ address: held }) => held);
    const first = await deploy(adapter, moved("invoices"));
    await first.order();
    await first.pass(31);
    // The copy went with `contact`, its column's category, and the event's value is in force.
    expect(await first.held()).toEqual({ email: null, address: "invoices" });
    expect(await shown(first)).toEqual([null]);
    await first.order();
    await first.order("c-2");
    await first.app.stop();
    const second = await deploy(adapter, moved("contact"));
    await second.app.acceptPersonalDataChanges();
    await second.pass(0.01);
    expect(await second.held()).toEqual({ email: null, address: "contact" });
    expect(await shown(second)).toEqual([null, "the address"]);
    const before = copy();
    const { id, aggregateType, aggregateId, type } = await second.ordered("c-2");
    await second.app.redact("c-2", {
      events: [{ id, aggregateType, aggregateId, type, fields: ["email"] }] as never,
    });
    await second.pass(0.01);
    expect(await shown(second)).toEqual(["the address", "the address"]);
    await second.app.stop();

    const restored = await deploy(before, moved("contact"));
    await restored.pass(0.01);
    expect(await shown(restored)).toEqual(["the address", "the address"]);
    // It goes with the category, as any other copy does.
    await restored.forget("c-1", "contact");
    await restored.pass(0.01);
    expect(await restored.held()).toEqual({ email: null, address: null });
    expect(await shown(restored)).toEqual([null, null]);
  });

  it("applies a redaction the forget ledger holds once the move of what it would take along is accepted", async () => {
    const { adapter, copy } = files();
    const deploy = deployment();
    const first = await deploy(adapter, SHARED[0]);
    await first.order();
    const before = copy();
    await first.app.stop();
    const second = await deploy(adapter, labelled("invoices"));
    await second.pass();
    await second.redact("label");
    await second.app.stop();
    const restored = await deploy(before, SHARED[1]);
    await restored.pass();
    expect(await restored.asked()).toEqual(["invoices->contact"]);
    expect(await restored.held()).toEqual({ full: "invoices" });
    expect((await restored.app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });

    await restored.app.acceptPersonalDataChanges();
    await restored.pass();
    expect(await restored.held()).toEqual({ label: null, address: "contact" });
  });

  // `contact`, copied; then `invoices`, whose walk goes through none of the events, or the first of
  // them, and `contact` again, where both persons are forgotten.
  it.each([
    ["none", 0, [null, null]],
    ["the first", 1, ["invoices", null]],
  ] as const)(
    "forgets what was forgotten where it never left, the move undone with %s walked",
    async (_walked, events, expected) => {
      const { adapter, copy } = files();
      const deploy = deployment();
      const first = await deploy(adapter, address("contact"));
      await first.order("c-1");
      const { position } = await first.ordered("c-1");
      await first.order("c-2");
      const before = copy();
      await first.app.stop();
      const moved = await deploy(stoppingPast(adapter, position), address("invoices"));
      await moved.order("c-3");
      if (events > 0) await moved.app.runUntilIdle();
      await moved.app.stop();
      const back = await deploy(adapter, address("contact"));
      await back.app.runUntilIdle();
      for (const customer of ["c-1", "c-2"]) await back.forget(customer, "contact");
      await back.app.runUntilIdle();
      const heldIn = async ({ held }: typeof back) => [
        (await held("c-1")).address,
        (await held("c-2")).address,
      ];
      expect(await heldIn(back)).toEqual(expected);
      await back.app.stop();
      const restored = await deploy(before, address("contact"));
      await restored.pass();
      expect(await heldIn(restored)).toEqual(expected);
    },
  );
});

// An address made of two stored fields, beside one that stays where it is.
const JOINED: readonly [Shape, Shape] = [
  { fields: { taxId: "invoices", street: "books", city: "invoices" } },
  {
    fields: { taxId: "invoices", address: "contact" },
    upcast: ({ taxId, street, city }) => ({
      taxId,
      address: street === null || city === null ? null : `${street}, ${city}`,
    }),
  },
];

// A label and an address of one stored field, the label staying where it is.
const labelled = (category: Category): Shape => ({
  fields: { label: "invoices", address: category },
  upcast: ({ full }) => ({ label: full, address: full }),
});
const SHARED: readonly [Shape, Shape] = [{ fields: { full: "invoices" } }, labelled("contact")];

// A label made of a field its upcast cannot read gone beside that street, and an address that moves.
const UNSEALABLE: readonly [Shape, Shape] = [
  { fields: { full: "invoices", street: "invoices" } },
  {
    fields: { label: "invoices", address: "contact" },
    upcast: ({ full, street }) => ({
      label: street === "the street" ? (full as string).trim() : full,
      address: street,
    }),
  },
];

describe.each(adapters)(
  "a redaction of an event in an older shape while the move of one of its values waits, on %s",
  (_name, adapterOf) => {
    const deployed = async ([before, after]: readonly [Shape, Shape], forgotten: boolean) => {
      const adapter = adapterOf();
      const deploy = deployment();
      const first = await deploy(adapter, before);
      await first.order();
      if (forgotten) await first.app.forget("c-1");
      await first.app.stop();
      const second = await deploy(adapter, after);
      await second.pass();
      return { ...second, adapter, deploy };
    };
    const versionOf = ({ metadata }: StoredEvent) => metadata.schemaVersion;

    it.each([true, false])(
      "seals what it names alone, and leaves the rest until the move is accepted: forgotten before, %s",
      async (forgotten) => {
        const { app, redact, held, ordered, pass } = await deployed(JOINED, forgotten);
        await redact("taxId");
        await pass(31);
        expect(await held()).toEqual({ taxId: null, street: "books", city: "invoices" });
        expect(versionOf(await ordered())).toBe(1);

        await app.acceptPersonalDataChanges();
        await pass();
        expect(await held()).toEqual({ taxId: null, address: null });
        expect(versionOf(await ordered())).toBe(2);
      },
    );

    it("seals the value whose move waits", async () => {
      const { redact, held, pass } = await deployed(JOINED, false);
      await redact("address");
      await pass();
      expect(await held()).toEqual({ taxId: "invoices", street: null, city: null });
    });

    it("refuses one that would take with it a value whose move waits, until it is accepted or redacted too", async () => {
      const { app, redact, held, pass } = await deployed(SHARED, false);
      await expect(redact("label")).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringContaining(
          'redacting "label" would also change "address", and the event stays in the shape it is stored in while what it holds in "invoices" waits for its move to "contact" to be accepted: accept it, or redact "address" too',
        ),
      });
      expect(await held()).toEqual({ full: "invoices" });

      await app.acceptPersonalDataChanges();
      await pass(0);
      await redact("label");
      expect(await held()).toEqual({ label: null, address: "contact" });
    });

    it("refuses one its upcasts cannot read once sealed, naming the move that keeps it in that shape", async () => {
      const { redact, held } = await deployed(UNSEALABLE, false);
      await expect(redact("label")).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringMatching(
          /its upcasts cannot read "label" once what it comes from is gone, and the event stays .* to be accepted: accept it\b(?!, or)/,
        ),
      });
      expect(await held()).toEqual({ full: "invoices", street: "invoices" });
    });

    it("redacts both at once", async () => {
      const { redact, held } = await deployed(SHARED, false);
      await redact("label", "address");
      expect(await held()).toEqual({ full: null });
    });
  },
);
