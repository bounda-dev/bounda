import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { NamedRestriction } from "../../adapter/storage/person-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ScheduledClaimLostError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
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
import type { AskedRestriction } from "./intention.ts";
import { restrictionEntry } from "./ledger-outbox.ts";
import {
  LIFT_RESTRICTION_COMMAND,
  type LiftRestrictionPayload,
  liftAnnounced,
  liftRestrictionKey,
  processingRestrictionsOf,
  restrictAgain,
  restrictProcessing,
  unrestrictProcessing,
} from "./restriction.ts";
import { restrictionCells } from "./restriction-cells.ts";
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

// What a change was asked: a lift at once without a notice, and one come due as the scheduler held
// it.
type Asked =
  | {
      readonly kind: "restrict";
      readonly ground: RestrictionGround;
      readonly categories: readonly string[] | null;
    }
  | {
      readonly kind: "lift";
      readonly ground: RestrictionGround | null;
      readonly categories: readonly string[] | null;
      readonly notice: number | null;
    }
  | { readonly kind: "due"; readonly payload: LiftRestrictionPayload };

interface Answer {
  readonly asked: Asked;
  // The event it answered with, `null` when it answered that nothing changed.
  readonly eventId: string | null;
  // How many changes the person's stream held when it answered.
  readonly after: number;
}

