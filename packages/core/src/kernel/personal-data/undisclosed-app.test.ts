import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { OnPersonalDataAccessArgs } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { gdpr } from "../laws/gdpr.ts";
import type { Law } from "../laws/law.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { askedUnder, lawSaying, ledgerFor, under } from "../test-support.ts";
import type { PersonalDataExport } from "./export.ts";

// A law of the tests' own that never discloses the number of a card, and whose export is asked
// under it alone.
const silent = lawSaying("silent", {
  undisclosedKinds: ["bank-or-card-numbers", "credentials"],
  exportedAlone: true,
});

const CARD = "4111-1111";
const NAME = "Ada Lovelace";

const NEVER = "never-disclosed";

// The category the card is marked in, `undefined` for the default one.
type Category = "cards" | "contact" | "both" | undefined;

// What a deploy makes of the card: its field as it was, under another name by an upcast, read into
// a text with the name or into the name itself, dropped with nothing said, or its event, its command and its process retired, or the whole aggregate.
type Shape =
  | "same"
  | "renamed"
  | "joined"
  | "folded"
  | "dropped"
  | "unread"
  | "retired"
  | "aggregateRetired";

interface Deploy {
  readonly card?: Category;
  readonly shape?: Shape;
  // The kinds a category `both` holds, retired once nothing is marked in it; it is not declared
  // without them.
  readonly both?: readonly PersonalDataKind[];
  // Whether `both` stays in use once the card leaves it.
  readonly live?: boolean;
  // Whether `cards` is kept for less than the rest, so that a move to it waits for an operator.
  readonly shorter?: boolean;
  // Whether the app no longer declares `cards`.
  readonly dropped?: boolean;
  readonly laws?: readonly Law[];
  // Whether charging a card adds it instead of failing.
  readonly charges?: boolean;
  // How a read model keeps the card.
  readonly column?: "sealed" | "clear" | "key";
  // The category the read model marks it in, that of the event when left out.
  readonly copied?: Category;
  // Whether a policy charges what an event adds, which writes it again, at once or on a schedule.
  readonly relays?: "at once" | "later";
  // Whether the projection writes back the number its row had.
  readonly rewrites?: boolean;
}

// The name of what a policy had written again.
const RELAYED = "Relayed";

const said = {
  basis: "contract",
  retention: "2y",
  purposes: ["Serve the person"],
  sources: ["data-subject"],
};

const declared = ({ card, both, live, shorter, dropped = false }: Deploy) => ({
  automatedDecisions: {},
  categories: {
    contact: { ...said, holds: ["identifiers"] },
    ...(dropped
      ? {}
      : {
          cards: {
            ...said,
            ...(shorter ? { retention: "1y" } : {}),
            holds: ["bank-or-card-numbers"],
          },
        }),
    ...(both === undefined
      ? {}
      : { both: { ...said, holds: both, ...(card === "both" || live ? {} : { retired: true }) } }),
  },
});

type Handler = (args: {
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload: unknown) => unknown>;
}) => unknown[];

const same = ({ state }: { readonly state: object }) => state;

