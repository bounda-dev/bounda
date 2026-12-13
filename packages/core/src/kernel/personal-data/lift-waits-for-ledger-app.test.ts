import { afterEach, describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { DEFAULT_FORGET_LEDGER_TIMEOUT_MS, DEFAULT_POLICIES } from "../../config/defaults.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import { PROCESSING_RESTRICTION_LIFTED_EVENT } from "../../modules/bounda-events.ts";
import { createApp } from "../app.ts";
import { createRecordingLogger, orderRegistry } from "../test-support.ts";
import { createEphemeralKeys } from "./ephemeral-keys.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { LIFT_RESTRICTION_COMMAND } from "./restriction.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const HOUR = 3_600_000;
// Past the longest wait between two attempts of the default retry.
const PAST_A_RETRY = DEFAULT_POLICIES.retry.maxDelayMs + 1;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

// A store of the forget ledger that, down, refuses every call, or holds each past the ledger's
// timeout, which gives it up first; and that refuses the reads of the persons named in `refused`.
const flaky = (clock: FixedClock) => {
  const store = memory();
  let state: "up" | "down" | "hanging" = "up";
  const refused = new Set<string>();
  let reads = 0;
  const failing = <T>(work: () => Promise<T>): Promise<T> => {
    if (state === "up") return work();
    if (state === "down") return Promise.reject(new Error("the store is down"));
    return new Promise<T>((_, reject) => {
      setTimeout(() => {
        clock.advance(DEFAULT_FORGET_LEDGER_TIMEOUT_MS);
        reject(new Error("the store is down"));
      }, 0);
    });
  };
  const source = defineForgetLedger(async ({ tenant }) => {
    const inner = await store.createForgetLedger({ tenant });
    return {
      ...inner,
      append: (entries, options) => failing(() => inner.append(entries, options)),
      read: (args) => {
        reads += 1;
        if (args.personId !== undefined && refused.has(args.personId)) {
          return Promise.reject(new Error(`an entry of ${args.personId} cannot be read`));
        }
        return failing(() => inner.read(args));
      },
      readLanded: (args) => failing(() => inner.readLanded(args)),
    };
  });
  return {
    source,
    refused,
    goDown: () => {
      state = "down";
    },
    hang: () => {
      state = "hanging";
    },
    comeBack: () => {
      state = "up";
    },
    reads: () => reads,
  };
};

// Each person restricted, the lift of the restriction announced an hour ahead, and an order
// archived for the same time.
const setUp = async (failing: "former" | "in force", persons: readonly string[] = ["c-1"]) => {
  const { adapter } = createNodeSqliteAdapter();
  const clock = createFixedClock(START);
  const inForce = flaky(clock);
  const former = flaky(clock);
  const keys = createEphemeralKeys();
  const { logger, entries } = createRecordingLogger("omit");
  const app = await createApp({
    registry: orderRegistry,
    config: {
      storage: adapter,
      runtime: {
        personalData: {
          keyWrapper: keys.keyWrapper,
          tenantKeys: keys.tenantKeys,
          forgetLedger: { store: inForce.source },
          formerForgetLedgers: [former.source],
        },
      },
      ports: { order: { notifier: "silent" } },
    },
    env: {},
    ids: createSequentialIdGenerator(),
    clock,
    logger,
  });
  stops.push(() => app.stop());
  for (const person of persons) {
    await app.restrict(person, { ground: "accuracy-contested" });
    await app.unrestrict(person, { ground: "accuracy-contested", notice: "1h" });
  }
  await app.commands.archiveOrder?.({ orderId: "o-9" }, { delay: "1h" });
  await app.runUntilIdle();
  const storage = await adapter.createStorage();
  const lifts = async () =>
    (await storage.scheduler.list()).filter(
      ({ command }) => command.type === LIFT_RESTRICTION_COMMAND,
    );
  const restrictions = async (person = "c-1") =>
    (await storage.persons.restrictions(person)).map(({ ground }) => ground);
  const lifted = async () =>
    (await storage.eventStore.load({ aggregateType: "bounda", aggregateId: "c-1" })).events.filter(
      ({ type }) => type === PROCESSING_RESTRICTION_LIFTED_EVENT,
    );
  const archived = async () =>
    (await storage.eventStore.load({ aggregateType: "order", aggregateId: "o-9" })).events.map(
      ({ type }) => type,
    );
  const store = failing === "former" ? former : inForce;
  return { app, clock, store, entries, lifts, restrictions, lifted, archived };
};

// The lifts come due, then every attempt the default retry allows, and one more.
const outlastRetries = async ({
  app,
  clock,
}: Pick<Awaited<ReturnType<typeof setUp>>, "app" | "clock">) => {
  clock.advance(HOUR);
  await app.runUntilIdle();
  for (let round = 0; round < DEFAULT_POLICIES.retry.maxAttempts; round += 1) {
    clock.advance(PAST_A_RETRY);
    await app.runUntilIdle();
  }
};

describe("a lift come due while the forget ledger does not answer", () => {
  it.each(["former", "in force"] as const)(
    "waits for the %s store past every attempt, spending none, and lifts once it answers",
    async (failing) => {
      const set = await setUp(failing);
      const { app, clock, store, entries, lifts, restrictions, lifted } = set;
      store.goDown();
      await outlastRetries(set);

      expect(await lifts()).toEqual([expect.objectContaining({ attempts: 0 })]);
      expect(await restrictions()).toEqual(["accuracy-contested"]);
      expect(await lifted()).toEqual([]);
      expect(entries).toContainEqual({
        level: "warn",
        message: "an announced restriction lift waits for the forget ledger to answer",
        fields: expect.objectContaining({
          personId: "c-1",
          errorName: "ForgetLedgerUnavailableError",
        }),
      });
      expect((await app.status()).forgetLedger).toMatchObject({
        held: { attempts: expect.any(Number) },
      });
      expect(entries).not.toContainEqual(
        expect.objectContaining({
          message: "an announced restriction lift could not run; lift it with unrestrict",
        }),
      );

      store.comeBack();
      clock.advance(PAST_A_RETRY);
      await app.runUntilIdle();
      expect(await lifts()).toEqual([]);
      expect(await restrictions()).toEqual([]);
      expect(await lifted()).toHaveLength(1);
    },
  );

  it("runs another person's command come due meanwhile", async () => {
    const set = await setUp("former");
    set.store.goDown();
    await outlastRetries(set);

    expect(await set.lifts()).toHaveLength(1);
    expect(await set.archived()).toEqual(["OrderArchived"]);
  });

  it("lifts the other persons of a pass when the reads of one are refused", async () => {
    const persons = ["c-1", "c-2", "c-3"];
    const set = await setUp("former", persons);
    set.store.refused.add("c-1");
    await outlastRetries(set);

    expect(
      (await set.lifts()).map(({ command, attempts }) => [command.aggregateId, attempts]),
    ).toEqual([["c-1", 0]]);
    expect(await Promise.all(persons.map((person) => set.restrictions(person)))).toEqual([
      ["accuracy-contested"],
      [],
      [],
    ]);
  });

  it("reads the stores once a pass for every lift waiting, so the rest of the pass runs though they hang", async () => {
    const persons = ["c-1", "c-2", "c-3", "c-4", "c-5"];
    const { app, clock, store, lifts, archived } = await setUp("former", persons);
    store.hang();
    clock.advance(HOUR);
    const reads = store.reads();
    await app.runUntilIdle({ maxPasses: 1 });

    expect(store.reads() - reads).toBe(1);
    expect(await archived()).toEqual(["OrderArchived"]);
    expect(
      (await lifts()).map(({ attempts, executeAt }) => [
        attempts,
        Date.parse(executeAt) > clock.now().getTime(),
      ]),
    ).toEqual(persons.map(() => [0, true]));
    expect(await app.runUntilIdle({ maxPasses: 10 })).toMatchObject({ idle: true });
  });
});
