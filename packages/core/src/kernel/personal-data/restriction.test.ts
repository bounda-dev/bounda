import { describe, expect, it, vi } from "vitest";
import type { Storage } from "../../adapter/adapter.ts";
import type { ForgetLedgerEntry, LedgerRestriction } from "../../adapter/storage/forget-ledger.ts";
import type { PersonStore } from "../../adapter/storage/person-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ConcurrencyError,
  ProcessingRestrictedError,
  TenantFrozenError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import type {
  ProcessingRestriction,
  RestrictionGround,
  RestrictOptions,
  UnrestrictOptions,
} from "../../modules/personal-data.ts";
import { createRecordingLogger } from "../test-support.ts";
import { buildPersonalCategories } from "./categories.ts";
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
  restrictionSettled,
  restrictProcessing,
  type Stands,
  unrestrictProcessing,
} from "./restriction.ts";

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

describe("restrictionSettled", () => {
  const AT = "2026-05-01T10:00:00.000Z";
  const change = (type: string, id: string, timestamp: string) =>
    ({ type, id, timestamp }) as unknown as StoredEvent;
  const entry = { eventId: "e-5", forgottenAt: AT };

  it("holds a change of restrictions that is the entry's own, or one after it in the ledger's order", () => {
    for (const [events, settled] of [
      [[change("ProcessingRestrictionLiftAnnounced", "e-5", AT)], true],
      [[change("ProcessingRestricted", "e-6", AT)], true],
      [[change("ProcessingRestricted", "e-1", "2026-05-01T10:00:00.001Z")], true],
      [[change("ProcessingRestricted", "e-4", AT)], false],
      [[change("ProcessingRestrictionLifted", "e-9", "2026-05-01T09:59:59.999Z")], false],
      [[change("PersonalDataForgotten", "e-9", "2026-05-02T00:00:00.000Z")], false],
      [[], false],
    ] as const) {
      expect(restrictionSettled(events, entry)).toBe(settled);
    }
  });
});

