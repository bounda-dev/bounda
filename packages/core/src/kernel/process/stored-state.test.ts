import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { isSealed } from "../personal-data/crypto.ts";
import { PROCESS_EVENTS } from "./lifecycle.ts";

type State = Readonly<Record<string, unknown>>;

interface StepArgs {
  readonly state: State;
  readonly after: (delay: string) => string;
}

type Step = (args: StepArgs) => unknown;

// What one deployment of the app declares for the process `order.orderPayment`.
interface Version {
  readonly state?: (args: ProcessStateArgs) => unknown;
  readonly handlers?: Readonly<Record<string, Step>>;
  readonly deadlines?: Readonly<Record<string, Step>>;
}

const seen: { readonly step: string; readonly state: State }[] = [];

const record =
  (step: string, returns: (state: State) => unknown = () => undefined): Step =>
  ({ state }) => {
    seen.push({ step, state });
    return returns(state);
  };

afterEach(() => {
  seen.length = 0;
});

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

const registryOf = ({ state, handlers = {}, deadlines }: Version): Registry =>
  stamped({
    aggregates: {
      order: {
        events: { orderPlaced: kept, orderPaid: kept, orderNoted: kept, orderArchived: kept },
        commands: {
          placeOrder: command("orderPlaced"),
          payOrder: command("orderPaid"),
          noteOrder: command("orderNoted"),
          archiveOrder: command("orderArchived"),
        },
        policies: {},
        processes: {
          orderPayment: {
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
            },
            handlers: { order: steps(handlers) },
            ...(deadlines === undefined ? {} : { deadlines: steps(deadlines) }),
          },
        },
        ports: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

const HOUR_MS = 60 * 60 * 1000;
const REMINDER_AT = "2026-01-01T01:00:00.000Z";

// The schema the instances were written with: `legacy` goes, `method` comes in the next one.
const first = (remind: boolean, failPaid = false): Version => ({
  state: ({ z, deadline, notPersonal }) =>
    z.object({
      reminders: z.int().default(0),
      legacy: notPersonal(z.string()).default("kept"),
      reminder: deadline(),
    }),
  handlers: {
    orderPlaced: ({ after }) => ({ legacy: "v1", reminder: remind ? after("1h") : null }),
    ...(failPaid
      ? {
          orderPaid: () => {
            throw new ValidationError("declined", []);
          },
          orderNoted: () => undefined,
        }
      : {}),
  },
  deadlines: { reminder: () => ({ reminder: null }) },
});

const evolved = (overrides: Partial<Version> = {}): Version => ({
  state: ({ z, deadline, notPersonal }) =>
    z.object({
      reminders: z.int().default(0),
      method: notPersonal(z.string()).default("unknown"),
      reminder: deadline(),
    }),
  handlers: {
    orderPaid: record("paid", (state) => ({ reminders: Number(state.reminders) + 1 })),
    orderNoted: record("noted"),
  },
  deadlines: {
    reminder: record("reminder", () => ({ reminder: null })),
    timeout: record("timeout"),
  },
  ...overrides,
});

// A field the stored state holds as a number, which this schema takes only as a string.
const refusing = (overrides: Partial<Version> = {}): Version => ({
  state: ({ z, deadline, notPersonal }) =>
    z.object({ reminders: notPersonal(z.string()).default("none"), reminder: deadline() }),
  handlers: { orderPaid: record("paid"), orderNoted: record("noted") },
  deadlines: { reminder: record("reminder", () => ({ reminder: null })) },
  ...overrides,
});

const deploy = (adapter: Adapter, version: Version) =>
  createTestApp({ registry: registryOf(version), adapter });

const stream = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (
    await (
      await adapter.createStorage()
    ).eventStore.load({
      aggregateType: "process:order.orderPayment",
      aggregateId: "o-1",
    })
  ).events;

const typesOf = (events: readonly StoredEvent[]): readonly string[] =>
  events.map((event) => event.type);

const stateOf = (event: StoredEvent | undefined): unknown =>
  (event?.payload as { readonly state?: unknown } | undefined)?.state;

type AppOf = Awaited<ReturnType<typeof deploy>>["app"];

const commandsOf = (app: AppOf) =>
  app.commands as unknown as Record<string, (payload: { orderId: string }) => Promise<unknown>>;

const send = async (app: AppOf, type: string): Promise<void> => {
  await commandsOf(app)[type]?.({ orderId: "o-1" });
  await app.runUntilIdle();
};

interface Written {
  readonly adapter: Adapter;
  readonly handedOut: number;
}

// The instance `o-1`, started under `version` and taken on by `run`, whose app then stops for the
// next deployment.
const writtenUnder = async (
  version: Version,
  run?: (app: AppOf) => Promise<void>,
): Promise<Written> => {
  const adapter = memory();
  const { app, ids } = await deploy(adapter, version);
  await send(app, "placeOrder");
  await run?.(app);
  await app.stop();
  return { adapter, handedOut: Number(ids.next().replace("id-", "")) };
};

// Test apps hand out the same ids in sequence; the next deployment starts past the earlier one's,
// as two deployments' ids never meet.
const redeploy = async ({ adapter, handedOut }: Written, version: Version) => {
  const deployed = await deploy(adapter, version);
  for (let skipped = 0; skipped < handedOut; skipped += 1) deployed.ids.next();
  return deployed;
};

describe("a process state an earlier schema stored", () => {
  it("reaches an event handler parsed, defaults filled and undeclared keys dropped, and is written on so", async () => {
    const written = await writtenUnder(first(true));
    expect(stateOf((await stream(written.adapter))[1])).toEqual({
      reminders: 0,
      legacy: "v1",
      reminder: REMINDER_AT,
    });
    const { app } = await redeploy(written, evolved());

    await send(app, "payOrder");

    expect(seen).toEqual([
      { step: "paid", state: { reminders: 0, method: "unknown", reminder: REMINDER_AT } },
    ]);
    const events = await stream(written.adapter);
    expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.handled);
    expect(stateOf(events.at(-1))).toEqual({
      reminders: 1,
      method: "unknown",
      reminder: REMINDER_AT,
    });
    await app.stop();
  });

  it("reaches a deadline's handler parsed", async () => {
    const written = await writtenUnder(first(true));
    const { app, clock } = await redeploy(written, evolved());

    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    expect(seen).toEqual([
      { step: "reminder", state: { reminders: 0, method: "unknown", reminder: REMINDER_AT } },
    ]);
    const events = await stream(written.adapter);
    expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.deadlineReached);
    expect(stateOf(events.at(-1))).toEqual({ reminders: 0, method: "unknown", reminder: null });
    await app.stop();
  });

  it("reaches the timeout's handler parsed, and a timeout without one writes it parsed", async () => {
    for (const timeout of [true, false]) {
      seen.length = 0;
      const written = await writtenUnder(first(false));
      const version = evolved();
      const { app, clock } = await redeploy(
        written,
        timeout ? version : { ...version, deadlines: { reminder: record("reminder") } },
      );

      clock.advance(48 * HOUR_MS);
      await app.runUntilIdle();

      const parsed = { reminders: 0, method: "unknown", reminder: null };
      expect(seen).toEqual(timeout ? [{ step: "timeout", state: parsed }] : []);
      const events = await stream(written.adapter);
      expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.timedOut);
      expect(stateOf(events.at(-1))).toEqual(parsed);
      await app.stop();
    }
  });

  it("reaches a retried handler parsed, then the handler of each event parked behind it", async () => {
    const written = await writtenUnder(first(false, true), async (app) => {
      await send(app, "payOrder");
      await send(app, "noteOrder");
    });
    expect(typesOf(await stream(written.adapter))).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
    ]);
    const { app } = await redeploy(written, evolved());
    const [letter] = await app.deadLetters.list();

    await app.deadLetters.retry(letter?.id ?? "");

    expect(seen).toEqual([
      { step: "paid", state: { reminders: 0, method: "unknown", reminder: null } },
      { step: "noted", state: { reminders: 1, method: "unknown", reminder: null } },
    ]);
    expect(typesOf(await stream(written.adapter)).slice(4)).toEqual([
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.resumed,
    ]);
    await app.stop();
  });

  it("is written on parsed by a retry that lets through an event its process no longer handles", async () => {
    const written = await writtenUnder(first(false, true), async (app) => {
      await send(app, "payOrder");
      await send(app, "noteOrder");
    });
    const { app } = await redeploy(written, evolved({ handlers: { orderNoted: record("noted") } }));
    const [letter] = await app.deadLetters.list();

    await app.deadLetters.retry(letter?.id ?? "");

    const parsed = { reminders: 0, method: "unknown", reminder: null };
    const events = await stream(written.adapter);
    expect(typesOf(events).slice(4)).toEqual([
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.resumed,
    ]);
    expect(stateOf(events[4])).toEqual(parsed);
    expect(seen).toEqual([{ step: "noted", state: parsed }]);
    await app.stop();
  });
});

