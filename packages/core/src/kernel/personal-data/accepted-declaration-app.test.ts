import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { RetentionInput } from "../../contracts/duration.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const DAY = 86_400_000;
const START = new Date("2026-03-01T00:00:00.000Z");

const said = { purposes: ["Serve the person"], sources: ["data-subject"] };

// What a deploy declares of the orders' category, and how long it keeps an inactive person.
interface Deploy {
  readonly orders: Readonly<Record<string, unknown>>;
  readonly retention?: RetentionInput;
}

const BY_LAW: Deploy = { orders: { basis: "legal-obligation", retention: "6y" } };
const BY_CONTRACT: Deploy = { orders: { basis: "contract", retention: "6y" } };
const LONGER: Deploy = { orders: { basis: "legal-obligation", retention: "10y" } };
const SHORTER: Deploy = { orders: { basis: "legal-obligation", retention: "30d" } };

const registryOf = ({ orders }: Deploy): Registry =>
  stamped({
    personalData: { automatedDecisions: {}, categories: { orders: { ...orders, ...said } } },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                address: personal(z.string(), { category: "orders" as never }),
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
                events.ordered?.({ name: "Ada", address: "1 Main St" }),
              ],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
    audit: {
      onHostRejection: () => undefined,
      onPersonalDataAccess: ({ access }: { access: PersonalDataAccess }) => {
        if (access.operation === "acceptPersonalDataChanges") accesses.push(access);
      },
    },
  } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

let starts = 0;
let accesses: PersonalDataAccess[] = [];

beforeEach(() => {
  accesses = [];
});

