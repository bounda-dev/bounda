import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, Storage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { DispatchOptions, StoredDispatch } from "../../contracts/command.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type {
  PersonalDataForgottenEvent,
  PersonalDataRedactedEvent,
  PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { pruneTenantForgetLedger } from "../personal-data/ledger-prune.ts";
import { listStrandedForgetLedgerEntries } from "../personal-data/stranded.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { PROCESS_EVENTS, processAggregateType } from "../process/lifecycle.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

interface NoteRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly length?: number | null;
}

interface RedactedRow {
  readonly id: string;
  readonly names: string;
}

const same = ({ state }: { readonly state: object }) => state;

const noteLengths = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      orderId: f.string().primaryKey().notPersonal(),
      customerId: f.string().index().person(),
      length: f.number().notPersonal().optional(),
    }),
  },
};

const redactedNames = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      id: f.string().primaryKey().notPersonal(),
      names: f.string().notPersonal(),
    }),
    holdsPersonalData: false as const,
  },
};

// The app with its order aggregate under `name`: a follow-up process, under `process`, copies an
// order's note into its state, a read model derives the note's length, and another keeps the names
// each `PersonalDataRedacted` hands out.
const registryOf = (
  name: string,
  formerly: readonly string[] = [],
  process: { readonly key: string; readonly formerly?: readonly string[] } = { key: "followUp" },
) =>
  stamped({
    aggregates: {
      [name]: {
        stateFingerprint: name,
        state: {
          initialState: {},
          aggregateId: "orderId",
          ...(formerly.length === 0 ? {} : { formerly }),
        },
        events: {
          orderPlaced: {
            payload: ({ z, person, personal }: EventPayloadArgs) =>
              z.object({ customerId: person(z.string()), note: personal(z.string()) }),
            evolve: same,
          },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, person, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  orderId: notPersonal(z.string()),
                  customerId: person(z.string()),
                  note: notPersonal(z.string()),
                }),
              handler: ({
                command: { payload },
                events,
              }: {
                command: { payload: Record<string, string> };
                events: Record<string, (payload: unknown) => unknown>;
              }) => [events.orderPlaced?.({ customerId: payload.customerId, note: payload.note })],
            },
          },
        },
        policies: {},
        processes: {
          [process.key]: {
            module: {
              ...(process.formerly === undefined ? {} : { formerly: process.formerly }),
              config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
                startedBy: [events[name]?.OrderPlaced],
                completedBy: [],
              }),
              state: ({ z, person, personal }: EventPayloadArgs) =>
                z.object({
                  customerId: person(z.string()).nullable().default(null),
                  note: personal(z.string()).nullable().default(null),
                }),
            },
            handlers: {
              [name]: {
                orderPlaced: {
                  handler: ({
                    event,
                  }: {
                    event: { payload: { customerId: string; note: string } };
                  }) => ({ customerId: event.payload.customerId, note: event.payload.note }),
                },
              },
            },
          },
        },
      },
    },
    readModels: {
      noteLengths: {
        ...noteLengths,
        projections: {
          [name]: {
            orderPlaced: {
              project: ({
                event,
                table,
              }: {
                event: {
                  aggregateId: string;
                  payload: { customerId: string; note: string | null };
                };
                table: Table<NoteRow>;
              }) =>
                table.upsert({
                  orderId: event.aggregateId,
                  customerId: event.payload.customerId,
                  length: event.payload.note === null ? null : event.payload.note.length,
                }),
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
      },
      redactedNames: {
        ...redactedNames,
        projections: {
          bounda: {
            personalDataRedacted: {
              project: ({
                event,
                table,
              }: {
                event: PersonalDataRedactedEvent;
                table: Table<RedactedRow>;
              }) =>
                table.upsert({
                  id: event.id,
                  names: event.payload.events
                    .map(({ aggregateType, type }) => `${aggregateType}.${type}`)
                    .join(" "),
                }),
            },
          },
        },
        queries: {},
      },
    },
  } as unknown as Registry);

const before = registryOf("order");
const after = registryOf("purchase", ["order"]);

const FOLLOW_UP = processAggregateType("order.followUp");

// The data an app runs on, opened by each start as a restart opens it.
interface Store {
  readonly open: () => Adapter;
  readonly ledger: Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
  // A copy of the data as it is now, as a backup holds it, with the forget ledger given; `null`
  // where none can be taken.
  readonly copy: ((ledger?: Adapter) => Store) | null;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  const ledger = memory();
  return {
    open: () => adapter,
    ledger,
    personalData: { ...createTestKeys(), forgetLedger: { store: ledger } },
    copy: null,
  };
};

const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-renamed-readers-"));
  directories.push(directory);
  // A copy restores the database, whose keys outlive it.
  const keys = createTestKeys();
  const at = (file: string, ledger: Adapter): Store => ({
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    ledger,
    personalData: { ...keys, forgetLedger: { store: ledger } },
    copy: (other = ledger) => {
      const copied = join(directory, `copy-${Math.random()}.db`);
      const sqlite = createNodeSqliteAdapter(file);
      sqlite.db.exec(`VACUUM INTO '${copied}'`);
      sqlite.db.close();
      return at(copied, other);
    },
  });
  return at(join(directory, "store.db"), memory());
};

