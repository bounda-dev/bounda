import { describe, expect, it } from "vitest";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  ReadForgetLedgerArgs,
} from "../../adapter/storage/forget-ledger.ts";
import { testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import {
  ForgetLedgerEntryAheadError,
  ForgetLedgerUnavailableError,
  TenantForgottenError,
  TenantFrozenError,
} from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { memory } from "../../memory/index.ts";
import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
} from "../../modules/bounda-events.ts";
import { disclosureEntryId } from "../shared/idempotency-key.ts";
import { called, createRecordingLogger, unrecordedCategories } from "../test-support.ts";
import { entryAgain } from "./applied-record.ts";
import type { ForgetScope } from "./forget.ts";
import { type BoundedForgetLedger, boundForgetLedger } from "./forget-ledger.ts";
import { type CreateForgetIntentionsArgs, createForgetIntentions } from "./intention.ts";
import { PERSON_PAGE } from "./person-entries.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

const WHOLE: ForgetScope = { kind: "whole" };

interface SetUpArgs {
  readonly ledger: BoundedForgetLedger | null;
  readonly formers?: CreateForgetIntentionsArgs["formers"];
}

const setUp = async ({ ledger, formers }: SetUpArgs) => {
  const storage = await memory().createStorage();
  const { logger, entries: logs } = createRecordingLogger();
  const intentions = createForgetIntentions({
    categories: storage.personalKeys,
    ledger,
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(NOW),
    logger,
    ...(formers === undefined ? {} : { formers }),
  });
  return { storage, intentions, logs };
};

const recordingLedger = (
  append: (entries: readonly ForgetLedgerEntry[]) => Promise<void>,
  read: ForgetLedger["read"] = async () => [],
) =>
  boundForgetLedger({
    ledger: {
      append,
      read,
      readLanded: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    },
    timeoutMs: 1_000,
    clock: createFixedClock(NOW),
  });

