import { expect, vi } from "vitest";
import type { Adapter, Storage } from "../adapter/adapter.ts";
import type { EventStore } from "../adapter/storage/event-store.ts";
import type { ForgetLedger } from "../adapter/storage/forget-ledger.ts";
import type { PersonalKeyStore, StoredPersonalKey } from "../adapter/storage/personal-key-store.ts";
import type { TenancyStore } from "../adapter/storage/tenancy-store.ts";
import type { TenantKeyStore } from "../adapter/storage/tenant-key-store.ts";
import { testMetadata } from "../adapter/testing/fixtures.ts";
import { selectImplementations } from "../config/ports.ts";
import { resolveConfig } from "../config/schema.ts";
import type { Config, ErrorText, PortsConfig, ResolvedConfig } from "../config/types.ts";
import { type Clock, createFixedClock, type FixedClock } from "../contracts/clock.ts";
import type { CommandRejection } from "../contracts/command.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { createSequentialIdGenerator, type IdGenerator } from "../contracts/ids.ts";
import { type LogFields, type Logger, silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenancyStore } from "../memory/tenancy-store.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import type { RejectFunction } from "../modules/command.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../modules/payload.ts";
import { type LawField, NORM_FIELDS } from "../modules/per-law.ts";
import type { PersonalDataModule } from "../modules/personal-data.ts";
import type { Registry } from "../modules/registry.ts";
import type { CommandUpcastContext } from "../modules/upcast.ts";
import { buildAggregates } from "./aggregate/build-aggregates.ts";
import { createAggregateLoader } from "./aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "./aggregate/runtime.ts";
import type { GuardedEventStore } from "./aggregate/upcasting.ts";
import { createCommandPipeline } from "./command/pipeline.ts";
import type { AppStorage } from "./events/app-event-store.ts";
import { bringLaws } from "./laws/declared.ts";
import { gdpr, gdprReading } from "./laws/gdpr.ts";
import type { GdprReading } from "./laws/gdpr-declaration.ts";
import { type Law, lawOf } from "./laws/law.ts";
import type { RecordAccess } from "./personal-data/access.ts";
import { createAccessLog } from "./personal-data/access.ts";
import {
  createDisposableKey,
  isSealed,
  type PersonalKey,
  type SealArgs,
  type SealedValue,
  seal,
  TENANT_KEY_ALGORITHM,
  TENANT_KEY_USAGES,
} from "./personal-data/crypto.ts";
import type { PersonalDataExportUnderSeveralLaws } from "./personal-data/export.ts";
import type { Forgetting } from "./personal-data/forgettings.ts";
import { createForgetIntentions, type ForgetIntentions } from "./personal-data/intention.ts";
import { type KeySources, keySourcesOf, openKeyHierarchy } from "./personal-data/key-hierarchy.ts";
import { buildKeyWrapper, type CryptoKeyWrapper } from "./personal-data/key-wrapper.ts";
import { FORGET_LEDGER_STORE_MARK, landedRowIn, landedRowOf } from "./personal-data/landing.ts";
import { ephemeralMasterKey } from "./personal-data/master-key.ts";
import {
  answerPlace,
  commandPlaces,
  eventPlaces,
  failurePlaces,
  letterPlaces,
} from "./personal-data/places.ts";
import type { RetentionDueFunction } from "./personal-data/reconciliation.ts";
import { marksFingerprint, openSealedWith, resealElsewhere } from "./personal-data/resealing.ts";
import type { FieldPlaces, SealedAt, SealedPlace } from "./personal-data/sealed-place.ts";
import { marksSetFingerprint, withStoredMarks } from "./personal-data/stored-marks.ts";
import { openTenantKeys, type TenantKeys } from "./personal-data/tenant-keys.ts";
import {
  type CategoryKey,
  createPersonalKeyWrapping,
  type PersonalKeys,
  type PersonalKeyWrapping,
} from "./personal-data/wrapped-keys.ts";
import { createPorts, type ModulePorts } from "./ports/ports.ts";
import type { SealingSource } from "./projection/runner.ts";
import { sealingKeySource } from "./read-model/sealing.ts";
import type { SealingKeySource } from "./read-model/sealing-keys.ts";
import { guardedLogger } from "./shared/guarded-logger.ts";
import { isRecord } from "./shared/merge-fields.ts";
import { tracer } from "./telemetry.ts";

interface OrderState {
  readonly status: "new" | "placed" | "paid";
  readonly total: number;
}

import { type HandBuiltRegistry, stamped } from "../testing/stamped.ts";
/**
 * The order aggregate with its precise types, for tests that extend it with policies or processes
 * and want typed facades.
 */
import type { SubscriberLag, UnreadableSubscriberLag } from "./dispatch/dispatcher.ts";
import { DEFAULT_TENANT } from "./personal-data/tenant-keys.ts";
import type { UnreadableStatus } from "./shared/retention-status.ts";
import { isUnreadable } from "./status.ts";

// More calls than any test makes of a fake. A mutant that keeps the code under test from settling
// would otherwise grow a fake's record in a loop that never yields, which no test timeout stops,
// until the process runs out of memory.
const MOST_CALLS = 1_000;

export interface CalledFunction {
  <T>(calls: T[], call: T): void;
}

