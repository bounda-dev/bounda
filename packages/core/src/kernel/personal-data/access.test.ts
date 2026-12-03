import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, NotFoundError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { OnPersonalDataAccessArgs } from "../../modules/audit.ts";
import { ATTRIBUTES, METRICS } from "../telemetry.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { createRecordingLogger } from "../test-support.ts";
import {
  accessLogOf,
  checked,
  createAccessLog,
  ledgerClearRecorder,
  ledgerPruneRecorder,
  PERSONAL_DATA_ACCESS_UNRECORDED,
  PERSONAL_DATA_ACCESSED,
  type RecordAccessArgs,
  recorded,
  recordedChange,
} from "./access.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

describe("createAccessLog", () => {
  it("hands the hook the record, the environment, the tenant and the logger, and waits for it", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const record = createAccessLog({
      hook: async (args) => {
        await Promise.resolve();
        received.push(args);
      },
      env: { KEY: "value" },
      tenant: DEFAULT_TENANT,
      logger: silentLogger,
      clock: createFixedClock(new Date("2026-03-01T10:00:00.000Z")),
    });
    await record({
      operation: "deadLetters.get",
      detail: { letter: "dl-1" },
      actor: undefined,
      persons: ["ana", "bo", "ana"],
      outcome: "failed",
      error: new NotFoundError("ana@example.com is not here"),
      unattributed: true,
    });
    await record({
      operation: "query",
      detail: { query: "getCustomer", readModel: "customers" },
      actor: "agent-7",
      persons: [],
      outcome: "ok",
      error: new Error("not named in an ok record"),
      restricted: { basis: "legal-claims", persons: ["bo", "bo"] },
    });
    await record({
      operation: "subscriberFailures.list",
      detail: { failures: 0 },
      actor: undefined,
      persons: [],
      outcome: "refused",
      error: "ana@example.com",
    });
    expect(received).toStrictEqual([
      {
        access: {
          operation: "deadLetters.get",
          actor: null,
          persons: ["ana", "bo"],
          personCount: 2,
          at: "2026-03-01T10:00:00.000Z",
          outcome: "failed",
          errorName: "NotFoundError",
          errorCode: "NOT_FOUND",
          restricted: null,
          detail: { letter: "dl-1" },
        },
        env: { KEY: "value" },
        tenant: DEFAULT_TENANT,
        logger: silentLogger,
      },
      {
        access: {
          operation: "query",
          actor: "agent-7",
          persons: [],
          personCount: 0,
          at: "2026-03-01T10:00:00.000Z",
          outcome: "ok",
          errorName: null,
          errorCode: null,
          restricted: { basis: "legal-claims", persons: ["bo"], personCount: 1 },
          unattributed: false,
          detail: { query: "getCustomer", readModel: "customers" },
        },
        env: { KEY: "value" },
        tenant: DEFAULT_TENANT,
        logger: silentLogger,
      },
      // What is thrown is named by its type, never quoted.
      {
        access: {
          operation: "subscriberFailures.list",
          actor: null,
          persons: [],
          personCount: 0,
          at: "2026-03-01T10:00:00.000Z",
          outcome: "refused",
          errorName: "string",
          errorCode: null,
          restricted: null,
          detail: { failures: 0 },
        },
        env: { KEY: "value" },
        tenant: DEFAULT_TENANT,
        logger: silentLogger,
      },
    ]);
  });
});