describe("a process state its schema now refuses", () => {
  const refusal = "Process order.orderPayment loaded a state for o-1 its schema refuses";

  it("fails the step that would hand it to a handler, parks what follows, and can be given up", async () => {
    const written = await writtenUnder(first(false));
    const { app } = await redeploy(written, refusing());

    await send(app, "payOrder");
    await send(app, "noteOrder");

    expect(seen).toEqual([]);
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({
      handler: "order.orderPayment",
      eventType: "OrderPaid",
      errorType: "terminal",
      errorCode: "VALIDATION_FAILED",
      errorMessage: refusal,
      parked: 1,
    });
    expect(typesOf(await stream(written.adapter)).slice(2)).toEqual([
      PROCESS_EVENTS.failed,
      PROCESS_EVENTS.eventParked,
    ]);

    await expect(app.deadLetters.retry(letter?.id ?? "")).rejects.toThrow(refusal);
    expect(seen).toEqual([]);
    expect((await app.deadLetters.get(letter?.id ?? ""))?.status).toBe("failed");
    expect(typesOf(await stream(written.adapter))).toHaveLength(4);

    await app.deadLetters.discard(letter?.id ?? "");
    expect((await stream(written.adapter)).at(-1)?.type).toBe(PROCESS_EVENTS.abandoned);
    await app.stop();
  });

  it("fails a deadline that comes due on it", async () => {
    const written = await writtenUnder(first(true));
    const { app, clock } = await redeploy(written, refusing());

    clock.advance(HOUR_MS);
    await app.runUntilIdle();

    expect(seen).toEqual([]);
    expect(await app.deadLetters.list()).toMatchObject([
      { errorType: "terminal", errorCode: "VALIDATION_FAILED", errorMessage: refusal },
    ]);
    const events = await stream(written.adapter);
    expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.failed);
    expect(events.at(-1)?.payload).toMatchObject({ deadline: "reminder", at: REMINDER_AT });
    await app.stop();
  });

  it("still lets the instance complete on an event no handler reads it for", async () => {
    const written = await writtenUnder(first(false));
    const { app } = await redeploy(written, refusing());

    await send(app, "archiveOrder");

    expect(await app.deadLetters.list()).toEqual([]);
    expect((await stream(written.adapter)).at(-1)?.type).toBe(PROCESS_EVENTS.completed);
    await app.stop();
  });

  it("is never written on by a retry that would let an event through", async () => {
    const written = await writtenUnder(first(false, true), async (app) => {
      await send(app, "payOrder");
    });
    const { app } = await redeploy(written, refusing({ handlers: {} }));
    const [letter] = await app.deadLetters.list();

    await expect(app.deadLetters.retry(letter?.id ?? "")).rejects.toThrow(refusal);

    expect(typesOf(await stream(written.adapter))).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.handled,
      PROCESS_EVENTS.failed,
    ]);
    await app.stop();
  });
});

