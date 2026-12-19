import { describe, expect, it } from "vitest";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { disclosureEntryId } from "../shared/idempotency-key.ts";
import { createRecordingLogger, unrecordedCategories } from "../test-support.ts";
import { appliedEntryOf, createApplicationRecords, entryAgain } from "./applied-record.ts";
import { boundForgetLedger } from "./forget-ledger.ts";
import { type AskedRestriction, createForgetIntentions } from "./intention.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");
const LOST = "2026-01-01T00:00:00.000Z";

const forgetting: ForgetLedgerEntry = {
  personId: "c-1",
  categories: ["contact"],
  eventId: "e-1",
  forgottenAt: LOST,
  reason: "requested",
  fingerprints: ["k-1"],
};

const DISCLOSURE: LedgerDisclosure = {
  port: "customer.mailer",
  implementation: "acme-mail",
  recipient: "Acme Mail",
  laws: { gdpr: { kind: "processor", transfer: null } },
  country: "DE",
  category: "contact",
};

const setUp = (refuse: (entries: readonly ForgetLedgerEntry[]) => boolean = () => false) => {
  const appended: ForgetLedgerEntry[] = [];
  const calls = { append: 0 };
  const ledger = boundForgetLedger({
    ledger: {
      append: async (entries) => {
        calls.append += 1;
        if (refuse(entries)) throw new Error("the ledger is down");
        appended.push(...entries);
      },
      read: async () => [],
      readLanded: async () => [],
      readMark: async () => [],
      raiseMark: async () => undefined,
      clear: async () => true,
      fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
    },
    timeoutMs: 1_000,
    clock: createFixedClock(NOW),
  });
  const ids = createSequentialIdGenerator({ prefix: "r" });
  const clock = createFixedClock(NOW);
  const { logger, entries: logs } = createRecordingLogger();
  const intentions = createForgetIntentions({
    categories: unrecordedCategories,
    ledger: ledger,
    ids,
    clock,
    logger,
    reached: async () => ({ position: 7, generation: 2 }),
  });
  const records = createApplicationRecords({ intentions, ledger, ids, clock, logger });
  return { appended, records, logs, calls };
};

describe("the entry a record of a hand application applied", () => {
  it("is that entry, under its id and time, with the record's other fields", () => {
    expect(
      appliedEntryOf({
        ...forgetting,
        eventId: "r-1",
        forgottenAt: NOW.toISOString(),
        committed: false,
        reached: { position: 7, generation: 2 },
        appliedAgain: { eventId: "e-1", forgottenAt: LOST },
      }),
    ).toStrictEqual({ ...forgetting, committed: false, reached: { position: 7, generation: 2 } });
  });

  it("is that entry committed when the record names it read committed, though the record is an intention", () => {
    const record: ForgetLedgerEntry = {
      ...forgetting,
      eventId: "r-1",
      forgottenAt: NOW.toISOString(),
      committed: false,
      reached: { position: 7, generation: 2 },
      appliedAgain: { eventId: "e-1", forgottenAt: LOST, committed: true },
    };
    expect(appliedEntryOf(record)).toStrictEqual({
      ...forgetting,
      reached: { position: 7, generation: 2 },
    });
    const { committed: _, ...committedRecord } = record;
    expect(appliedEntryOf(committedRecord)).toStrictEqual(appliedEntryOf(record));
  });

  it("is the entry itself for any other", () => {
    expect(appliedEntryOf(forgetting)).toBe(forgetting);
  });
});

describe("an entry made again under another id and time", () => {
  const at = { eventId: "r-1", forgottenAt: NOW.toISOString() };

  it("names the entry it stands for, read committed only when the ledger read it so", () => {
    expect(entryAgain(forgetting, at)).toStrictEqual({
      ...forgetting,
      ...at,
      appliedAgain: { eventId: "e-1", forgottenAt: LOST, committed: true },
    });
    expect(
      entryAgain({ ...forgetting, committed: false, reached: { position: 7, generation: 2 } }, at),
    ).toStrictEqual({ ...forgetting, ...at, appliedAgain: { eventId: "e-1", forgottenAt: LOST } });
  });

  it("names, made again from one made again, the entry that one stands for, with whether the ledger read that entry committed, whatever that one's own commit", () => {
    const again = (own: boolean, committed?: true): ForgetLedgerEntry => ({
      ...forgetting,
      eventId: "r-0",
      forgottenAt: "2026-02-01T00:00:00.000Z",
      ...(own ? {} : { committed: false }),
      appliedAgain: { eventId: "e-1", forgottenAt: LOST, ...(committed ? { committed } : {}) },
    });
    for (const own of [false, true]) {
      expect(entryAgain(again(own, true), at).appliedAgain).toStrictEqual({
        eventId: "e-1",
        forgottenAt: LOST,
        committed: true,
      });
      // As the record of an intention applied by hand, committed once its application was.
      expect(entryAgain(again(own), at).appliedAgain).toStrictEqual({
        eventId: "e-1",
        forgottenAt: LOST,
      });
    }
  });
});

