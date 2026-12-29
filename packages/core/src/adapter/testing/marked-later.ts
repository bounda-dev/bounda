import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../config/types.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { createEphemeralKeys } from "../../kernel/personal-data/ephemeral-keys.ts";
import { type RebuildReadModelResult, rebuildReadModel } from "../../kernel/read-model/rebuild.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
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
  // What the read model's columns mark, where the events mark otherwise.
  readonly columns?: Marks;
  // Left out, the app writes the rows itself.
  readonly projects?: boolean;
  // Looks people up by name, by the blind index of its column.
  readonly indexed?: boolean;
  // Takes notes, in the clear, or marked behind an upcast that cannot read those before it, or that
  // gives them another name and leaves the old one behind it.
  readonly notes?: "first" | "unread" | "renamed";
}

export interface MarkedLaterRegistryFunction {
  (args: MarkedLaterRegistryArgs): Registry;
}

const column = ({ f }: FieldsArgs, mark: Mark) => {
  const field = f.string().optional();
  if (mark === "none") return field.notPersonal();
  return mark === "clear" ? field.personal({ clear: true }) : field.personal();
};

const nameColumn = (args: FieldsArgs, mark: Mark, indexed: boolean) =>
  indexed ? args.f.string().optional().personal().index() : column(args, mark);

const plain = (...fields: readonly string[]) => ({
  payload: ({ z, notPersonal }: CommandPayloadArgs) =>
    z.object(Object.fromEntries(fields.map((field) => [field, notPersonal(z.string())]))),
});

const emitting =
  (event: string) =>
  ({
    command,
    events,
  }: {
    command: { payload: object };
    events: Record<string, (payload: object) => unknown>;
  }) => [events[event]?.(command.payload)];

// Everyone's row holds the name of whoever referred them, as it was when they registered, or as
// the event that says who referred them later gives it.
export const markedLaterRegistry: MarkedLaterRegistryFunction = ({
  marks,
  columns = marks,
  projects = true,
  indexed = false,
  notes,
}) =>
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
          referred: {
            payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                referrerId: person(z.string()),
                name: marks.name === "none" ? notPersonal(z.string()) : personal(z.string()),
              }),
            evolve: () => ({}),
          },
          ...(notes === undefined
            ? {}
            : {
                noted: {
                  payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
                    z.object({
                      customerId: person(z.string()),
                      [notes === "renamed" ? "text" : "note"]:
                        notes === "first" ? notPersonal(z.string()) : personal(z.string()),
                    }),
                  evolve: () => ({}),
                },
              }),
        },
        ...(notes === "unread" || notes === "renamed"
          ? {
              upcasts: {
                noted: {
                  upcasts: [
                    (payload: { readonly note: string }) => {
                      if (notes === "unread") throw new Error("cannot read the note");
                      return { ...payload, text: payload.note };
                    },
                  ],
                },
              },
            }
          : {}),
        commands: {
          register: {
            module: {
              ...plain("customerId", "name", "referredBy"),
              handler: emitting("registered"),
            },
          },
          refer: {
            module: {
              ...plain("customerId", "referrerId", "name"),
              handler: emitting("referred"),
            },
          },
          ...(notes === undefined
            ? {}
            : {
                note: { module: { ...plain("customerId", "note"), handler: emitting("noted") } },
              }),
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
            name: nameColumn(args, columns.name, indexed),
            ...(columns.referrer === null ? {} : { referrer: column(args, columns.referrer) }),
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
                      ...(columns.referrer === null ? {} : { referrer: referrer?.name ?? null }),
                    });
                  },
                },
                referred: {
                  project: ({
                    event: { payload },
                    table,
                  }: {
                    event: { payload: { customerId: string; name: string | null } };
                    table: Table<Person>;
                  }) =>
                    table.update(
                      { customerId: payload.customerId },
                      columns.referrer === null ? {} : { referrer: payload.name },
                    ),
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
          ...(indexed
            ? {
                named: {
                  payload: ({ z }: PayloadArgs) => z.object({ name: z.string() }),
                  handler: ({
                    query,
                    table,
                  }: {
                    query: { payload: { name: string } };
                    table: Table<Person>;
                  }) => table.findMany({ where: { name: query.payload.name } }),
                },
              }
            : {}),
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
  readonly refer: (customerId: string, referrerId: string) => Promise<void>;
  readonly note: (customerId: string, note: string) => Promise<void>;
  // Runs the worker until nothing is left, the backfill's rests between walks included.
  readonly work: () => Promise<void>;
  // By person, the name in their row and the one of whoever referred them.
  readonly people: () => Promise<Readonly<Record<string, readonly (string | null)[]>>>;
  readonly named: (name: string) => Promise<readonly string[]>;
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
    // As `bounda rebuild` does, with no app of that code running.
    readonly rebuild: (
      args: DeployArgs & { readonly maxEvents?: number },
    ) => Promise<RebuildReadModelResult>;
    readonly stopAll: () => Promise<void>;
    readonly clock: FixedClock;
  };
}

