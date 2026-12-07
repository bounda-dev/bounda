import { afterEach, describe, expect, it } from "vitest";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ReactionForgetFunction } from "../../modules/policy.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import type { BoundaApp } from "../app.ts";
import { createRecordingLogger } from "../test-support.ts";
import { PERSONAL_DATA_ACCESS_UNRECORDED } from "./access.ts";
import { defineForgetLedger } from "./forget-ledger.ts";
import { LIFT_RESTRICTION_COMMAND, liftRestrictionKey } from "./restriction.ts";

type Builders = Readonly<Record<string, (payload?: unknown) => unknown>>;

const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "erasure-access",
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string()), name: notPersonal(z.string()) }),
          evolve: () => ({}),
        },
        customerLeft: {
          payload: ({ z }: EventPayloadArgs) => z.object({}),
          evolve: () => ({}),
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: notPersonal(z.string()),
                name: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string; name: string } };
              events: Builders;
            }) => [events.customerRegistered?.(command.payload)],
          },
        },
        leave: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Builders }) => [events.customerLeft?.({})],
          },
        },
      },
      policies: {
        forgetOnCustomerLeft: {
          module: {
            handler: async ({
              event,
              forget,
            }: {
              event: { aggregateId: string };
              forget: ReactionForgetFunction;
            }) => {
              await forget(event.aggregateId);
            },
          },
        },
      },
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

interface Commands {
  readonly registerCustomer: (payload: {
    readonly customerId: string;
    readonly email: string;
    readonly name: string;
  }) => Promise<unknown>;
  readonly leave: (payload: { readonly customerId: string }) => Promise<unknown>;
}

const commandsOf = (app: Pick<BoundaApp, "commands">): Commands =>
  app.commands as unknown as Commands;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const start = async (
  onRecord: (access: PersonalDataAccess) => void | Promise<void> = () => undefined,
) => {
  const accesses: PersonalDataAccess[] = [];
  const { logger, entries: logged } = createRecordingLogger("omit");
  const { app, clock } = await createTestApp({
    registry,
    config: { runtime: { telemetry: { errorText: "omit" } } },
    logger,
    onPersonalDataAccess: async ({ access }) => {
      accesses.push(access);
      await onRecord(access);
    },
  });
  stops.push(() => app.stop());
  const register = async (customerId: string): Promise<void> => {
    await commandsOf(app).registerCustomer({
      customerId,
      email: `${customerId}@example.com`,
      name: `name of ${customerId}`,
    });
    await app.runUntilIdle();
  };
  const eventOf = async (id: string | undefined) =>
    (await app.events.read({ limit: 1000 })).find((event) => event.id === id);
  // The records of every operation that changes personal data, with no time to compare.
  const changes = () =>
    accesses
      .filter(({ operation }) => operation !== "recipientNotice")
      .map(({ at: _at, ...access }) => access);
  return { app, clock, logged, accesses, register, eventOf, changes };
};

const ok = { outcome: "ok", errorName: null, errorCode: null, restricted: null } as const;

