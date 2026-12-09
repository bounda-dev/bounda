import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { RestrictedPersonsStore } from "../../adapter/storage/restricted-persons.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type {
  ProcessingRestriction,
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { RESTORE_COVERED, RESTORE_GENERATION, RESTORES_FOUND } from "../shared/restores.ts";
import { createRecordingLogger, unrecordedCategories } from "../test-support.ts";
import { createApplicationRecords, entryAgain } from "./applied-record.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { createForgetIntentions, type ForgetIntentions } from "./intention.ts";
import { ledgerEntries } from "./ledger-outbox.ts";
import {
  applyEntryAgain,
  createForgetLedgerReconciliation,
  NEVER_DUE,
  standOf,
} from "./reconciliation.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import { applyToRestrictedPersons } from "./restricted-persons.ts";
import { restrictProcessing, unrestrictProcessing } from "./restriction.ts";
import { restrictAgain } from "./restriction-again.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const categories = buildPersonalCategories({
  module: {
    automatedDecisions: {},
    categories: {
      marketing: {
        basis: "legitimate-interests",
        retention: "730d",
        purposes: ["Serve the person"],
        sources: ["data-subject"],
      },
      invoices: {
        basis: "public-task",
        retention: "6y",
        purposes: ["Serve the person"],
        sources: ["data-subject"],
      },
    },
  },
  retention: null,
});

const START = new Date("2026-03-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// When the database the changes were made on reconciles, every intention past its grace, and when
// a copy restored after it does.
const RECONCILED_AT = START.getTime() + 29 * DAY;
const RESTORED_AT = START.getTime() + 30 * DAY;
const PERSON = "c-1";
const LIFT_KEY = "lift-restriction:";

const intentionsOf = (
  ledger: ForgetLedger,
  storage: Storage,
  ids: ReturnType<typeof createSequentialIdGenerator>,
  clock: ReturnType<typeof createFixedClock>,
): ForgetIntentions =>
  createForgetIntentions({
    ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
    categories: unrecordedCategories,
    ids,
    clock,
    logger: silentLogger,
    reached: () => standOf(storage),
  });

// An instance of the app on `storage`, with its own clock, `ahead` of the others', and ids.
const instanceOf = (
  ledger: ForgetLedger,
  storage: Storage,
  name: string,
  ahead = 0,
  personId = PERSON,
) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  const ids = createSequentialIdGenerator({ prefix: name });
  const recorded = intentionsOf(ledger, storage, ids, clock);
  let before: (() => Promise<unknown>) | undefined;
  let meanwhile: (() => Promise<unknown>) | undefined;
  let dying = false;
  const intentions: ForgetIntentions = {
    ...recorded,
    record: async (entry) => {
      const first = before;
      before = undefined;
      await first?.();
      await recorded.record(entry);
      const run = meanwhile;
      meanwhile = undefined;
      await run?.();
    },
  };
  const live: Storage = {
    ...storage,
    transact: (work) => {
      if (!dying) return storage.transact(work);
      dying = false;
      return Promise.reject(new Error("the process died"));
    },
  };
  const base = {
    storage: live,
    ids,
    clock,
    logger: silentLogger,
    concurrencyRetries: 2,
    personId,
    categories,
    intentions,
    portOf: (port: string) => port,
  };
  return {
    clock,
    restrict: (options: RestrictOptions) => restrictProcessing({ ...base, options }),
    unrestrict: (options: UnrestrictOptions) => unrestrictProcessing({ ...base, options }),
    // What runs once this instance planned its next change, before the ledger takes its intention
    // and where it says the database stood: what another instance commits between the two.
    before: (run: () => Promise<unknown>): void => {
      before = run;
    },
    // What runs once this instance's next intention is in the ledger, before its transaction: what
    // another instance commits between the two.
    meanwhile: (run: () => Promise<unknown>): void => {
      meanwhile = run;
    },
    // Its process stops before its next transaction.
    dies: (): void => {
      dying = true;
    },
    settle: (): void => {
      before = undefined;
      meanwhile = undefined;
      dying = false;
    },
  };
};

type Instance = ReturnType<typeof instanceOf>;

const changesOf = async (storage: Storage): Promise<readonly StoredEvent[]> =>
  (await storage.eventStore.readAll({ afterPosition: 0, limit: 1_000 })).filter(
    ({ aggregateType }) => aggregateType === BOUNDA_AGGREGATE,
  );

// The ledger reads the events' commits, as the copies an app makes after each commit land.
const seen = (ledger: ForgetLedger, events: readonly StoredEvent[]): Promise<void> =>
  ledger.append(ledgerEntries({ events, keepForMs: null, now: START }));

interface Restoring {
  // When the restore is counted, and the reconciliation runs.
  readonly at?: number;
  // What the copy takes once its restore is counted, before its reconciliation reads the ledger.
  readonly meanwhile?: () => Promise<unknown>;
}

// The reconciliation of `storage` with the ledger: of the database the changes were made on, or of
// a copy restored from before them, whose restore the app counted as its watch does, past every
// restore counted before.
const reconciled = async (
  ledger: ForgetLedger,
  storage: Storage,
  restored = false,
  { at = restored ? RESTORED_AT : RECONCILED_AT, meanwhile }: Restoring = {},
) => {
  const clock = createFixedClock(new Date(at));
  const ids = createSequentialIdGenerator({ prefix: restored ? "restored" : "reconciled" });
  if (restored) {
    const { checkpointStore } = storage;
    await checkpointStore.set(RESTORE_COVERED, at);
    await checkpointStore.set(RESTORE_GENERATION, 1_000);
    await checkpointStore.set(RESTORES_FOUND, (await checkpointStore.get(RESTORES_FOUND)) + 1);
    await meanwhile?.();
  }
  const reconciliation = createForgetLedgerReconciliation({
    recipients: NO_RECIPIENTS,
    intentions: intentionsOf(ledger, storage, ids, clock),
    retentionDue: NEVER_DUE,
    ledger,
    storage,
    ids,
    clock,
    logger: silentLogger,
    concurrencyRetries: 3,
    categories,
    batchSize: 10,
    reconcileEveryMs: 5 * MINUTE,
    keepForMs: null,
  });
  if (restored) await reconciliation.restored(true);
  expect(await reconciliation.reconcile(new Date(at))).toEqual(expect.any(Number));
};

const world = async () => {
  const ledger = createMemoryForgetLedgers({ now: () => START.getTime() }).ledgerOf(DEFAULT_TENANT);
  const original = await memory().createStorage();
  return {
    ledger,
    original,
    instance: (name: string, ahead = 0) => instanceOf(ledger, original, name, ahead),
    reconcile: () => reconciled(ledger, original),
    // A copy from before every change, restored and reconciled.
    restore: async (): Promise<Storage> => {
      const copy = await memory().createStorage();
      await reconciled(ledger, copy, true);
      return copy;
    },
  };
};

const rowsOf = async (storage: Storage) =>
  [...(await storage.persons.restrictions(PERSON))].sort((a, b) =>
    `${a.ground}/${a.category}`.localeCompare(`${b.ground}/${b.category}`),
  );

const liftsOf = async (storage: Storage) =>
  (await storage.scheduler.list())
    .filter(({ dedupeKey }) => dedupeKey.startsWith(LIFT_KEY))
    .map(({ dedupeKey, executeAt }) => ({ dedupeKey, executeAt }))
    .sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey));

const at = (ms: number): string => new Date(START.getTime() + ms).toISOString();

const liftOf = (ground: RestrictionGround, category: string | null): string =>
  `${LIFT_KEY}${JSON.stringify([PERSON, ground, category])}`;

// The withdrawals the ledger holds, by their ids.
const withdrawalsIn = async (ledger: ForgetLedger): Promise<readonly string[]> =>
  (await ledger.read({ limit: 1_000 }))
    .map(({ eventId }) => eventId)
    .filter((eventId) => eventId.endsWith(":refused"));

