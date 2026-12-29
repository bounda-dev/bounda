import { afterEach, describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { createEphemeralKeys } from "../../kernel/personal-data/ephemeral-keys.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { expectForgotten } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { Table } from "../storage/table.ts";

export type Mark = "none" | "sealed" | "clear";

// What a deploy marks: the name in the event and in its column, and the column that copies the name
// of who referred the person into their row, `null` when the view has no such column.
export interface Marks {
  readonly name: Mark;
  readonly referrer: Mark | null;
}

export interface Person {
  readonly customerId: string;
  readonly name?: string | null;
  readonly referrer?: string | null;
}

export interface MarkedLaterRegistryArgs {
  readonly marks: Marks;
  // Left out, the app writes the rows itself.
  readonly projects?: boolean;
}

export interface MarkedLaterRegistryFunction {
  (args: MarkedLaterRegistryArgs): Registry;
}

const column = ({ f }: FieldsArgs, mark: Mark) => {
  const field = f.string().optional();
  if (mark === "none") return field.notPersonal();
  return mark === "clear" ? field.personal({ clear: true }) : field.personal();
};

// Everyone's row holds the name of whoever referred them, as it was when they registered.
export const markedLaterRegistry: MarkedLaterRegistryFunction = ({ marks, projects = true }) =>
  stamped({
    aggregates: {
      customer: {
        stateFingerprint: "marked-later",
        state: { initialState: {} },
        events: {
          registered: {
            payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
              z.object({
                customerId: person(z.string()),
                name: marks.name === "none" ? notPersonal(z.string()) : personal(z.string()),
                referredBy: notPersonal(z.string()),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          register: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  name: notPersonal(z.string()),
                  referredBy: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: object };
                events: Record<string, (payload: object) => unknown>;
              }) => [events.registered?.(command.payload)],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      people: {
        view: {
          fields: (args: FieldsArgs) => ({
            customerId: args.f.string().primaryKey().person(),
            name: column(args, marks.name),
            ...(marks.referrer === null ? {} : { referrer: column(args, marks.referrer) }),
          }),
        },
        projections: projects
          ? {
              customer: {
                registered: {
                  project: async ({
                    event: { payload },
                    table,
                  }: {
                    event: {
                      payload: { customerId: string; name: string | null; referredBy: string };
                    };
                    table: Table<Person>;
                  }) => {
                    const referrer = await table.findOne({ customerId: payload.referredBy });
                    await table.upsert({
                      customerId: payload.customerId,
                      name: payload.name,
                      ...(marks.referrer === null ? {} : { referrer: referrer?.name ?? null }),
                    });
                  },
                },
              },
              bounda: {
                personalDataForgotten: {
                  project: ({
                    event,
                    table,
                  }: {
                    event: { payload: { personId: string } };
                    table: Table<Person>;
                  }) => table.delete({ customerId: event.payload.personId }),
                },
              },
            }
          : {},
        queries: {
          people: {
            handler: ({ table }: { table: Table<Person> }) =>
              table.findMany({ orderBy: { field: "customerId", direction: "asc" } }),
          },
        },
      },
    },
  } as unknown as Registry);

export interface Deployed {
  readonly app: BoundaApp;
  // How often this instance put a rebuilt table in place, or settled one where it was.
  readonly rebuilt: () => number;
  readonly settledInPlace: () => number;
  readonly register: (customerId: string, referredBy?: string) => Promise<void>;
  // Runs the worker until nothing is left, the backfill's rests between walks included.
  readonly work: () => Promise<void>;
  // By person, the name in their row and the one of whoever referred them.
  readonly people: () => Promise<Readonly<Record<string, readonly (string | null)[]>>>;
}

export interface DeployArgs extends MarkedLaterRegistryArgs {
  readonly batchSize?: number;
  readonly storage?: Adapter;
}

export interface MarkedLaterWorldFunction {
  (
    adapter: Adapter,
  ): {
    readonly deploy: (args: DeployArgs) => Promise<Deployed>;
    readonly stopAll: () => Promise<void>;
  };
}

// One database, and the deploys that run on it, one after another or at once.
export const markedLaterWorld: MarkedLaterWorldFunction = (adapter) => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const { keyWrapper, tenantKeys } = createEphemeralKeys();
  const ledger = memory();
  const stops: (() => Promise<void>)[] = [];
  const deploy = async ({ batchSize = 100, storage = adapter, ...registry }: DeployArgs) => {
    const logged: string[] = [];
    const count = (message: string) => () => logged.filter((line) => line === message).length;
    const app = await createApp({
      registry: markedLaterRegistry(registry),
      config: {
        storage,
        runtime: {
          dispatcher: { batchSize },
          personalData: { keyWrapper, tenantKeys, forgetLedger: { store: ledger } },
        },
      },
      clock,
      logger: { ...silentLogger, info: (message) => logged.push(message) },
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: object) => Promise<unknown>
    >;
    const queries = app.queries as unknown as Record<
      string,
      (payload: object) => Promise<readonly Person[]>
    >;
    return {
      app,
      rebuilt: count("read model rebuilt"),
      settledInPlace: count("read model settled"),
      register: async (customerId: string, referredBy = "ana") => {
        await commands.register?.({ customerId, name: `${customerId} Example`, referredBy });
      },
      work: async () => {
        for (let walks = 0; walks < 2; walks += 1) {
          await app.runUntilIdle();
          clock.advance(120_000);
        }
        await app.runUntilIdle();
      },
      people: async () =>
        Object.fromEntries(
          ((await queries.people?.({})) ?? []).map(({ customerId, name, referrer }) => [
            customerId,
            [name ?? null, referrer ?? null],
          ]),
        ),
    };
  };
  return {
    deploy,
    stopAll: async () => {
      for (const stop of stops.splice(0)) await stop();
    },
  };
};

export interface MarkedLaterCasesArgs {
  readonly create: () => Promise<Adapter>;
}

export interface MarkedLaterCasesFunction {
  (args: MarkedLaterCasesArgs): void;
}

// What `copiedValuesContract` holds of a copy a deploy marks after it was made.
export const markedLaterCases: MarkedLaterCasesFunction = ({ create }) => {
  describe("a copy whose column is marked later", () => {
    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop();
    });

    it.each<[string, Marks, Marks]>([
      ["sealed", { name: "sealed", referrer: "none" }, { name: "sealed", referrer: "sealed" }],
      ["in the clear", { name: "sealed", referrer: "none" }, { name: "sealed", referrer: "clear" }],
      [
        "with the event it comes from",
        { name: "none", referrer: "none" },
        { name: "sealed", referrer: "sealed" },
      ],
    ])("goes with the person it is of, %s, without anyone rebuilding", async (_, before, after) => {
      const storage = await create();
      // Keeps a database in memory from going with the first deploy.
      const held = await storage.createStorage();
      const { deploy, stopAll } = markedLaterWorld(storage);
      stops.push(stopAll, () => held.close());
      const former = await deploy({ marks: before });
      await former.register("ana");
      await former.register("bo");
      await former.work();
      await former.app.stop();

      const marked = await deploy({ marks: after });
      await marked.work();
      expect(await marked.people()).toEqual({
        ana: ["ana Example", null],
        bo: ["bo Example", "ana Example"],
      });
      await marked.app.forget("ana");
      await marked.work();
      expect((await marked.people()).bo).toEqual(["bo Example", null]);
      await expectForgotten(storage, "ana", { values: ["ana Example"] });
    });
  });
};
