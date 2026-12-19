import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../config/types.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { ForgetAccess, PersonalDataAccess } from "../../modules/audit.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ReactionForgetFunction } from "../../modules/policy.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createRecordingLogger } from "../test-support.ts";
import { PERSONAL_DATA_ACCESS_UNRECORDED } from "./access.ts";
import { RETENTION_SUBSCRIBER } from "./retention.ts";

const DAY = 86_400_000;

// The policy throws once after it forgets, so its first attempt never commits.
let policyFailures = 0;

const noted = ({ z, personal }: EventPayloadArgs) =>
  z.object({ note: personal(z.string()).optional() });

const emits =
  (event: string) =>
  ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
    events[event]?.({ note: "kept" }),
  ];

const customerCommand = (event: string) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()) }),
    handler: emits(event),
  },
});

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerTouched: { payload: noted, evolve: () => ({}) },
        accountClosed: { payload: noted, evolve: () => ({}) },
        accountReopened: { payload: noted, evolve: () => ({}) },
        erasureRequested: { payload: noted, evolve: () => ({}) },
      },
      commands: {
        touchCustomer: customerCommand("customerTouched"),
        closeAccount: customerCommand("accountClosed"),
        reopenAccount: customerCommand("accountReopened"),
        requestErasure: customerCommand("erasureRequested"),
      },
      policies: {
        forgetOnErasureRequested: {
          module: {
            on: "ErasureRequested",
            handler: async ({
              event,
              forget,
            }: {
              event: StoredEvent;
              forget: ReactionForgetFunction;
            }) => {
              await forget(event.aggregateId);
              if (policyFailures > 0) {
                policyFailures -= 1;
                throw new Error("mailer is down");
              }
            },
          },
        },
      },
      processes: {
        erasure: {
          module: {
            config: () => ({
              startedBy: ["customer.AccountClosed"],
              completedBy: ["customer.AccountReopened"],
              timeout: "30d",
            }),
            state: ({ z }: ProcessStateArgs) => z.object({}),
          },
          handlers: {},
          deadlines: {
            timeout: {
              handler: async ({
                aggregateId,
                forget,
              }: {
                aggregateId: string;
                forget: ReactionForgetFunction;
              }) => {
                await forget(aggregateId);
              },
            },
          },
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);

const categorized = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerTouched: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              note: personal(z.string()),
              nickname: personal(z.string(), { category: "profile" as never }),
            }),
          evolve: () => ({}),
        },
      },
      commands: {
        touchCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
              events.customerTouched?.({ note: "kept", nickname: "Al" }),
            ],
          },
        },
        remindCustomer: {
          module: {
            payload: ({ z, notPersonal, personal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                note: personal(z.string()),
                nickname: personal(z.string(), { category: "profile" as never }),
              }),
            handler: () => [],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      profile: {
        basis: "consent",
        retention: "10d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
} as unknown as Registry);

const retention: Omit<Config, "storage" | "ports"> = {
  runtime: { personalData: { retention: "30d" } },
};

const setUp = async (config = retention, booted = registry) => {
  const adapter = memory();
  const { app, clock } = await createTestApp({ registry: booted, config, adapter });
  const storage = await adapter.createStorage();
  const commands = app.commands as unknown as Record<
    string,
    (payload: { customerId: string }) => Promise<unknown>
  >;
  const run = async (command: string, customerId: string): Promise<void> => {
    await commands[command]?.({ customerId });
    await app.runUntilIdle();
  };
  const advance = async (days: number): Promise<void> => {
    clock.set(new Date(clock.now().getTime() + days * DAY));
    await app.runUntilIdle();
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  const reasons = async (): Promise<readonly (readonly [string, string])[]> =>
    (await forgotten()).map(({ personId, reason }) => [personId, reason]);
  stops.push(() => app.stop());
  return { app, clock, storage, run, advance, forgotten, reasons };
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  policyFailures = 0;
  for (const stop of stops.splice(0)) await stop();
});

describe("retention", () => {
  it("forgets a person inactive past the retention once the test moves the clock, and not one active since", async () => {
    const { run, advance, reasons, storage } = await setUp();
    await run("touchCustomer", "c-1");
    await run("touchCustomer", "c-2");
    await advance(20);
    await run("touchCustomer", "c-2");
    await advance(9);
    expect(await reasons()).toEqual([]);
    await advance(2);
    expect(await reasons()).toEqual([["c-1", "retention"]]);
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).not.toBeNull();
    await advance(20);
    expect(await reasons()).toEqual([
      ["c-1", "retention"],
      ["c-2", "retention"],
    ]);
  });

  it("records each forgetting in the access log, naming no one, with no actor", async () => {
    const accesses: PersonalDataAccess[] = [];
    const { app, clock } = await createTestApp({
      registry,
      config: retention,
      adapter: memory(),
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string }) => Promise<unknown>
    >;
    await commands.touchCustomer?.({ customerId: "c-1" });
    await app.runUntilIdle();
    clock.set(new Date(clock.now().getTime() + 31 * DAY));
    await app.runUntilIdle();
    const [event] = (await app.events.read({ limit: 1000 })).filter(
      ({ type }) => type === "PersonalDataForgotten",
    );
    const payload = event?.payload as PersonalDataForgottenPayload;
    expect(accesses.map(({ at: _at, ...access }) => access)).toEqual([
      {
        operation: "forget",
        actor: null,
        persons: [],
        personCount: 1,
        outcome: "ok",
        errorName: null,
        errorCode: null,
        restricted: null,
        detail: {
          eventId: event?.id,
          reason: "retention",
          whole: true,
          categories: payload.categories,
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

  it("forgets everyone past the retention when the access log's hook fails, logging each record it could not take", async () => {
    const adapter = memory();
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock } = await createTestApp({
      registry,
      config: retention,
      adapter,
      logger,
      onPersonalDataAccess: ({ access }) => {
        if (access.operation === "forget") throw new Error("audit sink down");
      },
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string }) => Promise<unknown>
    >;
    await commands.touchCustomer?.({ customerId: "c-1" });
    await commands.touchCustomer?.({ customerId: "c-2" });
    await app.runUntilIdle();
    clock.set(new Date(clock.now().getTime() + 31 * DAY));
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    const forgettings = (await app.events.read({ limit: 1000 })).filter(
      ({ type }) => type === "PersonalDataForgotten",
    );
    expect(forgettings.map(({ aggregateId }) => aggregateId).sort()).toEqual(["c-1", "c-2"]);
    const storage = await adapter.createStorage();
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).toBeNull();
    const unrecorded = entries.filter(({ message }) => message === PERSONAL_DATA_ACCESS_UNRECORDED);
    expect(unrecorded.map(({ level, fields }) => [level, fields?.access])).toEqual(
      forgettings.map(({ id }) => [
        "error",
        expect.objectContaining({
          operation: "forget",
          outcome: "ok",
          detail: expect.objectContaining({ eventId: id, reason: "retention" }),
        }),
      ]),
    );
    // Nothing else went wrong: the sweep took the hook's failure as no failure of its own.
    expect(entries.filter(({ level }) => level === "error").map(({ message }) => message)).toEqual([
      PERSONAL_DATA_ACCESS_UNRECORDED,
      PERSONAL_DATA_ACCESS_UNRECORDED,
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
  });

  it("never moves a test's clock to a retention deadline, which nextDueAt still names", async () => {
    const { app, clock, run, reasons } = await setUp();
    const start = clock.now();
    await run("touchCustomer", "c-1");
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
    expect(clock.now()).toEqual(start);
    expect(await reasons()).toEqual([]);
    expect(await app.nextDueAt()).toEqual(new Date(start.getTime() + 30 * DAY));
  });

  it("moves a test's clock past a retention deadline only on its way to a retry", async () => {
    const { app, clock, run } = await setUp({
      runtime: {
        personalData: { retention: "30d" },
        policies: {
          retry: { strategy: "fixed", maxAttempts: 2, baseDelay: "40d", maxDelay: "40d" },
        },
      },
    });
    const start = clock.now().getTime();
    await run("touchCustomer", "c-1");
    policyFailures = 1;
    await run("requestErasure", "c-2");
    expect(clock.now()).toEqual(new Date(start + 40 * DAY));
    const retained = (await app.events.read({ limit: 1000 })).filter(
      (event) =>
        event.type === "PersonalDataForgotten" &&
        (event.payload as PersonalDataForgottenPayload).reason === "retention",
    );
    expect(retained.map(({ aggregateId, timestamp }) => [aggregateId, timestamp])).toEqual([
      ["c-1", new Date(start + 40 * DAY).toISOString()],
    ]);
  });

  it("names in nextDueAt whichever comes first, a scheduled command or a retention deadline", async () => {
    const { app, clock, run } = await setUp({ runtime: { personalData: { retention: "40d" } } });
    const start = clock.now().getTime();
    await run("closeAccount", "c-1");
    expect(await app.nextDueAt()).toEqual(new Date(start + 30 * DAY));
    await run("reopenAccount", "c-1");
    expect(await app.nextDueAt()).toEqual(new Date(start + 40 * DAY));
    clock.set(new Date(start + 20 * DAY));
    await run("closeAccount", "c-2");
    expect(await app.nextDueAt()).toEqual(new Date(start + 40 * DAY));
  });

  it("counts a person forgotten as work done, so a pass that forgets is not idle", async () => {
    const { app, clock, run } = await setUp();
    await run("touchCustomer", "c-1");
    clock.advance(31 * DAY);
    expect(await app.runUntilIdle({ maxPasses: 1 })).toMatchObject({ idle: false });
    expect(await app.runUntilIdle()).toMatchObject({ idle: true });
  });

  it("leaves a restricted person alone, and forgets them once the restriction is lifted", async () => {
    const { app, run, advance, reasons } = await setUp();
    await run("touchCustomer", "c-1");
    await app.restrict("c-1", { ground: "accuracy-contested" });
    await advance(40);
    expect(await reasons()).toEqual([]);
    expect(await app.nextDueAt()).toBeNull();
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await reasons()).toEqual([["c-1", "retention"]]);
  });

  it("starts a new clock for a person active again after being forgotten", async () => {
    const { app, run, advance, reasons, clock } = await setUp();
    await run("touchCustomer", "c-1");
    await app.forget("c-1");
    await run("touchCustomer", "c-1");
    const activeAgain = clock.now().getTime();
    await advance(29);
    expect(await reasons()).toEqual([["c-1", "requested"]]);
    expect(await app.nextDueAt()).toEqual(new Date(activeAgain + 30 * DAY));
    await advance(2);
    expect(await reasons()).toEqual([
      ["c-1", "requested"],
      ["c-1", "retention"],
    ]);
    await advance(60);
    expect(await reasons()).toHaveLength(2);
  });

  it("records the same rows when the subscriber starts over from the first event", async () => {
    const { app, run, advance, storage } = await setUp();
    await run("touchCustomer", "c-1");
    await run("touchCustomer", "c-2");
    await advance(31);
    await run("touchCustomer", "c-2");
    await app.restrict("c-3", { ground: "accuracy-contested" });
    await app.runUntilIdle();
    const rows = () => Promise.all(["c-1", "c-2", "c-3"].map((id) => storage.persons.get(id)));
    const recorded = await rows();
    expect(recorded.map((row) => row?.forgottenAt ?? null)).toEqual([
      expect.any(String),
      null,
      null,
    ]);
    await storage.checkpointStore.set(RETENTION_SUBSCRIBER, 0);
    await app.runUntilIdle();
    expect(await rows()).toEqual(recorded);
  });

  it("forgets a declared category idle past its own retention, leaving the person's other data", async () => {
    const { app, run, advance, forgotten, storage, clock } = await setUp({}, categorized);
    const start = clock.now().getTime();
    await run("touchCustomer", "c-1");
    expect(await app.nextDueAt()).toEqual(new Date(start + 10 * DAY));
    await advance(11);
    expect(await forgotten()).toEqual([
      expect.objectContaining({
        personId: "c-1",
        reason: "retention",
        whole: false,
        categories: ["profile"],
      }),
    ]);
    expect(await storage.personalKeys.get("c-1", "profile")).toBeNull();
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect((await storage.persons.get("c-1"))?.forgottenAt).toBeNull();
    expect(await app.nextDueAt()).toBeNull();
  });

  it("forgets a category past its retention while another of the person is restricted", async () => {
    const { app, run, advance, forgotten, storage } = await setUp({}, categorized);
    await run("touchCustomer", "c-1");
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["default"] as never });
    await advance(11);
    expect(await forgotten()).toMatchObject([
      { personId: "c-1", reason: "retention", whole: false, categories: ["profile"] },
    ]);
    expect((await storage.personalKeys.list("c-1")).map(({ category }) => category)).toEqual([
      "default",
    ]);
    expect(await app.nextDueAt()).toBeNull();
  });

  it("leaves a restricted category alone past its retention, and forgets it once that restriction is lifted, whatever others stand", async () => {
    const { app, run, advance, forgotten } = await setUp({}, categorized);
    await run("touchCustomer", "c-1");
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["profile"] as never });
    await app.restrict("c-1", { ground: "legal-claims", categories: ["default"] as never });
    await advance(11);
    expect(await forgotten()).toEqual([]);
    expect(await app.nextDueAt()).toBeNull();
    await app.unrestrict("c-1", { notice: "given", ground: "accuracy-contested" });
    await app.runUntilIdle();
    expect(await forgotten()).toMatchObject([
      { personId: "c-1", reason: "retention", categories: ["profile"] },
    ]);
    expect(await app.nextDueAt()).toBeNull();
  });

  it("holds the app's retention of a person while any category of theirs is restricted, and no other category's own", async () => {
    const { app, run, advance, forgotten } = await setUp(retention, categorized);
    await run("touchCustomer", "c-1");
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["default"] as never });
    await advance(31);
    const profile = { reason: "retention", whole: false, categories: ["profile"] };
    expect(await forgotten()).toMatchObject([profile]);
    expect(await app.nextDueAt()).toBeNull();
    await app.unrestrict("c-1", { notice: "given" });
    await app.runUntilIdle();
    expect(await forgotten()).toMatchObject([profile, { reason: "retention", whole: true }]);
  });

  it("removes with a category past its retention a dead letter that holds it, what the letter holds of a restricted one included", async () => {
    const { app, run, advance, forgotten } = await setUp({}, categorized);
    await run("touchCustomer", "c-1");
    const commands = app.commands as unknown as Record<
      string,
      (payload: object, options: object) => Promise<unknown>
    >;
    await commands.remindCustomer?.(
      { customerId: "c-1", note: "contested", nickname: "Al" },
      { delay: "5d" },
    );
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["default"] as never });
    await advance(6);
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({ errorCode: "PROCESSING_RESTRICTED", restricted: true });
    await advance(5);
    expect(await app.deadLetters.list()).toEqual([]);
    expect(await forgotten()).toMatchObject([
      { categories: ["profile"], removedDeadLetters: [{ id: letter?.id }] },
    ]);
  });

  it("runs no retention without the setting or a declared category: nothing is recorded, due or forgotten", async () => {
    const { app, run, advance, reasons, storage } = await setUp({});
    await run("touchCustomer", "c-1");
    expect(await app.nextDueAt()).toBeNull();
    await advance(3_650);
    expect(await reasons()).toEqual([]);
    expect(await storage.persons.get("c-1")).toBeNull();
    expect((await app.getLag()).subscribers.map(({ subscriber }) => subscriber)).not.toContain(
      RETENTION_SUBSCRIBER,
    );
  });
});

