import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { NamedRestriction } from "../../adapter/storage/person-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ScheduledClaimLostError, ValidationError } from "../../contracts/errors.ts";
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
  LIFT_RESTRICTION_COMMAND,
  type LiftRestrictionPayload,
  liftAnnounced,
  liftRestrictionKey,
  restrictAgain,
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
  replaces: readonly string[] = [],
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
    replaces,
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

  it("stands an announcement no longer on the grounds and categories of one that names it as replaced, and on every other", () => {
    const named = [
      row("r-1", "legal-claims", "marketing"),
      row("r-1", "legal-claims", "invoices"),
      row("r-2", "accuracy-contested"),
    ];
    const changes = [
      restricted("r-1", "legal-claims", ["marketing", "invoices"]),
      restricted("r-2", "accuracy-contested"),
      announced("a-1", named),
      announced("a-2", named.slice(0, 2), ["marketing", "invoices"]),
      announced("a-3", named.slice(0, 1), ["marketing"], at(2 * DAY), ["a-1", "a-2"]),
      announced("a-4", named.slice(2), null, at(3 * DAY), ["a-1"]),
    ];
    const standing = [
      ["a-1", "legal-claims", null],
      ["a-2", "legal-claims", "invoices"],
      ["a-3", "legal-claims", "marketing"],
      ["a-4", "accuracy-contested", null],
    ];
    for (const read of [changes, [...changes].reverse()]) {
      expect(
        inOrder(
          restrictionsAfter(read).announced.map(({ announcement, ground, category }) => [
            announcement,
            ground,
            category,
          ]),
        ),
      ).toEqual(standing);
    }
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

  it("lifts, with the lift that holds a ground and category, what every lift announced of them named", () => {
    const invoices = row("r-1", "legal-claims", "invoices");
    const last = { ...lift("a-1", at(2 * DAY)), lifts: [invoices] };
    const sooner = {
      ...lift("a-2", at(DAY)),
      lifts: [invoices, row("r-2", "legal-claims", "marketing")],
    };
    const held = [{ ...last, lifts: sooner.lifts }];
    expect(scheduledLifts([last, sooner])).toEqual(held);
    expect(scheduledLifts([sooner, last])).toEqual(held);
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

type LedgerEntry = Parameters<typeof restrictAgain>[0]["entry"];

// An instance of the app on `storage`, with its own ids and its own clock, `ahead` of the others'.
const instanceOf = (storage: Storage, name: string, ahead = 0) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  let meanwhile: (() => Promise<unknown>) | undefined;
  let dying = false;
  const recorded: LedgerEntry[] = [];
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
      record: async (entry: unknown) => {
        recorded.push(entry as LedgerEntry);
        const run = meanwhile;
        meanwhile = undefined;
        await run?.();
      },
    },
    portOf: (port: string) => port,
  };
  return {
    clock,
    // The entries it wrote to the ledger, each before its transaction.
    recorded,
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

// The worker's pass: it claims the lifts due on its clock, runs each and completes its entry, after
// `between` when another change lands between the two.
const work = async (
  storage: Storage,
  worker: Instance,
  between?: () => Promise<unknown>,
): Promise<void> => {
  const due = await storage.scheduler.claimDue({
    now: worker.clock.now(),
    limit: 50,
    leaseMs: MINUTE,
  });
  for (const entry of due) {
    if (entry.command.type !== LIFT_RESTRICTION_COMMAND) continue;
    await worker.lift(entry);
    await between?.();
    try {
      await storage.scheduler.complete(entry);
    } catch (error) {
      if (!(error instanceof ScheduledClaimLostError)) throw error;
    }
  }
};

// The reconciliation's commit of an entry of the ledger, on the instance's clock.
const again = (storage: Storage, { clock }: Instance, entry: LedgerEntry) =>
  restrictAgain({
    storage,
    ids: createSequentialIdGenerator({ prefix: "again" }),
    clock,
    concurrencyRetries: 2,
    entry,
    portOf: (port) => port,
  });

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

const eventsOf = async (storage: Storage) =>
  (await storage.eventStore.load({ aggregateType: BOUNDA_AGGREGATE, aggregateId: PERSON })).events;

// The lifts the scheduler is to hold, by the changes read.
const liftsSaidBy = (changes: Changes) =>
  inOrder(
    scheduledLifts(restrictionsAfter(changes).announced).map(
      ({ announcement, ground, category, liftsAt }) => ({
        dedupeKey: liftRestrictionKey(PERSON, ground, category),
        executeAt: liftsAt,
        announcement,
      }),
    ),
  );

// The person's rows and the lifts the scheduler holds of them are what their stream says, read in
// either order.
const holdsWhatItsStreamSays = async (storage: Storage): Promise<void> => {
  const events = await eventsOf(storage);
  for (const changes of [events, [...events].reverse()]) {
    expect(await rowsOf(storage)).toEqual(
      inOrder(
        restrictionsAfter(changes).rows.map(({ ground, category, by, since }) => ({
          ground,
          category,
          by,
          since,
        })),
      ),
    );
    expect(await liftsOf(storage)).toEqual(liftsSaidBy(changes));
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
      readonly notice: "1d" | "3d" | "7d";
    }
  // The worker's pass over the lifts due so many days later.
  | { readonly kind: "due"; readonly days: number };

interface Step {
  readonly instance: 0 | 1;
  readonly change: Change;
  // Whether it commits, its process stops before its commit, or the other instance commits `other`
  // between its intention and its transaction or, for a lift come due, between its commit and the
  // worker completing its entry.
  readonly fate: "commits" | "stops" | "overtaken" | "beforeComplete";
  readonly other: Exclude<Change, { readonly kind: "due" }>;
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
const made = async (
  storage: Storage,
  instance: Instance,
  change: Change,
  between?: () => Promise<unknown>,
): Promise<void> => {
  try {
    if (change.kind === "due") await work(storage, instance, between);
    else if (change.kind === "restrict") {
      await instance.restrict({ ground: change.ground, ...named(change.categories) });
    } else {
      await instance.unrestrict({
        notice: change.kind === "lift" ? "given" : change.notice,
        ...(change.ground === null ? {} : { ground: change.ground }),
        ...named(change.categories),
      });
    }
  } catch (error) {
    if (error instanceof ValidationError) return;
    if (!(error instanceof Error) || error.message !== DIED) throw error;
  }
};

const holdsItsStreamThroughout = async ({ ahead, steps }: Scenario): Promise<void> => {
  const storage = await memory().createStorage();
  const instances = [instanceOf(storage, "a"), instanceOf(storage, "b", ahead)] as const;
  for (const step of steps) {
    const wait = step.change.kind === "due" ? step.change.days * DAY : step.wait;
    for (const each of instances) each.clock.advance(wait);
    const own = instances[step.instance];
    const beside = instances[step.instance === 0 ? 1 : 0];
    const meanwhile = () => made(storage, beside, step.other);
    if (step.fate === "overtaken") own.meanwhile(meanwhile);
    if (step.fate === "stops") own.dies();
    await made(storage, own, step.change, step.fate === "beforeComplete" ? meanwhile : undefined);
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
const anyChangeMade = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("restrict" as const),
      ground: anyGround,
      categories: anyCategories,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constantFrom("lift" as const, "announce" as const, "announce" as const),
      ground: fc.option(anyGround, { nil: null }),
      categories: anyCategories,
      notice: fc.constantFrom("1d" as const, "3d" as const, "7d" as const),
    }),
  },
);
const anyChange: fc.Arbitrary<Change> = fc.oneof(
  { weight: 3, arbitrary: anyChangeMade },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("due" as const), days: fc.constantFrom(1, 2, 4, 8) }),
  },
);
const anyStep: fc.Arbitrary<Step> = fc.record({
  instance: fc.constantFrom<0 | 1>(0, 1),
  change: anyChange,
  fate: fc.constantFrom<Step["fate"]>("commits", "commits", "stops", "overtaken", "beforeComplete"),
  other: anyChangeMade,
  wait: fc.constantFrom(0, 1, 1_000, MINUTE),
});
const anySequence: fc.Arbitrary<Scenario> = fc.record({
  ahead: fc.constantFrom(-MINUTE, -1_000, -1, 0, 1, 1_000, MINUTE),
  steps: fc.array(anyStep, { minLength: 1, maxLength: 7 }),
});

