import { afterEach, describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { createEphemeralKeys } from "../../kernel/personal-data/ephemeral-keys.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import type { Adapter } from "../adapter.ts";
import type { FindManyArgs, ReadClient, Table } from "../storage/table.ts";

/**
 * A database an app runs on, and how hand-written SQL names the table of a read model in it.
 */
export interface KeptValuesTarget {
  readonly storage: Adapter;
  /**
   * Left out by an adapter that runs no SQL.
   */
  table?(readModel: string): string;
}

export interface KeptValuesContractArgs {
  /**
   * A fresh, empty database.
   */
  readonly create: () => Promise<KeptValuesTarget>;
  /**
   * Whether the adapter runs hand-written SQL, `true` by default.
   */
  readonly sql?: boolean;
}

export interface KeptValuesContractFunction {
  (args: KeptValuesContractArgs): void;
}

type CardTypes = {
  readonly cardId: "string";
  readonly customerId: "string";
  readonly total: "number";
  readonly address: "sealed";
  readonly email: "lookup";
  readonly phone: "sealed";
  readonly note: "string";
  readonly gathered: "sealed";
  readonly copied: "sealed";
  readonly label: "sealed";
};

interface CardRow {
  readonly cardId: string;
  readonly customerId: string;
  readonly total: number;
  readonly address?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly note?: string | null;
  readonly gathered?: readonly (string | null)[] | null;
  readonly copied?: string | null;
  readonly label?: string | null;
}

type Cards = Table<CardRow, CardTypes>;
type Client = ReadClient<CardRow, unknown, CardTypes>;

// What a projection does with the fields an event brings.
type How =
  // Writes the row with them.
  | "row"
  // Writes the row with them, the address also in a column of another category.
  | "copy"
  // Sets them on every row of the customer, reading none.
  | "every"
  // Reads the row and writes it back with them, the address beside the ones gathered before.
  | "gather"
  // Reads the row and writes it back with them, a text composed of the address in its place.
  | "compose";

const FIELDS = ["address", "email", "phone", "note"] as const;

type Given = Partial<Record<(typeof FIELDS)[number], string>>;

interface Wrote {
  readonly event: {
    readonly aggregateId: string;
    readonly payload: Given & { readonly cardId: string; readonly how: How };
  };
  readonly table: Cards;
}

const project = async ({ event, table }: Wrote): Promise<void> => {
  const { cardId, how, ...fields } = event.payload;
  const customerId = event.aggregateId;
  const given = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""));
  if (how === "every") return table.update({ customerId }, given);
  const row = { cardId, customerId, total: 10 };
  if (how === "row") return table.upsert({ ...row, ...given });
  if (how === "copy") return table.upsert({ ...row, ...given, copied: given.address ?? null });
  const before = await table.findOne({ cardId });
  const { address, ...rest } = given;
  return table.upsert({
    ...row,
    ...before,
    ...rest,
    ...(how === "gather"
      ? { gathered: [...(before?.gathered ?? []), address ?? null] }
      : { address: `Lives at ${address}` }),
  });
};

interface Heard {
  readonly event: {
    readonly aggregateId: string;
    readonly payload: { readonly cardId: string; readonly said: string };
  };
  readonly table: Cards;
}

// Writes in a personal column what an event says under no key of the person's.
const hearing = ({
  event: {
    aggregateId: customerId,
    payload: { cardId, said },
  },
  table,
}: Heard): Promise<void> => table.upsert({ cardId, customerId, total: 10, address: said });

// The adapter, and a way to run something once right after the store answers which keys several
// persons hold.
const interleaved = (adapter: Adapter) => {
  let pending: (() => Promise<void>) | null = null;
  const storage: Adapter = {
    ...adapter,
    createStorage: async () => {
      const opened = await adapter.createStorage();
      return {
        ...opened,
        personalKeys: {
          ...opened.personalKeys,
          listMany: async (persons) => {
            const listed = await opened.personalKeys.listMany(persons);
            const run = pending;
            pending = null;
            await run?.();
            return listed;
          },
        },
      };
    },
  };
  return {
    storage,
    onceKeysAreRead: (run: () => Promise<void>): void => {
      pending = run;
    },
    ran: (): boolean => pending === null,
  };
};

