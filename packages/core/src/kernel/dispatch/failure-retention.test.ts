import { describe, expect, it } from "vitest";
import type { NewSubscriberFailure } from "../../adapter/storage/subscriber-failure-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { memory } from "../../memory/index.ts";
import type { RecordAccessArgs } from "../personal-data/access.ts";
import { sealError } from "../personal-data/errors.ts";
import { HELD_RECHECK_MS } from "../personal-data/held-text.ts";
import { HOLD_MS } from "../personal-data/hold.ts";
import { failurePlaces } from "../personal-data/places.ts";
import { createRecordingLogger, keysOver } from "../test-support.ts";
import { createSubscriberFailureRetention } from "./failure-retention.ts";

const DAY = 86_400_000;
const start = new Date("2026-01-01T00:00:00.000Z");
const later = (ms: number): Date => new Date(start.getTime() + ms);

const failure = (
  subscriber: string,
  at: Date,
  overrides: Partial<NewSubscriberFailure> = {},
): NewSubscriberFailure => ({
  subscriber,
  position: 3,
  eventId: "e-3",
  eventType: "OrderPlaced",
  person: null,
  errorName: "Error",
  errorMessage: "boom",
  failedAt: at.toISOString(),
  ...overrides,
});

const setUp = async (subscribers: readonly string[] = ["projection:orders", "policies"]) => {
  const { subscriberFailures: store, persons, personalKeys } = await memory().createStorage();
  const clock = createFixedClock(start);
  const keys = keysOver(personalKeys);
  const { logger, entries: logs } = createRecordingLogger();
  const accesses: RecordAccessArgs<"purgeSubscriberFailures">[] = [];
  const hook = { fails: false };
  const retention = createSubscriberFailureRetention({
    store,
    persons,
    keys,
    subscribers,
    retentionMs: 7 * DAY,
    clock,
    logger,
    recordAccess: async (args) => {
      if (hook.fails) throw new Error("sink down");
      accesses.push(args as unknown as RecordAccessArgs<"purgeSubscriberFailures">);
    },
  });
  const fail = (subscriber: string, at: Date, overrides: Partial<NewSubscriberFailure> = {}) =>
    store.record(failure(subscriber, at, overrides));
  const resolved = async (
    subscriber: string,
    at: Date,
    overrides: Partial<NewSubscriberFailure> = {},
  ) => {
    await fail(subscriber, start, overrides);
    await store.resolve(subscriber, at);
  };
  const restrict = (person: string) =>
    persons.restrict(person, { ground: "legal-claims", categories: null, since: start, by: "r-1" });
  // Text sealed under the person's key, as a delivery seals it.
  const sealed = async (subscriber: string, person: string) => {
    await keys.create(person, "default");
    const { errorMessage } = await sealError({
      error: new Error("boom"),
      places: failurePlaces({ subscriber, eventId: "e-3", person }),
      person,
      keys,
    });
    return { person, errorMessage };
  };
  return {
    store,
    persons,
    personalKeys,
    keys,
    clock,
    logs,
    accesses,
    hook,
    retention,
    fail,
    resolved,
    restrict,
    sealed,
  };
};

const subscribersOf = async (store: { list(): Promise<readonly { subscriber: string }[]> }) =>
  (await store.list()).map(({ subscriber }) => subscriber);

