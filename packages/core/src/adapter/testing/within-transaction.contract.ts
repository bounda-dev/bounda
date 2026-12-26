import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../config/types.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { masterKey } from "../../kernel/personal-data/master-key.ts";
import { FORGET_LEDGER_GRACE_MS } from "../../kernel/personal-data/reconciliation.ts";
import { RESEAL_SWITCH_MS } from "../../kernel/personal-data/reseal.ts";
import { defineTenantKeyStore } from "../../kernel/personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "../../kernel/personal-data/wrapped-keys.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { Table } from "../storage/table.ts";
import { witnessed } from "./outside-calls.ts";

export interface WithinTransactionContractArgs {
  /**
   * A fresh, empty database: one for the app's storage and one for its tenant keys.
   */
  readonly create: () => Promise<Adapter>;
}

export interface WithinTransactionContractFunction {
  (args: WithinTransactionContractArgs): void;
}

interface CustomerRow {
  readonly customerId: string;
  readonly email: string | null;
}

type Events = Record<string, (payload?: unknown) => unknown>;

// How many times a command's handler ran.
let handled = 0;

const customer = {
  stateFingerprint: "within-transaction-contract",
  state: { initialState: {} },
  events: {
    customerRegistered: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
      evolve: () => ({}),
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
          events: Events;
        }) => [events.customerRegistered?.({ email: command.payload.email })],
      },
    },
  },
  policies: {},
  processes: {},
};

const parcel = {
  stateFingerprint: "within-transaction-contract",
  state: { initialState: {} },
  events: {
    parcelSent: {
      payload: ({ z }: EventPayloadArgs) => z.object({}),
      evolve: () => ({}),
    },
  },
  commands: {
    sendParcel: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ parcelId: notPersonal(z.string()) }),
        handler: ({ events }: { events: Events }) => {
          handled += 1;
          return [events.parcelSent?.({})];
        },
      },
    },
  },
  policies: {},
  processes: {},
};