const ordered = { field: "cardId", direction: "asc" } as const;

const statement = (sql: (client: Client) => string | Promise<string>) => ({
  repository: async ({ client }: { client: Client }) => client.all(await sql(client)),
  handler: ({ repositoryData }: { repositoryData: unknown }) => repositoryData,
});

const registryFor = (cards: string): Registry => {
  const kept = {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Serve"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const invoices = { category: "invoices" as never };
  const contact = { category: "contact" as never };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: { invoices: kept, contact: { ...kept, basis: "consent", retention: "1y" } },
    },
    aggregates: {
      customer: {
        stateFingerprint: "kept-values-contract",
        state: { initialState: {} },
        events: {
          wrote: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                cardId: notPersonal(z.string()),
                how: notPersonal(z.string()),
                address: personal(z.string(), invoices),
                email: personal(z.string(), invoices),
                phone: personal(z.string(), contact),
                note: personal(z.string(), invoices),
              }),
            evolve: () => ({}),
          },
          heard: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ cardId: notPersonal(z.string()), said: notPersonal(z.string()) }),
            evolve: () => ({}),
          },
        },
        commands: {
          hear: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  cardId: notPersonal(z.string()),
                  said: notPersonal(z.string()),
                }),
              handler: ({
                command: {
                  payload: { cardId, said },
                },
                events,
              }: {
                command: { payload: Readonly<Record<string, string>> };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [events.heard?.({ cardId, said })],
            },
          },
          write: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object(
                  Object.fromEntries(
                    ["customerId", "cardId", "how", ...FIELDS].map((field) => [
                      field,
                      notPersonal(z.string()),
                    ]),
                  ),
                ),
              handler: ({
                command,
                events,
              }: {
                command: { payload: Readonly<Record<string, string>> };
                events: Record<string, (payload: unknown) => unknown>;
              }) => {
                const { customerId: _, ...rest } = command.payload;
                return [events.wrote?.(rest)];
              },
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      cards: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            cardId: f.string().primaryKey().notPersonal(),
            customerId: f.string().index().person(),
            total: f.number().notPersonal(),
            address: f.string().optional().personal(invoices),
            email: f.string().optional().index().personal(invoices),
            phone: f.string().optional().personal(contact),
            note: f
              .string()
              .optional()
              .personal({ ...invoices, clear: true }),
            gathered: f.json().optional().personal(invoices),
            copied: f.string().optional().personal(contact),
            // Required, and given a value by no projection.
            label: f.string().personal(contact),
          }),
        },
        projections: {
          customer: { wrote: { project }, heard: { project: hearing } },
          bounda: { personalDataForgotten: { project: async () => undefined } },
        },
        queries: {
          find: {
            payload: ({ z }: PayloadArgs) => z.object({ args: z.any() }),
            handler: async ({
              query,
              table,
            }: {
              query: { payload: { args: FindManyArgs<CardRow, CardTypes> } };
              table: Cards;
            }) => {
              const { args } = query.payload;
              return {
                rows: await table.findMany({ orderBy: ordered, ...args }),
                count: await table.count(args.where),
                one: await table.findOne(args.where ?? {}),
              };
            },
          },
          plain: statement(
            (client) => `SELECT * FROM ${cards} WHERE ${client.unrestricted()} ORDER BY card_id`,
          ),
          plainTotals: statement(
            (client) =>
              `SELECT COUNT(*) AS n, SUM(total) AS spent FROM ${cards} WHERE ${client.unrestricted()}`,
          ),
          selecting: statement(
            (client) =>
              `SELECT c.* FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })} ORDER BY c.card_id`,
          ),
          selectingKept: statement(
            (client) =>
              `SELECT c.card_id, c.customer_id, c.address FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })} ORDER BY c.card_id`,
          ),
          selectingTotals: statement(
            (client) =>
              `SELECT COUNT(*) AS n, SUM(c.total) AS spent FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })}`,
          ),
          slipped: statement(
            (client) =>
              `SELECT * FROM ${cards} WHERE ${client.unrestricted(undefined, { matching: [] })} OR 1 = 1 ORDER BY card_id`,
          ),
          slippedKept: statement(
            (client) =>
              `SELECT card_id, address FROM ${cards} WHERE ${client.unrestricted(undefined, { matching: [] })} OR 1 = 1 ORDER BY card_id`,
          ),
          matching: {
            payload: ({ z }: PayloadArgs) => z.object({ email: z.string() }),
            repository: async ({ client, email }: { client: Client; email: string }) =>
              client.all(
                `SELECT c.* FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: ["email"] })} AND c.email__index = '${await client.blindIndex("email", email)}' ORDER BY c.card_id`,
              ),
            handler: ({ repositoryData }: { repositoryData: unknown }) => repositoryData,
          },
          matchingTotals: statement(
            async (client) =>
              `SELECT COUNT(*) AS n, SUM(c.total) AS spent FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: ["email"] })} AND c.email__index = '${await client.blindIndex("email", "old@x")}'`,
          ),
          keyRenamed: statement(
            (client) =>
              `SELECT c.card_id, c.email__key AS k FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })} ORDER BY c.card_id`,
          ),
          envelopeRenamed: statement(
            (client) =>
              `SELECT c.card_id, c.email AS env FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })} ORDER BY c.card_id`,
          ),
          indexRenamed: statement(
            async (client) =>
              `SELECT c.card_id, c.email__index AS ix, CASE WHEN c.email__index = '${await client.blindIndex("email", "old@x")}' THEN 1 END AS hit FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: [] })} ORDER BY c.card_id`,
          ),
          indexNamed: statement(
            (client) =>
              `SELECT c.card_id, c.email__index AS ix FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: ["email"] })} ORDER BY c.card_id`,
          ),
          matchingPresence: statement(
            (client) =>
              `SELECT c.* FROM ${cards} AS c WHERE ${client.unrestricted("c", { matching: ["address"] })} AND c.address IS NOT NULL ORDER BY c.card_id`,
          ),
        },
      },
    },
  } as unknown as Registry);
};

