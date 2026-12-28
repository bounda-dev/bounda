import type { Adapter, Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { systemClock } from "../../contracts/clock.ts";
import type { StreamIdentity } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AppEnv } from "../../register/index.ts";
import { createTestApp } from "../../testing/create-test-app.ts";
import type { Reproduction } from "./format.ts";
import { createPortDoubles } from "./port-doubles.ts";

export interface ReplayArgs {
  readonly registry: Registry;
  readonly env: AppEnv;
  readonly tenant: string;
  readonly reproduction: Reproduction;
  /**
   * What each call of a port returns.
   */
  readonly answer: () => Promise<unknown>;
}

export interface Replayed {
  /**
   * What the retry rejected with; `null` when it went through.
   */
  readonly failure: { readonly error: unknown } | null;
  /**
   * The streams the handler read, by the names of the file.
   */
  readonly read: readonly StreamIdentity[];
  /**
   * The ports it used, as `PortDoubles` names them.
   */
  readonly ports: readonly string[];
  /**
   * Whether it called any of them, so what it did may be for what they answered.
   */
  readonly called: boolean;
}

export interface ReplayFunction {
  (args: ReplayArgs): Promise<Replayed>;
}

const watchedReads = (eventStore: EventStore, read: (stream: StreamIdentity) => void) => ({
  ...eventStore,
  load: ((args) => {
    read(args);
    return eventStore.load(args);
  }) satisfies EventStore["load"],
  readOne: ((args) => {
    read(args);
    return eventStore.readOne(args);
  }) satisfies EventStore["readOne"],
  loadMany: ((args) => {
    for (const aggregateId of args.aggregateIds) {
      read({ aggregateType: args.aggregateType, aggregateId });
    }
    return eventStore.loadMany(args);
  }) satisfies EventStore["loadMany"],
});

const watchedAdapter = (adapter: Adapter, read: (stream: StreamIdentity) => void): Adapter => ({
  ...adapter,
  createStorage: async () => {
    const storage = await adapter.createStorage();
    const watched: Storage = {
      ...storage,
      eventStore: watchedReads(storage.eventStore, read),
      transact: (work) =>
        storage.transact((transaction) =>
          work({ ...transaction, eventStore: watchedReads(transaction.eventStore, read) }),
        ),
    };
    return watched;
  },
});

// How long a handler gets, of real time: it runs in memory and waits for no provider.
const REPLAY_LIMIT_MS = 10_000;
const LONGEST_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const within = async <T>(milliseconds: number, work: Promise<T>): Promise<T | null> => {
  const late = Promise.withResolvers<null>();
  const cancel = systemClock.after(milliseconds, () => late.resolve(null));
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    cancel();
  }
};

/**
 * Retries the letter of a reproduction in a test app of its own, in memory and with a double of
 * every port, as the test it is captured for does.
 */
export const replay: ReplayFunction = async ({ registry, env, tenant, reproduction, answer }) => {
  const read = new Map<string, StreamIdentity>();
  const { ports, used, wasCalled, close } = createPortDoubles({ registry, answer });
  const { app, clock } = await createTestApp<Registry>({
    registry,
    env,
    tenant,
    reproduction,
    ports,
    // Its spans go where the app's do, and an error it repeats may quote what no mark tells.
    config: { runtime: { telemetry: { errorText: "omit" } } },
    adapter: watchedAdapter(memory(), ({ aggregateType, aggregateId }) =>
      read.set(JSON.stringify([aggregateType, aggregateId]), { aggregateType, aggregateId }),
    ),
  });
  try {
    const retried = app.deadLetters.retry(reproduction.letter.id).then(
      () => ({ failure: null }),
      (error: unknown) => ({ failure: { error } }),
    );
    for (;;) {
      const settled = await within(REPLAY_LIMIT_MS, retried);
      if (settled !== null)
        return { ...settled, read: [...read.values()], ports: used(), called: wasCalled() };
      // Its time-outs are on the test app's clock, which nothing else moves.
      clock.advance(LONGEST_TIMEOUT_MS);
    }
  } finally {
    close();
    await app.stop();
  }
};
