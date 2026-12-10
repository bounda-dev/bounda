import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { NamedRestriction } from "../../adapter/storage/person-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type {
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "./categories.ts";
import {
  type LiftRestrictionPayload,
  liftAnnounced,
  liftRestrictionKey,
  restrictProcessing,
  unrestrictProcessing,
} from "./restriction.ts";
import {
  type AnnouncedLift,
  liftsAnnounced,
  names,
  restrictionsAfter,
  scheduledLifts,
} from "./restriction-changes.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PERSON = "c-1";
const DIED = "the process died";

const at = (ms: number): string => new Date(START.getTime() + ms).toISOString();

type Changes = Parameters<typeof restrictionsAfter>[0];

const restricted = (
  id: string,
  ground: RestrictionGround,
  categories: readonly string[] | null = null,
  callsOff: readonly string[] = [],
  timestamp = at(0),
): Changes[number] => ({
  id,
  type: "ProcessingRestricted",
  timestamp,
  payload: { personId: PERSON, ground, categories, callsOff, restrictions: [] },
});

const row = (
  by: string,
  ground: RestrictionGround,
  category: string | null = null,
): NamedRestriction => ({ by, ground, category });

const lifted = (id: string, lifts: readonly NamedRestriction[]): Changes[number] => ({
  id,
  type: "ProcessingRestrictionLifted",
  timestamp: at(0),
  payload: { personId: PERSON, grounds: [], categories: null, lifts, restrictions: [] },
});

const announced = (
  id: string,
  lifts: readonly NamedRestriction[],
  categories: readonly string[] | null = null,
  liftsAt = at(DAY),
): Changes[number] => ({
  id,
  type: "ProcessingRestrictionLiftAnnounced",
  timestamp: at(0),
  payload: {
    personId: PERSON,
    grounds: [...new Set(lifts.map(({ ground }) => ground))].sort(),
    categories,
    liftsAt,
    lifts,
  },
});

describe("restrictionsAfter", () => {
  it("holds the rows each restriction made, one per category or one for the person as a whole, since its event, until a lift names them", () => {
    const changes = [
      restricted("r-1", "legal-claims", ["marketing", "invoices"]),
      restricted("r-2", "legal-claims", ["marketing"], [], at(MINUTE)),
      restricted("r-3", "accuracy-contested"),
      { id: "f-1", type: "PersonalDataForgotten", timestamp: at(0), payload: {} },
      lifted("l-1", [
        row("r-1", "legal-claims", "marketing"),
        row("r-1", "accuracy-contested", "invoices"),
        row("r-3", "legal-claims"),
        row("r-9", "legal-claims", "invoices"),
      ]),
    ];
    const rows = [
      { ground: "legal-claims", category: "invoices", since: at(0), by: "r-1" },
      { ground: "legal-claims", category: "marketing", since: at(MINUTE), by: "r-2" },
      { ground: "accuracy-contested", category: null, since: at(0), by: "r-3" },
    ];
    expect(restrictionsAfter(changes)).toEqual({ rows, announced: [] });
    expect(restrictionsAfter([...changes].reverse()).rows).toEqual([...rows].reverse());
  });

  it("stands an announcement on each ground and category it announced for the rows it named there that are held, and no others", () => {
    const named = [
      row("r-1", "legal-claims", "marketing"),
      row("r-1", "legal-claims", "invoices"),
      row("r-2", "accuracy-contested"),
    ];
    const changes = [
      restricted("r-1", "legal-claims", ["marketing", "invoices"]),
      restricted("r-2", "accuracy-contested"),
      announced("a-1", named),
      announced("a-2", named.slice(0, 2), ["marketing", "invoices"], at(2 * DAY)),
      restricted("r-3", "legal-claims", ["marketing"]),
      lifted("l-1", [row("r-1", "legal-claims", "invoices")]),
    ];
    const standing = [
      {
        announcement: "a-1",
        ground: "accuracy-contested",
        category: null,
        liftsAt: at(DAY),
        lifts: [named[2]],
      },
      {
        announcement: "a-1",
        ground: "legal-claims",
        category: null,
        liftsAt: at(DAY),
        lifts: [named[0]],
      },
      {
        announcement: "a-2",
        ground: "legal-claims",
        category: "marketing",
        liftsAt: at(2 * DAY),
        lifts: [named[0]],
      },
    ];
    expect(restrictionsAfter(changes).announced).toEqual(standing);
    expect(restrictionsAfter([...changes].reverse()).announced).toEqual([
      standing[2],
      standing[0],
      standing[1],
    ]);
  });

  it("calls an announcement off on the ground of the restriction that names it, and on no other", () => {
    const named = [row("r-1", "legal-claims"), row("r-2", "accuracy-contested")];
    const changes = [
      restricted("r-1", "legal-claims"),
      restricted("r-2", "accuracy-contested"),
      announced("a-1", named),
      announced("a-2", named),
      restricted("r-3", "legal-claims", null, ["a-1"]),
      restricted("r-4", "unlawful-processing", null, ["a-2"]),
    ];
    expect(
      restrictionsAfter(changes).announced.map(({ announcement, ground }) => [
        announcement,
        ground,
      ]),
    ).toEqual([
      ["a-1", "accuracy-contested"],
      ["a-2", "accuracy-contested"],
      ["a-2", "legal-claims"],
    ]);
  });
});

