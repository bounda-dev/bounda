import { describe, expect, it, vi } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { PersonStore, StoredRestriction } from "../../adapter/storage/person-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConcurrencyError,
  ForgetLedgerEntryAheadError,
  ProcessingRestrictedError,
  TenantFrozenError,
  ValidationError,
} from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import type { LiftedRestriction } from "../../modules/bounda-events.ts";
import type {
  ProcessingRestriction,
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { createRecordingLogger, unrecordedCategories } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { type AskedRestriction, createForgetIntentions } from "./intention.ts";
import { restrictionEntry } from "./ledger-outbox.ts";
import {
  opensRequested,
  refuseRestricted,
  refuseRestrictedRead,
  restrictedPersonOf,
} from "./refusal.ts";
import {
  LIFT_RESTRICTION_COMMAND,
  liftAnnounced,
  liftRestrictionKey,
  processingRestrictionsOf,
  restrictAgain,
  restrictionDue,
  restrictProcessing,
  unrestrictProcessing,
} from "./restriction.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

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

// An instance of the app, which writes the restrictions it is asked to `recorded`, where its lifts
// read them: the ledger, when instances share it.
const setup = async (
  storage?: Storage,
  known = categories,
  prefix = "id",
  recorded: ForgetLedgerEntry[] = [],
) => {
  const live = storage ?? (await memory().createStorage());
  const { logger, entries: logs } = createRecordingLogger();
  const clock = createFixedClock();
  const ids = createSequentialIdGenerator({ prefix });
  const intentions = {
    record: async (entry: ForgetLedgerEntry) => {
      recorded.push(entry);
    },
    // The restrictions it wrote to the ledger, each read as one whose commit the ledger never saw.
    asked: async (personId: string) =>
      recorded
        .filter((entry) => entry.personId === personId)
        .map((entry) => ({ ...entry, committed: false }) as AskedRestriction),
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
    addressOf: ((address) => address) as CurrentAddressFunction,
  });
  return {
    storage: live,
    clock,
    logs,
    ids,
    logger,
    intentions,
    recorded,
    restrict: (
      personId: string,
      options: RestrictOptions = { ground: "accuracy-contested" },
      actor?: string,
    ) => restrictProcessing({ ...base(personId), options, actor }),
    unrestrict: (
      personId: string,
      options: UnrestrictOptions = { notice: "given" },
      actor?: string,
    ) => unrestrictProcessing({ ...base(personId), options, actor }),
  };
};

// A change of restrictions as written before changes named what they call off, lift or replace.
const written = (change: object): LedgerRestriction => change as LedgerRestriction;

const events = (storage: Storage) => storage.eventStore.readAll({ afterPosition: 0, limit: 50 });

describe("processingRestrictionsOf", () => {
  it("says one restriction per ground, in the order of article 18(1), since its oldest row, those of the categories under the person as a whole left out", () => {
    expect(
      processingRestrictionsOf([
        { ground: "legal-claims", category: "invoices", since: "2026-01-02T00:00:00.000Z" },
        { ground: "accuracy-contested", category: "profile", since: "2026-01-03T00:00:00.000Z" },
        { ground: "accuracy-contested", category: "contact", since: "2026-01-01T00:00:00.000Z" },
        { ground: "objection-pending", category: null, since: "2026-01-04T00:00:00.000Z" },
      ]),
    ).toEqual([
      {
        ground: "accuracy-contested",
        categories: ["contact", "profile"],
        since: "2026-01-01T00:00:00.000Z",
      },
      { ground: "legal-claims", categories: ["invoices"], since: "2026-01-02T00:00:00.000Z" },
      { ground: "objection-pending", categories: null, since: "2026-01-04T00:00:00.000Z" },
    ]);
    expect(processingRestrictionsOf([])).toEqual([]);
    expect(
      processingRestrictionsOf([
        { ground: "legal-claims", category: "invoices", since: "2026-01-02T00:00:00.000Z" },
        { ground: "legal-claims", category: null, since: "2026-01-03T00:00:00.000Z" },
      ]),
    ).toEqual([{ ground: "legal-claims", categories: null, since: "2026-01-03T00:00:00.000Z" }]);
  });
});