const registryOf = (deploy: Deploy): Registry => {
  const { card, shape = "same", laws = [silent], column = "sealed" } = deploy;
  const personalData = under(declared(deploy) as never, laws);
  if (shape === "aggregateRetired") {
    return stamped({
      personalData,
      retiredAggregates: { customer: { state: { retired: true }, literals: {} } },
      aggregates: {},
      readModels: {},
    } as unknown as Registry);
  }
  const fields: Partial<Record<Shape, string>> = {
    renamed: "number",
    joined: "text",
    folded: "name",
  };
  const field = fields[shape] ?? "card";
  const rename = ({ card: held, name, ...rest }: Record<string, unknown>) => {
    if (shape === "unread") throw new Error("cannot be read");
    if (shape === "folded") return { ...rest, name: `${name} ${held}` };
    if (shape === "joined") return { ...rest, name, text: `${name} ${held}` };
    return { ...rest, name, number: held };
  };
  const upcasts = { upcasts: [rename] };
  const reshaped = field !== "card";
  const marks = ({ z, personal }: EventPayloadArgs) => ({
    name: personal(z.string(), { category: "contact" as never }),
    ...(shape === "dropped"
      ? {}
      : {
          [field]:
            card === undefined
              ? personal(z.string())
              : personal(z.string(), { category: card as never }),
        }),
  });
  const command = (handler: Handler, over: object = {}) => ({
    module: {
      payload: (args: CommandPayloadArgs) =>
        args.z.object({
          customerId: args.notPersonal(args.z.string()),
          ...marks(args as unknown as EventPayloadArgs),
        }),
      handler,
    },
    ...over,
  });
  const gone = shape === "retired";
  return stamped({
    personalData,
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: gone
          ? {}
          : {
              cardAdded: {
                payload: (args: EventPayloadArgs) => args.z.object(marks(args)),
                evolve: same,
              },
            },
        ...(gone ? { retired: { cardAdded: { retired: true } } } : {}),
        ...(reshaped ? { upcasts: { cardAdded: upcasts } } : {}),
        commands: gone
          ? {}
          : {
              addCard: command(({ command: { payload }, events }) => {
                const { customerId: _, ...given } = payload;
                return [events.cardAdded?.(given)];
              }),
              // Fails for good, quoting what it was given.
              chargeCard: command(
                ({ command: { payload }, events }) => {
                  if (deploy.charges) {
                    const { customerId: _, ...given } = payload;
                    return [events.cardAdded?.(given)];
                  }
                  throw new Error(`cannot charge ${payload[field]}`);
                },
                reshaped || shape === "unread" ? { upcasts } : {},
              ),
            },
        policies:
          gone || deploy.relays === undefined
            ? {}
            : {
                relayOnCardAdded: {
                  module: {
                    on: "CardAdded",
                    handler: async ({
                      event,
                      commands,
                    }: {
                      event: { aggregateId: string; payload: Record<string, unknown> };
                      commands: Record<string, (payload: object, options: object) => Promise<void>>;
                    }) => {
                      if (event.payload.name === RELAYED) return;
                      await commands.chargeCard?.(
                        {
                          customerId: event.aggregateId,
                          name: RELAYED,
                          [field]: event.payload[field],
                        },
                        deploy.relays === "later" ? { delay: "1ms" } : {},
                      );
                    },
                  },
                },
              },
        ...(gone
          ? { processes: {}, retiredProcesses: { charging: { retired: true } } }
          : {
              processes: {
                charging: {
                  module: {
                    config: ({ events }: { events: { customer: Record<string, string> } }) => ({
                      startedBy: [events.customer.CardAdded],
                      completedBy: [],
                    }),
                    state: ({ z, personal }: EventPayloadArgs) =>
                      z.object({
                        held: (card === undefined
                          ? personal(z.string())
                          : personal(z.string(), { category: card as never })
                        )
                          .nullable()
                          .default(null),
                      }),
                  },
                  handlers: {
                    customer: {
                      cardAdded: {
                        handler: ({ event }: { event: { payload: Record<string, unknown> } }) => ({
                          held: event.payload[field] ?? null,
                        }),
                      },
                    },
                  },
                },
              },
            }),
      },
    },
    readModels: gone
      ? {}
      : {
          cards: {
            view: {
              fields: ({ f }: FieldsArgs) => {
                const own = deploy.copied ?? card;
                const category = own === undefined ? {} : { category: own as never };
                return column === "key"
                  ? {
                      number: f
                        .string()
                        .primaryKey()
                        .personal({ ...category, clear: true }),
                      customerId: f.string().person(),
                      name: f.string().personal({ category: "contact" as never }),
                    }
                  : {
                      customerId: f.string().primaryKey().person(),
                      number: f
                        .string()
                        .personal(column === "clear" ? { ...category, clear: true } : category),
                      name: f.string().personal({ category: "contact" as never }),
                    };
              },
            },
            projections: {
              customer: {
                cardAdded: {
                  project: async ({
                    event,
                    table,
                  }: {
                    event: StoredEvent<"CardAdded", Record<string, string>>;
                    table: Table<Record<string, unknown>>;
                  }) => {
                    const row = deploy.rewrites
                      ? await table.findOne({ customerId: event.aggregateId })
                      : null;
                    await table.upsert({
                      customerId: event.aggregateId,
                      number: row?.number ?? event.payload[field] ?? "none",
                      name: event.payload.name,
                    });
                  },
                },
              },
              bounda: { personalDataForgotten: { project: () => undefined } },
            },
            queries: {},
          },
        },
  } as unknown as Registry);
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const DAY = 86_400_000;

