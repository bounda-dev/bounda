import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerDisclosure,
  LedgerRestriction,
} from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ForgetLedgerEntryAheadError, ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import {
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  type ProcessingRestrictionLiftedPayload,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { disclosureEntryId } from "../shared/idempotency-key.ts";
import { createRecordingLogger, landedRowFor } from "../test-support.ts";
import { PERSONAL_DATA_ACCESSED } from "./access.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "./forget-ledger.ts";
import { FORGET_LEDGER_GRACE_MS } from "./reconciliation.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const DAY = 24 * 60 * 60_000;

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ name: personal(z.string()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { name: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ name: command.payload.name })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

let starts = 0;

const start = async (
  storage: Adapter,
  ledger: ForgetLedgerSource | null,
  logger: Logger = silentLogger,
  now: Date = START,
  formerForgetLedgers: readonly ForgetLedgerSource[] = [],
) => {
  starts += 1;
  const app = await createApp({
    registry,
    config: {
      storage,
      runtime: {
        personalData: {
          ...(ledger === null ? {} : { forgetLedger: { store: ledger } }),
          ...(formerForgetLedgers.length === 0 ? {} : { formerForgetLedgers }),
        },
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(now),
    logger,
  });
  stops.push(() => app.stop());
  const register = async (...customerIds: readonly string[]): Promise<void> => {
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string; name: string }) => Promise<unknown>
    >;
    for (const customerId of customerIds) {
      await commands.registerCustomer?.({ customerId, name: `name of ${customerId}` });
    }
    await app.runUntilIdle();
  };
  const eventOf = async (id: string) =>
    (await app.events.read({ limit: 1000 })).find((event) => event.id === id);
  return { app, register, eventOf };
};

// What refuses an application by hand.
const BY_HAND =
  "The forget ledger could not be reconciled first, or did not take the record of what is applied again by hand, which is applied only once recorded: nothing more was applied, what was applied before is held, try again";

// Old enough for a reconciliation to commit it again, and far before what it reads again.
const LOST = new Date(START.getTime() - DAY);

const forgetting = (personId: string, eventId: string, at = LOST): ForgetLedgerEntry => ({
  personId,
  categories: null,
  eventId,
  forgottenAt: at.toISOString(),
  reason: "requested",
});

const restricting = (personId: string, eventId: string, at = LOST): ForgetLedgerEntry => ({
  ...forgetting(personId, eventId, at),
  restriction: {
    type: PROCESSING_RESTRICTED_EVENT,
    payload: {
      personId,
      ground: "accuracy-contested",
      categories: null,
      callsOff: [],
      restrictions: [{ ground: "accuracy-contested", categories: null, since: at.toISOString() }],
    },
  },
});

// Its transfer as it was kept, not as the lists would derive it now: applied again, it stays so.
const DISCLOSURE: LedgerDisclosure = {
  port: "customer.mailer",
  implementation: "acme-mail",
  recipient: "Acme Mail",
  kind: "processor",
  country: "DE",
  transfer: {
    safeguard: "standard-contractual-clauses",
    article: "46(2)(c)",
    regime: "CH",
    partialAdequacy: null,
  },
  category: "default",
};

const disclosing = (personId: string, at = LOST): ForgetLedgerEntry => ({
  ...forgetting(personId, `disclosure-${personId}`, at),
  disclosure: DISCLOSURE,
  committed: false,
});

const ledgerOf = (adapter: Adapter): Promise<ForgetLedger> =>
  adapter.createForgetLedger({ tenant: DEFAULT_TENANT });

const disclosuresOf = async (storage: Adapter, personId: string) => {
  const opened = await storage.createStorage();
  try {
    return await opened.recipients.disclosures(personId);
  } finally {
    await opened.close();
  }
};

describe("applying a forget ledger's entries again by hand", () => {
  it("applies each kind as the reconciliation does, under its own id and time, records its application in the ledger first, and names who did it", async () => {
    const storage = memory();
    const ledger = memory();
    const { app, register, eventOf } = await start(storage, ledger);
    await register("c-1", "c-2", "c-3");
    const registered = (await app.events.read({ limit: 100 })).find(
      (event) => event.aggregateId === "c-3",
    );
    if (registered === undefined) throw new Error("c-3 is registered");
    const redacting: ForgetLedgerEntry = {
      ...forgetting("c-3", "e-redact"),
      redaction: {
        events: [
          {
            id: registered.id,
            aggregateType: "customer",
            aggregateId: "c-3",
            type: "CustomerRegistered",
            fields: ["name"],
          },
        ],
      },
    };
    const entries: readonly ForgetLedgerEntry[] = [
      forgetting("c-1", "e-forget"),
      // Written as an intention where another database stood.
      {
        ...restricting("c-2", "e-restrict"),
        committed: false,
        reached: { position: 99, generation: 9 },
      },
      redacting,
      disclosing("c-2"),
    ];

    expect(await app.applyAgain(entries, { actor: "ops-ana" })).toEqual([
      { personId: "c-1", eventId: "e-forget", kind: "forgetting", outcome: "applied" },
      { personId: "c-2", eventId: "e-restrict", kind: "restriction", outcome: "applied" },
      { personId: "c-3", eventId: "e-redact", kind: "redaction", outcome: "applied" },
      { personId: "c-2", eventId: "disclosure-c-2", kind: "disclosure", outcome: "applied" },
    ]);
    for (const [id, type] of [
      ["e-forget", "PersonalDataForgotten"],
      ["e-restrict", "ProcessingRestricted"],
      ["e-redact", "PersonalDataRedacted"],
    ] as const) {
      expect(await eventOf(id)).toMatchObject({
        type,
        timestamp: LOST.toISOString(),
        metadata: { actor: "ops-ana" },
      });
    }
    expect((await app.exportPersonalData("c-3")).events[0]?.data).toEqual({ name: null });
    expect(await disclosuresOf(storage, "c-2")).toEqual([
      expect.objectContaining({
        ...{ person: "c-2", ...DISCLOSURE },
        firstAt: LOST.toISOString(),
      }),
    ]);
    // Each application recorded in the ledger the configuration names, now, under an id of its
    // own, naming the entry it applied: committed, but the disclosure's, which stays an intention.
    const records = (await (await ledgerOf(ledger)).read({ limit: 20 })).filter(
      ({ appliedAgain }) => appliedAgain !== undefined,
    );
    expect(records).toHaveLength(4);
    expect(records).toEqual(
      expect.arrayContaining(
        (
          [
            // Each with whether the ledger read it committed, which its record names.
            [{ ...forgetting("c-1", "e-forget"), committed: undefined }, true],
            [restricting("c-2", "e-restrict"), false],
            [redacting, true],
            // Named by the id what tells the disclosure apart gives it.
            [
              {
                ...disclosing("c-2"),
                eventId: disclosureEntryId({ person: "c-2", ...DISCLOSURE }),
                committed: false,
              },
              false,
            ],
          ] as const
        ).map(([{ eventId, forgottenAt, committed, ...applied }, read]) =>
          expect.objectContaining({
            ...applied,
            eventId: expect.not.stringMatching(eventId),
            forgottenAt: START.toISOString(),
            appliedAgain: { eventId, forgottenAt, ...(read ? { committed: true } : {}) },
            ...(committed === false ? { committed } : {}),
          }),
        ),
      ),
    );
    expect(records.filter(({ committed }) => committed === false)).toHaveLength(1);
    // Where the database stood when the restriction was applied, after the rest as one known as it
    // was asked is, not where its entry was written.
    const restricted = records.find(({ appliedAgain }) => appliedAgain?.eventId === "e-restrict");
    expect(restricted?.reached).not.toEqual({ position: 99, generation: 9 });
    expect(restricted?.reached).toEqual({ generation: 1, position: 5 });
    // Naming who its event names: whoever applied it, for an entry that names nobody.
    expect(records.map(({ actor }) => actor)).toEqual(
      records.map(({ disclosure }) => (disclosure === undefined ? "ops-ana" : undefined)),
    );

    // Run again, it applies nothing more.
    expect(await app.applyAgain(entries)).toEqual([
      { personId: "c-1", eventId: "e-forget", kind: "forgetting", outcome: "held" },
      { personId: "c-2", eventId: "e-restrict", kind: "restriction", outcome: "held" },
      { personId: "c-3", eventId: "e-redact", kind: "redaction", outcome: "held" },
      { personId: "c-2", eventId: "disclosure-c-2", kind: "disclosure", outcome: "held" },
    ]);
  });

  it("names on what it commits, and in its record, who asked for it as its entry names them, over whoever applies it", async () => {
    const storage = memory();
    const ledger = memory();
    const { app, register, eventOf } = await start(storage, ledger);
    await register("c-1", "c-2", "c-3");
    const registered = (await app.events.read({ limit: 100 })).find(
      (event) => event.aggregateId === "c-3",
    );
    if (registered === undefined) throw new Error("c-3 is registered");
    const asked: readonly ForgetLedgerEntry[] = [
      { ...forgetting("c-1", "e-forget"), actor: "officer-1", committed: false },
      { ...restricting("c-2", "e-restrict"), actor: "officer-2", committed: false },
      {
        ...forgetting("c-3", "e-redact"),
        redaction: {
          events: [
            {
              id: registered.id,
              aggregateType: "customer",
              aggregateId: "c-3",
              type: "CustomerRegistered",
              fields: ["name"],
            },
          ],
        },
        actor: "officer-3",
        committed: false,
      },
    ];
    expect(
      (await app.applyAgain(asked, { actor: "ops-ana" })).map(({ outcome }) => outcome),
    ).toEqual(["applied", "applied", "applied"]);
    const records = (await (await ledgerOf(ledger)).read({ limit: 20 })).filter(
      ({ appliedAgain }) => appliedAgain !== undefined,
    );
    for (const [id, actor] of [
      ["e-forget", "officer-1"],
      ["e-restrict", "officer-2"],
      ["e-redact", "officer-3"],
    ] as const) {
      expect(await eventOf(id)).toMatchObject({ metadata: { actor } });
      expect(records.find(({ appliedAgain }) => appliedAgain?.eventId === id)?.actor).toBe(actor);
    }
  });

  it("names on a forgetting forgetAgain commits who asked for it as its line names them, over whoever applies it", async () => {
    const { app, register, eventOf } = await start(memory(), memory());
    await register("c-1", "c-2");
    expect(
      await app.forgetAgain(
        [{ ...forgetting("c-1", "e-1"), actor: "officer-1" }, forgetting("c-2", "e-2")],
        { actor: "ops-ana" },
      ),
    ).toEqual(["c-1", "c-2"]);
    expect((await eventOf("e-1"))?.metadata.actor).toBe("officer-1");
    expect((await eventOf("e-2"))?.metadata.actor).toBe("ops-ana");
    await expect(
      app.forgetAgain([{ ...forgetting("c-1", "e-3"), actor: "" }]),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("names in its record an entry the ledger read as an intention, whatever it records, as never read committed", async () => {
    const storage = memory();
    const ledger = memory();
    const { app, register } = await start(storage, ledger);
    await register("c-1", "c-3");
    const registered = (await app.events.read({ limit: 100 })).find(
      (event) => event.aggregateId === "c-3",
    );
    if (registered === undefined) throw new Error("c-3 is registered");
    const entries: readonly ForgetLedgerEntry[] = [
      { ...forgetting("c-1", "e-forget"), committed: false },
      {
        ...forgetting("c-3", "e-redact"),
        committed: false,
        redaction: {
          events: [
            {
              id: registered.id,
              aggregateType: "customer",
              aggregateId: "c-3",
              type: "CustomerRegistered",
              fields: ["name"],
            },
          ],
        },
      },
    ];
    expect((await app.applyAgain(entries)).map(({ outcome }) => outcome)).toEqual([
      "applied",
      "applied",
    ]);
    const named = (await (await ledgerOf(ledger)).read({ limit: 20 }))
      .flatMap(({ appliedAgain }) => (appliedAgain === undefined ? [] : [appliedAgain]))
      .sort((a, b) => a.eventId.localeCompare(b.eventId));
    expect(named).toStrictEqual([
      { eventId: "e-forget", forgottenAt: LOST.toISOString() },
      { eventId: "e-redact", forgottenAt: LOST.toISOString() },
    ]);
  });

  it("records each in the ledger before it applies it, as a ledger that refuses every committed copy shows", async () => {
    const storage = memory();
    const kept = memory();
    // Takes intentions alone, as a ledger that went down between an intention and its commit.
    const intentionsOnly = defineForgetLedger(async ({ tenant }) => {
      const ledger = await kept.createForgetLedger({ tenant });
      return {
        ...ledger,
        append: async (entries) => {
          if (entries.some(({ committed }) => committed !== false)) {
            throw new Error("the ledger takes no committed copy now");
          }
          await ledger.append(entries);
        },
      };
    });
    const { app, register } = await start(storage, intentionsOnly);
    await register("c-1", "c-2");
    const entries = [forgetting("c-1", "e-forget"), restricting("c-2", "e-restrict")];
    expect((await app.applyAgain(entries)).map(({ outcome }) => outcome)).toEqual([
      "applied",
      "applied",
    ]);
    await app.runUntilIdle();
    expect(
      (await (await ledgerOf(kept)).read({ limit: 10 })).map(
        ({ eventId, committed, appliedAgain }) => ({ eventId, committed, appliedAgain }),
      ),
    ).toEqual(
      expect.arrayContaining(
        ["e-forget", "e-restrict"].map((eventId) => ({
          eventId: expect.any(String),
          committed: false,
          appliedAgain: { eventId, forgottenAt: LOST.toISOString(), committed: true },
        })),
      ),
    );
  });

  it("applies nothing the ledger does not record, and applies what is before it", async () => {
    const storage = memory();
    const kept = memory();
    let refusing = false;
    const flaky = defineForgetLedger(async ({ tenant }) => {
      const ledger = await kept.createForgetLedger({ tenant });
      return {
        ...ledger,
        append: async (entries) => {
          if (refusing) throw new Error("the ledger is down");
          await ledger.append(entries);
        },
      };
    });
    const { app, register, eventOf } = await start(storage, flaky);
    await register("c-1", "c-2");
    refusing = true;
    await expect(
      app.applyAgain([forgetting("c-1", "e-forget"), forgetting("c-2", "e-other")]),
    ).rejects.toMatchObject({
      name: "ForgetLedgerUnavailableError",
      message: BY_HAND,
    });
    expect(await eventOf("e-forget")).toBeUndefined();
    expect(await eventOf("e-other")).toBeUndefined();
    await expect(app.forgetAgain([forgetting("c-1", "e-forget")])).rejects.toMatchObject({
      name: "ForgetLedgerUnavailableError",
      message: BY_HAND,
    });
    expect(await eventOf("e-forget")).toBeUndefined();
    refusing = false;
    expect(await app.forgetAgain([forgetting("c-1", "e-forget")])).toEqual(["c-1"]);
    expect(
      (await (await ledgerOf(kept)).read({ limit: 10 })).filter(
        ({ appliedAgain }) => appliedAgain?.eventId === "e-forget",
      ),
    ).toEqual([expect.objectContaining({ forgottenAt: START.toISOString(), personId: "c-1" })]);
  });

  it("keeps committed what it applied though the ledger refuses the committed record, which stays an intention", async () => {
    const storage = memory();
    const kept = memory();
    let committing = true;
    const intentionsLater = defineForgetLedger(async ({ tenant }) => {
      const ledger = await kept.createForgetLedger({ tenant });
      return {
        ...ledger,
        append: async (entries) => {
          if (!committing && entries.some(({ committed }) => committed !== false)) {
            throw new Error("the ledger takes no committed copy now");
          }
          await ledger.append(entries);
        },
      };
    });
    const { app, register, eventOf } = await start(storage, intentionsLater);
    await register("c-1");
    committing = false;
    expect(await app.applyAgain([forgetting("c-1", "e-forget")])).toEqual([
      { personId: "c-1", eventId: "e-forget", kind: "forgetting", outcome: "applied" },
    ]);
    expect(await eventOf("e-forget")).toMatchObject({ type: "PersonalDataForgotten" });
    expect(
      (await (await ledgerOf(kept)).read({ limit: 10 })).filter(
        ({ appliedAgain }) => appliedAgain !== undefined,
      ),
    ).toEqual([expect.objectContaining({ committed: false })]);
  });

  it("applies them without a forget ledger too", async () => {
    const { app, register, eventOf } = await start(memory(), null);
    await register("c-1");
    expect(await app.applyAgain([forgetting("c-1", "e-forget")])).toEqual([
      { personId: "c-1", eventId: "e-forget", kind: "forgetting", outcome: "applied" },
    ]);
    expect(await eventOf("e-forget")).toMatchObject({ timestamp: LOST.toISOString() });
  });

  it("leaves to the reconciliation an entry a record of its application names where it reads, though too young for it to apply yet", async () => {
    const storage = memory();
    const ledger = memory();
    const { app, register } = await start(storage, ledger);
    await register("c-1");
    const lost = forgetting("c-1", "e-forget");
    await (await ledgerOf(ledger)).append([
      {
        ...lost,
        eventId: "r-forget",
        forgottenAt: START.toISOString(),
        committed: false,
        appliedAgain: { eventId: lost.eventId, forgottenAt: lost.forgottenAt },
      },
    ]);
    expect(await app.applyAgain([lost])).toEqual([
      { personId: "c-1", eventId: "e-forget", kind: "forgetting", outcome: "reconciled" },
    ]);
  });

  it("reconciles first, which applies what the ledger holds where it reads, and leaves it an intention too young to apply yet", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const ledger = await ledgerOf(ledgerAdapter);
    // Read by the reconciliation at start, which moves the cursor to it.
    const read = new Date(START.getTime() - FORGET_LEDGER_GRACE_MS - 60_000);
    await ledger.append([forgetting("c-0", "e-read", read)]);
    const { logger, entries: logged } = createRecordingLogger();
    const { app, register, eventOf } = await start(storage, ledgerAdapter, logger);
    await register("c-1", "c-2", "c-3");
    const recent = forgetting("c-1", "e-recent", read);
    const young = { ...forgetting("c-3", "e-young", START), committed: false as const };
    const before = forgetting("c-2", "e-before");
    // Landed before the database's cursor, as a copy restored after its reconciliation read it.
    await ledger.append([before]);
    const landed = (await ledger.readLanded?.({ limit: 10 }))?.at(-1)?.landed ?? 0;
    await (await storage.createStorage()).checkpointStore.set(
      await landedRowFor(ledger),
      landed + 1,
    );
    await ledger.append([recent, young]);
    expect((await app.applyAgain([recent, young, before])).map(({ outcome }) => outcome)).toEqual([
      "held",
      "reconciled",
      "applied",
    ]);
    // Applied by the reconciliation, with no record of a hand application.
    expect(await eventOf("e-recent")).toMatchObject({
      metadata: expect.not.objectContaining({ actor: expect.anything() }),
    });
    expect(
      (await ledger.read({ limit: 20 })).filter(
        ({ appliedAgain }) => appliedAgain?.eventId === "e-recent",
      ),
    ).toEqual([]);
    // Each recorded as its own: the reconciliation's of what it applied, then the call's.
    expect(
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields),
    ).toEqual([
      expect.objectContaining({
        operation: "reconciliation",
        personCount: 1,
        detail: expect.objectContaining({ forgettings: 1 }),
      }),
      expect.objectContaining({
        operation: "applyAgain",
        personCount: 1,
        outcome: "ok",
        detail: expect.objectContaining({ entries: 3, forgettings: 1, held: 1, reconciled: 1 }),
      }),
    ]);
  });

  it("refuses an entry without a person's id before it reconciles or applies anything", async () => {
    const { app } = await start(memory(), memory());
    await expect(
      app.applyAgain([forgetting("c-1", "e-1"), forgetting("", "e-2")]),
    ).rejects.toMatchObject({ message: "applyAgain needs the id of the person" });
  });

  it("refuses, applying nothing, while the ledger cannot be reconciled first", async () => {
    const storage = memory();
    const kept = memory();
    let reading = true;
    const flaky = defineForgetLedger(async ({ tenant }) => {
      const ledger = await kept.createForgetLedger({ tenant });
      return {
        ...ledger,
        read: async (args) => {
          if (!reading) throw new Error("the ledger is down");
          return ledger.read(args);
        },
        readLanded: async (args) => {
          if (!reading) throw new Error("the ledger is down");
          return (await ledger.readLanded?.(args)) ?? [];
        },
      };
    });
    const { logger, entries: logged } = createRecordingLogger();
    const { app, register, eventOf } = await start(storage, flaky, logger);
    await register("c-1");
    reading = false;
    await expect(app.applyAgain([forgetting("c-1", "e-forget")])).rejects.toMatchObject({
      name: "ForgetLedgerUnavailableError",
      message: BY_HAND,
    });
    await expect(app.forgetAgain([forgetting("c-1", "e-forget")])).rejects.toMatchObject({
      name: "ForgetLedgerUnavailableError",
      message: BY_HAND,
    });
    expect(await eventOf("e-forget")).toBeUndefined();
    // Refused, as nothing was applied by hand.
    expect(
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields),
    ).toEqual(
      ["applyAgain", "forgetAgain"].map((operation) =>
        expect.objectContaining({
          operation,
          personCount: 0,
          outcome: "refused",
          errorCode: "FORGET_LEDGER_UNAVAILABLE",
        }),
      ),
    );
  });

  it("refuses what nothing applies to the database as it stands, as the reconciliation decides", async () => {
    const ledger = memory();
    const { app, register } = await start(memory(), ledger);
    await register("c-1", "c-2", "c-3");
    await app.restrict("c-2", { ground: "legal-claims" });
    await app.forget("c-3");
    await app.runUntilIdle();
    const registered = (await app.events.read({ limit: 100 })).find(
      (event) => event.aggregateId === "c-3" && event.type === "CustomerRegistered",
    );
    if (registered === undefined) throw new Error("c-3 is registered");
    const entries: readonly ForgetLedgerEntry[] = [
      // Nobody of that id holds a key.
      forgetting("c-9", "e-nobody"),
      // A lift of c-2's restrictions whose commit no ledger read, which may never have happened.
      {
        ...forgetting("c-2", "e-earlier"),
        committed: false,
        restriction: {
          type: PROCESSING_RESTRICTION_LIFTED_EVENT,
          payload: {
            personId: "c-2",
            grounds: ["legal-claims"],
            categories: null,
            lifts: [],
            restrictions: [],
          },
        },
      },
      // c-3's name opens for nobody any more.
      {
        ...forgetting("c-3", "e-redact"),
        redaction: {
          events: [
            {
              id: registered.id,
              aggregateType: "customer",
              aggregateId: "c-3",
              type: "CustomerRegistered",
              fields: ["name"],
            },
          ],
        },
      },
      // c-3 was forgotten since.
      disclosing("c-3"),
    ];
    expect(await app.applyAgain(entries)).toEqual(
      entries.map(({ personId, eventId }, index) => ({
        personId,
        eventId,
        kind: (["forgetting", "restriction", "redaction", "disclosure"] as const)[index],
        outcome: "inapplicable",
      })),
    );
    // Nothing that does not apply is recorded in the ledger, nor a record of its application.
    const recorded = (await (await ledgerOf(ledger)).read({ limit: 100 })).map(
      ({ eventId, personId, disclosure, appliedAgain }) =>
        disclosure === undefined ? (appliedAgain?.eventId ?? eventId) : personId,
    );
    expect(recorded).not.toContain("e-nobody");
    expect(recorded).not.toContain("e-earlier");
    expect(recorded).not.toContain("e-redact");
    expect(recorded.filter((each) => each === "c-3")).toEqual([]);
  });

  it("applies a lift a ledger read committed though the database holds the restriction it names dated after it", async () => {
    const storage = memory();
    const { app, register } = await start(storage, memory());
    await register("c-1");
    await app.restrict("c-1", { ground: "legal-claims" });
    const { persons } = await storage.createStorage();
    const [{ by } = { by: "" }] = await persons.restrictions("c-1");
    const lift: ForgetLedgerEntry = {
      ...forgetting("c-1", "e-lift"),
      restriction: {
        type: PROCESSING_RESTRICTION_LIFTED_EVENT,
        payload: {
          personId: "c-1",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [{ by, ground: "legal-claims", category: null }],
          restrictions: [],
        },
      },
    };
    expect(await app.applyAgain([lift])).toEqual([
      { personId: "c-1", eventId: "e-lift", kind: "restriction", outcome: "applied" },
    ]);
    expect(await persons.restrictions("c-1")).toEqual([]);
  });

  describe("a lift whose application by hand stopped once it recorded it", () => {
    type Lifts = ProcessingRestrictionLiftedPayload["lifts"];

    const lifted = (lifts: Lifts): LedgerRestriction => ({
      type: PROCESSING_RESTRICTION_LIFTED_EVENT,
      payload: {
        personId: "c-1",
        grounds: ["legal-claims"],
        categories: null,
        lifts,
        restrictions: [],
      },
    });

    const announced = (lifts: Lifts): LedgerRestriction => ({
      type: PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
      payload: {
        personId: "c-1",
        grounds: ["legal-claims"],
        categories: null,
        liftsAt: new Date(START.getTime() + DAY).toISOString(),
        lifts,
        replaces: [],
      },
    });

    // Restricts the person, then applies by hand the change `of` makes of that restriction, which
    // stops once the ledger took its record, before it commits; then starts again.
    const stopped = async (of: (lifts: Lifts) => LedgerRestriction) => {
      const storage = memory();
      const kept = memory();
      let stopping = true;
      const ledger = defineForgetLedger(async ({ tenant }) => {
        const inner = await kept.createForgetLedger({ tenant });
        return {
          ...inner,
          append: async (entries) => {
            await inner.append(entries);
            if (stopping && entries.some(({ appliedAgain }) => appliedAgain !== undefined)) {
              stopping = false;
              throw new Error("the process stopped");
            }
          },
        };
      });
      const first = await start(storage, ledger);
      await first.register("c-1");
      await first.app.restrict("c-1", { ground: "legal-claims" });
      const { persons } = await storage.createStorage();
      const [{ by } = { by: "" }] = await persons.restrictions("c-1");
      const change: ForgetLedgerEntry = {
        ...forgetting("c-1", "e-change"),
        restriction: of([{ by, ground: "legal-claims", category: null }]),
      };
      await expect(first.app.applyAgain([change])).rejects.toThrow();
      await first.app.stop();
      // Started again, it reconciles the ledger first.
      return { ...(await start(storage, ledger)), storage, ledger, kept, persons, change };
    };

    // Once its record is old enough for a reconciliation to commit it.
    const LATER = new Date(START.getTime() + FORGET_LEDGER_GRACE_MS + 60_000);

    it.each([
      ["a lift", lifted, []],
      [
        "the announcement of a lift",
        announced,
        [expect.objectContaining({ ground: "legal-claims" })],
      ],
    ])(
      "leaves %s to the reconciliation, which commits it from its record, naming it read committed, once that record is old enough",
      async (_, of, left) => {
        const { app, eventOf, storage, ledger, persons, change } = await stopped(of);
        expect(await eventOf("e-change")).toBeUndefined();
        expect(await persons.restrictions("c-1")).toHaveLength(1);
        expect(await app.applyAgain([change])).toEqual([
          { personId: "c-1", eventId: "e-change", kind: "restriction", outcome: "reconciled" },
        ]);
        expect(await eventOf("e-change")).toBeUndefined();
        const later = await start(storage, ledger, silentLogger, LATER);
        expect((await later.app.applyAgain([change])).map(({ outcome }) => outcome)).toEqual([
          "held",
        ]);
        expect(await later.eventOf("e-change")).toMatchObject({ type: change.restriction?.type });
        expect(await persons.restrictions("c-1")).toEqual(left);
      },
    );

    it("is lifted too in a copy taken of the ledger, from its record alone", async () => {
      const { kept } = await stopped(lifted);
      const copy = memory();
      await start(copy, kept, silentLogger, LATER);
      const { persons } = await copy.createStorage();
      expect(await persons.restrictions("c-1")).toEqual([]);
    });
  });

  it("applies a disclosure under a transfer the store holds none of, beside the one it holds, and nothing for that one", async () => {
    const storage = memory();
    const opened = await storage.createStorage();
    await opened.transact((transaction) =>
      transaction.recipients.disclose(
        [{ person: "c-1", ...DISCLOSURE }],
        new Date(LOST.getTime() - DAY).toISOString(),
      ),
    );
    await opened.close();
    const { app } = await start(storage, memory());
    const later: LedgerDisclosure = {
      ...DISCLOSURE,
      transfer: {
        ...(DISCLOSURE.transfer as NonNullable<LedgerDisclosure["transfer"]>),
        regime: "US",
      },
    };
    const entries = [
      disclosing("c-1"),
      { ...disclosing("c-1"), eventId: "later", disclosure: later },
    ];
    expect(
      (await app.applyAgain(entries)).map(({ eventId, outcome }) => [eventId, outcome]),
    ).toEqual([
      ["disclosure-c-1", "held"],
      ["later", "applied"],
    ]);
    expect((await disclosuresOf(storage, "c-1")).map(({ transfer }) => transfer)).toEqual([
      DISCLOSURE.transfer,
      later.transfer,
    ]);
  });

  it("records each call in the access log, naming no one: who applied them, and what it did of each kind", async () => {
    const { logger, entries: logged } = createRecordingLogger();
    const { app, register } = await start(memory(), memory(), logger);
    await register("c-1", "c-2");
    const accesses = () =>
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "applyAgain");
    const entries: readonly ForgetLedgerEntry[] = [
      forgetting("c-1", "e-forget"),
      { ...restricting("c-2", "e-restrict"), committed: false },
      forgetting("c-9", "e-nobody"),
      disclosing("c-2"),
    ];
    await app.applyAgain(entries, { actor: "ops-ana" });
    const again = await app.applyAgain(entries);
    const count = (outcome: string) => again.filter((each) => each.outcome === outcome).length;
    expect(accesses()).toEqual([
      expect.objectContaining({
        actor: "ops-ana",
        persons: [],
        personCount: 2,
        outcome: "ok",
        errorName: null,
        restricted: null,
        detail: {
          entries: 4,
          forgettings: 1,
          restrictions: 1,
          redactions: 0,
          disclosures: 1,
          held: 0,
          reconciled: 0,
          inapplicable: 1,
        },
      }),
      expect.objectContaining({
        actor: null,
        personCount: 0,
        outcome: "ok",
        detail: {
          entries: 4,
          forgettings: 0,
          restrictions: 0,
          redactions: 0,
          disclosures: 0,
          held: count("held"),
          reconciled: 0,
          inapplicable: count("inapplicable"),
        },
      }),
    ]);
    expect(count("held")).toBeGreaterThan(0);
  });

  it("records a call refused before it applied any, naming an actor as refuses nowhere", async () => {
    const { logger, entries: logged } = createRecordingLogger();
    const { app, register } = await start(memory(), memory(), logger);
    await register("c-1");
    logged.length = 0;
    const first = forgetting("c-1", "e-forget");
    await expect(
      app.applyAgain([first], { actor: "ana@example.com".repeat(20) }),
    ).rejects.toThrow();
    await expect(
      app.applyAgain([first, forgetting("", "e-none")], { actor: "ops-ana" }),
    ).rejects.toThrow(
      new ValidationError("applyAgain needs the id of the person", [
        { path: ["personId"], message: "Expected a non-empty string" },
      ]),
    );
    const none = {
      entries: 0,
      forgettings: 0,
      restrictions: 0,
      redactions: 0,
      disclosures: 0,
      held: 0,
      reconciled: 0,
      inapplicable: 0,
    };
    expect(
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields),
    ).toEqual([
      expect.objectContaining({
        operation: "applyAgain",
        actor: null,
        personCount: 0,
        outcome: "refused",
        errorCode: "VALIDATION_FAILED",
        detail: { ...none, entries: 1 },
      }),
      expect.objectContaining({
        operation: "applyAgain",
        actor: "ops-ana",
        outcome: "refused",
        errorCode: "VALIDATION_FAILED",
        detail: { ...none, entries: 2 },
      }),
    ]);
  });

  it("records a call that failed with what it applied by then", async () => {
    const { logger, entries: logged } = createRecordingLogger();
    const kept = memory();
    let appended = 0;
    // Takes the first entry, and nothing after it.
    const failing = defineForgetLedger(async ({ tenant }) => {
      const ledger = await kept.createForgetLedger({ tenant });
      return {
        ...ledger,
        append: async (entries) => {
          appended += 1;
          if (appended > 1) throw new Error("the ledger is down");
          await ledger.append(entries);
        },
      };
    });
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        runtime: { personalData: { forgetLedger: { store: failing } } },
      },
      clock: createFixedClock(START),
      logger,
    });
    stops.push(() => app.stop());
    for (const customerId of ["c-1", "c-2"]) {
      await (
        app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
      ).registerCustomer?.({ customerId, name: `name of ${customerId}` });
    }
    await expect(
      app.applyAgain([forgetting("c-1", "e-forget"), restricting("c-2", "e-restrict")]),
    ).rejects.toMatchObject({ code: "FORGET_LEDGER_UNAVAILABLE" });
    expect(
      logged
        .filter(({ message }) => message === PERSONAL_DATA_ACCESSED)
        .map(({ fields }) => fields)
        .filter((fields) => fields?.operation === "applyAgain"),
    ).toEqual([
      expect.objectContaining({
        personCount: 1,
        outcome: "failed",
        errorCode: "FORGET_LEDGER_UNAVAILABLE",
        detail: expect.objectContaining({ entries: 2, forgettings: 1 }),
      }),
    ]);
  });

  it("rejects an entry without a person's id, or an actor as refuses, given or named by an entry, before applying any", async () => {
    const { app, register, eventOf } = await start(memory(), memory());
    await register("c-1");
    const first = forgetting("c-1", "e-forget");
    await expect(app.applyAgain([first, forgetting("", "e-none")])).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(app.applyAgain([first], { actor: "" })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      app.applyAgain([first, { ...restricting("c-1", "e-restrict"), actor: "" }]),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await eventOf("e-forget")).toBeUndefined();
  });

  it("waits for newer code, applying none, on an entry that records what only that code knows, by hand forgetting too", async () => {
    const { app, register, eventOf } = await start(memory(), memory());
    await register("c-1", "c-2");
    const first = forgetting("c-1", "e-forget");
    const consenting = { ...forgetting("c-2", "e-consent"), consent: { purpose: "marketing" } };
    const paused = {
      ...forgetting("c-2", "e-paused"),
      restriction: {
        type: "ProcessingRestrictionPaused",
        payload: { personId: "c-2", grounds: ["accuracy-contested"], categories: null },
      } as unknown as LedgerRestriction,
    };
    for (const [newer, field, type] of [
      [consenting, "consent", null],
      [paused, "restriction.type", "ProcessingRestrictionPaused"],
    ] as const) {
      const ahead = new ForgetLedgerEntryAheadError({ eventId: newer.eventId, field, type });
      await expect(app.applyAgain([first, newer])).rejects.toEqual(ahead);
      await expect(app.applyAgain([first, newer])).rejects.toMatchObject({ code: "SCHEMA_AHEAD" });
    }
    await expect(app.forgetAgain([first, consenting])).rejects.toEqual(
      new ForgetLedgerEntryAheadError({ eventId: "e-consent", field: "consent", type: null }),
    );
    for (const id of ["e-forget", "e-consent", "e-paused"]) {
      expect(await eventOf(id)).toBeUndefined();
    }
    for (const personId of ["c-1", "c-2"]) {
      expect((await app.exportPersonalData(personId)).events[0]?.data).toEqual({
        name: `name of ${personId}`,
      });
    }
  });
});