describe("restrictProcessing", () => {
  it("records the restriction and appends ProcessingRestricted with every restriction the person has, answering like a command", async () => {
    const { storage, restrict, logs } = await setup();
    expect(await restrict("c-1")).toEqual({
      scheduled: false,
      aggregateType: "bounda",
      aggregateId: "c-1",
      version: 1,
      eventIds: ["id-2"],
      eventTypes: ["ProcessingRestricted"],
      position: 1,
    });
    expect(await storage.persons.get("c-1")).toMatchObject({
      person: "c-1",
      restrictedSince: "2026-01-01T00:00:00.000Z",
    });
    expect(await events(storage)).toEqual([
      {
        id: "id-2",
        aggregateType: "bounda",
        aggregateId: "c-1",
        version: 1,
        position: 1,
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "accuracy-contested",
          categories: null,
          callsOff: [],
          restrictions: [
            { ground: "accuracy-contested", categories: null, since: "2026-01-01T00:00:00.000Z" },
          ],
        },
        person: "c-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        metadata: {
          correlationId: "id-1",
          causationId: "id-1",
          depth: 0,
          schemaVersion: 1,
          system: true,
        },
      },
    ]);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(logs).toEqual([
      {
        level: "info",
        message: "processing restricted",
        fields: { personId: "c-1", ground: "accuracy-contested", changed: true },
      },
    ]);
  });

  it("restricts categories, each once, and adds a ground beside another", async () => {
    const { storage, clock, restrict } = await setup();
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing", "marketing"] });
    clock.advance(1_000);
    expect(
      (await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] })).eventIds,
    ).toEqual([]);
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    const [, second] = await events(storage);
    expect(second?.payload).toEqual({
      personId: "c-1",
      ground: "legal-claims",
      categories: ["invoices"],
      callsOff: [],
      restrictions: [
        { ground: "legal-claims", categories: ["invoices"], since: "2026-01-01T00:00:01.000Z" },
        {
          ground: "objection-pending",
          categories: ["marketing"],
          since: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("adds a category to a ground that holds another, and says both since the first", async () => {
    const { storage, clock, restrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    clock.advance(1_000);
    expect(
      (await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] }))
        .eventTypes,
    ).toEqual(["ProcessingRestricted"]);
    expect((await events(storage)).at(-1)?.payload).toEqual({
      personId: "c-1",
      ground: "legal-claims",
      categories: ["marketing", "invoices"],
      callsOff: [],
      restrictions: [
        {
          ground: "legal-claims",
          categories: ["invoices", "marketing"],
          since: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      {
        ground: "legal-claims",
        category: "marketing",
        since: "2026-01-01T00:00:00.000Z",
        by: "id-2",
      },
      {
        ground: "legal-claims",
        category: "invoices",
        since: "2026-01-01T00:00:01.000Z",
        by: "id-4",
      },
      {
        ground: "legal-claims",
        category: "marketing",
        since: "2026-01-01T00:00:01.000Z",
        by: "id-4",
      },
    ]);
  });

  it("dates a category from the change that restricted it again beside another, its clock behind the first's, once the other is lifted", async () => {
    const { storage, clock, restrict, unrestrict } = await setup();
    const behind = await setup(storage, categories, "b");
    clock.advance(5_000);
    await restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] });
    await behind.restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["marketing", "invoices"],
    });
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    const marketing = [
      {
        ground: "accuracy-contested",
        categories: ["marketing"],
        since: "2026-01-01T00:00:00.000Z",
      },
    ];
    expect((await events(storage)).at(-1)?.payload).toMatchObject({ restrictions: marketing });
    expect(processingRestrictionsOf(await storage.persons.restrictions("c-1"))).toEqual(marketing);
  });

  // An instance whose first transaction another change overtakes, once its intention is written.
  const overtaken = (live: Storage, by: () => Promise<unknown>): Storage => {
    let crossed = false;
    return {
      ...live,
      transact: async (work) => {
        if (!crossed) {
          crossed = true;
          await by();
        }
        return live.transact(work);
      },
    };
  };

  it("rejects with the freeze of a tenant frozen before anything of the change was committed", async () => {
    const live = await memory().createStorage();
    await (await setup(live, categories, "other")).restrict("c-1", { ground: "legal-claims" });
    const frozen = new TenantFrozenError("default", "2026-01-01T00:00:00.000Z");
    const { restrict, recorded } = await setup({
      ...live,
      transact: () => Promise.reject(frozen),
    });
    await expect(restrict("c-1")).rejects.toBe(frozen);
    expect(recorded).toHaveLength(1);
    expect(await live.eventStore.lastPosition()).toBe(1);
  });

  it("answers the restriction a freeze committed of what it asked, its own commit refused", async () => {
    const live = await memory().createStorage();
    const frozen = new TenantFrozenError("default", "2026-01-01T00:00:00.000Z");
    const recorded: ForgetLedgerEntry[] = [];
    const { ids, clock } = await setup(live, categories, "freeze");
    const { restrict } = await setup(
      {
        ...live,
        transact: async () => {
          const [entry] = await (await setup(live, categories, "x", recorded)).intentions.asked(
            "c-1",
          );
          if (entry === undefined) throw new Error("no restriction asked");
          await restrictAgain({
            storage: live,
            ids,
            clock,
            concurrencyRetries: 1,
            entry,
            addressOf: (address) => address,
          });
          throw frozen;
        },
      },
      categories,
      "id",
      recorded,
    );
    expect(await restrict("c-1")).toMatchObject({ eventIds: [recorded[0]?.eventId] });
    expect(await live.persons.restrictions("c-1")).toHaveLength(1);
  });

  it("rejects with the freeze of a tenant frozen once a lift committed the restriction it asked and took it, leaving it asked again for the reconciliation", async () => {
    const live = await memory().createStorage();
    const frozen = new TenantFrozenError("default", "2026-01-01T00:00:00.000Z");
    const recorded: ForgetLedgerEntry[] = [];
    const lifting = await setup(live, categories, "lift", recorded);
    const { restrict } = await setup(
      overtaken({ ...live, transact: () => Promise.reject(frozen) }, () =>
        lifting.unrestrict("c-1"),
      ),
      categories,
      "id",
      recorded,
    );
    await expect(restrict("c-1")).rejects.toBe(frozen);
    expect((await events(live)).map(({ type }) => type)).toEqual([
      "ProcessingRestricted",
      "ProcessingRestrictionLifted",
    ]);
    expect(lifting.logs).toContainEqual({
      level: "info",
      message: "restriction asked committed before a lift",
      fields: { personId: "c-1", eventId: recorded[0]?.eventId },
    });
    expect(recorded.map(({ eventId }) => eventId)).toEqual(["id-2", "id-3"]);
    // The reconciliation, once the freeze ends.
    const [, entry] = await lifting.intentions.asked("c-1");
    if (entry === undefined) throw new Error("no restriction asked again");
    await restrictAgain({
      storage: live,
      ids: lifting.ids,
      clock: lifting.clock,
      concurrencyRetries: 1,
      entry,
      addressOf: (address) => address,
    });
    expect(await live.persons.restrictions("c-1")).toEqual([
      expect.objectContaining({ ground: "accuracy-contested", by: "id-3" }),
    ]);
  });

  it("dates a lift once it committed the restrictions asked, after them on its own clock", async () => {
    const live = await memory().createStorage();
    const frozen = new TenantFrozenError("default", "2026-01-01T00:00:00.000Z");
    const recorded: ForgetLedgerEntry[] = [];
    const asking = await setup(
      { ...live, transact: () => Promise.reject(frozen) },
      categories,
      "id",
      recorded,
    );
    await expect(asking.restrict("c-1")).rejects.toBe(frozen);
    const passing: { time?: () => void } = {};
    const lifting = await setup(
      overtaken(live, async () => passing.time?.()),
      categories,
      "lift",
      recorded,
    );
    passing.time = () => lifting.clock.advance(5_000);
    await lifting.unrestrict("c-1");
    expect((await events(live)).map(({ type, timestamp }) => [type, timestamp])).toEqual([
      ["ProcessingRestricted", "2026-01-01T00:00:00.000Z"],
      ["ProcessingRestrictionLifted", "2026-01-01T00:00:05.000Z"],
    ]);
  });

  it("commits before a lift the restriction and the lift announced the ledger read committed that the person's events lack, and writes nothing for one they hold", async () => {
    // Made on the database a copy was taken of, after it: the copy lacks them.
    const since = await setup(undefined, categories, "since");
    await since.restrict("c-1", { ground: "legal-claims" });
    await since.unrestrict("c-1", { notice: "3d" });
    const [lacked, announced] = (await events(since.storage)).map(restrictionEntry);
    const copy = await setup();
    await copy.restrict("c-1");
    const [held] = (await events(copy.storage)).map(restrictionEntry);
    if (lacked === undefined || announced === undefined || held === undefined) {
      throw new Error("no change committed");
    }
    let changes = 0;
    await unrestrictProcessing({
      storage: copy.storage,
      ids: copy.ids,
      clock: copy.clock,
      logger: copy.logger,
      concurrencyRetries: 2,
      personId: "c-1",
      categories,
      intentions: { asked: async () => [held, lacked, announced] as AskedRestriction[] },
      addressOf: (address) => address,
      options: { notice: "given" },
      report: {
        changing: () => {
          changes += 1;
        },
        changed: () => undefined,
      },
    });
    expect((await events(copy.storage)).map(({ id, type }) => [id, type])).toEqual([
      [held.eventId, "ProcessingRestricted"],
      [lacked.eventId, "ProcessingRestricted"],
      [announced.eventId, "ProcessingRestrictionLiftAnnounced"],
      [expect.any(String), "ProcessingRestrictionLifted"],
    ]);
    expect(await copy.storage.persons.restrictions("c-1")).toEqual([]);
    // Once for each change it committed first and once for the lift: none for the one held.
    expect(changes).toBe(3);
    expect(
      copy.logs
        .filter(({ message }) => message.endsWith("committed before a lift"))
        .map(({ message, fields }) => [message, fields]),
    ).toEqual([
      ["restriction asked committed before a lift", { personId: "c-1", eventId: lacked.eventId }],
      ["lift announced committed before a lift", { personId: "c-1", eventId: announced.eventId }],
    ]);
  });

  it("keeps in the ledger who asked a restriction whose call died before its commit, and names them on the event a lift commits it with", async () => {
    const storage = await memory().createStorage();
    const recorded: ForgetLedgerEntry[] = [];
    const died = await setup(
      { ...storage, transact: () => Promise.reject(new Error("process died")) },
      categories,
      "died",
      recorded,
    );
    await expect(died.restrict("c-1", { ground: "legal-claims" }, "officer-1")).rejects.toThrow(
      "process died",
    );
    expect(recorded).toEqual([
      expect.objectContaining({
        actor: "officer-1",
        restriction: expect.objectContaining({ type: "ProcessingRestricted" }),
      }),
    ]);
    const live = await setup(storage, categories, "id", recorded);
    await live.unrestrict("c-1", { notice: "given" }, "officer-2");
    expect((await events(storage)).map(({ type, metadata }) => [type, metadata.actor])).toEqual([
      ["ProcessingRestricted", "officer-1"],
      ["ProcessingRestrictionLifted", "officer-2"],
    ]);
    expect((await events(storage)).map(restrictionEntry).map(({ actor }) => actor)).toEqual([
      "officer-1",
      "officer-2",
    ]);
  });

  it("writes nothing and tells of none for a restriction another instance committed once the lift found the person's events lacking it", async () => {
    const since = await setup(undefined, categories, "since");
    await since.restrict("c-1", { ground: "legal-claims" });
    const [lacked] = (await events(since.storage)).map(restrictionEntry);
    const copy = await setup();
    await copy.restrict("c-1");
    if (lacked === undefined) throw new Error("no change committed");
    const entry = lacked as AskedRestriction;
    // The other instance commits it between the lift's read and its transaction.
    let other: Promise<unknown> | undefined;
    const overtaking: Storage = {
      ...copy.storage,
      eventStore: {
        ...copy.storage.eventStore,
        readOne: async (query) => {
          const read = await copy.storage.eventStore.readOne(query);
          if (query.eventId === entry.eventId) {
            other ??= restrictAgain({
              storage: copy.storage,
              ids: copy.ids,
              clock: copy.clock,
              concurrencyRetries: 2,
              entry,
              addressOf: (address) => address,
            });
            await other;
          }
          return read;
        },
      },
    };
    let changes = 0;
    await unrestrictProcessing({
      storage: overtaking,
      ids: copy.ids,
      clock: copy.clock,
      logger: copy.logger,
      concurrencyRetries: 2,
      personId: "c-1",
      categories,
      intentions: { asked: async () => [entry] },
      addressOf: (address) => address,
      options: { notice: "given" },
      report: {
        changing: () => {
          changes += 1;
        },
        changed: () => undefined,
      },
    });
    expect((await events(copy.storage)).map(({ id, type }) => [id, type])).toEqual([
      [expect.any(String), "ProcessingRestricted"],
      [entry.eventId, "ProcessingRestricted"],
      [expect.any(String), "ProcessingRestrictionLifted"],
    ]);
    // It found the restriction due, and then the lift: the other instance's commit is not its own.
    expect(changes).toBe(2);
    expect(copy.logs.filter(({ message }) => message.endsWith("committed before a lift"))).toEqual(
      [],
    );
  });

  it("waits for newer code, lifting nothing, while the ledger holds an entry of the person that records a field, or a change of restrictions, only that code knows", async () => {
    const restricted: ForgetLedgerEntry = {
      personId: "c-1",
      eventId: "r-newer",
      forgottenAt: "2026-01-01T00:00:00.000Z",
      categories: null,
      reason: "requested",
      restriction: {
        type: "ProcessingRestricted",
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: [],
          restrictions: [],
        },
      },
    };
    for (const [newer, field, type] of [
      [{ ...restricted, scope: { until: "2027-01-01" } }, "scope", null],
      [
        { ...restricted, restriction: { type: "ProcessingRestrictionExtended", payload: {} } },
        "restriction.type",
        "ProcessingRestrictionExtended",
      ],
    ] as const) {
      const storage = await memory().createStorage();
      const { restrict } = await setup(storage, categories, "app", []);
      await restrict("c-1", { ground: "legal-claims" });
      const before = await storage.persons.restrictions("c-1");
      const clock = createFixedClock(new Date("2026-03-01T00:00:00.000Z"));
      const ledger = createMemoryForgetLedgers().ledgerOf(DEFAULT_TENANT);
      await ledger.append([newer as unknown as ForgetLedgerEntry]);
      const lifting = unrestrictProcessing({
        storage,
        ids: createSequentialIdGenerator({ prefix: "lift" }),
        clock,
        logger: silentLogger,
        concurrencyRetries: 2,
        personId: "c-1",
        categories,
        intentions: createForgetIntentions({
          categories: unrecordedCategories,
          ledger: boundForgetLedger({ ledger, timeoutMs: 1_000, clock }),
          ids: createSequentialIdGenerator({ prefix: "i" }),
          clock,
          logger: silentLogger,
        }),
        addressOf: (address) => address,
        options: { ground: "legal-claims", notice: "given" },
      });
      await expect(lifting).rejects.toEqual(
        new ForgetLedgerEntryAheadError({ eventId: "r-newer", field, type }),
      );
      expect(await storage.persons.restrictions("c-1")).toEqual(before);
      expect((await events(storage)).map(({ type }) => type)).toEqual(["ProcessingRestricted"]);
    }
  });

  it("answers the restriction a lift committed for it, the lift it announced naming another's rows alone", async () => {
    const live = await memory().createStorage();
    const recorded: ForgetLedgerEntry[] = [];
    const other = await setup(live, categories, "other", recorded);
    await other.restrict("c-1", { ground: "legal-claims" });
    const { restrict } = await setup(
      overtaken(live, () => other.unrestrict("c-1", { notice: "1d", ground: "legal-claims" })),
      categories,
      "id",
      recorded,
    );
    expect((await restrict("c-1")).eventIds).toEqual([recorded[1]?.eventId]);
    expect((await events(live)).map(({ type }) => type)).toEqual([
      "ProcessingRestricted",
      "ProcessingRestricted",
      "ProcessingRestrictionLiftAnnounced",
    ]);
  });

  it("asks again the restriction a lift committed for it and announced the lift of with another's rows, calling the announcement off", async () => {
    const live = await memory().createStorage();
    const recorded: ForgetLedgerEntry[] = [];
    const other = await setup(live, categories, "other", recorded);
    await other.restrict("c-1", { ground: "accuracy-contested", categories: ["invoices"] });
    const { restrict } = await setup(
      overtaken(live, () => other.unrestrict("c-1", { notice: "1d" })),
      categories,
      "id",
      recorded,
    );
    const answered = await restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["marketing"],
    });
    const [, committed, announcement, again] = await events(live);
    expect([committed?.id, announcement?.type]).toEqual([
      recorded[1]?.eventId,
      "ProcessingRestrictionLiftAnnounced",
    ]);
    expect(answered.eventIds).toEqual([again?.id]);
    expect(again).toMatchObject({
      type: "ProcessingRestricted",
      payload: { callsOff: [announcement?.id] },
    });
  });

  it("restricts as a whole a ground restricted in categories, replacing them, beside the other grounds", async () => {
    const { storage, clock, restrict, recorded } = await setup();
    await restrict("c-1", { ground: "legal-claims" });
    clock.advance(1_000);
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] });
    clock.advance(1_000);
    await restrict("c-1", { ground: "objection-pending" });
    const [, , third] = await events(storage);
    expect(third?.payload).toMatchObject({
      restrictions: [
        { ground: "legal-claims", categories: null, since: "2026-01-01T00:00:00.000Z" },
        { ground: "objection-pending", categories: null, since: "2026-01-01T00:00:02.000Z" },
      ],
    });
    expect(recorded.map(({ reason, eventId }) => [reason, eventId])).toEqual([
      ["requested", "id-2"],
      ["requested", "id-4"],
      ["requested", "id-6"],
    ]);
    await restrict("c-1", { ground: "objection-pending", categories: ["invoices"] });
    expect(recorded).toHaveLength(3);
  });

  it("restricts a person once: the second time appends nothing and answers the stream as it is", async () => {
    const { storage, clock, restrict, logs } = await setup();
    await restrict("c-1");
    clock.advance(1_000);
    expect(await restrict("c-1")).toEqual({
      scheduled: false,
      aggregateType: "bounda",
      aggregateId: "c-1",
      version: 1,
      eventIds: [],
      eventTypes: [],
      position: 0,
    });
    expect((await storage.persons.get("c-1"))?.restrictedSince).toBe("2026-01-01T00:00:00.000Z");
    expect(await storage.eventStore.lastPosition()).toBe(1);
    expect(logs.at(-1)?.fields).toEqual({
      personId: "c-1",
      ground: "accuracy-contested",
      changed: false,
    });
  });

  it("cancels the lift announced on its ground, and only that one", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "accuracy-contested" });
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "7d" });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "accuracy-contested", null),
      liftRestrictionKey("c-1", "objection-pending", null),
    ]);
    await restrict("c-1", { ground: "objection-pending", categories: ["invoices"] });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "accuracy-contested", null),
    ]);
  });

  it("refuses an empty id, a ground article 18(1) does not name, and categories empty or unknown", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await expect(restrict("")).rejects.toThrow(
      new ValidationError("restrict needs the id of the person", [
        { path: ["personId"], message: "Expected a non-empty string" },
      ]),
    );
    await expect(unrestrict(undefined as unknown as string)).rejects.toThrow(
      new ValidationError("unrestrict needs the id of the person", [
        { path: ["personId"], message: "Expected a non-empty string" },
      ]),
    );
    await expect(
      restrict("c-1", { ground: "because" } as unknown as RestrictOptions),
    ).rejects.toThrow(
      new ValidationError("restrict needs a ground of article 18(1)", [
        {
          path: ["ground"],
          message:
            'Expected one of "accuracy-contested", "unlawful-processing", "legal-claims", "objection-pending"',
        },
      ]),
    );
    await expect(restrict("c-1", null as unknown as RestrictOptions)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(restrict("c-1", { ground: "legal-claims", categories: [] })).rejects.toThrow(
      "restrict needs at least one category when it names them",
    );
    await expect(
      restrict("c-1", { ground: "legal-claims", categories: ["profile"] as never }),
    ).rejects.toThrow('restrict names categories the app does not have: "profile"');
    expect(await storage.eventStore.lastPosition()).toBe(0);
  });

  it("holds objection-pending only for what an objection under article 21(1) is weighed for: public-task or legitimate-interests, not direct marketing", async () => {
    const said = {
      retention: "1y",
      purposes: ["Serve them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    } as const;
    const weighing = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          weighed: { basis: "legitimate-interests", ...said },
          census: { basis: "public-task", ...said },
          offers: { basis: "legitimate-interests", ...said, processedFor: ["direct-marketing"] },
          mailings: { basis: "consent", ...said, processedFor: ["direct-marketing"] },
          served: { basis: "contract", ...said },
          research: { basis: "contract", ...said, processedFor: ["statistics"] },
        },
      },
      retention: null,
    });
    const { storage, restrict } = await setup(undefined, weighing);
    const refused = (names: string, whole = false) =>
      new ValidationError(
        `restrict holds objection-pending only for what an objection under article 21(1) reaches and is weighed for, on public-task or legitimate-interests and not for direct-marketing (article 18(1)(d)); ${names}${whole ? ": name the categories the objection reaches" : ""}`,
        [
          {
            path: ["categories"],
            message:
              "Expected categories on public-task or legitimate-interests, not for direct-marketing, or default",
          },
        ],
      );
    await expect(
      restrict("c-1", { ground: "objection-pending", categories: ["served"] }),
    ).rejects.toThrow(refused("served is not"));
    await expect(
      restrict("c-1", { ground: "objection-pending", categories: ["research"] }),
    ).rejects.toThrow(refused("research is not"));
    await expect(
      restrict("c-1", {
        ground: "objection-pending",
        categories: ["weighed", "offers", "mailings"],
      }),
    ).rejects.toThrow(refused("offers, mailings are not"));
    await expect(
      restrict("c-1", { ground: "objection-pending" } as RestrictOptions),
    ).rejects.toThrow(refused("offers, mailings, served, research are not", true));
    expect(await storage.eventStore.lastPosition()).toBe(0);
    await restrict("c-1", {
      ground: "objection-pending",
      categories: ["weighed", "census", "default"],
    });
    await restrict("c-1", { ground: "accuracy-contested", categories: ["offers", "served"] });
    await restrict("c-1", { ground: "unlawful-processing" });
    expect(await storage.eventStore.lastPosition()).toBe(3);
    // Every category of the app weighed, the person as a whole may be held.
    expect(
      (await (await setup()).restrict("c-1", { ground: "objection-pending" })).eventTypes,
    ).toEqual(["ProcessingRestricted"]);
  });

  it("runs again when the person's stream moved under it, and gives up past the retries", async () => {
    const base = await memory().createStorage();
    let conflicts = 0;
    const racing: Storage = {
      ...base,
      transact: (work) =>
        base.transact(async (transaction) => {
          const result = await work(transaction);
          if (conflicts > 0) {
            conflicts -= 1;
            throw new ConcurrencyError({
              streamId: "bounda:c-1",
              expectedVersion: 0,
              actualVersion: 1,
            });
          }
          return result;
        }),
    };
    const { restrict, unrestrict } = await setup(racing);
    conflicts = 2;
    expect((await restrict("c-1")).version).toBe(1);
    expect((await base.persons.get("c-1"))?.restrictedSince).not.toBeNull();
    conflicts = 3;
    await expect(unrestrict("c-1")).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await base.persons.get("c-1"))?.restrictedSince).not.toBeNull();
    expect(await base.scheduler.list()).toEqual([]);
  });
});

