import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { PendingEvent } from "../../adapter/storage/event-store.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { createTestApp, createTestKeys, type SeededEvent } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { PROCESS_EVENTS } from "./lifecycle.ts";

type State = Readonly<Record<string, unknown>>;

interface StepArgs {
  readonly state: State;
  readonly after: (delay: string) => string;
  readonly idempotencyKey: string;
}

type Step = (args: StepArgs) => unknown;

// What one deployment of the app declares for the process `order.orderPayment`, or for it under
// another key.
interface Version {
  readonly key?: string;
  readonly formerly?: readonly string[];
  readonly state?: (args: ProcessStateArgs) => unknown;
  readonly stateUpcasts?: readonly ((state: never, context: UpcastContext) => unknown)[];
  readonly renamedDeadlines?: Readonly<Record<string, unknown>>;
  readonly handlers?: Readonly<Record<string, Step>>;
  readonly deadlines?: Readonly<Record<string, Step>>;
  // With the process retired, as code that no longer runs it.
  readonly retired?: boolean;
}

const seen: { readonly step: string; readonly state: State }[] = [];
const contexts: UpcastContext[] = [];

const record =
  (step: string, returns: (state: State) => unknown = () => undefined): Step =>
  ({ state }) => {
    seen.push({ step, state });
    return returns(state);
  };

const command = (event: string) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ orderId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, () => unknown> }) => [events[event]?.()],
  },
});

const kept = { evolve: ({ state }: { state: object }) => state };

const steps = (byKey: Readonly<Record<string, Step>>) =>
  Object.fromEntries(Object.entries(byKey).map(([key, handler]) => [key, { handler }]));

const registryOf = ({
  key = "orderPayment",
  formerly,
  state,
  stateUpcasts,
  renamedDeadlines,
  handlers = {},
  deadlines,
  retired,
}: Version) =>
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
                    timeout: "48h",
                  }),
                  ...(state === undefined ? {} : { state }),
                  ...(formerly === undefined ? {} : { formerly }),
                },
                handlers: { order: steps(handlers) },
                ...(deadlines === undefined ? {} : { deadlines: steps(deadlines) }),
                ...(stateUpcasts === undefined
                  ? {}
                  : {
                      stateUpcasts: {
                        upcasts: stateUpcasts,
                        ...(renamedDeadlines === undefined ? {} : { deadlines: renamedDeadlines }),
                      },
                    }),
              },
            },
        ports: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const HOUR_MS = 60 * 60 * 1000;
const START = new Date("2026-01-01T00:00:00.000Z");
const REMINDER_AT = "2026-01-01T01:00:00.000Z";

// The state the instances were first written with: an `amount`, and a reminder an hour on.
const first: Version = {
  state: ({ z, deadline }) => z.object({ amount: z.int().default(0), reminder: deadline() }),
  handlers: { orderPlaced: ({ after }) => ({ amount: 5, reminder: after("1h") }) },
  deadlines: { reminder: () => ({ reminder: null }) },
};

interface FirstState {
  readonly amount: number;
  readonly reminder: string | null;
}

interface SecondState {
  readonly total: number;
  readonly reminder: string | null;
}

// `amount` became `total`, and the state took a currency, defaulted.
const second = (overrides: Partial<Version> = {}): Version => ({
  state: ({ z, deadline, notPersonal }) =>
    z.object({
      total: z.int().default(0),
      currency: notPersonal(z.string()).default("EUR"),
      reminder: deadline(),
    }),
  stateUpcasts: [
    (state: FirstState, context: UpcastContext): SecondState => {
      contexts.push(context);
      return { total: state.amount, reminder: state.reminder };
    },
  ],
  handlers: {
    orderPaid: record("paid", (state) => ({ total: Number(state.total) + 1 })),
  },
  deadlines: { reminder: record("reminder", () => ({ reminder: null })) },
  ...overrides,
});

const UNREAD = "the upcast cannot read this state";

// The second version, whose state.upcast.ts throws for the one instance `instanceId`.
const unreadFor = (instanceId: string): Version =>
  second({
    stateUpcasts: [
      (state: FirstState, context: UpcastContext): SecondState => {
        if (context.aggregateId === instanceId) throw new Error(UNREAD);
        return { total: state.amount, reminder: state.reminder };
      },
    ],
  });