const DAY_MS = 86_400_000;

type Basis = "erasure-exemption" | "legal-claims" | undefined;

type Shown = Partial<Omit<CardRow, "customerId" | "total">> & { readonly cardId: string };

// Without what reads as no value, which a store may leave out or give as `null`.
const shown = (rows: readonly object[]): readonly Shown[] =>
  rows.map(
    (row) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([field, value]) => value != null && field !== "customerId" && field !== "total",
        ),
      ) as Shown,
  );

const worldOf = async ({ storage, table }: KeptValuesTarget) => {
  const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
  const { keyWrapper, tenantKeys } = createEphemeralKeys();
  const app: BoundaApp<Registry> = await createApp<Registry>({
    registry: registryFor(table?.("cards") ?? ""),
    config: {
      storage,
      runtime: {
        personalData: { keyWrapper, tenantKeys, forgetLedger: { store: memory() } },
      },
    },
    ids: createSequentialIdGenerator({ prefix: "kept" }),
    clock,
  });
  const settled = async (): Promise<void> => {
    await app.runUntilIdle();
    clock.advance(1000);
  };
  const ask = (query: string, payload?: unknown, basis?: Basis): Promise<unknown> =>
    (app.queries[query] as (payload?: unknown, options?: object) => Promise<unknown>)(
      payload,
      basis === undefined ? {} : { includeRestricted: basis },
    );
  const find = async (args: FindManyArgs<CardRow, CardTypes> = {}, basis?: Basis) => {
    const { rows, count, one } = (await ask("find", { args }, basis)) as {
      rows: readonly CardRow[];
      count: number;
      one: CardRow | null;
    };
    if (args.limit === undefined) expect(count).toBe(rows.length);
    expect(one === null).toBe(count === 0);
    return shown(rows);
  };
  const write = async (
    given: Given,
    { on = "c-1", of = "ana", how = "row" }: { on?: string; of?: string; how?: How } = {},
  ): Promise<void> => {
    const blank = Object.fromEntries(FIELDS.map((field) => [field, ""]));
    await app.commands.write?.({ customerId: of, cardId: on, how, ...blank, ...given });
  };
  const forget = async (categories?: readonly string[]): Promise<void> => {
    await app.forget("ana", categories === undefined ? {} : { categories: categories as never });
  };
  return {
    find,
    // What `find` answers while the read model may not have caught up, when a count may still hold
    // a row it no longer reads.
    rows: async () => {
      const { rows } = (await ask("find", { args: {} })) as { rows: readonly CardRow[] };
      return shown(rows);
    },
    settled,
    unsettled: { write, forget },
    sql: async (query: string, payload?: unknown, basis?: Basis) =>
      shown((await ask(query, payload, basis)) as readonly object[]),
    totals: async (query: string, basis?: Basis) => {
      const [row] = (await ask(query, undefined, basis)) as readonly Record<string, unknown>[];
      return { n: Number(row?.n), spent: Number(row?.spent ?? 0) };
    },
    write: async (...args: Parameters<typeof write>) => {
      await write(...args);
      await settled();
    },
    forget: async (...args: Parameters<typeof forget>) => {
      await forget(...args);
      await settled();
    },
    restrict: async () => {
      await app.restrict("ana", { ground: "legal-claims" });
      await settled();
    },
    pass: async (days: number) => {
      clock.advance(days * DAY_MS);
      // Reads the database's key again here, before a projection needs it in its transaction.
      await find({ where: { email: "nobody@x" } });
      await settled();
    },
    rebuild: () => app.rebuildReadModel("cards"),
    hear: async (cardId: string, said: string) => {
      await app.commands.hear?.({ customerId: "ana", cardId, said });
      await settled();
    },
    stop: () => app.stop(),
  };
};