describe("a restriction asked while another change commits", () => {
  // Storage whose first reads outside the transaction answer `stale`, as rows read just before
  // another change committed would.
  const staleOnce = (live: Storage, stale: Awaited<ReturnType<PersonStore["restrictions"]>>) => {
    let reads = 0;
    return {
      ...live,
      persons: {
        ...live.persons,
        restrictions: async (person: string) => {
          reads += 1;
          return reads === 1 ? stale : live.persons.restrictions(person);
        },
      },
    } satisfies Storage;
  };
  const T0 = "2026-01-01T00:00:00.000Z";

  it("commits as it was asked, under the one intention it wrote, on the rows its transaction reads", async () => {
    const live = await memory().createStorage();
    const first = await setup(live);
    await first.restrict("c-1", { ground: "legal-claims" });
    const { restrict, recorded } = await setup(staleOnce(live, []), categories, "other");
    const answered = await restrict("c-1", { ground: "objection-pending" });
    expect(recorded.map(({ eventId, restriction }) => [eventId, restriction?.payload])).toEqual([
      [
        answered.eventIds[0],
        expect.objectContaining({
          restrictions: [expect.objectContaining({ ground: "objection-pending" })],
        }),
      ],
    ]);
    expect((await events(live)).at(-1)).toMatchObject({
      id: recorded[0]?.eventId,
      timestamp: recorded[0]?.forgottenAt,
      payload: {
        restrictions: [
          expect.objectContaining({ ground: "legal-claims" }),
          expect.objectContaining({ ground: "objection-pending" }),
        ],
      },
    });
  });

  it("commits though another came to restrict the person the same meanwhile, dated by its own clock, whichever was read first", async () => {
    for (const options of [
      { ground: "legal-claims" },
      { ground: "legal-claims", categories: ["invoices"] },
    ] satisfies RestrictOptions[]) {
      for (const apart of [1_000, 0, -1_000]) {
        const live = await memory().createStorage();
        await (await setup(live)).restrict("c-1", options);
        const other = await setup(staleOnce(live, []), categories, "other");
        other.clock.advance(apart);
        expect((await other.restrict("c-1", options)).eventIds).toEqual(["other-2"]);
        expect(other.recorded).toHaveLength(1);
        const category = options.categories?.[0] ?? null;
        expect(await live.persons.restrictions("c-1")).toEqual(
          expect.arrayContaining([
            { ground: "legal-claims", category, since: T0, by: "id-2" },
            {
              ground: "legal-claims",
              category,
              since: new Date(Date.parse(T0) + apart).toISOString(),
              by: "other-2",
            },
          ]),
        );
        expect(await events(live)).toHaveLength(2);
      }
    }
  });

  it("calls off, with the lifts it found announced, those announced before its transaction", async () => {
    const live = await memory().createStorage();
    const first = await setup(live);
    await first.restrict("c-1", { ground: "legal-claims" });
    await first.unrestrict("c-1", { notice: "7d" });
    const [, found] = await events(live);
    const other = await setup(live, categories, "other");
    other.intentions.record = async (entry) => {
      other.recorded.push(entry);
      await first.unrestrict("c-1", { notice: "1d" });
    };
    await other.restrict("c-1", { ground: "legal-claims" });
    const [, , meanwhile, restricted] = await events(live);
    expect(other.recorded[0]?.restriction?.payload).toMatchObject({ callsOff: [found?.id] });
    expect(restricted?.payload).toMatchObject({
      callsOff: [found?.id, meanwhile?.id].sort(),
    });
    expect(await live.scheduler.list()).toEqual([]);
  });

  it("writes no intention for one that would add nothing, and asks it again when that changed by its transaction", async () => {
    const live = await memory().createStorage();
    const first = await setup(live);
    await first.restrict("c-1", { ground: "legal-claims" });
    expect((await first.restrict("c-1", { ground: "legal-claims" })).eventIds).toEqual([]);
    expect(first.recorded).toHaveLength(1);
    const held = await live.persons.restrictions("c-1");
    await first.unrestrict("c-1");
    const other = await setup(staleOnce(live, held), categories, "other");
    expect((await other.restrict("c-1", { ground: "legal-claims" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(other.recorded).toHaveLength(1);
    expect(await live.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T0, by: other.recorded[0]?.eventId },
    ]);
  });

  // An instance whose restriction another's lift finds asked in the ledger they share, before its
  // own transaction.
  const overtakenBy = async (options: UnrestrictOptions) => {
    const live = await memory().createStorage();
    const ledger: ForgetLedgerEntry[] = [];
    const lifting = await setup(live, categories, "lifting", ledger);
    const asking = await setup(live, categories, "asking", ledger);
    let lifted: Awaited<ReturnType<typeof lifting.unrestrict>> | undefined;
    asking.intentions.record = async (entry) => {
      ledger.push(entry);
      lifted ??= await lifting.unrestrict("c-1", options);
    };
    const answered = await asking.restrict("c-1", { ground: "legal-claims" });
    return { live, ledger, answered, lifted };
  };

  it("is asked again once a lift that found it asked committed it and took it: adding wins", async () => {
    const { live, ledger, answered, lifted } = await overtakenBy({ notice: "given" });
    expect(lifted?.eventTypes).toEqual(["ProcessingRestrictionLifted"]);
    expect((await events(live)).map(({ id, type }) => [id, type])).toEqual([
      [ledger[0]?.eventId, "ProcessingRestricted"],
      [lifted?.eventIds[0], "ProcessingRestrictionLifted"],
      [ledger[1]?.eventId, "ProcessingRestricted"],
    ]);
    expect(answered.eventIds).toEqual([ledger[1]?.eventId]);
    expect(await live.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T0, by: ledger[1]?.eventId },
    ]);
  });

  it("is asked again once a lift that found it asked committed it and announced its lift, which it calls off", async () => {
    const { live, ledger, answered, lifted } = await overtakenBy({ notice: "7d" });
    expect(answered.eventIds).toEqual([ledger[1]?.eventId]);
    expect((await events(live)).at(-1)?.payload).toMatchObject({ callsOff: lifted?.eventIds });
    expect(await live.scheduler.list()).toEqual([]);
    expect(await live.persons.restrictions("c-1")).toHaveLength(2);
  });

  it("is answered with the event a lift that found it asked committed for it, while that lift left all it restricted", async () => {
    const { live, ledger, answered, lifted } = await overtakenBy({
      notice: "given",
      ground: "accuracy-contested",
    });
    expect(lifted?.eventIds).toEqual([]);
    expect(ledger).toHaveLength(1);
    expect(answered).toMatchObject({ eventIds: [ledger[0]?.eventId], version: 1 });
    expect(await events(live)).toHaveLength(1);
  });

  it("is asked again when a lift that found it asked took one of the categories it restricted", async () => {
    const live = await memory().createStorage();
    const ledger: ForgetLedgerEntry[] = [];
    const lifting = await setup(live, categories, "lifting", ledger);
    const asking = await setup(live, categories, "asking", ledger);
    asking.intentions.record = async (entry) => {
      ledger.push(entry);
      if (ledger.length === 1) {
        await lifting.unrestrict("c-1", { notice: "given", categories: ["invoices"] });
      }
    };
    const answered = await asking.restrict("c-1", {
      ground: "legal-claims",
      categories: ["invoices", "marketing"],
    });
    expect(answered.eventIds).toEqual([ledger[1]?.eventId]);
    expect(
      (await live.persons.restrictions("c-1")).map(({ category, by }) => [category, by]),
    ).toEqual([
      ["invoices", ledger[1]?.eventId],
      ["marketing", ledger[0]?.eventId],
      ["marketing", ledger[1]?.eventId],
    ]);
  });

  // What the reconciliation commits of an entry the instance wrote, read as the ledger reads one
  // whose commit it never saw.
  const committedAgain = (
    live: Storage,
    { ids, clock }: Awaited<ReturnType<typeof setup>>,
    entry: ForgetLedgerEntry | undefined,
  ) =>
    restrictAgain({
      storage: live,
      ids,
      clock,
      concurrencyRetries: 1,
      entry: { ...entry, committed: false } as Parameters<typeof restrictAgain>[0]["entry"],
      addressOf: (address) => address,
    });

  it("leaves no intention behind for the reconciliation to restrict the person by, once a lift dated before it took what it committed", async () => {
    const live = await memory().createStorage();
    const first = await setup(live);
    await first.restrict("c-1", { ground: "legal-claims" });
    const other = await setup(staleOnce(live, []), categories, "other");
    other.clock.advance(1_000);
    expect((await other.restrict("c-1", { ground: "legal-claims" })).eventIds).toHaveLength(1);
    const lifting = await setup(live, categories, "lifting");
    lifting.clock.advance(500);
    expect((await lifting.unrestrict("c-1")).eventIds).toHaveLength(1);
    expect(other.recorded).toHaveLength(1);
    expect(await committedAgain(live, other, other.recorded[0])).toBeNull();
    expect(await live.persons.restrictions("c-1")).toEqual([]);
    expect(await events(live)).toHaveLength(3);
  });

  it("leaves no intention behind for the reconciliation to call off a lift announced after it by", async () => {
    const live = await memory().createStorage();
    const slow = await setup(live, categories, "slow");
    const fast = await setup(live, categories, "fast");
    fast.clock.advance(1_000);
    await slow.restrict("c-1", { ground: "legal-claims" });
    await slow.unrestrict("c-1", { notice: "7d" });
    fast.intentions.record = async (entry) => {
      fast.recorded.push(entry);
      await slow.restrict("c-1", { ground: "legal-claims" });
    };
    expect((await fast.restrict("c-1", { ground: "legal-claims" })).eventIds).toHaveLength(1);
    expect(await live.scheduler.list()).toEqual([]);
    await slow.unrestrict("c-1", { notice: "7d" });
    const scheduled = await live.scheduler.list();
    expect(scheduled).toHaveLength(1);
    expect(await committedAgain(live, fast, fast.recorded[0])).toBeNull();
    expect(await live.scheduler.list()).toEqual(scheduled);
  });

  it("writes no intention for a lift or its announcement, so none overtaken is left for the reconciliation to commit", async () => {
    const since = T0;
    const claims = { ground: "legal-claims", category: null, since, by: "id-2" } as const;
    for (const notice of ["given", "7d"] as const) {
      const live = await memory().createStorage();
      const first = await setup(live);
      await first.restrict("c-1", { ground: "legal-claims" });
      await first.unrestrict("c-1");
      const other = await setup(staleOnce(live, [claims]), categories, "other");
      other.clock.advance(1_000);
      expect((await other.unrestrict("c-1", { notice })).eventIds).toEqual([]);
      expect(other.recorded).toEqual([]);
      await first.restrict("c-1", { ground: "legal-claims" });
      expect(await live.persons.restrictions("c-1")).toHaveLength(1);
      expect((await live.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
        "retry-restricted:c-1",
      ]);
    }
  });
});