let starts = 0;

// Each start later than the one before, unless it starts `beside` one still running, at the same
// time, as a rolling deploy starts it.
// Whether the store refuses to write a snapshot.
const failing = { snapshots: false };

afterEach(() => {
  failing.snapshots = false;
});

// A snapshot is refused while `failing.snapshots`.
const snapshotting = (adapter: Adapter): Adapter => ({
  ...adapter,
  createStorage: async () => {
    const storage = await adapter.createStorage();
    const failable = <Stores extends Pick<Storage, "snapshotStore">>(stores: Stores): Stores => ({
      ...stores,
      snapshotStore: {
        ...stores.snapshotStore,
        put: (snapshot) =>
          failing.snapshots
            ? Promise.reject(new Error("the snapshots are down"))
            : stores.snapshotStore.put(snapshot),
      },
    });
    return {
      ...failable(storage),
      transact: (work) => storage.transact((transaction) => work(failable(transaction))),
    };
  },
});

// Every event of the aggregate snapshots its stream.
const start = async (store: Store, registry: Registry, beside?: { readonly startedAt: Date }) => {
  starts += 1;
  const startedAt = beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const adapter = store.open();
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: snapshotting(adapter),
      runtime: {
        policies: { retry: { strategy: "none" } },
        personalData: store.personalData,
        overrides: Object.fromEntries(
          Object.keys(registry.aggregates).map((name) => [name, { snapshot: { every: 1 } }]),
        ),
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(startedAt),
    logger: silentLogger,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  return { app, adapter, stop, startedAt };
};

const place = (
  app: BoundaApp<Registry>,
  orderId: string,
  note: string,
  options?: DispatchOptions,
): Promise<StoredDispatch> =>
  (
    app.commands as Record<
      string,
      (payload: object, options?: DispatchOptions) => Promise<StoredDispatch>
    >
  ).placeOrder?.({ orderId, customerId: "c-1", note }, options) as Promise<StoredDispatch>;

// What the store holds, as written.
const storedOf = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 });

const ofType = async (adapter: Adapter, type: string) =>
  (await storedOf(adapter)).filter((event) => event.type === type);

const target = (event: StoredEvent | undefined, aggregateType = event?.aggregateType) => {
  if (event === undefined || aggregateType === undefined) throw new Error("no such event");
  return { aggregateType, aggregateId: event.aggregateId, type: event.type, id: event.id };
};

const lengthsOf = async (adapter: Adapter) =>
  (
    await (
      await adapter.createReadModel<NoteRow>({
        name: "noteLengths",
        fields: noteLengths.view.fields({ f: fieldBuilder }),
        logger: silentLogger,
      })
    ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } })
  ).map(({ orderId, length }) => ({ orderId, length: length ?? null }));

const handedOutNames = async (adapter: Adapter) =>
  (
    await (
      await adapter.createReadModel<RedactedRow>({
        name: "redactedNames",
        fields: redactedNames.view.fields({ f: fieldBuilder }),
        logger: silentLogger,
      })
    ).table.findMany({ orderBy: { field: "id", direction: "asc" } })
  ).map(({ names }) => names);