// The keys and the ledger every app over the adapter runs with, and what rebuilds its rows.
const runtimes = new WeakMap<Adapter, RuntimeConfig>();
const runtimeOf = (adapter: Adapter): RuntimeConfig => {
  const runtime = runtimes.get(adapter) ?? {
    personalData: { ...createTestKeys(), forgetLedger: { store: ledgerFor(adapter) } },
  };
  runtimes.set(adapter, runtime);
  return runtime;
};

// Each app starts on the day given, so that a value was written before a later one's move.
const start = async (adapter: Adapter, deploy: Deploy, day = 0) => {
  const records: OnPersonalDataAccessArgs[] = [];
  const { app, clock } = await createTestApp({
    registry: registryOf(deploy),
    adapter,
    config: { runtime: runtimeOf(adapter) },
    now: new Date(Date.UTC(2026, 2, 1) + day * DAY),
    onPersonalDataAccess: (args) => {
      records.push(args);
    },
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.unshift(stop);
  const send = (type: string, payload: object, options: object = {}) =>
    (
      app.commands as unknown as Record<
        string,
        (payload: object, options: object) => Promise<unknown>
      >
    )[type]?.(payload, options);
  return { app, clock, stop, send, records };
};

type Started = Awaited<ReturnType<typeof start>>;

const given = (deploy: Deploy, id = "ada") => ({
  customerId: id,
  name: NAME,
  [deploy.shape === "renamed" ? "number" : "card"]: CARD,
});

// A customer with a card in every record an export hands out: an event, a process's, a row, a
// command to come, one given up on with its text, and a remembered answer.
const fill = async ({ app, send }: Started, deploy: Deploy) => {
  await send("addCard", given(deploy), { idempotencyKey: `ada ${CARD}` });
  await app.runUntilIdle();
  await send("chargeCard", given(deploy), { delay: "30d" });
  await app.runUntilIdle();
};

const giveUp = async ({ app, clock, send }: Started, deploy: Deploy) => {
  await send("chargeCard", given(deploy), { delay: "1ms" });
  clock.advance(1);
  await app.runUntilIdle();
};

// An app of the first deploy's data, and the export of the second over the same database.
const exportedAfter = async (
  adapter: Adapter,
  first: Deploy,
  second: Deploy,
  options: { readonly includeWithheld?: boolean } = {},
) => {
  const before = await start(adapter, first);
  await fill(before, first);
  // A failure for good is an event of the aggregate's own, which a start has to know before the
  // aggregate retires.
  if (second.shape !== "aggregateRetired") await giveUp(before, first);
  await before.stop();
  const { app } = await start(adapter, second, 0.5);
  await app.runUntilIdle();
  return app.exportPersonalData("ada", options);
};

const cardAdded = (exported: PersonalDataExport) => {
  const found = exported.events.find(({ type }) => type === "CardAdded");
  if (found === undefined) throw new Error("the card was added");
  return found;
};

const lifecycle = (exported: PersonalDataExport) =>
  exported.events.filter(({ data }) => "held" in data);

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)(
  "an export under a law that never discloses a kind, on %s",
  (_, adapter) => {
    const card = { card: "cards" } as const;

    it("holds back in every record what is in its category, and nothing else", async () => {
      const exported = await exportedAfter(adapter(), card, card);
      const held = { field: "card", reason: NEVER };
      expect(cardAdded(exported)).toMatchObject({
        data: { name: NAME, card: null },
        categories: { name: "contact", card: "cards" },
        withheld: [held],
      });
      expect(lifecycle(exported)).not.toEqual([]);
      for (const event of lifecycle(exported)) {
        expect(event.data.held).toBeNull();
      }
      expect(lifecycle(exported).map(({ withheld }) => withheld)).toContainEqual([
        { field: "held", reason: NEVER },
      ]);
      expect(exported.scheduledCommands).toMatchObject([
        { data: { name: NAME, card: null }, withheld: [held] },
      ]);
      expect(exported.deadLetters).toMatchObject([
        {
          data: { name: NAME, card: null },
          errorMessage: null,
          errorStack: null,
          withheld: [
            held,
            { field: "errorMessage", reason: NEVER },
            { field: "errorStack", reason: NEVER },
          ],
        },
      ]);
      expect(exported.readModels.cards).toMatchObject([
        {
          key: "ada",
          data: { name: NAME, number: null },
          withheld: [{ field: "number", reason: NEVER }],
        },
      ]);
      expect(exported.answers).toMatchObject([
        {
          idempotencyKey: null,
          outcome: null,
          withheld: [
            { field: "idempotencyKey", reason: NEVER },
            { field: "outcome", reason: NEVER },
          ],
        },
      ]);
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    it("opens each with includeWithheld, still named, and counts them for the access log", async () => {
      const database = adapter();
      const before = await start(database, card);
      await fill(before, card);
      await giveUp(before, card);
      const whole = await before.app.exportPersonalData("ada", { includeWithheld: true });
      expect(cardAdded(whole)).toMatchObject({
        data: { card: CARD },
        withheld: [{ field: "card", reason: NEVER }],
      });
      expect(whole.scheduledCommands).toMatchObject([{ data: { card: CARD } }]);
      expect(whole.deadLetters).toMatchObject([
        { data: { card: CARD }, errorMessage: `cannot charge ${CARD}` },
      ]);
      expect(whole.readModels.cards).toMatchObject([{ data: { number: CARD } }]);
      expect(whole.answers).toMatchObject([{ idempotencyKey: `ada ${CARD}` }]);
      const counted = [
        ...whole.events,
        ...whole.scheduledCommands,
        ...whole.deadLetters,
        ...whole.answers,
        ...(whole.readModels.cards ?? []),
      ].filter(({ withheld = [] }) => withheld.length > 0).length;
      expect(
        before.records.flatMap(({ access }) =>
          access.operation === "exportPersonalData" && access.outcome === "ok"
            ? [access.detail.withheld]
            : [],
        ),
      ).toEqual([counted]);
    });

    it("hands out the text and the answers of who has nothing in such a category", async () => {
      const started = await start(adapter(), { card: "contact" });
      const { app, send } = started;
      await send("addCard", given({}), { idempotencyKey: "k-1" });
      await giveUp(started, {});
      const exported = await app.exportPersonalData("ada");
      expect(exported.deadLetters).toMatchObject([
        { errorMessage: `cannot charge ${CARD}`, withheld: [] },
      ]);
      expect(exported.answers).toMatchObject([{ idempotencyKey: "k-1", withheld: [] }]);
      expect(cardAdded(exported)).toMatchObject({ data: { card: CARD }, withheld: [] });
    });

    it.each([
      ["out of the category", "cards", "contact"],
      ["into it", "contact", "cards"],
      ["into it from the default one", undefined, "cards"],
      ["out of it to the default one", "cards", undefined],
    ] as const)("holds back what a field moved %s holds", async (_name, from, to) => {
      const exported = await exportedAfter(adapter(), { card: from }, { card: to });
      expect(cardAdded(exported)).toMatchObject({
        data: { name: NAME, card: null },
        withheld: [{ field: "card", reason: NEVER }],
      });
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    it.each([
      ["renamed", "cards", "contact"],
      ["renamed", "contact", "cards"],
      ["joined", "cards", "contact"],
      ["unread", "cards", "contact"],
      ["unread", "contact", "cards"],
      ["retired", "cards", undefined],
      ["aggregateRetired", "cards", undefined],
    ] as const)("holds back what a deploy left %s, from %s to %s", async (shape, from, to) => {
      const exported = await exportedAfter(adapter(), { card: from }, { card: to, shape });
      expect(JSON.stringify(exported)).not.toContain(CARD);
      expect(cardAdded(exported).withheld).toHaveLength(1);
    });

    it("holds back a retired type's value a later deploy moved into the category, before it retired", async () => {
      const database = adapter();
      const first = await start(database, { card: "contact" });
      await fill(first, {});
      await first.stop();
      await (await start(database, card, 1)).stop();
      const { app } = await start(database, { shape: "retired" }, 2);
      expect(JSON.stringify(await app.exportPersonalData("ada"))).not.toContain(CARD);
    });

    it("holds back what a moved field gave another before the upcast that folded it in", async () => {
      const folded = { card: "contact", shape: "folded" } as const;
      for (const later of [[folded], [{ card: "contact" } as const, folded]]) {
        const database = adapter();
        const first = await start(database, card);
        await fill(first, {});
        await first.stop();
        let exported: PersonalDataExport | undefined;
        for (const [at, deploy] of later.entries()) {
          const { app, stop } = await start(database, deploy, at + 1);
          await app.runUntilIdle();
          exported = await app.exportPersonalData("ada");
          await stop();
        }
        expect(cardAdded(exported as PersonalDataExport)).toMatchObject({
          data: { name: null },
          withheld: [{ field: "name", reason: NEVER }],
        });
        expect(JSON.stringify(exported)).not.toContain(CARD);
      }
    });

    it("hands out what a field holds since it moved out of the category, and not what it held", async () => {
      const database = adapter();
      const first = await start(database, card);
      await fill(first, {});
      await first.stop();
      const { app, clock, send } = await start(database, { card: "contact" }, 1);
      await app.runUntilIdle();
      clock.advance(1000);
      await send("addCard", { ...given({}), card: "4222-2222" });
      await app.runUntilIdle();
      const { events } = await app.exportPersonalData("ada");
      expect(
        events
          .filter(({ type }) => type === "CardAdded")
          .map(({ data, withheld }) => [data.card, withheld]),
      ).toEqual([
        [null, [{ field: "card", reason: NEVER }]],
        ["4222-2222", []],
      ]);
    });

    it("holds back what an instance of the old code wrote into a field another had moved out", async () => {
      const database = adapter();
      const old = await start(database, card);
      const fresh = await start(database, { card: "contact" }, 1);
      await fresh.app.runUntilIdle();
      old.clock.advance(DAY + 1);
      await fill(old, {});
      await old.stop();
      await fresh.stop();
      const { app } = await start(database, { card: "contact" }, 2);
      await app.runUntilIdle();
      const exported = await app.exportPersonalData("ada");
      expect(cardAdded(exported)).toMatchObject({ data: { card: null } });
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    it("holds back what an instance of the old code scheduled since another moved its field out", async () => {
      const database = adapter();
      const old = await start(database, card);
      const fresh = await start(database, { card: "contact" }, 1);
      await fresh.app.runUntilIdle();
      old.clock.advance(DAY + 1);
      await old.send("chargeCard", given({}), { delay: "30d" });
      await old.stop();
      await fresh.stop();
      for (const day of [2, 3]) {
        const { app, stop } = await start(database, { card: "contact" }, day);
        await app.runUntilIdle();
        expect((await app.exportPersonalData("ada")).scheduledCommands).toMatchObject([
          { data: { card: null }, withheld: [{ field: "card", reason: NEVER }] },
        ]);
        await stop();
      }
    });

    it("holds back what a command scheduled before its field moved out writes once it runs", async () => {
      const database = adapter();
      const first = await start(database, card);
      await first.send("addCard", given({}), { delay: "3d" });
      await first.stop();
      const { app } = await start(database, { card: "contact" }, 4);
      await app.runUntilIdle();
      const exported = await app.exportPersonalData("ada");
      expect(exported.scheduledCommands).toEqual([]);
      expect(cardAdded(exported)).toMatchObject({
        data: { name: NAME, card: null },
        withheld: [{ field: "card", reason: NEVER }],
      });
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    it("holds back what a command given up on before its field moved out writes once retried", async () => {
      const database = adapter();
      const first = await start(database, card);
      await giveUp(first, {});
      await first.stop();
      const { app } = await start(database, { card: "contact", charges: true }, 1);
      for (const { id } of await app.deadLetters.list()) await app.deadLetters.retry(id);
      await app.runUntilIdle();
      expect(cardAdded(await app.exportPersonalData("ada"))).toMatchObject({
        data: { card: null },
        withheld: [{ field: "card", reason: NEVER }],
      });
    });

    it("holds back in a row what its event gave it before an upcast folded the moved field in", async () => {
      const database = adapter();
      const first = await start(database, card);
      await fill(first, {});
      await first.stop();
      const moved = await start(database, { card: "contact" }, 1);
      await moved.app.runUntilIdle();
      await moved.stop();
      const { app } = await start(database, { card: "contact", shape: "folded" }, 2);
      await app.runUntilIdle();
      const { readModels } = await app.exportPersonalData("ada");
      expect(readModels.cards).toHaveLength(1);
      expect(JSON.stringify(readModels)).not.toContain(CARD);
    });

    it.each(["at once", "later"] as const)(
      "holds back what a policy passed on %s of a field that moved, once an upcast folds it in",
      async (relays) => {
        const database = adapter();
        // Knows the policy, which an instance without it leaves the event to.
        await (await start(database, { ...card, relays })).stop();
        const first = await start(database, card);
        await first.send("addCard", given({}));
        await first.stop();
        const moved = await start(database, { card: "contact", relays, charges: true }, 1);
        await moved.app.runUntilIdle();
        moved.clock.advance(1);
        await moved.app.runUntilIdle();
        await moved.stop();
        const { app } = await start(database, { card: "contact", shape: "folded" }, 2);
        await app.runUntilIdle();
        const exported = await app.exportPersonalData("ada");
        const added = exported.events.filter(({ type }) => type === "CardAdded");
        expect(added.map(({ data }) => data)).toEqual([{ name: null }, { name: null }]);
        expect(JSON.stringify(exported)).not.toContain(CARD);
      },
    );

    it("holds back what a projection wrote back of a row whose field moved, once an upcast folds it in", async () => {
      const database = adapter();
      const first = await start(database, card);
      await first.send("addCard", given({}));
      await first.app.runUntilIdle();
      await first.stop();
      const moved = await start(database, { card: "contact", rewrites: true }, 1);
      await moved.app.runUntilIdle();
      await moved.send("addCard", { ...given({}), card: "5500-0000" });
      await moved.app.runUntilIdle();
      await moved.stop();
      const { app } = await start(database, { card: "contact", shape: "folded" }, 2);
      await app.runUntilIdle();
      const { readModels } = await app.exportPersonalData("ada");
      expect(readModels.cards).toMatchObject([
        { data: { number: null }, withheld: [{ field: "number", reason: NEVER }] },
      ]);
    });

    it("hands out what the app says is in a category that is disclosed, whatever it is alike", async () => {
      const deploy = { ...card, copied: "contact" } as const;
      const exported = await exportedAfter(adapter(), deploy, deploy);
      expect(exported.readModels.cards).toMatchObject([
        { data: { number: CARD, name: NAME }, withheld: [] },
      ]);
    });

    it("holds back a row rebuilt from an event whose field moved out of the category", async () => {
      const database = adapter();
      const first = await start(database, card);
      await fill(first, {});
      await first.stop();
      const moved = { card: "contact" } as const;
      await (await start(database, moved, 1)).stop();
      await rebuildReadModel({
        registry: registryOf(moved),
        config: { storage: database, runtime: runtimeOf(database) },
        name: "cards",
      });
      const { app } = await start(database, moved, 2);
      await app.runUntilIdle();
      expect((await app.exportPersonalData("ada")).readModels.cards).toMatchObject([
        {
          data: { number: null, name: NAME },
          categories: { number: "contact" },
          withheld: [{ field: "number", reason: NEVER }],
        },
      ]);
    });

    it("holds back whole a retired category that mixes the kind with another", async () => {
      const mixing = { both: ["bank-or-card-numbers", "identifiers"] } as const;
      const plain = { both: ["identifiers"] } as const;
      const exported = await exportedAfter(
        adapter(),
        { card: "both", ...plain },
        { card: "contact", ...mixing },
      );
      expect(cardAdded(exported)).toMatchObject({ data: { card: null, name: NAME } });
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    describe("that an app takes on as it splits a category that mixes the kind with another", () => {
      const mixing = {
        card: "both",
        both: ["identifiers", "bank-or-card-numbers"],
        laws: [gdpr],
      } as const;
      const split = { card: "cards", both: ["identifiers"], live: true, shorter: true } as const;
      const filled = async () => {
        const database = adapter();
        const first = await start(database, mixing);
        await fill(first, mixing);
        await giveUp(first, mixing);
        await first.stop();
        return database;
      };

      it("holds back what was in it, before the move is accepted and after, a read model rebuilt or not", async () => {
        const database = await filled();
        const none = async ({ app }: Started) => {
          const exported = await app.exportPersonalData("ada");
          expect(cardAdded(exported)).toMatchObject({ data: { card: null, name: NAME } });
          expect(lifecycle(exported)).not.toHaveLength(0);
          expect(exported.scheduledCommands).toHaveLength(1);
          expect(exported.deadLetters).toHaveLength(1);
          expect(exported.readModels.cards).toHaveLength(1);
          expect(JSON.stringify(exported)).not.toContain(CARD);
        };
        const rebuild = () =>
          rebuildReadModel({
            registry: registryOf(split),
            config: { storage: database, runtime: runtimeOf(database) },
            name: "cards",
          });
        const waiting = await start(database, split, 0.2);
        await none(waiting);
        await waiting.app.runUntilIdle();
        await none(waiting);
        expect(await waiting.app.personalDataChanges()).not.toEqual([]);
        await waiting.stop();
        await rebuild();
        const rebuilt = await start(database, split, 0.3);
        await none(rebuilt);
        await rebuilt.app.acceptPersonalDataChanges();
        await none(rebuilt);
        await rebuilt.app.runUntilIdle();
        await none(rebuilt);
        await rebuilt.stop();
        await rebuild();
        await none(await start(database, split, 0.4));
      });

      it("holds back what was in it once an upcast folds it into a field of another", async () => {
        const database = await filled();
        const folded = { ...split, card: "contact", shape: "folded" } as const;
        const { app } = await start(database, folded, 0.2);
        await app.runUntilIdle();
        const exported = await app.exportPersonalData("ada");
        expect(cardAdded(exported)).toMatchObject({ data: { name: null } });
        expect(JSON.stringify(exported)).not.toContain(CARD);
      });

      it.each(["retired", "dropped"] as const)(
        "holds back what was in it of a field %s, which nothing says the kind of any more",
        async (shape) => {
          const database = await filled();
          const { app } = await start(database, { ...split, shape }, 0.2);
          await app.runUntilIdle();
          const exported = await app.exportPersonalData("ada");
          expect(cardAdded(exported)).toMatchObject({ data: { name: NAME } });
          expect(JSON.stringify(exported)).not.toContain(CARD);
          const opened = await app.exportPersonalData("ada", { includeWithheld: true });
          expect(JSON.stringify(opened)).toContain(CARD);
        },
      );
    });

    it.each(["clear", "key"] as const)("holds back a column a row keeps %s", async (column) => {
      const deploy = { ...card, column };
      const exported = await exportedAfter(adapter(), deploy, deploy);
      expect(exported.readModels.cards).toMatchObject([
        {
          key: column === "key" ? null : "ada",
          data: { number: null, name: NAME },
          withheld: [{ field: "number", reason: NEVER }],
        },
      ]);
      expect(JSON.stringify(exported)).not.toContain(CARD);
    });

    it("is carried whole by the tenant's export", async () => {
      const started = await start(adapter(), card);
      await fill(started, card);
      const { app } = started;
      await app.freezeTenant("default");
      const parts: unknown[] = [];
      for await (const part of await app.exportTenant("default")) parts.push(part);
      expect(JSON.stringify(parts)).toContain(CARD);
    });
  },
);

describe("an app under a law that never discloses a kind", () => {
  const both = [gdpr, silent];

  it("asks for its export under that law alone or without it, by either call", async () => {
    const { app, send, records } = await start(memory(), { card: "cards", laws: both });
    await send("addCard", given({}));
    const refused = {
      name: "ValidationError",
      message:
        'exportPersonalData cannot be asked under "gdpr", "silent" together: ask it under "silent" alone or without it: what it never discloses, another law may have handed over',
      issues: [
        {
          path: ["laws"],
          message:
            'Expected "silent" alone or without it: what it never discloses, another law may have handed over',
        },
      ],
    };
    const together = askedUnder("silent", "gdpr");
    await expect(app.exportPersonalData("ada", together)).rejects.toMatchObject(refused);
    await expect(app.streamPersonalData("ada", together)).rejects.toMatchObject(refused);
    expect(
      records.flatMap(({ access }) =>
        access.operation === "exportPersonalData" ? [[access.outcome, access.detail.laws]] : [],
      ),
    ).toEqual([
      ["refused", []],
      ["refused", []],
    ]);

    const silently = await app.exportPersonalData("ada", askedUnder("silent"));
    expect(cardAdded(silently).data).toEqual({ name: NAME, card: null });
    const openly = await app.exportPersonalData("ada", askedUnder("gdpr"));
    expect(cardAdded(openly).data).toEqual({ name: NAME, card: CARD });
    expect(cardAdded(openly)).not.toHaveProperty("withheld");
  });

  it("does not start with a category that holds the kind beside another", async () => {
    const start = (laws: readonly Law[]) =>
      createTestApp({
        registry: stamped({
          personalData: under(
            {
              automatedDecisions: {},
              categories: { cards: { ...said, holds: ["bank-or-card-numbers", "identifiers"] } },
            } as never,
            laws,
          ),
          aggregates: {},
          readModels: {},
        } as unknown as Registry),
      });
    await expect(start([silent])).rejects.toThrow(
      'category "cards" holds "bank-or-card-numbers", which silent never discloses in an export, beside "identifiers": declare two categories',
    );
    await expect(start([gdpr, silent])).rejects.toThrow(
      'under silent, holds "bank-or-card-numbers"',
    );
    const { app } = await start([gdpr]);
    await app.stop();
  });
});