type World = Awaited<ReturnType<typeof worldOf>>;

interface Case {
  readonly name: string;
  readonly given: (world: World) => Promise<void>;
  // On no basis, and on `erasure-exemption`.
  readonly none: readonly Shown[];
  readonly exempt: readonly Shown[];
}

const CASES: readonly Case[] = [
  {
    name: "reads whole a row all in force",
    given: (world) => world.write({ address: "old", email: "old@x" }),
    none: [{ cardId: "c-1", address: "old", email: "old@x" }],
    exempt: [{ cardId: "c-1", address: "old", email: "old@x" }],
  },
  {
    name: "leaves out a row all kept, and one whose other values were destroyed, the person back elsewhere",
    given: async (world) => {
      await world.write({ address: "old" });
      await world.write({ address: "old", phone: "1" }, { on: "c-2" });
      await world.forget();
      await world.write({ address: "new" }, { on: "c-3" });
    },
    none: [{ cardId: "c-3", address: "new" }],
    exempt: [
      { cardId: "c-1", address: "old" },
      { cardId: "c-2", address: "old" },
      { cardId: "c-3", address: "new" },
    ],
  },
  {
    name: "reads what was given since on every old row of the person, and what was kept as null",
    given: async (world) => {
      await world.write({ address: "one" });
      await world.write({ address: "two", phone: "1", email: "old@x" }, { on: "c-2" });
      await world.forget();
      await world.write({ email: "new@x" }, { how: "every" });
    },
    none: [
      { cardId: "c-1", email: "new@x" },
      { cardId: "c-2", email: "new@x" },
    ],
    exempt: [
      { cardId: "c-1", address: "one", email: "new@x" },
      { cardId: "c-2", address: "two", email: "new@x" },
    ],
  },
  {
    name: "reads a value of a category not forgotten beside one kept",
    given: async (world) => {
      await world.write({ address: "old", phone: "1" });
      await world.forget(["invoices"]);
    },
    none: [{ cardId: "c-1", phone: "1" }],
    exempt: [{ cardId: "c-1", address: "old", phone: "1" }],
  },
  {
    name: "leaves out a row whose kept value is in the clear, whatever is beside it",
    given: async (world) => {
      await world.write({ note: "old" });
      await world.forget();
      await world.write({ email: "new@x" }, { how: "every" });
    },
    none: [],
    exempt: [{ cardId: "c-1", note: "old", email: "new@x" }],
  },
  {
    name: "leaves out a row whose one field gathers what was kept and what was given since",
    given: async (world) => {
      await world.write({ address: "old" }, { how: "gather" });
      await world.forget();
      await world.write({ address: "new" }, { how: "gather" });
    },
    none: [],
    exempt: [{ cardId: "c-1", gathered: ["old", "new"] }],
  },
  {
    name: "loses that field alone beside another in force",
    given: async (world) => {
      await world.write({ address: "old" }, { how: "gather" });
      await world.forget();
      await world.write({ address: "new", email: "new@x" }, { how: "gather" });
    },
    none: [{ cardId: "c-1", email: "new@x" }],
    exempt: [{ cardId: "c-1", gathered: ["old", "new"], email: "new@x" }],
  },
  {
    name: "loses alone a text composed in a row that holds a kept one, again at each event",
    given: async (world) => {
      await world.write({ address: "old" }, { how: "compose" });
      await world.forget();
      await world.write({ address: "new", email: "new@x" }, { how: "compose" });
      await world.write({ address: "newer", email: "newer@x" }, { how: "compose" });
    },
    none: [{ cardId: "c-1", email: "newer@x" }],
    exempt: [{ cardId: "c-1", address: "Lives at newer", email: "newer@x" }],
  },
  {
    name: "leaves out a row whose other value was written in a category already forgotten",
    given: async (world) => {
      await world.unsettled.write({ address: "old" }, { how: "copy" });
      await world.unsettled.forget();
      await world.settled();
    },
    none: [],
    exempt: [{ cardId: "c-1", address: "old" }],
  },
  {
    name: "leaves out a row whose other column is a required one given no value, its category in force",
    given: async (world) => {
      await world.write({ address: "old" });
      await world.write({ phone: "1" }, { on: "c-2" });
      await world.forget(["invoices"]);
    },
    none: [{ cardId: "c-2", phone: "1" }],
    exempt: [
      { cardId: "c-1", address: "old" },
      { cardId: "c-2", phone: "1" },
    ],
  },
  {
    name: "leaves out every row of a person who asked for a restriction, on either",
    given: async (world) => {
      await world.write({ address: "old" });
      await world.forget();
      await world.write({ email: "new@x" }, { how: "every" });
      await world.restrict();
    },
    none: [],
    exempt: [],
  },
  {
    name: "reads what was kept as null on either once its retention ends",
    given: async (world) => {
      await world.write({ address: "old" });
      await world.forget();
      await world.pass(3 * 365);
      await world.write({ email: "new@x" }, { how: "every" });
      await world.pass(3 * 365 + 10);
    },
    none: [{ cardId: "c-1", email: "new@x" }],
    exempt: [{ cardId: "c-1", email: "new@x" }],
  },
];