const registry = stamped({
  aggregates: { customer },
  readModels: {
    customers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().personal().index(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              table: Table<CustomerRow>;
            }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
          },
        },
      },
      queries: {
        byEmail: {
          payload: ({ z }: PayloadArgs) => z.object({ email: z.string() }),
          repository: ({ email, table }: { email: string; table: Table<CustomerRow> }) =>
            table.findOne({ email }),
          handler: ({ repositoryData }: { repositoryData: CustomerRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

// Without a read model, which a reseal would rebuild: what the cases about answers need.
const parcels = stamped({ aggregates: { parcel }, readModels: {} } as unknown as Registry);

const START = new Date("2026-05-01T00:00:00.000Z");
const HOUR = 3_600_000;
const ENV = { WITHIN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) };

type Send = (
  payload: unknown,
  options?: { idempotencyKey: string; delay?: "1h" },
) => Promise<unknown>;

/**
 * How an app keeps to its transactions on every storage adapter: what it does inside one goes
 * through that transaction's stores, never through the same database outside it, where a database
 * with a single connection would have the call wait for the transaction that waits for it. Each
 * case goes where the app once read the database again from inside a transaction, the clock moving
 * as the transaction's work begins: a projection into a read model with an indexed personal field,
 * a command remembering an answer that names nobody, a reseal sealing those answers again, and the
 * retention's forgetting an instance applies again from the forget ledger. Call it inside a
 * `describe` of the adapter's test file.
 */
export const withinTransactionContract: WithinTransactionContractFunction = ({ create }) => {
  describe("within transaction contract", () => {
    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      handled = 0;
      for (const stop of stops.splice(0)) await stop();
    });

    interface World {
      readonly config: Config;
      readonly calls: readonly string[];
      readonly ledger: Adapter;
      /**
       * What the clock does as the work of each transaction of the storage begins, after whatever
       * its caller read before it: a key read again inside would be due.
       */
      entering(step: (() => void) | null): void;
    }

    const world = async (retention?: "1h"): Promise<World> => {
      const [storage, keys] = await Promise.all([create(), create()]);
      const ledger = memory();
      let moving: (() => void) | null = null;
      const { adapter, calls } = witnessed(storage, () => moving?.());
      return {
        calls,
        ledger,
        entering: (step) => {
          moving = step;
        },
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "WITHIN_KEY" }),
              tenantKeys: defineTenantKeyStore(() => keys.createTenantKeyStore()),
              forgetLedger: { store: ledger },
              ...(retention === undefined ? {} : { retention }),
            },
          },
        },
      };
    };

    const start = async (
      config: Config,
      clock: FixedClock,
      from = registry,
    ): Promise<BoundaApp<Registry>> => {
      const app: BoundaApp<Registry> = await createApp<Registry>({
        registry: from,
        config,
        clock,
        env: ENV,
      });
      stops.push(() => app.stop());
      return app;
    };

    const past = (clock: FixedClock) => () => clock.advance(UNWRAPPED_KEY_TTL_MS);
    const back = (clock: FixedClock) => () => clock.set(new Date(clock.now().getTime() - 1_000));

    const commandsOf = (app: BoundaApp<Registry>) =>
      app.commands as unknown as Record<string, Send>;

    const byEmail = (app: BoundaApp<Registry>, email: string): Promise<unknown> =>
      (app.queries as unknown as Record<string, (payload: unknown) => Promise<unknown>>).byEmail?.({
        email,
      }) ?? Promise.resolve(undefined);

    it("projects into a read model with an indexed personal field once the database's key is due to be read again, and with the clock set back", async () => {
      const clock = createFixedClock(START);
      const { config, calls, entering } = await world();
      const app = await start(config, clock);
      const commands = commandsOf(app);
      await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await app.runUntilIdle();
      clock.advance(UNWRAPPED_KEY_TTL_MS);
      entering(past(clock));
      await commands.registerCustomer?.({ customerId: "c-2", email: "c-2@example.com" });
      await app.runUntilIdle();
      expect(calls).toEqual([]);
      back(clock)();
      entering(back(clock));
      await commands.registerCustomer?.({ customerId: "c-3", email: "c-3@example.com" });
      await app.runUntilIdle();
      expect(calls).toEqual([]);
      entering(null);
      for (const customerId of ["c-1", "c-2", "c-3"]) {
        expect(await byEmail(app, `${customerId}@example.com`)).toEqual({
          customerId,
          email: `${customerId}@example.com`,
        });
      }
    });

    it("remembers a command's answer that names nobody though the clock moves while the command runs, and answers with it again", async () => {
      const clock = createFixedClock(START);
      const { config, calls, entering } = await world();
      const commands = commandsOf(await start(config, clock, parcels));
      entering(past(clock));
      const answer = await commands.sendParcel?.({ parcelId: "p-1" }, { idempotencyKey: "k-1" });
      expect(calls).toEqual([]);
      expect(await commands.sendParcel?.({ parcelId: "p-1" }, { idempotencyKey: "k-1" })).toEqual(
        answer,
      );
      expect(calls).toEqual([]);
      // Scheduled, its answer is remembered with the schedule, before any handler runs.
      entering(back(clock));
      const later = { idempotencyKey: "k-2", delay: "1h" } as const;
      const scheduled = await commands.sendParcel?.({ parcelId: "p-2" }, later);
      expect(calls).toEqual([]);
      expect(scheduled).toMatchObject({ scheduled: true });
      expect(await commands.sendParcel?.({ parcelId: "p-2" }, later)).toEqual(scheduled);
      expect(handled).toBe(1);
    });

    it("seals again, in a reseal, the answers the database's key sealed, long after the key was last read", async () => {
      const clock = createFixedClock(START);
      const { config, calls, entering } = await world();
      const app = await start(config, clock, parcels);
      const commands = commandsOf(app);
      const answer = await commands.sendParcel?.({ parcelId: "p-1" }, { idempotencyKey: "k-1" });
      await app.rotateTenantKey({ reseal: true });
      entering(back(clock));
      // Its answers sealed again, the reseal waits for the last of them to expire.
      const answersSealed = async () => {
        const rotation = (await app.status()).keyRotation;
        return rotation !== null && "reseal" in rotation && rotation.reseal?.step === "expiring";
      };
      for (let round = 0; round < 10 && !(await answersSealed()); round += 1) {
        clock.advance(RESEAL_SWITCH_MS);
        await app.runUntilIdle();
      }
      expect(calls).toEqual([]);
      expect(await answersSealed()).toBe(true);
      expect(await commands.sendParcel?.({ parcelId: "p-1" }, { idempotencyKey: "k-1" })).toEqual(
        answer,
      );
      expect(calls).toEqual([]);
      expect(handled).toBe(1);
    });

    it("applies again, as an instance starts, the retention's forgetting its forget ledger holds and its store lost", async () => {
      const clock = createFixedClock(START);
      const { config, calls, ledger } = await world("1h");
      const first = await start(config, clock);
      await commandsOf(first).registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      await first.runUntilIdle();
      clock.advance(1.5 * HOUR);
      // As a backup restored from before the retention forgot the person leaves the two.
      await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        {
          personId: "c-1",
          categories: null,
          eventId: "retained-c-1",
          forgottenAt: new Date(
            clock.now().getTime() - FORGET_LEDGER_GRACE_MS - 60_000,
          ).toISOString(),
          reason: "retention",
        },
      ]);
      const later = await start(config, clock);
      expect(calls).toEqual([]);
      const forgotten = (await later.events.read({ limit: 100 }))
        .filter((event) => event.type === "PersonalDataForgotten")
        .map((event) => [event.id, (event.payload as PersonalDataForgottenPayload).reason]);
      expect(forgotten).toEqual([["retained-c-1", "retention"]]);
    });
  });
};
