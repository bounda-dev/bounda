import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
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
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const DAY = 86_400_000;
const START = new Date("2026-03-01T00:00:00.000Z");

interface Sealed {
  readonly $personal: { readonly person: string; readonly category: string; readonly key: string };
}

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };

// Kept by law for years, as long or for one, for a month on consent, and for years past whatever
// the person asks but an objection.
const categoriesOf = (retired: boolean) => ({
  invoices: {
    basis: "legal-obligation",
    retention: "6y",
    ...said,
    ...(retired ? { retired } : {}),
  },
  books: { basis: "legal-obligation", retention: "6y", ...said },
  receipts: { basis: "legal-obligation", retention: "1y", ...said },
  contact: { basis: "consent", retention: "30d", ...said },
  news: { basis: "consent", retention: "30d", ...said },
  census: { basis: "public-task", retention: "6y", ...said },
});

// The category the address is marked in, `undefined` for the default one.
type Address = "invoices" | "books" | "receipts" | "contact" | "news" | "census" | undefined;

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
  // A database in a file wraps its keys.
  keys: Partial<ReturnType<typeof createTestKeys>> = {},
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(marked, retired, version, named),
    config: {
      storage: adapter,
      runtime: {
        personalData: {
          ...(retention === undefined ? {} : { retention }),
          ...keys,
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

// One that runs while the app works, as outside a test: a forgetting keeps a key after it is asked.
const runningClock = (): FixedClock => {
  const clock = createFixedClock(START);
  const still = clock.now;
  clock.now = () => {
    clock.advance(1);
    return still();
  };
  return clock;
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
    const before = await started(adapter, first, runningClock());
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

  const forgetting =
    (categories?: readonly string[]) =>
    async ({ app }: Started): Promise<void> => {
      await app.forget("c-1", categories === undefined ? {} : { categories: categories as never });
    };
  const keyOf = async (adapter: Adapter, category: string) =>
    (await (await adapter.createStorage()).personalKeys.list("c-1")).filter(
      (key) => key.category === category,
    );

  it("goes on keeping what a forgetting kept in a category that keeps as much, with nothing to accept, until its retention ends", async () => {
    const { adapter, app, pass, address, forgotten } = await moved(
      { address: "invoices" },
      { address: "books" },
      forgetting(),
    );
    expect(await app.personalDataChanges()).toEqual([]);
    expect(await address()).toBe("books");
    const [left] = await keyOf(adapter, "invoices");
    const keys = await keyOf(adapter, "books");
    expect(left?.retainedSince).not.toBeNull();
    expect(keys).toEqual([
      expect.objectContaining({
        retainedSince: left?.retainedSince,
        lastActiveAt: left?.lastActiveAt,
      }),
    ]);
    expect(await forgotten()).toHaveLength(1);

    await pass(6 * 365);
    expect(await address()).toBe("books");
    await pass(3);
    expect(await address()).toBeNull();
    expect((await forgotten()).slice(1).flatMap(({ expired }) => expired)).toContain("books");
  });

  it("keeps in force what it was, whatever a forgetting did before to the category it moves to", async () => {
    const { adapter, address } = await moved(
      { address: "invoices" },
      { address: "books" },
      forgetting(["books"]),
    );
    expect(await address()).toBe("books");
    expect(await keyOf(adapter, "books")).toMatchObject([{ retainedSince: null }]);
  });

  it("goes by what a forgetting did to the category once it is the field's, though its value was not moved yet", async () => {
    const { adapter, app, pass, address } = await moved(
      { address: "invoices" },
      { address: "contact" },
    );
    expect(await address()).toBe("invoices");
    await app.acceptPersonalDataChanges();
    await app.forget("c-1", { categories: ["contact"] as never });
    await pass(1);
    expect(await address()).toBeNull();
    expect(await keyOf(adapter, "contact")).toEqual([]);
  });

  it("keeps what the law keeps of a forgetting asked after the deploy, before the value was moved", async () => {
    for (const [before, after] of [
      [async () => {}, { categories: ["books"] }],
      [async () => {}, {}],
      [forgetting(), { objection: true }],
    ] as const) {
      const adapter = adapterOf();
      const first = await started(adapter, { address: "invoices" }, runningClock());
      await first.order("c-1");
      await before(first);
      await first.app.stop();
      const { app, address, pass } = await started(adapter, { address: "books" }, first.clock);
      await app.forget("c-1", after as never);
      await pass(1);
      expect(await address()).toBe("books");
      expect(await keyOf(adapter, "books")).toMatchObject([{ retainedSince: expect.any(String) }]);
      await pass(6 * 365 + 3);
      expect(await address()).toBeNull();
    }
  });

  // Started over the first one's database with the address moved, its worker yet to run.
  const deployed = async (first: Deploy, second: Deploy, act = async (_: Started) => {}) => {
    const adapter = adapterOf();
    const before = await started(adapter, first, runningClock());
    await before.order("c-1");
    await act(before);
    await before.app.stop();
    return { adapter, ...(await started(adapter, second, before.clock)) };
  };

  it("leaves in force what had moved by a forgetting of the category it left, before the value was moved", async () => {
    const { adapter, app, pass, address } = await deployed(
      { address: "contact" },
      { address: "invoices" },
    );
    expect(await address()).toBe("contact");
    await app.forget("c-1", { categories: ["contact"] as never });
    expect(await address()).toBe("invoices");
    expect(await keyOf(adapter, "contact")).toEqual([]);
    expect(await keyOf(adapter, "invoices")).toMatchObject([{ retainedSince: null }]);
    await pass(1);
    expect(await address()).toBe("invoices");
  });

  it("moves back, once its deploy is undone, what a forgetting moved before the walk", async () => {
    const { adapter, app, clock, address } = await deployed(
      { address: "invoices" },
      { address: "books" },
    );
    await app.forget("c-1", { categories: ["contact"] as never });
    expect(await address()).toBe("books");
    await app.stop();
    const undone = await started(adapter, { address: "invoices" }, clock);
    await undone.pass(1);
    expect(await undone.address()).toBe("invoices");
  });

  it("is left in force by the walk of earlier code running beside, its old category forgotten since", async () => {
    const adapter = adapterOf();
    const earlier = await started(adapter, { address: "contact" }, runningClock());
    await earlier.order("c-1");
    const { app, pass, address } = await started(adapter, { address: "news" }, earlier.clock);
    await app.forget("c-1", { categories: ["contact"] as never });
    expect(await address()).toBe("news");
    await earlier.pass(0.001);
    await earlier.app.stop();
    await pass(0.01);
    expect(await address()).toBe("news");
  });

  it("forgets a person newer code, deployed beside, wrote an event of", async () => {
    const { adapter, app, clock, pass, address } = await deployed(
      { address: "contact", named: "addr" },
      { address: "receipts", named: "addr" },
    );
    await pass(1);
    const newer = await started(adapter, { address: "receipts", named: "renamed" }, clock);
    await newer.order("c-1");
    await newer.app.stop();
    await app.forget("c-1", { categories: ["contact"] as never });
    expect(await keyOf(adapter, "contact")).toEqual([]);
    expect(await address()).toBe("receipts");
  });

  it("destroys nothing of what had moved when the app stood stopped past the retention it left", async () => {
    const { adapter, pass, address } = await deployed(
      { address: "contact" },
      { address: "invoices" },
      async ({ clock }) => clock.set(new Date(clock.now().getTime() + 31 * DAY)),
    );
    await pass(0);
    expect(await keyOf(adapter, "contact")).toEqual([]);
    expect(await address()).toBe("invoices");
    await pass(6 * 365 - 40);
    expect(await address()).toBe("invoices");
  });

  it("destroys what a forgetting asked before the move reached, and not what was written after it", async () => {
    const adapter = adapterOf();
    const first = await started(adapter, { address: "contact" }, runningClock());
    await first.order("c-1");
    const [key] = await keyOf(adapter, "contact");
    const ledger = await ledgerFor(adapter).createForgetLedger({ tenant: "default" });
    // Its commit never came: the process stopped in between.
    await ledger.append([
      {
        personId: "c-1",
        categories: ["contact"],
        eventId: "asked",
        forgottenAt: first.clock.now().toISOString(),
        reason: "requested",
        fingerprints: [key?.key.fingerprint as string],
        committed: false,
      },
    ]);
    await first.order("c-1");
    await first.app.stop();
    const { app, pass } = await started(adapter, { address: "invoices" }, first.clock);
    // Past the time another instance is given to commit it.
    await pass(1);
    const held = await keyOf(adapter, "invoices");
    const ordered = (await app.events.read({ limit: 1000 })).filter(
      ({ type }) => type === "Ordered",
    );
    expect(
      ordered.map(({ payload }) => {
        const { $personal: sealed } = (payload as { readonly address: Sealed }).address;
        return held.some(({ key }) => key.fingerprint === sealed.key);
      }),
    ).toEqual([false, true]);
  });

  // Asked of another copy of the database, whose key of the category this one never had.
  it.each([
    ["destroys", "contact", "invoices", [null, "contact"]],
    ["keeps", "invoices", "contact", ["kept", "invoices"]],
  ] as const)(
    "%s what a forgetting of the category it moved to reached, and leaves what the person gave since",
    async (_does, into, from, expected) => {
      const { adapter, app, pass, clock, order, forgotten } = await deployed(
        { address: from },
        { address: into },
      );
      await app.acceptPersonalDataChanges();
      await pass(1);
      const ledger = await ledgerFor(adapter).createForgetLedger({ tenant: "default" });
      await ledger.append([
        {
          personId: "c-1",
          categories: [into],
          eventId: "asked",
          forgottenAt: clock.now().toISOString(),
          reason: "requested",
          fingerprints: ["elsewhere"],
        },
      ]);
      clock.set(new Date(clock.now().getTime() + DAY));
      await order("c-1");
      await app.restored();
      await pass(1);
      const held = await (await adapter.createStorage()).personalKeys.list("c-1");
      const ordered = (await app.events.read({ limit: 1000 })).filter(
        ({ type }) => type === "Ordered",
      );
      expect(
        ordered.map(({ payload }) => {
          const { $personal: sealed } = (payload as { readonly address: Sealed }).address;
          const under = held.find(({ key }) => key.fingerprint === sealed.key);
          if (under === undefined) return null;
          return under.retainedSince === null ? sealed.category : "kept";
        }),
      ).toEqual(expected);
      // By that forgetting alone, with no retention to finish it.
      expect(await forgotten()).toHaveLength(1);
    },
  );

  // As the ledger holds one the database lacks.
  const askedAgain = async (
    adapter: Adapter,
    {
      at,
      ...entry
    }: { readonly at: string; readonly categories: readonly string[] } & Partial<{
      readonly reason: "requested" | "objection";
      readonly fingerprints: readonly string[];
    }>,
  ): Promise<void> => {
    const ledger = await ledgerFor(adapter).createForgetLedger({ tenant: "default" });
    await ledger.append([
      {
        personId: "c-1",
        eventId: "asked",
        forgottenAt: at,
        reason: "requested",
        fingerprints: ["elsewhere"],
        ...entry,
      },
    ]);
  };

  it("applies no forgetting again to a person whose values were all written after it was asked", async () => {
    const adapter = adapterOf();
    const first = await started(adapter, { address: "contact" }, runningClock());
    await first.order("c-2");
    await first.app.stop();
    const { app, clock, order, pass, forgotten } = await started(
      adapter,
      { address: "invoices" },
      first.clock,
    );
    await pass(1);
    await askedAgain(adapter, { at: clock.now().toISOString(), categories: ["invoices"] });
    clock.set(new Date(clock.now().getTime() + DAY));
    await order("c-1");
    await app.restored();
    await pass(1);
    expect(await forgotten()).toEqual([]);
    expect(await keyOf(adapter, "invoices")).toMatchObject([{ retainedSince: null }]);
  });

  it("says nothing of a category forgotten again whose key was given to the person since", async () => {
    const { adapter, app, clock, order, pass, forgotten } = await deployed(
      { address: "contact" },
      { address: "census" },
    );
    await pass(1);
    await askedAgain(adapter, {
      at: clock.now().toISOString(),
      categories: ["census"],
      reason: "objection",
    });
    clock.set(new Date(clock.now().getTime() + DAY));
    await order("c-1");
    await app.restored();
    await pass(1);
    expect(await forgotten()).toMatchObject([{ categories: [], retained: [], whole: false }]);
    expect(await keyOf(adapter, "census")).toMatchObject([{ retainedSince: null }]);
  });

  it("ends again what an objection ended, whatever the category its field moved to since would keep", async () => {
    const { adapter, app, address, pass } = await deployed(
      { address: "census" },
      { address: "receipts" },
      async (before) => {
        await forgetting(["census"])(before);
        expect(await before.address()).toBe("census");
      },
    );
    const [kept] = await keyOf(adapter, "census");
    expect(kept?.retainedSince).toEqual(expect.any(String));
    await askedAgain(adapter, {
      at: kept?.retainedSince as string,
      categories: ["census"],
      reason: "objection",
      fingerprints: [kept?.key.fingerprint as string],
    });
    await app.restored();
    await pass(1);
    expect(await address()).toBeNull();
  });

  it("leaves what waited in the category its field had left when the one it moved to was forgotten, and destroys what was written in that one", async () => {
    const { adapter, app, clock, order, pass } = await moved(
      { address: "invoices" },
      { address: "contact" },
    );
    await order("c-1");
    const at = clock.now().toISOString();
    await pass(1);
    await app.acceptPersonalDataChanges();
    await pass(1);
    const [held] = await keyOf(adapter, "contact");
    await askedAgain(adapter, {
      at,
      categories: ["contact"],
      fingerprints: [held?.key.fingerprint as string],
    });
    await app.restored();
    await pass(1);
    const keys = await keyOf(adapter, "contact");
    const ordered = (await app.events.read({ limit: 1000 })).filter(
      ({ type }) => type === "Ordered",
    );
    expect(
      ordered.map(({ payload }) => {
        const { $personal: sealed } = (payload as { readonly address: Sealed }).address;
        return keys.some(({ key }) => key.fingerprint === sealed.key);
      }),
    ).toEqual([true, false]);
  });

  // Written past the runtime: what a payload carried in may be sealed for another person.
  it.each(["now", "again"] as const)(
    "leaves to another person what the event of one forgotten %s holds of theirs",
    async (when) => {
      const adapter = adapterOf();
      const first = await started(adapter, { address: "contact" }, runningClock());
      await first.order("c-2");
      await first.order("c-1");
      const { eventStore, personalKeys } = await adapter.createStorage();
      const read = async () =>
        (await eventStore.readByPerson({ person: "c-1", afterPosition: 0, limit: 10 })).filter(
          ({ type }) => type === "Ordered",
        );
      const [theirs] = (
        await eventStore.readByPerson({ person: "c-2", afterPosition: 0, limit: 1 })
      ).map(({ payload }) => (payload as { readonly address: Sealed }).address);
      const [own] = await read();
      await eventStore.reseal([
        {
          position: own?.position as number,
          payload: { ...(own?.payload as object), address: theirs },
          person: "c-1",
        },
      ]);
      await first.app.stop();
      const { app, clock, pass } = await started(adapter, { address: "invoices" }, first.clock);
      if (when === "now") await app.forget("c-1", { categories: ["contact"] as never });
      else {
        const [held] = await keyOf(adapter, "contact");
        await askedAgain(adapter, {
          at: clock.now().toISOString(),
          categories: ["contact", "invoices"],
          fingerprints: [held?.key.fingerprint as string],
        });
        await app.restored();
      }
      await pass(1);
      const [event] = await read();
      expect(event?.payload).toMatchObject({ address: theirs });
      expect(await personalKeys.find("c-2", theirs?.$personal.key as string)).toMatchObject({
        retainedSince: null,
      });
    },
  );

  it("leaves what a forgetting kept to the term of a category that keeps it for less, once accepted", async () => {
    const { app, pass, address, forgotten } = await moved(
      { address: "invoices" },
      { address: "receipts" },
      forgetting(),
    );
    expect(await address()).toBe("invoices");
    expect((await app.previewPersonalDataChanges()).changes).toMatchObject([
      { category: "receipts", moved: { from: "invoices" }, persons: 0, restricted: 0 },
    ]);
    await app.acceptPersonalDataChanges();
    await pass(1);
    expect(await address()).toBe("receipts");
    await pass(360);
    expect(await address()).toBe("receipts");
    await pass(5);
    expect(await address()).toBeNull();
    expect((await forgotten()).at(-1)).toMatchObject({
      reason: "retention",
      expired: ["receipts"],
    });
  });

  it("counts whom accepting a move would have forgotten at once, and whom a restriction of the category holds", async () => {
    const previewed = async (
      deploy: Deploy,
      days: number,
      act: (one: Started) => Promise<void>,
    ): Promise<readonly [persons: number, restricted: number, went: boolean]> => {
      const { app, pass, address } = await moved({ address: "invoices" }, deploy, act);
      await pass(days);
      const change = (await app.previewPersonalDataChanges()).changes.find((one) => one.moved);
      await app.acceptPersonalDataChanges();
      await pass(1);
      return [change?.persons ?? -1, change?.restricted ?? -1, (await address()) === null];
    };
    const restricting =
      (categories: readonly string[]) =>
      async ({ app }: Started): Promise<void> => {
        await app.restrict("c-1", {
          ground: "accuracy-contested",
          categories: categories as never,
        });
      };
    const both =
      (...acts: readonly ((one: Started) => Promise<void>)[]) =>
      async (one: Started): Promise<void> => {
        for (const act of acts) await act(one);
      };
    // In force, and kept, in a category that keeps past a forgetting: by their retention alone.
    expect(await previewed({ address: "receipts" }, 1, async () => {})).toEqual([0, 0, false]);
    expect(await previewed({ address: "receipts" }, 1, forgetting())).toEqual([0, 0, false]);
    expect(await previewed({ address: "receipts" }, 367, forgetting())).toEqual([1, 0, true]);
    // One that keeps nothing past a forgetting.
    expect(await previewed({ address: "contact" }, 1, forgetting())).toEqual([1, 0, true]);
    expect(await previewed({ address: "contact" }, 1, forgetting(["contact"]))).toEqual([
      0,
      0,
      false,
    ]);
    // Held only by a restriction of the category it goes to.
    const held = both(forgetting(), restricting(["receipts"]));
    expect(await previewed({ address: "receipts" }, 1, held)).toEqual([0, 0, false]);
    expect(await previewed({ address: "receipts" }, 367, held)).toEqual([0, 1, false]);
    expect(
      await previewed({ address: "contact" }, 1, both(forgetting(), restricting(["books"]))),
    ).toEqual([1, 0, true]);
    expect(
      await previewed({ address: undefined }, 1, both(forgetting(), restricting(["books"]))),
    ).toEqual([1, 0, true]);
    // What was kept goes apart from what is in force since, past the app's retention too.
    expect(
      await previewed(
        { address: undefined, retention: "90d" },
        100,
        both(forgetting(), ({ order }) => order("c-1"), restricting(["books"])),
      ),
    ).toEqual([1, 0, true]);
  });

  it("goes on keeping what an upcast renames and the code moves at once", async () => {
    const { address, adapter, pass } = await moved(
      { address: "invoices", named: "addr" },
      { address: "books", named: "renamed" },
      forgetting(),
    );
    await pass(1);
    expect(await address()).toBe("books");
    expect(await keyOf(adapter, "books")).toMatchObject([{ retainedSince: expect.any(String) }]);
  });

  it("keeps a command scheduled with a value in force, moved to a category forgotten before", async () => {
    for (const [named, then] of [
      ["address", "address"],
      ["addr", "renamed"],
    ] as const) {
      const { reminded, pass } = await moved(
        { address: "invoices", named },
        { address: "books", named: then },
        async (one) => {
          await one.remind("30d");
          await one.app.forget("c-1", { categories: ["books"] as never });
        },
      );
      await pass(1);
      expect(await reminded()).toMatchObject({ category: "books" });
    }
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

describe("a copy from before a move out and back, its person forgotten in between, on SQLite (node:sqlite)", () => {
  const run = async (accepts: boolean) => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-moved-back-"));
    const open = (file: string) => createNodeSqliteAdapter(join(directory, file));
    const [ledger, keys, clock] = [memory(), createTestKeys(), runningClock()];
    const deployed = (adapter: Adapter, address: Address) =>
      started(adapter, { address }, clock, ledger, keys);
    const { adapter, db } = open("live.db");
    const first = await deployed(adapter, "contact");
    await first.order("c-1");
    db.exec(`VACUUM INTO '${join(directory, "copy.db")}'`);
    await first.app.stop();
    const between = await deployed(adapter, "invoices");
    await between.app.runUntilIdle();
    await between.app.forget("c-1", { categories: ["contact" as never] });
    await between.app.stop();
    const back = await deployed(adapter, "contact");
    await back.pass(1);
    if (accepts) await back.app.acceptPersonalDataChanges();
    await back.pass(1);
    const live = await back.address();
    await back.app.stop();
    const copied = open("copy.db");
    const again = await deployed(copied.adapter, "contact");
    await again.pass(1);
    const restored = await again.address();
    const changes = await again.app.personalDataChanges();
    await again.app.stop();
    for (const database of [db, copied.db]) database.close();
    rmSync(directory, { recursive: true });
    return { live, restored, changes };
  };

  it("asks, as the database does, before what the forgetting left goes to what keeps it for less", async () => {
    expect(await run(false)).toMatchObject({
      live: "invoices",
      restored: "invoices",
      changes: [{ category: "contact", moved: { from: "invoices" } }],
    });
  });

  it("asks nothing once the move back was accepted", async () => {
    expect(await run(true)).toEqual({ live: "contact", restored: "contact", changes: [] });
  });
});

// Not fixed yet, as a `Defect` of the guarantees model, whose every deploy walks.
describe("PD46: a move undone before anything was walked, on SQLite (node:sqlite)", () => {
  let live: string | null;
  let restored: string | null;

  // A value in `contact`, copied; a deploy that moves it to `invoices`, where another person gives
  // one, and one back, with no pass between; a forgetting of `contact`, and the copy restored.
  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-undone-move-"));
    const open = (file: string) => createNodeSqliteAdapter(join(directory, file));
    const [ledger, keys, clock] = [memory(), createTestKeys(), runningClock()];
    const deployed = (adapter: Adapter, address: Address) =>
      started(adapter, { address }, clock, ledger, keys);
    const { adapter, db } = open("live.db");
    const first = await deployed(adapter, "contact");
    await first.order("c-1");
    db.exec(`VACUUM INTO '${join(directory, "copy.db")}'`);
    await first.app.stop();
    const between = await deployed(adapter, "invoices");
    await (
      between.app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
    ).order?.({ customerId: "c-2" });
    await between.app.stop();
    const back = await deployed(adapter, "contact");
    await back.app.runUntilIdle();
    await back.app.forget("c-1", { categories: ["contact" as never] });
    await back.app.runUntilIdle();
    live = await back.address();
    await back.app.stop();
    const copied = open("copy.db");
    const again = await deployed(copied.adapter, "contact");
    await again.pass(1);
    restored = await again.address();
    await again.app.stop();
    for (const database of [db, copied.db]) database.close();
    rmSync(directory, { recursive: true });
  });

  it("is forgotten where it never left", () => {
    expect(live).toBeNull();
  });

  it.fails("stays forgotten in a copy restored from before the move", () => {
    expect(restored).toBeNull();
  });
});