describe("unrestrictProcessing", () => {
  it('lifts at once with notice "given": removes the rows, appends ProcessingRestrictionLifted and schedules the retry of the letters, together', async () => {
    const { storage, clock, restrict, unrestrict, logs } = await setup();
    await restrict("c-1");
    clock.advance(60_000);
    expect(await unrestrict("c-1")).toEqual({
      scheduled: false,
      aggregateType: "bounda",
      aggregateId: "c-1",
      version: 2,
      eventIds: ["id-4"],
      eventTypes: ["ProcessingRestrictionLifted"],
      position: 2,
    });
    expect(await storage.persons.get("c-1")).toMatchObject({
      person: "c-1",
      restrictedSince: null,
    });
    const [, lifted] = await events(storage);
    expect(lifted).toMatchObject({
      type: "ProcessingRestrictionLifted",
      payload: {
        personId: "c-1",
        grounds: ["accuracy-contested"],
        categories: null,
        lifts: [{ by: "id-2", ground: "accuracy-contested", category: null }],
        restrictions: [],
      },
      metadata: { correlationId: "id-3", causationId: "id-3", system: true },
    });
    expect(await storage.scheduler.list()).toEqual([
      {
        dedupeKey: "retry-restricted:c-1",
        command: {
          type: "bounda.RetryRestricted",
          aggregateId: "c-1",
          payload: { personId: "c-1" },
        },
        executeAt: "2026-01-01T00:01:00.000Z",
        scheduledAt: "2026-01-01T00:01:00.000Z",
        schemaVersion: 1,
        context: { correlationId: "id-3", causationId: "id-4", depth: 0 },
        attempts: 0,
      },
    ]);
    expect(logs.at(-1)).toEqual({
      level: "info",
      message: "processing restriction lifted",
      fields: { personId: "c-1", changed: true },
    });
  });

  it("announces a lift with a notice, and schedules it per ground for when the notice runs out", async () => {
    const { storage, restrict, unrestrict, logs } = await setup();
    await restrict("c-1", { ground: "accuracy-contested", categories: ["marketing"] });
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    expect(await unrestrict("c-1", { notice: "7d", categories: ["marketing"] })).toMatchObject({
      version: 3,
      eventTypes: ["ProcessingRestrictionLiftAnnounced"],
    });
    const [, , announced] = await events(storage);
    expect(announced).toMatchObject({
      id: "id-6",
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "c-1",
        grounds: ["accuracy-contested", "legal-claims"],
        categories: ["marketing"],
        liftsAt: "2026-01-08T00:00:00.000Z",
        lifts: [
          { by: "id-2", ground: "accuracy-contested", category: "marketing" },
          { by: "id-4", ground: "legal-claims", category: "marketing" },
        ],
      },
    });
    expect(await storage.scheduler.list()).toEqual(
      ["accuracy-contested", "legal-claims"].map((ground) => ({
        dedupeKey: liftRestrictionKey("c-1", ground as "legal-claims", "marketing"),
        command: {
          type: LIFT_RESTRICTION_COMMAND,
          aggregateId: "c-1",
          payload: { personId: "c-1", ground, categories: ["marketing"], announcement: "id-6" },
        },
        executeAt: "2026-01-08T00:00:00.000Z",
        scheduledAt: "2026-01-01T00:00:00.000Z",
        schemaVersion: 1,
        context: { correlationId: "id-5", causationId: "id-6", depth: 0 },
        attempts: 0,
      })),
    );
    expect(await storage.persons.restrictions("c-1")).toHaveLength(3);
    expect(logs.at(-1)?.message).toBe("processing restriction lift announced");
  });

  it("lifts what an announcement scheduled once it comes due, as whoever announced it", async () => {
    const { storage, clock, ids, logger, intentions, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    const [entry] = await storage.scheduler.list();
    clock.advance(86_400_000);
    const lift = () =>
      liftAnnounced({
        storage,
        ids,
        clock,
        logger,
        categories,
        concurrencyRetries: 2,
        intentions,
        addressOf: (address) => address,
        personId: "c-1",
        payload: entry?.command.payload as never,
        context: {
          correlationId: "c",
          causationId: "c",
          depth: 0,
          ...entry?.context,
          actor: "officer-1",
        },
      });
    expect(await lift()).toMatchObject({ eventTypes: ["ProcessingRestrictionLifted"] });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      {
        ground: "legal-claims",
        category: "invoices",
        since: "2026-01-01T00:00:00.000Z",
        by: "id-2",
      },
    ]);
    const [, , lifted] = await events(storage);
    expect(lifted).toMatchObject({
      payload: {
        grounds: ["legal-claims"],
        categories: ["marketing"],
        restrictions: [
          { ground: "legal-claims", categories: ["invoices"], since: "2026-01-01T00:00:00.000Z" },
        ],
      },
      metadata: { actor: "officer-1" },
    });
    expect(await lift()).toMatchObject({ eventIds: [] });
  });

  it("tells the log what it lifted or announced, and whether anything changed", async () => {
    const { clock, ids, logger, intentions, storage, logs, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims" });
    await unrestrict("c-1", { notice: "1d" });
    await unrestrict("c-1", { notice: "given", ground: "objection-pending" });
    const [entry] = await storage.scheduler.list();
    clock.advance(86_400_000);
    for (let run = 0; run < 2; run += 1) {
      await liftAnnounced({
        storage,
        ids,
        clock,
        logger,
        categories,
        concurrencyRetries: 2,
        intentions,
        addressOf: (address) => address,
        personId: "c-1",
        payload: entry?.command.payload as never,
        context: { correlationId: "c", causationId: "c", depth: 0, actor: "officer-1" },
      });
    }
    expect(logs.slice(1)).toEqual([
      {
        level: "info",
        message: "processing restriction lift announced",
        fields: { personId: "c-1", changed: true },
      },
      {
        level: "info",
        message: "processing restriction lifted",
        fields: { personId: "c-1", changed: false },
      },
      {
        level: "info",
        message: "processing restriction lifted",
        fields: { personId: "c-1", ground: "legal-claims", changed: true, actor: "officer-1" },
      },
      {
        level: "info",
        message: "processing restriction lifted",
        fields: { personId: "c-1", ground: "legal-claims", changed: false, actor: "officer-1" },
      },
    ]);
  });

  it("lifts every ground without one, and only its own with one", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "accuracy-contested" });
    await restrict("c-1", { ground: "objection-pending" });
    await unrestrict("c-1", { notice: "given", ground: "objection-pending" });
    expect((await storage.persons.restrictions("c-1")).map(({ ground }) => ground)).toEqual([
      "accuracy-contested",
    ]);
    await unrestrict("c-1", { notice: "given" });
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
  });

  it("lifts every category it names at once, and leaves the others", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", {
      ground: "legal-claims",
      categories: ["marketing", "invoices", "default"],
    });
    await unrestrict("c-1", { notice: "given", categories: ["marketing", "invoices"] });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      {
        ground: "legal-claims",
        category: "default",
        since: "2026-01-01T00:00:00.000Z",
        by: "id-2",
      },
    ]);
  });

  it("names the grounds of a lift and of its announcement in one order, whichever was restricted first", async () => {
    const { storage, clock, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims" });
    clock.advance(1_000);
    await restrict("c-1", { ground: "accuracy-contested" });
    expect((await storage.persons.restrictions("c-1")).map(({ ground }) => ground)).toEqual([
      "legal-claims",
      "accuracy-contested",
    ]);
    await unrestrict("c-1", { notice: "7d" });
    await unrestrict("c-1", { notice: "given" });
    const [, , announced, lifted] = await events(storage);
    expect(announced?.payload).toMatchObject({ grounds: ["accuracy-contested", "legal-claims"] });
    expect(lifted?.payload).toMatchObject({ grounds: ["accuracy-contested", "legal-claims"] });
  });

  it("refuses categories of a person restricted as a whole on a ground it lifts, and a notice that is missing or not positive", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "objection-pending" });
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    await expect(
      unrestrict("c-1", { notice: "given", categories: ["invoices"] }),
    ).rejects.toMatchObject({
      message:
        'unrestrict names categories of a person restricted as a whole on "objection-pending"; lift that restriction as a whole',
      issues: [{ path: ["categories"], message: "Expected no categories for this ground" }],
    });
    await expect(
      unrestrict("c-1", { notice: "given", ground: "objection-pending", categories: ["invoices"] }),
    ).rejects.toThrow('restricted as a whole on "objection-pending"');
    await expect(
      unrestrict("c-1", { notice: undefined } as unknown as UnrestrictOptions),
    ).rejects.toMatchObject({
      issues: [
        {
          path: ["notice"],
          message: 'Expected a positive duration, or "given" for a person told already',
        },
      ],
    });
    expect(
      (
        await unrestrict("c-1", {
          notice: "given",
          ground: "legal-claims",
          categories: ["invoices"],
        })
      ).eventTypes,
    ).toEqual(["ProcessingRestrictionLifted"]);
    for (const notice of [undefined, 0, "0s", "-1d", "soon"]) {
      await expect(unrestrict("c-1", { notice } as unknown as UnrestrictOptions)).rejects.toThrow(
        'unrestrict needs a notice: a positive duration, or "given"',
      );
    }
    await expect(unrestrict("c-1", null as unknown as UnrestrictOptions)).rejects.toThrow(
      new ValidationError('unrestrict needs a notice: a positive duration, or "given"', [
        {
          path: ["notice"],
          message: 'Expected a positive duration, or "given" for a person told already',
        },
      ]),
    );
    await expect(
      unrestrict("c-1", { notice: "given", ground: "because" } as unknown as UnrestrictOptions),
    ).rejects.toThrow("unrestrict needs a ground of article 18(1)");
    await expect(unrestrict("c-1", { notice: "given", categories: [] })).rejects.toThrow(
      "unrestrict needs at least one category when it names them",
    );
    expect(await storage.persons.restrictions("c-1")).toHaveLength(1);
  });

  it("lifts nothing for a person not restricted, known or not, nor what does not match", async () => {
    const { storage, restrict, unrestrict } = await setup();
    expect(await unrestrict("c-1")).toMatchObject({ version: 0, eventIds: [], position: 0 });
    expect(await storage.persons.get("c-1")).toBeNull();
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    expect(await unrestrict("c-1", { notice: "7d", categories: ["marketing"] })).toMatchObject({
      version: 1,
      eventIds: [],
    });
    expect(
      await unrestrict("c-1", { notice: "given", ground: "accuracy-contested" }),
    ).toMatchObject({ version: 1, eventIds: [] });
    await unrestrict("c-1");
    expect(await unrestrict("c-1")).toMatchObject({ version: 2, eventIds: [], position: 0 });
    expect(await storage.eventStore.lastPosition()).toBe(2);
    expect(await storage.scheduler.list()).toHaveLength(1);
  });

  it("calls off an announced lift with a restrict that adds nothing, appending it, and appends nothing once none is announced", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims" });
    await unrestrict("c-1", { notice: "7d" });
    expect((await restrict("c-1", { ground: "legal-claims" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(await storage.scheduler.list()).toEqual([]);
    expect((await events(storage)).at(-1)?.payload).toMatchObject({
      restrictions: [{ ground: "legal-claims", categories: null }],
    });
    expect((await restrict("c-1", { ground: "legal-claims" })).eventTypes).toEqual([]);
    await unrestrict("c-1", { notice: "7d" });
    await unrestrict("c-1", { notice: "given" });
    expect((await restrict("c-1", { ground: "objection-pending" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect((await restrict("c-1", { ground: "objection-pending" })).eventTypes).toEqual([]);
  });

  it("counts a lift pending only while it would lift something: one come due, lifted at once or of a category gone calls nothing off", async () => {
    const { storage, clock, ids, logger, intentions, restrict, unrestrict } = await setup();
    const due = async () => {
      clock.advance(86_400_000);
      for (const entry of await storage.scheduler.list()) {
        if (entry.command.type !== LIFT_RESTRICTION_COMMAND) continue;
        await liftAnnounced({
          storage,
          ids,
          clock,
          logger,
          categories,
          concurrencyRetries: 2,
          intentions,
          addressOf: (address) => address,
          personId: "c-1",
          payload: entry.command.payload as never,
          context: { correlationId: "c", causationId: "c", depth: 0 },
        });
        await storage.scheduler.cancel(entry.dedupeKey);
      }
    };
    const again = async () =>
      (await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] })).eventTypes;
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    await due();
    expect(await storage.persons.restrictions("c-1")).toEqual([
      expect.objectContaining({ ground: "legal-claims", category: "invoices" }),
    ]);
    expect(await again()).toEqual([]);
    await unrestrict("c-1", { notice: "1d", categories: ["invoices"] });
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    expect(await again()).toEqual([]);
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "given", categories: ["marketing"] });
    expect(await again()).toEqual([]);
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "1d", ground: "legal-claims", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "given", ground: "legal-claims", categories: ["marketing"] });
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] });
    expect(await again()).toEqual([]);
    await unrestrict("c-1", { notice: "1d", ground: "legal-claims", categories: ["invoices"] });
    expect(await again()).toEqual(["ProcessingRestricted"]);
    await unrestrict("c-1", { notice: "1d", ground: "legal-claims" });
    expect(await again()).toEqual(["ProcessingRestricted"]);
    expect(await again()).toEqual([]);
  });

  it("keeps every lift announced on a ground, each lifting what it announced, and cancels them all on a restrict of the ground", async () => {
    const { storage, clock, ids, logger, intentions, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "2d", categories: ["invoices"] });
    const lifts = await storage.scheduler.list();
    expect(lifts.map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "legal-claims", "marketing"),
      liftRestrictionKey("c-1", "legal-claims", "invoices"),
    ]);
    clock.advance(2 * 86_400_000);
    for (const entry of lifts) {
      await liftAnnounced({
        storage,
        ids,
        clock,
        logger,
        categories,
        concurrencyRetries: 2,
        intentions,
        addressOf: (address) => address,
        personId: "c-1",
        payload: entry.command.payload as never,
        context: { correlationId: "c", causationId: "c", depth: 0 },
      });
    }
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "1d" });
    expect(await storage.scheduler.list()).toHaveLength(3);
    await restrict("c-1", { ground: "legal-claims" });
    expect(
      (await storage.scheduler.list()).filter(({ dedupeKey }) =>
        dedupeKey.startsWith("lift-restriction:"),
      ),
    ).toEqual([]);
  });

  it("keeps a lift announced earlier on a ground pending beside a later one", async () => {
    const { restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "1d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "2d", categories: ["invoices"] });
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    expect(
      (await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] })).eventTypes,
    ).toEqual(["ProcessingRestricted"]);
  });

  it("cancels the lift announced of a ground as a whole once the ground is lifted in full, though another ground stays restricted", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    await restrict("c-1", { ground: "accuracy-contested", categories: ["invoices"] });
    await unrestrict("c-1", { notice: "7d", ground: "legal-claims" });
    await unrestrict("c-1", { notice: "7d", ground: "accuracy-contested" });
    await unrestrict("c-1", { notice: "given", ground: "legal-claims" });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
      liftRestrictionKey("c-1", "accuracy-contested", null),
    ]);
  });

  it("cancels the lift announced of a category lifted at once, and keeps the one announced of its ground as a whole", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "7d" });
    await unrestrict("c-1", { notice: "7d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "given", categories: ["marketing"] });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
  });

  it("cancels a pending lift of a ground lifted at once in full, and keeps one whose ground is still restricted", async () => {
    const { storage, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing", "invoices"] });
    await unrestrict("c-1", { notice: "7d", categories: ["marketing"] });
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
      liftRestrictionKey("c-1", "legal-claims", "marketing"),
    ]);
    await unrestrict("c-1", { notice: "given" });
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
    ]);
  });
});

