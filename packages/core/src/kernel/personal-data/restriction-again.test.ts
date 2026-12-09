import { describe, expect, it } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import type {
  ProcessingRestriction,
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { createRecordingLogger } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import {
  LIFT_RESTRICTION_COMMAND,
  liftRestrictionKey,
  processingRestrictionsOf,
  restrictProcessing,
  unrestrictProcessing,
} from "./restriction.ts";
import {
  awaitsOthers,
  type FollowedFunction,
  followedIn,
  restrictAgain,
  restrictionDue,
  type Stands,
} from "./restriction-again.ts";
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

const setup = async (storage?: Storage, known = categories, prefix = "id") => {
  const live = storage ?? (await memory().createStorage());
  const { logger, entries: logs } = createRecordingLogger();
  const clock = createFixedClock();
  const ids = createSequentialIdGenerator({ prefix });
  const recorded: ForgetLedgerEntry[] = [];
  // The intentions the instance gave up, by their event's id.
  const withdrawn: string[] = [];
  const intentions = {
    record: async (entry: ForgetLedgerEntry) => {
      recorded.push(entry);
    },
    withdraw: async ({ eventId }: Pick<ForgetLedgerEntry, "eventId">) => {
      withdrawn.push(eventId);
    },
  };
  const base = (personId: string) => ({
    storage: live,
    ids,
    clock,
    logger,
    concurrencyRetries: 2,
    personId,
    categories: known,
    intentions,
    portOf: (port: string) => port,
  });
  return {
    storage: live,
    clock,
    logs,
    ids,
    logger,
    intentions,
    recorded,
    withdrawn,
    restrict: (personId: string, options: RestrictOptions = { ground: "accuracy-contested" }) =>
      restrictProcessing({ ...base(personId), options }),
    unrestrict: (personId: string, options: UnrestrictOptions = { notice: "given" }) =>
      unrestrictProcessing({ ...base(personId), options }),
  };
};

const events = (storage: Storage) => storage.eventStore.readAll({ afterPosition: 0, limit: 50 });

describe("restrictAgain", () => {
  const T1 = "2026-01-01T00:00:00.000Z";
  const T2 = "2026-01-02T00:00:00.000Z";
  const T3 = "2026-01-03T00:00:00.000Z";
  // By a hand, which says nothing of where the database stands, unless `stands` says it.
  const again = async (
    storage: Storage,
    entry: Parameters<typeof restrictAgain>[0]["entry"],
    stands?: Stands,
  ) =>
    restrictAgain({
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      logger: createRecordingLogger().logger,
      concurrencyRetries: 1,
      intentions: { record: async () => {}, withdraw: async () => {} },
      entry,
      ...(stands === undefined ? {} : { stands }),
      portOf: (port) => port,
    });
  const restrictedEntry = (eventId: string, at: string) => ({
    personId: "c-1",
    eventId,
    forgottenAt: at,
    categories: null,
    reason: "requested" as const,
    restriction: {
      type: "ProcessingRestricted" as const,
      payload: {
        personId: "c-1",
        ground: "legal-claims" as const,
        categories: null,
        restrictions: [{ ground: "legal-claims" as const, categories: null, since: at }],
      },
    },
  });

  it("commits a restriction the store lost, cancelling a lift announced on its ground, and nothing once it holds it", async () => {
    const storage = await memory().createStorage();
    await storage.scheduler.schedule({
      dedupeKey: liftRestrictionKey("c-1", "legal-claims", null),
      command: { type: LIFT_RESTRICTION_COMMAND, aggregateId: "c-1", payload: {} },
      executeAt: new Date(T2),
      scheduledAt: new Date(T2),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    const event = await again(storage, restrictedEntry("e-1", T1));
    expect(event).toMatchObject({ id: "e-1", timestamp: T1, type: "ProcessingRestricted" });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1 },
    ]);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await again(storage, restrictedEntry("e-1", T1))).toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });

  it("cancels the lifts announced of the categories its ground held, and of those it names", async () => {
    const storage = await memory().createStorage();
    await storage.persons.restrict("c-1", {
      ground: "legal-claims",
      categories: ["marketing"],
      since: new Date(T1),
    });
    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["orders"],
      since: new Date(T1),
    });
    const announced = [
      liftRestrictionKey("c-1", "legal-claims", "marketing"),
      liftRestrictionKey("c-1", "legal-claims", "invoices"),
      liftRestrictionKey("c-1", "accuracy-contested", "orders"),
    ];
    for (const dedupeKey of announced) {
      await storage.scheduler.schedule({
        dedupeKey,
        command: { type: LIFT_RESTRICTION_COMMAND, aggregateId: "c-1", payload: {} },
        executeAt: new Date(T2),
        scheduledAt: new Date(T2),
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    }
    const entry = restrictedEntry("e-1", T2);
    await again(storage, {
      ...entry,
      restriction: {
        ...entry.restriction,
        payload: {
          ...entry.restriction.payload,
          categories: ["invoices"],
          restrictions: [
            { ground: "accuracy-contested", categories: ["orders"], since: T1 },
            { ground: "legal-claims", categories: ["invoices", "marketing"], since: T1 },
          ],
        },
      },
    });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "accuracy-contested", "orders"),
    ]);
  });

  // An entry as the ledger reads one whose commit it never saw, written by a runtime that could
  // not read where the database stood.
  const intention = <Entry extends object>(entry: Entry) => ({
    ...entry,
    committed: false as const,
  });
  // An intention as this runtime writes one, with where the database stood.
  const placed = <Entry extends object>(entry: Entry) => ({
    ...intention(entry),
    reached: { position: 0, generation: 0 },
  });
  const changeEntry = (eventId: string, at: string, restriction: LedgerRestriction) => ({
    personId: "c-1",
    eventId,
    forgottenAt: at,
    categories: null,
    reason: "requested" as const,
    restriction,
  });
  const liftedEntry = (
    eventId: string,
    at: string,
    grounds: readonly RestrictionGround[],
    restrictions: readonly ProcessingRestriction[],
  ) =>
    changeEntry(eventId, at, {
      type: "ProcessingRestrictionLifted",
      payload: { personId: "c-1", grounds, categories: null, restrictions },
    });
  const announcedEntry = (eventId: string, at: string, grounds: readonly RestrictionGround[]) =>
    changeEntry(eventId, at, {
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "c-1",
        grounds,
        categories: null,
        liftsAt: "2026-01-10T00:00:00.000Z",
      },
    });

  it("commits an intention whose commit never happened while it would still change the person's restrictions", async () => {
    const storage = await memory().createStorage();
    expect(await again(storage, placed(restrictedEntry("e-1", T1)))).toMatchObject({
      id: "e-1",
      timestamp: T1,
    });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1 },
    ]);
    // Beside two other grounds, of which the changes below lift one.
    const contested: ProcessingRestriction = {
      ground: "accuracy-contested",
      categories: null,
      since: T1,
    };
    const pending: ProcessingRestriction = { ...contested, ground: "objection-pending" };
    for (const beside of [contested, pending]) {
      await storage.persons.restrict("c-1", { ...beside, since: new Date(T1) });
    }
    const announced = await again(storage, placed(announcedEntry("e-2", T1, ["legal-claims"])));
    expect(announced?.type).toBe("ProcessingRestrictionLiftAnnounced");
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
    // A restriction that adds nothing, and calls that lift off.
    const calledOff = await again(
      storage,
      placed(
        changeEntry("e-3", T2, {
          type: "ProcessingRestricted",
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: null,
            restrictions: [contested, { ...contested, ground: "legal-claims" }, pending],
          },
        }),
      ),
    );
    expect(calledOff).toMatchObject({ id: "e-3", type: "ProcessingRestricted" });
    expect(await storage.scheduler.list()).toEqual([]);
    const lifted = await again(
      storage,
      placed(liftedEntry("e-4", T3, ["legal-claims", "objection-pending"], [contested])),
    );
    expect(lifted).toMatchObject({ id: "e-4", type: "ProcessingRestrictionLifted" });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "accuracy-contested", category: null, since: T1 },
    ]);
  });

  // What a restore of a copy taken before them leaves to the reconciliation: each entry applied
  // again in the ledger's order, the first `seen` as the ledger read their commits.
  const replayed = async (entries: readonly ForgetLedgerEntry[], seen: number) => {
    const copy = await memory().createStorage();
    for (const [index, entry] of entries.entries()) {
      const read = (index < seen ? entry : placed(entry)) as Parameters<
        typeof restrictAgain
      >[0]["entry"];
      expect(await again(copy, read, "behind")).toMatchObject({ id: entry.eventId });
    }
    return copy.persons.restrictions("c-1");
  };

  it("commits again, on a copy from before them, a lift of one category of a ground and the restriction of another ground after it, though the ledger never saw them commit", async () => {
    const { storage, clock, restrict, unrestrict, recorded } = await setup();
    const day = 24 * 60 * 60_000;
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    clock.advance(day);
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    clock.advance(day);
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    clock.advance(day);
    await restrict("c-1", { ground: "accuracy-contested" });
    // The restrictions the ledger saw committed leave the ground one `since` when applied again,
    // which is not the one the lift recorded for what it left.
    expect(await replayed(recorded, 2)).toEqual(await storage.persons.restrictions("c-1"));
  });

  it("commits again, on a copy from before them, the restriction of a process that stopped and the changes made since, the person restricted since it asked, though the ledger saw none commit", async () => {
    // What an instance planned on rows read before another's commit, and never committed.
    const left = await setup(undefined, categories, "left");
    await left.restrict("c-1", { ground: "legal-claims" });
    const live = await memory().createStorage();
    const overtaking = await setup(live);
    overtaking.clock.advance(1_000);
    await overtaking.restrict("c-1", { ground: "accuracy-contested" });
    const askedAgain = await setup(live, categories, "again");
    askedAgain.clock.advance(2_000);
    await askedAgain.restrict("c-1", { ground: "legal-claims" });
    const [contested, claims] = await live.persons.restrictions("c-1");
    expect(
      await replayed([...left.recorded, ...overtaking.recorded, ...askedAgain.recorded], 0),
    ).toEqual([{ ...claims, since: left.recorded[0]?.forgottenAt }, contested]);
  });

  it("commits no intention that would no longer change the person's restrictions, though the change that left it so is dated before it", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    const restricting = (
      eventId: string,
      ground: RestrictionGround,
      categories: ProcessingRestriction["categories"],
    ) =>
      changeEntry(eventId, T2, {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground,
          categories,
          restrictions: [{ ground, categories, since: T2 }],
        },
      });
    for (const left of [
      // The restriction the person holds already, asked again.
      restricting("e-2", "legal-claims", null),
      // One of a category of the ground they are restricted on as a whole.
      restricting("e-3", "legal-claims", ["invoices"]),
      // A lift of a ground they no longer hold, which left another they no longer hold either.
      liftedEntry(
        "e-4",
        T2,
        ["accuracy-contested"],
        [{ ground: "objection-pending", categories: null, since: T1 }],
      ),
      // The announcement of a lift of a ground they no longer hold.
      announcedEntry("e-5", T2, ["accuracy-contested"]),
    ]) {
      expect(await again(storage, intention(left))).toBeNull();
      // Nor on a copy, which commits again only what says where the database stood.
      expect(await again(storage, intention(left), "behind")).toBeNull();
    }
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1 },
    ]);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });

  it("commits nothing a later change superseded, nor what the store already holds", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-2", T2));
    expect(await again(storage, restrictedEntry("e-1", T1))).toBeNull();
    expect(await again(storage, restrictedEntry("e-0", T2))).toBeNull();
    const earlier = restrictedEntry("e-1", T2);
    expect(
      await again(storage, {
        ...earlier,
        restriction: {
          ...earlier.restriction,
          payload: {
            ...earlier.restriction.payload,
            restrictions: [{ ground: "legal-claims", categories: ["invoices"], since: T2 }],
          },
        },
      }),
    ).toBeNull();
    const held = restrictedEntry("e-3", "2026-01-03T00:00:00.000Z");
    expect(
      await again(storage, {
        ...held,
        restriction: {
          ...held.restriction,
          payload: {
            ...held.restriction.payload,
            restrictions: [{ ground: "legal-claims", categories: null, since: T2 }],
          },
        },
      }),
    ).toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });

  it("commits a lift again, its rows gone and the retry of the person's letters scheduled, and an announcement with its lifts", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    const lifted = await again(storage, {
      personId: "c-1",
      eventId: "e-2",
      forgottenAt: T2,
      categories: null,
      reason: "requested",
      restriction: {
        type: "ProcessingRestrictionLifted",
        payload: { personId: "c-1", grounds: ["legal-claims"], categories: null, restrictions: [] },
      },
    });
    expect(lifted?.type).toBe("ProcessingRestrictionLifted");
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
    ]);
    const announced = await again(storage, {
      personId: "c-1",
      eventId: "e-3",
      forgottenAt: "2026-01-03T00:00:00.000Z",
      categories: null,
      reason: "requested",
      restriction: {
        type: "ProcessingRestrictionLiftAnnounced",
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          liftsAt: "2026-01-10T00:00:00.000Z",
        },
      },
    });
    expect(announced?.type).toBe("ProcessingRestrictionLiftAnnounced");
    expect(await storage.scheduler.list()).toContainEqual(
      expect.objectContaining({
        dedupeKey: liftRestrictionKey("c-1", "legal-claims", null),
        executeAt: "2026-01-10T00:00:00.000Z",
      }),
    );
  });

  const restricting = (
    eventId: string,
    at: string,
    ground: RestrictionGround,
    categories: ProcessingRestriction["categories"],
    restrictions: readonly ProcessingRestriction[] = [{ ground, categories, since: at }],
  ) =>
    changeEntry(eventId, at, {
      type: "ProcessingRestricted",
      payload: { personId: "c-1", ground, categories, restrictions },
    });
  const rowsOf = async (storage: Storage) =>
    [...(await storage.persons.restrictions("c-1"))].sort((a, b) =>
      `${a.ground}/${a.category}`.localeCompare(`${b.ground}/${b.category}`),
    );
  const committedAgain = async (
    storage: Storage,
    entries: readonly Parameters<typeof restrictAgain>[0]["entry"][],
  ) => {
    for (const entry of entries) {
      expect(await again(storage, entry, "behind")).toMatchObject({ id: entry.eventId });
    }
  };

  it("gives, on a copy, what a restriction recorded of the person's other restrictions while no restriction or lift dated after it is held, and only what it names beside one", async () => {
    const both = restricting("e-1", T2, "legal-claims", null, [
      { ground: "accuracy-contested", categories: ["invoices"], since: T1 },
      { ground: "legal-claims", categories: null, since: T2 },
    ]);
    const latest = await memory().createStorage();
    await committedAgain(latest, [both]);
    expect(await rowsOf(latest)).toEqual([
      { ground: "accuracy-contested", category: "invoices", since: T1 },
      { ground: "legal-claims", category: null, since: T2 },
    ]);
    const beside = await memory().createStorage();
    await committedAgain(beside, [restricting("e-9", T3, "unlawful-processing", null), both]);
    expect(await rowsOf(beside)).toEqual([
      { ground: "legal-claims", category: null, since: T2 },
      { ground: "unlawful-processing", category: null, since: T3 },
    ]);
  });

  it("leaves to the change dated after it, by hand, an intention that says where the database stood, and commits it again on a copy", async () => {
    const storage = await memory().createStorage();
    await again(storage, restricting("e-9", T3, "unlawful-processing", null));
    const earlier = placed(restrictedEntry("e-1", T2));
    expect(await again(storage, earlier)).toBeNull();
    expect(await again(storage, earlier, "behind")).toMatchObject({ id: "e-1", timestamp: T2 });
    expect(await rowsOf(storage)).toEqual([
      { ground: "legal-claims", category: null, since: T2 },
      { ground: "unlawful-processing", category: null, since: T3 },
    ]);
  });

  it("gives, on a copy, what a restriction names that no lift dated after it took", async () => {
    const storage = await memory().createStorage();
    await committedAgain(storage, [
      restricting("e-3", T3, "accuracy-contested", null),
      changeEntry("e-2", T2, {
        type: "ProcessingRestrictionLifted",
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: ["invoices"],
          restrictions: [{ ground: "legal-claims", categories: ["marketing"], since: T1 }],
        },
      }),
      restricting("e-1", T1, "legal-claims", ["invoices", "marketing"]),
    ]);
    expect(await rowsOf(storage)).toEqual([
      { ground: "accuracy-contested", category: null, since: T3 },
      { ground: "legal-claims", category: "marketing", since: T1 },
    ]);
    // A ground lifted as a whole since is not restricted again.
    const lifted = await memory().createStorage();
    await committedAgain(lifted, [
      liftedEntry("e-2", T2, ["legal-claims"], []),
      restrictedEntry("e-1", T1),
    ]);
    expect(await rowsOf(lifted)).toEqual([]);
    expect(await lifted.eventStore.lastPosition()).toBe(2);
  });

  it("takes, on a copy, what a lift names, and gives back what a restriction dated after it restricted again", async () => {
    const storage = await memory().createStorage();
    // What the copy held of the person, restricted before any of these.
    await storage.persons.restrict("c-1", {
      ground: "unlawful-processing",
      categories: null,
      since: new Date(T1),
    });
    await storage.persons.restrict("c-1", {
      ground: "legal-claims",
      categories: null,
      since: new Date(T1),
    });
    await committedAgain(storage, [
      // Planned on other rows, as an intention may be: it says nothing of the grounds below.
      restricting("e-4", "2026-01-04T00:00:00.000Z", "accuracy-contested", null),
      restricting("e-3", T3, "legal-claims", ["invoices", "marketing"]),
      liftedEntry("e-2", T2, ["legal-claims", "unlawful-processing"], []),
    ]);
    expect(await rowsOf(storage)).toEqual([
      { ground: "accuracy-contested", category: null, since: "2026-01-04T00:00:00.000Z" },
      { ground: "legal-claims", category: "invoices", since: T3 },
      { ground: "legal-claims", category: "marketing", since: T3 },
    ]);
  });

  it("says, in the event it commits again, what the person holds once it is done, whatever the entry recorded, and gives nothing a lift recorded once a change dated after it is held", async () => {
    const storage = await memory().createStorage();
    for (const ground of ["legal-claims", "accuracy-contested"] as const) {
      await storage.persons.restrict("c-1", { ground, categories: null, since: new Date(T1) });
    }
    await committedAgain(storage, [
      // Planned where the person held less of the ground left than they hold here.
      liftedEntry(
        "e-3",
        T3,
        ["accuracy-contested"],
        [{ ground: "legal-claims", categories: ["invoices"], since: T2 }],
      ),
      liftedEntry(
        "e-2",
        T2,
        ["legal-claims"],
        [{ ground: "accuracy-contested", categories: null, since: T1 }],
      ),
    ]);
    expect((await events(storage)).map(({ id, payload }) => [id, payload])).toEqual([
      [
        "e-3",
        expect.objectContaining({
          restrictions: [{ ground: "legal-claims", categories: null, since: T1 }],
        }),
      ],
      ["e-2", expect.objectContaining({ restrictions: [] })],
    ]);
    expect(await rowsOf(storage)).toEqual([]);
  });

  it("gives what a lift recorded of the person's other restrictions while no restriction or lift dated after it is held, and commits nothing once they hold it", async () => {
    const storage = await memory().createStorage();
    const left: ProcessingRestriction = {
      ground: "accuracy-contested",
      categories: ["invoices"],
      since: T1,
    };
    expect(await again(storage, liftedEntry("e-2", T2, ["legal-claims"], [left]))).toMatchObject({
      id: "e-2",
    });
    expect(await rowsOf(storage)).toEqual([
      { ground: "accuracy-contested", category: "invoices", since: T1 },
    ]);
    expect(await again(storage, liftedEntry("e-3", T3, ["legal-claims"], [left]))).toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });

  it("commits by hand the announcement the ledger read committing whatever the person holds, and an intention's only while it would lift something", async () => {
    const storage = await memory().createStorage();
    expect(await again(storage, placed(announcedEntry("e-1", T1, ["legal-claims"])))).toBeNull();
    const announced = await again(storage, announcedEntry("e-1", T1, ["legal-claims"]));
    expect(announced).toMatchObject({ id: "e-1" });
    // An announcement says nothing of what the person holds.
    expect(announced?.payload).not.toHaveProperty("restrictions");
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: null,
      since: new Date(T1),
    });
    expect(
      await again(storage, placed(announcedEntry("e-2", T2, ["accuracy-contested"]))),
    ).toMatchObject({ id: "e-2" });
  });

  it("commits by hand a restriction that adds nothing while a lift announced of its ground is pending, which it calls off, and not once none is", async () => {
    const { storage, clock, restrict, unrestrict, recorded } = await setup();
    await restrict("c-1", { ground: "legal-claims" });
    clock.advance(1_000);
    await unrestrict("c-1", { notice: "7d" });
    const held = await storage.persons.restrictions("c-1");
    const calling = restricting("e-1", T3, "legal-claims", null, processingRestrictionsOf(held));
    expect(await again(storage, calling)).toMatchObject({ id: "e-1" });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await again(storage, { ...calling, eventId: "e-2" })).toBeNull();
    expect(recorded).toHaveLength(2);
    expect(await storage.persons.restrictions("c-1")).toEqual(held);
  });

  it("gives, on a copy, what a restriction or a lift recorded of the person's other restrictions though an announcement dated after it is held, which says nothing of what they held", async () => {
    const other: ProcessingRestriction = {
      ground: "accuracy-contested",
      categories: ["invoices"],
      since: T1,
    };
    const restricts = await memory().createStorage();
    await committedAgain(restricts, [
      announcedEntry("e-9", T3, ["legal-claims"]),
      restricting("e-1", T2, "legal-claims", null, [
        other,
        { ground: "legal-claims", categories: null, since: T2 },
      ]),
    ]);
    expect(await rowsOf(restricts)).toEqual([
      { ground: "accuracy-contested", category: "invoices", since: T1 },
      { ground: "legal-claims", category: null, since: T2 },
    ]);
    const lifts = await memory().createStorage();
    await committedAgain(lifts, [
      announcedEntry("e-9", T3, ["legal-claims"]),
      liftedEntry("e-2", T2, ["legal-claims"], [other]),
    ]);
    expect(await rowsOf(lifts)).toEqual([
      { ground: "accuracy-contested", category: "invoices", since: T1 },
    ]);
  });

  it("commits an intention on the database it was written on as its own transaction would have, which leaves since when the person holds what else they do", async () => {
    const storage = await memory().createStorage();
    // Held since before the restriction the stream holds of it.
    const held = { ground: "legal-claims" as const, categories: null, since: T1 };
    await again(storage, restricting("e-1", T2, "legal-claims", null));
    await storage.persons.unrestrict("c-1", held);
    await storage.persons.restrict("c-1", { ...held, since: new Date(T1) });
    const added = { ground: "accuracy-contested" as const, categories: null, since: T3 };
    const written = {
      ...intention(restricting("e-2", T3, "accuracy-contested", null, [added, held])),
      reached: { position: await storage.eventStore.lastPosition(), generation: 0 },
    };
    expect(await again(storage, written, "written")).toMatchObject({ id: "e-2", timestamp: T3 });
    expect(await rowsOf(storage)).toEqual([
      { ground: "accuracy-contested", category: null, since: T3 },
      { ground: "legal-claims", category: null, since: T1 },
    ]);
  });

  it("adds what a restriction names, and nothing else it recorded, of an intention that does not say where the database stood, and leaves the person what they hold", async () => {
    for (const stands of [undefined, "behind", "written"] as const) {
      const storage = await memory().createStorage();
      await again(storage, restricting("e-1", T1, "accuracy-contested", ["invoices"]));
      // Planned where the person held another ground, and not the one they hold.
      const recorded = [
        { ground: "legal-claims" as const, categories: null, since: T2 },
        { ground: "unlawful-processing" as const, categories: null, since: T1 },
      ];
      const added = await again(
        storage,
        intention(restricting("e-2", T2, "legal-claims", null, recorded)),
        stands,
      );
      expect(added).toMatchObject({
        id: "e-2",
        timestamp: T2,
        payload: {
          restrictions: [
            { ground: "accuracy-contested", categories: ["invoices"], since: T1 },
            { ground: "legal-claims", categories: null, since: T2 },
          ],
        },
      });
      expect(await rowsOf(storage)).toEqual([
        { ground: "accuracy-contested", category: "invoices", since: T1 },
        { ground: "legal-claims", category: null, since: T2 },
      ]);
    }
  });

  it("leaves such a restriction to a change dated after it that the stream holds, on a copy as by hand", async () => {
    for (const stands of [undefined, "behind", "written"] as const) {
      const storage = await memory().createStorage();
      await again(storage, restricting("e-9", T3, "accuracy-contested", null));
      expect(
        await again(storage, intention(restricting("e-1", T2, "legal-claims", null)), stands),
      ).toBeNull();
      expect(await rowsOf(storage)).toEqual([
        { ground: "accuracy-contested", category: null, since: T3 },
      ]);
    }
  });

  it("leaves to whoever asked a lift, or its announcement, that does not say where the database stood, though it would lift what the person holds", async () => {
    for (const stands of [undefined, "behind", "written"] as const) {
      const storage = await memory().createStorage();
      await again(storage, restrictedEntry("e-1", T1));
      for (const left of [
        liftedEntry("e-2", T2, ["legal-claims"], []),
        announcedEntry("e-3", T2, ["legal-claims"]),
      ]) {
        expect(await again(storage, intention(left), stands)).toBeNull();
      }
      expect(await rowsOf(storage)).toEqual([
        { ground: "legal-claims", category: null, since: T1 },
      ]);
      expect(await storage.scheduler.list()).toEqual([]);
      expect(await storage.eventStore.lastPosition()).toBe(1);
    }
  });

  it("decides as a hand would an entry that does not say where the database stood, though told it stands where it was written", async () => {
    const storage = await memory().createStorage();
    await again(storage, restricting("e-9", T3, "unlawful-processing", null));
    expect(await again(storage, restrictedEntry("e-1", T2), "written")).toBeNull();
    expect(
      await again(storage, restrictedEntry("e-2", "2026-01-04T00:00:00.000Z"), "written"),
    ).toMatchObject({
      id: "e-2",
    });
  });

  const T4 = "2026-01-04T00:00:00.000Z";
  const T5 = "2026-01-05T00:00:00.000Z";
  const following = <Entry extends { readonly restriction: LedgerRestriction }>(
    entry: Entry,
    follows: string | null,
  ) => ({ ...entry, restriction: { ...entry.restriction, follows } });
  // Read from a ledger that says what each of the person's changes followed.
  const read = (
    storage: Storage,
    entry: Parameters<typeof restrictAgain>[0]["entry"],
    stands: Stands | undefined,
    followed: FollowedFunction,
  ) =>
    restrictAgain({
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      logger: createRecordingLogger().logger,
      concurrencyRetries: 1,
      intentions: { record: async () => {}, withdraw: async () => {} },
      entry,
      ...(stands === undefined ? {} : { stands }),
      followed,
      portOf: (port) => port,
    });
  const saying =
    (said: Readonly<Record<string, string | null | undefined>>): FollowedFunction =>
    async ({ id }) =>
      said[id];
  // A person restricted on two grounds, the second after the first, and a lift of the first whose
  // clock ran ahead: it is dated after both.
  const twiceRestricted = async (): Promise<Storage> => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    await again(storage, restricting("e-3", T2, "accuracy-contested", null), "behind");
    return storage;
  };
  const BOTH = [
    { ground: "accuracy-contested", category: null, since: T2 },
    { ground: "legal-claims", category: null, since: T1 },
  ];
  const KEPT = { ground: "accuracy-contested", categories: null, since: T2 } as const;

  it("commits no lift, or its announcement, the ledger never read committing once another change followed the one it did, on a copy as by hand, and refuses nothing", async () => {
    for (const stands of [undefined, "behind"] as const) {
      for (const left of [
        liftedEntry("e-2", T3, ["legal-claims"], [KEPT]),
        announcedEntry("e-2", T3, ["legal-claims"]),
      ]) {
        const storage = await twiceRestricted();
        const entry = following(placed(left), "e-1");
        const followed = saying({ "e-1": null, "e-3": "e-1" });
        expect(await read(storage, entry, stands, followed)).toBeNull();
        expect(await restrictionDue(storage, entry, followed)).toBe(false);
        expect(await rowsOf(storage)).toEqual(BOTH);
        expect(await storage.scheduler.list()).toEqual([]);
        expect(await storage.checkpointStore.get(refusalRowOf("e-2"))).toBe(0);
        // The ledger is not asked of a database that stands where the lift was written: what the
        // lift followed and its stream decide.
        const unasked: FollowedFunction = async () => {
          throw new Error("the ledger was asked");
        };
        const written = { ...following(entry, "e-3"), reached: { position: 2, generation: 0 } };
        expect(await read(storage, written, "written", unasked)).toMatchObject({ id: "e-2" });
      }
    }
  });

  it("commits such a lift while no other change followed the one it did, or one followed it, or the ledger does not say", async () => {
    for (const [said, later] of [
      [{ "e-1": "e-0", "e-3": null }, false],
      [{ "e-1": null, "e-3": undefined }, false],
      [{ "e-1": null, "e-3": "e-1", "e-4": "e-2" }, true],
    ] as const) {
      const storage = await twiceRestricted();
      if (later) await again(storage, restricting("e-4", T4, "objection-pending", null), "behind");
      const entry = following(placed(liftedEntry("e-2", T3, ["legal-claims"], [])), "e-1");
      // By hand, the change dated after it supersedes it.
      expect(await restrictionDue(storage, entry, saying(said))).toBe(!later);
      expect(await read(storage, entry, "behind", saying(said))).toMatchObject({ id: "e-2" });
      expect((await rowsOf(storage)).map(({ ground }) => ground)).not.toContain("legal-claims");
    }
  });

  it("asks the ledger nothing of a restriction, of a change it read committing, of one that names another, nor of one that does not say what it followed", async () => {
    const lift = placed(liftedEntry("e-2", T3, ["legal-claims"], []));
    const awaited = following(lift, "e-1");
    expect(awaitsOthers(awaited)).toBe(true);
    expect(awaitsOthers(following(lift, null))).toBe(true);
    expect(
      awaitsOthers(following(placed(announcedEntry("e-2", T3, ["legal-claims"])), "e-1")),
    ).toBe(true);
    expect(awaitsOthers(lift)).toBe(false);
    expect(awaitsOthers(following(liftedEntry("e-2", T3, ["legal-claims"], []), "e-1"))).toBe(
      false,
    );
    expect(awaitsOthers({ ...awaited, appliedAgain: { eventId: "e-0", forgottenAt: T1 } })).toBe(
      false,
    );
    expect(awaitsOthers(following(placed(restrictedEntry("e-2", T3)), "e-1"))).toBe(false);
    expect(
      awaitsOthers({
        personId: "c-1",
        eventId: "e-2",
        forgottenAt: T3,
        categories: null,
        reason: "requested",
        committed: false,
      }),
    ).toBe(false);
    // Committed again on a copy, whatever the others followed.
    const followed = saying({ "e-1": null, "e-3": "e-1" });
    for (const entry of [
      lift,
      following(liftedEntry("e-2", T3, ["legal-claims"], []), "e-1"),
      following(placed(restricting("e-2", T3, "objection-pending", null)), "e-1"),
    ]) {
      const storage = await twiceRestricted();
      expect(await read(storage, entry, "behind", followed)).toMatchObject({ id: "e-2" });
    }
  });

  it("commits where it was written a lift, or its announcement, of a category of one ground, the person restricted as a whole on another, while the change it followed is their latest, and neither once another committed before the ledger took it, nor one that does not say what it followed", async () => {
    const invoices = ["invoices"] as ProcessingRestriction["categories"];
    const payload = { personId: "c-1", grounds: ["legal-claims"], categories: invoices } as const;
    for (const restriction of [
      { type: "ProcessingRestrictionLifted", payload: { ...payload, restrictions: [KEPT] } },
      {
        type: "ProcessingRestrictionLiftAnnounced",
        payload: { ...payload, liftsAt: "2026-01-10T00:00:00.000Z" },
      },
    ] as const) {
      for (const [follows, commits] of [
        ["e-3", true],
        ["e-1", false],
        [undefined, false],
      ] as const) {
        const storage = await memory().createStorage();
        await again(storage, restricting("e-1", T1, "legal-claims", invoices));
        await again(storage, restricting("e-3", T2, "accuracy-contested", null), "behind");
        const written = {
          ...changeEntry("e-5", T3, restriction),
          committed: false as const,
          reached: { position: 2, generation: 0 },
        };
        const entry = follows === undefined ? written : following(written, follows);
        expect((await again(storage, entry, "written"))?.id ?? null).toBe(commits ? "e-5" : null);
        expect((await storage.checkpointStore.get(refusalRowOf("e-5"))) > 0).toBe(!commits);
      }
    }
  });

  it("refuses where it was written a lift, or its announcement, of a ground the person holds nothing of, though it followed their latest change, or none of a person with none", async () => {
    const held = { ground: "legal-claims", categories: null, since: T1 } as const;
    for (const left of [
      liftedEntry("e-5", T3, ["accuracy-contested"], [held]),
      announcedEntry("e-5", T3, ["accuracy-contested"]),
    ]) {
      for (const follows of ["e-1", null]) {
        const storage = await memory().createStorage();
        if (follows !== null) await again(storage, restrictedEntry("e-1", T1));
        const entry = {
          ...following(left, follows),
          committed: false as const,
          reached: { position: follows === null ? 0 : 1, generation: 0 },
        };
        expect(await again(storage, entry, "written")).toBeNull();
        expect(await storage.checkpointStore.get(refusalRowOf("e-5"))).toBe(Date.parse(T3));
        expect(await rowsOf(storage)).toHaveLength(follows === null ? 0 : 1);
      }
    }
  });

  it("commits a lift though another that waits with it followed the same change, unless a change, committed or waiting too, followed that one, and whatever followed the same one once a change followed it", async () => {
    const entry = following(placed(liftedEntry("e-5", T4, ["legal-claims"], [KEPT])), "e-3");
    const waitingWith = async (
      waiting: Readonly<Record<string, string | null>>,
      said: Readonly<Record<string, string | null>> = {},
      prepared: (storage: Storage) => Promise<unknown> = async () => {},
    ) => {
      const storage = await twiceRestricted();
      await prepared(storage);
      const committed = await restrictAgain({
        storage,
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(),
        logger: createRecordingLogger().logger,
        concurrencyRetries: 1,
        intentions: { record: async () => {}, withdraw: async () => {} },
        entry,
        stands: "behind",
        followed: saying({ "e-1": null, "e-3": "e-1", ...said }),
        waiting: new Map(Object.entries(waiting)),
        portOf: (port) => port,
      });
      // Nothing is refused for one left.
      expect(await storage.checkpointStore.get(refusalRowOf("e-5"))).toBe(0);
      return committed?.id ?? null;
    };
    const later = (storage: Storage) =>
      again(storage, restricting("e-4", T5, "objection-pending", null), "behind");
    // Nothing says which of the two committed: the first read is.
    expect(await waitingWith({ "e-6": "e-3" })).toBe("e-5");
    expect(await waitingWith({})).toBe("e-5");
    expect(await waitingWith({ "e-5": "e-3" })).toBe("e-5");
    // The other committed, as the change that followed it says, which waits too or is committed.
    expect(await waitingWith({ "e-6": "e-3", "e-7": "e-6" })).toBeNull();
    expect(await waitingWith({ "e-6": "e-3" }, { "e-4": "e-6" }, later)).toBeNull();
    // One that followed another change tells nothing, though a change followed it.
    expect(await waitingWith({ "e-6": "e-1", "e-7": "e-6" })).toBe("e-5");
    // It committed itself, as the change that followed it says.
    expect(await waitingWith({ "e-6": "e-3", "e-7": "e-6", "e-8": "e-5" })).toBe("e-5");
    expect(await waitingWith({ "e-6": "e-3", "e-7": "e-6" }, { "e-4": "e-5" }, later)).toBe("e-5");
  });

  it("reads again what the others followed when a change commits before its transaction, and decides by that one too", async () => {
    const storage = await twiceRestricted();
    const entry = following(placed(liftedEntry("e-2", T5, ["legal-claims"], [])), "e-3");
    let asked = 0;
    const followed: FollowedFunction = async ({ id }) => {
      asked += 1;
      // Another instance restricts the person, having planned it after the same change.
      if (asked === 2) {
        await again(storage, restricting("e-4", T4, "objection-pending", null), "behind");
      }
      return { "e-1": null, "e-3": "e-1", "e-4": "e-3" }[id];
    };
    expect(await read(storage, entry, "behind", followed)).toBeNull();
    expect(asked).toBe(5);
    expect((await rowsOf(storage)).map(({ ground }) => ground)).toEqual([
      "accuracy-contested",
      "legal-claims",
      "objection-pending",
    ]);
  });

  it("reads what a change followed from the entry the ledger holds of its event, and nothing of one it does not hold or that does not say", async () => {
    const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
    await ledger.append([
      following(restrictedEntry("e-1", T1), null),
      following(restricting("e-2", T2, "accuracy-contested", null), "e-1"),
      restricting("e-3", T3, "objection-pending", null),
      { personId: "c-1", eventId: "e-5", forgottenAt: T3, categories: null, reason: "requested" },
    ]);
    const followed = followedIn(ledger);
    expect(await followed({ id: "e-1", timestamp: T1 })).toBeNull();
    expect(await followed({ id: "e-2", timestamp: T2 })).toBe("e-1");
    expect(await followed({ id: "e-3", timestamp: T3 })).toBeUndefined();
    expect(await followed({ id: "e-2", timestamp: T3 })).toBeUndefined();
    expect(await followed({ id: "e-4", timestamp: T2 })).toBeUndefined();
    // An entry of another kind says nothing.
    expect(await followed({ id: "e-5", timestamp: T3 })).toBeUndefined();
  });
});