describe("liftsAnnounced", () => {
  it("stands an announcement over the rows it named that the person holds, whichever change made them", () => {
    const named = [row("r-1", "legal-claims"), row("", "accuracy-contested", "marketing")];
    const changes = [announced("a-1", named)];
    expect(liftsAnnounced(changes, [])).toEqual([]);
    expect(liftsAnnounced(changes, [row("r-2", "legal-claims")])).toEqual([]);
    expect(
      liftsAnnounced(changes, [row("r-2", "legal-claims"), named[1] as NamedRestriction]),
    ).toEqual([
      {
        announcement: "a-1",
        ground: "accuracy-contested",
        category: null,
        liftsAt: at(DAY),
        lifts: [named[1]],
      },
    ]);
  });

  it("reads a change from before changes named what they found as one that names nothing", () => {
    const older = (type: string, payload: object): Changes[number] => ({
      id: type,
      type,
      timestamp: at(0),
      payload: { personId: PERSON, ...payload },
    });
    const changes = [
      older("ProcessingRestricted", { ground: "legal-claims", categories: null }),
      older("ProcessingRestrictionLiftAnnounced", {
        grounds: ["legal-claims"],
        categories: null,
        liftsAt: at(DAY),
      }),
      older("ProcessingRestrictionLifted", { grounds: ["legal-claims"], categories: null }),
    ];
    expect(restrictionsAfter(changes)).toEqual({
      rows: [{ ground: "legal-claims", category: null, since: at(0), by: "ProcessingRestricted" }],
      announced: [],
    });
  });
});

describe("names", () => {
  it("tells a row by its ground, its category and the change that made it, all three", () => {
    const named = names([row("r-1", "legal-claims", "marketing"), row("r-2", "legal-claims")]);
    expect(named(row("r-1", "legal-claims", "marketing"))).toBe(true);
    expect(named(row("r-2", "legal-claims"))).toBe(true);
    expect(named(row("r-2", "legal-claims", "marketing"))).toBe(false);
    expect(named(row("r-1", "accuracy-contested", "marketing"))).toBe(false);
    expect(named(row("r-1", "legal-claims"))).toBe(false);
  });
});

describe("scheduledLifts", () => {
  const lift = (
    announcement: string,
    liftsAt: string,
    ground: RestrictionGround = "legal-claims",
    category: string | null = null,
  ): AnnouncedLift => ({ announcement, ground, category, liftsAt, lifts: [] });

  it("holds, of each ground and category, the lift announced that comes due last, by its announcement's id between two due at once", () => {
    const whole = lift("a-2", at(2 * DAY));
    const marketing = lift("a-5", at(DAY), "legal-claims", "marketing");
    const other = lift("a-1", at(DAY), "accuracy-contested");
    expect(
      scheduledLifts([
        lift("a-1", at(DAY)),
        whole,
        lift("a-3", at(DAY)),
        lift("a-4", at(DAY), "legal-claims", "marketing"),
        marketing,
        lift("a-0", at(DAY), "legal-claims", "marketing"),
        other,
      ]),
    ).toEqual([whole, marketing, other]);
    expect(scheduledLifts([])).toEqual([]);
  });
});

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