// The notes the person's export hands out, by the stream it names.
const notesOf = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ type }) => type === "OrderPlaced" || type === PROCESS_EVENTS.handled)
    .map(({ aggregateType, aggregateId, data }) => ({
      stream: `${aggregateType}:${aggregateId}`,
      note: data.note ?? null,
    }));

const entriesOf = async (ledger: Adapter): Promise<readonly ForgetLedgerEntry[]> =>
  (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 100 });

const recordedNames = (payload: unknown): readonly string[] =>
  (payload as PersonalDataRedactedPayload).events.map(
    ({ aggregateType, type }) => `${aggregateType}.${type}`,
  );

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("the readers of what names an aggregate that was renamed, on %s", (_name, storeOf) => {
  it("redact an event, or a process's state, asked for under the name it had or the one of now, hand it out under the names of now and rebuild what derives from it", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await place(first.app, "o-2", "leave at the door");
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(store, after);
    const [one, two] = await ofType(adapter, "OrderPlaced");
    const [state] = await ofType(adapter, PROCESS_EVENTS.handled);
    await app.redact("c-1", { events: [{ ...target(one), fields: ["note"] }] } as never);
    await app.redact("c-1", {
      events: [{ ...target(two, "purchase"), fields: ["note"] }],
    } as never);
    await app.redact("c-1", {
      events: [{ ...target(state, processAggregateType("purchase.followUp")), fields: ["note"] }],
    } as never);
    await app.runUntilIdle();

    expect(await notesOf(app)).toEqual([
      { stream: "purchase:o-1", note: null },
      { stream: "purchase:o-2", note: null },
      { stream: `${processAggregateType("purchase.followUp")}:o-1`, note: null },
      { stream: `${processAggregateType("purchase.followUp")}:o-2`, note: "leave at the door" },
    ]);
    expect(await lengthsOf(adapter)).toEqual([
      { orderId: "o-1", length: null },
      { orderId: "o-2", length: null },
    ]);
    expect(await handedOutNames(adapter)).toEqual([
      "purchase.OrderPlaced",
      "purchase.OrderPlaced",
      `${processAggregateType("purchase.followUp")}.${PROCESS_EVENTS.handled}`,
    ]);
    const recorded = (await ofType(adapter, "PersonalDataRedacted")).map(({ payload }) =>
      recordedNames(payload),
    );
    const ledgered = (await entriesOf(store.ledger)).map(({ redaction }) =>
      recordedNames(redaction),
    );
    // As the store holds them, which code from before the rename reads.
    const stored = [
      ["order.OrderPlaced"],
      ["order.OrderPlaced"],
      [`${FOLLOW_UP}.${PROCESS_EVENTS.handled}`],
    ];
    expect({ recorded, ledgered }).toEqual({ recorded: stored, ledgered: stored });
  });
  it("hand out a redaction of a renamed process's state under the process's key of now", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    await first.stop();

    const reminder = processAggregateType("purchase.reminder");
    const { app, adapter } = await start(
      store,
      registryOf("purchase", ["order"], { key: "reminder", formerly: ["followUp"] }),
    );
    const [state] = await ofType(adapter, PROCESS_EVENTS.handled);
    await app.redact("c-1", {
      events: [{ ...target(state, reminder), fields: ["note"] }],
    } as never);
    await app.runUntilIdle();

    expect(await handedOutNames(adapter)).toEqual([`${reminder}.${PROCESS_EVENTS.handled}`]);
    expect(await notesOf(app)).toContainEqual({ stream: `${reminder}:o-1`, note: null });
  });

  it("rebuild, for a redaction's scrub the code before scheduled, every read model that projects the aggregate's events", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    const [placed] = await ofType(first.adapter, "OrderPlaced");
    await first.app.redact("c-1", { events: [{ ...target(placed), fields: ["note"] }] } as never);
    await first.stop();
    expect(await lengthsOf(first.adapter)).toEqual([{ orderId: "o-1", length: 10 }]);

    const { app, adapter } = await start(store, after);
    await app.runUntilIdle();
    expect(await lengthsOf(adapter)).toEqual([{ orderId: "o-1", length: null }]);
  });

  it("let code from before the rename, running beside it, take the scrub of a redaction asked for under the name of now", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, before);
    const renamed = await start(store, after, older);
    const [placed] = await ofType(renamed.adapter, "OrderPlaced");
    await renamed.app.redact("c-1", {
      events: [{ ...target(placed, "purchase"), fields: ["note"] }],
    } as never);
    await renamed.stop();

    await older.app.runUntilIdle();
    expect(await lengthsOf(older.adapter)).toEqual([{ orderId: "o-1", length: null }]);
    expect(await handedOutNames(older.adapter)).toEqual(["order.OrderPlaced"]);
  });

  it("hand out a failure of the aggregate's snapshot subscriber under the name of now, in the status, the client and the person's export, and find it by that name", async () => {
    const store = storeOf();
    failing.snapshots = true;
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    await first.stop();
    const stored = await (await store.open().createStorage()).subscriberFailures.list();
    expect(stored.map(({ subscriber }) => subscriber)).toEqual(["snapshot:order"]);

    const { app } = await start(store, after);
    const subscribers = (await app.getLag()).subscribers.map(({ subscriber }) => subscriber);
    expect(subscribers).toContain("snapshot:purchase");
    expect(subscribers).not.toContain("snapshot:order");
    expect((await app.status()).subscriberFailures).toEqual([
      expect.objectContaining({ subscriber: "snapshot:purchase", current: true }),
    ]);
    expect(await app.subscriberFailures.list()).toEqual([
      expect.objectContaining({
        subscriber: "snapshot:purchase",
        errorMessage: "the snapshots are down",
      }),
    ]);
    expect(await app.subscriberFailures.get("snapshot:purchase")).toMatchObject({
      subscriber: "snapshot:purchase",
    });
    expect(await app.subscriberFailures.get("snapshot:order")).toMatchObject({
      subscriber: "snapshot:purchase",
    });
    expect((await app.exportPersonalData("c-1")).subscriberFailures).toEqual([
      expect.objectContaining({ subscriber: "snapshot:purchase" }),
    ]);
  });

  it("hand out an answer remembered before the rename, in the person's export and the tenant's, under the name of now", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice", { idempotencyKey: "k-1" });
    await first.stop();

    const { app } = await start(store, after);
    const { answers } = await app.exportPersonalData("c-1");
    expect(answers.map(({ outcome }) => outcome)).toMatchObject([{ aggregateType: "purchase" }]);
    const parts: unknown[] = [];
    await app.freezeTenant("default");
    for await (const part of await app.exportTenant("default")) {
      if (part.kind === "answer") parts.push(part.answer.outcome);
      if (part.kind === "event") parts.push(part.event.aggregateType);
    }
    expect(parts).toEqual(["purchase", expect.objectContaining({ aggregateType: "purchase" })]);
  });
});

