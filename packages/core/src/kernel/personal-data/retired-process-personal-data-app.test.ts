import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { PROCESS_EVENTS, processAggregateType } from "../process/lifecycle.ts";
import { ledgerFor } from "../test-support.ts";
import { isSealed } from "./crypto.ts";

const START = new Date("2026-03-01T00:00:00.000Z");

// What a deploy does with the customer's follow-up, a process that copies the email it starts on
// into its state: holds it in the clear, marks it personal, retires the process, or retires the
// customer aggregate with it.
type Deploy = "clear" | "marked" | "retired" | "aggregateRetired";

const FOLLOW_UP = processAggregateType("customer.followUp");

const same = ({ state }: { readonly state: object }) => state;

const followUp = (deploy: Deploy) => ({
  module: {
    config: ({ events }: { events: { customer: Record<string, string> } }) => ({
      startedBy: [events.customer.CustomerRegistered],
      completedBy: [events.customer.CustomerClosed],
    }),
    state: ({ z, personal, notPersonal }: EventPayloadArgs) =>
      z.object({
        contact: (deploy === "clear" ? notPersonal(z.string()) : personal(z.string()))
          .nullable()
          .default(null),
      }),
  },
  handlers: {
    customer: {
      customerRegistered: {
        handler: ({ event }: { event: { payload: { email: string } } }) => ({
          contact: event.payload.email,
        }),
      },
    },
  },
});

const customer = (deploy: Deploy) => ({
  state: { initialState: {} },
  events: {
    customerRegistered: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
      evolve: same,
    },
    customerClosed: {
      payload: ({ z }: EventPayloadArgs) => z.object({}),
      evolve: same,
    },
  },
  commands: {
    registerCustomer: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
        handler: ({
          command,
          events,
        }: {
          command: { payload: { email: string } };
          events: Record<string, (payload: unknown) => unknown>;
        }) => [events.customerRegistered?.({ email: command.payload.email })],
      },
    },
  },
  policies: {},
  ...(deploy === "retired"
    ? { processes: {}, retiredProcesses: { followUp: { retired: true } } }
    : { processes: { followUp: followUp(deploy) } }),
});

const registryOf = (deploy: Deploy): Registry =>
  stamped(
    (deploy === "aggregateRetired"
      ? {
          retiredAggregates: { customer: { state: { retired: true }, literals: {} } },
          aggregates: {},
          readModels: {},
        }
      : { aggregates: { customer: customer(deploy) }, readModels: {} }) as unknown as Registry,
  );

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

const start = async (adapter: Adapter, deploy: Deploy) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy),
    config: {
      storage: adapter,
      runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
    logger: silentLogger,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.unshift(stop);
  return { app, stop };
};

const register = async (adapter: Adapter, deploy: Deploy, customerId: string) => {
  const { app, stop } = await start(adapter, deploy);
  await (
    app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
  ).registerCustomer?.({ customerId, email: `${customerId}@example.com` });
  await app.runUntilIdle();
  await stop();
};

// The lifecycle events of the follow-up its handler wrote the contact in, as the store holds them.
const handled = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
  ).filter(
    ({ aggregateType, type }) => aggregateType === FOLLOW_UP && type === PROCESS_EVENTS.handled,
  );

const contactOf = (event: StoredEvent | undefined): unknown =>
  (event?.payload as { state?: { contact?: unknown } } | undefined)?.state?.contact;

const followed = async (app: BoundaApp, customerId: string) =>
  (await app.exportPersonalData(customerId)).events.filter(
    ({ aggregateType }) => aggregateType === FOLLOW_UP,
  );

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("the personal data of a retired process, on %s", (_name, adapterOf) => {
  describe.each([
    ["retired", "the process"],
    ["aggregateRetired", "the process's aggregate"],
  ] as const)("once %s, as code that retired %s", (retiring, _what) => {
    it("seals a value its state holds in the clear that the marks a start recorded ask to seal", async () => {
      const adapter = adapterOf();
      await register(adapter, "clear", "c-1");
      // Code that marks the contact starts, and stops before it walked a single event.
      await (await start(adapter, "marked")).stop();
      expect((await handled(adapter)).map(contactOf)).toEqual(["c-1@example.com"]);

      const { app } = await start(adapter, retiring);
      await app.runUntilIdle();

      const [sealed] = await handled(adapter);
      expect(sealed?.person).toBe("c-1");
      expect(contactOf(sealed)).toMatchObject({ $personal: { person: "c-1" } });
      expect(JSON.stringify(await handled(adapter))).not.toContain("c-1@example.com");
      expect(await followed(app, "c-1")).toEqual([
        expect.objectContaining({
          type: PROCESS_EVENTS.handled,
          data: { contact: "c-1@example.com" },
          categories: { contact: "default" },
        }),
      ]);
    });

    it("exports and redacts its state by the envelopes and the marks a start recorded", async () => {
      const adapter = adapterOf();
      await register(adapter, "marked", "c-1");
      const { app } = await start(adapter, retiring);
      const [exported] = await followed(app, "c-1");
      expect(exported).toMatchObject({
        type: PROCESS_EVENTS.handled,
        data: { contact: "c-1@example.com" },
      });

      await app.redact("c-1", {
        events: [
          {
            id: exported?.id ?? "",
            aggregateType: FOLLOW_UP,
            aggregateId: "c-1",
            type: PROCESS_EVENTS.handled,
            fields: ["contact"],
          },
        ],
      } as never);
      await app.runUntilIdle();

      expect(await followed(app, "c-1")).toEqual([
        expect.objectContaining({ data: { contact: null }, redacted: ["contact"] }),
      ]);
    });
  });

  it("refuses to retire a process whose state the store holds and no start recorded the marks of, until a start with its modules records them", async () => {
    const adapter = adapterOf();
    await (await adapter.createStorage()).eventStore.append({
      aggregateType: FOLLOW_UP,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: FOLLOW_UP,
          aggregateId: "c-1",
          version: 1,
          type: PROCESS_EVENTS.handled,
          payload: { state: { contact: "c-1@example.com" } },
        }),
      ],
    });
    const refused = start(adapter, "retired");
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      `The store holds events of retired types this code cannot seal:\n- the process "customer.followUp" is retired, but no start has recorded what its state marks personal yet: a start records what the state of every process it runs marks, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its modules on the frozen tenant run that pass, or deploy once with its modules on a tenant that is not frozen, then retire it`,
    );

    await (await start(adapter, "marked")).stop();
    const { app } = await start(adapter, "retired");
    await app.runUntilIdle();
    expect(isSealed(contactOf((await handled(adapter))[0]))).toBe(true);
  });
});
