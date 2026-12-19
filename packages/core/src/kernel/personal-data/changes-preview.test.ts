import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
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

const said = { purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] };
const ignored = async () => undefined;

interface Deploy {
  readonly orders: Readonly<Record<string, unknown>>;
  readonly retention?: RetentionInput;
  // Whether billing, which is handed every address, is declared as a recipient.
  readonly told?: boolean;
}

const BY_LAW: Deploy = { orders: { basis: "legal-obligation", retention: "6y" } };
const BY_CONTRACT: Deploy = { orders: { basis: "contract", retention: "6y" } };
const SHORTER: Deploy = { orders: { basis: "legal-obligation", retention: "30d" } };

interface Billing {
  send(args: { readonly address: string | null }): Promise<void>;
}

const registryOf = ({ orders, told = true }: Deploy): Registry =>
  stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: { orders: { ...orders, ...said } },
    },
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          ordered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()),
                address: personal(z.string(), { category: "orders" as never }),
                billed: z.boolean(),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          order: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), billed: z.boolean() }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { billed: boolean } };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [
                events.ordered?.({
                  name: "Ada",
                  address: "1 Main St",
                  billed: command.payload.billed,
                }),
              ],
            },
          },
        },
        ports: {
          billing: {
            post: {
              default: { send: ignored },
              ...(told ? { recipient: { name: "Billing", kind: "processor", country: "DE" } } : {}),
            },
          },
        },
        recipients: told
          ? {
              billing: {
                sendsPersonalData: { categories: ["orders"] },
                onPersonalDataForgotten: ignored,
                onProcessingRestricted: ignored,
                onProcessingRestrictionLiftAnnounced: ignored,
                onProcessingRestrictionLifted: ignored,
                onPersonalDataRedacted: ignored,
                onTenantForgotten: ignored,
              },
            }
          : {},
        policies: {
          billOnOrdered: {
            module: {
              handler: async ({
                event,
                billing,
              }: {
                event: { payload: { address: string | null; billed: boolean } };
                billing: Billing;
              }) => {
                if (event.payload.billed) await billing.send({ address: event.payload.address });
              },
            },
          },
        },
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