const started = async (
  adapter: Adapter,
  deploy: Deploy,
  clock: FixedClock = createFixedClock(START),
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: {
      storage: adapter,
      runtime: {
        personalData: {
          ...(deploy.retention === undefined ? {} : { retention: deploy.retention }),
          forgetLedger: { store: ledgerFor(adapter) },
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
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  const pass = async (days: number): Promise<void> => {
    clock.set(new Date(clock.now().getTime() + days * DAY));
    await app.runUntilIdle();
  };
  return { app, clock, order, forgotten, pass };
};

const heldBy = async (adapter: Adapter, person = "c-1"): Promise<readonly string[]> =>
  (await (await adapter.createStorage()).personalKeys.list(person)).map(({ category }) => category);

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a personal data declaration that changes, on %s", (_name, adapterOf) => {
  // A customer of the first deploy, and the second one started over the same database.
  const redeployed = async (first: Deploy, second: Deploy, act = async (_: Started) => {}) => {
    const adapter = adapterOf();
    const before = await started(adapter, first);
    await before.order("c-1");
    await act(before);
    await before.app.stop();
    return { adapter, ...(await started(adapter, second, before.clock)) };
  };
  type Started = Awaited<ReturnType<typeof started>>;

  it("destroys what an exemption no longer keeps of a forgotten person only once it is accepted", async () => {
    const { adapter, app, forgotten } = await redeployed(
      BY_LAW,
      BY_CONTRACT,
      async ({ app: old }) => {
        await old.forget("c-1");
      },
    );
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["orders"]);

    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual([]);
    expect((await forgotten()).at(-1)).toMatchObject({ reason: "retention", expired: ["orders"] });
  });

  it("destroys what a shorter retention no longer keeps only once it is accepted", async () => {
    const { adapter, app, pass } = await redeployed(BY_LAW, SHORTER);
    await pass(31);
    expect(await heldBy(adapter)).toContain("orders");

    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["default"]);
  });

  it("keeps in a forgetting after the change what the accepted declaration keeps", async () => {
    const { adapter, app, forgotten } = await redeployed(BY_LAW, BY_CONTRACT);
    await app.forget("c-1");
    expect(await forgotten()).toEqual([
      expect.objectContaining({ whole: true, categories: ["default"], retained: ["orders"] }),
    ]);
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["orders"]);
  });

  it("keeps what an objection left until it no longer does is accepted", async () => {
    const official: Deploy = { orders: { basis: "public-task", retention: "6y" } };
    const { adapter, app } = await redeployed(BY_LAW, official, async ({ app: old }) => {
      await old.forget("c-1");
    });
    expect(await app.personalDataChanges()).toMatchObject([{ erasedBy: ["objection"] }]);
    await app.forget("c-1", { objection: true });
    expect(await heldBy(adapter)).toEqual(["orders"]);

    await app.acceptPersonalDataChanges();
    await app.forget("c-1", { objection: true });
    expect(await heldBy(adapter)).toEqual([]);
  });

  it("leaves a restricted person's data alone before and after it is accepted, until the restriction lifts", async () => {
    const { adapter, app, pass } = await redeployed(BY_LAW, SHORTER, async ({ app: old }) => {
      await old.restrict("c-1", { ground: "accuracy-contested" });
    });
    await pass(31);
    expect(await heldBy(adapter)).toContain("orders");
    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toContain("orders");

    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await heldBy(adapter)).not.toContain("orders");
  });

  it("accepts by itself a declaration that keeps more, which an earlier one then waits against", async () => {
    const { adapter, app, pass, clock } = await redeployed(SHORTER, LONGER);
    expect(await app.personalDataChanges()).toEqual([]);
    await pass(31);
    expect(await heldBy(adapter)).toContain("orders");
    await app.stop();

    const again = await started(adapter, SHORTER, clock);
    expect(await again.app.personalDataChanges()).toEqual([
      {
        category: "orders",
        acceptedAt: START.toISOString(),
        retention: { accepted: "10y", declared: "30d" },
        erasedBy: [],
      },
    ]);
    await again.app.runUntilIdle();
    expect(await heldBy(adapter)).toContain("orders");
  });

  it("accepts by itself a declaration of a category no data is held of", async () => {
    const adapter = adapterOf();
    const before = await started(adapter, { ...BY_LAW, retention: "6y" });
    await before.app.stop();
    const { app, order, pass } = await started(adapter, { ...SHORTER, retention: "1y" });
    expect(await app.personalDataChanges()).toEqual([]);
    await order("c-1");
    await pass(31);
    expect(await heldBy(adapter)).toEqual(["default"]);
  });

  it("keeps the longer of both retentions and every exemption while a change keeps less of one and more of the other", async () => {
    const mixed: Deploy = { orders: { basis: "contract", retention: "10y" } };
    const { adapter, app, pass, forgotten } = await redeployed(BY_LAW, mixed);
    expect(await app.personalDataChanges()).toMatchObject([
      { category: "orders", retention: null, erasedBy: ["requested", "objection"] },
    ]);
    await app.forget("c-1");
    await pass(7 * 366);
    expect(await heldBy(adapter)).toEqual(["orders"]);
    expect((await forgotten()).at(-1)).toMatchObject({ retained: ["orders"] });
  });

  it("forgets nobody for inactivity past a shorter retention of the app until it is accepted", async () => {
    const { adapter, app, pass } = await redeployed(BY_LAW, { ...BY_LAW, retention: "30d" });
    expect(await app.personalDataChanges()).toEqual([
      {
        category: "default",
        acceptedAt: START.toISOString(),
        retention: { accepted: null, declared: "30d" },
        erasedBy: [],
      },
    ]);
    await pass(31);
    expect(await heldBy(adapter)).toContain("default");
    expect(await app.nextDueAt()).not.toBeNull();
    const { retention } = await app.status();
    expect(retention).toMatchObject({
      categories: expect.arrayContaining([
        { category: "default", retention: "30d", due: 0, nextDueAt: null },
      ]),
    });

    await app.acceptPersonalDataChanges();
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["orders"]);
  });

  it("tells the person until when the runtime keeps their data, not what nobody accepted", async () => {
    const shorter: Deploy = { orders: { basis: "contract", retention: "30d" } };
    const { app } = await redeployed(BY_LAW, { ...shorter, retention: "60d" });
    const told = async () => (await app.exportPersonalData("c-1")).categories;
    expect(await told()).toMatchObject({
      default: { retention: "60d", keptUntil: null },
      orders: { retention: "30d", keptUntil: "2032-03-01T00:00:00.000Z" },
    });
    await app.acceptPersonalDataChanges();
    expect(await told()).toMatchObject({
      default: { keptUntil: "2026-04-30T00:00:00.000Z" },
      orders: { keptUntil: "2026-03-31T00:00:00.000Z" },
    });
  });

  it("refuses to forget the tenant while the accepted declaration keeps data this one does not, unless told to", async () => {
    const { adapter, app } = await redeployed(BY_LAW, BY_CONTRACT);
    await expect(app.forgetTenant(app.tenant)).rejects.toThrow(
      /personal data declaration its database accepted keeps past a forgetting.*\(orders\)/,
    );
    expect(await heldBy(adapter)).toContain("orders");
    await app.acceptPersonalDataChanges();
    await expect(app.forgetTenant(app.tenant)).resolves.toMatchObject({ tenant: app.tenant });
  });

  it("forgets the tenant with what waits when told to", async () => {
    const { app } = await redeployed(BY_LAW, BY_CONTRACT);
    await expect(
      app.forgetTenant(app.tenant, { despiteLegalObligations: true }),
    ).resolves.toMatchObject({ tenant: app.tenant });
    await expect(app.personalDataChanges()).rejects.toMatchObject({ code: "TENANT_FORGOTTEN" });
    await expect(app.acceptPersonalDataChanges()).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
    });
  });

  it("lists what waits in the status, and records who accepted it, once", async () => {
    const { app } = await redeployed(BY_LAW, BY_CONTRACT);
    const waiting = [
      {
        category: "orders",
        acceptedAt: START.toISOString(),
        retention: null,
        erasedBy: ["requested", "objection"],
      },
    ];
    expect(await app.personalDataChanges()).toEqual(waiting);
    expect((await app.status()).personalDataChanges).toEqual(waiting);
    expect(await app.as("dpo").acceptPersonalDataChanges()).toEqual(waiting);
    expect((await app.status()).personalDataChanges).toEqual([]);
    expect(await app.acceptPersonalDataChanges()).toEqual([]);
    expect(
      accesses.map(({ operation, actor, outcome, detail }) => [operation, actor, outcome, detail]),
    ).toEqual([
      ["acceptPersonalDataChanges", "dpo", "ok", { categories: ["orders"] }],
      ["acceptPersonalDataChanges", null, "ok", { categories: [] }],
    ]);
  });

  it("asks again once an instance of the earlier code starts after it was accepted", async () => {
    const { adapter, app, clock } = await redeployed(BY_LAW, BY_CONTRACT);
    await app.acceptPersonalDataChanges();
    const earlier = await started(adapter, BY_LAW, clock);
    expect(await earlier.app.personalDataChanges()).toEqual([]);
    expect(await app.personalDataChanges()).toHaveLength(1);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["orders"]);
  });

  it("destroys nothing the earlier code still running keeps by its own declaration", async () => {
    const adapter = adapterOf();
    const earlier = await started(adapter, BY_LAW);
    await earlier.order("c-1");
    const { app } = await started(adapter, BY_CONTRACT, earlier.clock);
    await app.acceptPersonalDataChanges();
    await earlier.app.forget("c-1");
    await earlier.app.runUntilIdle();
    expect(await heldBy(adapter)).toEqual(["orders"]);
  });

  it("accepts nothing while the tenant is frozen, and lists what waits all the same", async () => {
    const { adapter, app, clock } = await redeployed(BY_LAW, BY_CONTRACT);
    await app.freezeTenant(app.tenant);
    await expect(app.acceptPersonalDataChanges()).rejects.toMatchObject({ code: "TENANT_FROZEN" });
    expect(await app.personalDataChanges()).toHaveLength(1);
    await app.stop();

    const frozen = await started(adapter, SHORTER, clock);
    expect(await frozen.app.personalDataChanges()).toMatchObject([
      { retention: { accepted: "6y", declared: "30d" } },
    ]);
    await frozen.app.unfreezeTenant(frozen.app.tenant);
    expect(await frozen.app.personalDataChanges()).toHaveLength(1);
  });
});