describe("a restriction applied by hand after a lift announced, on a copy restored from before both", () => {
  const at = (hours: number): Date => new Date(START.getTime() + hours * 3_600_000);

  // The copy is taken with the person restricted as a whole. On the database that goes on, a lift of
  // that restriction is announced, the ledger moves to another store, and a restriction of a
  // category on the same ground, whose commit never happened, is applied by hand, calling the lift
  // off. The copy is restored then.
  it.each([
    ["alone, the database lost before the stream copied its commit", true, ["e-r"]],
    ["before the stream's copy of its commit", false, ["e-r", "e-r"]],
  ])(
    "keeps the person restricted as a whole once the lift's time comes, its record read %s",
    async (_, lost, inForceHolds) => {
      const copy = memory();
      const live = memory();
      const former = memory();
      const inForce = memory();
      const taken = await start(copy, former, silentLogger, at(0));
      await taken.register("c-1");
      await taken.app.restrict("c-1", { ground: "legal-claims" });
      await taken.app.runUntilIdle();
      await taken.app.stop();
      const announcing = await start(live, former, silentLogger, at(1));
      await announcing.app.unrestrict("c-1", { ground: "legal-claims", notice: "7d" });
      await announcing.app.runUntilIdle();
      await announcing.app.stop();
      // A store that does not take the stream's copy of the commit as it returns, which the outbox
      // appends later, unless the database is lost first.
      let refused = false;
      const refusing = defineForgetLedger(async ({ tenant }) => {
        const inner = await inForce.createForgetLedger({ tenant });
        return {
          ...inner,
          append: async (entries) => {
            const copied = entries.some(
              ({ eventId, appliedAgain }) => eventId === "e-r" && appliedAgain === undefined,
            );
            if (copied && (lost || !refused)) {
              refused = true;
              throw new Error("the store did not answer");
            }
            await inner.append(entries);
          },
        };
      });
      const moved = await start(live, refusing, silentLogger, at(3), [former]);
      const asked: ForgetLedgerEntry = {
        ...forgetting("c-1", "e-r", at(2)),
        restriction: {
          type: PROCESSING_RESTRICTED_EVENT,
          payload: {
            personId: "c-1",
            ground: "legal-claims",
            categories: ["default"],
            callsOff: [],
            restrictions: [],
          },
        },
        committed: false,
      };
      expect(await moved.app.applyAgain([asked])).toEqual([
        { personId: "c-1", eventId: "e-r", kind: "restriction", outcome: "applied" },
      ]);
      expect(await moved.eventOf("e-r")).toMatchObject({
        payload: { callsOff: [expect.any(String)] },
      });
      await moved.app.runUntilIdle();
      await moved.app.stop();
      expect(
        (await (await ledgerOf(inForce)).read({ limit: 10 })).map(
          ({ eventId, appliedAgain }) => appliedAgain?.eventId ?? eventId,
        ),
      ).toEqual(inForceHolds);

      await (await start(copy, inForce, silentLogger, at(4), [former])).app.stop();
      const due = await start(copy, inForce, silentLogger, at(1 + 7 * 24 + 1), [former]);
      await due.app.runUntilIdle();
      const { persons } = await copy.createStorage();
      expect((await persons.restrictions("c-1")).map(({ category }) => category).sort()).toEqual([
        "default",
        null,
      ]);
    },
  );
});

