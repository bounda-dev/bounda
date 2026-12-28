import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { DEFAULT_FORGET_LEDGER_TIMEOUT_MS } from "../../config/defaults.ts";
import type { ForgetLedgerConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConfigurationError,
  ForgetLedgerUnavailableError,
  ForgetLedgerUnreconciledError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type {
  PersonalDataForgottenEvent,
  PersonalDataForgottenPayload,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { PERSONAL_DATA_ACCESSED } from "./access.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { HOLD_MS } from "./hold.ts";
import { landedRowIn } from "./landing.ts";
import { FORGET_LEDGER_SUBSCRIBER } from "./ledger-outbox.ts";
import {
  FORGET_LEDGER_ATTEMPTS,
  FORGET_LEDGER_CURSOR,
  FORGET_LEDGER_GRACE_MS,
  FORGET_LEDGER_HELD_UNTIL,
  FORGET_LEDGER_LANDED,
  FORGET_LEDGER_RESTORED,
} from "./reconciliation.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ name: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { name: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ name: command.payload.name })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {
    customers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          name: f.string().notPersonal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: StoredEvent<"CustomerRegistered", { name: string | null }>;
              table: Table<CustomerRow>;
            }) => {
              await table.upsert({ customerId: event.aggregateId, name: event.payload.name ?? "" });
            },
          },
        },
        bounda: {
          personalDataForgotten: {
            project: async ({
              event,
              table,
            }: {
              event: PersonalDataForgottenEvent;
              table: Table<CustomerRow>;
            }) => {
              await table.delete({ customerId: event.payload.personId });
            },
          },
        },
      },
      queries: {
        getCustomer: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<CustomerRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: CustomerRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

interface CustomerRow {
  readonly customerId: string;
  readonly name: string;
}

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const recording = () => {
  const logs: [string, string, unknown][] = [];
  const logger: Logger = {
    ...silentLogger,
    info: (message, fields) => logs.push(["info", message, fields]),
    warn: (message, fields) => logs.push(["warn", message, fields]),
    error: (message, fields) => logs.push(["error", message, fields]),
  };
  return { logs, logger };
};

interface StartArgs {
  readonly storage: Adapter;
  readonly forgetLedger: ForgetLedgerSource;
  readonly options?: Omit<ForgetLedgerConfig, "store">;
  readonly now?: Date;
  readonly logger?: Logger;
}

let starts = 0;

const start = async ({
  storage,
  forgetLedger,
  options = {},
  now = START,
  logger = silentLogger,
}: StartArgs) => {
  starts += 1;
  const clock = createFixedClock(now);
  const app = await createApp({
    registry,
    config: {
      storage,
      runtime: { personalData: { forgetLedger: { store: forgetLedger, ...options } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger,
  });
  stops.push(() => app.stop());
  const register = async (customerId: string): Promise<void> => {
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId, name: `name of ${customerId}` });
    await app.runUntilIdle();
  };
  const customer = (customerId: string): Promise<unknown> =>
    (app.queries as unknown as Record<string, (args: unknown) => Promise<unknown>>).getCustomer?.({
      customerId,
    }) ?? Promise.resolve(undefined);
  const forgotten = async (): Promise<readonly (readonly [string, string])[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => {
        const { personId, reason } = event.payload as PersonalDataForgottenPayload;
        return [personId, reason] as const;
      });
  return { app, clock, register, forgotten, customer };
};

const entry = (
  personId: string,
  eventId: string,
  at: Date,
  categories: readonly string[] | null = null,
): ForgetLedgerEntry => ({
  personId,
  categories,
  eventId,
  forgottenAt: at.toISOString(),
  reason: "requested",
});

// A forgetting the store lost, old enough at `START` for a reconciliation to commit it again.
const LOST = new Date(START.getTime() - FORGET_LEDGER_GRACE_MS - 60_000);

const opened = async (ledgerAdapter: Adapter): Promise<ForgetLedger> =>
  ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });

describe("the stores a forget ledger was kept in before", () => {
  it("are reconciled at the start when the configuration names them alone, beside the ledger memory() brings, and the restore they tell is counted", async () => {
    const storage = memory();
    const { register, app: first } = await start({ storage, forgetLedger: memory() });
    await register("c-1");
    await register("c-2");
    await first.stop();
    const former = memory();
    await (await opened(former)).append([entry("c-1", "lost-c-1", LOST)]);
    const clock = createFixedClock(START);
    const { logs, logger } = recording();
    const app = await createApp({
      registry,
      config: { storage, runtime: { personalData: { formerForgetLedgers: [former] } } },
      ids: createSequentialIdGenerator({ prefix: "formers-alone-" }),
      clock,
      logger,
    });
    stops.push(() => app.stop());
    const forgettings = (await app.events.read({ limit: 1000 })).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    expect(forgettings.map(({ id, aggregateId }) => [aggregateId, id])).toEqual([
      ["c-1", "lost-c-1"],
    ]);
    expect((await app.status()).restoresFound).toBe(1);
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
  });

  it("fail the start while one cannot be opened, and are tried again at the reconciliation after one that could not read them", async () => {
    const storage = memory();
    let reachable = false;
    let down = false;
    const former = defineForgetLedger(async ({ tenant }) => {
      if (!reachable) throw new Error("the former store is unreachable");
      const inner = await memory().createForgetLedger({ tenant });
      const failing = () => Promise.reject(new Error("the former store is down"));
      return {
        ...inner,
        read: (args) => (down ? failing() : inner.read(args)),
        readLanded: (args) =>
          down ? failing() : (inner.readLanded?.(args) ?? Promise.resolve([])),
      };
    });
    const config = {
      storage,
      runtime: {
        personalData: {
          forgetLedger: { store: memory(), reconcileEvery: "1m" as const },
          formerForgetLedgers: [former],
        },
      },
    };
    await expect(
      createApp({ registry, config, clock: createFixedClock(START) }),
    ).rejects.toMatchObject({ name: "ForgetLedgerUnreconciledError" });
    reachable = true;
    const clock = createFixedClock(START);
    const { logs, logger } = recording();
    const app = await createApp({ registry, config, clock, logger });
    stops.push(() => app.stop());
    expect((await app.status()).forgetLedger).toMatchObject({ reconciled: true });
    down = true;
    clock.advance(60_000);
    await app.runUntilIdle();
    expect((await app.status()).forgetLedger).toMatchObject({ reconciled: false });
    expect(
      logs.some(
        ([level, message]) =>
          level === "error" && message.startsWith("forget ledger could not be reconciled"),
      ),
    ).toBe(true);
    down = false;
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect((await app.status()).forgetLedger).toMatchObject({ reconciled: true });
  });
});

