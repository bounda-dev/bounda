import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataRedactedPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { PROCESS_EVENTS } from "../process/lifecycle.ts";
import { BACKFILL_PREFIX } from "./backfill.ts";
import { isSealed } from "./crypto.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const STREAM = "process:order.orderPayment";

type State = Readonly<Record<string, unknown>>;

// What one deployment of the app declares for the process `order.orderPayment`, or for it under
// another key, or retired.
interface Version {
  readonly key?: string;
  readonly formerly?: readonly string[];
  readonly retired?: boolean;
  readonly state: (args: ProcessStateArgs) => unknown;
  readonly stateUpcasts?: readonly ((state: never) => unknown)[];
  readonly placed?: (args: { readonly state: State }) => unknown;
}

const command = (event: string) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ orderId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, () => unknown> }) => [events[event]?.()],
  },
});

const kept = { evolve: ({ state }: { state: object }) => state };

const registryOf = ({
  key = "orderPayment",
  formerly,
  retired,
  state,
  stateUpcasts,
  placed,
}: Version): Registry =>
  stamped({
    aggregates: {
      order: {
        events: { orderPlaced: kept, orderPaid: kept, orderArchived: kept },
        commands: {
          placeOrder: command("orderPlaced"),
          payOrder: command("orderPaid"),
          archiveOrder: command("orderArchived"),
        },
        policies: {},
        ...(retired ? { retiredProcesses: { [key]: { retired: true } } } : {}),
        processes: retired
          ? {}
          : {
              [key]: {
                module: {
                  config: ({
                    events,
                  }: {
                    events: { order: Record<"OrderPlaced" | "OrderArchived", string> };
                  }) => ({
                    startedBy: [events.order.OrderPlaced],
                    completedBy: [events.order.OrderArchived],
                  }),
                  state,
                  ...(formerly === undefined ? {} : { formerly }),
                },
                handlers: {
                  order: {
                    ...(placed === undefined ? {} : { orderPlaced: { handler: placed } }),
                    orderPaid: { handler: ({ state: held }: { state: State }) => held },
                  },
                },
                ...(stateUpcasts === undefined ? {} : { stateUpcasts: { upcasts: stateUpcasts } }),
              },
            },
        ports: {},
      },
    },
    readModels: {},
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "contract",
          retention: "2y",
          purposes: ["Reach the buyer"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
  } as unknown as Registry);

const BUYER = { email: "ada@example.com", phone: "+34 600", note: "ring twice", buyerId: "c-1" };

// The buyer's email, phone and a note for the courier, each sealed, and the buyer named.
const sealedBefore: Version = {
  state: ({ z, personal, person }) =>
    z.object({
      email: personal(z.string()).nullable().default(null),
      phone: personal(z.string()).nullable().default(null),
      note: personal(z.string()).nullable().default(null),
      buyerId: person(z.string()).nullable().default(null),
    }),
  placed: () => BUYER,
};

// The same, the email sealed in `contact`.
const contactBefore: Version = {
  state: ({ z, personal, person }) =>
    z.object({
      email: personal(z.string(), { category: "contact" as never })
        .nullable()
        .default(null),
      phone: personal(z.string()).nullable().default(null),
      note: personal(z.string()).nullable().default(null),
      buyerId: person(z.string()).nullable().default(null),
    }),
  placed: () => BUYER,
};

// The same, written before anything of it was marked: in the clear, naming nobody.
const clearBefore: Version = {
  state: ({ z, notPersonal }) =>
    z.object({
      email: notPersonal(z.string()).nullable().default(null),
      phone: notPersonal(z.string()).nullable().default(null),
      note: notPersonal(z.string()).nullable().default(null),
      buyerId: notPersonal(z.string()).nullable().default(null),
    }),
  placed: () => BUYER,
};

interface Before {
  readonly email: string | null;
  readonly buyerId: string | null;
}

const careful = ({ email, buyerId, ...rest }: Before) => ({
  ...rest,
  contact: email,
  customerId: buyerId,
});

const careless = ({ email, buyerId, ...rest }: Before) => ({
  ...rest,
  contact: (email as string).toLowerCase(),
  customerId: buyerId,
});

// Since: the email is the contact and the buyer the customer; the phone is declared but no longer
// marked, and the note no longer declared, though the upcast carries it along.
const renamed = (upcast: (state: Before) => unknown = careful): Version => ({
  state: ({ z, personal, person, notPersonal }) =>
    z.object({
      contact: personal(z.string()).nullable().default(null),
      phone: notPersonal(z.string()).nullable().default(null),
      customerId: person(z.string()).nullable().default(null),
    }),
  stateUpcasts: [upcast as (state: never) => unknown],
});

// The data an app runs on, opened by each start as a restart opens it.
interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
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
  return {
    open: () => adapter,
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-process-state-shapes-"));
  directories.push(directory);
  const file = join(directory, "store.db");
  return {
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

let starts = 0;

// An instance of the app, with ids of its own. Each start later than the one before, past the
// lease of the backfill's walk it left, unless it starts `beside` one, as a rolling deploy does.
const start = async (store: Store, version: Version, beside?: { readonly startedAt: Date }) => {
  starts += 1;
  const startedAt = beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const adapter = store.open();
  const app = await createApp<Registry>({
    registry: registryOf(version),
    config: {
      storage: adapter,
      runtime: {
        policies: { retry: { strategy: "none" } },
        personalData: store.personalData,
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

const send = async (app: BoundaApp<Registry>, type: string): Promise<void> => {
  await (app.commands as Record<string, (payload: object) => Promise<unknown>>)[type]?.({
    orderId: "o-1",
  });
  await app.runUntilIdle();
};

// Code from before writes the buyer into the instance's state, and stops.
const writtenBefore = async (store: Store, version: Version = sealedBefore) => {
  const first = await start(store, version);
  await send(first.app, "placeOrder");
  await first.stop();
};

// The instance's lifecycle events that carry its state, as stored under `stream`.
const statesOf = async (adapter: Adapter, stream = STREAM): Promise<readonly StoredEvent[]> =>
  (
    await (
      await adapter.createStorage()
    ).eventStore.load({
      aggregateType: stream,
      aggregateId: "o-1",
    })
  ).events.filter(({ payload }) => (payload as { state?: unknown }).state !== undefined);

const stateIn = (event: StoredEvent): State => (event.payload as { readonly state: State }).state;

// The state the buyer's step wrote, as stored under `stream`.
const handledOf = async (adapter: Adapter, stream = STREAM): Promise<StoredEvent> => {
  const handled = (await statesOf(adapter, stream)).find(
    ({ type }) => type === PROCESS_EVENTS.handled,
  );
  if (handled === undefined) throw new Error("no step was handled");
  return handled;
};

const redactedIn = (event: StoredEvent, field: string): boolean => {
  const value = stateIn(event)[field];
  return isSealed(value) && value.$personal.redacted === true;
};

// What the buyer's export holds of the instance's states, under `stream`.
const stateData = async (app: BoundaApp<Registry>, stream = STREAM) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ aggregateType }) => aggregateType === stream)
    .map(({ type, data, redacted }) => ({ type, data, redacted }));

const redactedOf = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ type }) => type === "PersonalDataRedacted")
    .map(({ payload }) =>
      (payload as PersonalDataRedactedPayload).events.map(
        ({ aggregateType, type, fields, schemaVersion }) => ({
          ...(aggregateType === STREAM ? {} : { aggregateType }),
          type,
          fields,
          schemaVersion,
        }),
      ),
    );

// The buyer's contact in the state the step wrote, as the export names it now.
const contactOf = (event: StoredEvent) => ({
  aggregateType: STREAM,
  aggregateId: "o-1",
  type: PROCESS_EVENTS.handled,
  id: event.id,
  fields: ["contact"],
});

describe.each([
  ["memory", inMemory],
  ["a SQLite file", onFile],
])("a process state an upcaster renamed a personal field of, on %s", (_name, storeOf) => {
  it("is written by the walk in its current shape and version, sealing a value held in the clear under its former name", async () => {
    const store = storeOf();
    await writtenBefore(store, clearBefore);
    const { app, adapter } = await start(store, renamed());
    expect(await handledOf(adapter)).toMatchObject({
      person: null,
      metadata: { schemaVersion: 1 },
    });

    await app.runUntilIdle();

    const states = await statesOf(adapter);
    expect(states.map(({ metadata }) => metadata.schemaVersion)).toEqual([2, 2]);
    const handled = await handledOf(adapter);
    expect(handled.person).toBe("c-1");
    const state = stateIn(handled);
    expect(Object.keys(state).sort()).toEqual(["contact", "customerId", "note", "phone"]);
    expect(state.contact).toMatchObject({ $personal: { person: "c-1" } });
    expect(state).toMatchObject({ customerId: "c-1", phone: "+34 600", note: "ring twice" });
    expect(await stateData(app)).toEqual([
      { type: PROCESS_EVENTS.handled, data: { contact: "ada@example.com" }, redacted: [] },
    ]);
  });

  it("is written by a step, before the walk reaches it, in its current shape and version, sealing the field it renamed", async () => {
    const store = storeOf();
    await writtenBefore(store);
    // The first instance takes the walk's lease and never walks, so the second only steps.
    const walking = await start(store, renamed());
    const { app, adapter } = await start(store, renamed(), walking);

    await send(app, "payOrder");

    const [, placed, paid] = await statesOf(adapter);
    expect(placed?.metadata.schemaVersion).toBe(1);
    expect(paid).toMatchObject({ person: "c-1", metadata: { schemaVersion: 2 } });
    const state = stateIn(paid as StoredEvent);
    expect(state.contact).toMatchObject({ $personal: { person: "c-1" } });
    expect(state).toMatchObject({ customerId: "c-1", phone: "+34 600" });
    const held = { phone: "+34 600", note: "ring twice" };
    expect(await stateData(app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: "ada@example.com", ...held },
        redacted: [],
      },
      { type: PROCESS_EVENTS.handled, data: { contact: "ada@example.com" }, redacted: [] },
    ]);
  });

  it("is written by the walk in its current shape, keeping unopened the envelope of a key the schema no longer declares, and in the clear a field it declares unmarked", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const note = stateIn(await handledOf(store.open())).note;
    expect(isSealed(note)).toBe(true);
    const { app, adapter } = await start(store, renamed());

    await app.runUntilIdle();

    const handled = await handledOf(adapter);
    expect(handled).toMatchObject({ person: "c-1", metadata: { schemaVersion: 2 } });
    const state = stateIn(handled);
    expect(state.note).toEqual(note);
    expect(state.contact).toMatchObject({ $personal: { person: "c-1" } });
    expect(state).toMatchObject({ customerId: "c-1", phone: "+34 600" });
    expect(state).not.toHaveProperty("email");
    expect(await stateData(app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: "ada@example.com", note: "ring twice" },
        redacted: [],
      },
    ]);
  });

  it("is exported by the category the envelope of its former field names until the walk writes it, and by the one its marks name after", async () => {
    const store = storeOf();
    await writtenBefore(store, contactBefore);
    const { app, adapter } = await start(store, renamed());
    const contactIn = async () =>
      (await app.exportPersonalData("c-1")).events
        .filter(({ aggregateType }) => aggregateType === STREAM)
        .map(({ data, categories }) => [data.contact, categories.contact]);

    expect((await handledOf(adapter)).metadata.schemaVersion).toBe(1);
    expect(await contactIn()).toEqual([[BUYER.email, "contact"]]);
    await app.runUntilIdle();
    expect((await handledOf(adapter)).metadata.schemaVersion).toBe(2);
    expect(await contactIn()).toEqual([[BUYER.email, "default"]]);
  });

  it("is redacted by the name the export gives, written in its current shape first, and stays listed as redacted once walked", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const { app, adapter } = await start(store, renamed());
    const stored = await handledOf(adapter);
    expect(stored.metadata.schemaVersion).toBe(1);

    await app.redact("c-1", { events: [contactOf(stored)] } as never);

    const rewritten = await handledOf(adapter);
    expect(rewritten.metadata.schemaVersion).toBe(2);
    expect(redactedIn(rewritten, "contact")).toBe(true);
    expect(stateIn(rewritten)).not.toHaveProperty("email");
    expect(await redactedOf(adapter)).toEqual([
      [{ type: PROCESS_EVENTS.handled, fields: ["contact"], schemaVersion: 2 }],
    ]);
    // The note it keeps sealed, undeclared, is still the buyer's.
    const redacted = [
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: null, note: "ring twice" },
        redacted: ["contact"],
      },
    ];
    expect(await stateData(app)).toEqual(redacted);
    await app.runUntilIdle();
    expect(redactedIn(await handledOf(adapter), "contact")).toBe(true);
    expect(await stateData(app)).toEqual(redacted);
  });

  it("is redacted, beside code before it, in the shape that code reads, which the export of either names as it reads it, and once walked by the current name", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const older = await start(store, sealedBefore);
    const { app, adapter, stop } = await start(store, renamed(), older);
    const stored = await handledOf(adapter);

    await app.redact("c-1", { events: [contactOf(stored)] } as never);

    const kept = await handledOf(adapter);
    expect(kept.metadata.schemaVersion).toBe(1);
    expect(redactedIn(kept, "email")).toBe(true);
    expect(await redactedOf(adapter)).toEqual([
      [{ type: PROCESS_EVENTS.handled, fields: ["email"], schemaVersion: 1 }],
    ]);
    // The phone and the note, still sealed for the buyer as that code wrote them, are theirs.
    const held = { phone: "+34 600", note: "ring twice" };
    expect(await stateData(app)).toEqual([
      { type: PROCESS_EVENTS.handled, data: { contact: null, ...held }, redacted: ["contact"] },
    ]);
    expect(await stateData(older.app)).toEqual([
      { type: PROCESS_EVENTS.handled, data: { email: null, ...held }, redacted: ["email"] },
    ]);
    await older.stop();
    await stop();

    const later = await start(store, renamed());
    await later.app.runUntilIdle();

    const walked = await handledOf(later.adapter);
    expect(walked.metadata.schemaVersion).toBe(2);
    expect(redactedIn(walked, "contact")).toBe(true);
    expect(await stateData(later.app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: null, note: "ring twice" },
        redacted: ["contact"],
      },
    ]);
  });

  it("refuses to start on a state upcaster that cannot read null in the field it renames, naming the process, the upcaster and the field", async () => {
    const store = storeOf();
    await writtenBefore(store);

    await expect(start(store, renamed(careless))).rejects.toThrow(ConfigurationError);
    await expect(start(store, renamed(careless))).rejects.toThrow(
      '- the state of the process order.orderPayment: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
    );
  });
});