describe("pruning a forget ledger that names an aggregate that was renamed, with no app running", () => {
  it("keeps a redaction's intention under the name it had while it would seal a field, and removes it once it would not", async () => {
    const store = inMemory();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    await first.stop();
    const adapter = store.open();
    const [placed] = await ofType(adapter, "OrderPlaced");
    const asked = { ...target(placed), fields: ["note"] };
    const at = new Date(START.getTime() + 60_000);
    const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    // A redaction whose commit never happened, named as the store holds the order.
    await ledger.append([
      {
        personId: "c-1",
        categories: null,
        eventId: "redaction-c-1",
        forgottenAt: at.toISOString(),
        reason: "requested",
        committed: false,
        redaction: { events: [asked] },
      },
    ]);
    const config = {
      storage: adapter,
      runtime: {
        personalData: {
          ...store.personalData,
          forgetLedger: { store: store.ledger, keepFor: "30d" as const },
        },
      },
    };
    const later = new Date(START.getTime() + 40 * 24 * 60 * 60_000);
    const prune = () =>
      pruneTenantForgetLedger({ logger: silentLogger, registry: after, config, now: later });
    expect(await prune()).toMatchObject({ unapplied: true });

    const { app, stop } = await start(store, after);
    await app.redact("c-1", { events: [{ ...asked, aggregateType: "purchase" }] } as never);
    await app.runUntilIdle();
    await stop();
    expect(await prune()).toMatchObject({ unapplied: false });
    expect((await ledger.read({ limit: 100 })).map(({ eventId }) => eventId)).not.toContain(
      "redaction-c-1",
    );
  });
});

