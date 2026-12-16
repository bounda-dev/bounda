import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ReadModelRestoringError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { REDACTION_SCRUB_COMMAND, scrubWaits } from "./redaction.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

interface HandlerArgs {
  readonly state: object;
  readonly command: { readonly payload: Record<string, string> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

const same = ({ state }: HandlerArgs) => state;

const valued = {
  payload: ({ z, personal }: EventPayloadArgs) => z.object({ value: personal(z.string()) }),
  evolve: same,
};

const setting = (event: string) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()), value: notPersonal(z.string()) }),
    handler: ({ command: { payload }, events }: HandlerArgs) => [
      events[event]?.({ value: payload.value }),
    ],
  },
});

// Every aggregate's id is the customer's, so its events name them.
const aggregate = (events: Record<string, object>) => ({
  state: { initialState: {}, aggregateId: "customerId" },
  events,
  commands: Object.fromEntries(
    Object.keys(events).map((event) => [
      `set${event.charAt(0).toUpperCase()}${event.slice(1, -3)}`,
      setting(event),
    ]),
  ),
  policies: {},
  processes: {},
});

interface LengthRow {
  readonly customerId: string;
  readonly length?: number | null;
}

// How long a customer's nickname is, in the clear: derived from it without quoting it, so only a
// rebuild takes it away.
const nicknameLengths = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      customerId: f.string().primaryKey().person(),
      length: f.number().notPersonal().optional(),
    }),
  },
  projections: {
    customer: {
      nicknameSet: {
        project: async ({
          event,
          table,
        }: {
          event: StoredEvent;
          table: { upsert: (row: LengthRow) => Promise<void> };
        }) => {
          const { value } = event.payload as { value: string | null };
          await table.upsert({
            customerId: event.aggregateId,
            length: value === null ? null : value.length,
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
          event: PersonalDataForgottenEvent;
          table: { delete: (where: { customerId: string }) => Promise<void> };
        }) => table.delete({ customerId: event.payload.personId }),
      },
    },
  },
  queries: {},
};

// How long a customer's address is, in the clear: as the nickname's, derived from a type every
// code reads.
const addressLengths = {
  view: nicknameLengths.view,
  projections: {
    customer: { addressSet: nicknameLengths.projections.customer.nicknameSet },
    bounda: nicknameLengths.projections.bounda,
  },
  queries: {
    allLengths: {
      handler: ({ table }: { table: { findMany: () => Promise<readonly LengthRow[]> } }) =>
        table.findMany(),
    },
  },
};

interface AddressRow {
  readonly customerId: string;
  readonly address?: string | null;
}

// A customer's address as it is, which the redaction writes over where it quotes the old one.
const addresses = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      customerId: f.string().primaryKey().person(),
      address: f.string().optional().personal(),
    }),
  },
  projections: {
    customer: {
      addressSet: {
        project: async ({
          event,
          table,
        }: {
          event: StoredEvent;
          table: { upsert: (row: AddressRow) => Promise<void> };
        }) => {
          const { value } = event.payload as { value: string | null };
          await table.upsert({ customerId: event.aggregateId, address: value });
        },
      },
    },
    bounda: nicknameLengths.projections.bounda,
  },
  queries: {
    allAddresses: {
      handler: ({ table }: { table: { findMany: () => Promise<readonly AddressRow[]> } }) =>
        table.findMany(),
    },
  },
};

const registryOf = (aggregates: object, readModels: object = {}) =>
  stamped({ aggregates, readModels } as unknown as Registry);

// The code running before a deploy: a customer has an address, and their points are kept apart.
const before = registryOf({
  customer: aggregate({ addressSet: valued }),
  loyalty: aggregate({ pointsSet: valued }),
});

// The code the deploy brings: a customer has a nickname too, a new type a read model derives from.
const nicknamed = registryOf(
  {
    customer: aggregate({ addressSet: valued, nicknameSet: valued }),
    loyalty: aggregate({ pointsSet: valued }),
  },
  { nicknameLengths },
);

// The code the deploy brings instead: a read model that derives from the address, which the code
// before reads too.
const measured = registryOf(
  {
    customer: aggregate({ addressSet: valued }),
    loyalty: aggregate({ pointsSet: valued }),
  },
  { addressLengths },
);