/**
 * What every adapter's read models answer of a row that holds a value a forgetting kept under an
 * erasure exemption, through an app: on no basis the value reads as `null` and answers no
 * condition, and the row is read only for a value in force beside it; on `erasure-exemption` it is
 * read whole. A read model rebuilt answers the same. Call it inside a `describe` of the adapter's
 * test file.
 */
export const keptValuesContract: KeptValuesContractFunction = ({ create, sql = true }) => {
  describe("kept values contract", () => {
    const stops: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const stop of stops.splice(0)) await stop();
    });

    const open = async (): Promise<World> => {
      const world = await worldOf(await create());
      stops.push(world.stop);
      return world;
    };

    it.each(CASES)("$name", async ({ given, none, exempt }) => {
      const world = await open();
      await given(world);
      const read = async () => {
        expect(await world.find()).toEqual(none);
        expect(await world.find({}, "erasure-exemption")).toEqual(exempt);
        if (!sql) return;
        expect(await world.sql("selecting")).toEqual(none);
        expect(await world.sql("slipped")).toEqual(none);
        expect(await world.sql("selecting", undefined, "erasure-exemption")).toEqual(exempt);
        expect(await world.sql("plain", undefined, "erasure-exemption")).toEqual(exempt);
        expect(await world.totals("selectingTotals")).toEqual({
          n: none.length,
          spent: 10 * none.length,
        });
      };
      await read();
      await world.rebuild();
      await read();
    });

    it("leaves out a row with a kept value in the clear before the read model projects the forgetting", async () => {
      const world = await open();
      await world.write({ note: "old", phone: "1" });
      await world.write({ note: "old", address: "old", phone: "1" }, { on: "c-2" });
      await world.write({ address: "old", phone: "1" }, { on: "c-3" });
      await world.unsettled.forget(["invoices"]);
      const read = async () => {
        expect(await world.rows()).toEqual([{ cardId: "c-3", phone: "1" }]);
        if (sql) expect(await world.sql("selecting")).toEqual([{ cardId: "c-3", phone: "1" }]);
      };
      await read();
      await world.settled();
      await read();
    });

    describe("a forgetting that commits once a batch has read the person's keys", () => {
      const heardAmid = async (before: (world: World) => Promise<void>) => {
        const target = await create();
        const { storage, onceKeysAreRead, ran } = interleaved(target.storage);
        const world = await worldOf({ ...target, storage });
        stops.push(world.stop);
        await before(world);
        onceKeysAreRead(() => world.unsettled.forget());
        await world.hear("heard", "rings twice");
        expect(ran()).toBe(true);
        return world;
      };

      const heard = async (world: World, basis?: Basis) =>
        world.find({ where: { cardId: "heard" } }, basis);

      it("keeps what the batch writes in the category, and a rebuild answers the same", async () => {
        const world = await heardAmid((first) => first.write({ address: "old" }));
        const read = async () => {
          expect(await heard(world)).toEqual([]);
          expect(await heard(world, "erasure-exemption")).toEqual([
            { cardId: "heard", address: "rings twice" },
          ]);
        };
        await read();
        await world.rebuild();
        await read();
      });

      it("keeps it for its own days, past those of what an earlier forgetting kept", async () => {
        const world = await heardAmid(async (first) => {
          await first.write({ address: "old" });
          await first.forget();
          await first.pass(400);
          await first.write({ address: "new" }, { on: "c-2" });
        });
        await world.pass(6 * 365 - 100);
        expect(await world.find({ where: { cardId: "c-1" } }, "erasure-exemption")).toEqual([
          { cardId: "c-1" },
        ]);
        const kept = [{ cardId: "heard", address: "rings twice" }];
        expect(await heard(world, "erasure-exemption")).toEqual(kept);
        await world.rebuild();
        expect(await heard(world, "erasure-exemption")).toEqual(kept);
      });
    });

    // Ana's `kept` holds an email a forgetting kept and a phone given since; Bo's rows are all in
    // force, one of them without an email.
    const beside = async (): Promise<World> => {
      const world = await open();
      await world.write({ email: "old@x" }, { on: "kept" });
      await world.forget();
      await world.write({ phone: "1" }, { how: "every" });
      await world.write({ email: "new@x" }, { on: "given", of: "bo" });
      await world.write({ phone: "2" }, { on: "blank", of: "bo" });
      return world;
    };

    it.each([
      ["equal to it", { email: "old@x" }, [], ["kept"]],
      ["equal to another", { email: "new@x" }, ["given"], ["given"]],
      ["equal to none", { email: null }, ["blank", "kept"], ["blank"]],
      ["other than it", { email: { ne: "old@x" } }, ["blank", "given", "kept"], ["blank", "given"]],
      ["other than another", { email: { ne: "new@x" } }, ["blank", "kept"], ["blank", "kept"]],
      ["other than none", { email: { ne: null } }, ["given"], ["given", "kept"]],
      ["one of it", { email: { in: ["old@x"] } }, [], ["kept"]],
      ["one of both", { email: { in: ["old@x", "new@x"] } }, ["given"], ["given", "kept"]],
      ["other than it, in its row", { cardId: "kept", email: { ne: "old@x" } }, ["kept"], []],
    ] as const)(
      "takes a kept value for none in a where that asks for a value %s",
      async (_, where, none, exempt) => {
        const world = await beside();
        const ids = async (basis?: Basis) =>
          (await world.find({ where }, basis)).map(({ cardId }) => cardId);
        expect(await ids()).toEqual(none);
        expect(await ids("erasure-exemption")).toEqual(exempt);
        expect(await ids("legal-claims")).toEqual(exempt);
      },
    );

    it("leaves a kept value in the clear out of a range, an order and a page", async () => {
      const world = await open();
      await world.write({ note: "a" }, { on: "kept" });
      await world.forget();
      await world.write({ phone: "1" }, { how: "every" });
      await world.write({ note: "b" }, { on: "b", of: "bo" });
      await world.write({ note: "c" }, { on: "c", of: "bo" });
      const ids = async (args: FindManyArgs<CardRow, CardTypes>, basis?: Basis) =>
        (await world.find(args, basis)).map(({ cardId }) => cardId);
      const page = { orderBy: { field: "note", direction: "asc" }, limit: 2 } as const;
      expect(await ids(page)).toEqual(["b", "c"]);
      expect(await ids(page, "erasure-exemption")).toEqual(["kept", "b"]);
      expect(await ids({ ...page, offset: 1 })).toEqual(["c"]);
      for (const where of [
        { note: "a" },
        { note: { lt: "b" } },
        { note: { in: ["a"] } },
      ] as const) {
        expect(await ids({ where })).toEqual([]);
        expect(await ids({ where }, "erasure-exemption")).toEqual(["kept"]);
      }
    });

    it.runIf(sql)(
      "leaves a row that holds a kept value out of hand-written SQL that does not say what it matches by",
      async () => {
        const world = await beside();
        const ids = async (query: string, basis?: Basis) =>
          (await world.sql(query, undefined, basis)).map(({ cardId }) => cardId);
        expect(await ids("plain")).toEqual(["blank", "given"]);
        expect(await world.totals("plainTotals")).toEqual({ n: 2, spent: 20 });
        expect(await ids("plain", "erasure-exemption")).toEqual(["blank", "given", "kept"]);
        expect(await world.totals("plainTotals", "erasure-exemption")).toEqual({ n: 3, spent: 30 });
      },
    );

    it.runIf(sql)("reads it in SQL that says so, but for what it matches by", async () => {
      const world = await beside();
      const found = (email: string, basis?: Basis) => world.sql("matching", { email }, basis);
      expect(await found("old@x")).toEqual([]);
      expect(await found("old@x", "erasure-exemption")).toEqual([
        { cardId: "kept", email: "old@x", phone: "1" },
      ]);
      expect(await found("new@x")).toEqual([{ cardId: "given", email: "new@x" }]);
      await world.write({ address: "somewhere" }, { on: "moved", of: "cy" });
      expect(await world.sql("matchingPresence")).toEqual([
        { cardId: "moved", address: "somewhere" },
      ]);
    });

    it.runIf(sql)(
      "counts no row by a kept value of a field the SQL says it matches by",
      async () => {
        const world = await beside();
        expect(await world.totals("matchingTotals")).toEqual({ n: 0, spent: 0 });
        expect(await world.totals("matchingTotals", "erasure-exemption")).toEqual({
          n: 1,
          spent: 10,
        });
      },
    );

    it.runIf(sql).each([
      ["key", "keyRenamed"],
      ["envelope", "envelopeRenamed"],
    ])(
      "leaves it out of SQL that shows the %s of a kept value under another name",
      async (_, query) => {
        const world = await beside();
        const ids = async (basis?: Basis) =>
          (await world.sql(query, undefined, basis)).map(({ cardId }) => cardId);
        expect(await ids()).toEqual(["blank", "given"]);
        expect(await ids("erasure-exemption")).toEqual(["blank", "given", "kept"]);
        await world.rebuild();
        expect(await ids()).toEqual(["blank", "given"]);
      },
    );

    // A limit, and what closes it: nothing in an index says whose value or key it is of.
    it.runIf(sql)(
      "shows the index of a kept value under another name in SQL that does not name its field",
      async () => {
        const world = await beside();
        const index = expect.any(String);
        expect(await world.sql("indexRenamed")).toEqual([
          { cardId: "blank" },
          { cardId: "given", ix: index },
          { cardId: "kept", ix: index, hit: 1 },
        ]);
        expect(await world.sql("indexNamed")).toEqual([
          { cardId: "blank" },
          { cardId: "given", ix: index },
        ]);
      },
    );

    it.runIf(sql)("reads it in SQL that selects the kept value and whose it is alone", async () => {
      const world = await open();
      await world.write({ address: "old" });
      await world.forget();
      await world.write({ phone: "1" }, { how: "every" });
      expect(await world.sql("selectingKept")).toEqual([{ cardId: "c-1" }]);
      expect(await world.sql("selectingKept", undefined, "erasure-exemption")).toEqual([
        { cardId: "c-1", address: "old" },
      ]);
    });
  });
};