// Every run draws the same sequences, so one that fails is the change's doing, not the draw's.
// `BOUNDA_RESTRICTIONS_SEED` draws others and `BOUNDA_RESTRICTIONS_RUNS` more of them, to search
// wider. A failure prints its seed and its shrunk sequence.
const DRAWN = {
  numRuns: Number(process.env.BOUNDA_RESTRICTIONS_RUNS ?? 300),
  seed: Number(process.env.BOUNDA_RESTRICTIONS_SEED ?? 409),
};

describe("a person's restrictions after changes two instances make at once", () => {
  it("are, with the lifts the scheduler holds of them, what the events of their stream say, after every change and every lift come due, whichever stopped or was overtaken", async () => {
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

describe("a lift announced again", () => {
  it("takes the place of the one announced before of its ground and category, which it names, and lifts when it says", async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "10d" });
    await app.unrestrict({ notice: "1d" });
    const [, first, second] = await eventsOf(storage);
    expect(second?.payload).toMatchObject({ replaces: [first?.id] });
    expect(await liftsOf(storage)).toEqual([
      {
        dedupeKey: liftRestrictionKey(PERSON, "legal-claims", null),
        executeAt: at(DAY),
        announcement: second?.id,
      },
    ]);
    await holdsWhatItsStreamSays(storage);
    app.clock.advance(DAY);
    await work(storage, app);
    expect(await rowsOf(storage)).toEqual([]);
    expect(await liftsOf(storage)).toEqual([]);
  });
});

describe("the lifts announced that a change names", () => {
  // Of legal-claims as a whole with unlawful-processing, of each of its two categories, and of the
  // one category of unlawful-processing: five lifts, of which the last change sees them all.
  const announcedBeside = async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    await app.restrict({ ground: "legal-claims", categories: ["invoices", "marketing"] });
    await app.restrict({ ground: "unlawful-processing", categories: ["marketing"] });
    await app.unrestrict({ notice: "10d" });
    for (const [ground, category] of [
      ["legal-claims", "marketing"],
      ["legal-claims", "invoices"],
      ["unlawful-processing", "marketing"],
    ] as const) {
      await app.unrestrict({ ground, notice: "10d", categories: [category] });
    }
    const [, , whole, marketing, invoices] = (await eventsOf(storage)).map(({ id }) => id);
    return { storage, app, whole, marketing, invoices };
  };

  it("are, for an announcement, those of its own grounds and categories, in order, which lift when it says", async () => {
    const { storage, app, marketing, invoices } = await announcedBeside();
    await app.unrestrict({
      ground: "legal-claims",
      notice: "1d",
      categories: ["invoices", "marketing"],
    });
    expect((await eventsOf(storage)).at(-1)?.payload).toMatchObject({
      replaces: [invoices, marketing],
    });
    expect([invoices, marketing]).toEqual(["app-10", "app-8"]);
    await holdsWhatItsStreamSays(storage);
    app.clock.advance(DAY);
    await work(storage, app);
    expect((await rowsOf(storage)).map(({ ground }) => ground)).toEqual(["unlawful-processing"]);
    await holdsWhatItsStreamSays(storage);
  });

  it("are, for a restriction, those that stand on its ground, in order, whichever category they are of", async () => {
    const { storage, app, whole, marketing, invoices } = await announcedBeside();
    await app.restrict({ ground: "legal-claims", categories: ["invoices"] });
    expect((await eventsOf(storage)).at(-1)?.payload).toMatchObject({
      callsOff: [invoices, whole, marketing],
    });
    expect([invoices, whole, marketing]).toEqual(["app-10", "app-6", "app-8"]);
    await holdsWhatItsStreamSays(storage);
  });
});