// Code that serves the lengths too, but derives them from nothing the address sets.
const unmeasured = registryOf(
  {
    customer: aggregate({ addressSet: valued }),
    loyalty: aggregate({ pointsSet: valued }),
  },
  {
    addressLengths: {
      ...addressLengths,
      projections: { bounda: addressLengths.projections.bounda },
    },
  },
);

// How many digits a customer's points have, in the clear: as the address's length, derived from a
// type of the loyalty programme.
const pointsLengths = {
  view: nicknameLengths.view,
  projections: {
    loyalty: { pointsSet: nicknameLengths.projections.customer.nicknameSet },
    bounda: nicknameLengths.projections.bounda,
  },
  queries: {
    allPoints: {
      handler: ({ table }: { table: { findMany: () => Promise<readonly LengthRow[]> } }) =>
        table.findMany(),
    },
  },
};

// The code the deploy brings instead: the address's lengths and the points' digits.
const measuredTwice = registryOf(
  {
    customer: aggregate({ addressSet: valued }),
    loyalty: aggregate({ pointsSet: valued }),
  },
  { addressLengths, pointsLengths },
);

// The code the deploy brings instead: a read model that keeps the address itself.
const kept = registryOf(
  {
    customer: aggregate({ addressSet: valued }),
    loyalty: aggregate({ pointsSet: valued }),
  },
  { addresses },
);

// The code after one that dropped the points altogether, retiring the loyalty programme, whose
// events the store keeps.
const pointless: Registry = {
  ...registryOf({ customer: aggregate({ addressSet: valued }) }),
  retiredAggregates: { loyalty: { state: { retired: true }, literals: {} } },
};

// The code the deploy brings instead: the loyalty programme keeps an address of its own, a type the
// store held under another aggregate, while it held other types of this one.
const addressed = registryOf({
  customer: aggregate({ addressSet: valued }),
  loyalty: {
    ...aggregate({ pointsSet: valued }),
    events: { pointsSet: valued, addressSet: valued },
    commands: { setPoints: setting("pointsSet"), setLoyaltyAddress: setting("addressSet") },
  },
});

const stops: (() => Promise<void>)[] = [];
const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// One connection to the file, which every instance of a deployment shares, as each shares the
// memory store.
const onFile = (): Adapter => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-scrub-newer-code-"));
  directories.push(directory);
  const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
  databases.push(sqlite.db);
  return sqlite.adapter;
};

const stores: readonly (readonly [string, () => Adapter])[] = [
  ["in memory", () => memory()],
  ["SQLite on file", onFile],
];

let starts = 0;

interface Deployment {
  readonly adapter: Adapter;
  readonly ledger: Adapter;
  readonly keys: ReturnType<typeof createTestKeys>;
  // A database of their own, where the read models `apart` names live.
  readonly reporting: Adapter;
  readonly apart: readonly string[];
  readonly batchSize?: number;
}

// An instance of the app, with ids of its own. Each start later than the one before, past the
// lease of the backfill's walk it left, unless it starts `beside` one still running, at the same
// time, as a rolling deploy starts it.
const start = async (
  { adapter, ledger, keys, reporting, apart, batchSize }: Deployment,
  registry: Registry,
  beside?: { readonly startedAt: Date },
) => {
  starts += 1;
  const startedAt = beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const clock = createFixedClock(startedAt);
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: adapter,
      readModels: Object.fromEntries(
        apart.filter((name) => name in registry.readModels).map((name) => [name, reporting]),
      ),
      runtime: {
        ...(batchSize === undefined ? {} : { dispatcher: { batchSize } }),
        policies: { retry: { strategy: "none" } },
        personalData: { ...keys, forgetLedger: { store: ledger } },
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, startedAt, clock };
};

const send = (app: BoundaApp<Registry>, type: string, payload: object): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object) => Promise<StoredDispatch>>)[type]?.(
    payload,
  ) as Promise<StoredDispatch>;

const scrubsOf = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).scheduler.list()).filter(
    ({ command }) => command.type === REDACTION_SCRUB_COMMAND,
  );