// An instance of the app on `storage`, with its own ids and its own clock, `ahead` of the others'.
const instanceOf = (storage: Storage, name: string, ahead = 0) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  let meanwhile: (() => Promise<unknown>) | undefined;
  let dying = false;
  const live: Storage = {
    ...storage,
    transact: (work) => {
      if (!dying) return storage.transact(work);
      dying = false;
      return Promise.reject(new Error(DIED));
    },
  };
  const base = {
    storage: live,
    ids: createSequentialIdGenerator({ prefix: name }),
    clock,
    logger: silentLogger,
    concurrencyRetries: 2,
    personId: PERSON,
    intentions: {
      record: async () => {
        const run = meanwhile;
        meanwhile = undefined;
        await run?.();
      },
    },
    portOf: (port: string) => port,
  };
  return {
    clock,
    restrict: (options: RestrictOptions) => restrictProcessing({ ...base, categories, options }),
    unrestrict: (options: UnrestrictOptions) =>
      unrestrictProcessing({ ...base, categories, options }),
    // The worker's run of a lift come due, which it had claimed.
    lift: ({ command, context }: ScheduledCommand) =>
      liftAnnounced({ ...base, payload: command.payload as LiftRestrictionPayload, context }),
    // What runs once its next change wrote its intention, before its transaction: what another
    // instance commits between the two.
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

const inOrder = <Item>(items: readonly Item[]): readonly Item[] =>
  [...items].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

const rowsOf = async (storage: Storage) =>
  inOrder(
    (await storage.persons.restrictions(PERSON)).map(({ ground, category, by, since }) => ({
      ground,
      category,
      by,
      since,
    })),
  );

const liftsOf = async (storage: Storage) =>
  inOrder(
    (await storage.scheduler.list())
      .filter(({ dedupeKey }) => dedupeKey.startsWith("lift-restriction:"))
      .map(({ dedupeKey, executeAt, command }) => ({
        dedupeKey,
        executeAt,
        announcement: (command.payload as LiftRestrictionPayload).announcement,
      })),
  );

// The person's rows and the lifts the scheduler holds of them are what their stream says, read in
// either order.
const holdsWhatItsStreamSays = async (storage: Storage): Promise<void> => {
  const { events } = await storage.eventStore.load({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: PERSON,
  });
  for (const changes of [events, [...events].reverse()]) {
    const { rows, announced: standing } = restrictionsAfter(changes);
    expect(await rowsOf(storage)).toEqual(
      inOrder(rows.map(({ ground, category, by, since }) => ({ ground, category, by, since }))),
    );
    expect(await liftsOf(storage)).toEqual(
      inOrder(
        scheduledLifts(standing).map(({ announcement, ground, category, liftsAt }) => ({
          dedupeKey: liftRestrictionKey(PERSON, ground, category),
          executeAt: liftsAt,
          announcement,
        })),
      ),
    );
  }
};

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
}

const named = (chosen: readonly string[] | null) => (chosen === null ? {} : { categories: chosen });

// A refusal and a process that stopped are part of a sequence; any other failure fails the run.
const made = async (instance: Instance, change: Change): Promise<void> => {
  try {
    await (change.kind === "restrict"
      ? instance.restrict({ ground: change.ground, ...named(change.categories) })
      : instance.unrestrict({
          notice: change.kind === "lift" ? "given" : "7d",
          ...(change.ground === null ? {} : { ground: change.ground }),
          ...named(change.categories),
        }));
  } catch (error) {
    if (error instanceof ValidationError) return;
    if (!(error instanceof Error) || error.message !== DIED) throw error;
  }
};