describe("changes of a person's restrictions committed again", () => {
  it("leaves the scheduler what the events say once a restriction whose commit never happened calls off the lift announced meanwhile", async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    const stopped = instanceOf(storage, "stopped", 1_000);
    await app.restrict({ ground: "legal-claims", categories: ["invoices"] });
    stopped.dies();
    await expect(
      stopped.restrict({ ground: "legal-claims", categories: ["marketing"] }),
    ).rejects.toThrow(DIED);
    await app.unrestrict({ ground: "legal-claims", notice: "7d" });
    const [, announcement] = await eventsOf(storage);
    expect(await liftsOf(storage)).toHaveLength(1);
    const [intention] = stopped.recorded;
    expect(
      await again(storage, stopped, { ...(intention as LedgerEntry), committed: false }),
    ).toMatchObject({ type: "ProcessingRestricted", payload: { callsOff: [announcement?.id] } });
    expect(await liftsOf(storage)).toEqual([]);
    expect(liftsSaidBy(await eventsOf(storage))).toEqual([]);
    app.clock.advance(DAY);
    await app.unrestrict({ ground: "legal-claims", notice: "1d" });
    expect(await liftsOf(storage)).toEqual(liftsSaidBy(await eventsOf(storage)));
    app.clock.advance(DAY);
    await work(storage, app);
    expect(await rowsOf(storage)).toEqual([]);
  });

  it("lifts a restored person when the live one is, committing again the restriction that only called a lift off", async () => {
    const live = await memory().createStorage();
    const copy = await memory().createStorage();
    const app = instanceOf(live, "app");
    const restored = instanceOf(copy, "app");
    await app.restrict({ ground: "legal-claims" });
    await restored.restrict({ ground: "legal-claims" });
    app.clock.advance(1_000);
    await app.unrestrict({ ground: "legal-claims", notice: "30d" });
    app.clock.advance(DAY);
    await app.restrict({ ground: "legal-claims" });
    app.clock.advance(DAY);
    await app.unrestrict({ ground: "legal-claims", notice: "1d" });
    const since = app.recorded.slice(1);
    expect(since.map(({ restriction }) => restriction.type)).toEqual([
      "ProcessingRestrictionLiftAnnounced",
      "ProcessingRestricted",
      "ProcessingRestrictionLiftAnnounced",
    ]);
    restored.clock.advance(2 * DAY + 1_000);
    for (const entry of since) expect(await again(copy, restored, entry)).not.toBeNull();
    expect(await liftsOf(copy)).toEqual(await liftsOf(live));
    expect(await liftsOf(copy)).toHaveLength(1);
    for (const [storage, worker] of [
      [live, app],
      [copy, restored],
    ] as const) {
      worker.clock.advance(DAY);
      await work(storage, worker);
      expect(await rowsOf(storage)).toEqual([]);
    }
  });

  it("lifts what two announcements that did not see each other named, when the later of them says", async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    const stopped = instanceOf(storage, "stopped", 60 * MINUTE);
    await app.restrict({ ground: "legal-claims", categories: ["invoices"] });
    stopped.dies();
    await expect(stopped.unrestrict({ ground: "legal-claims", notice: "7d" })).rejects.toThrow(
      DIED,
    );
    await app.restrict({ ground: "legal-claims", categories: ["marketing"] });
    await app.unrestrict({ ground: "legal-claims", notice: "1d" });
    const intention = stopped.recorded[0] as LedgerEntry;
    expect(await again(storage, stopped, { ...intention, committed: false })).toMatchObject({
      type: "ProcessingRestrictionLiftAnnounced",
      payload: { replaces: [] },
    });
    expect(await liftsOf(storage)).toEqual([
      {
        dedupeKey: liftRestrictionKey(PERSON, "legal-claims", null),
        executeAt: at(60 * MINUTE + 7 * DAY),
        announcement: intention.eventId,
      },
    ]);
    app.clock.advance(DAY);
    await work(storage, app);
    expect(await rowsOf(storage)).toHaveLength(2);
    app.clock.advance(7 * DAY);
    await work(storage, app);
    expect(await rowsOf(storage)).toEqual([]);
    expect(await liftsOf(storage)).toEqual([]);
  });
});
