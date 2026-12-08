import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type {
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { RESTORE_COVERED, RESTORE_GENERATION } from "../shared/restores.ts";
import { unrecordedCategories } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { createForgetIntentions, type ForgetIntentions } from "./intention.ts";
import { ledgerEntries } from "./ledger-outbox.ts";
import { createForgetLedgerReconciliation, NEVER_DUE, standOf } from "./reconciliation.ts";
import { restrictProcessing, unrestrictProcessing } from "./restriction.ts";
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
const instanceOf = (ledger: ForgetLedger, storage: Storage, name: string, ahead = 0) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  const ids = createSequentialIdGenerator({ prefix: name });
  const recorded = intentionsOf(ledger, storage, ids, clock);
  let meanwhile: (() => Promise<unknown>) | undefined;
  let dying = false;
  const intentions: ForgetIntentions = {
    ...recorded,
    record: async (entry) => {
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
    personId: PERSON,
    categories,
    intentions,
    portOf: (port: string) => port,
  };
  return {
    clock,
    restrict: (options: RestrictOptions) => restrictProcessing({ ...base, options }),
    unrestrict: (options: UnrestrictOptions) => unrestrictProcessing({ ...base, options }),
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

// The reconciliation of `storage` with the ledger: of the database the changes were made on, or of
// a copy restored from before them, whose restore the app counted.
const reconciled = async (ledger: ForgetLedger, storage: Storage, restored = false) => {
  const at = restored ? RESTORED_AT : RECONCILED_AT;
  const clock = createFixedClock(new Date(at));
  const ids = createSequentialIdGenerator({ prefix: restored ? "restored" : "reconciled" });
  if (restored) {
    await storage.checkpointStore.set(RESTORE_COVERED, at);
    await storage.checkpointStore.set(RESTORE_GENERATION, 1_000);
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
      expect(await rowsOf(await restore())).toEqual(held);
    }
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
      const { original, instance, reconcile, restore } = await world();
      const first = instance("first");
      const other = instance("other", 10 * MINUTE);
      await before(first);
      other.meanwhile(() => meanwhile(first));
      expect(await change(other)).toMatchObject({ eventIds: [] });
      first.clock.advance(MINUTE);
      await after(first);
      const held = await rowsOf(original);
      const changes = (await changesOf(original)).map(({ id }) => id);
      await reconcile();
      expect(await rowsOf(original)).toEqual(held);
      expect((await changesOf(original)).map(({ id }) => id)).toEqual(changes);
      expect(await rowsOf(await restore())).toEqual(held);
    }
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
      const copy = await memory().createStorage();
      const elsewhere = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
      await played(elsewhere, copy, sequence, sequence.copied, 0, false);
      await reconciled(ledger, copy, true);
      expect(await heldBy(copy)).toEqual(held);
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
// ground, and no lift announced the database did not hold.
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
      const rows = await rowsOf(copy);
      for (const held of await rowsOf(original)) {
        const whole = rows.some((row) => row.ground === held.ground && row.category === null);
        expect(rows).toContainEqual(
          expect.objectContaining({ ground: held.ground, category: whole ? null : held.category }),
        );
      }
      const announced = (await liftsOf(original)).map(({ dedupeKey }) => dedupeKey);
      for (const { dedupeKey } of (await heldBy(copy)).lifts) {
        expect(announced).toContain(dedupeKey);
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

// Each run draws new sequences. A failure prints its seed and its shrunk sequence:
// `BOUNDA_RESTRICTIONS_SEED` runs that seed again; pin the sequence in `FOUND` once fixed.
// `BOUNDA_RESTRICTIONS_RUNS` searches wider.
const DRAWN = {
  numRuns: Number(process.env.BOUNDA_RESTRICTIONS_RUNS ?? 300),
  ...(process.env.BOUNDA_RESTRICTIONS_SEED === undefined
    ? {}
    : { seed: Number(process.env.BOUNDA_RESTRICTIONS_SEED) }),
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
];

describe("a sequence of changes of restrictions the properties found", () => {
  const found = FOUND.map(([name, steps, copied = 0]) => ({ name, steps, copied }));
  it.each(found)("restores what the database held after $name", async ({ steps, copied }) => {
    const sequence = { ahead: -MINUTE, steps, copied };
    await restoresWhatWasHeld(sequence);
    await restoresNoLess(restrictionsStopping(sequence));
  });
});