describe("refuseRestricted", () => {
  it("throws for a person restricted as a whole, unless a basis of article 18(2) opens it, and lets through nobody, an unknown person, a lifted one and one restricted in a category", async () => {
    const { storage, restrict, unrestrict } = await setup();
    const { persons } = storage;
    await restrict("c-1");
    await restrict("c-2");
    await unrestrict("c-2");
    await restrict("c-4", { ground: "legal-claims", categories: ["invoices"] });
    const refused = await refuseRestricted({ persons, person: "c-1" }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ProcessingRestrictedError);
    expect(refused).toMatchObject({
      code: "PROCESSING_RESTRICTED",
      personId: "c-1",
      message: "The processing of this person's data is restricted",
    });
    await expect(
      refuseRestricted({ persons, person: "c-1", basis: "erasure-exemption" }),
    ).rejects.toBeInstanceOf(ProcessingRestrictedError);
    await expect(
      refuseRestricted({ persons, person: "c-1", basis: "consent" }),
    ).resolves.toBeUndefined();
    await expect(refuseRestricted({ persons, person: null })).resolves.toBeUndefined();
    await expect(refuseRestricted({ persons, person: "c-2" })).resolves.toBeUndefined();
    await expect(refuseRestricted({ persons, person: "c-3" })).resolves.toBeUndefined();
    await expect(refuseRestricted({ persons, person: "c-4" })).resolves.toBeUndefined();
    expect(restrictedPersonOf(refused)).toBe("c-1");
    expect(restrictedPersonOf(new Error("boom"))).toBeNull();
  });

  it("reads nothing for work that touches nobody, or that a basis of article 18(2) lets through", async () => {
    const persons: PersonStore = {
      get: vi.fn(),
      restrictions: vi.fn(),
      scan: vi.fn(),
      restrict: vi.fn(),
      unrestrict: vi.fn(),
      record: vi.fn(),
      listIdle: vi.fn(),
      hold: vi.fn(),
      nextHoldEnd: vi.fn(),
      countIdle: vi.fn(),
      releaseHolds: vi.fn(),
    };
    await refuseRestricted({ persons, person: null });
    await refuseRestricted({ persons, person: "c-1", basis: "public-interest" });
    expect(persons.restrictions).not.toHaveBeenCalled();
  });

  it("opens what a person asked to restrict only on a basis of article 18(2)", () => {
    expect(opensRequested(undefined)).toBe(false);
    expect(opensRequested("erasure-exemption")).toBe(false);
    expect(opensRequested("consent")).toBe(true);
    expect(opensRequested("protection-of-rights")).toBe(true);
  });
});