describe("the retention of subscriber failures", () => {
  it("records each pass that removed failures in the access log, naming no one, and no other", async () => {
    const { accesses, retention, resolved } = await setUp();
    await resolved("policies", start);
    await resolved("projection:orders", start);
    expect(await retention.sweep(later(7 * DAY - 1))).toBe(0);
    expect(accesses).toEqual([]);
    expect(await retention.sweep(later(7 * DAY))).toBe(2);
    expect(accesses).toEqual([
      {
        operation: "purgeSubscriberFailures",
        detail: { failures: 2 },
        actor: undefined,
        persons: [],
        personCount: 0,
        outcome: "ok",
        error: undefined,
      },
    ]);
  });

  it("records a pass that failed once it removed failures as failed, with what it removed by then", async () => {
    const { store, accesses, retention, resolved } = await setUp();
    await resolved("policies", start);
    await resolved("projection:orders", start);
    const remove = store.remove.bind(store);
    const failure = new Error("store down");
    let removals = 0;
    store.remove = async (...args) => {
      removals += 1;
      if (removals > 1) throw failure;
      return remove(...args);
    };
    expect(await retention.sweep(later(7 * DAY))).toBe(0);
    expect(accesses).toEqual([
      expect.objectContaining({ detail: { failures: 1 }, outcome: "failed", error: failure }),
    ]);
  });

  it("goes on when the hook fails to take a record", async () => {
    const { store, hook, retention, resolved } = await setUp();
    hook.fails = true;
    await resolved("policies", start);
    expect(await retention.sweep(later(7 * DAY))).toBe(1);
    expect(await store.list()).toEqual([]);
  });

  it("names no time and purges nothing while every failure is of a subscriber still stuck on it", async () => {
    const { store, retention, fail } = await setUp();
    await fail("projection:orders", start);
    expect(await retention.nextDueAt()).toBeNull();
    expect(await retention.sweep(later(365 * DAY))).toBe(0);
    expect(await subscribersOf(store)).toEqual(["projection:orders"]);
    expect(await retention.status()).toEqual({ retentionMs: 7 * DAY, nextDueAt: null, held: 0 });
  });

  it("purges a resolved failure once the retention has passed since it was resolved", async () => {
    const { store, logs, retention, resolved } = await setUp();
    await resolved("projection:orders", later(DAY));
    await resolved("policies", later(2 * DAY));
    expect(await retention.nextDueAt()).toEqual(later(8 * DAY));
    expect(await retention.status()).toEqual({
      retentionMs: 7 * DAY,
      nextDueAt: later(8 * DAY).toISOString(),
      held: 0,
    });
    expect(await retention.sweep(later(8 * DAY - 1))).toBe(0);
    expect(await retention.sweep(later(8 * DAY))).toBe(1);
    expect(await subscribersOf(store)).toEqual(["policies"]);
    expect(logs).toEqual([
      {
        level: "debug",
        message: "subscriber failures past the retention purged",
        fields: { purged: 1 },
      },
    ]);
    expect(await retention.nextDueAt()).toEqual(later(9 * DAY));
    expect(await retention.sweep(later(30 * DAY))).toBe(1);
    expect(await retention.nextDueAt()).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it("purges the failure of a subscriber the app no longer runs a retention after it last failed", async () => {
    const { store, retention, fail } = await setUp();
    await fail("projection:gone", later(DAY));
    await fail("projection:gone", later(2 * DAY));
    await fail("projection:orders", start);
    expect(await retention.nextDueAt()).toEqual(later(9 * DAY));
    expect(await retention.sweep(later(9 * DAY - 1))).toBe(0);
    expect(await retention.sweep(later(9 * DAY))).toBe(1);
    expect(await subscribersOf(store)).toEqual(["projection:orders"]);
  });

  it("names the time a failure is due as now once it is past, and the status says so too", async () => {
    const { clock, retention, resolved } = await setUp();
    await resolved("policies", start);
    clock.set(later(10 * DAY));
    expect(await retention.nextDueAt()).toEqual(later(10 * DAY));
    expect(await retention.status()).toMatchObject({ nextDueAt: later(10 * DAY).toISOString() });
  });

  it("reports the purge unreadable, and logs why, when its store cannot be read", async () => {
    const { store, logs, retention } = await setUp();
    store.list = () => Promise.reject(new Error("database is down"));
    expect(await retention.status()).toEqual({ retentionMs: 7 * DAY, unreadable: true });
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "subscriber failures past the retention could not be read",
        fields: expect.objectContaining({ errorMessage: "database is down" }),
      }),
    );
  });

  it("removes nothing a subscriber recorded or resolved again since the sweep read it", async () => {
    const { store, retention, resolved, fail } = await setUp();
    await resolved("policies", start);
    const remove = store.remove;
    store.remove = async (read, persons) => {
      await fail("policies", later(7 * DAY));
      return remove(read, persons);
    };
    expect(await retention.sweep(later(7 * DAY))).toBe(0);
    expect(await store.get("policies")).toMatchObject({ resolvedAt: null, attempts: 1 });
  });

  it("keeps a failure whose person is restricted while the sweep removes it, and reads it again next pass", async () => {
    const { clock, store, retention, resolved, restrict, logs } = await setUp();
    await resolved("policies", start, { person: "c-1", readPersons: ["c-2"] });
    const remove = store.remove;
    const told: (readonly string[])[] = [];
    store.remove = async (read, persons) => {
      told.push(persons);
      await restrict("c-2");
      return remove(read, persons);
    };
    const due = later(7 * DAY);
    expect(await retention.sweep(due)).toBe(0);
    expect(told).toEqual([["c-1", "c-2"]]);
    expect(await store.get("policies")).not.toBeNull();
    const list = store.list;
    let reads = 0;
    store.list = () => {
      reads += 1;
      return list();
    };
    expect(await retention.sweep(new Date(due.getTime() + 1))).toBe(0);
    expect(reads).toBe(1);
    clock.set(due);
    expect(await retention.status()).toMatchObject({ held: 1 });
    expect(logs).toEqual([]);
  });

  it("keeps a failure past the retention while a person its text is sealed under is restricted", async () => {
    const { store, persons, clock, retention, resolved, restrict } = await setUp();
    await resolved("projection:orders", start, { person: "c-1" });
    await resolved("policies", start, { person: "c-2", readPersons: ["c-3"] });
    await restrict("c-1");
    await restrict("c-3");
    const due = later(7 * DAY);
    clock.set(due);
    expect(await retention.sweep(due)).toBe(0);
    expect(await subscribersOf(store)).toEqual(["policies", "projection:orders"]);
    expect(await retention.status()).toEqual({ retentionMs: 7 * DAY, nextDueAt: null, held: 2 });
    await persons.unrestrict("c-3", await persons.restrictions("c-3"));
    // Lifted elsewhere: this instance reads the held failures again a while later.
    expect(await retention.sweep(new Date(due.getTime() + HELD_RECHECK_MS - 1))).toBe(0);
    expect(await retention.sweep(new Date(due.getTime() + HELD_RECHECK_MS))).toBe(1);
    expect(await subscribersOf(store)).toEqual(["projection:orders"]);
  });

  it("keeps a failure for a restriction only while its text still opens", async () => {
    const { store, personalKeys, clock, retention, resolved, restrict, sealed } = await setUp();
    await resolved("projection:orders", start, await sealed("projection:orders", "c-1"));
    await resolved("policies", start, await sealed("policies", "c-2"));
    await restrict("c-1");
    await restrict("c-2");
    // c-2 forgotten while restricted: the restriction outlives the key, which nothing brings back.
    for (const { key } of await personalKeys.list("c-2")) {
      await personalKeys.remove("c-2", key.fingerprint);
    }
    const due = later(7 * DAY);
    clock.set(due);
    expect(await retention.status()).toMatchObject({ held: 1 });
    expect(await retention.sweep(due)).toBe(1);
    expect(await subscribersOf(store)).toEqual(["projection:orders"]);
  });

  it("keeps no failure for its persons' restrictions once a key of the text is gone, nor tells the store of them", async () => {
    const { store, retention, resolved, restrict } = await setUp();
    const gone = { $personal: { person: "c-1", key: "gone", iv: "aXY=", data: "ZGF0YQ==" } };
    await resolved("policies", start, { person: "c-1", readPersons: ["c-2"], errorMessage: gone });
    await restrict("c-1");
    await restrict("c-2");
    const remove = store.remove;
    const told: (readonly string[])[] = [];
    store.remove = (read, persons) => {
      told.push(persons);
      return remove(read, persons);
    };
    expect(await retention.sweep(later(7 * DAY))).toBe(1);
    expect(told).toEqual([[]]);
  });

  it("keeps for its restriction a failure whose text cannot be read, and purges the others", async () => {
    const { store, keys, logs, retention, resolved, restrict, sealed } = await setUp();
    await resolved("projection:orders", start, await sealed("projection:orders", "c-1"));
    await resolved("policies", start);
    await restrict("c-1");
    const opened = keys.opened;
    keys.opened = (person, fingerprint) =>
      person === "c-1"
        ? Promise.reject(new Error("key store is down"))
        : opened(person, fingerprint);
    expect(await retention.sweep(later(7 * DAY))).toBe(1);
    expect(await subscribersOf(store)).toEqual(["projection:orders"]);
    expect(logs.filter(({ level }) => level === "error")).toEqual([]);
  });

  it("opens no text of a failure none of whose persons is restricted", async () => {
    const { store, keys, retention, resolved, sealed } = await setUp();
    await resolved("policies", start, await sealed("policies", "c-1"));
    keys.opened = () => Promise.reject(new Error("opened"));
    expect(await retention.sweep(later(7 * DAY))).toBe(1);
    expect(await store.list()).toEqual([]);
  });

  it("wakes a host only to read a held failure again, never while the sweep would not read it", async () => {
    const { clock, retention, resolved, restrict, persons } = await setUp();
    await resolved("projection:orders", start, { person: "c-1" });
    await restrict("c-1");
    const due = later(7 * DAY);
    clock.set(due);
    expect(await retention.nextDueAt()).toEqual(new Date(due.getTime() + HELD_RECHECK_MS));
    expect(await retention.sweep(due)).toBe(0);
    await persons.unrestrict("c-1", await persons.restrictions("c-1"));
    expect(await retention.nextDueAt()).toEqual(new Date(due.getTime() + HELD_RECHECK_MS));
    clock.set(new Date(due.getTime() + HELD_RECHECK_MS));
    expect(await retention.nextDueAt()).toEqual(clock.now());
  });

  it("names the earlier of a failure due and a held one read again", async () => {
    const { clock, retention, resolved, restrict } = await setUp();
    await resolved("projection:orders", start, { person: "c-1" });
    await resolved("policies", later(DAY));
    await restrict("c-1");
    clock.set(later(7 * DAY));
    expect(await retention.nextDueAt()).toEqual(later(7 * DAY + HELD_RECHECK_MS));
    clock.set(later(8 * DAY - HELD_RECHECK_MS + 1));
    expect(await retention.nextDueAt()).toEqual(later(8 * DAY));
  });

  it("reads the store again only once a failure can be due", async () => {
    const { store, retention, resolved } = await setUp();
    const list = store.list;
    let reads = 0;
    store.list = () => {
      reads += 1;
      return list();
    };
    await retention.sweep(start);
    expect(reads).toBe(1);
    await resolved("policies", later(DAY));
    await retention.sweep(later(7 * DAY - 1));
    expect(reads).toBe(1);
    expect(await retention.sweep(later(7 * DAY))).toBe(0);
    expect(reads).toBe(2);
    await retention.sweep(later(8 * DAY - 1));
    expect(reads).toBe(2);
    expect(await retention.sweep(later(8 * DAY))).toBe(1);
    expect(reads).toBe(3);
    await retention.sweep(later(15 * DAY - 1));
    expect(reads).toBe(3);
  });

  it("logs a store that fails, waits before trying again, and names that wait as when it is due", async () => {
    const { store, logs, retention, resolved } = await setUp();
    await resolved("policies", start);
    const remove = store.remove;
    let failures = 2;
    store.remove = (read, persons) => {
      if (failures === 0) return remove(read, persons);
      failures -= 1;
      return Promise.reject(new Error("database is down"));
    };
    const due = later(7 * DAY);
    expect(await retention.sweep(due)).toBe(0);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "subscriber failures past the retention could not be purged",
        fields: expect.objectContaining({ errorMessage: "database is down" }),
      }),
    );
    expect(await retention.nextDueAt()).toEqual(new Date(due.getTime() + HOLD_MS));
    expect(await retention.sweep(new Date(due.getTime() + HOLD_MS - 1))).toBe(0);
    const resumed = due.getTime() + HOLD_MS;
    expect(await retention.sweep(new Date(resumed))).toBe(0);
    expect(await retention.sweep(new Date(resumed + 2 * HOLD_MS))).toBe(1);
    expect(await retention.nextDueAt()).toBeNull();
  });

  it("waits as long as the first time again once a pass reads the store", async () => {
    const { store, retention, resolved } = await setUp();
    const { list } = store;
    let failing = true;
    store.list = () => (failing ? Promise.reject(new Error("database is down")) : list());
    expect(await retention.sweep(start)).toBe(0);
    failing = false;
    const read = later(HOLD_MS);
    expect(await retention.sweep(read)).toBe(0);
    await resolved("policies", later(HOLD_MS));
    failing = true;
    const again = new Date(read.getTime() + 7 * DAY);
    expect(await retention.sweep(again)).toBe(0);
    failing = false;
    expect(await retention.sweep(new Date(again.getTime() + HOLD_MS - 1))).toBe(0);
    expect(await retention.sweep(new Date(again.getTime() + HOLD_MS))).toBe(1);
  });

  it("names the end of the pause as when it is due while the store cannot be read, and logs it", async () => {
    const { clock, store, logs, retention, resolved } = await setUp();
    await resolved("policies", start);
    const { list } = store;
    store.list = () => Promise.reject(new Error("database is down"));
    expect(await retention.nextDueAt()).toEqual(later(HOLD_MS));
    expect(logs).toEqual([
      expect.objectContaining({
        level: "error",
        message: "subscriber failures past the retention could not be read",
        fields: expect.objectContaining({ errorMessage: "database is down" }),
      }),
    ]);
    expect(await retention.sweep(later(HOLD_MS - 1))).toBe(0);
    store.list = list;
    clock.set(later(7 * DAY));
    expect(await retention.nextDueAt()).toEqual(later(7 * DAY));
    expect(await retention.sweep(later(7 * DAY))).toBe(1);
  });

  it("reads again at once after a restore, though a pass had read it or a store paused it", async () => {
    const { store, retention, resolved } = await setUp();
    expect(await retention.sweep(start)).toBe(0);
    await store.record(failure("policies", later(-8 * DAY)));
    await store.resolve("policies", later(-8 * DAY));
    retention.restored();
    expect(await retention.sweep(start)).toBe(1);
    await resolved("projection:orders", later(-8 * DAY));
    retention.restored();
    const { list } = store;
    store.list = () => Promise.reject(new Error("down"));
    expect(await retention.sweep(later(1))).toBe(0);
    store.list = list;
    expect(await retention.sweep(later(2))).toBe(0);
    retention.restored();
    expect(await retention.sweep(later(2))).toBe(1);
  });

  it("purges a failure once whichever of two instances sweeps it first", async () => {
    const { store, persons, keys, clock, retention, resolved } = await setUp();
    await resolved("policies", start);
    const other = createSubscriberFailureRetention({
      store,
      persons,
      keys,
      subscribers: ["policies"],
      retentionMs: 7 * DAY,
      clock,
      logger: createRecordingLogger().logger,
      recordAccess: async () => undefined,
    });
    const due = later(7 * DAY);
    expect(await Promise.all([retention.sweep(due), other.sweep(due)])).toEqual([1, 0]);
    expect(await store.list()).toEqual([]);
  });
});