describe("the records of hand applications", () => {
  it("record, before the application, an intention made now naming the entry, where the database stands, and mark it committed once applied", async () => {
    const { appended, records } = setUp();
    await records.intentions.record({
      ...forgetting,
      committed: false,
      reached: { position: 99, generation: 9 },
    });
    const record = {
      ...forgetting,
      eventId: "r-1",
      forgottenAt: NOW.toISOString(),
      appliedAgain: { eventId: "e-1", forgottenAt: LOST },
    };
    expect(appended).toStrictEqual([
      { ...record, committed: false, reached: { position: 7, generation: 2 } },
    ]);
    await records.settle(true);
    expect(appended.slice(1)).toStrictEqual([record]);
    // Settled once: nothing more.
    await records.settle(true);
    expect(appended).toHaveLength(2);
  });

  it("name the entry a record applied, not the record, when a record is applied again", async () => {
    const { appended, records } = setUp();
    await records.intentions.record({
      ...forgetting,
      eventId: "r-0",
      forgottenAt: "2026-02-01T00:00:00.000Z",
      appliedAgain: { eventId: "e-1", forgottenAt: LOST, committed: true },
    });
    expect(appended[0]?.appliedAgain).toStrictEqual({
      eventId: "e-1",
      forgottenAt: LOST,
      committed: true,
    });
    expect(appended[0]?.eventId).toBe("r-1");
  });

  it("leave an intention what applied nothing", async () => {
    const { appended, records } = setUp();
    await records.intentions.record(forgetting);
    await records.settle(false);
    await records.settle(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.committed).toBe(false);
  });

  it("record a disclosure under the id what tells it apart gives it, an intention it stays", async () => {
    const { appended, records } = setUp();
    await records.intentions.disclose([{ person: "c-1", ...DISCLOSURE }], LOST);
    await records.settle(true);
    expect(appended).toStrictEqual([
      {
        personId: "c-1",
        categories: null,
        eventId: "r-1",
        forgottenAt: NOW.toISOString(),
        reason: "requested",
        disclosure: DISCLOSURE,
        appliedAgain: {
          eventId: disclosureEntryId({ person: "c-1", ...DISCLOSURE }),
          forgottenAt: LOST,
        },
        committed: false,
        reached: { position: 7, generation: 2 },
      },
    ]);
  });

  it("refuse what the ledger does not record, before anything is applied", async () => {
    const { appended, records } = setUp(() => true);
    const refused = records.intentions.record(forgetting);
    await expect(refused).rejects.toBeInstanceOf(ForgetLedgerUnavailableError);
    await expect(refused).rejects.toMatchObject({
      message: expect.stringContaining("applied again by hand"),
      cause: expect.objectContaining({ message: "the ledger is down" }),
    });
    // What it intends of its own, as a bare id is forgotten again by hand, alike.
    await expect(
      records.intentions.intend({
        personId: "c-1",
        reason: "requested",
        scope: { kind: "whole" },
        keys: { list: async () => [], predecessors: async () => [] },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("applied again by hand") });
    await records.settle(true);
    expect(appended).toEqual([]);
  });

  it("pass on as it is any other refusal, as a fence's", async () => {
    const fence = new Error("the tenant is forgotten");
    const refusing = {
      intend: async () => {
        throw fence;
      },
      record: async () => {
        throw fence;
      },
      asked: async () => [],
      disclose: async () => undefined,
      placing: () => undefined,
    };
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const records = createApplicationRecords({
      intentions: refusing,
      ledger: null,
      ids,
      clock,
      logger: createRecordingLogger().logger,
    });
    await expect(records.intentions.record(forgetting)).rejects.toBe(fence);
    await expect(
      records.intentions.intend({
        personId: "c-1",
        reason: "requested",
        scope: { kind: "whole" },
        keys: { list: async () => [], predecessors: async () => [] },
      }),
    ).rejects.toBe(fence);
  });

  it("read the restrictions asked of a person as the intentions do", async () => {
    const restriction = { personId: "c-1", eventId: "e-1" } as AskedRestriction;
    const read: string[] = [];
    const records = createApplicationRecords({
      intentions: {
        intend: async () => {
          throw new Error("nothing is intended");
        },
        record: async () => undefined,
        asked: async (personId) => {
          read.push(personId);
          return [restriction];
        },
        disclose: async () => undefined,
        placing: () => undefined,
      },
      ledger: null,
      ids: createSequentialIdGenerator(),
      clock: createFixedClock(NOW),
      logger: createRecordingLogger().logger,
    });
    expect(await records.intentions.asked("c-1")).toEqual([restriction]);
    expect(read).toEqual(["c-1"]);
  });

  it("keep an intention, and say so, the record whose committed copy the ledger does not take", async () => {
    const { appended, records, logs } = setUp((entries) =>
      entries.some(({ committed }) => committed !== false),
    );
    await records.intentions.record(forgetting);
    await expect(records.settle(true)).resolves.toBeUndefined();
    expect(appended).toHaveLength(1);
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message:
          "forget ledger did not take the record of what was applied again committed; it stays an intention",
        fields: expect.objectContaining({ errorMessage: "the ledger is down" }),
      }),
    );
  });

  it("intend a forgetting of their own as the intentions do, not as a record", async () => {
    const { appended, records, calls } = setUp();
    await records.intentions.intend({
      personId: "c-1",
      reason: "requested",
      scope: { kind: "whole" },
      keys: { list: async () => [], predecessors: async () => [] },
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.appliedAgain).toBeUndefined();
    await records.settle(true);
    // Nothing recorded: nothing appended, not even an empty list.
    expect(calls.append).toBe(1);
  });

  it("record nothing without a ledger, and settle nothing", async () => {
    const ids = createSequentialIdGenerator();
    const clock = createFixedClock(NOW);
    const { logger, entries: logs } = createRecordingLogger();
    const records = createApplicationRecords({
      intentions: createForgetIntentions({
        ledger: null,
        categories: unrecordedCategories,
        ids,
        clock,
        logger,
      }),
      ledger: null,
      ids,
      clock,
      logger,
    });
    await records.intentions.record(forgetting);
    await expect(records.settle(true)).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });
});