describe("the intentions of forgetting", () => {
  it("record the categories each entry names in the store before the ledger takes it", async () => {
    const storage = await memory().createStorage();
    const recordedWhenTaken: (readonly string[])[] = [];
    const intentions = createForgetIntentions({
      categories: storage.personalKeys,
      ledger: recordingLedger(async () => {
        recordedWhenTaken.push(await storage.personalKeys.recordedCategories());
      }),
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: createRecordingLogger().logger,
    });
    await intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: { kind: "categories", categories: ["profile"] },
      keys: storage.personalKeys,
    });
    await intentions.record({
      personId: "c-1",
      categories: null,
      eventId: "e-1",
      forgottenAt: NOW.toISOString(),
      reason: "requested",
      restriction: {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId: "c-1",
          ground: "accuracy-contested",
          categories: null,
          callsOff: [],
          restrictions: [
            { ground: "accuracy-contested", categories: ["marketing"], since: NOW.toISOString() },
          ],
        },
      },
    });
    await intentions.disclose(
      [
        {
          person: "c-1",
          port: "crm",
          implementation: "acme",
          recipient: "Acme",
          laws: { gdpr: { kind: "processor", transfer: null } },
          country: "ES",
          category: "contact",
        },
      ],
      NOW.toISOString(),
    );
    expect(recordedWhenTaken).toEqual([
      ["profile"],
      ["marketing", "profile"],
      ["contact", "marketing", "profile"],
    ]);
  });

  it("record each in the ledger before they resolve, naming the keys in force their scope covers", async () => {
    const appended: ForgetLedgerEntry[] = [];
    const { storage, intentions } = await setUp({
      ledger: recordingLedger(async (entries) => {
        appended.push(...entries);
      }),
    });
    await storage.personalKeys.add("c-1", "default", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("2"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("3"));
    await storage.personalKeys.retain("c-1", "f-3", {
      since: NOW.toISOString(),
      lastActiveAt: NOW.toISOString(),
    });
    const intend = (personId: string, scope: ForgetScope) =>
      intentions.intend({ personId, reason: "retention", scope, keys: storage.personalKeys });
    expect(await intend("c-1", WHOLE)).toEqual({
      eventId: "id-1",
      forgottenAt: NOW.toISOString(),
      reason: "retention",
      fingerprints: ["f-1", "f-2"],
      endedMoves: [],
      origins: [],
    });
    expect(await intend("c-2", WHOLE)).toMatchObject({ eventId: "id-2", fingerprints: [] });
    expect(
      await intend("c-1", { kind: "categories", categories: ["profile", "invoices"] }),
    ).toMatchObject({ fingerprints: ["f-2"] });
    expect(await intend("c-1", { kind: "keys", fingerprints: ["f-2", "f-3"] })).toMatchObject({
      fingerprints: ["f-2", "f-3"],
    });
    expect(appended).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: "id-1",
        forgottenAt: NOW.toISOString(),
        reason: "retention",
        fingerprints: ["f-1", "f-2"],
        committed: false,
      },
      {
        personId: "c-2",
        categories: null,
        eventId: "id-2",
        forgottenAt: NOW.toISOString(),
        reason: "retention",
        fingerprints: [],
        committed: false,
      },
      {
        personId: "c-1",
        categories: ["profile", "invoices"],
        eventId: "id-3",
        forgottenAt: NOW.toISOString(),
        reason: "retention",
        fingerprints: ["f-2"],
        committed: false,
      },
      {
        personId: "c-1",
        categories: ["profile"],
        eventId: "id-4",
        forgottenAt: NOW.toISOString(),
        reason: "retention",
        fingerprints: ["f-2", "f-3"],
        committed: false,
      },
    ]);
  });

  it("name the keys an earlier forgetting kept of the categories an objection ends, and of no other", async () => {
    const appended: ForgetLedgerEntry[] = [];
    const { storage, intentions } = await setUp({
      ledger: recordingLedger(async (entries) => {
        appended.push(...entries);
      }),
    });
    await storage.personalKeys.add("c-1", "census", testPersonalKey("1"));
    await storage.personalKeys.add("c-1", "invoices", testPersonalKey("2"));
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("3"));
    for (const fingerprint of ["f-1", "f-2"]) {
      await storage.personalKeys.retain("c-1", fingerprint, {
        since: NOW.toISOString(),
        lastActiveAt: NOW.toISOString(),
      });
    }
    expect(
      await intentions.intend({
        personId: "c-1",
        reason: "objection",
        scope: WHOLE,
        ends: (category) => category === "census",
        keys: storage.personalKeys,
      }),
    ).toMatchObject({ reason: "objection", fingerprints: ["f-1", "f-3"] });
    expect(appended).toMatchObject([{ reason: "objection", fingerprints: ["f-1", "f-3"] }]);
  });

  it("read no key and record nothing without a ledger, leaving any key to the forgetting", async () => {
    const { storage, intentions } = await setUp({ ledger: null });
    let reads = 0;
    const keys = {
      list: async (person: string) => {
        reads += 1;
        return storage.personalKeys.list(person);
      },
      predecessors: storage.personalKeys.predecessors,
    };
    expect(
      await intentions.intend({ personId: "c-1", reason: "requested", scope: WHOLE, keys }),
    ).toEqual({
      eventId: "id-1",
      forgottenAt: NOW.toISOString(),
      reason: "requested",
    });
    await intentions.record({
      personId: "c-1",
      categories: null,
      eventId: "e-1",
      forgottenAt: NOW.toISOString(),
      reason: "requested",
    });
    expect(reads).toBe(0);
  });

  it("refuse a forgetting the ledger does not take, with why, and log nothing", async () => {
    const down = new Error("ledger is down");
    const { storage, intentions, logs } = await setUp({
      ledger: recordingLedger(async () => {
        throw down;
      }),
    });
    const refused = intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: WHOLE,
      keys: storage.personalKeys,
    });
    await expect(refused).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    await expect(refused).rejects.toMatchObject({ cause: down });
    expect(logs).toEqual([]);
  });

  it("refuse a forgetting or a disclosure the ledger's fence refuses, with the fence's error", async () => {
    const frozen = new TenantFrozenError("acme", "2026-03-01T00:00:00.000Z");
    const forgotten = new TenantForgottenError("acme", "2026-03-01T00:00:00.000Z");
    for (const refusal of [frozen, forgotten]) {
      const { storage, intentions, logs } = await setUp({
        ledger: recordingLedger(async () => {
          throw refusal;
        }),
      });
      await expect(
        intentions.intend({
          personId: "c-1",
          reason: "requested",
          scope: WHOLE,
          keys: storage.personalKeys,
        }),
      ).rejects.toBe(refusal);
      await expect(
        intentions.disclose(
          [
            {
              person: "c-1",
              port: "customer.mailer",
              implementation: "mailchimp",
              recipient: "Mailchimp",
              laws: { gdpr: { kind: "processor", transfer: null } },
              country: "US",
              category: "contact",
            },
          ],
          "2026-03-01T00:00:00.000Z",
        ),
      ).rejects.toBe(refusal);
      expect(logs).toEqual([]);
    }
  });

  it("ask a ledger whose call given up for its timeout is still pending all the same", async () => {
    let late = true;
    let appends = 0;
    const ledger: BoundedForgetLedger = {
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
      append: async () => {
        appends += 1;
      },
      read: async () => [],
      readLanded: async () => [],
      late: () => late,
    };
    const { storage, intentions } = await setUp({ ledger });
    await intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: WHOLE,
      keys: storage.personalKeys,
    });
    expect(appends).toBe(1);
    late = false;
    await intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: WHOLE,
      keys: storage.personalKeys,
    });
    expect(appends).toBe(2);
  });

  it("keep with each intention where the database stood, a ledger still hanging asked all the same, and none with a disclosure", async () => {
    const appended: ForgetLedgerEntry[] = [];
    let reads = 0;
    let late = false;
    const ledger: BoundedForgetLedger = {
      ...recordingLedger(async (entries) => {
        appended.push(...entries);
      }),
      late: () => late,
    };
    const storage = await memory().createStorage();
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: ledger,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: createRecordingLogger().logger,
      reached: async () => {
        reads += 1;
        return { position: 7, generation: 2 };
      },
    });
    await intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: WHOLE,
      keys: storage.personalKeys,
    });
    expect(appended.map(({ reached }) => reached)).toEqual([{ position: 7, generation: 2 }]);
    late = true;
    await intentions.record({ ...appended[0], eventId: "e-2" } as ForgetLedgerEntry);
    expect(reads).toBe(2);
    expect(appended.map(({ eventId }) => eventId)).toEqual(["id-1", "e-2"]);
    late = false;
    await intentions.disclose(
      [
        {
          person: "c-1",
          port: "customer.mailer",
          implementation: "mailchimp",
          recipient: "Mailchimp",
          laws: { gdpr: { kind: "processor", transfer: null } },
          country: "US",
          category: "contact",
        },
      ],
      NOW.toISOString(),
    );
    expect(reads).toBe(2);
    expect(appended.at(-1)).not.toHaveProperty("reached");
  });

  it("record no forgetting while what the database accepted of the declaration may be out of date", async () => {
    const appended: ForgetLedgerEntry[] = [];
    const storage = await memory().createStorage();
    const down = new Error("the ledger is down");
    const intentions = createForgetIntentions({
      categories: storage.personalKeys,
      ledger: recordingLedger(async (entries) => {
        appended.push(...entries);
      }),
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: createRecordingLogger().logger,
      declarationCurrent: () => Promise.reject(down),
    });
    await expect(
      intentions.intend({
        personId: "c-1",
        reason: "requested",
        scope: WHOLE,
        keys: storage.personalKeys,
      }),
    ).rejects.toBe(down);
    expect(appended).toEqual([]);
  });

  it("keep an intention without where the database stood when it cannot be read, and say so", async () => {
    const appended: ForgetLedgerEntry[] = [];
    const { logger, entries } = createRecordingLogger();
    const intentions = createForgetIntentions({
      categories: unrecordedCategories,
      ledger: recordingLedger(async (written) => {
        appended.push(...written);
      }),
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger,
      reached: async () => {
        throw new Error("the mark could not be raised");
      },
    });
    await intentions.record({
      personId: "c-1",
      categories: null,
      eventId: "e-1",
      forgottenAt: NOW.toISOString(),
      reason: "requested",
    });
    expect(appended).toEqual([expect.objectContaining({ eventId: "e-1", committed: false })]);
    expect(appended[0]).not.toHaveProperty("reached");
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "where the database stood could not be kept with the intention",
        fields: expect.objectContaining({ errorName: "Error" }),
      }),
    );
  });

  it("record disclosures in the ledger under an id each, and refuse them when it does not take them", async () => {
    const appended: ForgetLedgerEntry[] = [];
    const transfer = {
      safeguard: "adequacy",
      article: "45",
      regime: "EEA",
      partialAdequacy: null,
    } as const;
    const told = { gdpr: { kind: "processor", transfer } } as const;
    const within = { gdpr: { kind: "processor", transfer: null } } as const;
    const disclosure = {
      person: "c-1",
      port: "customer.mailer",
      implementation: "mailchimp",
      recipient: "Mailchimp",
      laws: told,
      country: "US",
      category: "contact",
    };
    const inEea = { ...disclosure, person: "c-2", country: "FR", laws: within };
    const { intentions } = await setUp({
      ledger: recordingLedger(async (entries) => {
        appended.push(...entries);
      }),
    });
    await intentions.disclose([disclosure, inEea], NOW.toISOString());
    const identity = {
      port: "customer.mailer",
      implementation: "mailchimp",
      recipient: "Mailchimp",
    };
    expect(appended).toEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: disclosureEntryId(disclosure),
        forgottenAt: NOW.toISOString(),
        reason: "requested",
        disclosure: {
          ...identity,
          country: "US",
          laws: told,
          category: "contact",
        },
        committed: false,
      },
      {
        personId: "c-2",
        categories: null,
        eventId: disclosureEntryId(inEea),
        forgottenAt: NOW.toISOString(),
        reason: "requested",
        disclosure: { ...identity, country: "FR", laws: within, category: "contact" },
        committed: false,
      },
    ]);
    expect(disclosureEntryId(disclosure)).toBe("3292430b-bfd7-50b3-b1d5-97dfd2e7a7b1");
    // Every part of what tells one disclosure from another tells its entry apart, a later
    // transfer to the recipient too, and one no law was declared for; its laws by their text,
    // whatever order their fields came in.
    for (const other of [
      { person: "c-9" },
      { port: "customer.crm" },
      { implementation: "postmark" },
      { recipient: "Brevo" },
      { country: "CA" },
      { laws: {} },
      { laws: { gdpr: { kind: "third-party", transfer } } },
      { laws: within },
      { laws: { gdpr: { kind: "processor", transfer: { ...transfer, regime: "US" } } } },
      { category: "profile" },
    ] as const) {
      expect(disclosureEntryId({ ...disclosure, ...other }), JSON.stringify(other)).not.toBe(
        disclosureEntryId(disclosure),
      );
    }
    const { partialAdequacy, regime, article, safeguard } = transfer;
    expect(
      disclosureEntryId({
        ...disclosure,
        laws: {
          gdpr: {
            transfer: { partialAdequacy, regime, article, safeguard },
            kind: "processor",
          },
        },
      }),
    ).toBe(disclosureEntryId(disclosure));
    const failing = await setUp({
      ledger: recordingLedger(async () => {
        throw new Error("down");
      }),
    });
    await expect(
      failing.intentions.disclose([disclosure], NOW.toISOString()),
    ).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    expect(failing.logs).toEqual([]);
  });
});