// The entry applied by a hand, which says nothing of where the database stands by it.
const byHand = async (ledger: ForgetLedger, storage: Storage, eventId: string) => {
  const entry = (await ledger.read({ limit: 1_000 })).find((held) => held.eventId === eventId);
  return restrictAgain({
    storage,
    ids: createSequentialIdGenerator({ prefix: "hand" }),
    clock: createFixedClock(new Date(RECONCILED_AT)),
    logger: silentLogger,
    concurrencyRetries: 1,
    intentions: intentionsOf(
      ledger,
      storage,
      createSequentialIdGenerator({ prefix: "hand" }),
      createFixedClock(new Date(RECONCILED_AT)),
    ),
    entry: entry as Parameters<typeof restrictAgain>[0]["entry"],
    portOf: (port) => port,
  });
};

describe("a person's restrictions after a race, a process that stopped or a restore", () => {
  it("keeps both of two changes committed in the opposite order of their instances' clocks, dated in the order they committed, on a copy restored from before them", async () => {
    for (const read of [0, 1, 2]) {
      const { ledger, original, instance, restore } = await world();
      await instance("ahead", 1_000).restrict({ ground: "legal-claims" });
      const second = await instance("behind").restrict({ ground: "accuracy-contested" });
      expect(second.eventTypes).toEqual(["ProcessingRestricted"]);
      const changes = await changesOf(original);
      expect(changes.map(({ timestamp }) => timestamp)).toEqual([at(1_000), at(1_001)]);
      await seen(ledger, changes.slice(0, read));
      const held = await rowsOf(original);
      expect(held).toEqual([
        { ground: "accuracy-contested", category: null, since: at(1_001) },
        { ground: "legal-claims", category: null, since: at(1_000) },
      ]);
      const copy = await restore();
      expect(await rowsOf(copy)).toEqual(held);
      // A change on the copy is dated past the latest of them, whichever the copy committed last.
      const next = await instanceOf(ledger, copy, "copy", 1_000).restrict({
        ground: "unlawful-processing",
      });
      expect((await changesOf(copy)).find(({ id }) => id === next.eventIds[0])?.timestamp).toBe(
        at(1_002),
      );
    }
  });

  it("answers a change with the event a reconciliation committed of its intention before its own transaction", async () => {
    const { original, instance, reconcile } = await world();
    const app = instance("app");
    app.meanwhile(reconcile);
    const answered = await app.restrict({ ground: "legal-claims" });
    const changes = await changesOf(original);
    expect(changes.map(({ id }) => id)).toEqual(["app-2"]);
    expect(answered).toMatchObject({
      eventIds: ["app-2"],
      eventTypes: ["ProcessingRestricted"],
      version: changes[0]?.version,
    });
  });

  it("plans again a change another one overtook, though the person's restrictions still plan it the same, so it is dated after that one", async () => {
    const { ledger, original, instance } = await world();
    await instance("first").restrict({ ground: "legal-claims" });
    const app = instance("app");
    const ahead = instance("ahead", 5_000);
    // An announcement changes nothing of what the restriction of another ground is planned on.
    app.meanwhile(() => ahead.unrestrict({ notice: "7d" }));
    expect((await app.restrict({ ground: "accuracy-contested" })).eventIds).toEqual(["app-3"]);
    expect((await changesOf(original)).map(({ id, timestamp }) => [id, timestamp])).toEqual([
      ["first-2", at(0)],
      ["ahead-2", at(5_000)],
      ["app-3", at(5_001)],
    ]);
    expect(await withdrawalsIn(ledger)).toEqual(["app-2:refused"]);
  });

  it("plans again, under a new intention, a change whose intention a reconciliation refused before its transaction", async () => {
    const { ledger, original, instance } = await world();
    const app = instance("app");
    app.meanwhile(() => original.checkpointStore.set(refusalRowOf("app-2"), START.getTime()));
    expect((await app.restrict({ ground: "legal-claims" })).eventIds).toEqual(["app-3"]);
    expect((await changesOf(original)).map(({ id }) => id)).toEqual(["app-3"]);
    expect(await withdrawalsIn(ledger)).toEqual(["app-2:refused"]);
  });

  it("calls off again, on a copy restored from before it, the lift a restriction the ledger read committed called off, though the restriction added nothing", async () => {
    const { ledger, original, instance, restore } = await world();
    const app = instance("app");
    await app.restrict({ ground: "legal-claims" });
    app.clock.advance(MINUTE);
    await app.unrestrict({ notice: "7d" });
    expect(await liftsOf(original)).toHaveLength(1);
    app.clock.advance(MINUTE);
    expect((await app.restrict({ ground: "legal-claims" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(await liftsOf(original)).toEqual([]);
    const changes = await changesOf(original);
    await seen(ledger, changes);
    const copy = await restore();
    expect(await rowsOf(copy)).toEqual(await rowsOf(original));
    expect(await liftsOf(copy)).toEqual([]);
    expect((await changesOf(copy)).map(({ id }) => id)).toEqual(changes.map(({ id }) => id));
  });

  it("never commits a lift, or its announcement, refused for naming categories of a person another instance restricted as a whole meanwhile", async () => {
    for (const notice of ["7d", "given"] as const) {
      const { original, instance, reconcile, restore } = await world();
      const first = instance("first");
      await first.restrict({ ground: "legal-claims", categories: ["invoices"] });
      const other = instance("other", 5_000);
      other.meanwhile(() => first.restrict({ ground: "accuracy-contested" }));
      await expect(other.unrestrict({ notice, categories: ["invoices"] })).rejects.toBeInstanceOf(
        ValidationError,
      );
      const held = await rowsOf(original);
      expect(held).toEqual([
        { ground: "accuracy-contested", category: null, since: START.toISOString() },
        { ground: "legal-claims", category: "invoices", since: START.toISOString() },
      ]);
      await reconcile();
      expect(await rowsOf(original)).toEqual(held);
      expect(await liftsOf(original)).toEqual([]);
      expect((await changesOf(original)).map(({ type }) => type)).toEqual([
        "ProcessingRestricted",
        "ProcessingRestricted",
      ]);
      const copy = await restore();
      expect(await rowsOf(copy)).toEqual(held);
      expect(await liftsOf(copy)).toEqual([]);
    }
  });

  it("commits a restriction whose process stopped before its commit, and asks it again beside the change another instance, its clock behind, made meanwhile", async () => {
    const alone = await world();
    const only = alone.instance("stopped", 5_000);
    only.dies();
    await expect(only.restrict({ ground: "legal-claims" })).rejects.toThrow("the process died");
    await alone.reconcile();
    const asked = [{ ground: "legal-claims", category: null, since: at(5_000) }];
    expect(await rowsOf(alone.original)).toEqual(asked);
    expect((await changesOf(alone.original)).map(({ id }) => id)).toEqual(["stopped-2"]);
    expect(await rowsOf(await alone.restore())).toEqual(asked);

    const { original, instance, reconcile, restore } = await world();
    const stopped = instance("stopped", 5_000);
    const other = instance("other");
    stopped.meanwhile(() => other.restrict({ ground: "accuracy-contested" }));
    stopped.dies();
    await expect(stopped.restrict({ ground: "legal-claims" })).rejects.toThrow("the process died");
    const made = { ground: "accuracy-contested", category: null, since: START.toISOString() };
    expect(await rowsOf(original)).toEqual([made]);
    await reconcile();
    const both = [
      made,
      { ground: "legal-claims", category: null, since: new Date(RECONCILED_AT).toISOString() },
    ];
    expect(await rowsOf(original)).toEqual(both);
    const [, again, ...rest] = await changesOf(original);
    expect(rest).toEqual([]);
    expect(again).toMatchObject({
      timestamp: new Date(RECONCILED_AT).toISOString(),
      payload: {
        ground: "legal-claims",
        restrictions: [
          { ground: "accuracy-contested", categories: null, since: made.since },
          { ground: "legal-claims", categories: null, since: again?.timestamp },
        ],
      },
    });
    expect(again?.id).toMatch(/^reconciled-/);
    expect(await rowsOf(await restore())).toEqual(both);
    // Asked once: the intention that stopped is refused from then on.
    await reconcile();
    expect(await changesOf(original)).toHaveLength(2);
  });

  it("never asks again a restriction whose process stopped once its ground was lifted, or its lift announced, meanwhile", async () => {
    for (const notice of ["given", "7d"] as const) {
      const { original, instance, reconcile, restore } = await world();
      const first = instance("first");
      await first.restrict({ ground: "legal-claims", categories: ["marketing"] });
      const stopped = instance("stopped", 5_000);
      stopped.meanwhile(() => first.unrestrict({ ground: "legal-claims", notice }));
      stopped.dies();
      await expect(
        stopped.restrict({ ground: "legal-claims", categories: ["invoices"] }),
      ).rejects.toThrow("the process died");
      const held = { rows: await rowsOf(original), lifts: await liftsOf(original) };
      expect(held.rows).toHaveLength(notice === "given" ? 0 : 1);
      expect(held.lifts).toHaveLength(notice === "given" ? 0 : 1);
      await reconcile();
      expect({ rows: await rowsOf(original), lifts: await liftsOf(original) }).toEqual(held);
      expect(await changesOf(original)).toHaveLength(2);
      const copy = await restore();
      expect({ rows: await rowsOf(copy), lifts: await liftsOf(copy) }).toEqual(held);
    }
  });

  it("adds the restriction of an intention that could not say where the database stood, its process stopped, to what another instance restricted meanwhile, and leaves a lift so written to whoever asked", async () => {
    const { ledger, original, instance, reconcile, restore } = await world();
    const other = instance("other");
    // An instance whose read of where the database stands fails, its clock 5 s ahead.
    const clock = createFixedClock(new Date(START.getTime() + 5_000));
    const ids = createSequentialIdGenerator({ prefix: "stopped" });
    const unplaced = createForgetIntentions({
      ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
      categories: unrecordedCategories,
      ids,
      clock,
      logger: silentLogger,
      reached: () => Promise.reject(new Error("the mark could not be raised")),
    });
    const stopping = (meanwhile: () => Promise<unknown>) => {
      let dying = false;
      return {
        storage: {
          ...original,
          transact: ((work) =>
            dying
              ? Promise.reject(new Error("the process died"))
              : original.transact(work)) as Storage["transact"],
        },
        ids,
        clock,
        logger: silentLogger,
        concurrencyRetries: 2,
        personId: PERSON,
        categories,
        intentions: {
          ...unplaced,
          record: async (entry: ForgetLedgerEntry) => {
            await unplaced.record(entry);
            await meanwhile();
            dying = true;
          },
        },
        portOf: (port: string) => port,
      };
    };
    await expect(
      restrictProcessing({
        ...stopping(() => other.restrict({ ground: "accuracy-contested" })),
        options: { ground: "legal-claims" },
      }),
    ).rejects.toThrow("the process died");
    await expect(
      unrestrictProcessing({
        ...stopping(() => other.restrict({ ground: "unlawful-processing" })),
        options: { notice: "given" },
      }),
    ).rejects.toThrow("the process died");
    expect((await ledger.read({ limit: 10 })).map(({ reached }) => reached === undefined)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    await reconcile();
    const held = [
      { ground: "accuracy-contested", category: null, since: at(0) },
      { ground: "legal-claims", category: null, since: at(5_000) },
      { ground: "unlawful-processing", category: null, since: at(0) },
    ];
    expect(await rowsOf(original)).toEqual(held);
    expect((await changesOf(original)).map(({ id }) => id)).toEqual([
      "other-2",
      "other-4",
      "stopped-2",
    ]);
    expect(await withdrawalsIn(ledger)).toEqual([]);
    expect(await rowsOf(await restore())).toEqual(held);
  });

  it("never commits an intention its change gave up, though the person's restrictions come back to what it was planned on", async () => {
    const cases: readonly {
      readonly before: (first: Instance) => Promise<unknown>;
      readonly change: (other: Instance) => Promise<unknown>;
      readonly meanwhile: (first: Instance) => Promise<unknown>;
      readonly after: (first: Instance) => Promise<unknown>;
    }[] = [
      // A lift planned on a restriction another instance lifted first, and made again since.
      {
        before: (first) => first.restrict({ ground: "legal-claims" }),
        change: (other) => other.unrestrict({ notice: "given" }),
        meanwhile: (first) => first.unrestrict({ notice: "given" }),
        after: (first) => first.restrict({ ground: "legal-claims" }),
      },
      // A restriction planned before another instance made the same, lifted since.
      {
        before: async () => undefined,
        change: (other) => other.restrict({ ground: "legal-claims" }),
        meanwhile: (first) => first.restrict({ ground: "legal-claims" }),
        after: (first) => first.unrestrict({ notice: "given" }),
      },
    ];
    for (const { before, change, meanwhile, after } of cases) {
      const { ledger, original, instance, reconcile, restore } = await world();
      const first = instance("first");
      const other = instance("other", 10 * MINUTE);
      await before(first);
      other.meanwhile(() => meanwhile(first));
      expect(await change(other)).toMatchObject({ eventIds: [] });
      first.clock.advance(MINUTE);
      await after(first);
      const held = await rowsOf(original);
      const changes = (await changesOf(original)).map(({ id }) => id);
      // Nor does a hand that applies it, which the database refuses whatever the ledger holds.
      expect(await byHand(ledger, original, "other-2")).toBeNull();
      await reconcile();
      expect(await rowsOf(original)).toEqual(held);
      expect((await changesOf(original)).map(({ id }) => id)).toEqual(changes);
      expect(await rowsOf(await restore())).toEqual(held);
    }
  });

  it("commits, with its id and time, a change whose process stopped before its commit and that no other overtook", async () => {
    const whole = { ground: "accuracy-contested", category: null, since: START.toISOString() };
    const cases: readonly {
      readonly held: RestrictOptions;
      readonly stops: (stopped: Instance) => Promise<unknown>;
      readonly type: string;
      readonly rows: readonly object[];
      readonly lifts: readonly object[];
    }[] = [
      {
        held: { ground: "accuracy-contested" },
        stops: (stopped) => stopped.restrict({ ground: "legal-claims" }),
        type: "ProcessingRestricted",
        rows: [whole, { ground: "legal-claims", category: null, since: at(5_000) }],
        lifts: [],
      },
      {
        held: { ground: "accuracy-contested" },
        stops: (stopped) => stopped.unrestrict({ notice: "given" }),
        type: "ProcessingRestrictionLifted",
        rows: [],
        lifts: [],
      },
      {
        held: { ground: "accuracy-contested" },
        stops: (stopped) => stopped.unrestrict({ notice: "7d" }),
        type: "ProcessingRestrictionLiftAnnounced",
        rows: [whole],
        lifts: [{ dedupeKey: liftOf("accuracy-contested", null), executeAt: at(5_000 + 7 * DAY) }],
      },
      {
        held: { ground: "accuracy-contested", categories: ["invoices", "marketing"] },
        stops: (stopped) => stopped.unrestrict({ notice: "given", categories: ["invoices"] }),
        type: "ProcessingRestrictionLifted",
        rows: [{ ...whole, category: "marketing" }],
        lifts: [],
      },
    ];
    for (const { held, stops, type, rows, lifts } of cases) {
      const { original, instance, reconcile, restore } = await world();
      await instance("first").restrict(held);
      const stopped = instance("stopped", 5_000);
      stopped.dies();
      await expect(stops(stopped)).rejects.toThrow("the process died");
      await reconcile();
      const [, settled, ...rest] = await changesOf(original);
      expect(rest).toEqual([]);
      expect(settled).toMatchObject({ id: "stopped-2", timestamp: at(5_000), type });
      expect(await rowsOf(original)).toEqual(rows);
      expect(await liftsOf(original)).toEqual(lifts);
      const copy = await restore();
      expect(await rowsOf(copy)).toEqual(rows);
      expect(await liftsOf(copy)).toEqual(lifts);
    }
  });

  it("leaves to whoever asked a lift, or its announcement, whose process stopped and that another change overtook, though the person's restrictions came back to what it was planned on", async () => {
    const cases: readonly {
      readonly notice: "7d" | "given";
      readonly meanwhile: (first: Instance) => Promise<unknown>;
    }[] = [
      { notice: "7d", meanwhile: (first) => first.restrict({ ground: "accuracy-contested" }) },
      {
        notice: "given",
        meanwhile: async (first) => {
          await first.restrict({ ground: "accuracy-contested" });
          await first.unrestrict({ ground: "accuracy-contested", notice: "given" });
        },
      },
    ];
    for (const { notice, meanwhile } of cases) {
      const { ledger, original, instance, reconcile, restore } = await world();
      const first = instance("first");
      await first.restrict({ ground: "legal-claims" });
      const stopped = instance("stopped", 5_000);
      stopped.meanwhile(() => meanwhile(first));
      stopped.dies();
      await expect(stopped.unrestrict({ notice })).rejects.toThrow("the process died");
      const held = { rows: await rowsOf(original), lifts: await liftsOf(original) };
      expect(held.rows).toContainEqual(expect.objectContaining({ ground: "legal-claims" }));
      expect(held.lifts).toEqual([]);
      const changes = (await changesOf(original)).map(({ id }) => id);
      await reconcile();
      expect({ rows: await rowsOf(original), lifts: await liftsOf(original) }).toEqual(held);
      expect((await changesOf(original)).map(({ id }) => id)).toEqual(changes);
      expect(await withdrawalsIn(ledger)).toEqual(["stopped-2:refused"]);
      const copy = await restore();
      expect({ rows: await rowsOf(copy), lifts: await liftsOf(copy) }).toEqual(held);
    }
  });

  it("asks again a restriction whose process stopped, though the person's restrictions came back to what it was planned on", async () => {
    const { original, instance, reconcile } = await world();
    const first = instance("first");
    const stopped = instance("stopped", 5_000);
    stopped.meanwhile(async () => {
      await first.restrict({ ground: "accuracy-contested" });
      await first.unrestrict({ notice: "given" });
    });
    stopped.dies();
    await expect(stopped.restrict({ ground: "legal-claims" })).rejects.toThrow("the process died");
    await reconcile();
    expect((await changesOf(original)).map(({ id }) => id)).toEqual([
      "first-2",
      "first-4",
      expect.stringMatching(/^reconciled-/),
    ]);
    expect(await rowsOf(original)).toEqual([
      { ground: "legal-claims", category: null, since: new Date(RECONCILED_AT).toISOString() },
    ]);
  });

  it("settles as overtaken a change whose process stopped, planned on restrictions another instance changed before the ledger took its intention", async () => {
    const cases: readonly {
      readonly held: readonly RestrictOptions[];
      readonly other: (other: Instance) => Promise<unknown>;
      readonly stops: (stopped: Instance) => Promise<unknown>;
      // The grounds the person holds once the database reconciled, and whether it asked again.
      readonly grounds: readonly RestrictionGround[];
      readonly asked: boolean;
    }[] = [
      // The same restriction, made already.
      {
        held: [],
        other: (other) => other.restrict({ ground: "legal-claims" }),
        stops: (stopped) => stopped.restrict({ ground: "legal-claims" }),
        grounds: ["legal-claims"],
        asked: false,
      },
      // A restriction, beside another ground restricted meanwhile.
      {
        held: [],
        other: (other) => other.restrict({ ground: "accuracy-contested" }),
        stops: (stopped) => stopped.restrict({ ground: "legal-claims" }),
        grounds: ["accuracy-contested", "legal-claims"],
        asked: true,
      },
      // A lift of two grounds, one of them lifted already.
      {
        held: [{ ground: "legal-claims" }, { ground: "accuracy-contested" }],
        other: (other) => other.unrestrict({ ground: "accuracy-contested", notice: "given" }),
        stops: (stopped) => stopped.unrestrict({ notice: "given" }),
        grounds: ["legal-claims"],
        asked: false,
      },
      // A lift of a ground, beside another restricted meanwhile.
      {
        held: [{ ground: "legal-claims" }],
        other: (other) => other.restrict({ ground: "accuracy-contested" }),
        stops: (stopped) => stopped.unrestrict({ ground: "legal-claims", notice: "given" }),
        grounds: ["accuracy-contested", "legal-claims"],
        asked: false,
      },
      // The announcement of a lift of a category, of a person restricted as a whole meanwhile.
      {
        held: [{ ground: "legal-claims", categories: ["invoices"] }],
        other: (other) => other.restrict({ ground: "accuracy-contested" }),
        stops: (stopped) => stopped.unrestrict({ notice: "7d", categories: ["invoices"] }),
        grounds: ["accuracy-contested", "legal-claims"],
        asked: false,
      },
    ];
    for (const { held, other, stops, grounds, asked } of cases) {
      const { ledger, original, instance, reconcile, restore } = await world();
      const first = instance("first");
      for (const options of held) await first.restrict(options);
      const stopped = instance("stopped", 5_000);
      stopped.before(() => other(first));
      stopped.dies();
      await expect(stops(stopped)).rejects.toThrow("the process died");
      const before = (await changesOf(original)).map(({ id }) => id);
      await reconcile();
      const after = (await changesOf(original)).map(({ id }) => id);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.slice(before.length)).toEqual(
        asked ? [expect.stringMatching(/^reconciled-/)] : [],
      );
      expect((await rowsOf(original)).map(({ ground }) => ground)).toEqual(grounds);
      expect(await liftsOf(original)).toEqual([]);
      expect(await withdrawalsIn(ledger)).toEqual(["stopped-2:refused"]);
      const copy = await restore();
      expect((await rowsOf(copy)).map(({ ground }) => ground)).toEqual(grounds);
      expect(await liftsOf(copy)).toEqual([]);
    }
  });

  it("commits no change whose process stopped before a change dated after it, committed before the ledger took its intention, though the person's restrictions still plan it", async () => {
    const cases: readonly {
      readonly other: (other: Instance) => Promise<unknown>;
      readonly stops: (stopped: Instance) => Promise<unknown>;
      readonly rows: readonly object[];
      readonly lifts: readonly string[];
      readonly asked: boolean;
    }[] = [
      // A lift of the ground, of which another category was restricted meanwhile.
      {
        other: (other) => other.restrict({ ground: "legal-claims", categories: ["marketing"] }),
        stops: (stopped) => stopped.unrestrict({ notice: "given" }),
        rows: [
          { ground: "legal-claims", category: "invoices", since: START.toISOString() },
          { ground: "legal-claims", category: "marketing", since: at(5_000) },
        ],
        lifts: [],
        asked: false,
      },
      // A restriction of another ground, beside a lift announced meanwhile: asked again.
      {
        other: (other) => other.unrestrict({ notice: "7d" }),
        stops: (stopped) => stopped.restrict({ ground: "accuracy-contested" }),
        rows: [
          {
            ground: "accuracy-contested",
            category: null,
            since: new Date(RECONCILED_AT).toISOString(),
          },
          { ground: "legal-claims", category: "invoices", since: START.toISOString() },
        ],
        lifts: [liftOf("legal-claims", null)],
        asked: true,
      },
    ];
    for (const { other, stops, rows, lifts, asked } of cases) {
      const { ledger, original, instance, reconcile, restore } = await world();
      await instance("first").restrict({ ground: "legal-claims", categories: ["invoices"] });
      const stopped = instance("stopped", 1_000);
      // Its clock ahead of the one that stops: what it commits is dated after the intention.
      const ahead = instance("ahead", 5_000);
      stopped.before(() => other(ahead));
      stopped.dies();
      await expect(stops(stopped)).rejects.toThrow("the process died");
      await reconcile();
      expect((await changesOf(original)).map(({ id }) => id)).toEqual([
        "first-2",
        "ahead-2",
        ...(asked ? [expect.stringMatching(/^reconciled-/)] : []),
      ]);
      expect(await rowsOf(original)).toEqual(rows);
      expect((await liftsOf(original)).map(({ dedupeKey }) => dedupeKey)).toEqual(lifts);
      expect(await withdrawalsIn(ledger)).toEqual(["stopped-2:refused"]);
      const copy = await restore();
      expect(await rowsOf(copy)).toEqual(rows);
      expect((await liftsOf(copy)).map(({ dedupeKey }) => dedupeKey)).toEqual(lifts);
    }
  });

  it("calls off the lift announced after a restriction, on a copy that committed the two again in the other order, when the ground is restricted again", async () => {
    const { ledger, original, instance, restore } = await world();
    const app = instance("app");
    await app.restrict({ ground: "legal-claims" });
    app.clock.advance(MINUTE);
    await app.unrestrict({ notice: "7d" });
    // The ledger read the restriction commit: its entry lands after the announcement's.
    await seen(ledger, (await changesOf(original)).slice(0, 1));
    const copy = await restore();
    expect((await changesOf(copy)).map(({ id }) => id)).toEqual(["app-4", "app-2"]);
    expect(await liftsOf(copy)).toHaveLength(1);
    const again = await instanceOf(ledger, copy, "copy", 2 * MINUTE).restrict({
      ground: "legal-claims",
    });
    expect(again.eventTypes).toEqual(["ProcessingRestricted"]);
    expect(await liftsOf(copy)).toEqual([]);
  });

  it("leaves, on a copy restored from before them, the lifts announced that a lift at once did not take", async () => {
    for (const read of [0, 6]) {
      const { ledger, original, instance, restore } = await world();
      const app = instance("app");
      await app.restrict({ ground: "legal-claims", categories: ["invoices", "marketing"] });
      await app.restrict({ ground: "accuracy-contested", categories: ["invoices"] });
      app.clock.advance(MINUTE);
      await app.unrestrict({ ground: "legal-claims", notice: "7d", categories: ["invoices"] });
      await app.unrestrict({ ground: "legal-claims", notice: "7d", categories: ["marketing"] });
      await app.unrestrict({ ground: "accuracy-contested", notice: "7d" });
      app.clock.advance(MINUTE);
      // It takes the one category both grounds hold: one ground is left another, one nothing.
      await app.unrestrict({ notice: "given", categories: ["invoices"] });
      const held = { rows: await rowsOf(original), lifts: await liftsOf(original) };
      expect(held.rows).toEqual([expect.objectContaining({ category: "marketing" })]);
      expect(held.lifts.map(({ dedupeKey }) => dedupeKey)).toEqual([
        liftOf("legal-claims", "marketing"),
      ]);
      await seen(ledger, (await changesOf(original)).slice(0, read));
      const copy = await restore();
      expect({ rows: await rowsOf(copy), lifts: await liftsOf(copy) }).toEqual(held);
    }
  });

  it("leaves, on a copy, the lift announced of a ground while a lift of another leaves the person something of it, and none of a ground a lift of its categories left nothing of", async () => {
    const kept = await world();
    const app = kept.instance("app");
    for (const ground of ["legal-claims", "accuracy-contested", "unlawful-processing"] as const) {
      await app.restrict({ ground });
    }
    app.clock.advance(MINUTE);
    await app.unrestrict({ ground: "legal-claims", notice: "7d" });
    app.clock.advance(MINUTE);
    await app.unrestrict({ ground: "unlawful-processing", notice: "given" });
    const lifts = await liftsOf(kept.original);
    expect(lifts.map(({ dedupeKey }) => dedupeKey)).toEqual([liftOf("legal-claims", null)]);
    expect(await liftsOf(await kept.restore())).toEqual(lifts);

    const emptied = await world();
    const other = emptied.instance("other");
    await other.restrict({ ground: "legal-claims", categories: ["invoices"] });
    other.clock.advance(MINUTE);
    await other.unrestrict({ notice: "7d" });
    other.clock.advance(MINUTE);
    await other.unrestrict({ notice: "given", categories: ["invoices"] });
    expect(await liftsOf(emptied.original)).toEqual([]);
    const copy = await emptied.restore();
    expect(await rowsOf(copy)).toEqual([]);
    expect(await liftsOf(copy)).toEqual([]);
  });

  it("keeps, on a copy restored from before them, the change that overtook an intention and the one planned again after it, though the ledger read none commit", async () => {
    const { original, instance, restore } = await world();
    const ahead = instance("ahead", DAY);
    const other = instance("other");
    ahead.meanwhile(async () => {
      await other.restrict({ ground: "accuracy-contested" });
      ahead.clock.advance(DAY);
    });
    expect((await ahead.restrict({ ground: "legal-claims" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    const held = await rowsOf(original);
    expect(held).toEqual([
      { ground: "accuracy-contested", category: null, since: START.toISOString() },
      { ground: "legal-claims", category: null, since: at(2 * DAY) },
    ]);
    const copy = await restore();
    expect(await rowsOf(copy)).toEqual(held);
    expect((await changesOf(copy)).map(({ id }) => id)).toEqual(
      (await changesOf(original)).map(({ id }) => id),
    );
  });
});

// A restriction of a ground planned on a person who held nothing, as the ledger holds it.
const restrictionOf = (
  eventId: string,
  ground: RestrictionGround,
  forgottenAt: string,
): ForgetLedgerEntry & { readonly restriction: object } => ({
  personId: PERSON,
  categories: null,
  eventId,
  forgottenAt,
  reason: "requested",
  restriction: {
    type: "ProcessingRestricted",
    payload: {
      personId: PERSON,
      ground,
      categories: null,
      restrictions: [{ ground, categories: null, since: forgottenAt }],
    },
  },
});

describe("where the database stands by an intention of a change of restrictions", () => {
  it("commits again, as a copy does, an intention written before the restore it counted, though it stands past where the intention says", async () => {
    const { ledger, instance, restore } = await world();
    await instance("first").restrict({ ground: "legal-claims" });
    const copy = await restore();
    // Read late: the copy committed the restriction again since, and stands where this says.
    await ledger.append([
      {
        ...restrictionOf("late-1", "accuracy-contested", at(500)),
        committed: false,
        reached: { position: 1, generation: 0 },
      },
    ]);
    await reconciled(ledger, copy, true);
    expect((await changesOf(copy)).map(({ id }) => id)).toEqual(["first-2", "late-1"]);
  });

  it("commits again, as a copy does, a change the ledger read committing that the database lacks, though it says where the database stood", async () => {
    const { ledger, original, instance, reconcile } = await world();
    await instance("first").restrict({ ground: "legal-claims" });
    await ledger.append([
      {
        ...restrictionOf("seen-1", "accuracy-contested", at(500)),
        reached: { position: 0, generation: 0, restores: 0 },
      },
    ]);
    await reconcile();
    expect((await changesOf(original)).map(({ id }) => id)).toEqual(["first-2", "seen-1"]);
  });

  it("keeps, on a copy that took events before its reconciliation read the ledger, the restriction a clock ahead of the one that counted its restore answered, and withdraws nothing", async () => {
    const { ledger, original, instance } = await world();
    const b = instance("b");
    const a = instance("a", 50_000);
    await b.restrict({ ground: "legal-claims" });
    b.clock.advance(1_000);
    await b.unrestrict({ notice: "given" });
    await seen(ledger, await changesOf(original));
    // Answered, though the ledger never read its commit: dated after the restore is counted.
    await a.restrict({ ground: "legal-claims" });
    const copy = await memory().createStorage();
    const elsewhere = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    await reconciled(ledger, copy, true, {
      at: START.getTime() + 20_000,
      // The copy stands past where the intention says the database stood.
      meanwhile: async () => {
        for (const other of ["c-2", "c-3", "c-4"]) {
          await instanceOf(elsewhere, copy, other, 0, other).restrict({ ground: "legal-claims" });
        }
      },
    });
    expect(await rowsOf(copy)).toEqual(await rowsOf(original));
    expect(await rowsOf(copy)).toEqual([
      { ground: "legal-claims", category: null, since: at(50_000) },
    ]);
    expect(await withdrawalsIn(ledger)).toEqual([]);
  });
});

// A lift of a ground planned where the person held it alone, as a ledger elsewhere holds it.
const liftOfAlone = (eventId: string, ground: RestrictionGround, forgottenAt: string) =>
  ({
    personId: PERSON,
    categories: null,
    eventId,
    forgottenAt,
    reason: "requested",
    restriction: {
      type: "ProcessingRestrictionLifted",
      payload: { personId: PERSON, grounds: [ground], categories: null, restrictions: [] },
    },
  }) satisfies ForgetLedgerEntry;

describe("an entry of the ledger that names the change of restrictions it stands for", () => {
  it("commits the lift a hand applied whose process stopped between its record and its commit, though the person holds more than where it was planned, and refuses nothing", async () => {
    const { ledger, original, instance, reconcile } = await world();
    const app = instance("app");
    await app.restrict({ ground: "legal-claims" });
    await app.restrict({ ground: "accuracy-contested" });
    await seen(ledger, await changesOf(original));
    const clock = createFixedClock(new Date(START.getTime() + DAY));
    const ids = createSequentialIdGenerator({ prefix: "hand" });
    const records = createApplicationRecords({
      intentions: intentionsOf(ledger, original, ids, clock),
      ledger,
      ids,
      clock,
      logger: silentLogger,
    });
    await expect(
      applyEntryAgain({
        storage: { ...original, transact: () => Promise.reject(new Error("the process died")) },
        intentions: records.intentions,
        ids,
        clock,
        logger: silentLogger,
        concurrencyRetries: 1,
        categories,
        recipients: NO_RECIPIENTS,
        batchSize: 10,
        retentionDue: NEVER_DUE,
        redactions: undefined,
        ledger,
        entry: liftOfAlone("elsewhere-1", "legal-claims", at(10_000)),
        record: true,
      }),
    ).rejects.toThrow("the process died");
    await reconcile();
    expect((await changesOf(original)).map(({ id }) => id)).toEqual([
      "app-2",
      "app-4",
      "elsewhere-1",
    ]);
    expect(await restrictedOf(original)).toEqual([
      { ground: "accuracy-contested", category: null },
    ]);
    expect(await original.checkpointStore.get(refusalRowOf("elsewhere-1"))).toBe(0);
    expect(await withdrawalsIn(ledger)).toEqual([]);
  });

  it("commits the lift the ledger read committing that a copy carried stands for, written where the database stands, though the person holds more than where it was planned", async () => {
    const { ledger, original, instance, reconcile } = await world();
    const app = instance("app");
    await app.restrict({ ground: "legal-claims" });
    await app.restrict({ ground: "accuracy-contested" });
    await seen(ledger, await changesOf(original));
    await ledger.append([
      {
        ...entryAgain(liftOfAlone("lift-1", "legal-claims", at(10_000)), {
          eventId: "carried-1",
          forgottenAt: at(DAY),
        }),
        committed: false,
        reached: await standOf(original),
      },
    ]);
    await reconcile();
    expect((await changesOf(original)).map(({ id }) => id)).toEqual(["app-2", "app-4", "lift-1"]);
    expect(await restrictedOf(original)).toEqual([
      { ground: "accuracy-contested", category: null },
    ]);
    expect(await withdrawalsIn(ledger)).toEqual([]);
  });
});

describe("a change of restrictions applied again", () => {
  const applying = async () => {
    const storage = await memory().createStorage();
    const recorded: ForgetLedgerEntry[] = [];
    const withdrawn: string[] = [];
    const { logger, entries: logs } = createRecordingLogger();
    const apply = (
      entry: ForgetLedgerEntry,
      how: { readonly record: boolean; readonly stands?: "written" | "behind" },
    ) =>
      applyEntryAgain({
        storage,
        intentions: {
          ...intentionsOf(
            createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT),
            storage,
            createSequentialIdGenerator({ prefix: "intention" }),
            createFixedClock(new Date(RECONCILED_AT)),
          ),
          record: async (made) => {
            recorded.push(made);
          },
          withdraw: async ({ eventId }) => {
            withdrawn.push(eventId);
          },
        },
        ids: createSequentialIdGenerator({ prefix: "again" }),
        clock: createFixedClock(new Date(RECONCILED_AT)),
        logger,
        concurrencyRetries: 1,
        categories,
        recipients: NO_RECIPIENTS,
        batchSize: 10,
        retentionDue: NEVER_DUE,
        redactions: undefined,
        ledger: null,
        entry,
        ...how,
      });
    return { storage, recorded, withdrawn, logs, apply };
  };

  it("is recorded first when it comes from elsewhere than a ledger, once found due, and not at all when a later change is held", async () => {
    const { storage, recorded, apply } = await applying();
    const later = {
      ...restrictionOf("e-2", "accuracy-contested", at(500)),
      reached: { position: 7, generation: 0 },
    };
    expect(await apply(later, { record: true })).toBe("restriction");
    // Where the database stands now is what the record says, not where the entry was written.
    expect(recorded).toEqual([restrictionOf("e-2", "accuracy-contested", at(500))]);
    expect(await apply(restrictionOf("e-1", "legal-claims", at(0)), { record: true })).toBeNull();
    expect(recorded).toHaveLength(1);
    expect((await changesOf(storage)).map(({ id }) => id)).toEqual(["e-2"]);
  });

  it("withdraws in the ledger an intention the database refuses, read from the ledger, and no change read committing nor one applied by hand", async () => {
    const { storage, withdrawn, apply } = await applying();
    const refused = { ...restrictionOf("e-1", "legal-claims", at(0)), committed: false as const };
    await storage.checkpointStore.set(refusalRowOf("e-1"), START.getTime());
    expect(await apply(refused, { record: true })).toBeNull();
    expect(await apply(restrictionOf("e-1", "legal-claims", at(0)), { record: false })).toBeNull();
    expect(withdrawn).toEqual([]);
    expect(await apply(refused, { record: false })).toBeNull();
    expect(withdrawn).toEqual(["e-1"]);
  });

  it("says in its log the restriction asked again in place of an intention another change overtook, and nothing of it otherwise", async () => {
    const { storage, logs, apply } = await applying();
    const committed = { message: "restriction committed again from the forget ledger" };
    expect(await apply(restrictionOf("e-1", "legal-claims", at(0)), { record: false })).toBe(
      "restriction",
    );
    expect(logs.filter(({ message }) => message === committed.message)).toEqual([
      {
        level: "info",
        ...committed,
        fields: { personId: PERSON, eventId: "e-1", eventType: "ProcessingRestricted" },
      },
    ]);
    // Planned where the person held nothing, which they no longer do.
    const overtaken = {
      ...restrictionOf("e-2", "accuracy-contested", at(500)),
      committed: false as const,
      reached: { position: 0, generation: 0 },
    };
    expect(await apply(overtaken, { record: false, stands: "written" })).toBe("restriction");
    const [, asked] = await changesOf(storage);
    expect(asked?.id).not.toBe("e-2");
    expect(logs.filter(({ message }) => message === committed.message).at(-1)?.fields).toEqual({
      personId: PERSON,
      eventId: "e-2",
      eventType: "ProcessingRestricted",
      askedAgainAs: asked?.id,
    });
  });
});

type Change =
  | {
      readonly kind: "restrict";
      readonly ground: RestrictionGround;
      readonly categories: readonly string[] | null;
    }
  | {
      readonly kind: "lift" | "announce";
      readonly ground: RestrictionGround | null;
      readonly categories: readonly string[] | null;
    };

interface Step {
  readonly instance: 0 | 1;
  readonly change: Change;
  // Whether it commits, its process stops before its commit, or the other instance commits `other`
  // between its intention and its transaction.
  readonly fate: "commits" | "stops" | "overtaken";
  readonly other: Change;
  // How long after the step before it, on every clock.
  readonly wait: number;
}

interface Scenario {
  // How far ahead of the first instance's clock the second's is.
  readonly ahead: number;
  readonly steps: readonly Step[];
  // How many of the steps the copy restored holds.
  readonly copied: number;
}

const named = (categories: readonly string[] | null) => (categories === null ? {} : { categories });

const made = (instance: Instance, change: Change): Promise<unknown> =>
  change.kind === "restrict"
    ? instance.restrict({ ground: change.ground, ...named(change.categories) })
    : instance.unrestrict({
        notice: change.kind === "lift" ? "given" : "7d",
        ...(change.ground === null ? {} : { ground: change.ground }),
        ...named(change.categories),
      });

// The scenario's first `steps` played on `storage`: the ledger reads the first `read` commits,
// each as it happens, or all of them once the last step is done when they land `late`.
const played = async (
  ledger: ForgetLedger,
  storage: Storage,
  { ahead, steps }: Scenario,
  upTo: number,
  read: number,
  late: boolean,
): Promise<number> => {
  const instances = [
    instanceOf(ledger, storage, "a"),
    instanceOf(ledger, storage, "b", ahead),
  ] as const;
  let committed = 0;
  const waiting: StoredEvent[] = [];
  for (const step of steps.slice(0, upTo)) {
    for (const each of instances) each.clock.advance(step.wait);
    const own = instances[step.instance];
    const other = instances[step.instance === 0 ? 1 : 0];
    if (step.fate === "overtaken") own.meanwhile(() => made(other, step.other).catch(refused));
    if (step.fate === "stops") own.dies();
    await made(own, step.change).catch(refused);
    own.settle();
    const changes = await changesOf(storage);
    for (const event of changes.slice(committed)) {
      if (committed < read) {
        if (late) waiting.push(event);
        else await seen(ledger, [event]);
      }
      committed += 1;
    }
  }
  await seen(ledger, waiting);
  return committed;
};

// What a step is refused with, or stops with: any other failure fails the run.
const refused = (error: unknown): void => {
  if (error instanceof ValidationError) return;
  if (error instanceof Error && error.message === "the process died") return;
  throw error;
};

// The person's restrictions, each since when, and the lifts announced that would lift something of
// them: one of a category the person no longer holds finds nothing when it comes due, and any
// restriction of that category since would have called it off.
const heldBy = async (storage: Storage) => {
  const rows = await rowsOf(storage);
  const lifts = (await liftsOf(storage)).filter(({ dedupeKey }) => {
    const [, ground, category] = JSON.parse(dedupeKey.slice(LIFT_KEY.length));
    return rows.some(
      (row) => row.ground === ground && (category === null || row.category === category),
    );
  });
  return { restrictions: rows, lifts };
};

// What the queries of the database's read models leave out of the person: what the read side
// keeps from the stream, read from its start.
const leftOutOf = async (storage: Storage) => {
  let reached = 0;
  let held: readonly Pick<ProcessingRestriction, "ground" | "categories">[] = [];
  const store: RestrictedPersonsStore = {
    advance: async (_person, position) => {
      if (position < reached) return false;
      reached = position;
      return true;
    },
    clear: async () => {},
    request: async (_person, restrictions) => {
      held = restrictions;
    },
  };
  for (const event of await changesOf(storage)) await applyToRestrictedPersons(store, event);
  return held
    .flatMap(({ ground, categories }) =>
      (categories ?? [null]).map((category) => ({ ground, category })),
    )
    .sort((a, b) => `${a.ground}/${a.category}`.localeCompare(`${b.ground}/${b.category}`));
};

const restrictedOf = async (storage: Storage) =>
  (await rowsOf(storage)).map(({ ground, category }) => ({ ground, category }));

// The database the sequence was played on, reconciled, and a copy from before some of it restored
// and reconciled, hold the same, for every number of its commits the ledger read, as they happened
// or after every other entry.
const restoresWhatWasHeld = async (sequence: Scenario): Promise<void> => {
  let commits = 0;
  let held: Awaited<ReturnType<typeof heldBy>> | null = null;
  for (const late of [false, true]) {
    for (let read = 0; read <= commits; read += 1) {
      const ledger = createMemoryForgetLedgers({ now: () => START.getTime() }).ledgerOf(
        DEFAULT_TENANT,
      );
      const original = await memory().createStorage();
      commits = await played(ledger, original, sequence, sequence.steps.length, read, late);
      await reconciled(ledger, original);
      // What the ledger read of its commits changes nothing of what the database holds.
      held ??= await heldBy(original);
      expect(await heldBy(original)).toEqual(held);
      expect(await leftOutOf(original)).toEqual(await restrictedOf(original));
      const copy = await memory().createStorage();
      const elsewhere = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
      await played(elsewhere, copy, sequence, sequence.copied, 0, false);
      await reconciled(ledger, copy, true);
      expect(await heldBy(copy)).toEqual(held);
      expect(await leftOutOf(copy)).toEqual(await restrictedOf(copy));
    }
  }
};

// Only a restriction ever stops before its commit.
const restrictionsStopping = (sequence: Scenario): Scenario => ({
  ...sequence,
  steps: sequence.steps.map((each) =>
    each.fate === "stops" && each.change.kind !== "restrict" ? { ...each, fate: "commits" } : each,
  ),
});

// A copy restored before the database settled a restriction whose process stopped, which nothing
// tells whether it ever committed, holds every restriction the database held, or the whole of its
// ground, and no lift announced of a ground the database holds anything of, but those it holds
// too: what the read side leaves out is what the copy holds.
const restoresNoLess = async (sequence: Scenario): Promise<void> => {
  let commits = 0;
  for (const late of [false, true]) {
    for (let read = 0; read <= commits; read += 1) {
      const ledger = createMemoryForgetLedgers({ now: () => START.getTime() }).ledgerOf(
        DEFAULT_TENANT,
      );
      const original = await memory().createStorage();
      commits = await played(ledger, original, sequence, sequence.steps.length, read, late);
      const copy = await memory().createStorage();
      const elsewhere = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
      await played(elsewhere, copy, sequence, sequence.copied, 0, false);
      await reconciled(ledger, copy, true);
      expect(await leftOutOf(copy)).toEqual(await restrictedOf(copy));
      const rows = await rowsOf(copy);
      for (const held of await rowsOf(original)) {
        const whole = rows.some((row) => row.ground === held.ground && row.category === null);
        expect(rows).toContainEqual(
          expect.objectContaining({ ground: held.ground, category: whole ? null : held.category }),
        );
      }
      const announced = (await liftsOf(original)).map(({ dedupeKey }) => dedupeKey);
      const grounds = (await rowsOf(original)).map(({ ground }) => ground);
      for (const { dedupeKey } of (await heldBy(copy)).lifts) {
        const [, ground] = JSON.parse(dedupeKey.slice(LIFT_KEY.length)) as [string, string];
        if (grounds.some((held) => held === ground)) expect(announced).toContain(dedupeKey);
      }
    }
  }
};

const anyGround = fc.constantFrom<RestrictionGround>(
  "accuracy-contested",
  "unlawful-processing",
  "legal-claims",
);
const anyCategories = fc.constantFrom<readonly string[] | null>(
  null,
  null,
  ["invoices"],
  ["marketing"],
  ["invoices", "marketing"],
);
const anyChange: fc.Arbitrary<Change> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("restrict" as const),
      ground: anyGround,
      categories: anyCategories,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom("lift" as const, "announce" as const),
      ground: fc.option(anyGround, { nil: null }),
      categories: anyCategories,
    }),
  },
);
const anyStep: fc.Arbitrary<Step> = fc.record({
  instance: fc.constantFrom<0 | 1>(0, 1),
  change: anyChange,
  fate: fc.constantFrom<Step["fate"]>("commits", "commits", "stops", "overtaken"),
  other: anyChange,
  wait: fc.constantFrom(0, 1, 1_000, MINUTE),
});
const anySequence: fc.Arbitrary<Scenario> = fc
  .record({
    ahead: fc.constantFrom(-MINUTE, -1_000, -1, 0, 1, 1_000, MINUTE),
    steps: fc.array(anyStep, { minLength: 1, maxLength: 5 }),
    copied: fc.nat(5),
  })
  .map((drawn) => ({ ...drawn, copied: Math.min(drawn.copied, drawn.steps.length) }));

// Every run draws the same sequences, so one that fails is the change's doing, not the draw's.
// `BOUNDA_RESTRICTIONS_SEED` draws others and `BOUNDA_RESTRICTIONS_RUNS` more of them, to search
// wider. A failure prints its seed and its shrunk sequence: pin the sequence in `FOUND` once fixed.
const SEED = 409;
const DRAWN = {
  numRuns: Number(process.env.BOUNDA_RESTRICTIONS_RUNS ?? 300),
  seed: Number(process.env.BOUNDA_RESTRICTIONS_SEED ?? SEED),
};

describe("a restore of a copy from before a person's changes of restrictions", () => {
  it("leaves the person the grounds and the categories the database held, each since when, and the lifts announced of them, whichever of its commits the ledger read, and whenever they landed", async () => {
    await fc.assert(fc.asyncProperty(anySequence, restoresWhatWasHeld), DRAWN);
  }, 600_000);

  it("leaves the person every restriction the database held, and no lift announced it did not hold, when it is restored before the database settled a restriction whose process stopped", async () => {
    await fc.assert(fc.asyncProperty(anySequence.map(restrictionsStopping), restoresNoLess), DRAWN);
  }, 600_000);
});

const restricts = (ground: RestrictionGround, categories: readonly string[] | null = null) =>
  ({ kind: "restrict", ground, categories }) as const;
const lifts = (categories: readonly string[] | null = null) =>
  ({ kind: "lift", ground: null, categories }) as const;
const ANNOUNCES = { kind: "announce", ground: null, categories: null } as const;

// A step of the first instance that commits, unless said otherwise.
const does = (change: Change, step: Partial<Step> = {}): Step => ({
  instance: 0,
  change,
  fate: "commits",
  other: lifts(),
  wait: 0,
  ...step,
});

// What the properties found, each fixed in the runtime and kept here as it was found: the second
// instance's clock a minute behind the first's.
const FOUND: readonly (readonly [found: string, steps: readonly Step[], copied?: number])[] = [
  [
    "a restriction of a category that stopped, the whole ground restricted and everything lifted since",
    [
      does(restricts("accuracy-contested")),
      does(restricts("unlawful-processing", ["invoices"]), { instance: 1, fate: "stops" }),
      does(restricts("unlawful-processing")),
      does(lifts()),
    ],
  ],
  [
    "a lift that stopped, and an announcement since",
    [does(restricts("accuracy-contested")), does(lifts(), { fate: "stops" }), does(ANNOUNCES)],
  ],
  [
    "a ground lifted and restricted again, read after a later restriction of another",
    [
      does(restricts("accuracy-contested")),
      does(lifts()),
      does(restricts("accuracy-contested")),
      does(restricts("unlawful-processing")),
    ],
  ],
  [
    "a restriction overtaken by the restriction again of what a lift before it took",
    [
      does(restricts("legal-claims")),
      does(lifts()),
      does(restricts("accuracy-contested"), {
        fate: "overtaken",
        other: restricts("legal-claims"),
      }),
    ],
  ],
  [
    "a restriction that calls an announced lift off, read after a later restriction of another ground",
    [
      does(restricts("unlawful-processing")),
      does(ANNOUNCES),
      does(restricts("unlawful-processing")),
      does(restricts("accuracy-contested")),
    ],
  ],
  [
    "a lift of more categories than the person holds, after its announcement",
    [
      does(restricts("accuracy-contested", ["marketing"])),
      does(ANNOUNCES),
      does(lifts(["invoices", "marketing"])),
    ],
  ],
  [
    "a ground the copy holds as a whole, lifted and restricted of one category since",
    [
      does(restricts("accuracy-contested")),
      does(lifts()),
      does(restricts("accuracy-contested", ["marketing"])),
    ],
    1,
  ],
  [
    "a lift that overtook the restriction of a category, read after the restriction planned again",
    [
      does(restricts("accuracy-contested"), {
        fate: "overtaken",
        other: restricts("unlawful-processing", ["marketing"]),
      }),
      does(restricts("unlawful-processing", ["invoices"]), { fate: "overtaken" }),
      does(restricts("accuracy-contested")),
    ],
  ],
  [
    "a category added a second after another of its ground",
    [
      does(restricts("legal-claims", ["invoices"])),
      does(restricts("legal-claims", ["invoices", "marketing"]), { wait: 1_000 }),
    ],
  ],
  [
    "a category the copy holds, lifted and restricted again a minute later by what overtook a restriction",
    [
      does(restricts("accuracy-contested", ["marketing"])),
      does(lifts()),
      does(restricts("legal-claims"), {
        instance: 1,
        fate: "overtaken",
        other: restricts("accuracy-contested", ["marketing"]),
        wait: MINUTE,
      }),
      does(restricts("legal-claims")),
    ],
    1,
  ],
  [
    "a restriction that stopped, dated after the restriction of another ground committed since",
    [
      does(restricts("accuracy-contested")),
      does(restricts("legal-claims"), { instance: 1, fate: "stops" }),
      does(restricts("unlawful-processing")),
    ],
  ],
  [
    "a category restricted beside another its ground held already",
    [
      does(restricts("legal-claims", ["invoices"])),
      does(restricts("legal-claims", ["invoices", "marketing"])),
    ],
  ],
  [
    "a restriction of a ground that stopped, before its categories were restricted, announced to lift and lifted",
    [
      does(restricts("unlawful-processing"), { fate: "stops" }),
      does(restricts("unlawful-processing", ["invoices", "marketing"])),
      does(ANNOUNCES),
      does(lifts(["invoices", "marketing"])),
    ],
  ],
  [
    "a restriction of a ground that stopped, before its categories were restricted and a lift of them was overtaken by its announcement",
    [
      does(restricts("legal-claims"), { fate: "stops" }),
      does(restricts("legal-claims", ["invoices", "marketing"])),
      does(lifts(["invoices", "marketing"]), { fate: "overtaken", other: ANNOUNCES }),
    ],
  ],
  [
    "a restriction that stopped, dated after the restriction a minute later of a category of a ground lifted before both",
    [
      does(restricts("accuracy-contested")),
      does(lifts()),
      does(restricts("unlawful-processing"), { instance: 1, fate: "stops" }),
      does(restricts("accuracy-contested", ["marketing"]), { instance: 1, wait: MINUTE }),
    ],
  ],
];

describe("a sequence of changes of restrictions the properties found", () => {
  const found = FOUND.map(([name, steps, copied = 0]) => ({ name, steps, copied }));
  it.each(found)("restores what the database held after $name", async ({ steps, copied }) => {
    const sequence = { ahead: -MINUTE, steps, copied };
    await restoresWhatWasHeld(sequence);
    await restoresNoLess(restrictionsStopping(sequence));
  });
});