const started = async (adapter: Adapter, deploy: Deploy, clock: FixedClock) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: {
      storage: adapter,
      runtime: {
        // Fewer than the persons of each case, so that every count spans pages.
        dispatcher: { batchSize: 2 },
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
  const commands = app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>;
  const order = async (
    customers: readonly string[],
    { billed = true, projected = true } = {},
  ): Promise<void> => {
    for (const customerId of customers) await commands.order?.({ customerId, billed });
    if (projected) await app.runUntilIdle();
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  // How many the worker forgets from here on, and how many of them billing is told to erase.
  const forgetting = async (act: () => Promise<unknown>) => {
    const before = (await forgotten()).length;
    await act();
    await app.runUntilIdle();
    const since = (await forgotten()).slice(before);
    return {
      persons: new Set(since.map(({ personId }) => personId)).size,
      told: since.filter(({ recipients = [] }) =>
        recipients.some(({ categories }) => categories.length > 0),
      ).length,
    };
  };
  return { app, order, forgetting };
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("previewing personal data changes, on %s", (_name, adapterOf) => {
  const prepared = async (first: Deploy) => {
    const adapter = adapterOf();
    const clock = createFixedClock(START);
    const before = await started(adapter, first, clock);
    const later = (days: number) => clock.set(new Date(clock.now().getTime() + days * DAY));
    const redeploy = async (second: Deploy) => {
      await before.app.runUntilIdle();
      await before.app.stop();
      return started(adapter, second, clock);
    };
    return { ...before, adapter, clock, later, redeploy };
  };

  it("counts whom a shorter retention forgets, whom a restriction holds, and whom it tells", async () => {
    const { app: old, order, later, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2", "c-3", "c-4"]);
    await order(["c-5"], { billed: false });
    await old.restrict("c-4", { ground: "accuracy-contested" });
    later(31);
    await order(["c-6", "c-7"]);
    const { app, forgetting } = await redeploy(SHORTER);

    const [waiting] = await app.personalDataChanges();
    const read = (await app.events.read({ limit: 1000 })).length;
    expect(await app.previewPersonalDataChanges()).toEqual({
      changes: [
        {
          ...waiting,
          persons: 4,
          restricted: 1,
          recipients: [{ port: "customer.billing", implementation: "post", persons: 3 }],
        },
      ],
      behind: 0,
    });
    expect((await app.events.read({ limit: 1000 })).length).toBe(read);
    expect(await app.personalDataChanges()).toEqual([waiting]);

    expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
      persons: 4,
      told: 3,
    });
    expect(await forgetting(() => app.unrestrict("c-4", { notice: "given" }))).toEqual({
      persons: 1,
      told: 1,
    });
  });

  it("counts as held by a restriction only whom one covers the category of", async () => {
    const { app: old, order, later, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2", "c-3"]);
    const restrict = (person: string, category: string) =>
      old.restrict(person, { ground: "accuracy-contested", categories: [category] as never });
    await restrict("c-2", "default");
    await restrict("c-3", "orders");
    later(31);
    const { app, forgetting } = await redeploy(SHORTER);
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [{ category: "orders", persons: 2, restricted: 1, recipients: [{ persons: 2 }] }],
    });
    expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
      persons: 2,
      told: 2,
    });
    expect(await forgetting(() => app.unrestrict("c-3", { notice: "given" }))).toEqual({
      persons: 1,
      told: 1,
    });
  });

  it("counts as held from the app's shorter retention whom any restriction covers", async () => {
    const { app: old, order, later, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2"]);
    await old.restrict("c-2", { ground: "accuracy-contested", categories: ["orders"] as never });
    later(31);
    const { app, forgetting } = await redeploy({ ...BY_LAW, retention: "30d" });
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [{ category: "default", persons: 1, restricted: 1 }],
    });
    expect(await forgetting(() => app.acceptPersonalDataChanges())).toMatchObject({ persons: 1 });
  });

  it("counts what earlier forgettings kept that an exemption dropped no longer keeps, and no one else", async () => {
    const { app: old, order, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2", "c-3", "c-4"]);
    for (const person of ["c-1", "c-3", "c-4"]) await old.forget(person);
    const { app, forgetting } = await redeploy(BY_CONTRACT);
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [
        {
          category: "orders",
          persons: 3,
          restricted: 0,
          recipients: [{ port: "customer.billing", implementation: "post", persons: 3 }],
        },
      ],
    });
    expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
      persons: 3,
      told: 3,
    });
  });

  it("counts no one for a change that only a later forgetting would feel", async () => {
    const { order, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2", "c-3"]);
    const { app, forgetting } = await redeploy(BY_CONTRACT);
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [{ category: "orders", persons: 0, restricted: 0, recipients: [] }],
    });
    expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
      persons: 0,
      told: 0,
    });
  });

  it.each([
    ["keeps", BY_LAW, 0],
    ["does not keep", BY_CONTRACT, 3],
  ] as const)(
    "counts the persons the app's shorter retention forgets as a whole, and tells of what it %s",
    async (_, deploy, told) => {
      const { order, later, redeploy } = await prepared(deploy);
      await order(["c-1", "c-2", "c-3"]);
      later(31);
      await order(["c-4"]);
      const { app, forgetting } = await redeploy({ ...deploy, retention: "30d" });
      expect(await app.previewPersonalDataChanges()).toMatchObject({
        changes: [
          {
            category: "default",
            persons: 3,
            restricted: 0,
            recipients:
              told === 0
                ? []
                : [{ port: "customer.billing", implementation: "post", persons: told }],
          },
        ],
      });
      expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
        persons: 3,
        told,
      });
    },
  );

  it("leaves out who is forgotten already, and who the accepted retention forgets anyway", async () => {
    const {
      app: old,
      order,
      later,
      redeploy,
    } = await prepared({
      ...BY_CONTRACT,
      retention: "60d",
    });
    await order(["c-1"]);
    later(30);
    await order(["c-2", "c-3"]);
    await old.forget("c-3");
    later(31);
    const { app } = await redeploy({ ...BY_CONTRACT, retention: "30d" });
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [{ category: "default", persons: 1 }],
    });
  });

  it("counts a recipient declared once the data existed, which may have received it", async () => {
    const { order, later, redeploy } = await prepared({ ...BY_LAW, told: false });
    await order(["c-1", "c-2", "c-3"], { billed: false });
    later(31);
    const { app, forgetting } = await redeploy(SHORTER);
    expect(await app.previewPersonalDataChanges()).toMatchObject({
      changes: [
        {
          persons: 3,
          recipients: [{ port: "customer.billing", implementation: "post", persons: 3 }],
        },
      ],
    });
    expect(await forgetting(() => app.acceptPersonalDataChanges())).toEqual({
      persons: 3,
      told: 3,
    });
  });

  it("counts each change apart, and says how far behind the record of who was active is", async () => {
    const { order, later, redeploy } = await prepared(BY_LAW);
    await order(["c-1", "c-2", "c-3"]);
    later(31);
    const { app, order: more } = await redeploy({ ...SHORTER, retention: "30d" });
    await more(["c-4", "c-5"], { projected: false });
    const preview = await app.previewPersonalDataChanges();
    expect(preview).toMatchObject({
      changes: [
        { category: "default", persons: 3 },
        { category: "orders", persons: 3 },
      ],
    });
    expect(preview.behind).toBeGreaterThan(0);
    await app.runUntilIdle();
    expect((await app.previewPersonalDataChanges()).behind).toBe(0);
  });

  it("answers nothing while nothing waits, and rejects once the tenant is forgotten", async () => {
    const { app, order } = await prepared(BY_CONTRACT);
    await order(["c-1"], { projected: false });
    expect(await app.previewPersonalDataChanges()).toEqual({ changes: [], behind: 0 });
    await app.forgetTenant(app.tenant);
    await expect(app.previewPersonalDataChanges()).rejects.toMatchObject({
      code: "TENANT_FORGOTTEN",
    });
  });
});