// The process as it was before `orderPayment` was its key.
const FORMER = "process:order.payment";

describe.each([
  ["memory", inMemory],
  ["a SQLite file", onFile],
])("a process state across a rename or retirement of its process, on %s", (_name, storeOf) => {
  it("is redacted, beside code from before the rename, in the shape that code reads, which the export of either names under the key it has, as it reads it", async () => {
    const store = storeOf();
    await writtenBefore(store, { ...sealedBefore, key: "payment" });
    const older = await start(store, { ...sealedBefore, key: "payment" });
    const newer = renamed();
    const { app, adapter, stop } = await start(
      store,
      { ...newer, key: "orderPayment", formerly: ["payment"] },
      older,
    );
    const stored = await handledOf(adapter, FORMER);

    await app.redact("c-1", { events: [contactOf(stored)] } as never);

    const kept = await handledOf(adapter, FORMER);
    expect(kept.metadata.schemaVersion).toBe(1);
    expect(redactedIn(kept, "email")).toBe(true);
    expect(await redactedOf(adapter)).toEqual([
      [
        {
          aggregateType: FORMER,
          type: PROCESS_EVENTS.handled,
          fields: ["email"],
          schemaVersion: 1,
        },
      ],
    ]);
    const held = { phone: "+34 600", note: "ring twice" };
    expect(await stateData(app)).toEqual([
      { type: PROCESS_EVENTS.handled, data: { contact: null, ...held }, redacted: ["contact"] },
    ]);
    expect(await stateData(older.app, FORMER)).toEqual([
      { type: PROCESS_EVENTS.handled, data: { email: null, ...held }, redacted: ["email"] },
    ]);
    await older.stop();
    await stop();

    const later = await start(store, { ...newer, key: "orderPayment", formerly: ["payment"] });
    await later.app.runUntilIdle();

    const walked = await handledOf(later.adapter, FORMER);
    expect(walked.metadata.schemaVersion).toBe(2);
    expect(redactedIn(walked, "contact")).toBe(true);
    expect(await stateData(later.app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: null, note: "ring twice" },
        redacted: ["contact"],
      },
    ]);
  });

  it("is walked by no walk again, and rewritten by none, once its process is renamed", async () => {
    const store = storeOf();
    await writtenBefore(store, { ...sealedBefore, key: "payment" });
    const walksOf = async (adapter: Adapter) =>
      (await (await adapter.createStorage()).checkpointStore.list())
        .map(({ subscriber }) => subscriber)
        .filter((subscriber) => subscriber.startsWith(BACKFILL_PREFIX));
    const before = store.open();
    const walked = await walksOf(before);
    const stored = await statesOf(before, FORMER);
    expect(walked).not.toEqual([]);

    const { app, adapter } = await start(store, {
      ...sealedBefore,
      key: "orderPayment",
      formerly: ["payment"],
    });
    await app.runUntilIdle();
    expect(await walksOf(adapter)).toEqual(walked);
    expect(await statesOf(adapter, FORMER)).toEqual(stored);
  });

  it("is exported and redacted, once its process is retired, as stored in the version the walk wrote it in, by the marks starts recorded", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const current = await start(store, renamed());
    await current.app.runUntilIdle();
    await current.stop();

    const { app, adapter } = await start(store, { ...renamed(), retired: true });
    const stored = await handledOf(adapter);
    expect(stored.metadata.schemaVersion).toBe(2);
    expect(await stateData(app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: "ada@example.com", note: "ring twice" },
        redacted: [],
      },
    ]);

    await app.redact("c-1", { events: [contactOf(stored)] } as never);

    expect(redactedIn(await handledOf(adapter), "contact")).toBe(true);
    expect(await stateData(app)).toEqual([
      {
        type: PROCESS_EVENTS.handled,
        data: { contact: null, note: "ring twice" },
        redacted: ["contact"],
      },
    ]);
  });
});