// The deadline `reminder` became `nudge`, which state.upcast.ts declares.
const renamed = (overrides: Partial<Version> = {}): Version => ({
  state: ({ z, deadline }) => z.object({ amount: z.int().default(0), nudge: deadline() }),
  stateUpcasts: [({ reminder, ...state }: FirstState) => ({ ...state, nudge: reminder })],
  renamedDeadlines: { reminder: "nudge" },
  handlers: { orderPaid: record("paid") },
  deadlines: { nudge: record("nudge", () => ({ nudge: null })) },
  ...overrides,
});

interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  seen.length = 0;
  contexts.length = 0;
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return { open: () => adapter, personalData: {} };
};

// Every deployment opens the file anew; the keys outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-process-state-"));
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

const deploy = async (
  store: Store,
  version: Version,
  now = START,
  events: readonly SeededEvent[] = [],
) => {
  const adapter = store.open();
  const deployed = await createTestApp({
    registry: registryOf(version),
    adapter,
    now,
    config: { runtime: { personalData: store.personalData } },
    events,
  });
  stops.push(() => deployed.app.stop());
  return { ...deployed, adapter };
};

type AppOf = Awaited<ReturnType<typeof deploy>>["app"];

const send = async (app: AppOf, type: string, orderId = "o-1"): Promise<void> => {
  await (
    app.commands as unknown as Record<string, (payload: { orderId: string }) => Promise<unknown>>
  )[type]?.({ orderId });
  await app.runUntilIdle();
};

const INSTANCE = { aggregateType: "process:order.orderPayment", aggregateId: "o-1" };

// The instance's stream as stored, under `aggregateType`: each event's type, schema version and
// state.
const stored = async (
  adapter: Adapter,
  aggregateType = INSTANCE.aggregateType,
  aggregateId = INSTANCE.aggregateId,
) =>
  (
    await (await adapter.createStorage()).eventStore.load({ aggregateType, aggregateId })
  ).events.map(({ type, metadata, payload }) => [
    type,
    metadata.schemaVersion,
    (payload as { readonly state?: unknown }).state,
  ]);

// The instance's stream as stored: each event's type, and the deadline it reached or failed on.
const deadlinesOf = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).eventStore.load(INSTANCE)).events.map(
    ({ type, payload }) => {
      const { field, deadline } = payload as {
        readonly field?: string;
        readonly deadline?: string;
      };
      return [type, field ?? deadline ?? null];
    },
  );

// What code that writes the state in a version past this one's appends to the instance.
const writtenAhead = async (adapter: Adapter, schemaVersion: number): Promise<StoredEvent> => {
  const storage = await adapter.createStorage();
  const { version } = await storage.eventStore.load(INSTANCE);
  const event: PendingEvent = {
    id: "ahead",
    ...INSTANCE,
    version: version + 1,
    type: PROCESS_EVENTS.handled,
    payload: { state: { total: 9, reminder: REMINDER_AT }, eventId: "elsewhere", eventType: "X" },
    timestamp: START.toISOString(),
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion, system: true },
    person: null,
  };
  const { events } = await storage.eventStore.append({
    ...INSTANCE,
    expectedVersion: version,
    events: [event],
  });
  return events[0] as StoredEvent;
};