describe("the readers of a forget ledger that names an aggregate that was renamed, on a copy restored", () => {
  // The order placed and redacted under the name of now, on a copy from before both the redaction
  // and the rename: the ledger names it as the store holds it.
  const redactedOnACopy = async (ledger?: Adapter) => {
    const store = onFile();
    const first = await start(store, before);
    await place(first.app, "o-1", "ring twice");
    await first.app.runUntilIdle();
    await first.stop();
    const backup = store.copy?.(ledger);
    if (backup === undefined) throw new Error("no copy");
    const renamed = await start(store, after);
    const [placed] = await ofType(renamed.adapter, "OrderPlaced");
    await renamed.app.redact("c-1", {
      events: [{ ...target(placed, "purchase"), fields: ["note"] }],
    } as never);
    await renamed.stop();
    const entries = await entriesOf(store.ledger);
    expect(entries.map(({ redaction }) => recordedNames(redaction))).toEqual([
      ["order.OrderPlaced"],
    ]);
    return { backup, entries };
  };

  it("redact again at the start what the ledger names", async () => {
    const { backup } = await redactedOnACopy();
    const { app } = await start(backup, after);
    await app.runUntilIdle();
    expect(await notesOf(app)).toEqual([
      { stream: "purchase:o-1", note: null },
      { stream: `${processAggregateType("purchase.followUp")}:o-1`, note: "ring twice" },
    ]);
  });

  it("apply again by hand an entry of a ledger the copy is not configured with", async () => {
    const { backup, entries } = await redactedOnACopy(memory());
    const { app } = await start(backup, after);
    await app.applyAgain(entries);
    await app.runUntilIdle();
    expect(await notesOf(app)).toEqual([
      { stream: "purchase:o-1", note: null },
      { stream: `${processAggregateType("purchase.followUp")}:o-1`, note: "ring twice" },
    ]);
  });
});

describe("the readers that run with no app, on a store that holds an aggregate's streams under two of its names and recorded no name of it", () => {
  // The configuration of a store that holds the order `o-1` as `order`, then again once `order`
  // became `purchase` without `formerly`, and a ledger entry old enough to prune.
  const forked = async () => {
    const store = inMemory();
    const adapter = store.open();
    const { eventStore } = await adapter.createStorage();
    for (const aggregateType of ["order", "purchase"]) {
      await eventStore.append({
        aggregateType,
        aggregateId: "o-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType,
            aggregateId: "o-1",
            version: 1,
            payload: { customerId: "c-1", note: "ring twice" },
          }),
        ],
      });
    }
    await (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "forgotten-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
      },
    ]);
    return {
      storage: adapter,
      runtime: {
        personalData: {
          ...store.personalData,
          forgetLedger: { store: store.ledger, keepFor: "30d" as const },
        },
      },
    };
  };

  it.each([
    [
      "a rebuild",
      (config: Awaited<ReturnType<typeof forked>>) =>
        rebuildReadModel({ registry: after, config, name: "noteLengths" }),
    ],
    [
      "a prune of the forget ledger",
      (config: Awaited<ReturnType<typeof forked>>) =>
        pruneTenantForgetLedger({
          logger: silentLogger,
          registry: after,
          config,
          now: new Date(START.getTime() + 40 * 24 * 60 * 60_000),
        }),
    ],
    [
      "a listing of the forget ledger's stranded entries",
      (config: Awaited<ReturnType<typeof forked>>) =>
        listStrandedForgetLedgerEntries({ registry: after, config }),
    ],
  ])("refuse it as a start does: %s", async (_reader, read) => {
    await expect(read(await forked())).rejects.toThrow(
      'purchase: the store holds streams under "order" and "purchase", and has recorded no name of this aggregate',
    );
  });
});