const holdsItsStreamThroughout = async ({ ahead, steps }: Scenario): Promise<void> => {
  const storage = await memory().createStorage();
  const instances = [instanceOf(storage, "a"), instanceOf(storage, "b", ahead)] as const;
  for (const step of steps) {
    for (const each of instances) each.clock.advance(step.wait);
    const own = instances[step.instance];
    const beside = instances[step.instance === 0 ? 1 : 0];
    if (step.fate === "overtaken") own.meanwhile(() => made(beside, step.other));
    if (step.fate === "stops") own.dies();
    await made(own, step.change);
    own.settle();
    await holdsWhatItsStreamSays(storage);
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
const anySequence: fc.Arbitrary<Scenario> = fc.record({
  ahead: fc.constantFrom(-MINUTE, -1_000, -1, 0, 1, 1_000, MINUTE),
  steps: fc.array(anyStep, { minLength: 1, maxLength: 5 }),
});

// Every run draws the same sequences, so one that fails is the change's doing, not the draw's.
// `BOUNDA_RESTRICTIONS_SEED` draws others and `BOUNDA_RESTRICTIONS_RUNS` more of them, to search
// wider. A failure prints its seed and its shrunk sequence.
const DRAWN = {
  numRuns: Number(process.env.BOUNDA_RESTRICTIONS_RUNS ?? 300),
  seed: Number(process.env.BOUNDA_RESTRICTIONS_SEED ?? 409),
};

describe("a person's restrictions after changes two instances make at once", () => {
  it("are, with the lifts the scheduler holds of them, what the events of their stream say, after every change, whichever stopped or was overtaken", async () => {
    await fc.assert(fc.asyncProperty(anySequence, holdsItsStreamThroughout), DRAWN);
  }, 120_000);
});

describe("a lift come due and a restriction of its ground", () => {
  const announcedOn = async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    await app.restrict({ ground: "legal-claims" });
    app.clock.advance(MINUTE);
    await app.unrestrict({ notice: "7d" });
    const [claimed] = await storage.scheduler.list();
    return {
      storage,
      claimed: claimed as ScheduledCommand,
      worker: instanceOf(storage, "worker", 8 * DAY),
      other: instanceOf(storage, "other", 8 * DAY - 1_000),
    };
  };
  const first = { ground: "legal-claims", category: null, by: "app-2", since: at(0) };
  const second = { ...first, by: "other-2", since: at(8 * DAY - 1_000) };

  it("keeps the person restricted when the restriction commits between the lift's intention and its commit, the worker having claimed its entry", async () => {
    const { storage, claimed, worker, other } = await announcedOn();
    worker.meanwhile(async () => {
      expect((await other.restrict({ ground: "legal-claims" })).eventTypes).toEqual([
        "ProcessingRestricted",
      ]);
    });
    expect((await worker.lift(claimed)).eventIds).toEqual([]);
    expect(await rowsOf(storage)).toEqual([first, second]);
    expect(await liftsOf(storage)).toEqual([]);
    await holdsWhatItsStreamSays(storage);
  });

  it("keeps the person restricted when the restriction commits after the worker claimed the entry and before the lift plans", async () => {
    const { storage, claimed, worker, other } = await announcedOn();
    await other.restrict({ ground: "legal-claims" });
    expect((await worker.lift(claimed)).eventIds).toEqual([]);
    expect(await rowsOf(storage)).toEqual([first, second]);
    await holdsWhatItsStreamSays(storage);
  });

  it("lifts what the announcement named and keeps the restriction made after the lift committed", async () => {
    const { storage, claimed, worker, other } = await announcedOn();
    expect((await worker.lift(claimed)).eventTypes).toEqual(["ProcessingRestrictionLifted"]);
    expect(await rowsOf(storage)).toEqual([]);
    await other.restrict({ ground: "legal-claims" });
    expect(await rowsOf(storage)).toEqual([second]);
    await holdsWhatItsStreamSays(storage);
  });

  it("lifts nothing of a lift whose entry a later announcement took, though the worker had claimed it", async () => {
    const { storage, claimed, worker, other } = await announcedOn();
    await other.unrestrict({ notice: "7d" });
    expect((await worker.lift(claimed)).eventIds).toEqual([]);
    expect(await rowsOf(storage)).toEqual([first]);
    expect(await liftsOf(storage)).toEqual([
      {
        dedupeKey: liftRestrictionKey(PERSON, "legal-claims", null),
        executeAt: at(15 * DAY - 1_000),
        announcement: "other-2",
      },
    ]);
  });
});