// Turns of the event loop, for what a fixed clock's timer set off to settle.
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("the former stores an app reads", () => {
  it("are opened once each with the ledger's keepFor, their store marked, the ledger in force named again read only as the ledger, and closed when the app stops", async () => {
    const storage = memory();
    const now = memory();
    const before = memory();
    const created: (number | undefined)[] = [];
    let closed = 0;
    const former = defineForgetLedger(async (args) => {
      created.push(args.keepForMs);
      const ledger = await before.createForgetLedger(args);
      return {
        ...ledger,
        close: async () => {
          closed += 1;
        },
      };
    });
    let readAgain = 0;
    const again = defineForgetLedger(async ({ tenant }) => {
      const ledger = await now.createForgetLedger({ tenant });
      const readLanded = ledger.readLanded as NonNullable<ForgetLedger["readLanded"]>;
      return {
        ...ledger,
        readLanded: async (args) => {
          readAgain += 1;
          return readLanded.call(ledger, args);
        },
      };
    });
    const app = await createApp({
      registry,
      config: {
        storage,
        runtime: {
          personalData: {
            forgetLedger: { store: now, keepFor: "30d" },
            formerForgetLedgers: [former, again],
          },
        },
      },
      clock: createFixedClock(START),
    });
    expect(created).toEqual([30 * 24 * 60 * 60_000]);
    expect(readAgain).toBe(0);
    expect(await landedRowIn(await opened(before))).not.toBeNull();
    await app.stop();
    expect(closed).toBe(1);
  });

  it("are pruned past keepFor in the periodic reconciliation, as the database applied them, each prune recorded as a former store's", async () => {
    const storage = memory();
    const before = memory();
    const { register, app: first } = await start({
      storage,
      forgetLedger: before,
      options: { keepFor: "1d" },
    });
    await register("c-1");
    await register("c-2");
    await first.forget("c-1");
    await first.stop();
    const left = await opened(before);
    expect((await left.read({ limit: 10 })).length).toBeGreaterThan(0);
    // c-2's forgetting, its commit never heard of, landed below where the database read the store:
    // no reconciliation reads it, the database lacks it, and c-2's key is what it would take.
    const lost: ForgetLedgerEntry = {
      ...entry("c-2", "lost-c-2", new Date(START.getTime() + 60_000)),
      committed: false,
    };
    await left.append([lost]);
    const landed = (await left.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    const row = await landedRowIn(left);
    await (await storage.createStorage()).checkpointStore.set(row as string, landed + 1);
    const clock = createFixedClock(START);
    const { logs, logger } = recording();
    const app = await createApp({
      registry,
      config: {
        storage,
        runtime: {
          personalData: {
            forgetLedger: { store: memory(), keepFor: "1d" },
            formerForgetLedgers: [before],
          },
        },
      },
      clock,
      logger,
    });
    stops.push(() => app.stop());
    clock.advance(2 * 24 * 60 * 60_000);
    await app.runUntilIdle();
    // What the database holds goes; what it lacks and something applies stays.
    expect(await (await opened(before)).read({ limit: 10 })).toEqual([lost]);
    expect(
      logs
        .filter(([, message]) => message === PERSONAL_DATA_ACCESSED)
        .map(([, , fields]) => fields as PersonalDataAccess)
        .filter(({ operation }) => operation === "pruneForgetLedger")
        .map(({ outcome, detail }) => [outcome, detail]),
    ).toEqual([
      ["ok", { before: lost.forgottenAt, entries: expect.any(Number), named: false, former: true }],
    ]);
  });

  it("are closed when a start fails for one that cannot be opened", async () => {
    let closed = 0;
    const reachable = defineForgetLedger(async ({ tenant }) => ({
      ...(await memory().createForgetLedger({ tenant })),
      close: async () => {
        closed += 1;
      },
    }));
    const unreachable = defineForgetLedger(async () => {
      throw new Error("the former store is unreachable");
    });
    await expect(
      createApp({
        registry,
        config: {
          storage: memory(),
          runtime: {
            personalData: {
              forgetLedger: { store: memory() },
              formerForgetLedgers: [reachable, unreachable],
            },
          },
        },
        clock: createFixedClock(START),
      }),
    ).rejects.toMatchObject({ name: "ForgetLedgerUnreconciledError" });
    expect(closed).toBe(1);
  });

  it("are given up on after the ledger's timeout, which fails the start", async ({ signal }) => {
    const hanging = defineForgetLedger(async ({ tenant }) => ({
      ...(await memory().createForgetLedger({ tenant })),
      readLanded: () => new Promise(() => undefined),
    }));
    const clock = createFixedClock(START);
    const { logs, logger } = recording();
    let settled = false;
    const starting = createApp({
      registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: {
            forgetLedger: { store: memory(), timeout: "1s" },
            formerForgetLedgers: [hanging],
          },
        },
      },
      clock,
      logger,
    }).finally(() => {
      settled = true;
    });
    void starting.catch(() => undefined);
    // However slowly the start reaches each call, a second of then gives it up.
    while (!settled && !signal.aborted) {
      await turns();
      clock.advance(1_000);
      await turns();
    }
    await expect(starting).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNRECONCILED",
      cause: { code: "FORGET_LEDGER_TIMEOUT", timeoutMs: 1_000 },
    });
    expect(
      logs.some(
        ([level, message]) =>
          level === "error" && message.startsWith("forget ledger could not be reconciled"),
      ),
    ).toBe(true);
  });

  it("named alone, by an app that declares no personal data, are waited for as long as a ledger's default timeout, fail its start as a ledger in force does, and are reconciled before anything is applied by hand", async ({
    signal,
  }) => {
    // Nothing marked, no category: the one kind of app that may name former stores alone.
    const plain = { aggregates: {}, readModels: {} } as Registry;
    let reading = false;
    const hanging = defineForgetLedger(async ({ tenant }) => ({
      ...(await memory().createForgetLedger({ tenant })),
      readLanded: () => {
        reading = true;
        return new Promise(() => undefined);
      },
    }));
    const clock = createFixedClock(START);
    let settled = false;
    const starting = createApp({
      registry: plain,
      config: { storage: memory(), runtime: { personalData: { formerForgetLedgers: [hanging] } } },
      clock,
    }).finally(() => {
      settled = true;
    });
    void starting.catch(() => undefined);
    while (!reading && !signal.aborted) await turns();
    clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS - 1);
    await turns();
    expect(settled).toBe(false);
    // However slowly the start reaches the former store's call, its timeout gives it up.
    while (!settled && !signal.aborted) {
      await turns();
      clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS / 10);
      await turns();
    }
    await expect(starting).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNRECONCILED",
      cause: { code: "FORGET_LEDGER_TIMEOUT", timeoutMs: DEFAULT_FORGET_LEDGER_TIMEOUT_MS },
    });

    const unreachable = defineForgetLedger(async () => {
      throw new Error("the former store is unreachable");
    });
    await expect(
      createApp({
        registry: plain,
        config: {
          storage: memory(),
          runtime: { personalData: { formerForgetLedgers: [unreachable] } },
        },
        clock: createFixedClock(START),
      }),
    ).rejects.toMatchObject({ code: "FORGET_LEDGER_UNRECONCILED" });

    const reachable = await createApp({
      registry: plain,
      config: { storage: memory(), runtime: { personalData: { formerForgetLedgers: [memory()] } } },
      clock: createFixedClock(START),
    });
    stops.push(() => reachable.stop());
    expect(await reachable.applyAgain([])).toEqual([]);
    expect((await reachable.status()).forgetLedger).toMatchObject({ reconciled: true });
  });

  it("refuse to start, with a configuration error, a ledger in force or a former one that declares how late its reads show a write", async () => {
    const kept = memory();
    // Declared at runtime, as a ledger of your own written before Bounda refused it in its types.
    const lagging = defineForgetLedger(async ({ tenant }) => ({
      ...(await kept.createForgetLedger({ tenant })),
      ...({ visibilityDelayMs: 60_000 } as object),
    }));
    for (const personalData of [
      { forgetLedger: { store: lagging } },
      { forgetLedger: { store: memory() }, formerForgetLedgers: [lagging] },
    ]) {
      const starting = createApp({
        registry,
        config: { storage: memory(), runtime: { personalData } },
        clock: createFixedClock(START),
      });
      await expect(starting).rejects.toBeInstanceOf(ConfigurationError);
      await expect(starting).rejects.toThrow(/declares visibilityDelayMs/);
    }
  });

  it("refuse to start, with a configuration error, a ledger in force or a former one without readLanded", async () => {
    const kept = memory();
    // Read by time, as a ledger of your own written before Bounda required readLanded.
    const byTime = defineForgetLedger(async ({ tenant }) => {
      const { readLanded: _, ...ledger } = await kept.createForgetLedger({ tenant });
      return ledger as ForgetLedger;
    });
    for (const personalData of [
      { forgetLedger: { store: byTime } },
      { forgetLedger: { store: memory() }, formerForgetLedgers: [byTime] },
    ]) {
      const starting = createApp({
        registry,
        config: { storage: memory(), runtime: { personalData } },
        clock: createFixedClock(START),
      });
      await expect(starting).rejects.toBeInstanceOf(ConfigurationError);
      await expect(starting).rejects.toThrow(/has no readLanded/);
    }
  });
});

