import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { RetentionInput } from "../../contracts/duration.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const DAY = 86_400_000;
const START = new Date("2026-03-01T00:00:00.000Z");

interface Sealed {
  readonly $personal: { readonly person: string; readonly category: string; readonly key: string };
}

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

// Kept by law for years, and kept for a month on consent.
const categoriesOf = (retired: boolean) => ({
  invoices: {
    basis: "legal-obligation",
    retention: "6y",
    ...said,
    ...(retired ? { retired } : {}),
  },
  contact: { basis: "consent", retention: "30d", ...said },
});

// The category the address is marked in, `undefined` for the default one.
type Address = "invoices" | "contact" | undefined;

// How the address is named: `address`, `addr`, or `address` as an upcast renames `addr`.
type Named = "address" | "addr" | "renamed";

// The address of a reminder, which always fails, is stored as given in version 1 and trimmed by
// an upcast in version 2, or as it is renamed.
const registryOf = (address: Address, retired: boolean, remind: 1 | 2, named: Named): Registry => {
  const field = named === "addr" ? "addr" : "address";
  const marked = (personal: EventPayloadArgs["personal"], z: EventPayloadArgs["z"]) =>
    address === undefined
      ? personal(z.string())
      : personal(z.string(), { category: address as never });
  const renaming = (payload: { readonly addr?: unknown }) => {
    const { addr, ...rest } = payload;
    return { ...rest, address: addr };
  };
  return stamped({
    personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: categoriesOf(retired) },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                email: personal(z.string(), { category: "contact" as never }),
                [field]: marked(personal, z),
              }),
            evolve: () => ({}),
          },
        },
        ...(named === "renamed" ? { upcasts: { ordered: { upcasts: [renaming] } } } : {}),
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: unknown) => unknown> }) => [
                events.ordered?.({ email: "ada@example.com", [field]: "1 Main St" }),
              ],
            },
          },
          remind: {
            module: {
              payload: ({ z, notPersonal, personal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  [field]: marked(personal, z),
                }),
              handler: () => {
                throw new ValidationError("nobody is home", []);
              },
            },
            ...(named === "renamed"
              ? {
                  upcasts: {
                    upcasts: [
                      (payload: { readonly addr?: unknown }) => ({
                        ...renaming(payload),
                        address: `${payload.addr}`.trim(),
                      }),
                    ],
                  },
                }
              : remind === 2
                ? {
                    upcasts: {
                      upcasts: [
                        (payload: { customerId: string; address: unknown }) => ({
                          ...payload,
                          address: `${payload.address}`.trim(),
                        }),
                      ],
                    },
                  }
                : {}),
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;

interface Deploy {
  readonly address: Address;
  readonly retention?: RetentionInput;
  // Whether `invoices` is retired.
  readonly retired?: boolean;
  // The version of the reminder.
  readonly remind?: 1 | 2;
  readonly named?: Named;
}

const started = async (
  adapter: Adapter,
  { address: marked, retention, retired = false, remind: version = 1, named = "address" }: Deploy,
  clock: FixedClock = createFixedClock(START),
  store: Adapter = ledgerFor(adapter),
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(marked, retired, version, named),
    config: {
      storage: adapter,
      runtime: {
        personalData: {
          ...(retention === undefined ? {} : { retention }),
          forgetLedger: { store },
        },
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
  });
  stops.push(() => app.stop());
  const order = async (customerId: string): Promise<void> => {
    await (
      app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
    ).order?.({ customerId });
    await app.runUntilIdle();
  };
  const pass = async (days: number): Promise<void> => {
    clock.set(new Date(clock.now().getTime() + days * DAY));
    await app.runUntilIdle();
  };
  // The category the first order's address is sealed in, under either name, `null` once no key
  // opens it.
  const address = async (): Promise<string | null> => {
    const ordered = (await app.events.read({ limit: 1000 })).find(
      (event) => event.type === "Ordered",
    );
    if (ordered === undefined) throw new Error("c-1 ordered");
    const held = ordered.payload as { readonly address?: Sealed; readonly addr?: Sealed };
    const { $personal: sealed } = (held.address ?? held.addr) as Sealed;
    const keys = await (await adapter.createStorage()).personalKeys.list(sealed.person);
    return keys.some(({ key }) => key.fingerprint === sealed.key) ? sealed.category : null;
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  const remind = async (delay: string): Promise<void> => {
    await (
      app.commands as unknown as Record<
        string,
        (payload: object, options: object) => Promise<unknown>
      >
    ).remind?.(
      { customerId: "c-1", [named === "addr" ? "addr" : "address"]: " 1 Main St " },
      {
        delay,
      },
    );
  };
  // The reminder's address as stored, scheduled or dead lettered: the category it is sealed in,
  // `null` once no key opens it, and the version of its shape.
  const reminded = async () => {
    const storage = await adapter.createStorage();
    const [scheduled] = await storage.scheduler.list();
    const [letter] = await storage.deadLetterStore.list();
    const stored = scheduled ?? letter;
    if (stored === undefined) return null;
    const payload = (scheduled === undefined ? letter?.payload : scheduled.command.payload) as {
      readonly address?: Sealed;
      readonly addr?: Sealed;
    };
    const { $personal: sealed } = (payload.address ?? payload.addr) as Sealed;
    const keys = await storage.personalKeys.list(sealed.person);
    return {
      category: keys.some(({ key }) => key.fingerprint === sealed.key) ? sealed.category : null,
      schemaVersion: stored.schemaVersion ?? 1,
    };
  };
  return { app, clock, order, pass, address, forgotten, remind, reminded };
};

// The categories the database accepted the address's values in.
const acceptedFor = async (adapter: Adapter): Promise<readonly string[] | undefined> => {
  const declaration = await (await adapter.createStorage()).acceptedDeclaration.get();
  return Object.entries(declaration?.fields ?? {}).find(([id]) => id.endsWith(":address"))?.[1]
    .categories;
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a personal field moved to another category, on %s", (_name, adapterOf) => {
  type Started = Awaited<ReturnType<typeof started>>;
  // A customer of the first deploy, and the second one started over the same database.
  const moved = async (first: Deploy, second: Deploy, act = async (_: Started) => {}) => {
    const adapter = adapterOf();
    const before = await started(adapter, first);
    await before.order("c-1");
    await act(before);
    await before.app.stop();
    const after = await started(adapter, second, before.clock);
    await after.app.runUntilIdle();
    return { adapter, ...after };
  };

  it("keeps what moved to a category kept for less until the move is accepted", async () => {
    const { app, pass, address } = await moved({ address: "invoices" }, { address: "contact" });
    await pass(31);
    expect(await address()).not.toBeNull();
    expect(await app.personalDataChanges()).toEqual([
      expect.objectContaining({
        category: "contact",
        moved: {
          from: "invoices",
          fields: ["customer.Ordered.address", "customer.Remind.address"],
        },
        retention: { accepted: "6y", declared: "30d" },
        erasedBy: ["requested", "objection", "tenant"],
      }),
    ]);

    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await address()).toBeNull();
    expect(await app.personalDataChanges()).toEqual([]);
  });

  it("keeps what the law keeps of a person forgotten before the move until it is accepted", async () => {
    const { app, address, forgotten, pass } = await moved(
      { address: "invoices" },
      { address: "contact" },
      async ({ app: old }) => {
        await old.forget("c-1");
      },
    );
    expect(await address()).not.toBeNull();
    expect(await forgotten()).toHaveLength(1);

    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await address()).toBeNull();
  });

  it("keeps in a forgetting what the category it came from exempts until the move is accepted", async () => {
    const { app, address } = await moved({ address: "invoices" }, { address: "contact" });
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await address()).not.toBeNull();
  });

  it("moves at once, with nothing to accept, to a category that keeps as much", async () => {
    const { app, pass, address } = await moved({ address: "contact" }, { address: "invoices" });
    expect(await app.personalDataChanges()).toEqual([]);
    await pass(31);
    expect(await address()).not.toBeNull();
  });

  it("waits for a move out of the default category to one kept for less", async () => {
    const { app, pass, address } = await moved(
      { address: undefined, retention: "1y" },
      { address: "contact", retention: "1y" },
    );
    expect(await app.personalDataChanges()).toMatchObject([
      { category: "contact", moved: { from: "default" }, retention: { accepted: "1y" } },
    ]);
    await pass(31);
    expect(await address()).not.toBeNull();
  });

  it("keeps the acceptance of a move after a restore of a copy from before it", async () => {
    const adapter = adapterOf();
    const first = await started(adapter, { address: "invoices" });
    await first.order("c-1");
    await first.app.stop();
    const storage = await adapter.createStorage();
    const copy = (await storage.acceptedDeclaration.get()) as AcceptedDeclaration;
    const second = await started(adapter, { address: "contact" }, first.clock);
    await second.app.acceptPersonalDataChanges();
    await second.app.stop();
    await storage.transact((transaction) => transaction.acceptedDeclaration.put(copy));

    const again = await started(adapter, { address: "contact" }, first.clock);
    expect(await again.app.personalDataChanges()).toEqual([]);
  });

  it("destroys nothing an instance of the earlier code still running keeps the moved field for", async () => {
    const adapter = adapterOf();
    const earlier = await started(adapter, { address: "invoices" });
    await earlier.order("c-1");
    const later = await started(adapter, { address: "contact" }, earlier.clock);
    await later.app.runUntilIdle();
    await earlier.pass(31);
    expect(await earlier.address()).not.toBeNull();
    await earlier.app.forget("c-1");
    await earlier.app.runUntilIdle();
    expect(await later.address()).not.toBeNull();
  });
  it("counts whose moved data accepting destroys, and lists it in the status", async () => {
    const { app, pass } = await moved({ address: "invoices" }, { address: "contact" });
    await pass(31);
    expect((await app.previewPersonalDataChanges()).changes).toMatchObject([
      { category: "contact", moved: { from: "invoices" }, persons: 1, restricted: 0 },
    ]);
    expect((await app.status()).personalDataChanges).toMatchObject([
      { category: "contact", moved: { from: "invoices" } },
    ]);
  });

  it("counts the person forgotten before the move whose moved data accepting destroys", async () => {
    const { app } = await moved(
      { address: "invoices" },
      { address: "contact" },
      async ({ app: old }) => {
        await old.forget("c-1");
      },
    );
    expect((await app.previewPersonalDataChanges()).changes).toMatchObject([{ persons: 1 }]);
  });

  it("accepts a move to a category that keeps as much at once, and keeps nothing where it came from past a forgetting", async () => {
    const { adapter, app, address } = await moved({ address: "contact" }, { address: "invoices" });
    expect(await acceptedFor(adapter)).toEqual(["invoices"]);
    await app.forget("c-1");
    expect(await address()).toBe("invoices");
    // Contact, which the address left, keeps nothing past the forgetting.
    const keys = await (await adapter.createStorage()).personalKeys.list("c-1");
    expect(keys.map(({ category }) => category)).toEqual(["invoices"]);
  });

  it("forgets at a forgetting what the category moved to holds of its own, keeping the moved values where they were", async () => {
    const { adapter, app, order, address } = await moved(
      { address: "invoices" },
      { address: "contact" },
    );
    await order("c-1");
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await address()).toBe("invoices");
    const keys = await (await adapter.createStorage()).personalKeys.list("c-1");
    expect(keys.map(({ category }) => category)).toEqual(["invoices"]);
  });

  it("waits for a move into the default category from one kept by law", async () => {
    const { app, address } = await moved(
      { address: "invoices", retention: "1y" },
      { address: undefined, retention: "1y" },
    );
    expect(await app.personalDataChanges()).toMatchObject([
      {
        category: "default",
        moved: { from: "invoices" },
        erasedBy: ["requested", "objection", "tenant"],
      },
    ]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await address()).not.toBeNull();
  });

  it("waits for a move out of a category retired with it to one kept for less", async () => {
    const { app, pass, address } = await moved(
      { address: "invoices" },
      { address: "contact", retired: true },
    );
    expect(await app.personalDataChanges()).toMatchObject([
      { category: "contact", moved: { from: "invoices" } },
    ]);
    await pass(31);
    expect(await address()).not.toBeNull();
    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await address()).toBeNull();
  });

  it("destroys nothing after a restore while the ledger that holds what was accepted cannot be read", async () => {
    const adapter = adapterOf();
    const first = await started(adapter, { address: "invoices" });
    await first.order("c-1");
    await first.app.stop();
    const storage = await adapter.createStorage();
    const copy = (await storage.acceptedDeclaration.get()) as AcceptedDeclaration;
    const second = await started(adapter, { address: "contact" }, first.clock);
    await second.app.runUntilIdle();
    await second.app.stop();
    // A copy from before the move, whose field the walk moved since, taken back.
    await storage.transact((transaction) => transaction.acceptedDeclaration.put(copy));
    let down = true;
    const kept = ledgerFor(adapter);
    const ledger: Adapter = {
      ...kept,
      createForgetLedger: async (args) => {
        const opened = await kept.createForgetLedger(args);
        return {
          ...opened,
          readMark: (name) =>
            down && name.startsWith("personal-data:declaration")
              ? Promise.reject(new Error("the ledger is down"))
              : opened.readMark(name),
        };
      },
    };
    first.clock.set(new Date(first.clock.now().getTime() + 31 * DAY));
    await expect(
      started(adapter, { address: "contact" }, first.clock, ledger),
    ).rejects.toMatchObject({ code: "FORGET_LEDGER_UNRECONCILED" });

    down = false;
    const { app, address, pass } = await started(
      adapter,
      { address: "contact" },
      first.clock,
      ledger,
    );
    await pass(1);
    expect(await address()).not.toBeNull();
    expect(await app.personalDataChanges()).toMatchObject([{ moved: { from: "invoices" } }]);
  });

  it("destroys nothing after a restore under a running app while the database cannot take what the ledger holds", async () => {
    const adapter = adapterOf();
    const first = await started(adapter, { address: "invoices" });
    await first.order("c-1");
    const storage = await adapter.createStorage();
    const copy = (await storage.acceptedDeclaration.get()) as AcceptedDeclaration;
    await first.app.stop();
    const lock = { locked: false };
    const locking: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            opened.transact((transaction) =>
              work({
                ...transaction,
                acceptedDeclaration: {
                  ...transaction.acceptedDeclaration,
                  put: (declaration) =>
                    lock.locked
                      ? Promise.reject(new Error("the database is locked"))
                      : transaction.acceptedDeclaration.put(declaration),
                },
              }),
            ),
        };
      },
    };
    const { app, pass, address } = await started(
      locking,
      { address: "contact" },
      first.clock,
      ledgerFor(adapter),
    );
    await app.runUntilIdle();
    await storage.transact((transaction) => transaction.acceptedDeclaration.put(copy));
    lock.locked = true;
    await app.restored();
    await pass(31);
    expect(await address()).not.toBeNull();
    await expect(app.forget("c-1")).rejects.toThrow("the database is locked");

    lock.locked = false;
    await pass(1);
    expect(await address()).not.toBeNull();
    expect(await app.personalDataChanges()).toHaveLength(1);
  });

  it("moves what it left where it was after a walk that stopped before noting it", async () => {
    const adapter = adapterOf();
    const before = await started(adapter, { address: "invoices" });
    await before.order("c-1");
    await before.app.forget("c-1");
    await before.app.stop();
    const fault = { armed: true };
    const failing: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const opened = await adapter.createStorage(...args);
        return {
          ...opened,
          transact: (work) =>
            opened.transact((transaction) =>
              work({
                ...transaction,
                checkpointStore: {
                  ...transaction.checkpointStore,
                  set: (row, position) => {
                    if (fault.armed && row.endsWith(":waiting")) {
                      fault.armed = false;
                      return Promise.reject(new Error("the process stopped"));
                    }
                    return transaction.checkpointStore.set(row, position);
                  },
                },
              }),
            ),
        };
      },
    };
    const { app, pass, address } = await started(
      failing,
      { address: "contact" },
      before.clock,
      ledgerFor(adapter),
    );
    await app.runUntilIdle();
    expect(fault.armed).toBe(false);
    await pass(1);
    expect(await address()).not.toBeNull();

    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await address()).toBeNull();
  });

  it("records no walk sealed every value under the new marks while one waits where it was", async () => {
    const { adapter, app, pass } = await moved(
      { address: "invoices" },
      { address: "contact" },
      async ({ app: old }) => {
        await old.forget("c-1");
      },
    );
    const sealed = async () =>
      (
        await (
          await adapter.createStorage()
        ).eventStore.marksOf({
          aggregateType: "customer",
          type: "Ordered",
        })
      ).map(({ sealedThrough }) => sealedThrough !== null);
    // Past the lease of the earlier code, the walk catches up alone.
    await pass(1);
    expect(await sealed()).toEqual([true, false]);

    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await sealed()).toEqual([false, true]);
  });

  it.each([
    ["scheduled, stored in an older shape", 2, "90d", 0],
    ["dead lettered, stored in an older shape", 2, "1d", 2],
    ["dead lettered", 1, "1d", 2],
  ] as const)(
    "keeps a reminder's moved address where it was until the move is accepted, %s",
    async (_shape, remind, delay, ran) => {
      const adapter = adapterOf();
      const before = await started(adapter, { address: "invoices" });
      await before.order("c-1");
      await before.remind(delay);
      await before.pass(ran);
      await before.app.stop();
      before.clock.set(new Date(before.clock.now().getTime() + DAY));
      const after = await started(adapter, { address: "contact", remind }, before.clock);
      await after.app.runUntilIdle();
      await after.pass(31);
      expect(await after.reminded()).toEqual({ category: "invoices", schemaVersion: 1 });

      await after.app.acceptPersonalDataChanges();
      await after.pass(1);
      expect((await after.reminded())?.category).not.toBe("invoices");
    },
  );

  it("keeps a moved value while an instance of the earlier code starts again, and moves it once the move is accepted", async () => {
    const adapter = adapterOf();
    const before = await started(adapter, { address: "invoices" });
    await before.order("c-1");
    await before.app.forget("c-1");
    await before.app.stop();
    const later = await started(adapter, { address: "contact" }, before.clock);
    expect(await acceptedFor(adapter)).toEqual(["invoices", "contact"]);
    const earlier = await started(adapter, { address: "invoices" }, before.clock);
    expect(await acceptedFor(adapter)).toEqual(["invoices"]);
    await earlier.app.stop();
    await later.app.runUntilIdle();
    await later.pass(1);
    expect(await later.address()).toBe("invoices");

    expect(await later.app.personalDataChanges()).toMatchObject([
      { category: "contact", moved: { from: "invoices" } },
    ]);
    await later.app.acceptPersonalDataChanges();
    await later.pass(1);
    expect(await later.address()).toBeNull();
  });

  it.each([
    ["an event", false],
    ["a scheduled command", true],
  ] as const)(
    "keeps what a field renamed as it moved holds in %s until the move is accepted, past a forgetting or the new category's retention",
    async (_of, scheduled) => {
      const adapter = adapterOf();
      const before = await started(adapter, { address: "invoices", named: "addr" });
      await before.order("c-1");
      if (scheduled) await before.remind("90d");
      // A forgetting takes the person's scheduled commands with it: the command's person stays.
      if (!scheduled) await before.app.forget("c-1");
      await before.app.stop();
      before.clock.set(new Date(before.clock.now().getTime() + DAY));
      const after = await started(adapter, { address: "contact", named: "renamed" }, before.clock);
      await after.app.runUntilIdle();
      await after.pass(31);
      expect(await after.app.personalDataChanges()).toMatchObject([
        { category: "contact", moved: { from: "invoices" } },
      ]);
      expect(await after.address()).toBe("invoices");
      expect((await after.reminded())?.category ?? null).toBe(scheduled ? "invoices" : null);

      await after.app.acceptPersonalDataChanges();
      await after.pass(1);
      expect(await after.address()).toBeNull();
      expect((await after.reminded())?.category ?? null).toBeNull();
    },
  );

  it("moves what it left where it was once an instance of the same code accepts the move", async () => {
    const adapter = adapterOf();
    const before = await started(adapter, { address: "invoices" });
    await before.order("c-1");
    await before.app.forget("c-1");
    await before.app.stop();
    const one = await started(adapter, { address: "contact" }, before.clock);
    await one.app.runUntilIdle();
    const other = await started(adapter, { address: "contact" }, before.clock);
    expect(await one.address()).not.toBeNull();
    await other.app.acceptPersonalDataChanges();
    await one.pass(1);
    expect(await one.address()).toBeNull();
  });
});