describe("the access log of the operations that change personal data", () => {
  it("records forget with the forgetting it appended, naming no one, and who asked", async () => {
    const { app, register, changes } = await start();
    await register("c-1");
    const forgotten = await app.as("ops-1").forget("c-1");
    expect(changes()).toEqual([
      {
        operation: "forget",
        actor: "ops-1",
        persons: [],
        personCount: 1,
        ...ok,
        detail: {
          eventId: forgotten.eventIds[0],
          reason: "requested",
          whole: true,
          categories: ["default"],
          retained: [],
          expired: [],
          cancelledCommands: 0,
          removedDeadLetters: 0,
          recipients: 0,
          handler: null,
        },
      },
    ]);
  });

  it("records a forget refused before it forgot anything, naming no one", async () => {
    const { app, changes } = await start();
    await expect(app.forget("")).rejects.toThrow();
    await expect(
      app.forget("c-1", { categories: ["profile"] as unknown as ["default"] }),
    ).rejects.toThrow();
    await expect(app.forget("c-1", { objection: "yes" as unknown as boolean })).rejects.toThrow();
    const refused = {
      operation: "forget",
      actor: null,
      persons: [],
      personCount: 0,
      outcome: "refused",
      errorName: "ValidationError",
      errorCode: "VALIDATION_FAILED",
      restricted: null,
      detail: null,
    };
    expect(changes()).toEqual([refused, refused, refused]);
  });

  it("records the forgetting a policy asks for once its run commits, with the policy and the actor it acts for", async () => {
    const { app, register, changes } = await start();
    await register("c-1");
    await commandsOf(app.as("user-7")).leave({ customerId: "c-1" });
    await app.runUntilIdle();
    expect(changes()).toEqual([
      expect.objectContaining({
        operation: "forget",
        actor: "user-7",
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: expect.objectContaining({
          reason: "requested",
          handler: "customer.forgetOnCustomerLeft",
        }),
      }),
    ]);
  });

  it("records restrict and unrestrict with the event each appended, and nothing appended as none", async () => {
    const { app, register, changes, eventOf } = await start();
    await register("c-1");
    const restricted = await app.as("ops-1").restrict("c-1", { ground: "accuracy-contested" });
    await app.restrict("c-1", { ground: "accuracy-contested" });
    const announced = await app.unrestrict("c-1", { notice: "7d" });
    const lifted = await app.unrestrict("c-1", { ground: "accuracy-contested", notice: "given" });
    await app.unrestrict("c-1", { notice: "given" });
    expect(await eventOf(restricted.eventIds[0])).toMatchObject({ type: "ProcessingRestricted" });
    expect(changes()).toEqual([
      {
        operation: "restrict",
        actor: "ops-1",
        persons: [],
        personCount: 1,
        ...ok,
        detail: { eventId: restricted.eventIds[0], ground: "accuracy-contested", categories: null },
      },
      expect.objectContaining({
        operation: "restrict",
        personCount: 0,
        detail: { eventId: null, ground: "accuracy-contested", categories: null },
      }),
      expect.objectContaining({
        operation: "unrestrict",
        personCount: 1,
        detail: {
          event: "ProcessingRestrictionLiftAnnounced",
          eventId: announced.eventIds[0],
          ground: null,
          categories: null,
        },
      }),
      expect.objectContaining({
        operation: "unrestrict",
        personCount: 1,
        detail: {
          event: "ProcessingRestrictionLifted",
          eventId: lifted.eventIds[0],
          ground: "accuracy-contested",
          categories: null,
        },
      }),
      expect.objectContaining({
        operation: "unrestrict",
        persons: [],
        personCount: 0,
        detail: { event: null, eventId: null, ground: null, categories: null },
      }),
    ]);
  });

  it("records the lift the runtime makes once an announced notice ran out, as who announced it", async () => {
    const { app, clock, register, changes, eventOf } = await start();
    await register("c-1");
    await app.restrict("c-1", { ground: "legal-claims" });
    await app.as("ops-2").unrestrict("c-1", { notice: "1d" });
    clock.advance(24 * 60 * 60 * 1000);
    await app.runUntilIdle();
    // The announcement and the lift, once each.
    expect(changes().filter(({ operation }) => operation === "unrestrict")).toHaveLength(2);
    const lift = changes().at(-1);
    expect(lift).toEqual({
      operation: "unrestrict",
      actor: "ops-2",
      persons: [],
      personCount: 1,
      ...ok,
      detail: {
        event: "ProcessingRestrictionLifted",
        eventId: expect.any(String),
        ground: "legal-claims",
        categories: null,
      },
    });
    expect(await eventOf((lift?.detail as { eventId: string } | undefined)?.eventId)).toMatchObject(
      {
        type: "ProcessingRestrictionLifted",
      },
    );
  });

  it("records no lift of the runtime that found nothing left to lift", async () => {
    const adapter = memory();
    const accesses: PersonalDataAccess[] = [];
    const { app, clock } = await createTestApp({
      registry,
      adapter,
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await commandsOf(app).registerCustomer({ customerId: "c-1", email: "e", name: "n" });
    // A lift that comes due once another instance lifted the restriction already.
    const storage = await adapter.createStorage();
    await storage.scheduler.schedule({
      dedupeKey: liftRestrictionKey("c-1", "legal-claims", null),
      command: {
        type: LIFT_RESTRICTION_COMMAND,
        aggregateId: "c-1",
        payload: { personId: "c-1", ground: "legal-claims", categories: null },
      },
      executeAt: clock.now(),
      scheduledAt: clock.now(),
      context: { correlationId: "c", causationId: "c", depth: 0 },
    });
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    expect(await storage.scheduler.list()).toEqual([]);
    expect(accesses.filter(({ operation }) => operation === "unrestrict")).toEqual([]);
  });

  it("records a redaction and a restriction that failed once their intention was due in the ledger", async () => {
    const accesses: PersonalDataAccess[] = [];
    const ledger = memory();
    let down = false;
    const flaky = defineForgetLedger(async ({ tenant }) => {
      const inner = await ledger.createForgetLedger({ tenant });
      return {
        ...inner,
        append: async (entries) => {
          if (down) throw new Error("ledger is down");
          await inner.append(entries);
        },
      };
    });
    const { app } = await createTestApp({
      registry,
      config: { runtime: { personalData: { forgetLedger: { store: flaky } } } },
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    await commandsOf(app).registerCustomer({ customerId: "c-1", email: "e", name: "n" });
    await app.runUntilIdle();
    const [registered] = (await app.exportPersonalData("c-1")).events;
    down = true;
    await expect(
      app.redact("c-1", { events: [{ ...registered, fields: ["email"] }] as never }),
    ).rejects.toMatchObject({ code: "FORGET_LEDGER_UNAVAILABLE" });
    await expect(app.restrict("c-1", { ground: "legal-claims" })).rejects.toMatchObject({
      code: "FORGET_LEDGER_UNAVAILABLE",
    });
    expect(
      accesses
        .filter(({ operation }) => operation === "redact" || operation === "restrict")
        .map(({ operation, outcome, detail }) => [operation, outcome, detail]),
    ).toEqual([
      ["redact", "failed", null],
      ["restrict", "failed", null],
    ]);
  });

  it("records restrict and unrestrict refused before they changed anything", async () => {
    const { app, register, changes } = await start();
    await register("c-1");
    await expect(app.restrict("c-1", { ground: "curiosity" as never })).rejects.toThrow();
    await app.restrict("c-1", { ground: "legal-claims" });
    // Refused as the change is planned, before it is written anywhere.
    await expect(
      app.unrestrict("c-1", { categories: ["default"], notice: "given" }),
    ).rejects.toThrow("restricted as a whole");
    expect(changes()).toEqual([
      expect.objectContaining({ operation: "restrict", outcome: "refused", detail: null }),
      expect.objectContaining({ operation: "restrict", outcome: "ok" }),
      expect.objectContaining({
        operation: "unrestrict",
        personCount: 0,
        outcome: "refused",
        errorCode: "VALIDATION_FAILED",
        detail: null,
      }),
    ]);
  });

  it("records redact with how many events and fields it sealed, and nothing left to redact as none", async () => {
    const { app, register, changes } = await start();
    await register("c-1");
    const [registered] = (await app.exportPersonalData("c-1")).events;
    const events = [{ ...registered, fields: ["email"] }] as never;
    const redacted = await app.as("ops-3").redact("c-1", { events });
    await app.redact("c-1", { events });
    await expect(app.redact("c-1", { events: [] as never })).rejects.toThrow();
    expect(changes().filter(({ operation }) => operation === "redact")).toEqual([
      {
        operation: "redact",
        actor: "ops-3",
        persons: [],
        personCount: 1,
        ...ok,
        detail: {
          eventId: redacted.eventIds[0],
          events: 1,
          fields: 1,
          categories: ["default"],
          cancelledCommands: 0,
          removedDeadLetters: 0,
          recipients: 0,
        },
      },
      expect.objectContaining({
        personCount: 0,
        outcome: "ok",
        detail: {
          eventId: null,
          events: 0,
          fields: 0,
          categories: [],
          cancelledCommands: 0,
          removedDeadLetters: 0,
          recipients: 0,
        },
      }),
      expect.objectContaining({ outcome: "refused", detail: null }),
    ]);
  });

  it("records forgetAgain with how many it forgot of those it was given, naming an actor as refuses nowhere", async () => {
    const { app, register, changes } = await start();
    await register("c-1");
    await register("c-2");
    expect(
      await app.forgetAgain([{ personId: "c-1" }, { personId: "c-2" }, { personId: "c-9" }], {
        actor: "ops-4",
      }),
    ).toEqual(["c-1", "c-2"]);
    await expect(app.forgetAgain([{ personId: "c-1" }], { actor: "" })).rejects.toThrow();
    await expect(
      app.forgetAgain([{ personId: "c-1" }, { personId: "" }], { actor: "ops-4" }),
    ).rejects.toThrow();
    expect(changes().filter(({ operation }) => operation === "forgetAgain")).toEqual([
      {
        operation: "forgetAgain",
        actor: "ops-4",
        persons: [],
        personCount: 2,
        ...ok,
        detail: { entries: 3, forgotten: 2 },
      },
      expect.objectContaining({
        actor: null,
        personCount: 0,
        outcome: "refused",
        detail: { entries: 1, forgotten: 0 },
      }),
      expect.objectContaining({
        actor: "ops-4",
        outcome: "refused",
        detail: { entries: 2, forgotten: 0 },
      }),
    ]);
  });

  it("logs at error the record of a change its hook fails to take, then rejects with the hook's error, the change done", async () => {
    const { app, register, logged, eventOf } = await start((access) => {
      if (access.operation === "forget") throw new Error("audit sink down");
    });
    await register("c-1");
    await expect(app.forget("c-1")).rejects.toThrow("audit sink down");
    const unrecorded = logged.find(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED);
    // Named as the app's logger names every error, its text left out unless errorText includes it.
    expect(unrecorded).toEqual({
      level: "error",
      message: PERSONAL_DATA_ACCESS_UNRECORDED,
      fields: {
        access: expect.objectContaining({
          operation: "forget",
          persons: [],
          personCount: 1,
          outcome: "ok",
          detail: expect.objectContaining({ reason: "requested" }),
        }),
        errorName: "Error",
      },
    });
    const access = unrecorded?.fields?.access as { detail: { eventId: string } };
    expect(await eventOf(access.detail.eventId)).toMatchObject({
      type: "PersonalDataForgotten",
      aggregateId: "c-1",
    });
    // A refusal changed nothing: its record failing only rejects the call.
    await expect(app.forget("")).rejects.toThrow("audit sink down");
    expect(
      logged.filter(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED),
    ).toHaveLength(1);
  });

  it("logs and goes on when the record of a change the runtime made fails", async () => {
    const { app, register, logged, eventOf } = await start((access) => {
      if (access.operation === "forget") throw new Error("audit sink down");
    });
    await register("c-1");
    await commandsOf(app).leave({ customerId: "c-1" });
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    const unrecorded = logged.find(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED);
    const access = unrecorded?.fields?.access as {
      operation: string;
      outcome: string;
      detail: { eventId: string };
    };
    expect(access).toMatchObject({ operation: "forget", outcome: "ok" });
    expect(await eventOf(access.detail.eventId)).toMatchObject({ type: "PersonalDataForgotten" });
    expect(await app.deadLetters.list()).toEqual([]);
  });
});

describe("the access log of a ledger that erases its entries on its own", () => {
  it("records when what each append wrote goes only with keepFor, and of a ledger without prune", async () => {
    const recorded = async (keepFor: "30d" | undefined, prunes: boolean) => {
      const ledgers = createMemoryForgetLedgers();
      const store = defineForgetLedger(({ tenant }): ForgetLedger => {
        const { prune, ...rest } = ledgers.ledgerOf(tenant);
        return prunes && prune !== undefined ? { ...rest, prune } : rest;
      });
      const accesses: PersonalDataAccess[] = [];
      const { app } = await createTestApp({
        registry,
        config: {
          runtime: {
            personalData: {
              forgetLedger: { store, ...(keepFor === undefined ? {} : { keepFor }) },
            },
          },
        },
        onPersonalDataAccess: async ({ access }) => {
          accesses.push(access);
        },
      });
      stops.push(() => app.stop());
      await commandsOf(app).registerCustomer({
        customerId: "c-1",
        email: "c-1@example.com",
        name: "name of c-1",
      });
      await app.forget("c-1");
      await app.runUntilIdle();
      return accesses.filter(({ operation }) => operation === "expireForgetLedger").length;
    };
    expect(await recorded("30d", false)).toBeGreaterThan(0);
    expect(await recorded(undefined, false)).toBe(0);
    expect(await recorded("30d", true)).toBe(0);
  });
});