describe("createAccessLog's records of changes", () => {
  const change = {
    operation: "restrict",
    detail: { eventId: "e-1", ground: "legal-claims", categories: null },
    actor: "ops-1",
    persons: [],
    personCount: 1,
    error: undefined,
  } as const;

  it("logs at error the record of a change the hook fails to take, counts it, then rejects with the hook's error", async () => {
    const telemetry = installFakeTelemetry();
    expect(telemetry.registered).toBe(true);
    const { logger, entries } = createRecordingLogger("omit");
    const down = new NotFoundError("sink gone");
    const record = createAccessLog({
      hook: () => {
        throw down;
      },
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock: createFixedClock(new Date("2026-03-01T10:00:00.000Z")),
    });
    await expect(record({ ...change, outcome: "ok" })).rejects.toBe(down);
    await expect(record({ ...change, outcome: "failed", error: new Error("x") })).rejects.toBe(
      down,
    );
    // Neither a refused change, which changed nothing, nor a read.
    await expect(record({ ...change, outcome: "refused", detail: null })).rejects.toBe(down);
    await expect(
      record({
        operation: "recipientsOf",
        detail: null,
        actor: undefined,
        persons: ["ana"],
        outcome: "failed",
        error: undefined,
      }),
    ).rejects.toBe(down);
    expect(entries).toEqual([
      {
        level: "error",
        message: PERSONAL_DATA_ACCESS_UNRECORDED,
        fields: {
          access: {
            operation: "restrict",
            actor: "ops-1",
            persons: [],
            personCount: 1,
            at: "2026-03-01T10:00:00.000Z",
            outcome: "ok",
            errorName: null,
            errorCode: null,
            restricted: null,
            detail: change.detail,
          },
          // What the hook threw, named as the app's logger names an error, never quoted here.
          errorName: "NotFoundError",
          errorCode: "NOT_FOUND",
        },
      },
      expect.objectContaining({
        level: "error",
        message: PERSONAL_DATA_ACCESS_UNRECORDED,
        fields: {
          access: expect.objectContaining({ outcome: "failed", errorName: "Error" }),
          errorName: "NotFoundError",
          errorCode: "NOT_FOUND",
        },
      }),
    ]);
    // One count for each record logged, by its operation.
    expect(telemetry.counts).toEqual([
      {
        metric: METRICS.accessUnrecorded,
        value: 1,
        attributes: { [ATTRIBUTES.operation]: "restrict" },
      },
      {
        metric: METRICS.accessUnrecorded,
        value: 1,
        attributes: { [ATTRIBUTES.operation]: "restrict" },
      },
    ]);
    expect(telemetry.instruments).toContainEqual({
      metric: METRICS.accessUnrecorded,
      description: "Records of a change to personal data the access log's hook failed to take",
      unit: "{record}",
    });
  });

  it("logs nothing more without a hook than the record at info", async () => {
    const { logger, entries } = createRecordingLogger();
    const record = createAccessLog({
      hook: undefined,
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock: createFixedClock(),
    });
    await record({ ...change, outcome: "ok" });
    expect(entries.map(({ level }) => level)).toEqual(["info"]);
  });
});

describe("recordedChange", () => {
  it("records ok with what the call said it changed, and hands its result out", async () => {
    const outcomes: unknown[] = [];
    const result = await recordedChange(
      async (outcome, error, detail) => {
        outcomes.push(outcome, error, detail);
      },
      async (report: { changing: () => void; changed: (detail: string) => void }) => {
        report.changing();
        report.changed("e-1");
        return 42;
      },
    );
    expect(result).toBe(42);
    expect(outcomes).toEqual(["ok", undefined, "e-1"]);
  });

  it("records ok with nothing when the call said nothing it changed", async () => {
    const outcomes: unknown[] = [];
    await recordedChange(
      async (outcome, error, detail) => {
        outcomes.push(outcome, error, detail);
      },
      async () => undefined,
    );
    expect(outcomes).toEqual(["ok", undefined, null]);
  });

  it("records refused before it said it was changing, failed after, with no detail, and throws the error on", async () => {
    const outcomes: unknown[] = [];
    const invalid = new Error("invalid");
    const record = async (outcome: unknown, error: unknown, detail: unknown) => {
      outcomes.push(outcome, error, detail);
    };
    await expect(
      recordedChange(record, async () => {
        throw invalid;
      }),
    ).rejects.toBe(invalid);
    await expect(
      recordedChange(
        record,
        async (report: { changing: () => void; changed: (d: string) => void }) => {
          report.changing();
          report.changed("e-1");
          throw invalid;
        },
      ),
    ).rejects.toBe(invalid);
    expect(outcomes).toEqual(["refused", invalid, null, "failed", invalid, null]);
    const down = new Error("audit down");
    await expect(
      recordedChange(
        () => Promise.reject(down),
        async () => {
          throw invalid;
        },
      ),
    ).rejects.toBe(down);
    await expect(
      recordedChange(
        () => Promise.reject(down),
        async () => 1,
      ),
    ).rejects.toBe(down);
  });
});

