import type { Adapter, EphemeralKeys } from "../adapter/adapter.ts";
import { placementOf } from "../adapter/adapter-definition.ts";
import type { Config } from "../config/types.ts";
import { createFixedClock, type FixedClock } from "../contracts/clock.ts";
import { ConfigurationError, type SnapshotError } from "../contracts/errors.ts";
import type { IdGenerator } from "../contracts/ids.ts";
import { type Logger, silentLogger } from "../contracts/logger.ts";
import { assembleApp, type BoundaApp } from "../kernel/app.ts";
import { createEphemeralKeys } from "../kernel/personal-data/ephemeral-keys.ts";
import type { ForgetLedgerDefinition } from "../kernel/personal-data/forget-ledger.ts";
import { letterOf, parseReproduction, seedsOf } from "../kernel/reproduction/format.ts";
import { createPortDoubles } from "../kernel/reproduction/port-doubles.ts";
import { meetingTimeouts } from "../kernel/reproduction/time-outs.ts";
import { createPendingRetries } from "../kernel/shared/pending-retries.ts";
import { createMemoryForgetLedgers, defineMemoryForgetLedger } from "../memory/forget-ledger.ts";
import { memory } from "../memory/index.ts";
import type { OnHostRejection, OnPersonalDataAccess } from "../modules/audit.ts";
import type { Registry } from "../modules/registry.ts";
import type { AppPortsConfig, AppTestPorts, EnvSection } from "../register/index.ts";
import { testIdsOf } from "./ids.ts";
import { type SeededEvent, seedEvents } from "./seed.ts";
import { testWitnessOf } from "./witness.ts";

/**
 * `env` is what port implementations receive in `create`, never the test's
 * `process.env`; `EnvSection` says when it is required.
 */
export type CreateTestAppArgs<R extends Registry> = {
  readonly registry: R;
  /**
   * Configuration without `storage`, which `adapter` replaces, nor `ports`, which the
   * option of that name replaces. `runtime.telemetry.errorText` defaults to `"include"`, so a
   * failing test logs what failed.
   */
  readonly config?: Omit<Config, "storage" | "ports">;
  /**
   * What each port of each aggregate or read model receives, `{ order: { notifier: spy } }`: a double, handed
   * to the handlers as it is and never closed, `standInFor("<implementation>", double)` for one
   * that receives personal data as that implementation's recipient does, or a list of them, the first
   * the one the app sends through; or an implementation's file name, built with this
   * app's `env`, clock and logger and closed by `app.stop()`. A port left out has no
   * implementation, even when it has only one, so a test never reaches a provider it did not ask
   * for: reading it throws a `ConfigurationError`, which a command rejects with; once any handler
   * has read it, every `app.runUntilIdle()` throws it too, since a reaction does not retry it.
   * With `reproduction`, a port left out has the double the failure was captured with.
   */
  readonly ports?: AppTestPorts;
  /**
   * Defaults to the in-memory adapter. Without `runtime.personalData.keyWrapper` and
   * `runtime.personalData.tenantKeys`, the app holds its keys in memory, the same for every test
   * app over the same adapter, so one opens what another sealed. Without
   * `runtime.personalData.forgetLedger`, an app that declares personal data keeps its forget
   * ledger in memory, the same for every test app over the same adapter: apps that open one
   * database through adapters of their own name one `forgetLedger` each, the same.
   */
  readonly adapter?: Adapter;
  /**
   * Stored history, written before the app boots as the versions that stored it wrote it, for the
   * app to upcast and check as it would events stored long ago. A store that holds them from an
   * earlier boot gets none again; one that holds other seeds refuses to boot. Their ids are
   * `seed-1`, `seed-2` and so on.
   */
  readonly events?: readonly SeededEvent[];
  /**
   * A failure captured from a store, the content of a file as `app.captureReproduction` returns it,
   * in place of `events`: its history is written before the app boots and its dead letter kept as
   * `failed`, so `app.deadLetters.retry(reproduction.letter.id)` runs the handler on what it read
   * when it failed. It rejects while the handler still fails, and resolves once it no longer does.
   * Each port `ports` leaves out is a double that does what the file says when it is called, as it
   * was when the failure was captured, and a handler that does not finish meets its time-out.
   * Rejects with `ValidationError` what is no such file, or one of a version this code does not
   * read.
   */
  readonly reproduction?: unknown;
  readonly logger?: Logger;
  /**
   * Where the fixed clock starts. Defaults to 2026-01-01T00:00:00Z, or, with `reproduction`, to
   * the moment of its failure.
   */
  readonly now?: Date;
  /**
   * The name of the store, which an implementation `ports` names receives in `create` as
   * `tenant`, as it would in that tenant's Durable Object. Left out, it receives
   * `DEFAULT_TENANT`.
   */
  readonly tenant?: string;
  /**
   * Where the access log goes, in place of the project's `bounda.audit.ts`, which a test app never
   * calls, as it reaches no port the test did not ask for. Left out, the records go to `logger`.
   */
  readonly onPersonalDataAccess?: OnPersonalDataAccess;
  /**
   * Where the host log goes, in place of the project's `bounda.audit.ts`: the calls the app refuses
   * for its tenant's state. Left out, the records go to `logger`.
   */
  readonly onHostRejection?: OnHostRejection;
} & EnvSection<R>;