/**
 * Records `call` in `calls`, what a fake was asked. Throws past more calls than any test makes,
 * which ends a loop that would otherwise call the fake forever.
 */
export const called: CalledFunction = (calls, call) => {
  if (calls.length >= MOST_CALLS) throw new Error(`more than ${MOST_CALLS} calls to a fake`);
  calls.push(call);
};

const unstampedOrderAggregate = {
  state: { initialState: { status: "new", total: 0 } satisfies OrderState },
  events: {
    orderPlaced: {
      payload: ({ z }: PayloadArgs) => z.object({ total: z.number().positive() }),
      evolve: ({ state, event }: { state: OrderState; event: { payload: { total: number } } }) => ({
        ...state,
        status: "placed" as const,
        total: event.payload.total,
      }),
    },
    orderPaid: {
      payload: ({ z }: PayloadArgs) => z.object({ method: z.enum(["card", "transfer"]) }),
      evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "paid" as const }),
    },
    orderArchived: {
      evolve: ({ state }: { state: OrderState }) => state,
    },
  },
  commands: {
    placeOrder: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ orderId: notPersonal(z.string()), total: z.number() }),
        rejections: () => ({ AlreadyPlaced: "Order already placed" }),
        handler: async ({
          command,
          state,
          events,
          notifier,
          idempotencyKey,
          reject,
        }: {
          command: { payload: { orderId: string; total: number }; aggregateId: string };
          state: OrderState & { version: number };
          events: Record<string, (payload?: unknown) => unknown>;
          notifier: { send: (message: string) => void };
          idempotencyKey: string;
          reject: RejectFunction<"AlreadyPlaced">;
        }) => {
          called(placeOrderKeys, idempotencyKey);
          if (state.status !== "new") return reject("AlreadyPlaced");
          notifier.send(`placed ${command.aggregateId} v${state.version}`);
          return [events.orderPlaced?.({ total: command.payload.total })];
        },
      },
    },
    payOrder: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ orderId: notPersonal(z.string()), method: z.enum(["card", "transfer"]) }),
        rejections: ({ state }: { state: OrderState }) => ({
          NotPlaced: `Only placed orders can be paid; this one is ${state.status}`,
        }),
        handler: ({
          command,
          state,
          events,
          reject,
        }: {
          command: { payload: { method: "card" | "transfer" } };
          state: OrderState;
          events: Record<string, (payload?: unknown) => unknown>;
          reject: RejectFunction<"NotPlaced">;
        }) => {
          if (state.status !== "placed") throw reject("NotPlaced");
          return [events.orderPaid?.({ method: command.payload.method })];
        },
      },
    },
    archiveOrder: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ orderId: notPersonal(z.string()) }),
        handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
          events.orderArchived?.(),
        ],
      },
    },
    touchOrder: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ orderId: notPersonal(z.string()) }),
        handler: () => [],
      },
    },
    breakOrder: {
      module: {
        payload: ({ z, notPersonal }: CommandPayloadArgs) =>
          z.object({ orderId: notPersonal(z.string()) }),
        handler: () => [{ type: "CustomerRegistered", payload: {} }],
      },
    },
  },
  policies: {},
  processes: {},
  ports: {
    notifier: {
      memory: { default: { send: (message: string) => called(sentMessages, message) } },
      silent: { default: { send: () => {} } },
    },
  },
} as const satisfies HandBuiltRegistry["aggregates"][string];

export const orderAggregate = { ...unstampedOrderAggregate, literals: {} } as const;

export const orderAggregateEntry = (): typeof orderAggregate => orderAggregate;

// The order aggregate as an older `bounda generate` wrote it: without `literals`.
export const unstampedOrderAggregateEntry = (): typeof unstampedOrderAggregate =>
  unstampedOrderAggregate;

/**
 * The order aggregate used by kernel tests, written as a user would in module style.
 */
export const orderRegistry: Registry = stamped({
  aggregates: { order: orderAggregate },
  readModels: {},
});

/**
 * What the `payOrder` handler of `renamedCommandRegistry` was given, and the context of each run of
 * its upcast, reset by whoever reads them.
 */
export const paidOrders: unknown[] = [];
export const payOrderUpcasts: CommandUpcastContext[] = [];

/**
 * An order aggregate whose `payOrder` command was `SettleOrder`, whose version 1 took `total` where
 * the command takes `amount` now: what scheduled before the rename and the change runs as it.
 */