// A restriction of the person as the ledger holds it asked.
const asked = (
  personId: string,
  eventId: string,
  forgottenAt = NOW.toISOString(),
): ForgetLedgerEntry => ({
  personId,
  categories: null,
  eventId,
  forgottenAt,
  reason: "requested",
  committed: false,
  restriction: {
    type: PROCESSING_RESTRICTED_EVENT,
    payload: { personId, ground: "legal-claims", categories: null, callsOff: [], restrictions: [] },
  },
});

// A ledger that holds the entries, read a page at a time from after the position asked, every
// person's: one that ignores the person asked for, as a ledger of your own may.
const holding = (entries: readonly ForgetLedgerEntry[]) => {
  const reads: ReadForgetLedgerArgs[] = [];
  const ledger = recordingLedger(
    async () => undefined,
    async (args) => {
      called(reads, args);
      const from =
        args.after === undefined
          ? 0
          : entries.findIndex(({ eventId }) => eventId === args.after?.eventId) + 1;
      return entries.slice(from, from + args.limit);
    },
  );
  return { ledger, reads };
};

describe("the changes of a person's restrictions the ledger holds for a lift to commit first", () => {
  it("are none without a ledger", async () => {
    const { intentions } = await setUp({ ledger: null });
    expect(await intentions.asked("c-1")).toEqual([]);
  });

  it("are the person's restrictions, asked or read committed, and the lifts announced it read committed, asked of it by person, the restrictions read committed first and those asked alone last: none of another person a ledger hands out all the same, no lift announced it never read committed, no lift and no forgetting", async () => {
    const read = (entry: ForgetLedgerEntry): ForgetLedgerEntry => {
      const { committed: _, ...committed } = entry;
      return committed;
    };
    const announced = (eventId: string): ForgetLedgerEntry => ({
      ...asked("c-1", eventId),
      restriction: {
        type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          replaces: [],
          liftsAt: "2026-03-08T00:00:00.000Z",
        },
      },
    });
    const lifted: ForgetLedgerEntry = read({
      ...asked("c-1", "e-4"),
      restriction: {
        type: PROCESSING_RESTRICTION_LIFTED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          restrictions: [],
        },
      },
    });
    const { restriction: _, ...forgetting } = asked("c-1", "e-5");
    const { ledger, reads } = holding([
      asked("c-1", "e-1"),
      read(asked("c-1", "e-2")),
      asked("c-2", "e-3"),
      lifted,
      forgetting,
      read(announced("e-6")),
      announced("e-7"),
      asked("c-1", "e-8"),
      read(asked("c-1", "e-9")),
    ]);
    const { intentions } = await setUp({ ledger });
    expect(await intentions.asked("c-1")).toEqual([
      read(asked("c-1", "e-2")),
      read(asked("c-1", "e-9")),
      read(announced("e-6")),
      asked("c-1", "e-1"),
      asked("c-1", "e-8"),
    ]);
    expect(reads).toStrictEqual([{ personId: "c-1", limit: PERSON_PAGE }]);
  });

  it("wait for newer code while the ledger holds an entry of the person, or a copy of one, that records a field or a change of restrictions only that code knows, never for another person's", async () => {
    const { restriction: _, ...forgetting } = asked("c-1", "e-1");
    const field = { ...forgetting, scope: { until: "2027-01-01" } } as ForgetLedgerEntry;
    const type = {
      ...asked("c-1", "e-2"),
      restriction: { type: "ProcessingRestrictionExtended", payload: {} },
    } as unknown as ForgetLedgerEntry;
    const another = { ...asked("c-2", "e-3"), scope: {} } as ForgetLedgerEntry;
    const waits = async (entries: readonly ForgetLedgerEntry[]) =>
      (await setUp({ ledger: holding(entries).ledger })).intentions.asked("c-1");
    await expect(waits([asked("c-1", "e-0"), field])).rejects.toEqual(
      new ForgetLedgerEntryAheadError({ eventId: "e-1", field: "scope", type: null }),
    );
    await expect(
      waits([entryAgain(type, { eventId: "c", forgottenAt: NOW.toISOString() })]),
    ).rejects.toEqual(
      new ForgetLedgerEntryAheadError({
        eventId: "c",
        field: "restriction.type",
        type: "ProcessingRestrictionExtended",
      }),
    );
    expect(await waits([another, asked("c-1", "e-4")])).toEqual([asked("c-1", "e-4")]);
  });

  it("are read a page at a time, each from the last entry of the one before, until one comes short", async () => {
    const full = Array.from({ length: PERSON_PAGE }, (_, index) => asked("c-2", `e-${index}`));
    const [first, last] = [asked("c-1", "first", "2026-03-01T00:00:01.000Z"), asked("c-1", "last")];
    const pages = holding([...full.slice(1), first, last]);
    expect(await (await setUp({ ledger: pages.ledger })).intentions.asked("c-1")).toEqual([
      first,
      last,
    ]);
    expect(pages.reads).toEqual([
      { personId: "c-1", limit: PERSON_PAGE },
      {
        after: { forgottenAt: first.forgottenAt, eventId: "first" },
        personId: "c-1",
        limit: PERSON_PAGE,
      },
    ]);
    // A page that comes full is not the last, though nothing follows it.
    const exact = holding([...full.slice(1), first]);
    expect(await (await setUp({ ledger: exact.ledger })).intentions.asked("c-1")).toEqual([first]);
    expect(exact.reads).toHaveLength(2);
  });

  it("hold once, under its own id and time, a restriction that a record of its application names too", async () => {
    const restriction = asked("c-1", "e-1");
    const record: ForgetLedgerEntry = {
      ...asked("c-1", "again-1", "2026-03-02T00:00:00.000Z"),
      appliedAgain: { eventId: "e-1", forgottenAt: restriction.forgottenAt },
    };
    const carried: ForgetLedgerEntry = {
      ...asked("c-1", "again-2", "2026-03-02T00:00:00.000Z"),
      appliedAgain: { eventId: "e-9", forgottenAt: restriction.forgottenAt },
    };
    const { intentions } = await setUp({ ledger: holding([restriction, record, carried]).ledger });
    expect(await intentions.asked("c-1")).toEqual([
      restriction,
      { ...restriction, eventId: "e-9" },
    ]);
  });

  it("hold a restriction as its own entry says it, read committed with what its commit named, whichever side of it a copy carried of it as it was asked is read", async () => {
    const { committed: _, ...read } = asked("c-1", "e-1");
    const committed: ForgetLedgerEntry = {
      ...read,
      restriction: {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: ["e-0"],
          restrictions: [],
        },
      },
    };
    const { committed: __, ...carried } = {
      ...asked("c-1", "again-1", "2026-03-02T00:00:00.000Z"),
      appliedAgain: { eventId: "e-1", forgottenAt: committed.forgottenAt },
    };
    for (const entries of [
      [committed, carried],
      [carried, committed],
    ]) {
      const { intentions } = await setUp({ ledger: holding(entries).ledger });
      expect(await intentions.asked("c-1")).toEqual([committed]);
    }
    // Asked still, beside a copy carried of it, which does not say so.
    const { intentions } = await setUp({
      ledger: holding([carried, asked("c-1", "e-1")]).ledger,
    });
    expect(await intentions.asked("c-1")).toEqual([asked("c-1", "e-1")]);
  });

  it("hold last, as one asked alone, a restriction known by a copy carried of it, which does not say whether its commit was read", async () => {
    const { committed: _, ...carried } = {
      ...asked("c-1", "again-1", "2026-03-02T00:00:00.000Z"),
      appliedAgain: { eventId: "e-1", forgottenAt: NOW.toISOString() },
    };
    const { committed: __, ...announced }: ForgetLedgerEntry = {
      ...asked("c-1", "e-2"),
      restriction: {
        type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          replaces: [],
          liftsAt: "2026-03-08T00:00:00.000Z",
        },
      },
    };
    const { intentions } = await setUp({ ledger: holding([carried, announced]).ledger });
    const { committed: ___, ...restriction } = asked("c-1", "e-1");
    expect(await intentions.asked("c-1")).toEqual([announced, restriction]);
  });

  // A copy carried of the entry given, an intention, which names it read committed when it was.
  const carriedOf = (
    { committed, ...entry }: ForgetLedgerEntry,
    eventId: string,
  ): ForgetLedgerEntry => ({
    ...entry,
    eventId,
    forgottenAt: "2026-03-02T00:00:00.000Z",
    committed: false,
    appliedAgain: {
      eventId: entry.eventId,
      forgottenAt: entry.forgottenAt,
      ...(committed === false ? {} : { committed: true }),
    },
  });
  const announcedOf = (eventId: string): ForgetLedgerEntry => {
    const { committed: _, ...announced } = asked("c-1", eventId);
    return {
      ...announced,
      restriction: {
        type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          replaces: [],
          liftsAt: "2026-03-08T00:00:00.000Z",
        },
      },
    };
  };

  it("hold first, as read committed, a restriction known by a copy carried of it that names it read committed", async () => {
    const { committed: _, ...restriction } = asked("c-1", "e-1");
    const { intentions } = await setUp({
      ledger: holding([carriedOf(restriction, "again-1"), announcedOf("e-2")]).ledger,
    });
    expect(await intentions.asked("c-1")).toEqual([restriction, announcedOf("e-2")]);
  });

  it("hold a lift announced known by a copy carried of it that names it read committed, and none known by one carried of it as an intention", async () => {
    const { intentions } = await setUp({
      ledger: holding([
        carriedOf(announcedOf("e-1"), "again-1"),
        carriedOf({ ...announcedOf("e-2"), committed: false }, "again-2"),
      ]).ledger,
    });
    expect(await intentions.asked("c-1")).toEqual([announcedOf("e-1")]);
  });

  it("hold last, as the record itself, a restriction known by a copy carried of the record of its application by hand once asked, though that record is committed", async () => {
    const record = entryAgain(asked("c-1", "e-1"), {
      eventId: "r-1",
      forgottenAt: "2026-03-01T00:00:00.000Z",
    });
    const copy = {
      ...entryAgain(record, { eventId: "again-1", forgottenAt: "2026-03-02T00:00:00.000Z" }),
      committed: false as const,
    };
    for (const standing of [record, copy]) {
      const { intentions } = await setUp({
        ledger: holding([standing, announcedOf("e-2")]).ledger,
      });
      expect((await intentions.asked("c-1")).map(({ eventId }) => eventId)).toEqual(["e-2", "e-1"]);
    }
  });

  it("reject with ForgetLedgerUnavailableError when the ledger cannot be read, and with the fence's error when its fence refuses", async () => {
    const failing = (error: Error) =>
      setUp({
        ledger: recordingLedger(
          async () => undefined,
          async () => {
            throw error;
          },
        ),
      });
    const down = new Error("down");
    await expect((await failing(down)).intentions.asked("c-1")).rejects.toMatchObject({
      name: "ForgetLedgerUnavailableError",
      cause: down,
    });
    const frozen = new TenantFrozenError("acme", "2026-03-01T00:00:00.000Z");
    await expect((await failing(frozen)).intentions.asked("c-1")).rejects.toBe(frozen);
  });
});