/**
 * A test app and what it runs on. Stop it with `app.stop()` when the test ends.
 */
export interface TestApp<R extends Registry> {
  /**
   * The app, whose `runUntilIdle()` throws the `ConfigurationError` of a port the test left out
   * once a handler has read it, and the `SnapshotError` of a snapshot that did not stand for its
   * stream.
   */
  readonly app: BoundaApp<R>;
  /**
   * The app's clock. Advance it to make scheduled commands, process time-outs and retention
   * deadlines due, then call `app.runUntilIdle()`, which moves it on its own only while a retry
   * waits for its back-off: to that retry, stopping first at a scheduled command due before it,
   * never at a retention deadline.
   */
  readonly clock: FixedClock;
  /**
   * The ids the app hands out, in sequence: `id-1`, `id-2` and so on, from past the last one its
   * store holds. Every test app over one adapter shares the sequence, so apps over one store,
   * restarted or side by side, never hand out one id twice.
   */
  readonly ids: IdGenerator;
}

export interface CreateTestAppFunction {
  <R extends Registry>(args: CreateTestAppArgs<R>): Promise<TestApp<R>>;
}

export interface CreateTestKeysFunction {
  (): EphemeralKeys;
}

/**
 * A master key and a tenant key store in memory, for test apps that open one database through
 * adapters of their own, as two instances of the app would: pass both to each app's
 * `runtime.personalData`, and each opens what the others sealed. An app given one adapter needs
 * none of this, as `createTestApp` keeps the keys of each adapter it was given.
 */
export const createTestKeys: CreateTestKeysFunction = () => createEphemeralKeys();

// The keys of each adapter a test app was given without any, the same for every app over it.
const testKeys = new WeakMap<Adapter, EphemeralKeys>();

const testKeysOf = (adapter: Adapter): EphemeralKeys => {
  const known = testKeys.get(adapter);
  if (known !== undefined) return known;
  const created = createTestKeys();
  testKeys.set(adapter, created);
  return created;
};

// The forget ledger of each adapter a test app was given that brings none, the same for every app
// over it, as a database's ledger outlives the app: a test restores no backup it would answer for.
const testLedgers = new WeakMap<Adapter, ForgetLedgerDefinition>();

const testLedgerOf = (adapter: Adapter): ForgetLedgerDefinition => {
  const known = adapter.ephemeralForgetLedger ?? testLedgers.get(adapter);
  if (known !== undefined) return known;
  const created = defineMemoryForgetLedger(createMemoryForgetLedgers(), placementOf(adapter));
  testLedgers.set(adapter, created);
  return created;
};

// What the test gives, and the double of each port it leaves out.
const withDoubles = (given: AppTestPorts, doubles: AppTestPorts): AppTestPorts => {
  const ports: Record<string, Readonly<Record<string, unknown>>> = { ...doubles };
  for (const [owner, chosen] of Object.entries(given)) {
    const named = Object.entries(chosen ?? {}).filter(([, port]) => port !== undefined);
    ports[owner] = { ...ports[owner], ...Object.fromEntries(named) };
  }
  return ports as AppTestPorts;
};