export const renamedCommandRegistry: Registry = stamped({
  aggregates: {
    order: {
      events: {
        orderPaid: {
          payload: ({ z }: EventPayloadArgs) =>
            z.object({ orderId: z.string(), amount: z.number() }),
          evolve: ({ state }: { state: object }) => state,
        },
      },
      commands: {
        payOrder: {
          module: {
            payload: ({ z }: CommandPayloadArgs) =>
              z.object({ orderId: z.string(), amount: z.number() }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { orderId: string; amount: number } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => {
              called(paidOrders, command.payload);
              return [events.orderPaid?.(command.payload)];
            },
          },
          upcasts: {
            formerly: ["SettleOrder"],
            upcasts: [
              (
                payload: { readonly orderId: string; readonly total: number },
                context: CommandUpcastContext,
              ) => {
                called(payOrderUpcasts, context);
                return { orderId: payload.orderId, amount: payload.total };
              },
            ],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as HandBuiltRegistry);

export interface JobHandlerArgs {
  readonly signal: AbortSignal;
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

export interface WithJobFunction {
  (handler: (args: JobHandlerArgs) => unknown, base?: Registry): Registry;
}

/**
 * `base` plus a `job` aggregate whose one command, `RunJob` (`{ jobId }`), runs `handler`, and
 * whose one event is `JobDone`: for tests that decide when a command finishes.
 */
export const withJob: WithJobFunction = (handler, base = { aggregates: {}, readModels: {} }) =>
  stamped({
    ...base,
    aggregates: {
      ...base.aggregates,
      job: {
        events: { jobDone: { evolve: ({ state }: { state: object }) => state } },
        commands: { runJob: { module: { handler } } },
        policies: {},
        processes: {},
      },
    },
  });

export interface SlowJob {
  readonly registry: Registry;
  /**
   * Resolves with the handler's signal once `RunJob`'s handler runs.
   */
  readonly started: Promise<AbortSignal>;
  /**
   * Lets the handler return `JobDone`; until then it waits.
   */
  finish(): void;
}

export interface SlowJobFunction {
  (base?: Registry): SlowJob;
}

export const slowJob: SlowJobFunction = (base) => {
  const started = Promise.withResolvers<AbortSignal>();
  const finished = Promise.withResolvers<void>();
  const registry = withJob(async ({ signal, events }) => {
    started.resolve(signal);
    await finished.promise;
    return [events.jobDone?.()];
  }, base);
  return { registry, started: started.promise, finish: () => finished.resolve() };
};

/**
 * The `ports` configuration kernel tests boot with: the in-memory notifier for a registry
 * built on `orderAggregate`, nothing for any other.
 */
export const defaultPorts = (registry: Registry): PortsConfig =>
  registry.aggregates.order?.ports?.notifier === undefined ? {} : { order: { notifier: "memory" } };

/**
 * What `createPorts` builds, chosen synchronously, for kernel tests that build aggregates
 * by hand from a registry whose implementations are all default exports.
 */
export interface ChoosePortsFunction {
  (registry: Registry, config: ResolvedConfig): ModulePorts;
}

export const choosePorts: ChoosePortsFunction = (registry, config) =>
  Object.fromEntries(
    Object.entries(registry.aggregates).map(([aggregate, entry]) => [
      aggregate,
      Object.fromEntries(
        Object.entries(
          selectImplementations({
            owner: { kind: "aggregate", name: aggregate },
            implementations: entry.ports ?? {},
            config: config.ports[aggregate],
          }),
        ).map(([port, module]) => [port, module.default]),
      ),
    ]),
  );

/**
 * Messages sent through the in-memory notifier port, reset by `createKernelHarness`.
 */
export const sentMessages: string[] = [];

/**
 * The `idempotencyKey` of every run of the `placeOrder` handler, reset by `createKernelHarness`.
 */
export const placeOrderKeys: string[] = [];

export interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly fields?: LogFields;
}

export interface RecordingLogger {
  readonly logger: Logger;
  readonly entries: LogEntry[];
}

export interface CreateRecordingLoggerFunction {
  (errorText?: ErrorText): RecordingLogger;
}

/**
 * A logger that keeps every line, for tests that assert on what the kernel reports. Errors are
 * logged as the runtime logs them, with their text unless `errorText` is `"omit"`.
 */
export const createRecordingLogger: CreateRecordingLoggerFunction = (errorText = "include") => {
  const entries: LogEntry[] = [];
  const record =
    (level: LogEntry["level"]) =>
    (message: string, fields?: LogFields): void => {
      called(entries, fields === undefined ? { level, message } : { level, message, fields });
    };
  return {
    logger: guardedLogger(
      {
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
      },
      errorText,
    ),
    entries,
  };
};

export interface KernelHarness {
  readonly storage: Storage;
  readonly config: ResolvedConfig;
  readonly aggregates: AggregatesRuntime;
  readonly clock: FixedClock;
  readonly pipeline: ReturnType<typeof createCommandPipeline>;
  /**
   * What the pipeline reported to `onRejection`, in order.
   */
  readonly rejections: readonly CommandRejection[];
}

export interface CreateKernelHarnessArgs {
  readonly config?: Partial<Omit<Config, "storage">>;
  readonly registry?: Registry;
  /**
   * What the pipeline logs to; silent by default.
   */
  readonly logger?: Logger;
}

export interface CreateKernelHarnessFunction {
  (args?: CreateKernelHarnessArgs): Promise<KernelHarness>;
}

/**
 * Boots the order aggregate on the in-memory adapter with deterministic ids and clock.
 */
export const createKernelHarness: CreateKernelHarnessFunction = async ({
  config: overrides = {},
  registry = orderRegistry,
  logger = silentLogger,
} = {}) => {
  sentMessages.length = 0;
  placeOrderKeys.length = 0;
  const adapter = memory();
  const clock = createFixedClock();
  const storage = withPersonalKeys(await adapter.createStorage(), clock);
  const config = resolveConfig(
    {
      storage: adapter,
      ports: defaultPorts(registry),
      ...overrides,
    },
    [gdpr],
    null,
  );
  const { byAggregate } = await createPorts({
    registry,
    config: config.ports,
    env: {},
    tenant: DEFAULT_TENANT,
    logger: silentLogger,
    clock,
  });
  const aggregates = buildAggregates({ registry, ports: byAggregate, config });
  const loader = createAggregateLoader({
    snapshotStore: storage.snapshotStore,
    storedMarks: aggregates.storedMarks,
    logger,
    strict: true,
  });
  const rejections: CommandRejection[] = [];
  const pipeline = createCommandPipeline({
    tracer: tracer,
    aggregates,
    loader,
    storage,
    config,
    ids: createSequentialIdGenerator(),
    clock,
    logger,
    recordAccess: createAccessLog({
      hook: undefined,
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock,
    }),
    onRejection: (rejection) => rejections.push(rejection),
    marks: marksFingerprint({ aggregates, processes: { all: [], retired: [] } }),
  });
  return { storage, config, aggregates, clock, pipeline, rejections };
};

export interface EventuallyFunction {
  <T>(assertion: () => T | Promise<T>): Promise<T>;
}

/**
 * Retries `assertion` until it passes. For conditions that background work makes true without any
 * time passing on the clock, so they hold within microseconds once the work has run.
 */
export const eventually: EventuallyFunction = (assertion) =>
  vi.waitFor(assertion, { interval: 1, timeout: 5_000 });

export interface DrainedFunction {
  (): Promise<void>;
}

/**
 * Resolves after every microtask queued so far has run, and the I/O callbacks due with them.
 */
export const drained: DrainedFunction = () => new Promise((resolve) => setImmediate(resolve));

export interface AdvanceUntilWaitingFunction {
  (clock: FixedClock, milliseconds: number): Promise<void>;
}

/**
 * Moves the clock forward, then waits until the background loops that were waiting on it are
 * waiting again: whatever the move woke up has run its pass and re-armed.
 */
export const advanceUntilWaiting: AdvanceUntilWaitingFunction = async (clock, milliseconds) => {
  const waiting = clock.pending();
  clock.advance(milliseconds);
  await eventually(() => expect(clock.pending()).toBe(waiting));
};

/**
 * What a process `config` of the order aggregate receives in kernel tests: the order events by
 * qualified name, `events.order.OrderPlaced`.
 */
export interface OrderProcessConfigArgs<Names extends string> {
  readonly events: { readonly order: { readonly [Name in Names]: `order.${Name}` } };
}

export interface BrokenCommit {
  readonly broke: () => boolean;
}

export interface BreakNextCommitFunction {
  (storage: Storage): BrokenCommit;
}

/**
 * Breaks the next commit that goes through `transact`: the work runs, then the transaction fails
 * the way a lost connection or a crash would, so nothing it staged is written.
 */
export const breakNextCommit: BreakNextCommitFunction = (storage) => {
  const transact = storage.transact.bind(storage);
  let broken = false;
  storage.transact = (work) =>
    transact(async (tx) => {
      const result = await work(tx);
      if (!broken) {
        broken = true;
        throw new Error("connection lost");
      }
      return result;
    });
  return { broke: () => broken };
};

// How long a test on database files may take: each write is synced to disk, which on a Windows
// runner's system drive took seconds, waiting on nothing but the disk, for what takes milliseconds
// elsewhere, and several connections or threads at once took up to about 8 s there.
export const ON_DISK_TIMEOUT_MS = 30_000;

/**
 * An access log that records nothing, for tests of what does not look at it.
 */
export const unrecordedAccess: RecordAccess = async () => undefined;

// Generated once, for every test of the process: a key stored by one opens in another.
let testTenantKey: Promise<CryptoKey> | null = null;
const tenantKeyOfTests = (): Promise<CryptoKey> => {
  testTenantKey ??= crypto.subtle.generateKey({ name: TENANT_KEY_ALGORITHM, length: 256 }, false, [
    ...TENANT_KEY_USAGES,
  ]);
  return testTenantKey;
};

/**
 * The id of the tenant key every test wraps persons' keys under.
 */
export const TEST_TENANT_KID = "test-tenant-key";

/**
 * A tenant's keys for tests: one version, generated once per process, which never forgets.
 */
export const testTenantKeys: TenantKeys = {
  tenant: "test",
  store: "test-store",
  current: async () => ({ kid: TEST_TENANT_KID, key: await tenantKeyOfTests() }),
  keyOf: async (kid) => (kid === TEST_TENANT_KID ? tenantKeyOfTests() : null),
  knows: (kid) => kid === TEST_TENANT_KID,
  kids: async () => ({ kid: TEST_TENANT_KID, previous: [], since: new Date(0).toISOString() }),
  forgotten: () => null,
  frozenAt: () => null,
  refresh: async () => null,
  rotate: async () => TEST_TENANT_KID,
  retire: async () => ({ versions: [], files: 0 }),
  claimForgettingRecord: async () => ({ heldUntil: null }),
  settleForgettingRecord: async () => undefined,
  forget: async (forgetting) => forgetting,
  revision: async () => 1,
  freeze: async (at) => at,
  unfreeze: async () => undefined,
  pendingRecipients: () => [],
  addPendingRecipients: async () => undefined,
  removePendingRecipients: async () => undefined,
  releaseFiles: async () => false,
  rewrapUnderMaster: async () => 0,
  underPreviousMaster: () => false,
  status: async () => ({
    tenant: "test",
    forgottenAt: null,
    kid: TEST_TENANT_KID,
    previous: [],
    master: { kid: "test-master", previous: [], pending: 0 },
  }),
  close: () => undefined,
};

/**
 * A master key that wraps nothing: the persons' keys of tests are all under the tenant's.
 */
export const testMaster: Pick<CryptoKeyWrapper, "kid" | "previous" | "unwrap"> = {
  kid: "test-master",
  previous: [],
  unwrap: async () => {
    throw new Error("No key of a test is wrapped under the master key");
  },
};

export interface OpenTestTenantKeysArgs {
  readonly master?: CryptoKeyWrapper;
  readonly store?: TenantKeyStore;
  readonly tenancy?: TenancyStore;
  readonly tenant?: string;
  readonly clock?: Clock;
}

export interface OpenTestTenantKeysFunction {
  (args?: OpenTestTenantKeysArgs): Promise<TenantKeys>;
}

/**
 * A tenant's keys as an app opens them, in stores of its own unless given, under an ephemeral
 * master key unless given.
 */
export const openTestTenantKeys: OpenTestTenantKeysFunction = async ({
  master,
  store = createMemoryTenantKeyStore(),
  tenancy = createMemoryTenancyStore(),
  tenant = "acme",
  clock = createFixedClock(),
} = {}) =>
  openTenantKeys({
    tenant,
    store,
    tenancy,
    master: master ?? (await buildKeyWrapper({ definition: ephemeralMasterKey(), env: {} })),
    clock,
    holdsTenantWrapped: async () => false,
  });

export interface TestWrappingFunction {
  (clock?: Clock): PersonalKeyWrapping;
}

/**
 * The persons' keys of tests, wrapped under the tenant key of tests.
 */
export const testWrapping: TestWrappingFunction = (clock = createFixedClock()) =>
  createPersonalKeyWrapping({ tenantKeys: testTenantKeys, master: testMaster, clock });

export interface KeysOverFunction {
  (keys: PersonalKeyStore, clock?: Clock): PersonalKeys;
}

/**
 * A store's keys as the kernel reads them, wrapped under the tenant key of tests.
 */
export const keysOver: KeysOverFunction = (keys, clock = createFixedClock()) =>
  testWrapping(clock).over(keys);

export interface ReadingAllFunction {
  (eventStore: EventStore): GuardedEventStore;
}

/**
 * The event store with `readReadable` reading every event, as a store no newer code wrote to reads.
 */
export const readingAll: ReadingAllFunction = (eventStore) => ({
  ...eventStore,
  readReadable: async (args) => ({ events: await eventStore.readAll(args) }),
});

export interface WithPersonalKeysFunction {
  (storage: Storage, clock?: Clock): AppStorage;
}

/**
 * The storage with its keys, and those of its transactions, as the kernel reads them; its event
 * store as written, and remembered answers kept in the clear.
 */
export const withPersonalKeys: WithPersonalKeysFunction = (storage, clock = createFixedClock()) => {
  const wrapping = testWrapping(clock);
  return {
    ...storage,
    eventStore: readingAll(storage.eventStore),
    personalKeys: wrapping.over(storage.personalKeys),
    atRest: null,
    transact: (work) =>
      storage.transact((transaction) =>
        work({
          ...transaction,
          eventStore: readingAll(transaction.eventStore),
          personalKeys: wrapping.over(transaction.personalKeys),
        }),
      ),
  };
};

export interface AppKeysArgs {
  readonly adapter: Adapter;
  // Those the app was configured with, the adapter's own without.
  readonly personalData?: Partial<Pick<KeySources, "keyWrapper" | "tenantKeys">>;
}

export interface AppKeysFunction {
  (args: AppKeysArgs): Promise<PersonalKeys>;
}

/**
 * The persons' keys as an app over the adapter opens them, for a test that writes past it what the
 * app is to read as its own.
 */
export const appKeys: AppKeysFunction = async ({ adapter, personalData = {} }) => {
  const { keyWrapper, tenantKeys, ephemeral } = keySourcesOf({
    storage: adapter,
    personalData: { keyWrapper: null, tenantKeys: null, ...personalData },
  });
  const storage = await adapter.createStorage();
  const hierarchy = await openKeyHierarchy({
    storage: adapter,
    master: keyWrapper && (await buildKeyWrapper({ definition: keyWrapper, env: {} })),
    tenantKeys,
    ephemeral,
    opened: storage,
    tenant: DEFAULT_TENANT,
    personal: true,
    env: {},
    clock: createFixedClock(),
  });
  if (hierarchy === null) throw new Error("An app without keys seals nothing");
  return hierarchy.wrapping.over(storage.personalKeys);
};

export interface TestSealer {
  /**
   * A value sealed for no record yet, of a value sealed so too for one under several keys: it opens
   * nowhere until it is written where it is kept.
   */
  seal(args: Omit<SealArgs, "place">): Promise<SealedValue>;
  /**
   * The value as the record that keeps it at `place` holds it, as it is when `seal` did not give it.
   */
  placed<Value>(value: Value, place: SealedPlace): Promise<Value>;
  /**
   * The payload, or a process's lifecycle event's, with each of its values placed.
   */
  keptIn<Payload>(payload: Payload, places: FieldPlaces): Promise<Payload>;
}

export interface CreateTestSealerFunction {
  (): TestSealer;
}

/**
 * Seals values for tests that make them before the record that holds them.
 */
export const createTestSealer: CreateTestSealerFunction = () => {
  const sealed = new Map<string, Omit<SealArgs, "place">>();
  const placed = async <Value>(value: Value, place: SealedPlace): Promise<Value> => {
    const args = isSealed(value) ? sealed.get(value.$personal.iv) : undefined;
    if (args === undefined) return value;
    return (await seal({ ...args, place, value: await placed(args.value, place) })) as Value;
  };
  const keptIn = async <Payload>(payload: Payload, places: FieldPlaces): Promise<Payload> => {
    if (!isRecord(payload)) return payload;
    const kept: Record<string, unknown> = { ...payload };
    for (const [field, value] of Object.entries(payload)) {
      kept[field] =
        field === "state" && !isSealed(value)
          ? await keptIn(value, places)
          : await placed(value, places(field).place);
    }
    return kept as Payload;
  };
  return {
    seal: async (args) => {
      const value = await seal({ ...args, place: ["event", "nowhere"] });
      sealed.set(value.$personal.iv, args);
      return value;
    },
    placed,
    keptIn,
  };
};

export interface PlaceWritesFunction {
  (
    storage: Pick<
      Storage,
      "eventStore" | "scheduler" | "deadLetterStore" | "subscriberFailures" | "idempotencyStore"
    >,
    sealer: TestSealer,
  ): void;
}

/**
 * Has the storage's stores, those of its transactions aside, keep each value `sealer` sealed as
 * sealed for the record a test writes it in, for one that writes a value to several.
 */
export const placeWrites: PlaceWritesFunction = (storage, sealer) => {
  const { eventStore, scheduler, deadLetterStore, subscriberFailures, idempotencyStore } = storage;
  const append = eventStore.append.bind(eventStore);
  eventStore.append = async (args) =>
    append({
      ...args,
      events: await Promise.all(
        args.events.map(async (event) => ({
          ...event,
          payload: await sealer.keptIn(
            event.payload,
            eventPlaces({ storedStream: (type) => type }, event),
          ),
        })),
      ),
    });
  const schedule = scheduler.schedule.bind(scheduler);
  scheduler.schedule = async (args) => {
    const { dedupeKey, command } = args;
    const places = commandPlaces({ ...command, dedupeKey });
    return schedule({
      ...args,
      command: { ...command, payload: await sealer.keptIn(command.payload, places) },
    });
  };
  const add = deadLetterStore.add.bind(deadLetterStore);
  deadLetterStore.add = async (letter) => {
    const { eventId: dedupeKey, eventType: type, aggregateId } = letter;
    const places = letterPlaces(letter);
    return add({
      ...(await sealer.keptIn(letter, places)),
      ...("payload" in letter
        ? {
            payload: await sealer.keptIn(
              letter.payload,
              commandPlaces({ dedupeKey, type, aggregateId }),
            ),
          }
        : {}),
    });
  };
  const record = subscriberFailures.record.bind(subscriberFailures);
  subscriberFailures.record = async (failure) =>
    record(await sealer.keptIn(failure, failurePlaces(failure)));
  const put = idempotencyStore.put.bind(idempotencyStore);
  idempotencyStore.put = async (args) =>
    put({ ...args, answer: await sealer.placed(args.answer, answerPlace(args).place) });
};

export interface SealedToFunction {
  (
    keys: PersonalKeys,
    sealed: unknown,
    from: SealedAt,
    to: Pick<SealedAt, "place">,
  ): Promise<SealedValue>;
}

/**
 * A value one record holds sealed, as another holds it that the app wrote the same value to.
 */
export const sealedTo: SealedToFunction = async (keys, sealed, from, { place }) => {
  if (!isSealed(sealed)) throw new Error("Not a sealed value");
  const key = await keys.opened(sealed.$personal.person, sealed.$personal.key);
  if (key === null) throw new Error("Its key is gone");
  return resealElsewhere({ sealed, from, to: place, open: openSealedWith(keys) });
};

export interface RemoveKeysFunction {
  (keys: PersonalKeyStore, person: string): Promise<boolean>;
}

/**
 * Removes every key the person holds, as forgetting the whole person on another instance would,
 * and reports whether they held any.
 */
export const removeKeys: RemoveKeysFunction = async (keys, person) => {
  const held = await keys.list(person);
  for (const { key } of held) await keys.remove(person, key.fingerprint);
  return held.length > 0;
};

export interface NewStoredKeyFunction {
  (): Promise<StoredPersonalKey>;
}

/**
 * A new key as a store keeps it, wrapped under the tenant key of tests.
 */
export const newStoredKey: NewStoredKeyFunction = async () =>
  (await testWrapping().generate()).stored;

export interface OpenedKeyFunction {
  (stored: StoredPersonalKey): Promise<PersonalKey>;
}

/**
 * A key wrapped under the tenant key of tests, as the kernel seals and opens with it.
 */
export const openedKey: OpenedKeyFunction = async (stored) => ({
  fingerprint: stored.fingerprint,
  cryptoKey: await testWrapping().unwrap(stored),
  retained: false,
});

export interface WithoutLedgerArgs {
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/**
 * Where a test that records no category in a store records the categories a ledger entry names.
 */
export const unrecordedCategories: Pick<PersonalKeyStore, "recordCategories"> = {
  recordCategories: async () => undefined,
};

/**
 * The intentions of an app without a forget ledger: ids and times, nothing recorded.
 */
export const withoutLedger = ({ ids, clock }: WithoutLedgerArgs): ForgetIntentions =>
  createForgetIntentions({
    ledger: null,
    categories: unrecordedCategories,
    ids,
    clock,
    logger: silentLogger,
  });

/**
 * What read models seal with when no person has a key: what a test of read models without
 * personal fields runs on.
 */
export const keylessSealing: SealingSource = {
  keys: {
    heldAllOf: async () => new Map(),
    discarded: () => createDisposableKey(),
    predecessors: async () => [],
    forgettingsOf: async () => new Map(),
    keptAsMuch: async () => () => true,
  },
  indexer: null,
  redactions: async () => [],
};

export interface SealingKeysOfFunction {
  (storage: {
    readonly personalKeys: Pick<PersonalKeys, "heldAllOf" | "discarded" | "predecessors">;
    readonly eventStore: Pick<EventStore, "loadMany">;
  }): SealingKeySource;
}

/**
 * What read models seal with on a storage: its keys and the forgettings its events hold.
 */
export const sealingKeysOf: SealingKeysOfFunction = ({ personalKeys, eventStore }) => ({
  ...sealingKeySource({ keys: personalKeys, eventStore }),
  keptAsMuch: async () => () => true,
});

export interface EachPersonFunction {
  (
    keysOf: (person: string) => readonly CategoryKey[] | Promise<readonly CategoryKey[]>,
    forgettingsOf?: (person: string) => readonly Forgetting[],
  ): SealingKeySource;
}

/**
 * Keys read for several persons at once, from what `keysOf` gives each, and their forgettings from
 * what `forgettingsOf` does, none without it.
 */
export const eachPerson: EachPersonFunction = (keysOf, forgettingsOf = () => []) => ({
  forgettingsOf: async (persons) =>
    new Map(persons.map((person) => [person, forgettingsOf(person)])),
  heldAllOf: async (persons) =>
    new Map(
      await Promise.all(persons.map(async (person) => [person, await keysOf(person)] as const)),
    ),
  discarded: () => createDisposableKey(),
  predecessors: async () => [],
  keptAsMuch: async () => () => true,
});

export interface ReadPartFunction {
  <T>(part: T | UnreadableStatus): T;
}

// A part of the status a test expects read: an unreadable one fails it there.
export const readPart: ReadPartFunction = (part) => {
  if (isUnreadable(part)) {
    throw new Error("expected the part of the status to be read");
  }
  return part;
};

export interface LagInFunction {
  (subscriber: SubscriberLag | UnreadableSubscriberLag | undefined): number | undefined;
}

// A subscriber's lag a test expects read: an unreadable one fails it there.
export const lagIn: LagInFunction = (subscriber) => {
  if (subscriber === undefined) return undefined;
  return readPart<SubscriberLag>(subscriber).lag;
};

// The database's row of the store the ledger keeps its entries in, its mark raised when it has none.
export const landedRowFor = async (
  ledger: Pick<ForgetLedger, "readMark" | "raiseMark">,
): Promise<string> => {
  const row = await landedRowIn(ledger);
  if (row !== null) return row;
  await ledger.raiseMark(FORGET_LEDGER_STORE_MARK, {
    value: 7,
    raisedAt: "2026-01-01T00:00:00.000Z",
  });
  return landedRowOf(7);
};

// What an upcast that checks what it reads takes of a string of two characters or more, throwing on
// any other value, `null` included. None of the values a start tries an upcast with is one, so it
// cannot tell such an upcast does not read `null` and starts it: a redaction meets its events with a
// refusal of its own.
export const checkedString = (value: unknown): string => {
  if (typeof value !== "string" || value.length < 2) throw new TypeError("not a string");
  return value;
};

const ledgers = new WeakMap<Adapter, Adapter>();

// The forget ledger of every app a test starts over one adapter, apart from its database, as a
// deployment keeps one: in memory, the same for every start over that adapter.
export const ledgerFor = (adapter: Adapter): Adapter => {
  const known = ledgers.get(adapter);
  if (known !== undefined) return known;
  const created = memory();
  ledgers.set(adapter, created);
  return created;
};

/**
 * A read of a stream in a transaction, as `racedAdapter` hands it to its race.
 */
export interface RacedRead {
  readonly method: "readOne" | "load";
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventId?: string;
}

export interface Race {
  (read: RacedRead): Promise<void>;
}

export interface RacedAdapterFunction {
  (adapter: Adapter, race: Race): Adapter;
}

/**
 * The adapter, whose every transaction, those of its forgotten storage included, runs `race`
 * before each read of a stream: what the race writes to the store then lands between whatever was
 * read before the transaction and the read, as another instance's commit would.
 */
export const racedAdapter: RacedAdapterFunction = (adapter, race) => {
  const raced = (storage: Storage): Storage => ({
    ...storage,
    forgotten: () => raced(storage.forgotten()),
    transact: (work) =>
      storage.transact((transaction) => {
        const { eventStore } = transaction;
        return work({
          ...transaction,
          eventStore: {
            ...eventStore,
            readOne: async (args) => {
              await race({ method: "readOne", ...args });
              return eventStore.readOne(args);
            },
            load: async (args) => {
              const { aggregateType, aggregateId } = args;
              await race({ method: "load", aggregateType, aggregateId });
              return eventStore.load(args);
            },
          },
        });
      }),
  });
  return { ...adapter, createStorage: async () => raced(await adapter.createStorage()) };
};

/**
 * An order aggregate that retired `OrderNoted`, whose stored sets of marks name the note's person
 * differently: by its `agentId`, or the order itself.
 */
export const retiredNoteRegistry: Registry = stamped({
  aggregates: {
    order: {
      events: { orderPlaced: { evolve: () => ({}) } },
      commands: {},
      retired: { orderNoted: { retired: true } },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const noteSet = (person: string | null) => {
  const marks = { person, fields: ["note"], categories: { note: "default" } };
  return {
    aggregateType: "order",
    type: "OrderNoted",
    fingerprint: marksSetFingerprint(marks),
    marks,
  };
};

/**
 * A retired `OrderNoted` stored naming nobody, its note in the clear: the agent's by the set that
 * names the agent, the order's by the one that names the order.
 */
export const retiredNote: StoredEvent = {
  id: "order-o-1-1",
  aggregateType: "order",
  aggregateId: "o-1",
  version: 1,
  position: 1,
  type: "OrderNoted",
  payload: { agentId: "a-1", note: "call after five" },
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: testMetadata,
  person: null,
};

/**
 * Records both sets of `retiredNote`'s type in `eventStore`, the agent's sealed last, and
 * resolves to the aggregates as a start reads them, then to what moves the authority to the
 * order's set, as a walk of other code that catches up alone does.
 */
export const retiredNoteMarks = async (
  eventStore: EventStore,
  aggregates: AggregatesRuntime,
): Promise<{ readonly started: AggregatesRuntime; readonly moved: () => Promise<void> }> => {
  await eventStore.recordMarks({
    marks: [noteSet("agentId"), noteSet(null)],
    at: "2026-01-01T00:00:00.000Z",
  });
  await eventStore.recordSealed({ sets: [noteSet("agentId")], through: 1 });
  return {
    started: withStoredMarks(aggregates, await eventStore.marksOf()),
    moved: () => eventStore.recordSealed({ sets: [noteSet(null)], through: 2 }),
  };
};

export interface LawSayingFunction {
  (name: string, said: Partial<GdprReading>): Law;
}

// A law for tests under a name of its own: it reads and tells what the GDPR does of what the
// declaration gives it, but for what it is given to say.
export const lawSaying: LawSayingFunction = (name, said) =>
  lawOf(name as "gdpr", { ...gdprReading, ...said });

// A law for tests of an app under two: it requires nothing kept, lets nothing outlive a forgetting
// and gives no objection.
export const keepsNothing: Law = lawSaying("keeps-nothing", {
  keeps: () => ({ obliged: false, request: false, objection: false }),
  objectable: () => false,
  pendsObjection: () => false,
});

export interface AskedUnderFunction {
  (...laws: readonly string[]): PersonalDataExportUnderSeveralLaws;
}

// An export asked under these laws, by name, those Bounda does not admit among them.
export const askedUnder: AskedUnderFunction = (...laws) =>
  ({ laws }) as unknown as PersonalDataExportUnderSeveralLaws;

export interface UnderFunction {
  (module: Omit<PersonalDataModule, "laws">, laws: readonly Law[]): PersonalDataModule;
}

const ONE_KEY: { readonly [Field in LawField]?: string } = {
  special: "condition",
  criminal: "authority",
};

const eachUnder = (declared: object, laws: readonly Law[]): object =>
  Object.fromEntries(
    Object.entries(declared).map(([key, value]) => {
      const field = key as LawField;
      const own = ONE_KEY[field];
      const word = own !== undefined && isRecord(value) ? value[own] : value;
      const rests =
        typeof word === "string" &&
        (NORM_FIELDS.some((norm) => norm === field) ||
          laws.some(({ norms }) => norms[field as keyof typeof norms]?.includes(word)));
      const having = laws.filter(({ fields }) => fields.includes(field));
      return [key, rests ? Object.fromEntries(having.map(({ name }) => [name, value])) : value];
    }),
  );

// A declaration written for one law as an app under these gives it: a word that rests on a rule of
// one law, under two or more, is given to each under its name, as `underAsWritten` has it refused.
export const under: UnderFunction = ({ categories, automatedDecisions, ...module }, laws) => {
  const each = <Declared extends object>(all: Declared): Declared =>
    laws.length === 1 || !isRecord(all)
      ? all
      : (Object.fromEntries(
          Object.entries(all).map(([name, declared]) => [
            name,
            eachUnder(declared as object, laws),
          ]),
        ) as Declared);
  return underAsWritten(
    { ...module, categories: each(categories), automatedDecisions: each(automatedDecisions) },
    laws,
  );
};

// The module as an app under these laws would export it, in their order, those Bounda does not
// admit brought beside it.
export const underAsWritten: UnderFunction = (module, laws) => {
  const declared = {
    ...module,
    laws: laws.map(({ name }) => name),
  } as unknown as PersonalDataModule;
  bringLaws(declared, laws);
  return declared;
};

// The retention of an app that forgot nobody by it.
export const NEVER_DUE: RetentionDueFunction = async () => false;