describe("recorded", () => {
  it("records ok after what it runs resolves, and hands its result out", async () => {
    const outcomes: unknown[] = [];
    const result = await recorded(
      async (outcome, error) => {
        outcomes.push(outcome, error);
      },
      async () => {
        outcomes.push("ran");
        return 42;
      },
    );
    expect(result).toBe(42);
    expect(outcomes).toEqual(["ran", "ok", undefined]);
  });

  it("records failed before throwing the error on, and throws the record's own failure instead", async () => {
    const outcomes: unknown[] = [];
    const quoted = new Error("ana@example.com bounced");
    await expect(
      recorded(
        async (outcome, error) => {
          outcomes.push(outcome, error);
        },
        () => Promise.reject(quoted),
      ),
    ).rejects.toBe(quoted);
    expect(outcomes).toEqual(["failed", quoted]);
    const down = new Error("audit down");
    await expect(
      recorded(
        () => Promise.reject(down),
        () => Promise.reject(quoted),
      ),
    ).rejects.toBe(down);
    await expect(
      recorded(
        () => Promise.reject(down),
        async () => 42,
      ),
    ).rejects.toBe(down);
  });
});

describe("checked", () => {
  it("hands out what its check returns, recording nothing", async () => {
    const outcomes: unknown[] = [];
    const result = await checked(
      async (outcome, error) => {
        outcomes.push(outcome, error);
      },
      () => 42,
    );
    expect(result).toBe(42);
    expect(outcomes).toEqual([]);
  });

  it("records refused, with what its check threw, before throwing it on, and throws the record's own failure instead", async () => {
    const outcomes: unknown[] = [];
    const invalid = new Error("no person id");
    await expect(
      checked(
        async (outcome, error) => {
          outcomes.push(outcome, error);
        },
        () => Promise.reject(invalid),
      ),
    ).rejects.toBe(invalid);
    expect(outcomes).toEqual(["refused", invalid]);
    const down = new Error("audit down");
    await expect(
      checked(
        () => Promise.reject(down),
        () => Promise.reject(invalid),
      ),
    ).rejects.toBe(down);
  });
});

