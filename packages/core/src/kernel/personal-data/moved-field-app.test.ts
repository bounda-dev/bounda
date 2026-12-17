import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { RetentionInput } from "../../contracts/duration.ts";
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

const said = { purposes: ["Serve the person"], sources: ["data-subject"] };

// Kept by law for years, and kept for a month on consent.
const CATEGORIES = {
  invoices: { basis: "legal-obligation", retention: "6y", ...said },
  contact: { basis: "consent", retention: "30d", ...said },
};

// The category the address is marked in, `undefined` for the default one.
type Address = "invoices" | "contact" | undefined;

const registryOf = (address: Address): Registry =>
  stamped({
    personalData: { automatedDecisions: {}, categories: CATEGORIES },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                email: personal(z.string(), { category: "contact" as never }),
                address:
                  address === undefined
                    ? personal(z.string())
                    : personal(z.string(), { category: address as never }),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload: unknown) => unknown> }) => [
                events.ordered?.({ email: "ada@example.com", address: "1 Main St" }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;

interface Deploy {
  readonly address: Address;
  readonly retention?: RetentionInput;
}

const started = async (
  adapter: Adapter,
  { address: marked, retention }: Deploy,
  clock: FixedClock = createFixedClock(START),
  store: Adapter = ledgerFor(adapter),
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(marked),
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
  // The address as the first order holds it, `null` once no key opens it.
  // The category the first order's address is sealed in, `null` once no key opens it.
  const address = async (): Promise<string | null> => {
    const ordered = (await app.events.read({ limit: 1000 })).find(
      (event) => event.type === "Ordered",
    );
    if (ordered === undefined) throw new Error("c-1 ordered");
    const { $personal: sealed } = (ordered.payload as { readonly address: Sealed }).address;
    const keys = await (await adapter.createStorage()).personalKeys.list(sealed.person);
    return keys.some(({ key }) => key.fingerprint === sealed.key) ? sealed.category : null;
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  return { app, clock, order, pass, address, forgotten };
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
        moved: { from: "invoices", fields: ["customer.Ordered.address"] },
        retention: { accepted: "6y", declared: "30d" },
        erasedBy: ["requested", "objection", "tenant"],
      }),
    ]);

    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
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
});