const lengthsOf = async (
  adapter: Adapter,
  name = "nicknameLengths",
): Promise<readonly LengthRow[]> =>
  (
    await adapter.createReadModel<LengthRow>({
      name,
      fields: nicknameLengths.view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "customerId", direction: "asc" } });

// The mark of the lengths' table in place, which each rebuild that takes its place draws anew.
const tableOf = async (adapter: Adapter): Promise<number> =>
  (await adapter.createStorage()).checkpointStore.get("read-model:table:addressLengths");

const redactLast = async (
  app: BoundaApp<Registry>,
  adapter: Adapter,
  aggregateType: string,
  type: string,
) => {
  const events = await (await adapter.createStorage()).eventStore.readAll({
    afterPosition: 0,
    limit: 100,
  });
  const event = events.filter((held) => held.type === type).at(-1);
  await app.redact("c-1", {
    events: [{ aggregateType, aggregateId: "c-1", type, id: event?.id, fields: ["value"] }],
  } as never);
};

const ask = <Row>(app: BoundaApp<Registry>, query: string): Promise<readonly Row[]> =>
  (app.queries as unknown as Record<string, () => Promise<readonly Row[]>>)[query]?.() ??
  Promise.resolve([]);

describe.each(stores)("%s", (_, store) => {
  // The data a deployment runs on: its store, its forget ledger and its keys.
  const deployment = ({
    apart = [],
    batchSize,
  }: {
    readonly apart?: readonly string[];
    readonly batchSize?: number;
  } = {}): Deployment => {
    const adapter = store();
    return {
      adapter,
      ledger: memory(),
      keys: createTestKeys(),
      reporting: apart.length === 0 ? adapter : store(),
      apart,
      ...(batchSize === undefined ? {} : { batchSize }),
    };
  };

  describe("the scrub of a redaction that reached a type newer code wrote", () => {
    it("waits, on an instance of the code before it, for code that reads the type, which rebuilds what derives from it", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, nicknamed, older);
      await send(newer.app, "setNickname", { customerId: "c-1", value: "Ani" });
      await newer.app.catchUpReadModels();
      expect(await lengthsOf(adapter)).toEqual([{ customerId: "c-1", length: 3 }]);
      await redactLast(newer.app, adapter, "customer", "NicknameSet");

      await older.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toHaveLength(1);

      // Past the poll the scrub was handed back for.
      newer.clock.advance(1_000);
      await newer.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      expect(await lengthsOf(adapter)).toEqual([{ customerId: "c-1" }]);
    });

    it("is settled, by code that dropped the aggregate of the type it reached, once no code of other marks runs", async () => {
      const data = deployment();
      const { adapter } = data;
      const first = await start(data, before);
      await send(first.app, "setPoints", { customerId: "c-1", value: "120" });
      await redactLast(first.app, adapter, "loyalty", "PointsSet");
      await first.app.stop();

      const older = await start(data, before);
      const dropped = await start(data, pointless, older);
      await dropped.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toHaveLength(1);
      await older.app.stop();
      await dropped.app.stop();

      const alone = await start(data, pointless);
      await alone.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
    });
  });

  describe("the scrub of a redaction that reached a type newer code wrote, the store holding its name or its aggregate", () => {
    it("waits, on an instance of the code before it, though no code of other marks runs any more", async () => {
      const data = deployment();
      const { adapter } = data;
      const first = await start(data, before);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(first.app, "setPoints", { customerId: "c-1", value: "120" });
      await first.app.runUntilIdle();
      await first.app.stop();

      const older = await start(data, before);
      const newer = await start(data, addressed, older);
      await send(newer.app, "setLoyaltyAddress", { customerId: "c-1", value: "Donostia" });
      await redactLast(newer.app, adapter, "loyalty", "AddressSet");
      await newer.app.stop();

      older.clock.advance(60 * 60_000);
      await older.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toHaveLength(1);
    });
  });

  describe("the scrub of a redaction that a read model only newer code serves derives from", () => {
    it("waits, on an instance of the code before it, for code that serves the read model, which rebuilds it", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measured, older);
      await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await newer.app.runUntilIdle();
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([
        { customerId: "c-1", length: 6 },
      ]);
      await redactLast(older.app, adapter, "customer", "AddressSet");

      await older.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toHaveLength(1);

      // Past the poll the scrub was handed back for.
      newer.clock.advance(1_000);
      await newer.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([{ customerId: "c-1" }]);
    });

    it("is settled by the code before it once no instance serving the read model renewed it for a lease", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measured, older);
      await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await newer.app.runUntilIdle();
      await newer.app.stop();
      await redactLast(older.app, adapter, "customer", "AddressSet");

      await older.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toHaveLength(1);

      older.clock.advance(LEASE_MS);
      await older.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
    });

    it("is settled by the code before it beside instances serving the read model that run no worker, which rebuild it before they answer", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const web = await start(data, measured, older);
      await send(web.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await web.app.catchUpReadModels();
      await redactLast(older.app, adapter, "customer", "AddressSet");
      await web.app.catchUpReadModels();

      await older.app.runUntilIdle({ maxPasses: 5 });
      expect(await scrubsOf(adapter)).toEqual([]);
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([
        { customerId: "c-1", length: 6 },
      ]);
      expect(await ask(web.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
    });
  });

  // Code that serves a read model the code before it does not, an instance of which wrote the
  // customer's address in and stopped serving it, and the redaction of that address the code before
  // it settled a lease later, with no instance of the other renewing its row.
  const settledWithout = async (registry: Registry, stop = true, data = deployment()) => {
    const { adapter } = data;
    const older = await start(data, before);
    const newer = await start(data, registry, older);
    await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    await newer.app.catchUpReadModels();
    if (stop) await newer.app.stop();
    await redactLast(older.app, adapter, "customer", "AddressSet");
    older.clock.advance(LEASE_MS);
    await older.app.runUntilIdle();
    expect(await scrubsOf(adapter)).toEqual([]);
    return { data, adapter, newer };
  };

  describe("code whose instances came back after a redaction's scrub was settled without them", () => {
    it("rebuilds, before it answers a query, a read model it derives from the type the redaction reached", async () => {
      const { data, adapter } = await settledWithout(measured);
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([
        { customerId: "c-1", length: 6 },
      ]);

      const back = await start(data, measured);
      expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
    });

    it("rebuilds so a read model in a database of its own, which the code that settled the scrub does not configure", async () => {
      const { data } = await settledWithout(
        measured,
        true,
        deployment({ apart: ["addressLengths"] }),
      );
      expect(await lengthsOf(data.reporting, "addressLengths")).toEqual([
        { customerId: "c-1", length: 6 },
      ]);

      const back = await start(data, measured);
      expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
    });

    it("refuses a query of a read model one slice does not rebuild, serving nothing, and answers once the worker rebuilt it", async () => {
      const data = deployment({ batchSize: 1 });
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measured, older);
      for (const customerId of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1].map((n) => `c-${n}`)) {
        await send(newer.app, "setAddress", { customerId, value: "Bilbao" });
      }
      await newer.app.catchUpReadModels();
      await newer.app.stop();
      await redactLast(older.app, adapter, "customer", "AddressSet");
      older.clock.advance(LEASE_MS);
      await older.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      expect(await (await adapter.createStorage()).eventStore.lastPosition()).toBeGreaterThan(10);

      const back = await start(data, measured);
      const refused = await ask(back.app, "allLengths").catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ReadModelRestoringError);
      expect(refused).toMatchObject({
        code: "READ_MODEL_RESTORING",
        readModel: "addressLengths",
        message: expect.stringContaining("redaction"),
      });
      await back.app.runUntilIdle();
      expect(await ask<LengthRow>(back.app, "allLengths")).toContainEqual({ customerId: "c-1" });
    });

    it("rebuilds only the read models a query reads, so a frozen tenant answers one not left behind", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measuredTwice, older);
      await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(newer.app, "setPoints", { customerId: "c-1", value: "120" });
      await newer.app.catchUpReadModels();
      await newer.app.stop();
      await redactLast(older.app, adapter, "customer", "AddressSet");
      older.clock.advance(LEASE_MS);
      await older.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);

      const back = await start(data, measuredTwice);
      await back.app.freezeTenant("default");
      expect(await ask(back.app, "allPoints")).toEqual([{ customerId: "c-1", length: 3 }]);
      const table = await tableOf(adapter);
      await expect(ask(back.app, "allLengths")).rejects.toMatchObject({ code: "TENANT_FROZEN" });
      expect(await tableOf(adapter)).toBe(table);

      await back.app.unfreezeTenant("default");
      expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
      expect(await tableOf(adapter)).not.toBe(table);
    });

    it("rebuilds the read model on its worker's first pass, which projects the redaction too", async () => {
      const { data, adapter } = await settledWithout(measured);

      const back = await start(data, measured);
      await back.app.runUntilIdle();
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([{ customerId: "c-1" }]);
    });

    it("rebuilds, on an instance that ran all along but renewed nothing for a lease, a read model that still quotes the old value", async () => {
      const { newer } = await settledWithout(kept, false);
      newer.clock.advance(LEASE_MS);
      expect(await ask(newer.app, "allAddresses")).toEqual([{ customerId: "c-1" }]);
    });

    it("rebuilds a read model it derives from the type, which code that serves it without deriving from the type kept past the redaction", async () => {
      const data = deployment();
      const { adapter } = data;
      const measuring = await start(data, measured);
      await send(measuring.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await measuring.app.catchUpReadModels();
      await measuring.app.stop();
      const other = await start(data, unmeasured);
      await redactLast(other.app, adapter, "customer", "AddressSet");
      await other.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([
        { customerId: "c-1", length: 6 },
      ]);

      const back = await start(data, measured);
      expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
    });

    it("starts a rebuild it resumes from a fresh shadow, the one it paused having copied the old value", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measured, older);
      await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await newer.app.catchUpReadModels();
      await newer.app.rebuildReadModel("addressLengths", { maxEvents: 1 });
      await newer.app.stop();
      await redactLast(older.app, adapter, "customer", "AddressSet");
      older.clock.advance(LEASE_MS);
      await older.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);

      const back = await start(data, measured);
      expect(await back.app.rebuildReadModel("addressLengths")).toMatchObject({ done: true });
      expect(await lengthsOf(adapter, "addressLengths")).toEqual([{ customerId: "c-1" }]);
    });
  });

  describe("a read model whose table started to fill after a redaction's scrub was settled", () => {
    it("is not rebuilt, as one a later release adds", async () => {
      const data = deployment();
      const { adapter } = data;
      const first = await start(data, before);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await redactLast(first.app, adapter, "customer", "AddressSet");
      await first.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      await first.app.stop();

      const added = await start(data, measured);
      await added.app.runUntilIdle();
      const table = await tableOf(adapter);
      const another = await start(data, measured, added);
      expect(await ask(another.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
      await another.app.runUntilIdle();
      expect(await tableOf(adapter)).toBe(table);
    });
  });

  describe("a rebuild under way", () => {
    it("goes on from where it paused once a scrub of a type its read model does not project is settled", async () => {
      const data = deployment();
      const { adapter } = data;
      const { app } = await start(data, measured);
      await send(app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(app, "setPoints", { customerId: "c-1", value: "120" });
      await app.catchUpReadModels();
      const paused = await app.rebuildReadModel("addressLengths", { maxEvents: 1 });
      expect(paused).toMatchObject({ done: false });
      await redactLast(app, adapter, "loyalty", "PointsSet");
      await app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);

      const head = await (await adapter.createStorage()).eventStore.lastPosition();
      expect(await app.rebuildReadModel("addressLengths")).toEqual({
        events: head - paused.position,
        position: head,
        done: true,
      });
    });
  });

  describe("code that served its read models all along", () => {
    it("rebuilds none of them once the redaction's scrub is settled", async () => {
      const data = deployment();
      const { adapter } = data;
      const older = await start(data, before);
      const newer = await start(data, measured, older);
      await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await newer.app.runUntilIdle();
      await redactLast(older.app, adapter, "customer", "AddressSet");
      await older.app.runUntilIdle({ maxPasses: 5 });
      newer.clock.advance(1_000);
      await newer.app.runUntilIdle();
      expect(await scrubsOf(adapter)).toEqual([]);
      const table = await tableOf(adapter);

      const another = await start(data, measured, newer);
      expect(await ask(another.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
      await another.app.runUntilIdle();
      expect(await tableOf(adapter)).toBe(table);
    });
  });
});

// A deployment on a file, and putting back under its running instances a copy of it taken now, as
// `bounda restore` does: the memory store has no copy to take.
const restorable = () => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-scrub-restored-"));
  directories.push(directory);
  const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
  databases.push(sqlite.db);
  const data: Deployment = {
    adapter: sqlite.adapter,
    ledger: memory(),
    keys: createTestKeys(),
    reporting: sqlite.adapter,
    apart: [],
  };
  const copy = (): (() => Promise<void>) => {
    const path = join(directory, "copy.db");
    sqlite.db.exec(`VACUUM INTO '${path}'`);
    return async () => {
      await sqlite.adapter.restore?.({ copy: path });
    };
  };
  return { data, adapter: sqlite.adapter, copy };
};

describe("a database restored under code that serves read models", () => {
  it("has the code's row renewed at once, so a redaction's scrub settled meanwhile waits for the code", async () => {
    const { data, adapter, copy } = restorable();
    const older = await start(data, before);
    const newer = await start(data, measured, older);
    await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    await newer.app.runUntilIdle();
    const restore = copy();
    for (const { clock } of [older, newer]) clock.advance((3 * LEASE_MS) / 5);
    await newer.app.runUntilIdle();
    // The copy's row has lapsed, while the row this instance renewed since reaches more than half a
    // lease ahead, so nothing but the restore has it renewed.
    for (const { clock } of [older, newer]) clock.advance((9 * LEASE_MS) / 20);
    await restore();
    await newer.app.runUntilIdle();
    expect(await newer.app.status()).toMatchObject({ restoresFound: 1 });
    await redactLast(older.app, adapter, "customer", "AddressSet");

    await older.app.runUntilIdle({ maxPasses: 5 });
    expect(await scrubsOf(adapter)).toHaveLength(1);
  });

  it("rebuilds again a read model the copy holds left behind by a scrub settled without the code", async () => {
    const { data, adapter, copy } = restorable();
    const older = await start(data, before);
    const newer = await start(data, measured, older);
    await send(newer.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    await newer.app.catchUpReadModels();
    await newer.app.stop();
    await redactLast(older.app, adapter, "customer", "AddressSet");
    older.clock.advance(LEASE_MS);
    await older.app.runUntilIdle();
    expect(await scrubsOf(adapter)).toEqual([]);
    const restore = copy();
    const back = await start(data, measured);
    expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);

    await restore();
    expect(await lengthsOf(adapter, "addressLengths")).toEqual([{ customerId: "c-1", length: 6 }]);
    await back.app.runUntilIdle();
    expect(await ask(back.app, "allLengths")).toEqual([{ customerId: "c-1" }]);
  });
});

describe("scrubWaits", () => {
  const aggregates = buildAggregates({ registry: before, ports: {} });
  const waits = (
    types: readonly string[],
    held: readonly string[] = [],
    others = false,
  ): Promise<boolean> =>
    scrubWaits({
      aggregates,
      types,
      heldAtStart: (aggregateType, type) => held.includes(`${aggregateType}.${type}`),
      othersRunning: async () => others,
    });

  it("never waits on the types this code reads, nor a process's lifecycle events, whatever runs", async () => {
    expect(await waits(["customer.AddressSet", "loyalty.PointsSet"], [], true)).toBe(false);
    expect(await waits(["process:onboarding.ProcessStarted"], [], true)).toBe(false);
  });

  it("waits on a type this code has no module for that the store did not hold when it started", async () => {
    expect(await waits(["customer.AddressSet", "customer.NicknameSet"])).toBe(true);
    expect(await waits(["gift.CardSent"], ["customer.NicknameSet"])).toBe(true);
    expect(await waits(["gift.CardSent", "gift.CardOpened"], ["gift.CardSent"])).toBe(true);
  });

  it("waits on one the store held when it started only while code of other marks runs", async () => {
    expect(await waits(["gift.CardSent"], ["gift.CardSent"], false)).toBe(false);
    expect(await waits(["gift.CardSent"], ["gift.CardSent"], true)).toBe(true);
  });
});