describe("the records of what goes without a person asking", () => {
  const failingLog = () => {
    const { logger, entries } = createRecordingLogger("omit");
    const down = new Error("sink gone");
    const record = createAccessLog({
      hook: () => {
        throw down;
      },
      env: {},
      tenant: DEFAULT_TENANT,
      logger,
      clock: createFixedClock(new Date("2026-03-01T10:00:00.000Z")),
    });
    return { record, entries, down };
  };

  it("logs at error each one the hook fails to take, as a change it is", async () => {
    const { record, entries, down } = failingLog();
    const changes = [
      [
        "pruneForgetLedger",
        { before: "2026-02-01T00:00:00.000Z", entries: 2, named: true, former: false },
      ],
      ["purgeDeadLetters", { letters: 2 }],
      ["purgeSubscriberFailures", { failures: 2 }],
      ["retireTenantKeys", { versions: 1, files: 0 }],
      ["reseal", { personKeys: 2, databaseKeys: 0 }],
      ["clearForgetLedger", { namedBy: "acme", former: true }],
    ] as const;
    for (const [operation, detail] of changes) {
      await expect(
        record({
          operation,
          detail,
          actor: undefined,
          persons: [],
          personCount: 0,
          outcome: "ok",
          error: undefined,
        } as RecordAccessArgs<typeof operation>),
      ).rejects.toBe(down);
    }
    expect(
      entries.map(({ message, fields }) => [
        message,
        (fields as { access: { operation: string } }).access.operation,
      ]),
    ).toEqual(changes.map(([operation]) => [PERSONAL_DATA_ACCESS_UNRECORDED, operation]));
  });

  it("records the runtime's prune of the forget ledger once it removed an entry, or rejected, and never rejects", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const recordAccess = createAccessLog({
      hook: (args) => {
        received.push(args);
      },
      env: {},
      tenant: DEFAULT_TENANT,
      logger: silentLogger,
      clock: createFixedClock(new Date("2026-03-01T10:00:00.000Z")),
    });
    const recordPrune = ledgerPruneRecorder(recordAccess);
    const before = "2026-02-01T00:00:00.000Z";
    await recordPrune({ outcome: "ok", error: undefined, before, entries: 0 });
    expect(received).toEqual([]);
    await recordPrune({ outcome: "ok", error: undefined, before, entries: 3 });
    const down = new Error("given up on");
    await recordPrune({ outcome: "failed", error: down, before, entries: 0 });
    expect(received.map(({ access }) => access)).toEqual([
      expect.objectContaining({
        operation: "pruneForgetLedger",
        actor: null,
        persons: [],
        personCount: 0,
        outcome: "ok",
        detail: { before, entries: 3, named: true, former: false },
      }),
      expect.objectContaining({
        operation: "pruneForgetLedger",
        outcome: "failed",
        errorName: "Error",
        detail: null,
      }),
    ]);
    const { record } = failingLog();
    await expect(
      ledgerPruneRecorder(record)({ outcome: "ok", error: undefined, before, entries: 1 }),
    ).resolves.toBeUndefined();
    await expect(
      ledgerPruneRecorder(undefined)({ outcome: "ok", error: undefined, before, entries: 1 }),
    ).resolves.toBeUndefined();
  });

  it("records the runtime's clear of a forgotten tenant's ledger store, its store named once cleared, and never rejects", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const recordAccess = createAccessLog({
      hook: (args) => {
        received.push(args);
      },
      env: {},
      tenant: DEFAULT_TENANT,
      logger: silentLogger,
      clock: createFixedClock(new Date("2026-03-01T10:00:00.000Z")),
    });
    const recordClear = ledgerClearRecorder(recordAccess);
    await recordClear({ outcome: "ok", error: undefined, namedBy: "globex", former: true });
    await recordClear({
      outcome: "failed",
      error: new Error("store down"),
      namedBy: "globex",
      former: false,
    });
    expect(received.map(({ access }) => access)).toEqual([
      expect.objectContaining({
        operation: "clearForgetLedger",
        actor: null,
        persons: [],
        personCount: 0,
        outcome: "ok",
        detail: { namedBy: "globex", former: true },
      }),
      expect.objectContaining({
        operation: "clearForgetLedger",
        outcome: "failed",
        errorName: "Error",
        detail: null,
      }),
    ]);
    const { record } = failingLog();
    const cleared = { outcome: "ok", error: undefined, namedBy: "acme", former: false } as const;
    await expect(ledgerClearRecorder(record)(cleared)).resolves.toBeUndefined();
    await expect(ledgerClearRecorder(undefined)(cleared)).resolves.toBeUndefined();
  });

  it("sends the records of work with no app to the registry's bounda.audit.ts, or the logger without it, and refuses one without the hook", async () => {
    const received: OnPersonalDataAccessArgs[] = [];
    const audit = {
      onPersonalDataAccess: (args: OnPersonalDataAccessArgs) => {
        received.push(args);
      },
      onHostRejection: () => undefined,
    };
    const change = {
      operation: "purgeDeadLetters",
      detail: { letters: 1 },
      actor: undefined,
      persons: [],
      personCount: 0,
      outcome: "ok",
      error: undefined,
    } as const;
    await accessLogOf({ registry: { audit }, logger: silentLogger })({ ENV: "1" }, "acme")(change);
    expect(received).toEqual([
      expect.objectContaining({ env: { ENV: "1" }, tenant: "acme", access: expect.any(Object) }),
    ]);
    const { logger, entries } = createRecordingLogger();
    await accessLogOf({ registry: undefined, logger })({}, "acme")(change);
    await accessLogOf({ registry: {}, logger })({}, "acme")(change);
    expect(entries.map(({ level, message }) => [level, message])).toEqual([
      ["info", PERSONAL_DATA_ACCESSED],
      ["info", PERSONAL_DATA_ACCESSED],
    ]);
    expect(() =>
      accessLogOf({
        registry: { audit: { onHostRejection: () => undefined } as never },
        logger: silentLogger,
      }),
    ).toThrow(
      new ConfigurationError(
        "bounda.audit.ts does not export onPersonalDataAccess, the function the access log goes to",
      ),
    );
  });
});
