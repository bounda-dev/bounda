import { afterEach, describe, expect, it } from "vitest";
import { PROCESSING_RESTRICTED } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ReactionForgetFunction } from "../../modules/policy.ts";
import type { ProcessAfterFunction, ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

const DAY = 86_400_000;

interface StepArgs {
  readonly aggregateId: string;
  readonly state: object;
  readonly forget: ReactionForgetFunction;
  readonly after: ProcessAfterFunction;
}

let failingVisits = false;
let steps: string[] = [];

const command = (event: string, payload: object = {}) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, (payload: object) => unknown> }) => [
      events[event]?.(payload),
    ],
  },
});

const empty = { payload: ({ z }: EventPayloadArgs) => z.object({}), evolve: () => ({}) };
const noted = {
  payload: ({ z, personal }: EventPayloadArgs) => z.object({ note: personal(z.string()) }),
  evolve: () => ({}),
};

// Forgets a customer 30 days after they close their account unless they reopen it: at its timeout,
// or at a deadline each visit puts off.
const registry = stamped({
  personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: {} },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: noted,
        accountClosed: empty,
        accountReopened: empty,
        accountVisited: empty,
        complaintMade: noted,
      },
      commands: {
        register: command("customerRegistered", { note: "vip" }),
        close: command("accountClosed"),
        reopen: command("accountReopened"),
        visit: command("accountVisited"),
        complain: command("complaintMade", { note: "too slow" }),
      },
      policies: {},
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
          handlers: {
            customer: {
              accountVisited: {
                handler: () => {
                  if (failingVisits) throw new Error("no visits");
                  steps.push("visited");
                  return {};
                },
              },
              complaintMade: {
                handler: () => {
                  steps.push("complained");
                  return {};
                },
              },
            },
          },
          deadlines: {
            timeout: {
              handler: async ({ aggregateId, forget }: StepArgs) => {
                await forget(aggregateId);
                steps.push("timed out");
              },
            },
          },
        },
        dormancy: {
          module: {
            config: () => ({ startedBy: ["customer.CustomerRegistered"], timeout: "3650d" }),
            state: ({ z, deadline }: ProcessStateArgs) => z.object({ dormant: deadline() }),
          },
          handlers: {
            customer: {
              accountVisited: { handler: ({ after }: StepArgs) => ({ dormant: after("100d") }) },
            },
          },
          deadlines: {
            dormant: {
              handler: async ({ aggregateId, forget }: StepArgs) => {
                await forget(aggregateId);
                steps.push("dormant");
                return { dormant: null };
              },
            },
          },
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  failingVisits = false;
  steps = [];
  for (const stop of stops.splice(0)) await stop();
});

const setUp = async () => {
  const { app, clock } = await createTestApp({
    registry,
    adapter: memory(),
    config: { runtime: { processes: { retry: { strategy: "none" } } } },
  });
  stops.push(() => app.stop());
  const commands = app.commands as unknown as Record<
    string,
    (payload: object, options?: object) => Promise<unknown>
  >;
  // On a basis, as for a customer who comes back while their processing is restricted.
  const send = (name: string) =>
    commands[name]?.({ customerId: "c-1" }, { processRestricted: "consent" });
  await send("register");
  await app.runUntilIdle();
  return {
    app,
    send,
    run: async (name: string) => {
      await send(name);
      await app.runUntilIdle();
    },
    pass: async (days: number) => {
      clock.set(new Date(clock.now().getTime() + days * DAY));
      await app.runUntilIdle();
    },
    restrict: async () => {
      await app.restrict("c-1", { ground: "legal-claims" });
      await app.runUntilIdle();
    },
    lift: async () => {
      await app.unrestrict("c-1", { notice: "given" });
      await app.runUntilIdle();
    },
    types: async (aggregateType: string) =>
      (await app.events.read({ limit: 200 }))
        .filter((event) => event.aggregateType === aggregateType)
        .map(({ type }) => type),
    forgotten: async () =>
      (await app.events.read({ limit: 200 })).filter(({ type }) => type === "PersonalDataForgotten")
        .length,
    letters: async () =>
      (await app.deadLetters.list({ status: "failed" })).map(({ errorCode }) => errorCode),
  };
};

describe("a process a restriction held past its deadline", () => {
  it("forgets nobody who came back meanwhile, though their coming back completes it only once lifted", async () => {
    const { run, pass, restrict, lift, forgotten, letters, types } = await setUp();
    await run("close");
    await restrict();
    await pass(31);
    expect(await letters()).toEqual([PROCESSING_RESTRICTED]);
    await run("reopen");
    await lift();
    expect(await letters()).toEqual([]);
    await pass(60);
    expect(await forgotten()).toBe(0);
    expect((await types("process:customer.erasure")).at(-1)).toBe("ProcessCompleted");
  });

  it("forgets nobody whose coming back was not delivered yet when the restriction was lifted", async () => {
    const { run, send, pass, restrict, lift, forgotten } = await setUp();
    await run("close");
    await restrict();
    await pass(31);
    await send("reopen");
    await lift();
    expect(await forgotten()).toBe(0);
  });

  it("runs the deadline after what arrived, once, when it is still due", async () => {
    const { run, pass, restrict, lift, forgotten, letters } = await setUp();
    await run("close");
    await restrict();
    await pass(31);
    await run("visit");
    await lift();
    expect(steps).toEqual(["visited", "timed out"]);
    expect(await forgotten()).toBe(1);
    expect(await letters()).toEqual([]);
  });

  it("leaves a deadline that what arrived put off for when it comes due", async () => {
    const { run, pass, restrict, lift, forgotten } = await setUp();
    await run("visit");
    await restrict();
    await pass(101);
    await run("visit");
    await lift();
    expect(await forgotten()).toBe(0);
    await pass(98);
    expect(await forgotten()).toBe(0);
    await pass(3);
    expect(await forgotten()).toBe(1);
  });

  it("puts off a deadline that came due while an event was the step it was held on", async () => {
    const { run, pass, restrict, lift, forgotten, letters } = await setUp();
    await run("close");
    await restrict();
    await run("complain");
    expect(await letters()).toEqual([PROCESSING_RESTRICTED]);
    await pass(31);
    await run("reopen");
    await lift();
    expect(steps).toEqual(["complained"]);
    expect(await forgotten()).toBe(0);
  });

  it("still puts its deadline off when what arrived first fails for a reason of its own", async () => {
    const { app, run, pass, restrict, lift, forgotten, letters } = await setUp();
    await run("close");
    await restrict();
    await pass(31);
    failingVisits = true;
    await run("visit");
    await run("reopen");
    await lift();
    expect(await letters()).toHaveLength(1);
    expect(await letters()).not.toEqual([PROCESSING_RESTRICTED]);
    failingVisits = false;
    const [letter] = await app.deadLetters.list({ status: "failed" });
    await app.deadLetters.retry(letter?.id ?? "");
    await app.runUntilIdle();
    expect(steps).toEqual(["visited"]);
    expect(await forgotten()).toBe(0);
  });
});