/**
 * Creates an app for tests: in-memory storage, a clock that only moves when told to and
 * sequential ids (`id-1`, `id-2`, ...), so assertions are deterministic; over a store that holds
 * some, they continue past them. Ports get only what
 * `ports` passes. `app.runUntilIdle()` also moves the clock to each retry waiting for its
 * back-off, running what falls due on the way, so the failures it can see have gone through or
 * given up when it resolves. Call `app.stop()` when done.
 */
export const createTestApp: CreateTestAppFunction = async <R extends Registry>({
  registry,
  config = {},
  ports = {},
  adapter = memory(),
  events,
  reproduction,
  logger = silentLogger,
  now,
  env = {},
  tenant,
  onPersonalDataAccess,
  onHostRejection,
}: CreateTestAppArgs<R>): Promise<TestApp<R>> => {
  if (reproduction !== undefined && events !== undefined) {
    throw new ConfigurationError(
      "createTestApp takes events or a reproduction, which brings its own events, not both",
    );
  }
  const failure = reproduction === undefined ? null : parseReproduction(reproduction);
  const clock = createFixedClock(
    now ?? (failure === null ? undefined : new Date(failure.letter.lastFailedAt)),
  );
  const doubles = failure === null ? null : createPortDoubles({ registry, reproduction: failure });
  const ids = testIdsOf(adapter);
  // What the witness saw on the way in, which the tables no longer show once a person is
  // forgotten: the expectations search it beside every table the app opened.
  const { witness } = testWitnessOf(adapter);
  // A reaction's failure stays in its dead letter, so the first port read without a value is
  // kept here for `runUntilIdle` to throw: the test fails saying what to pass.
  let missing: ConfigurationError | SnapshotError | undefined;
  const named = config.runtime?.personalData;
  // An adapter whose data outlives the process, given without keys, gets keys of its own in
  // memory: every app the test builds over it opens what an earlier one sealed.
  const keys =
    named?.keyWrapper === undefined &&
    named?.tenantKeys === undefined &&
    adapter.ephemeralKeys === undefined
      ? testKeysOf(adapter)
      : undefined;
  const app = await assembleApp<R>({
    registry,
    // Required by the `Config` of a project whose ports need a choice, and never read here:
    // `test` replaces it.
    config: {
      ...config,
      runtime: {
        ...config.runtime,
        telemetry: { errorText: "include", ...config.runtime?.telemetry },
        personalData: { ...named, ...(keys ?? {}) },
      },
      storage: adapter,
      ports: {} as AppPortsConfig,
    },
    logger,
    witness,
    // The text of errors is there only because a test app includes it, unless the test chose.
    searchErrorText: config.runtime?.telemetry?.errorText !== undefined,
    ids,
    clock,
    env,
    tenant,
    pendingRetries: createPendingRetries(clock),
    onPersonalDataAccess,
    onHostRejection,
    testForgetLedger: testLedgerOf(adapter),
    test: {
      seed: async ({ storage, aggregates, streams }) => {
        await ids.continueAfter(storage);
        const history = failure === null ? (events ?? []) : seedsOf(failure);
        const seeded = await seedEvents({ storage, aggregates, streams, events: history, clock });
        if (failure !== null) await storage.deadLetterStore.add(letterOf(failure));
        return seeded;
      },
      ports: doubles === null ? ports : withDoubles(ports, doubles.ports),
      onMissing: (error) => {
        missing ??= error;
      },
      onSnapshotError: (error) => {
        missing ??= error;
      },
    },
  });
  const tested: BoundaApp<R> = {
    ...app,
    ...(failure === null
      ? {}
      : {
          deadLetters: {
            ...app.deadLetters,
            retry: (id) => meetingTimeouts({ clock, work: app.deadLetters.retry(id) }),
          },
        }),
    stop: async () => {
      await app.stop();
      // After it, since a handler still running waits for their answers to end.
      doubles?.close();
    },
    runUntilIdle: async (options) => {
      const result = await app.runUntilIdle(options);
      if (missing !== undefined) throw missing;
      return result;
    },
  };
  witness.watch(tested);
  return { app: tested, clock, ids };
};