describe("refuseRestrictedRead", () => {
  const keyOf = (category: string) => ({
    find: async () => ({
      category,
      key: { key: "k", fingerprint: "f-1", kid: null },
      retainedSince: null,
      lastActiveAt: null,
    }),
  });

  it("refuses what a forgetting kept unless a basis is named, and lets it through recorded with one", async () => {
    const { storage } = await setup();
    const kept = [{ person: "c-1", fingerprint: "f-1", retained: true as const }];
    await expect(
      refuseRestrictedRead({ persons: storage.persons, keys: keyOf("invoices"), opened: kept }),
    ).rejects.toMatchObject({ personId: "c-1" });
    expect(
      await refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("invoices"),
        opened: kept,
        basis: "erasure-exemption",
      }),
    ).toEqual(["c-1"]);
  });

  it("refuses data whose category a person restricted, or who as a whole, and a person touched while restricted as a whole", async () => {
    const { storage, restrict } = await setup();
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] });
    await restrict("c-2", { ground: "objection-pending" });
    const opened = (person: string) => [{ person, fingerprint: "f-1" }];
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("profile"),
        opened: opened("c-1"),
      }),
    ).resolves.toEqual([]);
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("marketing"),
        opened: opened("c-1"),
      }),
    ).rejects.toMatchObject({ personId: "c-1" });
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("profile"),
        opened: opened("c-2"),
      }),
    ).rejects.toMatchObject({ personId: "c-2" });
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("profile"),
        opened: [],
        touches: ["c-2", "c-1"],
      }),
    ).rejects.toMatchObject({ personId: "c-2" });
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("marketing"),
        opened: [...opened("c-1"), { person: "c-3", fingerprint: null }],
        touches: ["c-2"],
        basis: "consent",
      }),
    ).resolves.toEqual(["c-2", "c-1"]);
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: keyOf("marketing"),
        opened: opened("c-1"),
        basis: "erasure-exemption",
      }),
    ).rejects.toMatchObject({ personId: "c-1" });
  });

  it("refuses data of a person restricted as a whole though its key is gone, and passes over what was opened with no key", async () => {
    const { storage, restrict } = await setup();
    await restrict("c-1", { ground: "objection-pending" });
    const gone = { find: async () => null };
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: gone,
        opened: [{ person: "c-1", fingerprint: "f-1" }],
      }),
    ).rejects.toMatchObject({ personId: "c-1" });
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: gone,
        opened: [{ person: "c-1", fingerprint: null }],
      }),
    ).resolves.toEqual([]);
  });

  it("lets through a key gone since, whose category it cannot tell", async () => {
    const { storage, restrict } = await setup();
    await restrict("c-1", { ground: "objection-pending", categories: ["marketing"] });
    await expect(
      refuseRestrictedRead({
        persons: storage.persons,
        keys: { find: async () => null },
        opened: [{ person: "c-1", fingerprint: "f-1" }],
      }),
    ).resolves.toEqual([]);
  });
});