describe("the forget ledger", () => {
  it("receives every forgetting the store holds, those from before it was configured included", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const first = await createApp({
      registry,
      config: { storage },
      clock: createFixedClock(new Date(START.getTime() - 60_000)),
    });
    await first.forget("c-0");
    await first.stop();
    const { app } = await start({ storage, forgetLedger: ledgerAdapter });
    await app.forget("c-1");
    await app.runUntilIdle();
    const events = (await app.events.read({ limit: 100 })).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toEqual(
      events.map((event) => ({
        ...entry(event.aggregateId, event.id, new Date(event.timestamp)),
        fingerprints: [],
        outcome: { forgotten: ["default"], retained: [] },
        // The intention kept where the database stood: c-0's forgetting before it.
        ...(event.aggregateId === "c-1" ? { reached: { position: 1, generation: 1 } } : {}),
      })),
    );
    expect(events.map((event) => event.aggregateId)).toEqual(["c-0", "c-1"]);
  });

  it("commits again at start, under its own id, time and reason, a forgetting the ledger names that the store does not hold", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: before, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await register("c-2");
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    await before.stop();
    const { logs, logger } = recording();
    const { app, forgotten, customer } = await start({
      storage,
      forgetLedger: ledgerAdapter,
      logger,
    });
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    expect(await customer("c-1")).toBeNull();
    expect(await customer("c-2")).toEqual({ customerId: "c-2", name: "name of c-2" });
    expect(logs).toContainEqual([
      "info",
      "personal data forgotten",
      expect.objectContaining({ personId: "c-1", reason: "requested", destroyedKeys: 1 }),
    ]);
    const exported = await app.exportPersonalData("c-1");
    expect(exported.events.map(({ type, data }) => [type, data])).toEqual([
      ["CustomerRegistered", { name: null }],
      ["PersonalDataForgotten", {}],
    ]);
    expect((await app.exportPersonalData("c-2")).events[0]?.data).toEqual({ name: "name of c-2" });
    expect(logs).toContainEqual([
      "warn",
      "committed again forgettings the database did not hold",
      { forgotten: 1, intentions: 0 },
    ]);
    // The pass recorded once, with what it applied of each kind, naming no one.
    expect(
      logs
        .filter(([, message]) => message === PERSONAL_DATA_ACCESSED)
        .map(([, , fields]) => fields)
        .filter((fields) => (fields as PersonalDataAccess).operation === "reconciliation"),
    ).toEqual([
      expect.objectContaining({
        operation: "reconciliation",
        actor: null,
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: { forgettings: 1, restrictions: 0, redactions: 0, disclosures: 0, intended: 0 },
      }),
    ]);
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    await app.runUntilIdle();
    const restored = (await app.events.read({ limit: 100 })).at(-1);
    expect(restored).toMatchObject({
      id: "lost-forget",
      timestamp: LOST.toISOString(),
      payload: { reason: "requested", fingerprints: [expect.any(String)] },
    });
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toEqual([
      entry("c-1", "lost-forget", LOST),
    ]);
  });

  it("forgets nobody on a normal start, nor a person given a key again after the forgetting the store holds", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await first.forget("c-1");
    await register("c-1");
    await first.runUntilIdle();
    await (
      first.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
    ).registerCustomer?.({ customerId: "c-2", name: "name of c-2" });
    await first.stop();
    const { logs, logger } = recording();
    const { app, forgotten, customer } = await start({
      storage,
      forgetLedger: ledgerAdapter,
      logger,
    });
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    // A start that forgot nobody leaves the read models to the background.
    expect(await customer("c-2")).toBeNull();
    expect(logs.map(([, message]) => message)).not.toContain(
      "committed again forgettings the database did not hold",
    );
    expect((await app.exportPersonalData("c-1")).events.at(-1)?.data).toEqual({
      name: "name of c-1",
    });
  });

  it("only moves the cursor past a person who holds no key", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const later = new Date(START.getTime() + 60_000);
    await (await opened(ledgerAdapter)).append([entry("c-9", "lost-forget", later)]);
    const { app, forgotten } = await start({ storage, forgetLedger: ledgerAdapter });
    expect(await forgotten()).toEqual([]);
    const written = await storage.createStorage();
    expect(await written.checkpointStore.get(FORGET_LEDGER_CURSOR)).toBe(later.getTime());
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
  });

  it("reads the ledger from where the last write the database read landed, whatever the time of what landed since", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await register("c-2");
    await first.stop();
    const ledger = await opened(ledgerAdapter);
    await ledger.append([entry("c-1", "read-before", new Date(START.getTime() + 60_000))]);
    const [read] = (await ledger.readLanded?.({ limit: 10 })) ?? [];
    const written = await storage.createStorage();
    // The store's row, its mark raised by the first start.
    const row = (await landedRowIn(ledger)) ?? "";
    await written.checkpointStore.set(row, (read?.landed ?? 0) + 1);
    // Far older than the cursor's time, landed after it.
    await ledger.append([entry("c-2", "landed-late", new Date(START.getTime() - 86_400_000))]);
    const reads: (number | undefined)[] = [];
    const watched = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          reads.push(args.after?.landed);
          return inner.readLanded(args);
        },
      };
    });
    const { forgotten } = await start({ storage, forgetLedger: watched });
    // For the categories its unread entries name, to reconcile, and again from the start, as the
    // entry it applied tells a restore.
    const from = (read?.landed ?? 0) + 1;
    expect(reads).toEqual([from, from, undefined]);
    expect((await forgotten()).map(([personId]) => personId)).toEqual(["c-2", "c-1"]);
    const late = (await ledger.readLanded?.({ limit: 10 }))?.at(-1);
    expect(await written.checkpointStore.get(row)).toBe(late?.landed);
    expect(await written.checkpointStore.get(FORGET_LEDGER_LANDED)).toBe(late?.landed);
  });

  it("forgets a person once when two apps start on the same store together", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    await first.stop();
    const [one] = await Promise.all([
      start({ storage, forgetLedger: ledgerAdapter }),
      start({ storage, forgetLedger: ledgerAdapter }),
    ]);
    expect(await one.forgotten()).toEqual([["c-1", "requested"]]);
  });

  it("says so when a round cannot read the ledger, and reconciles in the worker once its hold ends", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await first.stop();
    let failures = 0;
    const flaky = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("ledger is down");
          }
          return inner.readLanded(args);
        },
      };
    });
    const { logs, logger } = recording();
    const options = { reconcileEvery: "1m" } as const;
    const { app, clock, forgotten } = await start({
      storage,
      forgetLedger: flaky,
      logger,
      options,
    });
    // As if the database had been restored, while the app runs, to before c-1 was forgotten.
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    failures = 2;
    clock.advance(60_000);
    const failedAt = clock.now().getTime();
    await app.runUntilIdle();
    expect(await forgotten()).toEqual([]);
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: false } });
    expect(logs).toContainEqual([
      "error",
      "forget ledger could not be reconciled; persons a restored backup brought back are not forgotten yet",
      expect.objectContaining({ errorName: "Error" }),
    ]);
    expect(await app.nextDueAt()).toEqual(new Date(failedAt + HOLD_MS));
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    expect(clock.now().getTime()).toBe(failedAt);
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect(await forgotten()).toEqual([]);
    expect(await app.nextDueAt()).toEqual(new Date(failedAt + 3 * HOLD_MS));
    clock.advance(2 * HOLD_MS);
    expect(await app.runUntilIdle({ maxPasses: 1 })).toMatchObject({ idle: false });
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    expect(await app.nextDueAt()).toBeNull();
  });

  it("holds the reconciliation beside the cursor, so another instance waits for it, until one succeeds", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await first.stop();
    let down = false;
    let reads = 0;
    const flaky = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          reads += 1;
          if (down) throw new Error("ledger is down");
          return inner.readLanded(args);
        },
      };
    });
    const written = await storage.createStorage();
    const stored = async () => [
      await written.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL),
      await written.checkpointStore.get(FORGET_LEDGER_ATTEMPTS),
    ];
    const options = { reconcileEvery: "1m" } as const;
    const one = await start({ storage, forgetLedger: flaky, options });
    const other = await start({ storage, forgetLedger: flaky, options });
    // As if the database had been restored, while the apps run, to before c-1 was forgotten.
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    down = true;
    const failedAt = START.getTime() + 60_000;
    one.clock.set(new Date(failedAt));
    await one.app.runUntilIdle();
    expect(await stored()).toEqual([failedAt + HOLD_MS, 1]);
    // Failing in the same round, as an application by hand reconciles first, the other instance
    // waits for that hold instead of adding to it.
    other.clock.set(new Date(failedAt + 10_000));
    await expect(other.app.applyAgain([])).rejects.toThrow(ForgetLedgerUnavailableError);
    expect(await stored()).toEqual([failedAt + HOLD_MS, 1]);
    expect(await other.app.nextDueAt()).toEqual(new Date(failedAt + HOLD_MS));
    one.clock.advance(HOLD_MS);
    await one.app.runUntilIdle();
    const heldUntil = failedAt + 3 * HOLD_MS;
    expect(await stored()).toEqual([heldUntil, 2]);
    other.clock.set(new Date(failedAt + HOLD_MS));
    const readsBefore = reads;
    await other.app.runUntilIdle();
    expect(reads).toBe(readsBefore);
    expect(await stored()).toEqual([heldUntil, 2]);
    expect(await other.app.nextDueAt()).toEqual(new Date(heldUntil));
    down = false;
    one.clock.set(new Date(heldUntil));
    expect(await one.app.runUntilIdle({ maxPasses: 1 })).toMatchObject({ idle: false });
    expect(await one.forgotten()).toEqual([["c-1", "requested"]]);
    expect(await stored()).toEqual([0, 0]);
    expect(await one.app.nextDueAt()).toBeNull();
    other.clock.set(new Date(heldUntil));
    await other.app.runUntilIdle();
    expect(await other.app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    expect(await other.forgotten()).toEqual([["c-1", "requested"]]);
  });

  it("reconciles at every start, which fails while the ledger cannot be read, backing off from the failures before it", async () => {
    const storage = memory();
    const broken = defineForgetLedger(async () => ({
      append: async () => undefined,
      read: async () => [],
      readLanded: async () => {
        throw new Error("ledger is down");
      },
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    }));
    const written = await storage.createStorage();
    const stored = async () => [
      await written.checkpointStore.get(FORGET_LEDGER_HELD_UNTIL),
      await written.checkpointStore.get(FORGET_LEDGER_ATTEMPTS),
    ];
    await expect(start({ storage, forgetLedger: broken })).rejects.toThrow(
      ForgetLedgerUnreconciledError,
    );
    expect(await stored()).toEqual([START.getTime() + HOLD_MS, 1]);
    const restartedAt = new Date(START.getTime() + HOLD_MS + 1_000);
    await expect(start({ storage, forgetLedger: broken, now: restartedAt })).rejects.toThrow(
      ForgetLedgerUnreconciledError,
    );
    expect(await stored()).toEqual([restartedAt.getTime() + 2 * HOLD_MS, 2]);
    // A start within that hold reconciles all the same, and adds no failure to it.
    await expect(start({ storage, forgetLedger: broken, now: restartedAt })).rejects.toThrow(
      ForgetLedgerUnreconciledError,
    );
    expect(await stored()).toEqual([restartedAt.getTime() + 2 * HOLD_MS, 2]);
  });

  it("fails the start once a call to the ledger has not answered within the default timeout, and starts once it answers", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await first.stop();
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          await answered;
          return inner.readLanded(args);
        },
      };
    });
    const { logs, logger } = recording();
    const clock = createFixedClock(START);
    let settled = false;
    const starting = createApp({
      registry,
      config: { storage, runtime: { personalData: { forgetLedger: { store: slow } } } },
      ids: createSequentialIdGenerator({ prefix: "slow" }),
      clock,
      logger,
    }).finally(() => {
      settled = true;
    });
    void starting.catch(() => undefined);
    // The start arms its timer once it reaches the ledger, which the test cannot see.
    while (!settled) {
      clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(starting).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNRECONCILED",
      cause: {
        code: "FORGET_LEDGER_TIMEOUT",
        operation: "readLanded",
        timeoutMs: DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
      },
    });
    expect(logs).toContainEqual([
      "error",
      "forget ledger could not be reconciled; persons a restored backup brought back are not forgotten yet",
      expect.objectContaining({
        errorName: "ForgetLedgerTimeoutError",
        errorCode: "FORGET_LEDGER_TIMEOUT",
      }),
    ]);
    answer();
    const { app, forgotten } = await start({ storage, forgetLedger: slow });
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
  });

  it("waits for a reconciliation that takes longer than the timeout, each call to the ledger within it", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    for (const person of ["c-1", "c-2", "c-3"]) await register(person);
    await first.stop();
    await (await opened(ledgerAdapter)).append(
      ["c-1", "c-2", "c-3"].map((person) => entry(person, `lost-${person}`, LOST)),
    );
    const clock = createFixedClock(START);
    let reconciling = false;
    // Each forgetting the reconciliation commits again takes most of the timeout.
    const slow: Adapter = {
      ...storage,
      createStorage: async () => {
        const opened = await storage.createStorage();
        return {
          ...opened,
          transact: async (work) => {
            if (reconciling) {
              clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS / 2);
              await new Promise((resolve) => setTimeout(resolve, 1));
            }
            return opened.transact(work);
          },
        };
      },
    };
    const watching = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: (entries) => inner.append(entries),
        read: (args) => inner.read(args),
        readLanded: (args) => {
          reconciling = true;
          return inner.readLanded(args);
        },
      };
    });
    const { logs, logger } = recording();
    const app = await createApp({
      registry,
      config: { storage: slow, runtime: { personalData: { forgetLedger: { store: watching } } } },
      clock,
      logger,
    });
    stops.push(() => app.stop());
    expect(clock.now().getTime()).toBeGreaterThan(
      START.getTime() + DEFAULT_FORGET_LEDGER_TIMEOUT_MS,
    );
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    const events = await app.events.read({ limit: 100 });
    expect(events.filter((event) => event.type === "PersonalDataForgotten")).toHaveLength(3);
  });

  it("forgets nobody whose intention the ledger refused, and copies from the stream a commit it did not take", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    // The intention of the first forgetting; then the copy of the second's commit, that copy again
    // before the next pass, and the stream's first copy.
    let intentions = 1;
    let refusals = 3;
    const refusing = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async (entries) => {
          const intended = entries.every(({ committed }) => committed === false);
          if (intended ? intentions > 0 : refusals > 0) {
            if (intended) intentions -= 1;
            else refusals -= 1;
            throw new Error("ledger is down");
          }
          await inner.append(entries);
        },
      };
    });
    const { logs, logger } = recording();
    const { app, clock, forgotten } = await start({ storage, forgetLedger: refusing, logger });
    await expect(app.forget("c-1")).rejects.toThrow(ForgetLedgerUnavailableError);
    expect(await forgotten()).toEqual([]);
    expect(intentions).toBe(0);
    await app.forget("c-1");
    expect(refusals).toBe(2);
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    expect(logs).toContainEqual([
      "warn",
      "forget ledger did not take a commit; it is appended again",
      expect.objectContaining({ errorName: "Error" }),
    ]);
    await app.runUntilIdle({ maxPasses: 1 });
    expect(refusals).toBe(0);
    // Its intention alone, until the stream copies its commit.
    expect(
      (await (await opened(ledgerAdapter)).read({ limit: 10 })).map(({ personId, committed }) => [
        personId,
        committed,
      ]),
    ).toEqual([["c-1", false]]);
    const lag = await app.getLag();
    expect(
      lag.subscribers.find(({ subscriber }) => subscriber === FORGET_LEDGER_SUBSCRIBER),
    ).toMatchObject({ lag: 1 });
    clock.advance(60_000);
    await app.runUntilIdle();
    expect(
      (await (await opened(ledgerAdapter)).read({ limit: 10 })).map(({ personId, committed }) => [
        personId,
        committed !== false,
      ]),
    ).toEqual([["c-1", true]]);
  });

  it("records a forgetting in the ledger before it commits, and the stream copies it once", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await app.forget("c-1");
    const [forgetting] = (await app.events.read({ limit: 100 })).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    const appended = [
      {
        ...entry("c-1", forgetting?.id ?? "", START),
        fingerprints: [expect.any(String)],
        outcome: { forgotten: ["default"], retained: [] },
        reached: { position: 1, generation: 1 },
      },
    ];
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toEqual(appended);
    await app.runUntilIdle();
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toEqual(appended);
  });

  it("keeps the categories a forgetting asked for, and forgets those again on a restore", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: before, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await before.forget("c-1", { categories: ["default"] });
    const [forgetting] = (await before.events.read({ limit: 100 })).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toEqual([
      {
        ...entry("c-1", forgetting?.id ?? "", START, ["default"]),
        fingerprints: [expect.any(String)],
        outcome: { forgotten: ["default"], retained: [] },
        reached: { position: 1, generation: 1 },
      },
    ]);
    await register("c-2");
    await (await opened(ledgerAdapter)).append([entry("c-2", "lost-forget", LOST, ["default"])]);
    await before.stop();
    const { app, forgotten, customer } = await start({ storage, forgetLedger: ledgerAdapter });
    expect(await forgotten()).toEqual([
      ["c-1", "requested"],
      ["c-2", "requested"],
    ]);
    expect(await customer("c-2")).toBeNull();
    const restored = (await app.events.read({ limit: 100 })).at(-1);
    expect(restored).toMatchObject({
      id: "lost-forget",
      payload: { whole: false, categories: ["default"] },
    });
  });

  it("appends the forgettings of forgetAgain as they commit, and the record of applying one from elsewhere, made now", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app, register, forgotten } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await register("c-2");
    await app.forgetAgain([{ personId: "c-1" }]);
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    expect(
      (await (await opened(ledgerAdapter)).read({ limit: 10 })).map(({ personId }) => personId),
    ).toEqual(["c-1"]);
    const elsewhere = entry("c-2", "from-elsewhere", LOST);
    await app.forgetAgain([elsewhere]);
    const held = await (await opened(ledgerAdapter)).read({ limit: 10 });
    // The stream's copy, under its own id and time.
    expect(held).toContainEqual({
      ...elsewhere,
      fingerprints: expect.any(Array),
      outcome: { forgotten: ["default"], retained: [] },
    });
    // The record of its application, now, where the database stood then.
    expect(held).toContainEqual({
      ...elsewhere,
      eventId: expect.any(String),
      forgottenAt: START.toISOString(),
      reached: { position: 3, generation: 1 },
      appliedAgain: {
        eventId: elsewhere.eventId,
        forgottenAt: elsewhere.forgottenAt,
        committed: true,
      },
    });
    expect(await forgotten()).toEqual([
      ["c-1", "requested"],
      ["c-2", "requested"],
    ]);
  });

  it("records what the retention forgets before it commits, and the stream copies it", async () => {
    const ledgerAdapter = memory();
    const appends: string[] = [];
    const watching = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async (entries) => {
          appends.push(...entries.map(({ personId }) => personId));
          await inner.append(entries);
        },
      };
    });
    const clock = createFixedClock(START);
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        runtime: { personalData: { retention: "1h", forgetLedger: { store: watching } } },
      },
      clock,
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "c-1", name: "Ada" });
    await app.runUntilIdle();
    clock.advance(3_600_000);
    await app.runUntilIdle();
    expect(
      (await app.events.read({ limit: 100 })).filter(
        (event) => event.type === "PersonalDataForgotten",
      ),
    ).toHaveLength(1);
    // Once as the forgetting's intention, once as its commit, once more from the stream.
    expect(appends).toEqual(["c-1", "c-1", "c-1"]);
  });

  it("asks the ledger again for the next forgetting while a call given up for its timeout still hangs, and forgets nobody it does not take", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    let appends = 0;
    const hanging = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: () => {
          appends += 1;
          return new Promise<void>(() => undefined);
        },
      };
    });
    const { app, clock, forgotten } = await start({ storage, forgetLedger: hanging });
    for (const person of ["c-1", "c-2"]) {
      let refused: unknown;
      const forgetting = app.forget(person).catch((error: unknown) => {
        refused = error;
      });
      // The append arms its timer once it is called, which the test cannot see.
      while (refused === undefined) {
        clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await forgetting;
      expect(refused).toBeInstanceOf(ForgetLedgerUnavailableError);
      expect(refused).toMatchObject({
        cause: { code: "FORGET_LEDGER_TIMEOUT", operation: "append" },
      });
    }
    expect(appends).toBe(2);
    expect(await forgotten()).toEqual([]);
  });

  it("reconciles again every reconcileEvery while the app runs, one instance a period", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    let reads = 0;
    const counting = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          reads += 1;
          return inner.readLanded(args);
        },
      };
    });
    const options = { reconcileEvery: "1m" } as const;
    // Each start reads the ledger twice: for the categories its unread entries name, and to
    // reconcile.
    const one = await start({ storage, forgetLedger: counting, options });
    const other = await start({ storage, forgetLedger: counting, options });
    await one.register("c-1");
    expect(reads).toBe(4);
    // As if the database had been restored, while the app runs, to before c-1 was forgotten.
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    expect(await one.app.nextDueAt()).toBeNull();
    one.clock.advance(59_999);
    other.clock.advance(59_999);
    await one.app.runUntilIdle();
    expect(reads).toBe(4);
    one.clock.advance(1);
    other.clock.advance(1);
    await one.app.runUntilIdle();
    // Once more from the start, as the entry it applied tells a restore.
    expect(reads).toBe(6);
    // The forgetting the ledger held is a restore the other instance learns of: it reads the
    // ledger at once too.
    await other.app.runUntilIdle();
    expect(reads).toBe(7);
    expect(await one.forgotten()).toEqual([["c-1", "requested"]]);
    // Settled by the pass that delivered it: the read is served.
    expect(await one.customer("c-1")).toBeNull();
    other.clock.advance(60_000);
    await other.app.runUntilIdle();
    await one.app.runUntilIdle();
    expect(reads).toBe(8);
  });

  it("waits for another instance's failure before its periodic reconciliation", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    let failures = 0;
    let reads = 0;
    const flaky = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          reads += 1;
          if (failures > 0) {
            failures -= 1;
            throw new Error("ledger is down");
          }
          return inner.readLanded(args);
        },
      };
    });
    const options = { reconcileEvery: "1m" } as const;
    // Each start reads the ledger twice, as above.
    const one = await start({ storage, forgetLedger: flaky, options });
    const other = await start({ storage, forgetLedger: flaky, options });
    // The other instance's reconciliation fails, as an application by hand reconciles first.
    other.clock.set(new Date(START.getTime() + 60_000 - HOLD_MS / 2));
    failures = 1;
    await expect(other.app.applyAgain([])).rejects.toThrow(ForgetLedgerUnavailableError);
    expect(reads).toBe(5);
    one.clock.advance(60_000);
    await one.app.runUntilIdle();
    expect(reads).toBe(5);
    one.clock.advance(HOLD_MS / 2);
    await one.app.runUntilIdle();
    expect(reads).toBe(6);
    expect(await other.app.getLag()).toMatchObject({ forgetLedger: { reconciled: false } });
  });

  it("prunes the entries older than keepFor with the periodic reconciliation", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    await (await opened(ledgerAdapter)).append([
      entry("c-old", "old", new Date(START.getTime() - 3_600_000)),
      entry("c-new", "new", new Date(START.getTime() - 3_600_000 + 60_000)),
    ]);
    const { app, clock } = await start({
      storage,
      forgetLedger: ledgerAdapter,
      options: { reconcileEvery: "1m", keepFor: "1h" },
    });
    expect((await (await opened(ledgerAdapter)).read({ limit: 10 })).length).toBe(2);
    clock.advance(60_000);
    await app.runUntilIdle();
    expect(
      (await (await opened(ledgerAdapter)).read({ limit: 10 })).map(({ eventId }) => eventId),
    ).toEqual(["new"]);
    const created: (number | undefined)[][] = [];
    const pruneless = defineForgetLedger(async ({ keepForMs, reconcileEveryMs }) => {
      created.push([keepForMs, reconcileEveryMs]);
      const { prune: _, ...inner } = await opened(ledgerAdapter);
      return inner;
    });
    const { logs, logger } = recording();
    const { app: kept, clock: keptClock } = await start({
      storage: memory(),
      forgetLedger: pruneless,
      options: { reconcileEvery: "1m", keepFor: "1h" },
      logger,
    });
    expect(created).toEqual([[3_600_000, 60_000]]);
    keptClock.advance(60_000);
    expect(await kept.runUntilIdle()).toMatchObject({ idle: true });
    expect(logs.filter(([level]) => level === "error")).toEqual([]);
  });

  it("logs a prune that fails and goes on", async () => {
    const ledgerAdapter = memory();
    const failing = defineForgetLedger(async () => ({
      ...(await opened(ledgerAdapter)),
      prune: async () => {
        throw new Error("ledger is read-only");
      },
    }));
    const { logs, logger } = recording();
    const { app, clock } = await start({
      storage: memory(),
      forgetLedger: failing,
      options: { reconcileEvery: "1m", keepFor: "1h" },
      logger,
    });
    clock.advance(60_000);
    await app.runUntilIdle();
    expect(logs).toContainEqual([
      "error",
      "forget ledger could not be pruned",
      expect.objectContaining({ errorName: "Error" }),
    ]);
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
  });

  it("does not start until it has read the ledger, and fails when it cannot", async ({
    signal,
  }) => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { app: first, register } = await start({ storage, forgetLedger: ledgerAdapter });
    await register("c-1");
    await first.stop();
    await (await opened(ledgerAdapter)).append([entry("c-1", "lost-forget", LOST)]);
    const down = new Error("ledger is down");
    let closed = 0;
    const broken = defineForgetLedger(async () => ({
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
      append: async () => {},
      read: async () => [],
      readLanded: async () => {
        throw down;
      },
      close: async () => {
        closed += 1;
      },
    }));
    const failing = start({ storage, forgetLedger: broken });
    await expect(failing).rejects.toThrow(ForgetLedgerUnreconciledError);
    await expect(failing).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNRECONCILED",
      cause: down,
    });
    expect(closed).toBe(1);
    // No restore found: the next start reconciles as any other, a young entry given its grace.
    expect(await (await storage.createStorage()).checkpointStore.get(FORGET_LEDGER_RESTORED)).toBe(
      0,
    );
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let reading = false;
    const slow = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        append: (entries) => inner.append(entries),
        readMark: (name) => inner.readMark(name),
        raiseMark: (name, mark) => inner.raiseMark(name, mark),
        clear: () => inner.clear(),
        fence: inner.fence,
        read: (args) => inner.read(args),
        readLanded: async (args) => {
          reading = true;
          await answered;
          return inner.readLanded(args);
        },
      };
    });
    const clock = createFixedClock(START);
    let settled = false;
    const starting = createApp({
      registry,
      config: {
        storage,
        runtime: {
          personalData: { forgetLedger: { store: slow, timeout: "1m" } },
        },
      },
      clock,
    }).finally(() => {
      settled = true;
    });
    void starting.catch(() => undefined);
    // Waits past the default timeout, then gives the read up at its own.
    while (!reading && !signal.aborted) await turns();
    for (let round = 0; round < 5; round += 1) {
      clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(settled).toBe(false);
    while (!settled && !signal.aborted) {
      clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await expect(starting).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNRECONCILED",
      cause: { code: "FORGET_LEDGER_TIMEOUT", operation: "readLanded", timeoutMs: 60_000 },
    });
    answer();
    const app = await createApp({
      registry,
      config: {
        storage,
        runtime: { personalData: { forgetLedger: { store: slow } } },
      },
      clock,
    });
    stops.push(() => app.stop());
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
    const events = await app.events.read({ limit: 100 });
    expect(events.filter((event) => event.type === "PersonalDataForgotten")).toHaveLength(1);
  });

  it("closes the ledger when the app stops", async () => {
    let closed = 0;
    const ledgerAdapter = memory();
    const closing = defineForgetLedger(async () => ({
      ...(await opened(ledgerAdapter)),
      close: async () => {
        closed += 1;
      },
    }));
    const { app } = await start({ storage: memory(), forgetLedger: closing });
    await app.stop();
    expect(closed).toBe(1);
  });

  it("closes the ledger when the start fails after opening it", async () => {
    let closed = 0;
    const ledgerAdapter = memory();
    const closing = defineForgetLedger(async () => ({
      ...(await opened(ledgerAdapter)),
      close: async () => {
        closed += 1;
      },
    }));
    const broken: Adapter = {
      ...memory(),
      createReadModel: async () => {
        throw new Error("read model database is down");
      },
    };
    await expect(
      createApp({
        registry,
        config: {
          storage: memory(),
          readModels: { customers: broken },
          runtime: { personalData: { forgetLedger: { store: closing } } },
        },
      }),
    ).rejects.toThrow("read model database is down");
    expect(closed).toBe(1);
  });

  it("names no ledger in the lag of an app that declares no personal data, and the one a test app keeps for an app that does", async () => {
    const { app: plain } = await createTestApp({ registry: { aggregates: {}, readModels: {} } });
    stops.push(() => plain.stop());
    expect(await plain.getLag()).toMatchObject({ forgetLedger: null });
    const { app } = await createTestApp({ registry });
    stops.push(() => app.stop());
    expect(await app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
  });
});