describe("a restriction known as it was asked, applied by hand with the lift announced it called off, on a copy restored from before both", () => {
  const at = (hours: number): Date => new Date(START.getTime() + hours * 3_600_000);
  // The copy holds r0, the person restricted as a whole. On the database that went on, A announced
  // r0's lift, which the ledger read, then R, a restriction of a category on the same ground, called
  // A off. No store the copy's app names holds either.
  const restored = async () => {
    const copy = memory();
    const live = memory();
    const kept = memory();
    const taken = await start(copy, kept, silentLogger, at(0));
    await taken.register("c-1");
    await taken.app.restrict("c-1", { ground: "legal-claims" });
    await taken.app.runUntilIdle();
    await taken.app.stop();
    const announcing = await start(live, kept, silentLogger, at(1));
    await announcing.app.unrestrict("c-1", { ground: "legal-claims", notice: "7d" });
    await announcing.app.runUntilIdle();
    await announcing.app.stop();
    const held = await (await ledgerOf(kept)).read({ limit: 10 });
    const announced = held.find(
      ({ restriction }) => restriction?.type === PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
    );
    const r0 = held.find(({ restriction }) => restriction?.type === PROCESSING_RESTRICTED_EVENT);
    if (announced === undefined || r0 === undefined) throw new Error("the ledger holds r0 and A");
    return { copy, announced, r0: r0.eventId };
  };
  const intention: ForgetLedgerEntry = {
    ...forgetting("c-1", "r", at(2)),
    restriction: {
      type: PROCESSING_RESTRICTED_EVENT,
      payload: {
        personId: "c-1",
        ground: "legal-claims",
        categories: ["default"],
        callsOff: [],
        restrictions: [],
      },
    },
    committed: false,
  };
  const { committed: _, ...asked } = intention;
  const record: ForgetLedgerEntry = {
    ...asked,
    eventId: "rec-r",
    forgottenAt: at(2.5).toISOString(),
    appliedAgain: { eventId: "r", forgottenAt: at(2).toISOString() },
  };

  // The person's restrictions once A's time came, each listed by the change that made it.
  const appliedThenDue = async (calls: (announced: ForgetLedgerEntry) => ForgetLedgerEntry[][]) => {
    const { copy, announced, r0 } = await restored();
    const ledger = memory();
    const { app } = await start(copy, ledger, silentLogger, at(4));
    const outcomes = [];
    for (const call of calls(announced)) outcomes.push(...(await app.applyAgain(call)));
    await app.stop();
    const due = await start(copy, ledger, silentLogger, at(1 + 7 * 24 + 1));
    await due.app.runUntilIdle();
    const { persons } = await copy.createStorage();
    const standing = (await persons.restrictions("c-1"))
      .map(({ by }) => (by === r0 ? "r0" : by))
      .sort();
    return {
      applied: outcomes.map(({ eventId, outcome }) => [
        eventId === announced.eventId ? "a" : eventId,
        outcome,
      ]),
      standing,
    };
  };

  for (const [known, r] of [
    ["its intention", intention],
    ["the record of its application by hand", record],
  ] as const) {
    it(`applies R, known by ${known}, after A listed after it in the same call, answering in the order given`, async () => {
      expect(await appliedThenDue((announced) => [[r, announced]])).toEqual({
        applied: [
          ["r", "applied"],
          ["a", "applied"],
        ],
        standing: ["r", "r0"],
      });
    });

    it(`keeps R, known by ${known}, applied in a call after the one that applied A`, async () => {
      expect(await appliedThenDue((announced) => [[announced], [r]])).toEqual({
        applied: [
          ["a", "applied"],
          ["r", "applied"],
        ],
        standing: ["r", "r0"],
      });
    });
  }
});