// An instance of the app on `storage`, with its own ids and its own clock, `ahead` of the others',
// which writes the restrictions it is asked to `ledger`, where every instance's lift reads them,
// and what it answers to `answers`.
const instanceOf = (
  storage: Storage,
  name: string,
  ahead = 0,
  ledger: LedgerEntry[] = [],
  answers: Answer[] = [],
) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  let meanwhile: (() => Promise<unknown>) | undefined;
  let dying: number | null = null;
  const recorded: LedgerEntry[] = [];
  const between = async (): Promise<void> => {
    const run = meanwhile;
    meanwhile = undefined;
    await run?.();
  };
  const live: Storage = {
    ...storage,
    transact: (work) => {
      if (dying === null) return storage.transact(work);
      dying -= 1;
      if (dying >= 0) return storage.transact(work);
      dying = null;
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
        ledger.push({ ...(entry as LedgerEntry), committed: false });
        await between();
      },
      asked: async (personId: string) => {
        const asked = ledger.filter((entry) => entry.personId === personId) as AskedRestriction[];
        await between();
        return asked;
      },
    },
    portOf: (port: string) => port,
  };
  const answering = async (
    asked: Asked,
    made: Promise<StoredDispatch>,
  ): Promise<StoredDispatch> => {
    const answer = await made;
    const [eventId = null] = answer.eventIds;
    answers.push({ asked, eventId, after: (await eventsOf(storage)).length });
    return answer;
  };
  return {
    clock,
    // The entries it wrote to the ledger, each before its transaction.
    recorded,
    restrict: (options: RestrictOptions) =>
      answering(
        { kind: "restrict", ground: options.ground, categories: options.categories ?? null },
        restrictProcessing({ ...base, categories, options }),
      ),
    unrestrict: (options: UnrestrictOptions) =>
      answering(
        {
          kind: "lift",
          ground: options.ground ?? null,
          categories: options.categories ?? null,
          notice:
            options.notice === "given" ? null : Number.parseInt(String(options.notice), 10) * DAY,
        },
        unrestrictProcessing({ ...base, categories, options }),
      ),
    // The worker's run of a lift come due, which it had claimed.
    lift: ({ command, context }: ScheduledCommand) => {
      const payload = command.payload as LiftRestrictionPayload;
      return answering({ kind: "due", payload }, liftAnnounced({ ...base, payload, context }));
    },
    // What runs once its next restriction wrote its intention, or its next lift read those asked,
    // before its transaction: what another instance commits between the two.
    meanwhile: (run: () => Promise<unknown>): void => {
      meanwhile = run;
    },
    // Its process stops at its next transaction, or once it made so many more.
    dies: (after = 0): void => {
      dying = after;
    },
    settle: (): void => {
      meanwhile = undefined;
      dying = null;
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

// The ledger as its reconciliation reads it, in its order: every restriction asked, as its
// intention wrote it, read committed where the stream holds its event, and every other change the
// stream holds, as the ledger read it committed.
const ledgerOf = (
  asked: readonly LedgerEntry[],
  events: readonly StoredEvent[],
): readonly LedgerEntry[] =>
  [
    ...asked.map(
      ({ committed: _, ...entry }): LedgerEntry =>
        events.some(({ id }) => id === entry.eventId) ? entry : { ...entry, committed: false },
    ),
    ...events
      .filter(({ id }) => !asked.some(({ eventId }) => eventId === id))
      .map((event) => restrictionEntry(event) as LedgerEntry),
  ].sort(
    (a, b) => a.forgottenAt.localeCompare(b.forgottenAt) || a.eventId.localeCompare(b.eventId),
  );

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

type Cells = readonly Pick<NamedRestriction, "ground" | "category">[];

const cellsOf = async (storage: Storage): Promise<Cells> =>
  inOrder(
    restrictionCells(await storage.persons.restrictions(PERSON)).map(({ ground, category }) => ({
      ground,
      category,
    })),
  );

// Whether the person is restricted on every ground and category of `answered`.
const noLessThan = (held: Cells, answered: Cells): boolean =>
  answered.every(({ ground, category }) =>
    held.some(
      (cell) => cell.ground === ground && (cell.category === null || cell.category === category),
    ),
  );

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

const announcementsOf = (lifts: readonly AnnouncedLift[]): readonly string[] =>
  [...new Set(lifts.map(({ announcement }) => announcement))].sort();

// The change a command makes of what those before it left, made alone after them, `null` when it
// finds nothing to lift. A restriction adds its rows whatever it finds.
const madeAfter = (
  before: Changes,
  asked: Asked,
  id: string,
  timestamp: string,
): Changes[number] | null => {
  const { rows, announced: standing } = restrictionsAfter(before);
  if (asked.kind === "restrict") {
    const callsOff = announcementsOf(standing.filter(({ ground }) => ground === asked.ground));
    return restricted(id, asked.ground, asked.categories, callsOff, timestamp);
  }
  if (asked.kind === "due") {
    const { announcement, ground, categories } = asked.payload;
    const due = scheduledLifts(standing).find(
      (lift) =>
        lift.announcement === announcement &&
        lift.ground === ground &&
        lift.category === (categories?.[0] ?? null),
    );
    return due === undefined ? null : lifted(id, due.lifts);
  }
  const on = rows.filter(({ ground }) => asked.ground === null || ground === asked.ground);
  if (asked.categories !== null && on.some(({ category }) => category === null)) return null;
  const lifts = on
    .filter(({ category }) => asked.categories?.some((name) => name === category) ?? true)
    .map(({ by, ground, category }) => ({ by, ground, category }));
  if (lifts.length === 0) return null;
  if (asked.notice === null) return lifted(id, lifts);
  const grounds = new Set(lifts.map(({ ground }) => ground));
  const cells: readonly (string | null)[] = asked.categories ?? [null];
  return announced(
    id,
    lifts,
    asked.categories,
    new Date(Date.parse(timestamp) + asked.notice).toISOString(),
    announcementsOf(
      standing.filter(({ ground, category }) => grounds.has(ground) && cells.includes(category)),
    ),
  );
};

// Whether a command made alone after the changes finds nothing to change: a restriction, that the
// person's cover its ground and categories and no lift is announced of the ground.
const changesNothingAfter = (before: Changes, asked: Asked): boolean => {
  if (asked.kind !== "restrict") return madeAfter(before, asked, "none", at(0)) === null;
  const { rows, announced: standing } = restrictionsAfter(before);
  const on = rows.filter(({ ground }) => ground === asked.ground);
  return (
    !standing.some(({ ground }) => ground === asked.ground) &&
    (on.some(({ category }) => category === null) ||
      (asked.categories?.every((name) => on.some(({ category }) => category === name)) ?? false))
  );
};

interface Named {
  readonly ground?: RestrictionGround;
  readonly categories?: readonly string[] | null;
  readonly callsOff?: readonly string[];
  readonly lifts?: readonly NamedRestriction[];
  readonly replaces?: readonly string[];
  readonly liftsAt?: string;
  readonly restrictions?: unknown;
}

// What the instances answered and left is a serial history of their changes: every event of the
// stream names, and says it leaves, what its command finds made alone after those before it, a
// change answered with no event found nothing to change when it answered, a restriction answered
// held every row it made then, and the rows and the scheduler are what those changes leave.
const isASerialHistory = async (storage: Storage, answers: readonly Answer[]): Promise<void> => {
  const serial: Changes[number][] = [];
  for (const { id, type, timestamp, payload } of await eventsOf(storage)) {
    const said = payload as Named;
    const asked =
      type === "ProcessingRestricted"
        ? ({ kind: "restrict", ground: said.ground, categories: said.categories } as Asked)
        : answers.find(({ eventId }) => eventId === id)?.asked;
    const made = madeAfter(serial, asked as Asked, id, timestamp);
    expect({ id, type: made?.type }).toEqual({ id, type });
    const names = (made as Changes[number]).payload as Named;
    if (type === "ProcessingRestricted") {
      // With those that stand on its ground, it may name some it found when it was asked.
      expect(said.callsOff).toEqual(expect.arrayContaining([...(names.callsOff ?? [])]));
      expect(serial.map((change) => change.id)).toEqual(
        expect.arrayContaining([...(said.callsOff ?? [])]),
      );
    } else {
      expect({ ...said, lifts: inOrder(said.lifts ?? []) }).toMatchObject({
        lifts: inOrder(names.lifts ?? []),
        ...(names.replaces === undefined
          ? {}
          : { replaces: names.replaces, liftsAt: names.liftsAt }),
      });
    }
    serial.push(made as Changes[number]);
    if (said.restrictions !== undefined) {
      expect(said.restrictions).toEqual(processingRestrictionsOf(restrictionsAfter(serial).rows));
    }
  }
  for (const { asked, eventId, after } of answers) {
    const before = serial.slice(0, after);
    if (eventId === null)
      expect({ asked, nothing: changesNothingAfter(before, asked) }).toEqual({
        asked,
        nothing: true,
      });
    else if (asked.kind === "restrict") {
      expect(restrictionsAfter(before).rows.filter(({ by }) => by === eventId)).toHaveLength(
        (asked.categories ?? [null]).length,
      );
    } else expect(before.map(({ id }) => id)).toContain(eventId);
  }
  expect(await rowsOf(storage)).toEqual(
    inOrder(
      restrictionsAfter(serial).rows.map(({ ground, category, by, since }) => ({
        ground,
        category,
        by,
        since,
      })),
    ),
  );
  expect(await liftsOf(storage)).toEqual(liftsSaidBy(serial));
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
  // Whether it commits, its process stops before its commit, the other instance commits `other`
  // between its intention, or its read of the restrictions asked, and its transaction, the other
  // goes as far with `other` meanwhile and commits it after, or, for a lift come due, the other
  // commits `other` between its commit and the worker completing its entry.
  readonly fate: "commits" | "stops" | "overtaken" | "crossed" | "beforeComplete";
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

// Plays a sequence on two instances that share a ledger, then commits every restriction the ledger
// holds asked, as its reconciliation does, and checks what `holds` after each step and at the end.
const played = async (
  { ahead, steps }: Scenario,
  holds: (storage: Storage, answers: readonly Answer[]) => Promise<void>,
): Promise<void> => {
  const storage = await memory().createStorage();
  const ledger: LedgerEntry[] = [];
  const answers: Answer[] = [];
  const instances = [
    instanceOf(storage, "a", 0, ledger, answers),
    instanceOf(storage, "b", ahead, ledger, answers),
  ] as const;
  for (const step of steps) {
    const wait = step.change.kind === "due" ? step.change.days * DAY : step.wait;
    for (const each of instances) each.clock.advance(wait);
    const own = instances[step.instance];
    const beside = instances[step.instance === 0 ? 1 : 0];
    const meanwhile = () => made(storage, beside, step.other);
    let crossing: Promise<void> | undefined;
    let committed = (): void => undefined;
    if (step.fate === "overtaken") own.meanwhile(meanwhile);
    if (step.fate === "crossed") {
      own.meanwhile(async () => {
        const waiting = new Promise<void>((resolve) => {
          committed = resolve;
        });
        const reached = new Promise<void>((resolve) => {
          beside.meanwhile(() => {
            resolve();
            return waiting;
          });
        });
        crossing = meanwhile();
        await Promise.race([reached, crossing]);
      });
    }
    if (step.fate === "stops") own.dies();
    await made(storage, own, step.change, step.fate === "beforeComplete" ? meanwhile : undefined);
    committed();
    await crossing;
    for (const each of instances) each.settle();
    await holds(storage, answers);
  }
  for (const entry of ledger) await again(storage, instances[0], entry);
  await holds(storage, answers);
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
  fate: fc.constantFrom<Step["fate"]>(
    "commits",
    "commits",
    "stops",
    "overtaken",
    "crossed",
    "beforeComplete",
  ),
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
  it("are, with the lifts the scheduler holds of them, what the events of their stream say, after every change and every lift come due, whichever stopped or was overtaken, and once the ledger is reconciled", async () => {
    await fc.assert(
      fc.asyncProperty(anySequence, (sequence) => played(sequence, holdsWhatItsStreamSays)),
      DRAWN,
    );
  }, 120_000);

  it("are, with what each change answered and the lifts the scheduler holds, what the changes answered leave made one after another in the order they committed, each restriction as it was asked", async () => {
    await fc.assert(
      fc.asyncProperty(anySequence, (sequence) => played(sequence, isASerialHistory)),
      DRAWN,
    );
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

  it("keeps the person restricted when the restriction commits between the lift's read of the restrictions asked and its commit, the worker having claimed its entry", async () => {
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

  it("keeps the person restricted once the ledger is reconciled, the restriction that overtook the lift having been asked on a clock behind the lift's", async () => {
    const { storage, claimed, worker, other } = await announcedOn();
    worker.meanwhile(() => other.restrict({ ground: "legal-claims" }));
    expect((await worker.lift(claimed)).eventIds).toEqual([]);
    // The lift left the ledger nothing to commit after the restriction.
    expect(worker.recorded).toEqual([]);
    worker.clock.advance(2 * MINUTE);
    for (const entry of ledgerOf(other.recorded, await eventsOf(storage))) {
      expect(await again(storage, worker, entry)).toBeNull();
    }
    expect(await rowsOf(storage)).toEqual([first, second]);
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
    // As the ledger read them committed.
    const since = (await eventsOf(live)).slice(1).map((event) => restrictionEntry(event));
    expect(since.map(({ restriction }) => restriction?.type)).toEqual([
      "ProcessingRestrictionLiftAnnounced",
      "ProcessingRestricted",
      "ProcessingRestrictionLiftAnnounced",
    ]);
    restored.clock.advance(2 * DAY + 1_000);
    for (const entry of since) {
      expect(await again(copy, restored, entry as LedgerEntry)).not.toBeNull();
    }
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

  it("keeps on a restored copy the restriction answered after a lift, though it was asked on a clock behind the lift's: the lift lifts again only what it named", async () => {
    const [live, copy] = [await memory().createStorage(), await memory().createStorage()];
    const ledger: LedgerEntry[] = [];
    const app = instanceOf(live, "app", MINUTE, ledger);
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "given" });
    await instanceOf(live, "behind", 0, ledger).restrict({ ground: "legal-claims" });
    const answered = await rowsOf(live);
    expect(answered).toEqual([
      { ground: "legal-claims", category: null, by: "behind-2", since: at(0) },
    ]);
    const entries = ledgerOf(ledger, await eventsOf(live));
    expect(entries.map(({ eventId }) => eventId)).toEqual(["behind-2", "app-2", "app-4"]);
    for (const entry of entries) expect(await again(copy, app, entry)).not.toBeNull();
    expect(await rowsOf(copy)).toEqual(answered);
    await holdsWhatItsStreamSays(copy);
  });

  // Two instances of the original, on one clock, and a copy restored from before what they do.
  const original = async () => {
    const [live, copy] = [await memory().createStorage(), await memory().createStorage()];
    const ledger: LedgerEntry[] = [];
    const [app, other] = [instanceOf(live, "app", 0, ledger), instanceOf(live, "other", 0, ledger)];
    const next = async <Result>(change: Promise<Result>): Promise<Result> => {
      const result = await change;
      app.clock.advance(1_000);
      other.clock.advance(1_000);
      return result;
    };
    const entries = async () => ledgerOf(ledger, await eventsOf(live));
    return { live, copy, app, other, next, entries };
  };

  it("makes again no row of a restriction on a restored copy that holds the lift that took it, read before it", async () => {
    const { live, copy, app, other, next, entries } = await original();
    await next(app.restrict({ ground: "accuracy-contested" }));
    await next(app.restrict({ ground: "legal-claims" }));
    await next(other.unrestrict({ notice: "given" }));
    expect(await rowsOf(live)).toEqual([]);
    // The ledger took the restriction's committed entry after the lift's.
    const [, taken, lift] = await entries();
    await instanceOf(copy, "app").restrict({ ground: "accuracy-contested" });
    expect(await again(copy, app, lift as LedgerEntry)).not.toBeNull();
    expect(await again(copy, app, taken as LedgerEntry)).toMatchObject({
      payload: { restrictions: [] },
    });
    expect(await rowsOf(copy)).toEqual([]);
    await holdsWhatItsStreamSays(copy);
  });

  it("makes again on a restored copy the rows alone that the lift it holds left of a restriction, read before it", async () => {
    const { live, copy, app, other, next, entries } = await original();
    await next(app.restrict({ ground: "legal-claims", categories: ["invoices", "marketing"] }));
    await next(other.unrestrict({ notice: "given", categories: ["marketing"] }));
    const [restriction, lift] = await entries();
    expect(await again(copy, app, lift as LedgerEntry)).not.toBeNull();
    expect(await again(copy, app, restriction as LedgerEntry)).not.toBeNull();
    expect((await rowsOf(copy)).map(({ category }) => category)).toEqual(["invoices"]);
    expect(await rowsOf(copy)).toEqual(await rowsOf(live));
    await holdsWhatItsStreamSays(copy);
  });

  it("commits again on a restored copy the restriction an announcement it holds names, read before it", async () => {
    const { live, copy, app, other, next, entries } = await original();
    await next(app.restrict({ ground: "legal-claims" }));
    await next(other.unrestrict({ notice: "1d" }));
    const [restriction, announcement] = await entries();
    expect(await again(copy, app, announcement as LedgerEntry)).not.toBeNull();
    expect(await again(copy, app, restriction as LedgerEntry)).not.toBeNull();
    expect(await rowsOf(copy)).toEqual(await rowsOf(live));
    await holdsWhatItsStreamSays(copy);
  });

  it("lifts what two announcements that did not see each other named, when the later of them says", async () => {
    // What the original committed after the copy was taken, its clock ahead: an announcement the
    // ledger read, which the copy's own, made before the reconciliation, did not see.
    const original = await memory().createStorage();
    const other = instanceOf(original, "other", 60 * MINUTE);
    await instanceOf(original, "app").restrict({
      ground: "legal-claims",
      categories: ["invoices"],
    });
    await other.unrestrict({ ground: "legal-claims", notice: "7d" });
    const intention = restrictionEntry((await eventsOf(original)).at(-1) as StoredEvent);
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    await app.restrict({ ground: "legal-claims", categories: ["invoices"] });
    await app.restrict({ ground: "legal-claims", categories: ["marketing"] });
    await app.unrestrict({ ground: "legal-claims", notice: "1d" });
    expect(await again(storage, other, intention as LedgerEntry)).toMatchObject({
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

describe("a change of a person's restrictions whose process stops", () => {
  const LEGAL_CLAIMS = { ground: "legal-claims", category: null } as const;
  const ACCURACY = { ground: "accuracy-contested", category: null } as const;

  interface Stopping {
    readonly storage: Storage;
    readonly app: Instance;
    readonly other: Instance;
  }

  // Makes `earlier` on the database and on the copy taken then, and `later` on the database alone,
  // where a process stops and which resolves to what the database held by its last answer. Then
  // the ledger is reconciled on the database, and on the copy restored in its place: neither
  // holds less than was answered, both hold `left`, and the scheduler of each holds what its
  // events say, the second time as the first.
  const stopping = async (
    earlier: (app: Instance) => Promise<unknown>,
    later: (instances: Stopping) => Promise<Cells>,
    left: Cells,
  ): Promise<void> => {
    const [storage, copy] = [await memory().createStorage(), await memory().createStorage()];
    const ledger: LedgerEntry[] = [];
    const app = instanceOf(storage, "app", 0, ledger);
    const other = instanceOf(storage, "other", 0, ledger);
    await earlier(app);
    await earlier(instanceOf(copy, "app"));
    for (const each of [app, other]) each.clock.advance(MINUTE);
    const answered = await later({ storage, app, other });
    for (const each of [app, other]) each.settle();
    app.clock.advance(2 * MINUTE);
    const entries = ledgerOf(ledger, await eventsOf(storage));
    for (const reconciled of [storage, copy]) {
      for (const pass of [1, 2]) {
        for (const entry of entries) await again(reconciled, app, entry);
        const held = await cellsOf(reconciled);
        expect({ pass, noLess: noLessThan(held, answered) }).toEqual({ pass, noLess: true });
        expect(held).toEqual(left);
        await holdsWhatItsStreamSays(reconciled);
      }
    }
  };

  it("commits a restriction that stopped once it wrote its intention, as it was asked, which calls off the lift announced before it", async () => {
    let lifts: unknown;
    await stopping(
      (app) => app.restrict({ ground: "legal-claims", categories: ["invoices"] }),
      async ({ storage, app, other }) => {
        await app.unrestrict({ ground: "legal-claims", notice: "7d" });
        const answered = await cellsOf(storage);
        other.dies();
        await expect(other.restrict({ ground: "legal-claims" })).rejects.toThrow(DIED);
        expect(other.recorded).toHaveLength(1);
        lifts = await liftsOf(storage);
        return answered;
      },
      [LEGAL_CLAIMS],
    );
    expect(lifts).toHaveLength(1);
  });

  it.each([
    ["a lift", { notice: "given" }],
    ["the announcement of a lift", { notice: "7d" }],
  ] as const)(
    "commits nothing of %s that stopped before its commit, which wrote no intention: the person stays restricted",
    async (_, options) => {
      await stopping(
        (app) => app.restrict({ ground: "legal-claims" }),
        async ({ storage, other }) => {
          other.dies();
          await expect(other.unrestrict(options)).rejects.toThrow(DIED);
          expect(other.recorded).toEqual([]);
          return cellsOf(storage);
        },
        [LEGAL_CLAIMS],
      );
    },
  );

  it("commits nothing of a lift come due that stopped before its commit, which wrote no intention: the person stays restricted and the scheduler holds its entry", async () => {
    await stopping(
      async (app) => {
        await app.restrict({ ground: "legal-claims" });
        await app.unrestrict({ notice: "7d" });
      },
      async ({ storage, other }) => {
        other.clock.advance(8 * DAY);
        other.dies();
        await expect(work(storage, other)).rejects.toThrow(DIED);
        expect(other.recorded).toEqual([]);
        expect(await liftsOf(storage)).toHaveLength(1);
        return cellsOf(storage);
      },
      [LEGAL_CLAIMS],
    );
  });

  it("keeps the restrictions a lift found asked and committed, though it stopped before it lifted any", async () => {
    await stopping(
      (app) => app.restrict({ ground: "legal-claims" }),
      async ({ storage, app, other }) => {
        other.dies();
        await expect(other.restrict({ ground: "accuracy-contested" })).rejects.toThrow(DIED);
        const answered = await cellsOf(storage);
        expect(answered).toEqual([LEGAL_CLAIMS]);
        // It stops once it made two transactions: those of the restrictions it found asked, its
        // own, which the ledger had not read committed yet, and the one it commits.
        app.dies(2);
        await expect(app.unrestrict({ notice: "given" })).rejects.toThrow(DIED);
        expect((await eventsOf(storage)).map(({ type }) => type)).toEqual([
          "ProcessingRestricted",
          "ProcessingRestricted",
        ]);
        return answered;
      },
      [ACCURACY, LEGAL_CLAIMS],
    );
  });

  it("commits a restriction asked again, after a lift committed and took the first, that stopped once it wrote its second intention", async () => {
    await stopping(
      (app) => app.restrict({ ground: "accuracy-contested" }),
      async ({ storage, app, other }) => {
        const tick = (): void => {
          for (const each of [app, other]) each.clock.advance(1_000);
        };
        app.meanwhile(async () => {
          tick();
          expect(
            (await other.unrestrict({ ground: "legal-claims", notice: "given" })).eventTypes,
          ).toEqual(["ProcessingRestrictionLifted"]);
          tick();
        });
        // It stops once it found its restriction committed and taken, at the commit of the second.
        app.dies(1);
        await expect(app.restrict({ ground: "legal-claims" })).rejects.toThrow(DIED);
        expect(app.recorded).toHaveLength(3);
        const answered = await cellsOf(storage);
        expect(answered).toEqual([ACCURACY]);
        return answered;
      },
      [ACCURACY, LEGAL_CLAIMS],
    );
  });
});