// The memory adapter whose storage transactions fail while `failing` says so, as a process that
// stops between the intention and the commit leaves the store.
const crashing = (storage: Adapter) => {
  const state = { failing: false };
  const adapter: Adapter = {
    ...storage,
    createStorage: async () => {
      const opened = await storage.createStorage();
      return {
        ...opened,
        transact: async (work) => {
          if (state.failing) throw new Error("the process stopped");
          return opened.transact(work);
        },
      };
    },
  };
  return { adapter, state };
};

describe("the intention a forgetting records first", () => {
  it("is committed by the next start when the process stops before the commit, under its id, time and reason", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { adapter, state } = crashing(storage);
    const { app, register } = await start({ storage: adapter, forgetLedger: ledgerAdapter });
    await register("c-1");
    state.failing = true;
    await expect(app.forget("c-1")).rejects.toThrow("the process stopped");
    const [intention] = await (await opened(ledgerAdapter)).read({ limit: 10 });
    expect(intention).toEqual({
      personId: "c-1",
      categories: null,
      eventId: expect.any(String),
      forgottenAt: START.toISOString(),
      reason: "requested",
      fingerprints: [expect.any(String)],
      committed: false,
      reached: { position: 1, generation: 1 },
    });
    expect(await app.exportPersonalData("c-1")).toMatchObject({
      events: [{ data: { name: "name of c-1" } }],
    });
    await app.stop();
    state.failing = false;
    const later = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const { app: next, customer } = await start({
      storage,
      forgetLedger: ledgerAdapter,
      now: later,
    });
    const forgetting = (await next.events.read({ limit: 100 })).at(-1);
    expect(forgetting).toMatchObject({
      id: intention?.eventId,
      timestamp: START.toISOString(),
      payload: { personId: "c-1", reason: "requested", fingerprints: intention?.fingerprints },
    });
    expect(await customer("c-1")).toBeNull();
  });

  it("waits for its grace before a reconciliation commits it, and is due once that ends", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { adapter, state } = crashing(storage);
    const { app, register } = await start({ storage: adapter, forgetLedger: ledgerAdapter });
    await register("c-1");
    state.failing = true;
    await expect(app.forget("c-1")).rejects.toThrow("the process stopped");
    await app.stop();
    state.failing = false;
    const {
      app: next,
      clock,
      forgotten,
    } = await start({
      storage,
      forgetLedger: ledgerAdapter,
    });
    expect(await forgotten()).toEqual([]);
    expect(await next.nextDueAt()).toEqual(new Date(START.getTime() + FORGET_LEDGER_GRACE_MS));
    clock.advance(FORGET_LEDGER_GRACE_MS);
    await next.runUntilIdle();
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    expect(await next.nextDueAt()).toBeNull();
  });

  it("leaves a key given to the person after it, when its commit never happened", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const { adapter, state } = crashing(storage);
    const { app } = await start({ storage: adapter, forgetLedger: ledgerAdapter });
    state.failing = true;
    await expect(app.forget("c-1")).rejects.toThrow("the process stopped");
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toMatchObject([
      { personId: "c-1", fingerprints: [] },
    ]);
    state.failing = false;
    await app.stop();
    const later = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS);
    const { register } = await start({ storage, forgetLedger: ledgerAdapter, now: later });
    await register("c-1");
    const { forgotten, customer } = await start({
      storage,
      forgetLedger: ledgerAdapter,
      now: later,
    });
    expect(await forgotten()).toEqual([]);
    expect(await customer("c-1")).toEqual({ customerId: "c-1", name: "name of c-1" });
  });

  it("forgets nobody while the ledger does not take it, so calling again is safe", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    let down = true;
    const flaky = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async (entries) => {
          if (down) throw new Error("ledger is down");
          await inner.append(entries);
        },
      };
    });
    const { logs, logger } = recording();
    const { app, register, forgotten, customer } = await start({
      storage,
      forgetLedger: flaky,
      logger,
    });
    await register("c-1");
    const refused = app.forget("c-1");
    await expect(refused).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    await expect(refused).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNAVAILABLE",
      cause: new Error("ledger is down"),
    });
    expect(await forgotten()).toEqual([]);
    expect(await customer("c-1")).toEqual({ customerId: "c-1", name: "name of c-1" });
    expect(await app.forgetAgain([{ personId: "c-1" }]).catch((error: unknown) => error)).toEqual(
      expect.any(ForgetLedgerUnavailableError),
    );
    expect(await forgotten()).toEqual([]);
    down = false;
    await app.forget("c-1");
    expect(await forgotten()).toEqual([["c-1", "requested"]]);
    // Rejected once its intention was due in the ledger: failed, as it may have been taken there.
    expect(
      logs
        .filter(([, message]) => message === PERSONAL_DATA_ACCESSED)
        .map(([, , fields]) => fields as PersonalDataAccess)
        .map(({ operation, outcome, errorCode, personCount, detail }) => ({
          operation,
          outcome,
          errorCode,
          personCount,
          eventId: detail === null ? null : "eventId" in detail ? detail.eventId : detail,
        })),
    ).toEqual([
      {
        operation: "forget",
        outcome: "failed",
        errorCode: "FORGET_LEDGER_UNAVAILABLE",
        personCount: 0,
        eventId: null,
      },
      {
        operation: "forgetAgain",
        outcome: "failed",
        errorCode: "FORGET_LEDGER_UNAVAILABLE",
        personCount: 0,
        eventId: { entries: 1, forgotten: 0 },
      },
      {
        operation: "forget",
        outcome: "ok",
        errorCode: null,
        personCount: 1,
        eventId: expect.any(String),
      },
    ]);
    expect(await (await opened(ledgerAdapter)).read({ limit: 10 })).toHaveLength(1);
  });

  it("forgets nobody once the ledger has not taken it within its timeout", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const hanging = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: () => new Promise<void>(() => undefined),
      };
    });
    const { app, clock, register, forgotten } = await start({
      storage,
      forgetLedger: hanging,
      options: { timeout: "2s" },
    });
    await register("c-1");
    let outcome: unknown;
    const forgetting = app.forget("c-1").then(
      () => "forgotten",
      (error: unknown) => error,
    );
    void forgetting.then((settled) => {
      outcome = settled;
    });
    while (outcome === undefined) {
      clock.advance(1_000);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(outcome).toBeInstanceOf(ForgetLedgerUnavailableError);
    expect(outcome).toMatchObject({
      cause: { code: "FORGET_LEDGER_TIMEOUT", operation: "append", timeoutMs: 2_000 },
    });
    expect(await forgotten()).toEqual([]);
  });

  it("keeps a person past the retention while the ledger does not take it", async () => {
    let down = true;
    const ledgerAdapter = memory();
    const flaky = defineForgetLedger(async () => {
      const inner = await opened(ledgerAdapter);
      return {
        read: (args) => inner.read(args),
        readLanded: (args) => inner.readLanded(args),
        readMark: async () => [],
        raiseMark: async () => undefined,
        clear: async () => true,
        fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
        append: async (entries) => {
          if (down) throw new Error("ledger is down");
          await inner.append(entries);
        },
      };
    });
    const clock = createFixedClock(START);
    const { logs, logger } = recording();
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        runtime: {
          personalData: { retention: "1h", forgetLedger: { store: flaky } },
        },
      },
      clock,
      logger,
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "c-1", name: "Ada" });
    await app.runUntilIdle();
    clock.advance(3_600_000);
    await app.runUntilIdle();
    const forgettings = async () =>
      (await app.events.read({ limit: 100 })).filter(
        (event) => event.type === "PersonalDataForgotten",
      );
    expect(await forgettings()).toEqual([]);
    expect(logs).toContainEqual([
      "error",
      "personal data past the retention could not be forgotten",
      expect.objectContaining({ personId: "c-1", errorCode: "FORGET_LEDGER_UNAVAILABLE" }),
    ]);
    down = false;
    clock.advance(HOLD_MS);
    await app.runUntilIdle();
    expect((await forgettings()).map((event) => event.payload)).toMatchObject([
      { personId: "c-1", reason: "retention" },
    ]);
  });

  it("commits again a forgetting the retention made by the retention the database accepted then, whatever the app declares since", async () => {
    const forgottenWith = async (retention?: "1h" | "2h") => {
      const storage = memory();
      const ledgerAdapter = memory();
      const config = (kept?: "1h" | "2h") => ({
        storage,
        runtime: {
          personalData: {
            ...(kept === undefined ? {} : { retention: kept }),
            forgetLedger: { store: ledgerAdapter },
          },
        },
      });
      const clock = createFixedClock(START);
      const first = await createApp({ registry, config: config("1h"), clock });
      const commands = first.commands as unknown as Record<
        string,
        (payload: { customerId: string; name: string }) => Promise<unknown>
      >;
      await commands.registerCustomer?.({ customerId: "c-1", name: "Ada" });
      await commands.registerCustomer?.({ customerId: "c-2", name: "Bob" });
      await first.runUntilIdle();
      await first.stop();
      const retained = (person: string): ForgetLedgerEntry => ({
        ...entry(person, `retained-${person}`, new Date(START.getTime() + 80 * 60_000)),
        reason: "retention",
      });
      await (await opened(ledgerAdapter)).append([retained("c-1"), retained("c-2")]);
      clock.advance(90 * 60_000);
      const later = await createApp({ registry, config: config(retention), clock });
      stops.push(() => later.stop());
      return (await later.events.read({ limit: 100 }))
        .filter((event) => event.type === "PersonalDataForgotten")
        .map((event) => [event.id, (event.payload as PersonalDataForgottenPayload).reason]);
    };
    const both = [
      ["retained-c-1", "retention"],
      ["retained-c-2", "retention"],
    ];
    expect(await forgottenWith("1h")).toEqual(both);
    expect(await forgottenWith("2h")).toEqual(both);
    expect(await forgottenWith()).toEqual(both);
  });

  it("leaves to the retention's own sweep, by all the activity the database holds, a person idle past it only since a forgetting it made", async () => {
    const MINUTE = 60_000;
    const minutes = (after: number) => new Date(START.getTime() + after * MINUTE);
    const forgottenAfter = async (made: Date, returns: readonly number[]) => {
      const storage = memory();
      const ledgerAdapter = memory();
      const config = {
        storage,
        runtime: {
          personalData: { retention: "1h" as const, forgetLedger: { store: ledgerAdapter } },
        },
      };
      const clock = createFixedClock(START);
      const first = await createApp({ registry, config, clock });
      const commands = first.commands as unknown as Record<
        string,
        (payload: { customerId: string; name: string }) => Promise<unknown>
      >;
      for (const after of [0, ...returns]) {
        clock.set(minutes(after));
        await commands.registerCustomer?.({ customerId: "c-1", name: "Ada" });
        await first.runUntilIdle();
      }
      await first.stop();
      await (await opened(ledgerAdapter)).append([
        { ...entry("c-1", "retained", made), reason: "retention" },
      ]);
      const forgettings = async (app: typeof first) =>
        (await app.events.read({ limit: 100 }))
          .filter((event) => event.type === "PersonalDataForgotten")
          .map((event) => [
            event.id === "retained" ? "entry" : "sweep",
            (event.payload as PersonalDataForgottenPayload).reason,
          ]);
      clock.set(minutes(90));
      const later = await createApp({ registry, config, clock });
      stops.push(() => later.stop());
      const started = await forgettings(later);
      await later.runUntilIdle();
      return [started, await forgettings(later)];
    };
    const swept = [["sweep", "retention"]];
    const applied = [["entry", "retention"]];
    // Made once the person was an hour idle.
    expect(await forgottenAfter(minutes(70), [])).toEqual([applied, applied]);
    // Made before they were, as by a database that lacks activity this one holds.
    expect(await forgottenAfter(minutes(50), [])).toEqual([[], swept]);
    // Active again since, and idle too short a time for the sweep.
    expect(await forgottenAfter(minutes(70), [80])).toEqual([[], []]);
    // Active before it was made, and past the hour today.
    expect(await forgottenAfter(minutes(70), [25])).toEqual([[], swept]);
    // Made by a clock ahead of this one, before the person is due here.
    expect(await forgottenAfter(minutes(150), [40])).toEqual([[], []]);
  });
});