describe("processingRestrictionsOf", () => {
  it("says one restriction per ground, in the order of article 18(1), since its oldest row", () => {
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
    ).toEqual([{ ground: "legal-claims", categories: null, since: "2026-01-02T00:00:00.000Z" }]);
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
      restrictions: [
        {
          ground: "legal-claims",
          categories: ["invoices", "marketing"],
          since: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(await storage.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: "marketing", since: "2026-01-01T00:00:00.000Z" },
      { ground: "legal-claims", category: "invoices", since: "2026-01-01T00:00:01.000Z" },
    ]);
  });

  it("rejects with the freeze of a tenant frozen before anything of the change was committed", async () => {
    const live = await memory().createStorage();
    const frozen = new TenantFrozenError("default", "2026-01-01T00:00:00.000Z");
    const { restrict, recorded } = await setup({
      ...live,
      transact: () => Promise.reject(frozen),
    });
    await expect(restrict("c-1")).rejects.toBe(frozen);
    expect(recorded).toHaveLength(1);
    expect(await live.eventStore.lastPosition()).toBe(0);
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
    const said = { retention: "1y", purposes: ["Serve them"], sources: ["data-subject"] } as const;
    const weighing = buildPersonalCategories({
      module: {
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

describe("a change of restrictions planned on rows that changed before it commits", () => {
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

  it("plans it again on the rows the transaction reads, under a new intention", async () => {
    const live = await memory().createStorage();
    const first = await setup(live);
    await first.restrict("c-1", { ground: "legal-claims" });
    const { restrict, recorded } = await setup(staleOnce(live, []));
    expect((await restrict("c-1", { ground: "objection-pending" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(recorded.map(({ restriction }) => restriction?.payload)).toEqual([
      expect.objectContaining({
        restrictions: [expect.objectContaining({ ground: "objection-pending" })],
      }),
      expect.objectContaining({
        restrictions: [
          expect.objectContaining({ ground: "legal-claims" }),
          expect.objectContaining({ ground: "objection-pending" }),
        ],
      }),
    ]);
    const last = (await events(live)).at(-1);
    expect(last?.id).toBe(recorded[1]?.eventId);
  });

  it("appends nothing when the rows already hold what it planned, and commits what rows that planned nothing now need", async () => {
    const live = await memory().createStorage();
    await (await setup(live)).restrict("c-1", { ground: "legal-claims" });
    const done = await setup(staleOnce(live, []));
    expect((await done.restrict("c-1", { ground: "legal-claims" })).eventIds).toEqual([]);
    expect(done.recorded).toHaveLength(1);
    expect(done.withdrawn).toEqual([done.recorded[0]?.eventId]);
    const since = "2026-01-01T00:00:00.000Z";
    const pending = await setup(
      staleOnce(live, [{ ground: "objection-pending", category: null, since }]),
    );
    expect((await pending.restrict("c-1", { ground: "objection-pending" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(pending.recorded).toHaveLength(1);
    // What planned nothing wrote no intention, and withdraws none.
    expect(pending.withdrawn).toEqual([]);
    expect(await live.persons.restrictions("c-1")).toHaveLength(2);
  });

  it("answers though the forget ledger did not take the withdrawal of the intention it gave up, and warns", async () => {
    const live = await memory().createStorage();
    await (await setup(live)).restrict("c-1", { ground: "legal-claims" });
    const { restrict, recorded, intentions, logs } = await setup(staleOnce(live, []));
    intentions.withdraw = () => Promise.reject(new Error("the ledger is down"));
    expect((await restrict("c-1", { ground: "objection-pending" })).eventIds).toEqual([
      recorded[1]?.eventId,
    ]);
    expect(logs).toEqual([
      {
        level: "warn",
        message:
          "a change of restrictions was given up but the forget ledger did not take the withdrawal of its intention",
        fields: expect.objectContaining({
          personId: "c-1",
          eventId: recorded[0]?.eventId,
          errorMessage: "the ledger is down",
        }),
      },
      expect.objectContaining({ level: "info", message: "processing restricted" }),
    ]);
  });

  it("plans it again when its transaction found it done already, on rows that changed once more since", async () => {
    const live = await memory().createStorage();
    const other = await setup(live);
    await other.restrict("c-1", { ground: "legal-claims" });
    // Another instance lifts the restriction once this one's transaction has read it held.
    let lift: (() => Promise<unknown>) | undefined = () => other.unrestrict("c-1");
    const { restrict, recorded } = await setup({
      ...staleOnce(live, []),
      transact: async (work) => {
        const result = await live.transact(work);
        const next = lift;
        lift = undefined;
        await next?.();
        return result;
      },
    });
    expect((await restrict("c-1", { ground: "legal-claims" })).eventTypes).toEqual([
      "ProcessingRestricted",
    ]);
    expect(recorded).toHaveLength(2);
    // Dated past the lift it follows, whose id the ledger orders after its own at the same time.
    expect(await live.persons.restrictions("c-1")).toEqual([
      { ground: "legal-claims", category: null, since: "2026-01-01T00:00:00.001Z" },
    ]);
    expect((await events(live)).map(({ type }) => type)).toEqual([
      "ProcessingRestricted",
      "ProcessingRestrictionLifted",
      "ProcessingRestricted",
    ]);
  });

  // Another instance, its clock `apart` from the one that changed `live`, planning on rows read
  // before those changes committed.
  const overtaken = async (
    live: Storage,
    stale: Parameters<typeof staleOnce>[1],
    apart: number,
  ) => {
    const other = await setup(staleOnce(live, stale), categories, "other");
    other.clock.advance(apart);
    return other;
  };

  // What the reconciliation commits of the one intention the instance left behind, read as the
  // ledger reads one whose commit it never saw.
  const committedAgain = (
    live: Storage,
    { ids, clock, logger, intentions, recorded }: Awaited<ReturnType<typeof setup>>,
  ) => {
    expect(recorded).toHaveLength(1);
    return restrictAgain({
      storage: live,
      ids,
      clock,
      logger,
      concurrencyRetries: 1,
      intentions,
      entry: { ...recorded[0], committed: false } as Parameters<typeof restrictAgain>[0]["entry"],
      portOf: (port) => port,
    });
  };

  it("leaves behind an intention nothing commits again, when another instance had restricted the person the same already, whichever clock was read first", async () => {
    for (const options of [
      { ground: "legal-claims" },
      { ground: "legal-claims", categories: ["invoices"] },
    ] satisfies RestrictOptions[]) {
      for (const apart of [1_000, 0, -1_000]) {
        const live = await memory().createStorage();
        await (await setup(live)).restrict("c-1", options);
        const held = await live.persons.restrictions("c-1");
        const other = await overtaken(live, [], apart);
        expect((await other.restrict("c-1", options)).eventIds).toEqual([]);
        expect(await committedAgain(live, other)).toBeNull();
        expect(await live.persons.restrictions("c-1")).toEqual(held);
        expect(held).toEqual([expect.objectContaining({ since: "2026-01-01T00:00:00.000Z" })]);
        expect(await events(live)).toHaveLength(1);
      }
    }
  });

  it("leaves behind an intention nothing commits again, when a change dated before it left the person's restrictions other than it was planned on", async () => {
    const since = "2026-01-01T00:00:00.000Z";
    const claims = { ground: "legal-claims", category: null, since } as const;
    const pending = { ...claims, ground: "objection-pending" } as const;
    for (const [changes, stale, change] of [
      // A restriction of a category, planned before they were restricted on its ground as a whole.
      [
        [(first) => first.restrict("c-1", { ground: "legal-claims" })],
        [],
        (other) => other.restrict("c-1", { ground: "legal-claims", categories: ["invoices"] }),
      ],
      // A lift of one ground that left another, planned before both were lifted.
      [
        [
          (first) => first.restrict("c-1", { ground: "legal-claims" }),
          (first) => first.restrict("c-1", { ground: "objection-pending" }),
          (first) => first.unrestrict("c-1"),
        ],
        [claims, pending],
        (other) => other.unrestrict("c-1", { notice: "given", ground: "legal-claims" }),
      ],
      // The announcement of a lift, planned before the restriction was lifted.
      [
        [
          (first) => first.restrict("c-1", { ground: "legal-claims" }),
          (first) => first.unrestrict("c-1"),
        ],
        [claims],
        (other) => other.unrestrict("c-1", { notice: "7d" }),
      ],
    ] satisfies [
      ((first: Awaited<ReturnType<typeof setup>>) => Promise<unknown>)[],
      Parameters<typeof staleOnce>[1],
      (
        other: Awaited<ReturnType<typeof setup>>,
      ) => Promise<{ readonly eventIds: readonly string[] }>,
    ][]) {
      const live = await memory().createStorage();
      const first = await setup(live);
      for (const commit of changes) await commit(first);
      const held = await live.persons.restrictions("c-1");
      const scheduled = await live.scheduler.list();
      const other = await overtaken(live, stale, 1_000);
      expect((await change(other)).eventIds).toEqual([]);
      expect(await committedAgain(live, other)).toBeNull();
      expect(await live.persons.restrictions("c-1")).toEqual(held);
      expect(await live.scheduler.list()).toEqual(scheduled);
      expect(await events(live)).toHaveLength(changes.length);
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
      },
    });
    expect(await storage.scheduler.list()).toEqual(
      ["accuracy-contested", "legal-claims"].map((ground) => ({
        dedupeKey: liftRestrictionKey("c-1", ground as "legal-claims", "marketing"),
        command: {
          type: LIFT_RESTRICTION_COMMAND,
          aggregateId: "c-1",
          payload: { personId: "c-1", ground, categories: ["marketing"] },
        },
        executeAt: "2026-01-08T00:00:00.000Z",
        scheduledAt: "2026-01-01T00:00:00.000Z",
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
        concurrencyRetries: 2,
        intentions,
        portOf: (port) => port,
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
      { ground: "legal-claims", category: "invoices", since: "2026-01-01T00:00:00.000Z" },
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
        concurrencyRetries: 2,
        intentions,
        portOf: (port) => port,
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
      { ground: "legal-claims", category: "default", since: "2026-01-01T00:00:00.000Z" },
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
          concurrencyRetries: 2,
          intentions,
          portOf: (port) => port,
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
        concurrencyRetries: 2,
        intentions,
        portOf: (port) => port,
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
    expect(await again(storage, intention(restrictedEntry("e-1", T1)))).toMatchObject({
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
    const announced = await again(storage, intention(announcedEntry("e-2", T1, ["legal-claims"])));
    expect(announced?.type).toBe("ProcessingRestrictionLiftAnnounced");
    expect((await storage.scheduler.list()).map(({ dedupeKey }) => dedupeKey)).toEqual([
      liftRestrictionKey("c-1", "legal-claims", null),
    ]);
    // A restriction that adds nothing, and calls that lift off.
    const calledOff = await again(
      storage,
      intention(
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
      intention(liftedEntry("e-4", T3, ["legal-claims", "objection-pending"], [contested])),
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
      const read = (index < seen ? entry : intention(entry)) as Parameters<
        typeof restrictAgain
      >[0]["entry"];
      expect(await again(copy, read)).toMatchObject({ id: entry.eventId });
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

  it("commits again, on a copy from before them, an intention left behind and the changes that overtook it, though the ledger saw none commit", async () => {
    // What an instance planned on rows read before another's commit, and never committed.
    const left = await setup(undefined, categories, "left");
    await left.restrict("c-1", { ground: "legal-claims" });
    const live = await memory().createStorage();
    const overtaking = await setup(live);
    overtaking.clock.advance(1_000);
    await overtaking.restrict("c-1", { ground: "accuracy-contested" });
    const plannedAgain = await setup(live, categories, "again");
    plannedAgain.clock.advance(2_000);
    await plannedAgain.restrict("c-1", { ground: "legal-claims" });
    expect(
      await replayed([...left.recorded, ...overtaking.recorded, ...plannedAgain.recorded], 0),
    ).toEqual(await live.persons.restrictions("c-1"));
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

  // An intention as this runtime writes one, with where the database stood.
  const placed = <Entry extends object>(entry: Entry) => ({
    ...intention(entry),
    reached: { position: 0, generation: 0 },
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
    // Held since before the restriction the stream holds of it, as that one recorded.
    const held = { ground: "legal-claims" as const, categories: null, since: T1 };
    await again(storage, intention(restricting("e-1", T2, "legal-claims", null, [held])));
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
});
