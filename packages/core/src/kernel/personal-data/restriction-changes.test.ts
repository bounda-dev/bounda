import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Adapter, Storage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { NamedRestriction } from "../../adapter/storage/person-store.ts";
import type { ClaimedCommand, ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { type Clock, createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ScheduledClaimLostError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator, type IdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
} from "../../modules/bounda-events.ts";
import type {
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { NO_RECIPIENTS } from "../recipients/build.ts";
import { withCommittedEvents } from "../shared/committed-events.ts";
import { unrecordedCategories } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import {
  type AskedRestriction,
  createForgetIntentions,
  type ForgetIntentions,
} from "./intention.ts";
import { ledgerEntries, restrictionEntry } from "./ledger-outbox.ts";
import { createForgetLedgerReconciliation, NEVER_DUE, standOf } from "./reconciliation.ts";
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
  namedUnmade,
  names,
  restrictionsAfter,
  scheduledLifts,
} from "./restriction-changes.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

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

describe("namedUnmade", () => {
  it("gives the rows the lifts announced name whose restriction is not among the changes, and none of a change that names nothing", () => {
    const named = [row("r-1", "legal-claims"), row("r-2", "accuracy-contested")];
    const { payload } = announced("a-0", []);
    const { lifts: _, ...before } = payload as { readonly lifts: unknown };
    expect(
      namedUnmade([
        restricted("r-1", "legal-claims"),
        announced("a-1", named),
        announced("a-2", [row("r-3", "legal-claims", "invoices")]),
        { ...announced("a-0", []), payload: before },
        lifted("l-1", [row("r-4", "legal-claims")]),
      ]),
    ).toEqual([named[1], row("r-3", "legal-claims", "invoices")]);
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
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      marketing: {
        basis: "legitimate-interests",
        retention: "730d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
      invoices: {
        basis: "public-task",
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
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

// The intentions an app writes to a ledger of an adapter's, each with where its database stood.
const intentionsOf = (
  ledger: ForgetLedger,
  storage: Storage,
  ids: IdGenerator,
  clock: Clock,
): ForgetIntentions =>
  createForgetIntentions({
    ledger: boundForgetLedger({ ledger, timeoutMs: MINUTE, clock }),
    categories: unrecordedCategories,
    ids,
    clock,
    logger: silentLogger,
    reached: () => standOf(storage),
  });

// An instance of the app on `storage`, with its own ids and its own clock, `ahead` of the others',
// which writes the restrictions it is asked to `ledger`, where every instance's lift reads them,
// and what it answers to `answers`. The ledger is an adapter's, written as an app writes it, or a
// list of what its intentions would leave there.
const instanceOf = (
  storage: Storage,
  name: string,
  ahead = 0,
  ledger: LedgerEntry[] | ForgetLedger = [],
  answers: Answer[] = [],
) => {
  const clock = createFixedClock(new Date(START.getTime() + ahead));
  const ids = createSequentialIdGenerator({ prefix: name });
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
  const written: Pick<ForgetIntentions, "record" | "asked"> = Array.isArray(ledger)
    ? {
        record: async (entry) => {
          ledger.push({ ...(entry as LedgerEntry), committed: false });
        },
        asked: async (personId) =>
          ledger.filter((entry) => entry.personId === personId) as AskedRestriction[],
      }
    : intentionsOf(ledger, storage, ids, clock);
  const base = {
    storage: live,
    ids,
    clock,
    logger: silentLogger,
    concurrencyRetries: 2,
    personId: PERSON,
    intentions: {
      record: async (entry: Parameters<ForgetIntentions["record"]>[0]) => {
        recorded.push(entry as LedgerEntry);
        await written.record(entry);
        await between();
      },
      asked: async (personId: string) => {
        const asked = await written.asked(personId);
        await between();
        return asked;
      },
    },
    addressOf: ((address) => address) as CurrentAddressFunction,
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
    // The worker's run of a lift come due, which it had claimed, under the claim of the entry
    // `held` names when the run completes it.
    lift: ({ command, context }: ScheduledCommand, held?: string) => {
      const payload = command.payload as LiftRestrictionPayload;
      return answering(
        { kind: "due", payload },
        liftAnnounced({ ...base, categories, payload, context, held }),
      );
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
    await worker.lift(entry, entry.dedupeKey);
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
    addressOf: (address) => address,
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

// A step of a sequence, on two instances that share a database and a ledger.
const stepped = async (
  storage: Storage,
  instances: readonly [Instance, Instance],
  step: Step,
): Promise<void> => {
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
    await stepped(storage, instances, step);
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

describe("a lift come due, run under its entry's claim", () => {
  const claimedOn = async () => {
    const storage = await memory().createStorage();
    const app = instanceOf(storage, "app");
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "7d" });
    const worker = instanceOf(storage, "worker", 8 * DAY);
    const claim = () =>
      storage.scheduler.claimDue({ now: worker.clock.now(), limit: 50, leaseMs: MINUTE });
    const [entry] = await claim();
    return { storage, worker, claim, entry: entry as ClaimedCommand };
  };

  it("leaves its entry for the run to complete under its claim", async () => {
    const { storage, worker, entry } = await claimedOn();
    expect((await worker.lift(entry, entry.dedupeKey)).eventTypes).toEqual([
      "ProcessingRestrictionLifted",
    ]);
    await storage.scheduler.complete(entry);
    expect(await liftsOf(storage)).toEqual([]);
    await holdsWhatItsStreamSays(storage);
  });

  it("lifts nothing more and completes its entry when run again, its run having stopped before it completed it", async () => {
    const { storage, worker, claim, entry } = await claimedOn();
    await worker.lift(entry, entry.dedupeKey);
    worker.clock.advance(MINUTE + 1);
    const [again] = (await claim()) as ClaimedCommand[];
    expect(again?.dedupeKey).toBe(entry.dedupeKey);
    expect((await worker.lift(again as ClaimedCommand, entry.dedupeKey)).eventIds).toEqual([]);
    await storage.scheduler.complete(again as ClaimedCommand);
    expect(await liftsOf(storage)).toEqual([]);
    await holdsWhatItsStreamSays(storage);
  });

  it("leaves its entry for the run to complete when a restriction it commits first calls the lift off", async () => {
    const storage = await memory().createStorage();
    const ledger: LedgerEntry[] = [];
    const app = instanceOf(storage, "app", 0, ledger);
    const stopped = instanceOf(storage, "stopped", 1_000, ledger);
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "7d" });
    stopped.dies();
    await expect(stopped.restrict({ ground: "legal-claims" })).rejects.toThrow(DIED);
    const worker = instanceOf(storage, "worker", 8 * DAY, ledger);
    const [entry] = (await storage.scheduler.claimDue({
      now: worker.clock.now(),
      limit: 50,
      leaseMs: MINUTE,
    })) as ClaimedCommand[];
    const claimed = entry as ClaimedCommand;
    expect((await worker.lift(claimed, claimed.dedupeKey)).eventIds).toEqual([]);
    expect((await eventsOf(storage)).at(-1)?.type).toBe("ProcessingRestricted");
    await storage.scheduler.complete(claimed);
    expect(await liftsOf(storage)).toEqual([]);
    await holdsWhatItsStreamSays(storage);
  });

  it("cancels the entry another announcement scheduled under its key when a restriction it commits first calls that one off", async () => {
    const storage = await memory().createStorage();
    const ledger: LedgerEntry[] = [];
    const app = instanceOf(storage, "app", 0, ledger);
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "7d" });
    const worker = instanceOf(storage, "worker", 8 * DAY, ledger);
    const [entry] = (await storage.scheduler.claimDue({
      now: worker.clock.now(),
      limit: 50,
      leaseMs: MINUTE,
    })) as ClaimedCommand[];
    const claimed = entry as ClaimedCommand;
    app.clock.advance(8 * DAY + MINUTE);
    await app.restrict({ ground: "legal-claims" });
    await app.unrestrict({ notice: "7d" });
    const stopped = instanceOf(storage, "stopped", 8 * DAY + 2 * MINUTE, ledger);
    stopped.dies();
    await expect(stopped.restrict({ ground: "legal-claims" })).rejects.toThrow(DIED);
    expect((await worker.lift(claimed, claimed.dedupeKey)).eventIds).toEqual([]);
    await expect(storage.scheduler.complete(claimed)).rejects.toBeInstanceOf(
      ScheduledClaimLostError,
    );
    expect(await liftsOf(storage)).toEqual([]);
    await holdsWhatItsStreamSays(storage);
  });

  it("finds its claim lost once its lease lapsed and another worker took the entry", async () => {
    const { storage, worker, claim, entry } = await claimedOn();
    await worker.lift(entry, entry.dedupeKey);
    worker.clock.advance(MINUTE + 1);
    const [taken] = (await claim()) as ClaimedCommand[];
    await expect(storage.scheduler.complete(entry)).rejects.toBeInstanceOf(ScheduledClaimLostError);
    await storage.scheduler.complete(taken as ClaimedCommand);
    expect(await liftsOf(storage)).toEqual([]);
  });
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
        // It stops once it made one transaction, that of the restriction it found asked and not
        // committed: its own, which the ledger had not read committed yet, the database holds.
        app.dies(1);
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

type Engine = () => Adapter;

// A database and a ledger of each kind the stores are tested on.
const ENGINES: readonly (readonly [string, Engine])[] = [
  ["memory", () => memory()],
  ["SQLite", () => createNodeSqliteAdapter().adapter],
];

const HOUR = 60 * MINUTE;

// The storage whose commits the ledger reads as they return, as an app's does, but those `lands`
// takes instead: one the ledger never reads, or reads later.
const readBy = (
  database: Storage,
  ledger: ForgetLedger,
  lands: (entries: readonly ForgetLedgerEntry[]) => Promise<void> = (entries) =>
    ledger.append(entries),
): Storage =>
  withCommittedEvents({
    storage: database,
    committed: (events) => lands(ledgerEntries({ events, keepForMs: null, now: START })),
  });

interface Restore extends Scenario {
  // How many of the steps the database had taken when the copy was made.
  readonly copied: number;
  // The commits, counted from the first, whose copy the ledger never read.
  readonly unread: readonly number[];
  // Whether the database reconciled with the ledger before the copy was restored beside it.
  readonly settled: boolean;
  // Whether the ledger read the commit of a lift announced that another change crossed after that
  // change's, as when the instance that announced it is slow to copy it.
  readonly late: boolean;
  // The read of the ledger, counted from the first, at which the copy's first reconciliation
  // failed, its worker then running the lifts come due before the next; `null` when none failed.
  readonly failed: number | null;
}

// The database once two instances made the first `upTo` steps of a sequence on it, the ledger they
// wrote to, and a time by which every intention is past its grace. The same steps leave the same
// database every time: a copy of it is the steps it had taken, played again.
const databaseAfter = async (
  engine: Engine,
  { ahead, steps, unread, late, failed }: Restore,
  upTo = steps.length,
) => {
  const ledger = await engine().createForgetLedger({ tenant: DEFAULT_TENANT });
  const database = await engine().createStorage();
  let commits = 0;
  // The copies of the lifts announced in a step another change crosses, which the ledger reads
  // once that change's has landed.
  let held: ForgetLedgerEntry[] | null = null;
  const storage = readBy(database, ledger, async (entries) => {
    commits += 1;
    // A lift announced again puts off the one a copy holds, which the copy cannot know of one the
    // ledger never read: its worker lifts when the earlier said. Where the copy's first pass fails
    // so, the ledger read every one.
    const told = entries.some(
      ({ restriction }) =>
        restriction?.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT &&
        failed !== null &&
        restriction.payload.replaces.length > 0,
    );
    if (unread.includes(commits - 1) && !told) return;
    const slow = entries.filter(
      ({ restriction }) =>
        held !== null && restriction?.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
    );
    held?.push(...slow);
    await ledger.append(entries.filter((entry) => !slow.includes(entry)));
  });
  const instances = [
    instanceOf(storage, "a", 0, ledger),
    instanceOf(storage, "b", ahead, ledger),
  ] as const;
  for (const step of steps.slice(0, upTo)) {
    held = late && step.fate === "crossed" && step.change.kind === "announce" ? [] : null;
    await stepped(storage, instances, step);
    await ledger.append(held ?? []);
    held = null;
  }
  const latest = Math.max(...instances.map(({ clock }) => clock.now().getTime()));
  return { ledger, database, now: new Date(latest + HOUR) };
};

// The reconciliation an instance runs of `database` with the ledger.
const reconciliationOf = (
  ledger: ForgetLedger,
  database: Storage,
  now: Date,
  { name = "reconciled", pageSize }: { readonly name?: string; readonly pageSize?: number } = {},
) => {
  const clock = createFixedClock(now);
  const ids = createSequentialIdGenerator({ prefix: name });
  const storage = readBy(database, ledger);
  return createForgetLedgerReconciliation({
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
    ...(pageSize === undefined ? {} : { pageSize }),
  });
};

// Reconciles `database` with the ledger, read through: the database the changes were made on, or a
// copy of it once restored.
const reconciled = async (
  ledger: ForgetLedger,
  database: Storage,
  now: Date,
  restored = false,
): Promise<void> => {
  const reconciliation = reconciliationOf(ledger, database, now);
  if (restored) await reconciliation.restored(true);
  expect(await reconciliation.reconcile(now)).toEqual(expect.any(Number));
};

// The worker's pass over the lifts announced, long after the last of them comes due, or over those
// due `after` so long.
const allDue = async (
  ledger: ForgetLedger,
  database: Storage,
  now: Date,
  after = 30 * DAY,
): Promise<void> => {
  const storage = readBy(database, ledger);
  const ahead = now.getTime() - START.getTime() + after;
  await made(storage, instanceOf(storage, "worker", ahead, ledger), { kind: "due", days: 0 });
};

// How many of the sequences played met each way a copy lifted what the database kept: a
// restriction that called off a lift whose commit the ledger read after its own, and a lift come
// due whose worker first committed the restriction that called it off, or the announcement that
// put it off, which no reconciliation had read.
const met = { readBefore: 0, dueCalledOff: 0, duePutOff: 0 };

const noteReadBefore = async ({
  ledger,
  database,
}: {
  readonly ledger: ForgetLedger;
  readonly database: Storage;
}): Promise<void> => {
  const landed = new Map(
    (await ledger.readLanded({ limit: 100 })).map((entry) => [entry.eventId, entry.landed]),
  );
  const before = (await eventsOf(database)).some(({ id, payload }) =>
    ((payload as Named).callsOff ?? []).some(
      (announcement) => (landed.get(announcement) ?? 0) > (landed.get(id) ?? Number.MAX_VALUE),
    ),
  );
  if (before) met.readBefore += 1;
};

// The copy's first reconciliation fails at its read `failed` of the ledger, and its worker goes on
// to run the lifts come due, as its pass does whatever the reconciliation before it did.
const workedUnread = async (
  ledger: ForgetLedger,
  copy: Storage,
  now: Date,
  failed: number,
): Promise<void> => {
  let reads = 0;
  const failing: ForgetLedger = {
    ...ledger,
    readLanded: async (args) => {
      reads += 1;
      if (reads > failed) throw new Error("the ledger is down");
      return ledger.readLanded(args);
    },
  };
  const reconciliation = reconciliationOf(failing, copy, now, { pageSize: 1 });
  await reconciliation.restored(true);
  await reconciliation.reconcile(now);
  const held = (await eventsOf(copy)).length;
  await allDue(ledger, copy, now, 0);
  // What the worker's lifts committed of the ledger before they planned, by what each named.
  const first = (await eventsOf(copy)).slice(held).map(({ payload }) => payload as Named);
  if (first.some(({ callsOff = [] }) => callsOff.length > 0)) met.dueCalledOff += 1;
  if (first.some(({ replaces = [] }) => replaces.length > 0)) met.duePutOff += 1;
};

const heldBy = async (database: Storage) => ({
  rows: await rowsOf(database),
  lifts: await liftsOf(database),
});

// A copy restored and reconciled with a ledger that read every commit as it returned holds what the
// database does once reconciled: the same rows, each by the same change since the same time, and
// the same lifts, which leave the same once they come due. Reconciled again, it changes nothing.
const restoresWhatWasHeld = async (engine: Engine, sequence: Restore): Promise<void> => {
  const whole = { ...sequence, unread: [] };
  const original = await databaseAfter(engine, whole);
  await noteReadBefore(original);
  await reconciled(original.ledger, original.database, original.now);
  // The same changes on another database: its ledger is the one the copy is restored beside, which
  // the copy's reconciliation writes to.
  const beside = await databaseAfter(engine, whole);
  if (sequence.settled) await reconciled(beside.ledger, beside.database, beside.now);
  const { database: copy } = await databaseAfter(engine, whole, sequence.copied);
  const taken = await eventsOf(copy);
  expect((await eventsOf(original.database)).slice(0, taken.length)).toEqual(taken);
  if (sequence.failed !== null) {
    await workedUnread(beside.ledger, copy, beside.now, sequence.failed);
  }
  await reconciled(beside.ledger, copy, beside.now, true);
  // Its worker ran the lifts due by then: so does the database's, and its own once it read them.
  if (sequence.failed !== null) {
    await allDue(original.ledger, original.database, original.now, 0);
    await allDue(beside.ledger, copy, beside.now, 0);
  }
  expect(await heldBy(copy)).toEqual(await heldBy(original.database));
  await holdsWhatItsStreamSays(copy);
  const events = await eventsOf(copy);
  await reconciled(beside.ledger, copy, beside.now, true);
  expect(await eventsOf(copy)).toEqual(events);
  await allDue(original.ledger, original.database, original.now);
  await allDue(beside.ledger, copy, beside.now);
  expect(await heldBy(copy)).toEqual(await heldBy(original.database));
};

// A copy restored and reconciled with a ledger that read only some commits is restricted on every
// ground and category the database answered, and on every one it holds once reconciled itself,
// then and once every lift came due.
const restoresNoLess = async (engine: Engine, sequence: Restore): Promise<void> => {
  const original = await databaseAfter(engine, sequence);
  // What the database's worker lifts by then is lifted, as the copy's does before it reads.
  if (sequence.failed !== null) await allDue(original.ledger, original.database, original.now, 0);
  const answered = await cellsOf(original.database);
  const beside = await databaseAfter(engine, sequence);
  if (sequence.settled) await reconciled(beside.ledger, beside.database, beside.now);
  const { database: copy } = await databaseAfter(engine, sequence, sequence.copied);
  if (sequence.failed !== null) {
    await workedUnread(beside.ledger, copy, beside.now, sequence.failed);
  }
  await reconciled(beside.ledger, copy, beside.now, true);
  expect(noLessThan(await cellsOf(copy), answered)).toBe(true);
  await holdsWhatItsStreamSays(copy);
  await reconciled(original.ledger, original.database, original.now);
  expect(noLessThan(await cellsOf(copy), await cellsOf(original.database))).toBe(true);
  await allDue(original.ledger, original.database, original.now);
  await allDue(beside.ledger, copy, beside.now);
  expect(noLessThan(await cellsOf(copy), await cellsOf(original.database))).toBe(true);
};

const then = (
  instance: 0 | 1,
  change: Change,
  wait = 0,
  fate: Step["fate"] = "commits",
  other: Step["other"] = { kind: "restrict", ground: "legal-claims", categories: null },
): Step => ({ instance, change, fate, other, wait });

const restricts = (
  ground: RestrictionGround,
  categories: readonly string[] | null = null,
): Extract<Change, { readonly kind: "restrict" }> => ({ kind: "restrict", ground, categories });

// A lift at once, or announced with the notice given.
const lifts = (ground: RestrictionGround | null = null, notice?: "1d" | "3d"): Change => ({
  kind: notice === undefined ? "lift" : "announce",
  ground,
  categories: null,
  notice: notice ?? "1d",
});

const restoring = (
  steps: readonly Step[],
  {
    ahead = 0,
    copied = 0,
    unread = [],
    settled = false,
    late = false,
    failed = null,
  }: Partial<Omit<Restore, "steps">> = {},
): Restore => ({ ahead, steps, copied, unread, settled, late, failed });

// How a sequence begins, when it begins as one of the ways a copy lifted what the database kept:
// what the steps drawn after it are played on.
type Opening = Pick<Restore, "steps"> & Partial<Pick<Restore, "copied" | "late" | "failed">>;

// A lift announced between the intention of a restriction of its ground and that restriction's
// commit, which calls it off, the ledger reading the lift's commit after the restriction's.
const anyCrossing: fc.Arbitrary<Opening> = fc
  .record({
    ground: anyGround,
    held: anyCategories,
    asked: anyCategories,
    whole: fc.boolean(),
    notice: fc.constantFrom("1d" as const, "3d" as const),
    instance: fc.constantFrom<0 | 1>(0, 1),
  })
  .map(({ ground, held, asked, whole, notice, instance }) => ({
    steps: [
      then(0, restricts(ground, held)),
      then(instance, lifts(whole ? null : ground, notice), 0, "crossed", restricts(ground, asked)),
    ],
    late: true,
  }));

// A lift announced before the copy was taken, called off since by a restriction of its ground or
// put off by another announcement, and come due by the time the copy's worker runs, its first
// reconciliation having failed.
const anyDueUnread: fc.Arbitrary<Opening> = fc
  .record({
    ground: anyGround,
    held: anyCategories,
    since: fc.oneof(
      fc.record({ kind: fc.constant("restrict" as const), categories: anyCategories }),
      fc.record({ kind: fc.constant("announce" as const), notice: fc.constant("3d" as const) }),
    ),
    instance: fc.constantFrom<0 | 1>(0, 1),
    days: fc.constantFrom(1, 2),
    failed: fc.nat(3),
  })
  .map(({ ground, held, since, instance, days, failed }) => ({
    steps: [
      then(0, restricts(ground, held)),
      then(0, lifts(ground, "1d"), MINUTE),
      then(
        instance,
        since.kind === "restrict" ? restricts(ground, since.categories) : lifts(ground, "3d"),
        MINUTE,
      ),
      then(0, { kind: "due", days }),
    ],
    copied: 2,
    failed,
  }));

const anyRestore: fc.Arbitrary<Restore> = fc
  .record({
    sequence: anySequence,
    opening: fc.oneof(
      { weight: 4, arbitrary: fc.constant<Opening>({ steps: [] }) },
      { weight: 1, arbitrary: anyCrossing },
      { weight: 1, arbitrary: anyDueUnread },
    ),
    copied: fc.nat(7),
    unread: fc.uniqueArray(fc.nat(11), { maxLength: 4 }),
    settled: fc.boolean(),
    late: fc.boolean(),
    failed: fc.option(fc.nat(3), { nil: null }),
  })
  .map(({ sequence, opening, copied, ...restore }) => {
    const steps = [...opening.steps, ...sequence.steps];
    return { ...sequence, ...restore, copied: Math.min(copied, steps.length), ...opening, steps };
  });

// As many sequences as `DRAWN` says in memory, and a few of them on SQLite.
const drawnOn = (name: string) =>
  name === "memory" ? DRAWN : { ...DRAWN, numRuns: Math.min(DRAWN.numRuns, 20) };
const WITHIN = 120_000 + DRAWN.numRuns * 60;

describe.each(ENGINES)(
  "a copy restored from before changes of a person's restrictions, on %s",
  (name, engine) => {
    it(
      "holds, once reconciled with a ledger that read every commit as it returned, the rows the database does, each by the same change since the same time, and the lifts announced of them, and nothing else reconciled again",
      async () => {
        const before = { ...met };
        await fc.assert(
          fc.asyncProperty(anyRestore, (restore) => restoresWhatWasHeld(engine, restore)),
          drawnOn(name),
        );
        // The sequences drawn go on meeting the ways a copy lifted what the database kept.
        if (drawnOn(name).numRuns < 300) return;
        expect(met.readBefore - before.readBefore).toBeGreaterThan(5);
        expect(met.dueCalledOff - before.dueCalledOff).toBeGreaterThan(5);
        expect(met.duePutOff - before.duePutOff).toBeGreaterThan(5);
      },
      WITHIN,
    );

    it(
      "is never restricted on less than the database answered, whichever of its commits the ledger read, then or once every lift came due",
      async () => {
        await fc.assert(
          fc.asyncProperty(anyRestore, (restore) => restoresNoLess(engine, restore)),
          drawnOn(name),
        );
      },
      WITHIN,
    );
  },
);

const STOPPED_AHEAD = restoring(
  [then(1, restricts("legal-claims"), 0, "stops"), then(0, restricts("accuracy-contested"))],
  { ahead: 5_000 },
);
const LIFTED_BEHIND = restoring(
  [
    then(0, restricts("legal-claims")),
    then(0, restricts("accuracy-contested")),
    then(1, lifts("legal-claims")),
    then(1, lifts("accuracy-contested", "3d")),
  ],
  { ahead: -MINUTE },
);
const stoppedLift = (ahead: number): Restore =>
  restoring(
    [
      then(0, restricts("legal-claims", ["invoices"])),
      then(1, lifts(), 0, "stops"),
      then(0, restricts("legal-claims", ["marketing"]), 1_000),
    ],
    { ahead },
  );
// The third commit, of the restriction after the lift, is the one the ledger never read.
const unreadAfterLift = (ahead: number): Restore =>
  restoring(
    [
      then(0, restricts("legal-claims")),
      then(0, lifts(), 1_000),
      then(1, restricts("legal-claims"), 2_000),
    ],
    { ahead, unread: [2] },
  );
// The lift is announced between the intention of the restriction of another category and its
// commit, the third, which calls the lift off and the ledger never read.
const UNREAD_CALLED_OFF = restoring(
  [
    then(0, restricts("legal-claims", ["invoices"])),
    then(0, lifts(null, "1d"), 0, "crossed", restricts("legal-claims", ["marketing"])),
  ],
  { unread: [2] },
);
// The same, the ledger reading the lift's commit after the restriction's intention, and the copy's
// first pass failing between them.
const UNREAD_CALLED_OFF_FAILED = restoring(UNREAD_CALLED_OFF.steps, {
  unread: [2],
  late: true,
  failed: 2,
});
// The ledger never read the first commit, of the restriction the lift announced names, and read
// that of the restriction that called the lift off.
const UNREAD_NAMED = restoring(
  [
    then(0, restricts("legal-claims", ["marketing"])),
    then(0, lifts(null, "1d"), 0, "crossed", restricts("legal-claims", ["invoices"])),
    then(0, { kind: "due", days: 1 }),
  ],
  { ahead: -MINUTE, unread: [0] },
);

// As `UNREAD_CALLED_OFF`, but the ledger read both commits, the lift's after the restriction's.
const CALLED_OFF_READ_BEFORE = restoring(UNREAD_CALLED_OFF.steps, { late: true });
// The lift announced before the copy was taken is come due when a restriction made since, of a
// category of its ground, has called it off, and the copy's worker runs it before any
// reconciliation reads the ledger, or once one read only the restriction the copy holds.
const dueUnread = (failed: number): Restore =>
  restoring(
    [
      then(0, restricts("legal-claims")),
      then(0, lifts(null, "1d"), MINUTE),
      then(0, restricts("legal-claims", ["marketing"]), DAY),
    ],
    { copied: 2, failed },
  );

// The lift announced before the copy was taken is come due when another, announced since, has put
// it off, and the copy's worker runs it as it runs that of `dueUnread`.
const duePutOff = (failed: number): Restore =>
  restoring(
    [
      then(0, restricts("legal-claims")),
      then(0, lifts(null, "1d"), MINUTE),
      then(0, lifts(null, "3d"), HOUR),
      then(0, restricts("accuracy-contested"), DAY),
    ],
    { copied: 2, failed },
  );
// The copy's worker runs a lift come due before any reconciliation read the ledger, which holds a
// restriction asked, its commit, the fifth, never read, and after it the lift announced meanwhile
// that the commit called off.
const DUE_BEFORE_ASKED = restoring(
  [
    then(0, restricts("accuracy-contested")),
    then(0, lifts("accuracy-contested", "1d"), MINUTE),
    then(0, restricts("legal-claims", ["invoices"]), DAY),
    then(
      0,
      lifts("legal-claims", "3d"),
      MINUTE,
      "crossed",
      restricts("legal-claims", ["marketing"]),
    ),
  ],
  { copied: 2, unread: [4], failed: 0 },
);
// The restriction made since the copy commits before a lift announced of another category of its
// ground, which it leaves standing, on a clock ahead of the announcer's: the ledger dates it
// after that lift.
const DUE_BEFORE_DATED_AFTER = restoring(
  [
    then(0, restricts("accuracy-contested", ["marketing"])),
    then(0, lifts("accuracy-contested", "1d"), MINUTE),
    then(1, restricts("accuracy-contested", ["invoices"]), DAY),
    then(0, { kind: "announce", ground: null, categories: ["marketing"], notice: "1d" }),
  ],
  { ahead: MINUTE, copied: 2, failed: 0 },
);

const KNOWN: readonly (readonly [name: string, sequence: Restore])[] = [
  ["a restriction whose process stopped, beside the one another instance made", STOPPED_AHEAD],
  [
    "a lift whose process stopped, asked again",
    restoring(
      [
        then(0, restricts("legal-claims")),
        then(0, restricts("accuracy-contested")),
        then(1, lifts("legal-claims"), 0, "stops"),
        then(1, lifts("legal-claims")),
      ],
      { ahead: DAY, copied: 2 },
    ),
  ],
  ["a lift whose process stopped on a clock ahead, then a restriction", stoppedLift(30_000)],
  ["a lift whose process stopped, then a restriction", stoppedLift(0)],
  ["a restriction after a lift, on a clock ahead, its commit unread", unreadAfterLift(50_000)],
  ["a restriction after a lift, its commit unread", unreadAfterLift(0)],
  [
    "a lift whose process stopped, then its restriction asked again and answered as held",
    restoring([
      then(0, restricts("legal-claims")),
      then(1, lifts(), 0, "stops"),
      then(0, restricts("legal-claims"), MINUTE),
    ]),
  ],
  ["a lift and a lift announced on a clock behind the restrictions they name", LIFTED_BEHIND],
  ["a restriction that called a lift off as it committed, its commit unread", UNREAD_CALLED_OFF],
  [
    "a restriction that called a lift off as it committed, its commit unread, read before the lift by a pass that failed between them",
    UNREAD_CALLED_OFF_FAILED,
  ],
  ["a lift called off, the commit of the restriction it names unread", UNREAD_NAMED],
  [
    "a restriction that called a lift off as it committed, read before the lift",
    CALLED_OFF_READ_BEFORE,
  ],
  [
    "a lift come due that its worker runs before it read the restriction that called it off",
    dueUnread(0),
  ],
  ["a lift come due that its worker runs once a reconciliation failed midway", dueUnread(2)],
  ["a lift come due, put off since, that its worker runs before it read the ledger", duePutOff(0)],
  ["a lift come due, put off since, that its worker runs once a pass failed", duePutOff(2)],
  [
    "a lift come due whose worker finds a restriction asked before the lift it called off",
    DUE_BEFORE_ASKED,
  ],
  [
    "a lift come due whose worker finds a restriction dated after a lift announced after it",
    DUE_BEFORE_DATED_AFTER,
  ],
];

describe.each(ENGINES)("a database restored from a copy, on %s", (_name, engine) => {
  // A copy from before every change, reconciled with the ledger the changes were written to.
  const restored = async (sequence: Restore) => {
    const original = await databaseAfter(engine, sequence);
    const { database: copy } = await databaseAfter(engine, sequence, sequence.copied);
    await reconciled(original.ledger, copy, original.now, true);
    return { ...original, copy };
  };
  const idsOf = async (database: Storage): Promise<readonly string[]> =>
    (await eventsOf(database)).map(({ id }) => id);

  it.each(KNOWN)(
    "holds what the database does, and no less whichever commits the ledger read, after %s",
    async (_case, sequence) => {
      await restoresWhatWasHeld(engine, sequence);
      await restoresNoLess(engine, sequence);
    },
  );

  it("dates a restriction it commits again when it was asked, on the clock of whoever asked it", async () => {
    const { copy } = await restored(STOPPED_AHEAD);
    expect((await rowsOf(copy)).map(({ ground, since }) => ({ ground, since }))).toEqual([
      { ground: "accuracy-contested", since: at(0) },
      { ground: "legal-claims", since: at(5_000) },
    ]);
  });

  it("commits again a lift and a lift announced the ledger read committed, though dated before the restrictions they name", async () => {
    const { copy, database } = await restored(LIFTED_BEHIND);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect(await cellsOf(copy)).toEqual([{ ground: "accuracy-contested", category: null }]);
    expect(await liftsOf(copy)).toEqual([
      {
        dedupeKey: liftRestrictionKey(PERSON, "accuracy-contested", null),
        executeAt: at(3 * DAY - MINUTE),
        announcement: expect.any(String),
      },
    ]);
  });

  it("calls off the lift a restriction called off as it committed, announced since it was asked, though the ledger read the lift's commit after the restriction's", async () => {
    const { ledger, copy, database, now } = await restored(CALLED_OFF_READ_BEFORE);
    const [first, announced, restriction] = await idsOf(database);
    // The ledger holds of the restriction what its commit named, where its intention named none.
    expect(
      (await ledger.readLanded({ limit: 10 })).map(({ eventId, restriction: change }) => [
        eventId,
        change?.type === PROCESSING_RESTRICTED_EVENT ? change.payload.callsOff : null,
      ]),
    ).toEqual([
      [first, []],
      [restriction, [announced]],
      [announced, null],
    ]);
    expect(await idsOf(copy)).toEqual([first, restriction, announced]);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect(await liftsOf(copy)).toEqual([]);
    await allDue(ledger, copy, now);
    expect(await cellsOf(copy)).toEqual([
      { ground: "legal-claims", category: "invoices" },
      { ground: "legal-claims", category: "marketing" },
    ]);
  });

  it.each([
    ["before any reconciliation read the ledger", 0],
    ["once a reconciliation read the restriction it holds and failed", 2],
  ])(
    "lifts nothing by a lift come due that a restriction made since the copy called off, though its worker runs it %s",
    async (_when, failed) => {
      const sequence = dueUnread(failed);
      const { ledger, database, now } = await databaseAfter(engine, sequence);
      const { database: copy } = await databaseAfter(engine, sequence, sequence.copied);
      const [first, announced, restriction] = await idsOf(database);
      expect(await liftsOf(copy)).toHaveLength(1);
      await workedUnread(ledger, copy, now, failed);
      // The lift committed the restriction first, which the copy lacked and the ledger read
      // committed, and then found itself called off.
      expect(await idsOf(copy)).toEqual([first, announced, restriction]);
      expect(await heldBy(copy)).toEqual(await heldBy(database));
      expect(await cellsOf(copy)).toEqual([{ ground: "legal-claims", category: null }]);
      await reconciled(ledger, copy, now, true);
      expect(await idsOf(copy)).toEqual([first, announced, restriction]);
      expect(await heldBy(copy)).toEqual(await heldBy(database));
    },
  );

  it.each([
    ["before any reconciliation read the ledger", 0],
    ["once a reconciliation read what it holds and failed", 2],
  ])(
    "lifts no sooner by a lift come due than the lift announced since the copy that put it off, though its worker runs it %s",
    async (_when, failed) => {
      const sequence = duePutOff(failed);
      const { ledger, database, now } = await databaseAfter(engine, sequence);
      const { database: copy } = await databaseAfter(engine, sequence, sequence.copied);
      const [first, announced, again, other] = await idsOf(database);
      await workedUnread(ledger, copy, now, failed);
      // The lift committed first what the copy lacked and the ledger read committed, the restriction
      // before the lift announced again, and then found that one in its place.
      expect(await idsOf(copy)).toEqual([first, announced, other, again]);
      expect(await liftsOf(copy)).toEqual([
        expect.objectContaining({ announcement: again, executeAt: at(HOUR + MINUTE + 3 * DAY) }),
      ]);
      expect(await heldBy(copy)).toEqual(await heldBy(database));
      await reconciled(ledger, copy, now, true);
      expect(await idsOf(copy)).toEqual([first, announced, other, again]);
      await allDue(ledger, copy, now);
      expect(await cellsOf(copy)).toEqual([{ ground: "accuracy-contested", category: null }]);
    },
  );

  it("calls off, by a restriction asked whose commit the ledger never read, the lift announced since it was asked that a lift come due committed with it before any reconciliation read the ledger", async () => {
    const { ledger, database, now } = await databaseAfter(engine, DUE_BEFORE_ASKED);
    const { database: copy } = await databaseAfter(engine, DUE_BEFORE_ASKED, 2);
    const [, , invoices, announced, marketing] = await idsOf(database);
    await workedUnread(ledger, copy, now, 0);
    // Those the ledger read committed first, then the one asked, which finds the lift standing.
    expect((await idsOf(copy)).slice(2, 5)).toEqual([invoices, announced, marketing]);
    expect(await liftsOf(copy)).toEqual([]);
    await reconciled(ledger, copy, now, true);
    await allDue(ledger, copy, now);
    expect(await cellsOf(copy)).toEqual([
      { ground: "legal-claims", category: "invoices" },
      { ground: "legal-claims", category: "marketing" },
    ]);
  });

  it("is restricted since a restriction asked after a lift, on a clock ahead of the lift's, whose commit the ledger never read", async () => {
    const { ledger, copy, database } = await restored(unreadAfterLift(50_000));
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect((await rowsOf(copy)).map(({ since }) => since)).toEqual([at(53_000)]);
    // Committed again, the ledger reads its commit: until then it held the one intention.
    const { ledger: unread } = await databaseAfter(engine, unreadAfterLift(50_000));
    for (const [store, asked] of [
      [unread, 1],
      [ledger, 0],
    ] as const) {
      expect(
        (await store.read({ limit: 10 })).filter(({ committed }) => committed === false),
      ).toHaveLength(asked);
    }
  });

  it("keeps a category restricted since its own restriction, which the ledger no longer holds, beside one restricted after", async () => {
    const sequence = restoring(
      [
        then(0, restricts("legal-claims", ["invoices"])),
        then(0, restricts("legal-claims", ["marketing"]), DAY),
      ],
      { copied: 1 },
    );
    const { ledger, database, now } = await databaseAfter(engine, sequence);
    expect(await ledger.prune?.({ before: at(HOUR) })).toBe(1);
    const { database: copy } = await databaseAfter(engine, sequence, sequence.copied);
    await reconciled(ledger, copy, now, true);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect((await rowsOf(copy)).map(({ category, since }) => ({ category, since }))).toEqual([
      { category: "invoices", since: at(0) },
      { category: "marketing", since: at(DAY) },
    ]);
  });

  it("commits again a restriction with what it calls off and holds on the copy, and one whose commit the ledger never read after every other", async () => {
    // The ledger never read the lift, the third commit, nor the restriction of another ground, the
    // fourth: on the copy the first restriction is still held when the last is committed again,
    // and the lift announced of it stands.
    const sequence = restoring(
      [
        then(0, restricts("legal-claims")),
        then(0, lifts(null, "1d")),
        then(0, lifts()),
        then(0, restricts("accuracy-contested")),
        then(0, restricts("legal-claims")),
      ],
      { unread: [2, 3] },
    );
    const { copy, database } = await restored(sequence);
    const [first, announced, , other, last] = await idsOf(database);
    expect(await idsOf(copy)).toEqual([first, announced, last, other]);
    const payloadOf = async (store: Storage) =>
      (await eventsOf(store)).find(({ id }) => id === last)?.payload;
    expect(await payloadOf(database)).toMatchObject({
      callsOff: [],
      restrictions: [{ ground: "accuracy-contested" }, { ground: "legal-claims" }],
    });
    expect(await payloadOf(copy)).toMatchObject({
      callsOff: [announced],
      restrictions: [{ ground: "legal-claims" }],
    });
    expect(await cellsOf(copy)).toEqual([
      { ground: "accuracy-contested", category: null },
      { ground: "legal-claims", category: null },
    ]);
    expect(await liftsOf(copy)).toEqual([]);
  });

  it("lifts when announced a restriction whose commit the ledger never read, which the lift announced after it names", async () => {
    const sequence = restoring(
      [then(0, restricts("legal-claims")), then(0, lifts(null, "1d"), MINUTE)],
      { unread: [0] },
    );
    const { ledger, copy, database, now } = await restored(sequence);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect(await liftsOf(copy)).toHaveLength(1);
    await allDue(ledger, copy, now);
    expect(await rowsOf(copy)).toEqual([]);
  });

  it("leaves standing a lift announced that names the restriction it commits again beside another's, whether the ledger read its commit after the lift's or never", async () => {
    const sequence = restoring(
      [
        then(0, restricts("legal-claims", ["invoices"])),
        then(1, restricts("legal-claims", ["marketing"])),
        then(0, lifts(null, "1d"), MINUTE),
      ],
      { unread: [1] },
    );
    const never = await restored(sequence);
    expect(await heldBy(never.copy)).toEqual(await heldBy(never.database));
    const { ledger, database, now } = await databaseAfter(engine, sequence);
    const [, second] = await eventsOf(database);
    if (second === undefined) throw new Error("the second restriction committed");
    await ledger.append(ledgerEntries({ events: [second], keepForMs: null, now: START }));
    const { database: copy } = await databaseAfter(engine, sequence, 0);
    await reconciled(ledger, copy, now, true);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    expect(await liftsOf(copy)).toHaveLength(1);
    await allDue(ledger, copy, now);
    expect(await rowsOf(copy)).toEqual([]);
  });

  it("is restricted on no restriction asked that a reconciliation read of the ledger before it failed, and holds what the database does once one reads it through", async () => {
    const { ledger, database, now } = await databaseAfter(engine, STOPPED_AHEAD);
    const { database: copy } = await databaseAfter(engine, STOPPED_AHEAD, 0);
    let reads = 0;
    const failing: ForgetLedger = {
      ...ledger,
      readLanded: async (args) => {
        reads += 1;
        if (reads === 2) throw new Error("the ledger is down");
        return ledger.readLanded(args);
      },
    };
    const reconciliation = reconciliationOf(failing, copy, now, { pageSize: 1 });
    await reconciliation.restored(true);
    expect(await reconciliation.reconcile(now)).toEqual({ failed: expect.any(Error) });
    expect(await cellsOf(copy)).toEqual([]);
    expect(await reconciliation.reconcile(now)).toEqual(expect.any(Number));
    await reconciled(ledger, database, now);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
  });

  it("commits the restriction asked that a reconciliation read and stopped before committing, once another reads the ledger", async () => {
    const { ledger, database, now } = await databaseAfter(engine, STOPPED_AHEAD);
    const { database: copy } = await databaseAfter(engine, STOPPED_AHEAD, 0);
    let stopped = false;
    // It stops at the transaction after the one that committed again what the ledger read
    // committed: that of the restriction asked.
    const stopping: Storage = {
      ...copy,
      transact: async (work) => {
        if (!stopped && (await eventsOf(copy)).length === 1) {
          stopped = true;
          throw new Error(DIED);
        }
        return copy.transact(work);
      },
    };
    const reconciliation = reconciliationOf(ledger, stopping, now);
    await reconciliation.restored(true);
    expect(await reconciliation.reconcile(now)).toEqual({ failed: new Error(DIED) });
    expect(await cellsOf(copy)).toEqual([{ ground: "accuracy-contested", category: null }]);
    await reconciled(ledger, copy, now, true);
    await reconciled(ledger, database, now);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
  });

  it("holds what the database does when two instances reconcile it at once", async () => {
    const { ledger, database, now } = await databaseAfter(engine, UNREAD_CALLED_OFF);
    await reconciled(ledger, database, now);
    const beside = await databaseAfter(engine, UNREAD_CALLED_OFF);
    const { database: copy } = await databaseAfter(engine, UNREAD_CALLED_OFF, 0);
    const instances = ["one", "other"].map((name) =>
      reconciliationOf(beside.ledger, copy, now, { name }),
    );
    for (const instance of instances) await instance.restored(true);
    expect(await Promise.all(instances.map((instance) => instance.reconcile(now)))).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    expect(await heldBy(copy)).toEqual(await heldBy(database));
    await holdsWhatItsStreamSays(copy);
  });

  it("commits, when the tenant freezes, the restriction a change asked and had not committed, which the change then answers with", async () => {
    const ledger = await engine().createForgetLedger({ tenant: DEFAULT_TENANT });
    const database = await engine().createStorage();
    const storage = readBy(database, ledger);
    const app = instanceOf(storage, "a", 0, ledger);
    app.meanwhile(async () => {
      await reconciliationOf(ledger, database, START).drain(START);
      expect(await cellsOf(database)).toEqual([{ ground: "legal-claims", category: null }]);
    });
    const { eventIds } = await app.restrict({ ground: "legal-claims" });
    expect(eventIds).toEqual(await idsOf(database));
    expect(await rowsOf(database)).toEqual([
      { ground: "legal-claims", category: null, by: eventIds[0], since: at(0) },
    ]);
  });
});