describe("forgetAgain", () => {
  it("forgets again whom an entry names unless the store holds its forgetting or they hold no key", async () => {
    const storage = memory();
    const { logs, logger } = recording();
    const { app, register, forgotten } = await start({
      storage,
      forgetLedger: memory(),
      logger,
    });
    await register("c-1");
    await register("c-2");
    await register("c-3");
    const [held] = (await app.events.read({ limit: 100 })).filter(
      (event) => event.aggregateId === "c-3",
    );
    await app.forget("c-4");
    const forgetting = (await app.events.read({ limit: 100 })).at(-1);
    expect(
      await app.forgetAgain([
        { personId: "c-1" },
        { personId: "c-2", eventId: "not-held" },
        { personId: "c-4", eventId: forgetting?.id as string },
        { personId: "c-5" },
        { personId: "c-1" },
      ]),
    ).toEqual(["c-1", "c-2"]);
    expect(held).toBeDefined();
    expect(logs.filter(([, message]) => message === "personal data forgotten")).toHaveLength(3);
    expect(await forgotten()).toEqual([
      ["c-4", "requested"],
      ["c-1", "requested"],
      ["c-2", "requested"],
    ]);
  });

  it("names who forgets them again, in the event's metadata and the log, and refuses an actor as would", async () => {
    const { logs, logger } = recording();
    const { app, register } = await start({ storage: memory(), forgetLedger: memory(), logger });
    await register("c-1");
    await expect(app.forgetAgain([{ personId: "c-1" }], { actor: "" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await app.forgetAgain([{ personId: "c-1" }], { actor: "operator-1" })).toEqual(["c-1"]);
    const forgetting = (await app.events.read({ limit: 100 })).at(-1);
    expect(forgetting).toMatchObject({
      type: "PersonalDataForgotten",
      metadata: { actor: "operator-1" },
    });
    expect(logs).toContainEqual([
      "info",
      "personal data forgotten",
      expect.objectContaining({ personId: "c-1", reason: "requested", actor: "operator-1" }),
    ]);
  });

  it("rejects an entry without a person's id before forgetting anyone", async () => {
    const { app, register, forgotten } = await start({ storage: memory(), forgetLedger: memory() });
    await register("c-1");
    const refused = app.forgetAgain([{ personId: "c-1" }, { personId: "" }]);
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(refused).rejects.toThrow("forgetAgain needs the id of the person");
    expect(await forgotten()).toEqual([]);
  });
});