describe("forget in a reaction", () => {
  it("forgets at a process's timeout, as the domain decides, unless the process completed first", async () => {
    const { run, advance, forgotten, storage } = await setUp({});
    await run("closeAccount", "c-1");
    await run("closeAccount", "c-2");
    await run("reopenAccount", "c-2");
    await advance(29);
    expect(await forgotten()).toEqual([]);
    await advance(2);
    expect(await forgotten()).toEqual([
      {
        personId: "c-1",
        reason: "requested",
        whole: true,
        categories: ["default"],
        retained: [],
        expired: [],
        fingerprints: [expect.any(String)],
        cancelledCommands: [],
        removedDeadLetters: [],
      },
    ]);
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    expect(await storage.personalKeys.get("c-2", "default")).not.toBeNull();
  });

  it("records the forgetting of a process's deadline, and of a policy's attempt that committed, once each, with the handler", async () => {
    const accesses: PersonalDataAccess[] = [];
    const { app, clock } = await createTestApp({
      registry,
      config: {
        runtime: { policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "1s" } } },
      },
      adapter: memory(),
      onPersonalDataAccess: ({ access }) => {
        accesses.push(access);
      },
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: { customerId: string }) => Promise<unknown>
    >;
    policyFailures = 1;
    await commands.requestErasure?.({ customerId: "c-1" });
    await app.runUntilIdle();
    await commands.closeAccount?.({ customerId: "c-2" });
    await app.runUntilIdle();
    clock.set(new Date(clock.now().getTime() + 31 * DAY));
    await app.runUntilIdle();
    expect(
      accesses
        .filter((access): access is ForgetAccess => access.operation === "forget")
        .map(({ outcome, personCount, detail }) => [outcome, personCount, detail?.handler]),
    ).toEqual([
      ["ok", 1, "customer.forgetOnErasureRequested"],
      ["ok", 1, "customer.erasure"],
    ]);
  });

  it("forgets once from a policy whose first attempt failed after forgetting", async () => {
    const { app, run, reasons, storage } = await setUp({
      runtime: { policies: { retry: { strategy: "fixed", maxAttempts: 3, baseDelay: "1s" } } },
    });
    policyFailures = 1;
    await run("requestErasure", "c-1");
    expect(policyFailures).toBe(0);
    expect(await reasons()).toEqual([["c-1", "requested"]]);
    expect(await storage.personalKeys.get("c-1", "default")).toBeNull();
    expect(await app.deadLetters.list()).toEqual([]);
    const [event] = (await app.events.read({ limit: 1000 })).filter(
      (stored) => stored.type === "PersonalDataForgotten",
    );
    const [cause] = (await app.events.read({ limit: 1000 })).filter(
      (stored) => stored.type === "ErasureRequested",
    );
    expect(event?.metadata).toMatchObject({
      causationId: cause?.id,
      correlationId: cause?.metadata.correlationId,
      depth: 1,
    });
  });
});