describe("a stored process state with personal fields", () => {
  const withEmail = (more: Partial<Version> = {}): Version => ({
    state: ({ z, person, personal }) =>
      z.object({
        customerId: person(z.string()).nullable().default(null),
        email: personal(z.email()).nullable().default(null),
      }),
    handlers: { orderPlaced: () => ({ customerId: "c-1", email: "ada@example.com" }) },
    ...more,
  });

  const nudged: Version = {
    state: ({ z, person, personal }) =>
      z.object({
        customerId: person(z.string()).nullable().default(null),
        email: personal(z.email()).nullable().default(null),
        nudges: z.int().default(0),
      }),
    handlers: { orderPaid: record("paid") },
  };

  it("is opened before it is parsed, and read as null once its person is forgotten", async () => {
    const written = await writtenUnder(withEmail());
    expect(isSealed((stateOf((await stream(written.adapter))[1]) as State).email)).toBe(true);
    const { app } = await redeploy(written, nudged);

    await send(app, "payOrder");
    await app.forget("c-1");
    await send(app, "payOrder");

    expect(seen).toEqual([
      { step: "paid", state: { customerId: "c-1", email: "ada@example.com", nudges: 0 } },
      { step: "paid", state: { customerId: "c-1", email: null, nudges: 0 } },
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
    await app.stop();
  });

  it("reaches nothing of it, and writes none of it on, once the process declares no state", async () => {
    const written = await writtenUnder(withEmail());
    const { app } = await redeploy(written, { handlers: { orderPaid: record("paid") } });

    await send(app, "payOrder");

    expect(seen).toEqual([{ step: "paid", state: {} }]);
    const events = await stream(written.adapter);
    expect(events.at(-1)?.type).toBe(PROCESS_EVENTS.handled);
    expect(stateOf(events.at(-1))).toEqual({});
    await app.stop();
  });
});