describe("the changes of a person's restrictions the former stores hold for a lift to commit first", () => {
  const read = (entry: ForgetLedgerEntry): ForgetLedgerEntry => {
    const { committed: _, ...committed } = entry;
    return committed;
  };
  const announced = (eventId: string): ForgetLedgerEntry =>
    read({
      ...asked("c-1", eventId),
      restriction: {
        type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          replaces: [],
          liftsAt: "2026-03-08T00:00:00.000Z",
        },
      },
    });
  // The former stores given, each opened.
  const opened =
    (...stores: readonly (readonly ForgetLedgerEntry[])[]) =>
    async () => ({
      ledgers: stores.map((entries) => ({ ledger: holding(entries).ledger })),
      failure: null,
    });

  it("are read after the ledger in force, each change once, those of the ledger in force first of each turn, with no ledger in force too", async () => {
    const { ledger, reads } = holding([asked("c-1", "e-1"), announced("e-2")]);
    const former = holding([announced("e-3"), read(asked("c-1", "e-4")), asked("c-1", "e-1")]);
    const { intentions } = await setUp({
      ledger,
      formers: async () => ({ ledgers: [{ ledger: former.ledger }], failure: null }),
    });
    expect(await intentions.asked("c-1")).toEqual([
      read(asked("c-1", "e-4")),
      announced("e-2"),
      announced("e-3"),
      asked("c-1", "e-1"),
    ]);
    expect(reads).toStrictEqual([{ personId: "c-1", limit: PERSON_PAGE }]);
    expect(former.reads).toStrictEqual([{ personId: "c-1", limit: PERSON_PAGE }]);
    const alone = await setUp({ ledger: null, formers: opened([announced("e-3")]) });
    expect(await alone.intentions.asked("c-1")).toEqual([announced("e-3")]);
  });

  it("hold a restriction read committed in one store, as its commit named it, over one asked in another, whichever is read first, a copy carried of it that names it so included", async () => {
    const committed: ForgetLedgerEntry = {
      ...read(asked("c-1", "e-1")),
      restriction: {
        type: PROCESSING_RESTRICTED_EVENT,
        payload: {
          personId: "c-1",
          ground: "legal-claims",
          categories: null,
          callsOff: ["e-0"],
          restrictions: [],
        },
      },
    };
    const carried = entryAgain(committed, {
      eventId: "again-1",
      forgottenAt: "2026-03-02T00:00:00.000Z",
    });
    for (const [inForce, former] of [
      [[asked("c-1", "e-1")], [committed]],
      [[committed], [asked("c-1", "e-1")]],
      [[carried], [asked("c-1", "e-1")]],
      [[asked("c-1", "e-1")], [carried]],
    ] as const) {
      const { intentions } = await setUp({
        ledger: holding(inForce).ledger,
        formers: opened(former),
      });
      expect(await intentions.asked("c-1")).toEqual([committed]);
    }
    // In one store too, beside the entry itself as an intention whose commit another store read.
    for (const entries of [
      [asked("c-1", "e-1"), carried],
      [carried, asked("c-1", "e-1")],
    ]) {
      const { intentions } = await setUp({ ledger: holding(entries).ledger });
      expect(await intentions.asked("c-1")).toEqual([committed]);
    }
  });

  it("reject with ForgetLedgerUnavailableError when a former store cannot be opened or read, and with ForgetLedgerEntryAheadError when one holds an entry of the person only newer code knows", async () => {
    const down = new Error("down");
    const unopened = await setUp({
      ledger: holding([asked("c-1", "e-1")]).ledger,
      formers: async () => ({ ledgers: [], failure: { error: down } }),
    });
    await expect(unopened.intentions.asked("c-1")).rejects.toEqual(
      new ForgetLedgerUnavailableError(down),
    );
    const unread = await setUp({
      ledger: null,
      formers: async () => ({
        ledgers: [
          { ledger: holding([]).ledger },
          {
            ledger: recordingLedger(
              async () => undefined,
              async () => {
                throw down;
              },
            ),
          },
        ],
        failure: null,
      }),
    });
    await expect(unread.intentions.asked("c-1")).rejects.toEqual(
      new ForgetLedgerUnavailableError(down),
    );
    const type = {
      ...asked("c-1", "e-2"),
      restriction: { type: "ProcessingRestrictionExtended", payload: {} },
    } as unknown as ForgetLedgerEntry;
    const ahead = await setUp({ ledger: null, formers: opened([], [type]) });
    await expect(ahead.intentions.asked("c-1")).rejects.toEqual(
      new ForgetLedgerEntryAheadError({
        eventId: "e-2",
        field: "restriction.type",
        type: "ProcessingRestrictionExtended",
      }),
    );
  });
});