describe.each([
  ["memory", inMemory],
  ["a SQLite file", onFile],
])("a process state an earlier version wrote, on %s", (_name, storeOf) => {
  it("reaches each handler through state.upcast.ts, each step told the instance, and is written on in the state's version", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder");
    await before.app.stop();
    const { app, adapter, clock } = await deploy(store, second());

    await send(app, "payOrder");
    clock.advance(HOUR_MS);
    await app.runUntilIdle();
    await send(app, "archiveOrder");

    expect(seen).toEqual([
      { step: "paid", state: { total: 5, currency: "EUR", reminder: REMINDER_AT } },
      { step: "reminder", state: { total: 6, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    // Every lifecycle event that read the state as stored was upcast, told its own place.
    expect(contexts.map(({ type, aggregateId, version }) => [type, aggregateId, version])).toEqual(
      expect.arrayContaining([
        [PROCESS_EVENTS.started, "o-1", 1],
        [PROCESS_EVENTS.handled, "o-1", 2],
      ]),
    );
    expect(await stored(adapter)).toEqual([
      [PROCESS_EVENTS.started, 1, { amount: 0, reminder: null }],
      [PROCESS_EVENTS.handled, 1, { amount: 5, reminder: REMINDER_AT }],
      [PROCESS_EVENTS.handled, 2, { total: 6, currency: "EUR", reminder: REMINDER_AT }],
      [PROCESS_EVENTS.deadlineReached, 2, { total: 6, currency: "EUR", reminder: null }],
      [PROCESS_EVENTS.completed, 1, undefined],
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
  });

  it("reads a seeded instance whose state an earlier version wrote as it is now, and schedules its deadline with its next step", async () => {
    const seeded = (type: string, payload: object): SeededEvent => ({ ...INSTANCE, type, payload });
    const { app, adapter, clock } = await deploy(storeOf(), second(), START, [
      seeded(PROCESS_EVENTS.started, {
        state: { amount: 0, reminder: null },
        eventId: "placed",
        timeoutAt: "2026-01-03T00:00:00.000Z",
      }),
      seeded(PROCESS_EVENTS.handled, {
        state: { amount: 5, reminder: REMINDER_AT },
        eventId: "placed",
        eventType: "OrderPlaced",
      }),
    ]);

    await send(app, "payOrder");
    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    expect(seen).toEqual([
      { step: "paid", state: { total: 5, currency: "EUR", reminder: REMINDER_AT } },
      { step: "reminder", state: { total: 6, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect((await stored(adapter)).map(([type, version]) => [type, version])).toEqual([
      [PROCESS_EVENTS.started, 1],
      [PROCESS_EVENTS.handled, 1],
      [PROCESS_EVENTS.handled, 2],
      [PROCESS_EVENTS.deadlineReached, 2],
    ]);
    // Seeded as the runtime writes its own, as the steps after them are.
    const { events } = await (await adapter.createStorage()).eventStore.load(INSTANCE);
    expect(events.map(({ metadata }) => metadata.system)).toEqual([true, true, true, true]);
  });

  it("refuses to boot on a seed whose state is in a version past the state's", async () => {
    const start = deploy(storeOf(), second(), START, [
      {
        ...INSTANCE,
        type: PROCESS_EVENTS.started,
        payload: { state: { total: 1 }, eventId: "placed" },
        schemaVersion: 3,
      },
    ]);
    await expect(start).rejects.toThrow(
      "process:order.orderPayment.ProcessStarted carries the state of the process order.orderPayment in schema version 3, past the 2 this code reads",
    );
  });

  it("fails the step with VALIDATION_FAILED, never SCHEMA_AHEAD, when what the upcasts hand the schema is refused", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder");
    await before.app.stop();
    const { app } = await deploy(
      store,
      second({ stateUpcasts: [(state: FirstState) => ({ total: String(state.amount) })] }),
    );

    await send(app, "payOrder");

    expect(seen).toEqual([]);
    expect(await app.deadLetters.list()).toMatchObject([
      { handler: "order.orderPayment", errorType: "terminal", errorCode: "VALIDATION_FAILED" },
    ]);
  });

  it("reads the instance by the state it carries last, when only a state it carried before is one its upcast cannot read", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder");
    await before.app.stop();
    const middle = await deploy(store, second());
    await send(middle.app, "payOrder");
    await middle.app.stop();
    seen.length = 0;
    const { app } = await deploy(
      store,
      second({
        stateUpcasts: [...(unreadFor("o-1").stateUpcasts ?? []), (state: SecondState) => state],
      }),
      middle.clock.now(),
    );

    await send(app, "payOrder");

    expect(seen).toEqual([
      { step: "paid", state: { total: 6, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
  });

  it("fails on its own the instance whose state its upcast cannot read: the others step on, a new one starts, and what comes for it after parks", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder", "o-1");
    await send(before.app, "placeOrder", "o-2");
    await before.app.stop();
    const { app, adapter } = await deploy(store, unreadFor("o-1"));

    await send(app, "payOrder", "o-1");
    await send(app, "payOrder", "o-2");
    await send(app, "placeOrder", "o-3");
    await send(app, "payOrder", "o-1");

    expect(seen).toEqual([
      { step: "paid", state: { total: 5, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect(await app.deadLetters.list()).toMatchObject([
      {
        handler: "order.orderPayment",
        instanceId: "o-1",
        eventType: "OrderPaid",
        errorType: "retriable_exhausted",
        errorMessage: UNREAD,
        parked: 1,
      },
    ]);
    expect((await stored(adapter)).map(([type]) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
    ]);
    expect((await stored(adapter, INSTANCE.aggregateType, "o-2")).at(-1)).toEqual([
      PROCESS_EVENTS.handled,
      2,
      { total: 6, currency: "EUR", reminder: REMINDER_AT },
    ]);
    expect((await stored(adapter, INSTANCE.aggregateType, "o-3")).map(([type]) => type)).toEqual([
      PROCESS_EVENTS.started,
    ]);
    expect((await app.getLag()).maxLag).toBe(0);
  });

  it("steps on the instance, and what parked behind it, once a retry of its letter meets code whose upcast reads its state", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder", "o-1");
    await before.app.stop();
    const broken = await deploy(store, unreadFor("o-1"));
    await send(broken.app, "payOrder", "o-1");
    await send(broken.app, "payOrder", "o-1");
    await broken.app.stop();
    const { app, adapter } = await deploy(store, second(), broken.clock.now());
    const [letter] = await app.deadLetters.list();

    await app.deadLetters.retry(letter?.id as string);
    await app.runUntilIdle();

    expect(seen).toEqual([
      { step: "paid", state: { total: 5, currency: "EUR", reminder: REMINDER_AT } },
      { step: "paid", state: { total: 6, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect((await stored(adapter)).map(([type]) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.resumed,
    ]);
    expect(await app.deadLetters.list()).toMatchObject([{ id: letter?.id, status: "retried" }]);
  });

  it("fails, on the deadline its entry names, the instance whose state its upcast cannot read when that deadline comes due, and reaches it once a retry meets code that reads the state", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder", "o-1");
    await before.app.stop();
    const unreadRenamed = renamed({
      stateUpcasts: [
        ({ reminder, ...state }: FirstState, context: UpcastContext) => {
          if (context.aggregateId === "o-1") throw new Error(UNREAD);
          return { ...state, nudge: reminder };
        },
      ],
    });
    const broken = await deploy(store, unreadRenamed);

    broken.clock.advance(HOUR_MS);
    await broken.app.runUntilIdle();

    expect(seen).toEqual([]);
    expect(await broken.app.deadLetters.list()).toMatchObject([
      { handler: "order.orderPayment", instanceId: "o-1", errorMessage: UNREAD },
    ]);
    expect((await deadlinesOf(broken.adapter)).at(-1)).toEqual([PROCESS_EVENTS.failed, "nudge"]);
    await broken.app.stop();

    const { app, adapter } = await deploy(store, renamed(), broken.clock.now());
    const [letter] = await app.deadLetters.list();
    await app.deadLetters.retry(letter?.id as string);
    await app.runUntilIdle();

    expect(seen).toEqual([{ step: "nudge", state: { amount: 5, nudge: REMINDER_AT } }]);
    expect((await deadlinesOf(adapter)).slice(-2)).toEqual([
      [PROCESS_EVENTS.deadlineReached, "nudge"],
      [PROCESS_EVENTS.resumed, null],
    ]);
  });

  it("waits on a state newer code wrote after the start, giving up nothing, until the code that reads it runs the step", async () => {
    const store = storeOf();
    const { app, adapter, clock } = await deploy(store, first);
    await send(app, "placeOrder");
    const ahead = await writtenAhead(adapter, 2);

    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    // The reminder came due, but the instance cannot be read: nothing failed, nothing ran.
    // The deadline waits a back-off, its attempts untouched.
    expect(await (await adapter.createStorage()).scheduler.list()).toMatchObject([
      { command: { payload: { field: "reminder" } }, attempts: 0 },
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
    expect((await stored(adapter)).map(([type]) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
    ]);
    expect((await app.getLag()).subscribers).toContainEqual(
      expect.objectContaining({
        failing: expect.objectContaining({
          eventId: ahead.id,
          eventType: PROCESS_EVENTS.handled,
          errorCode: "SCHEMA_AHEAD",
        }),
      }),
    );
    await app.stop();

    // Past the back-off the deadline waits with.
    const deployed = await deploy(store, second(), clock.now());
    deployed.clock.advance(HOUR_MS);
    await deployed.app.runUntilIdle();

    expect(seen).toEqual([
      { step: "reminder", state: { total: 9, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect((await stored(deployed.adapter)).at(-1)).toEqual([
      PROCESS_EVENTS.deadlineReached,
      2,
      { total: 9, currency: "EUR", reminder: null },
    ]);
    expect(await deployed.app.deadLetters.list()).toEqual([]);
    expect((await deployed.app.getLag()).maxLag).toBe(0);
  });

  it("waits on a state newer code wrote, for an event this code delivers late, filing no letter, until the code that reads it runs the step", async () => {
    const store = storeOf();
    const older = { ...first, handlers: { ...first.handlers, orderPaid: record("paid") } };
    const { app, adapter } = await deploy(store, older);
    await send(app, "placeOrder");
    // Paid before newer code wrote the state, and delivered by this code only after.
    await (
      app.commands as unknown as Record<string, (payload: { orderId: string }) => Promise<unknown>>
    ).payOrder?.({ orderId: "o-1" });
    await writtenAhead(adapter, 2);

    await app.runUntilIdle();

    expect(seen).toEqual([]);
    expect(await app.deadLetters.list()).toEqual([]);
    expect((await stored(adapter)).map(([type]) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
    ]);
    expect((await app.getLag()).subscribers).toContainEqual(
      expect.objectContaining({
        failing: expect.objectContaining({ errorCode: "SCHEMA_AHEAD" }),
      }),
    );
    await app.stop();

    const deployed = await deploy(store, second());
    await deployed.app.runUntilIdle();

    expect(seen).toEqual([
      { step: "paid", state: { total: 9, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect(await deployed.app.deadLetters.list()).toEqual([]);
  });

  it("refuses to start over a state newer code wrote, naming the process", async () => {
    const store = storeOf();
    const newer = await deploy(store, second());
    await send(newer.app, "placeOrder");
    await newer.app.stop();

    const start = deploy(store, first);

    await expect(start).rejects.toThrow(ConfigurationError);
    await expect(start).rejects.toThrow(
      "process:order.orderPayment.ProcessStarted carries the state of the process order.orderPayment in schema version 2, past the 1 this code reads: newer code wrote it",
    );
  });

  it("does not reach again, under the name a deadline has now, the moment it reached under one it had before", async () => {
    const store = storeOf();
    const before = await deploy(store, {
      ...first,
      deadlines: { reminder: record("reminder", () => ({ reminder: null })) },
    });
    await send(before.app, "placeOrder");
    before.clock.advance(HOUR_MS);
    await before.app.runUntilIdle();
    await before.app.stop();
    const { app, adapter } = await deploy(
      store,
      renamed({ handlers: { orderPaid: record("paid", () => ({ nudge: REMINDER_AT })) } }),
      before.clock.now(),
    );

    await send(app, "payOrder");

    expect(seen).toEqual([
      { step: "reminder", state: { amount: 5, reminder: REMINDER_AT } },
      { step: "paid", state: { amount: 5, nudge: null } },
    ]);
    expect(await deadlinesOf(adapter)).toEqual([
      [PROCESS_EVENTS.started, null],
      [PROCESS_EVENTS.handled, null],
      [PROCESS_EVENTS.deadlineReached, "reminder"],
      [PROCESS_EVENTS.handled, null],
    ]);
  });

  it("reaches a deadline set under a name it had before once, through the handler of the one it has now, caused by the step that set it", async () => {
    const store = storeOf();
    const before = await deploy(store, first);
    await send(before.app, "placeOrder");
    await before.app.stop();
    const { app, adapter, clock } = await deploy(store, renamed());

    clock.advance(HOUR_MS);
    await app.runUntilIdle();
    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    expect(seen).toEqual([{ step: "nudge", state: { amount: 5, nudge: REMINDER_AT } }]);
    const events = (await (await adapter.createStorage()).eventStore.load(INSTANCE)).events;
    const [, setBy, reached] = events;
    expect(reached).toMatchObject({
      type: PROCESS_EVENTS.deadlineReached,
      payload: { field: "nudge", at: REMINDER_AT },
      metadata: { causationId: setBy?.id },
    });
    expect(events).toHaveLength(3);
  });

  it("retries a deadline that failed under a name it had before through the handler of the one it has now, then the events it parked", async () => {
    const store = storeOf();
    const before = await deploy(store, {
      ...first,
      handlers: { ...first.handlers, orderPaid: () => undefined },
      deadlines: { reminder: () => ({ amount: "five" }) },
    });
    await send(before.app, "placeOrder");
    before.clock.advance(HOUR_MS);
    await before.app.runUntilIdle();
    await send(before.app, "payOrder");
    await before.app.stop();
    const { app, adapter } = await deploy(store, renamed(), before.clock.now());
    const [letter] = await app.deadLetters.list();

    await app.deadLetters.retry(letter?.id as string);
    await app.runUntilIdle();

    expect(seen).toEqual([
      { step: "nudge", state: { amount: 5, nudge: REMINDER_AT } },
      { step: "paid", state: { amount: 5, nudge: null } },
    ]);
    expect(await deadlinesOf(adapter)).toEqual([
      [PROCESS_EVENTS.started, null],
      [PROCESS_EVENTS.handled, null],
      [PROCESS_EVENTS.failed, "reminder"],
      [PROCESS_EVENTS.eventParked, null],
      [PROCESS_EVENTS.deadlineReached, "nudge"],
      [PROCESS_EVENTS.handled, null],
      [PROCESS_EVENTS.resumed, null],
    ]);
    expect(await app.deadLetters.list()).toMatchObject([{ id: letter?.id, status: "retried" }]);
  });

  it.each([
    ["", false],
    [", a step of the instance in between", true],
  ])(
    "gives a deadline's next attempt after its rename the idempotencyKey of its attempt before%s",
    async (_case, stepBetween) => {
      const store = storeOf();
      const keys: string[] = [];
      const before = await deploy(store, {
        ...first,
        deadlines: {
          reminder: ({ idempotencyKey }) => {
            keys.push(idempotencyKey);
            throw new Error("the provider is down");
          },
        },
      });
      await send(before.app, "placeOrder");
      before.clock.advance(HOUR_MS);
      // Its first attempt alone, the rename deployed before the next.
      await before.app.runUntilIdle({ maxPasses: 1 });
      await before.app.stop();
      const { app, adapter, clock } = await deploy(
        store,
        renamed({
          deadlines: {
            nudge: ({ idempotencyKey }) => {
              keys.push(idempotencyKey);
              return { nudge: null };
            },
          },
        }),
        before.clock.now(),
      );
      if (stepBetween) await send(app, "payOrder");

      clock.advance(HOUR_MS);
      await app.runUntilIdle();

      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect((await deadlinesOf(adapter)).at(-1)).toEqual([
        PROCESS_EVENTS.deadlineReached,
        "nudge",
      ]);
      expect(await app.deadLetters.list()).toEqual([]);
    },
  );

  it("reads the instances of a retired process as stored, whatever version wrote their state", async () => {
    const store = storeOf();
    const newer = await deploy(
      store,
      second({ stateUpcasts: [(state) => state, (state) => state] }),
    );
    await send(newer.app, "placeOrder");
    await newer.app.stop();

    const { app, adapter } = await deploy(store, { retired: true });
    await send(app, "payOrder");

    expect((await stored(adapter)).map(([type, version]) => [type, version])).toEqual([
      [PROCESS_EVENTS.started, 3],
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
    expect((await app.getLag()).maxLag).toBe(0);
  });

  it("reads under the key it has now, through state.upcast.ts, the state it wrote under a key it had, and writes on in the stream it was stored under", async () => {
    const store = storeOf();
    const before = await deploy(store, { ...first, key: "payment" });
    await send(before.app, "placeOrder");
    await before.app.stop();
    const { app, adapter, clock } = await deploy(
      store,
      second({ key: "orderPayment", formerly: ["payment"] }),
    );

    await send(app, "payOrder");
    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    expect(seen).toEqual([
      { step: "paid", state: { total: 5, currency: "EUR", reminder: REMINDER_AT } },
      { step: "reminder", state: { total: 6, currency: "EUR", reminder: REMINDER_AT } },
    ]);
    expect(await stored(adapter)).toEqual([]);
    expect((await stored(adapter, "process:order.payment")).map(([type, v]) => [type, v])).toEqual([
      [PROCESS_EVENTS.started, 1],
      [PROCESS_EVENTS.handled, 1],
      [PROCESS_EVENTS.handled, 2],
      [PROCESS_EVENTS.deadlineReached, 2],
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
  });

  it("reads an instance seeded under a key the process had as it is now, stored under the stream's first key, and boots again over it", async () => {
    const store = storeOf();
    const seeds: readonly SeededEvent[] = [
      {
        ...INSTANCE,
        aggregateType: "process:order.payment",
        type: PROCESS_EVENTS.started,
        payload: { state: { amount: 5, reminder: null }, eventId: "placed" },
      },
    ];
    const renamed = second({ key: "orderPayment", formerly: ["payment"] });
    const { app, adapter } = await deploy(store, renamed, START, seeds);

    await send(app, "payOrder");

    expect(seen).toEqual([{ step: "paid", state: { total: 5, currency: "EUR", reminder: null } }]);
    expect((await stored(adapter, "process:order.payment")).map(([type, v]) => [type, v])).toEqual([
      [PROCESS_EVENTS.started, 1],
      [PROCESS_EVENTS.handled, 2],
    ]);
    await app.stop();
    await expect(deploy(store, renamed, START, seeds)).resolves.toBeDefined();
  });

  it("seeds the instance of a retired process, read as stored whatever its version, and boots again over it", async () => {
    const store = storeOf();
    const seeds: readonly SeededEvent[] = [
      {
        ...INSTANCE,
        type: PROCESS_EVENTS.handled,
        payload: { state: { total: 5 }, eventId: "paid", eventType: "OrderPaid" },
        schemaVersion: 4,
      },
    ];
    const { app, adapter } = await deploy(store, { retired: true }, START, seeds);

    expect(await stored(adapter)).toEqual([[PROCESS_EVENTS.handled, 4, { total: 5 }]]);
    await app.stop();
    await expect(deploy(store, { retired: true }, START, seeds)).resolves.toBeDefined();
  });
});

describe("the deadlines a process's state.upcast.ts renames", () => {
  const boot = (renamedDeadlines: Readonly<Record<string, unknown>>) =>
    deploy(inMemory(), renamed({ renamedDeadlines }));

  it("takes several names a deadline had before onto the one it has now, as renames across versions are written", async () => {
    await expect(boot({ reminder: "nudge", firstReminder: "nudge" })).resolves.toMatchObject({
      app: expect.anything(),
    });
  });

  it("refuses at boot one that names no deadline the state has now, or that renames one it has or the timeout", async () => {
    const PATH = "aggregates.order.processes.orderPayment";
    await expect(boot({ reminder: "amount" })).rejects.toThrow(
      new ConfigurationError(
        `${PATH}: state.upcast.ts renames the deadline "reminder" to "amount", which is no deadline() of the state now`,
      ),
    );
    await expect(boot({ reminder: "nudge", nudge: "nudge" })).rejects.toThrow(
      new ConfigurationError(
        `${PATH}: state.upcast.ts renames the deadline "nudge", which is a deadline() of the state now: name only the ones it had before`,
      ),
    );
    await expect(boot({ timeout: "nudge" })).rejects.toThrow(
      new ConfigurationError(
        `${PATH}: state.upcast.ts renames the deadline "timeout", which is config.timeout, no deadline() of the state: it keeps its name`,
      ),
    );
    await expect(boot({ reminder: "timeout" })).rejects.toThrow(
      `${PATH}: state.upcast.ts renames the deadline "reminder" to "timeout", which is no deadline() of the state now`,
    );
  });
});