describe("restrictAgain", () => {
  const T1 = "2026-01-01T00:00:00.000Z";
  const T2 = "2026-01-02T00:00:00.000Z";
  const T3 = "2026-01-03T00:00:00.000Z";
  const again = async (storage: Storage, entry: Parameters<typeof restrictAgain>[0]["entry"]) =>
    restrictAgain({
      storage,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(),
      concurrencyRetries: 1,
      entry,
      addressOf: (address) => address,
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
        callsOff: [],
        restrictions: [{ ground: "legal-claims" as const, categories: null, since: at }],
      },
    },
  });

  it("commits a restriction the store lost, and nothing once it holds it", async () => {
    const storage = await memory().createStorage();
    const event = await again(storage, restrictedEntry("e-1", T1));
    expect(event).toMatchObject({ id: "e-1", timestamp: T1, type: "ProcessingRestricted" });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1, by: "e-1" },
    ]);
    expect(await again(storage, restrictedEntry("e-1", T1))).toBeNull();
    expect(await storage.eventStore.lastPosition()).toBe(1);
  });

  // An entry as the ledger reads one whose commit it never saw.
  const intention = <Entry extends object>(entry: Entry) => ({
    ...entry,
    committed: false as const,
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
    lifts: readonly LiftedRestriction[] = [],
  ) =>
    changeEntry(eventId, at, {
      type: "ProcessingRestrictionLifted",
      payload: { personId: "c-1", grounds, categories: null, lifts, restrictions },
    });
  const announcedEntry = (
    eventId: string,
    at: string,
    grounds: readonly RestrictionGround[],
    lifts: readonly LiftedRestriction[] = [],
  ) =>
    changeEntry(eventId, at, {
      type: "ProcessingRestrictionLiftAnnounced",
      payload: {
        personId: "c-1",
        grounds,
        categories: null,
        lifts,
        replaces: [],
        liftsAt: "2026-01-10T00:00:00.000Z",
      },
    });

  it("names the actor its entry names, over who commits it again by hand, and that one for an entry that names none", async () => {
    const storage = await memory().createStorage();
    const byHand = (entry: Parameters<typeof restrictAgain>[0]["entry"]) =>
      restrictAgain({
        storage,
        ids: createSequentialIdGenerator(),
        clock: createFixedClock(),
        concurrencyRetries: 1,
        entry,
        actor: "ops-ana",
        addressOf: (address) => address,
      });
    const asked = await byHand({
      ...intention(restrictedEntry("e-1", T1)),
      actor: "officer-1",
    });
    const lifted = await byHand({
      ...liftedEntry(
        "e-2",
        T2,
        ["legal-claims"],
        [],
        [{ by: "e-1", ground: "legal-claims", category: null }],
      ),
      actor: "officer-2",
    });
    const unnamed = await byHand(intention({ ...restrictedEntry("e-3", T3) }));
    expect([asked, lifted, unnamed].map((event) => event?.metadata.actor)).toEqual([
      "officer-1",
      "officer-2",
      "ops-ana",
    ]);
    expect(
      await again(storage, { ...restrictedEntry("e-4", T3), actor: "officer-3" }),
    ).toMatchObject({
      metadata: { actor: "officer-3" },
    });
  });

  it("calls off, committed again, the lifts announced on its ground that stand, which its event names, and leaves those of another ground", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    await storage.persons.restrict("c-1", {
      ground: "accuracy-contested",
      categories: ["orders"],
      since: new Date(T1),
      by: "r-2",
    });
    await again(
      storage,
      announcedEntry(
        "e-2",
        T2,
        ["accuracy-contested", "legal-claims"],
        [
          { by: "r-2", ground: "accuracy-contested", category: "orders" },
          { by: "e-1", ground: "legal-claims", category: null },
        ],
      ),
    );
    const scheduled = async () =>
      (await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey);
    expect(await scheduled()).toEqual([
      liftRestrictionKey("c-1", "accuracy-contested", null),
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
    const entry = restrictedEntry("e-3", T3);
    const committed = await again(
      storage,
      intention({
        ...entry,
        restriction: {
          ...entry.restriction,
          payload: {
            ...entry.restriction.payload,
            // One it found when it was planned, which no longer stands.
            callsOff: ["e-9"],
            restrictions: [
              { ground: "accuracy-contested" as const, categories: ["orders"], since: T1 },
              { ground: "legal-claims" as const, categories: null, since: T1 },
            ],
          },
        },
      }),
    );
    expect(committed?.payload).toMatchObject({ callsOff: ["e-2", "e-9"] });
    expect(await scheduled()).toEqual([liftRestrictionKey("c-1", "accuracy-contested", null)]);
  });

  it("commits a restriction whose commit never happened as it was asked, beside what the person holds, and says what they hold then", async () => {
    const storage = await memory().createStorage();
    expect(await again(storage, intention(restrictedEntry("e-1", T1)))).toMatchObject({
      id: "e-1",
      timestamp: T1,
    });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1, by: "e-1" },
    ]);
    // Beside two other grounds, of which the lift below takes one.
    const contested: ProcessingRestriction = {
      ground: "accuracy-contested",
      categories: null,
      since: T1,
    };
    const pending: ProcessingRestriction = { ...contested, ground: "objection-pending" };
    for (const beside of [contested, pending]) {
      await storage.persons.restrict("c-1", { ...beside, since: new Date(T1), by: "r-3" });
    }
    const announced = await again(
      storage,
      announcedEntry(
        "e-2",
        T1,
        ["legal-claims"],
        [{ by: "e-1", ground: "legal-claims", category: null }],
      ),
    );
    expect(announced?.type).toBe("ProcessingRestrictionLiftAnnounced");
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
    // One that adds nothing to what they hold, asked before the lift was announced and on other
    // rows than they hold now.
    const calledOff = await again(storage, intention(restrictedEntry("e-3", T2)));
    expect(calledOff).toMatchObject({
      id: "e-3",
      type: "ProcessingRestricted",
      payload: {
        callsOff: ["e-2"],
        restrictions: [contested, { ...contested, ground: "legal-claims" }, pending],
      },
    });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "accuracy-contested", category: null, since: T1, by: "r-3" },
      { ground: "legal-claims", category: null, since: T1, by: "e-1" },
      { ground: "objection-pending", category: null, since: T1, by: "r-3" },
      { ground: "legal-claims", category: null, since: T2, by: "e-3" },
    ]);
    const lifted = await again(
      storage,
      liftedEntry(
        "e-4",
        T3,
        ["legal-claims", "objection-pending"],
        [contested],
        [
          { by: "e-1", ground: "legal-claims", category: null },
          { by: "r-3", ground: "objection-pending", category: null },
          { by: "gone", ground: "accuracy-contested", category: null },
        ],
      ),
    );
    expect(lifted).toMatchObject({ id: "e-4", type: "ProcessingRestrictionLifted" });
    // Applied again, a lift takes the rows it names that are held, whatever it says it left: not
    // the one a restriction it never saw made of its ground.
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "accuracy-contested", category: null, since: T1, by: "r-3" },
      { ground: "legal-claims", category: null, since: T2, by: "e-3" },
    ]);
  });

  it("commits no lift and no announcement whose commit the ledger never read, which it commits once read committed", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    const announced = announcedEntry(
      "e-2",
      T2,
      ["legal-claims"],
      [{ by: "e-1", ground: "legal-claims", category: null }],
    );
    const lifted = liftedEntry(
      "e-3",
      T3,
      ["legal-claims"],
      [],
      [{ by: "e-1", ground: "legal-claims", category: null }],
    );
    for (const entry of [announced, lifted]) {
      expect(await again(storage, intention(entry))).toBeNull();
    }
    expect(await storage.persons.restrictions("c-1")).toHaveLength(1);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await storage.eventStore.lastPosition()).toBe(1);
    for (const entry of [announced, lifted]) {
      expect(await again(storage, entry)).toMatchObject({ id: entry.eventId });
    }
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
  });

  // What a restore of a copy taken before them leaves to the reconciliation: the changes of the
  // original the ledger read committed, its first `seen`, and of the others the restrictions
  // alone, as they were asked.
  const replayed = async (
    original: Storage,
    asked: readonly ForgetLedgerEntry[],
    seen: number,
  ): Promise<readonly StoredRestriction[]> => {
    const copy = await memory().createStorage();
    const read = (await events(original)).slice(0, seen).map(restrictionEntry);
    const unread = asked.filter(({ eventId }) => !read.some((entry) => entry.eventId === eventId));
    for (const entry of [...read, ...unread.map(intention)]) {
      expect(
        await again(copy, entry as Parameters<typeof restrictAgain>[0]["entry"]),
      ).toMatchObject({ id: entry.eventId });
    }
    return copy.persons.restrictions("c-1");
  };

  it("leaves a copy from before them as the original once the ledger read every change committed, and with more, never less, while it did not read a lift", async () => {
    const { storage, clock, restrict, unrestrict, recorded } = await setup();
    const day = 24 * 60 * 60_000;
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    clock.advance(day);
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    clock.advance(day);
    await unrestrict("c-1", { notice: "given", categories: ["invoices"] });
    clock.advance(day);
    await restrict("c-1", { ground: "accuracy-contested" });
    const held = await storage.persons.restrictions("c-1");
    expect(await replayed(storage, recorded, 4)).toEqual(held);
    expect(await replayed(storage, recorded, 2)).toEqual([
      { ground: "legal-claims", category: "invoices", since: T1, by: "id-2" },
      ...held,
    ]);
  });

  it("keeps, on a copy from before them, the change that made each restriction, so a lift announced of what two changes restricted lifts both once due", async () => {
    const { storage, clock, ids, logger, intentions, restrict, unrestrict } = await setup();
    await restrict("c-1", { ground: "legal-claims", categories: ["marketing"] });
    await restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
    await restrict("c-1", { ground: "accuracy-contested" });
    await unrestrict("c-1", { notice: "1d" });
    const copy = await memory().createStorage();
    for (const event of await events(storage)) {
      await again(copy, restrictionEntry(event) as Parameters<typeof restrictAgain>[0]["entry"]);
    }
    expect(
      (await copy.persons.restrictions("c-1"))
        .map(({ ground, category, by }) => `${ground}/${category}: ${by}`)
        .sort(),
    ).toEqual([
      "accuracy-contested/null: id-6",
      "legal-claims/invoices: id-4",
      "legal-claims/marketing: id-2",
    ]);
    clock.advance(86_400_000);
    for (const { command, context } of await copy.scheduler.list()) {
      await liftAnnounced({
        storage: copy,
        ids,
        clock,
        logger,
        categories,
        concurrencyRetries: 2,
        intentions,
        addressOf: (address) => address,
        personId: "c-1",
        payload: command.payload as never,
        context,
      });
    }
    expect(await copy.persons.restrictions("c-1")).toEqual([]);
  });

  it("commits a restriction asked though the person's restrictions cover it already, dated before a change they hold or after, and nothing once their events hold it", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-2", T2));
    const category = restrictedEntry("e-3", T3);
    const entries = [
      // Read committed, which a restore undid, and dated before the change the person holds.
      restrictedEntry("e-1", T1),
      // Never read committed, and dated before it too.
      intention(restrictedEntry("e-0", T1)),
      // Of a category of the ground they are restricted on as a whole.
      intention({
        ...category,
        restriction: {
          ...category.restriction,
          payload: { ...category.restriction.payload, categories: ["invoices"] },
        },
      }),
    ];
    for (const entry of entries) {
      expect(await again(storage, entry)).toMatchObject({ id: entry.eventId });
    }
    for (const entry of entries) expect(await again(storage, entry)).toBeNull();
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T1, by: "e-0" },
      { ground: "legal-claims", category: null, since: T1, by: "e-1" },
      { ground: "legal-claims", category: null, since: T2, by: "e-2" },
      { ground: "legal-claims", category: "invoices", since: T3, by: "e-3" },
    ]);
    expect(await storage.eventStore.lastPosition()).toBe(4);
  });

  it("commits again a lift and an announcement the store lost, whatever change it holds dated after them: they take and stand over the rows they name alone", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-2", T2));
    const held = [{ ground: "legal-claims" as const, categories: null, since: T2 }];
    for (const entry of [
      liftedEntry("e-1", T1, ["legal-claims"], []),
      // Dated when the change the store holds is, under an id before its own.
      announcedEntry("e-0", T2, ["legal-claims"]),
      // Planned where the person held nothing, as it says: it says what they are left now.
      liftedEntry("e-3", T3, ["accuracy-contested"], []),
    ]) {
      const event = await again(storage, entry);
      expect(event).toMatchObject({
        id: entry.eventId,
        timestamp: entry.forgottenAt,
        ...(entry.restriction.type === "ProcessingRestrictionLifted"
          ? { payload: { restrictions: held } }
          : {}),
      });
      // An announcement changes no restriction and says none.
      if (entry.restriction.type === "ProcessingRestrictionLiftAnnounced") {
        expect(event?.payload).not.toHaveProperty("restrictions");
      }
      expect(await again(storage, entry)).toBeNull();
    }
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: T2, by: "e-2" },
    ]);
    expect(
      (await storage.scheduler.list()).filter(
        ({ command }) => command.type === LIFT_RESTRICTION_COMMAND,
      ),
    ).toEqual([]);
    expect(await storage.eventStore.lastPosition()).toBe(4);
  });

  it("is due while the person's events lack it: a restriction asked or read committed, and a lift or an announcement only when read committed", async () => {
    const storage = await memory().createStorage();
    const changes = [
      restrictedEntry("e-1", T1),
      liftedEntry("e-2", T2, ["legal-claims"], []),
      announcedEntry("e-3", T3, ["legal-claims"]),
    ];
    expect(
      await Promise.all(
        changes.map((entry) => restrictionDue(storage, { ...entry, committed: false })),
      ),
    ).toEqual([true, false, false]);
    for (const entry of changes) {
      expect(await restrictionDue(storage, entry)).toBe(true);
      await again(storage, entry);
      expect(await restrictionDue(storage, entry)).toBe(false);
    }
  });

  it("commits a lift again, its rows gone and the retry of the person's letters scheduled", async () => {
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
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [{ by: "e-1", ground: "legal-claims", category: null }],
          restrictions: [],
        },
      },
    });
    expect(lifted?.type).toBe("ProcessingRestrictionLifted");
    expect(await storage.persons.restrictions("c-1")).toEqual([]);
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      "retry-restricted:c-1",
    ]);
  });

  it("lifts, for a lift written before changes named what they lift, the restrictions of its grounds and categories made by its time, whichever change made them", async () => {
    const storage = await memory().createStorage();
    // Made before rows kept the change that made them, as the migration leaves them.
    for (const [ground, category] of [
      ["legal-claims", "contact"],
      ["legal-claims", "billing"],
      ["accuracy-contested", "contact"],
    ] as const) {
      await storage.persons.restrict("c-1", {
        ground,
        categories: [category],
        since: new Date(T1),
        by: "",
      });
    }
    // As they were written then, without the lists.
    const restricted = await again(
      storage,
      changeEntry(
        "e-2",
        T2,
        written({
          type: "ProcessingRestricted",
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: ["contact"],
            restrictions: [
              { ground: "legal-claims", categories: ["billing", "contact"], since: T1 },
              { ground: "accuracy-contested", categories: ["contact"], since: T1 },
            ],
          },
        }),
      ),
    );
    expect(restricted?.payload).toMatchObject({ callsOff: [] });
    // Made by other changes at the lift's time, and just after it.
    const later = new Date(Date.parse(T3) + 1);
    for (const [since, by] of [
      [new Date(T3), "e-4"],
      [later, "e-5"],
    ] as const) {
      await storage.persons.restrict("c-1", {
        ground: "legal-claims",
        categories: ["contact"],
        since,
        by,
      });
    }
    const lifted = await again(
      storage,
      changeEntry(
        "e-3",
        T3,
        written({
          type: "ProcessingRestrictionLifted",
          payload: {
            personId: "c-1",
            grounds: ["legal-claims"],
            categories: ["contact"],
            restrictions: [
              { ground: "legal-claims", categories: ["billing"], since: T1 },
              { ground: "accuracy-contested", categories: ["contact"], since: T1 },
            ],
          },
        }),
      ),
    );
    expect(lifted?.payload).toMatchObject({
      lifts: [
        { by: "", ground: "legal-claims", category: "contact" },
        { by: "e-2", ground: "legal-claims", category: "contact" },
        { by: "e-4", ground: "legal-claims", category: "contact" },
      ],
    });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "accuracy-contested", category: "contact", since: T1, by: "" },
      { ground: "legal-claims", category: "billing", since: T1, by: "" },
      { ground: "legal-claims", category: "contact", since: later.toISOString(), by: "e-5" },
    ]);
  });

  it("commits again an announcement written before changes named what they lift or replace as naming nothing, as its event reads, which schedules no lift", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    const announced = await again(
      storage,
      changeEntry(
        "e-2",
        T2,
        written({
          type: "ProcessingRestrictionLiftAnnounced",
          payload: {
            personId: "c-1",
            grounds: ["legal-claims"],
            categories: null,
            liftsAt: "2026-01-10T00:00:00.000Z",
          },
        }),
      ),
    );
    expect(announced?.payload).toMatchObject({ lifts: [], replaces: [] });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await storage.persons.restrictions("c-1")).toHaveLength(1);
  });

  it("commits an announcement again with the lift of what it names, which the one that comes due last holds", async () => {
    const storage = await memory().createStorage();
    await again(storage, restrictedEntry("e-1", T1));
    const announcedEntry = (eventId: string, at: string, liftsAt: string) => ({
      personId: "c-1",
      eventId,
      forgottenAt: at,
      categories: null,
      reason: "requested" as const,
      restriction: {
        type: "ProcessingRestrictionLiftAnnounced" as const,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims" as const],
          categories: null,
          liftsAt,
          lifts: [{ by: "e-1", ground: "legal-claims" as const, category: null }],
          replaces: [],
        },
      },
    });
    const scheduled = async () =>
      (await storage.scheduler.list()).map(({ dedupeKey, executeAt, command }) => ({
        dedupeKey,
        executeAt,
        announcement: (command.payload as { announcement: string }).announcement,
      }));
    const dedupeKey = liftRestrictionKey("c-1", "legal-claims", null);
    const announced = await again(storage, announcedEntry("e-2", T2, "2026-01-10T00:00:00.000Z"));
    expect(announced?.type).toBe("ProcessingRestrictionLiftAnnounced");
    expect(announced?.payload).not.toHaveProperty("callsOff");
    const first = { dedupeKey, executeAt: "2026-01-10T00:00:00.000Z", announcement: "e-2" };
    expect(await scheduled()).toEqual([first]);
    await again(storage, announcedEntry("e-3", T3, "2026-01-05T00:00:00.000Z"));
    expect(await scheduled()).toEqual([first]);
    await again(
      storage,
      announcedEntry("e-4", "2026-01-04T00:00:00.000Z", "2026-01-12T00:00:00.000Z"),
    );
    expect(await scheduled()).toEqual([
      { dedupeKey, executeAt: "2026-01-12T00:00:00.000Z", announcement: "e-4" },
    ]);
  });
});
