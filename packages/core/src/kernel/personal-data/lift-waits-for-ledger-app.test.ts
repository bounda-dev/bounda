import { afterEach, describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { DEFAULT_POLICIES } from "../../config/defaults.ts";
import { createFixedClock } from "../../contracts/clock.ts";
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

// A store of the forget ledger that answers nothing while it is down.
const flaky = () => {
  const store = memory();
  let down = false;
  const failing = async <T>(work: () => Promise<T>): Promise<T> => {
    if (down) throw new Error("the store is down");
    return work();
  };
  const source = defineForgetLedger(async ({ tenant }) => {
    const inner = await store.createForgetLedger({ tenant });
    return {
      ...inner,
      append: (entries, options) => failing(() => inner.append(entries, options)),
      read: (args) => failing(() => inner.read(args)),
      readLanded: (args) => failing(() => inner.readLanded(args)),
    };
  });
  return {
    source,
    goDown: () => {
      down = true;
    },
    comeBack: () => {
      down = false;
    },
  };
};

// c-1 restricted, the lift of the restriction announced an hour ahead, and an order archived for
// the same time, with the forget ledger's stores as they are once both come due.
const setUp = async (failing: "former" | "in force") => {
  const { adapter } = createNodeSqliteAdapter();
  const inForce = flaky();
  const former = flaky();
  const keys = createEphemeralKeys();
  const clock = createFixedClock(START);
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
  await app.restrict("c-1", { ground: "accuracy-contested" });
  await app.unrestrict("c-1", { ground: "accuracy-contested", notice: "1h" });
  await app.commands.archiveOrder?.({ orderId: "o-9" }, { delay: "1h" });
  await app.runUntilIdle();
  const storage = await adapter.createStorage();
  const store = failing === "former" ? former : inForce;
  store.goDown();
  clock.advance(HOUR);
  await app.runUntilIdle();
  // Every attempt the default retry allows, and one more.
  for (let round = 0; round < DEFAULT_POLICIES.retry.maxAttempts; round += 1) {
    clock.advance(PAST_A_RETRY);
    await app.runUntilIdle();
  }
  const lift = async () =>
    (await storage.scheduler.list()).find(
      ({ command }) => command.type === LIFT_RESTRICTION_COMMAND,
    );
  const restrictions = async () =>
    (await storage.persons.restrictions("c-1")).map(({ ground }) => ground);
  const lifted = async () =>
    (await storage.eventStore.load({ aggregateType: "bounda", aggregateId: "c-1" })).events.filter(
      ({ type }) => type === PROCESSING_RESTRICTION_LIFTED_EVENT,
    );
  return { app, clock, storage, store, entries, lift, restrictions, lifted };
};

describe("a lift come due while the forget ledger does not answer", () => {
  it.each(["former", "in force"] as const)(
    "waits for the %s store past every attempt, spending none, and lifts once it answers",
    async (failing) => {
      const { app, clock, store, entries, lift, restrictions, lifted } = await setUp(failing);

      expect(await lift()).toMatchObject({ attempts: 0 });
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
      expect(await lift()).toBeUndefined();
      expect(await restrictions()).toEqual([]);
      expect(await lifted()).toHaveLength(1);
    },
  );

  it("runs another person's command come due meanwhile", async () => {
    const { storage, lift } = await setUp("former");

    expect(await lift()).toBeDefined();
    const { events } = await storage.eventStore.load({
      aggregateType: "order",
      aggregateId: "o-9",
    });
    expect(events.map(({ type }) => type)).toEqual(["OrderArchived"]);
  });
});