// One database, and the deploys that run on it, one after another or at once.
export const markedLaterWorld: MarkedLaterWorldFunction = (adapter) => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const { keyWrapper, tenantKeys } = createEphemeralKeys();
  const ledger = memory();
  const stops: (() => Promise<void>)[] = [];
  const configOf = ({ batchSize = 100, storage = adapter }: DeployArgs): Config => ({
    storage,
    runtime: {
      dispatcher: { batchSize },
      personalData: { keyWrapper, tenantKeys, forgetLedger: { store: ledger } },
    },
  });
  const deploy = async (args: DeployArgs) => {
    const logged: string[] = [];
    const count = (message: string) => () => logged.filter((line) => line === message).length;
    const app = await createApp({
      registry: markedLaterRegistry(args),
      config: configOf(args),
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
      refer: async (customerId: string, referrerId: string) => {
        await commands.refer?.({ customerId, referrerId, name: `${referrerId} Example` });
      },
      note: async (customerId: string, note: string) => {
        await commands.note?.({ customerId, note });
      },
      named: async (name: string) =>
        ((await queries.named?.({ name })) ?? []).map(({ customerId }) => customerId),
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
    rebuild: ({ maxEvents, ...args }) =>
      rebuildReadModel({
        registry: markedLaterRegistry(args),
        config: configOf(args),
        name: "people",
        ...(maxEvents === undefined ? {} : { maxEvents }),
      }),
    clock,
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

    it("goes with the person it is of once its event is marked, without anyone rebuilding", async () => {
      const storage = await create();
      const held = await storage.createStorage();
      const { deploy, stopAll } = markedLaterWorld(storage);
      stops.push(stopAll, () => held.close());
      const columns: Marks = { name: "sealed", referrer: "sealed" };
      // Who holds a key.
      const first = await deploy({ marks: columns });
      for (const person of ["ana", "bo", "cy"]) await first.register(person, "nobody");
      await first.work();
      await first.app.stop();
      const former = await deploy({ marks: { name: "none", referrer: "none" }, columns });
      await former.refer("bo", "ana");
      await former.work();
      const marked = await deploy({ marks: columns });
      await former.refer("cy", "ana");
      await marked.app.runUntilIdle();
      const all = { bo: ["bo Example", "ana Example"], cy: ["cy Example", "ana Example"] };
      expect(await marked.people()).toMatchObject(all);
      expect(await former.people()).toMatchObject(all);
      await former.app.stop();
      await marked.work();
      expect(await marked.people()).toMatchObject(all);
      await marked.app.forget("ana");
      await marked.work();
      expect(await marked.people()).toEqual({
        bo: ["bo Example", null],
        cy: ["cy Example", null],
      });
      await expectForgotten(storage, "ana", { values: ["ana Example"] });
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

    it("goes with the person it is of under the name an upcast leaves behind too", async () => {
      const storage = await create();
      const held = await storage.createStorage();
      const { deploy, stopAll } = markedLaterWorld(storage);
      stops.push(stopAll, () => held.close());
      const marks: Marks = { name: "sealed", referrer: null };
      const former = await deploy({ marks, notes: "first" });
      await former.register("ana");
      await former.note("ana", "lives in Bilbao");
      await former.work();
      await former.app.stop();

      const marked = await deploy({ marks, notes: "renamed" });
      await marked.work();
      await marked.app.forget("ana");
      await marked.work();
      await expectForgotten(storage, "ana", { values: ["ana Example", "lives in Bilbao"] });
    });
  });
};
