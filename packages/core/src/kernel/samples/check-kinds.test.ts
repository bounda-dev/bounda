import { describe, expect, it } from "vitest";
import { testCommand, testContext } from "../../adapter/testing/fixtures.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { checkStoredSamples } from "./check.ts";
import { STORED_SAMPLES_FORMAT, STORED_SAMPLES_VERSION } from "./format.ts";

const same = ({ state }: { readonly state: object }) => state;

// How a later version of the state and the command differs from the captured one: the field it
// adds, and what reads the old ones into it.
type Change = "none" | "required" | "upcasted" | "throws" | "reads-context";

// What `stateSample` and `commandSample` hold, which an upcast reading its context must be given.
const READ = {
  type: "ProcessStarted",
  aggregateId: "c-1",
  timestamp: "2026-01-01T00:00:00.000Z",
};
const COMMAND_READ = { ...READ, type: "GreetCustomer" };

const upcastsOf = (change: Change, field: string) => {
  if (change === "reads-context") {
    return [
      (old: object, context: Record<string, unknown>) => {
        const expected = field === "times" ? COMMAND_READ : { ...READ, version: 1 };
        for (const [key, value] of Object.entries(expected)) {
          if (context[key] !== value) throw new Error(`${key} was ${String(context[key])}`);
        }
        return { ...old, [field]: 0 };
      },
    ];
  }
  if (change === "upcasted") return [(old: object) => ({ ...old, [field]: 0 })];
  if (change === "throws") {
    return [
      () => {
        throw new Error("boom");
      },
    ];
  }
  return undefined;
};

interface RegistryOptions {
  readonly state?: Change;
  readonly command?: Change;
  // Whether the aggregate, the process and the command were named differently before.
  readonly renamed?: boolean;
}

const registryOf = ({
  state = "none",
  command = "none",
  renamed = false,
}: RegistryOptions = {}) => {
  const stateUpcasts = upcastsOf(state, "count");
  const commandUpcasts = upcastsOf(command, "times");
  return stamped({
    aggregates: {
      customer: {
        state: renamed
          ? { initialState: {}, formerly: ["client"], aggregateId: "clientId" }
          : { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({ email: personal(z.string()), name: notPersonal(z.string()) }),
            evolve: same,
          },
        },
        upcasts: {},
        retired: {},
        commands: {
          greetCustomer: {
            module: {
              payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  greeting: personal(z.string()),
                  ...(command === "none" ? {} : { times: notPersonal(z.number()) }),
                }),
              handler: () => [],
            },
            ...(commandUpcasts === undefined && !renamed
              ? {}
              : {
                  upcasts: {
                    ...(commandUpcasts === undefined ? {} : { upcasts: commandUpcasts }),
                    ...(renamed ? { formerly: ["WelcomeCustomer"] } : {}),
                  },
                }),
          },
        },
        policies: {},
        retiredProcesses: { welcome: { retired: true } },
        processes: {
          onboarding: {
            module: {
              config: ({ events }: { events: { customer: Record<string, string> } }) => ({
                startedBy: [events.customer.CustomerRegistered],
              }),
              ...(renamed ? { formerly: ["welcomeFlow"] } : {}),
              state: ({ z, personal, notPersonal }: ProcessStateArgs) =>
                z.object({
                  note:
                    state === "required"
                      ? notPersonal(z.number()).default(0)
                      : notPersonal(z.string()).default(""),
                  email: personal(z.string()).optional(),
                }),
            },
            stateUpcasts: stateUpcasts === undefined ? undefined : { upcasts: stateUpcasts },
            handlers: {},
          },
        },
      },
    },
    retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
    readModels: {},
  } as unknown as Registry);
};

const file = (rest: object) => ({
  format: STORED_SAMPLES_FORMAT,
  version: STORED_SAMPLES_VERSION,
  events: [],
  processStates: [],
  scheduledCommands: [],
  ...rest,
});

const stateSample = (rest: object = {}) => ({
  aggregateType: "customer",
  process: "onboarding",
  schemaVersion: 1,
  ...READ,
  version: 1,
  state: { note: "hi", email: null },
  ...rest,
});

const commandSample = (rest: object = {}) => ({
  type: "GreetCustomer",
  schemaVersion: 1,
  aggregateId: "c-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  payload: { customerId: "c-1", greeting: null },
  ...rest,
});

const problemsOf = (samples: object, options?: RegistryOptions) =>
  checkStoredSamples({ registry: registryOf(options), samples: file(samples) });

describe("checkStoredSamples, process states", () => {
  it("reads a state with its sealed values as null", () => {
    expect(problemsOf({ processStates: [stateSample()] })).toEqual([]);
  });

  it("reports a process nobody declares as unknown", () => {
    expect(
      problemsOf({
        processStates: [stateSample({ process: "gone" }), stateSample({ aggregateType: "ghost" })],
      }),
    ).toMatchObject([
      {
        kind: "processState",
        aggregateType: "customer",
        type: "gone",
        reason: "unknown",
        index: 0,
      },
      { aggregateType: "ghost", reason: "unknown", index: 1 },
    ]);
  });

  it("reads the state of a retired process, or of a retired aggregate's, as stored", () => {
    expect(
      problemsOf({
        processStates: [
          stateSample({ process: "welcome", state: { anything: 1 } }),
          stateSample({ aggregateType: "invoice", process: "billing", state: { anything: 1 } }),
        ],
      }),
    ).toEqual([]);
  });

  it("reads a state stored under a former process key or a former aggregate name", () => {
    expect(
      problemsOf(
        {
          processStates: [
            stateSample({ process: "welcomeFlow" }),
            stateSample({ aggregateType: "client" }),
            stateSample({ aggregateType: "client", process: "welcomeFlow" }),
          ],
        },
        { renamed: true },
      ),
    ).toEqual([]);
  });

  it("reports a former process key once the code no longer declares it", () => {
    expect(problemsOf({ processStates: [stateSample({ process: "welcomeFlow" })] })).toMatchObject([
      { kind: "processState", type: "welcomeFlow", reason: "unknown" },
    ]);
  });

  it("reports a version past the current one as ahead", () => {
    expect(problemsOf({ processStates: [stateSample({ schemaVersion: 2 })] })).toMatchObject([
      { kind: "processState", reason: "ahead", schemaVersion: 2 },
    ]);
  });

  it("reports an upcast that throws, naming the step", () => {
    const [problem] = problemsOf({ processStates: [stateSample()] }, { state: "throws" });
    expect(problem).toMatchObject({ kind: "processState", reason: "upcast" });
    expect(problem?.message).toContain("boom");
  });

  it("hands an upcast the context of the lifecycle event that held the state", () => {
    expect(problemsOf({ processStates: [stateSample()] }, { state: "reads-context" })).toEqual([]);
    for (const wrong of [
      { type: "ProcessHandled" },
      { aggregateId: "c-2" },
      { timestamp: "2026-01-02T00:00:00.000Z" },
      { version: 2 },
    ]) {
      expect(
        problemsOf({ processStates: [stateSample(wrong)] }, { state: "reads-context" }),
      ).toMatchObject([{ kind: "processState", reason: "upcast" }]);
    }
  });

  it("reports the field of the current schema a state no longer fits", () => {
    expect(problemsOf({ processStates: [stateSample()] }, { state: "required" })).toMatchObject([
      { kind: "processState", type: "onboarding", reason: "schema", path: "note" },
    ]);
  });

  it("reads an old state through the upcasts", () => {
    expect(problemsOf({ processStates: [stateSample()] }, { state: "upcasted" })).toEqual([]);
  });
});

describe("checkStoredSamples, scheduled commands", () => {
  it("reads a command with its sealed values as null", () => {
    expect(problemsOf({ scheduledCommands: [commandSample()] })).toEqual([]);
  });

  it("reports a command nobody declares as unknown", () => {
    expect(problemsOf({ scheduledCommands: [commandSample({ type: "Gone" })] })).toMatchObject([
      { kind: "scheduledCommand", type: "Gone", reason: "unknown", index: 0 },
    ]);
  });

  it("reads a command stored under a former name", () => {
    expect(
      problemsOf(
        { scheduledCommands: [commandSample({ type: "WelcomeCustomer" })] },
        { renamed: true },
      ),
    ).toEqual([]);
  });

  it("reports a former command name once the code no longer declares it", () => {
    expect(
      problemsOf({ scheduledCommands: [commandSample({ type: "WelcomeCustomer" })] }),
    ).toMatchObject([{ kind: "scheduledCommand", type: "WelcomeCustomer", reason: "unknown" }]);
  });

  it("reports a version past the current one as ahead", () => {
    expect(problemsOf({ scheduledCommands: [commandSample({ schemaVersion: 4 })] })).toMatchObject([
      { kind: "scheduledCommand", reason: "ahead", schemaVersion: 4 },
    ]);
  });

  it("hands an upcast the stored command's type, aggregate and time", () => {
    expect(
      problemsOf({ scheduledCommands: [commandSample()] }, { command: "reads-context" }),
    ).toEqual([]);
    for (const wrong of [{ aggregateId: "c-2" }, { timestamp: "2026-01-02T00:00:00.000Z" }]) {
      expect(
        problemsOf({ scheduledCommands: [commandSample(wrong)] }, { command: "reads-context" }),
      ).toMatchObject([{ kind: "scheduledCommand", reason: "upcast" }]);
    }
  });

  it("reports an upcast that throws", () => {
    expect(
      problemsOf({ scheduledCommands: [commandSample()] }, { command: "throws" }),
    ).toMatchObject([{ kind: "scheduledCommand", reason: "upcast" }]);
  });

  it("reports the field of the current schema a command lacks", () => {
    expect(
      problemsOf({ scheduledCommands: [commandSample()] }, { command: "required" }),
    ).toMatchObject([
      { kind: "scheduledCommand", type: "GreetCustomer", reason: "schema", path: "times" },
    ]);
  });
});

describe("checkStoredSamples, from a capture", () => {
  const captured = async () => {
    const adapter = memory();
    const { scheduler } = await adapter.createStorage();
    await scheduler.schedule({
      dedupeKey: "k",
      command: {
        ...testCommand("c-1", { customerId: "c-1", greeting: "hi" }),
        type: "GreetCustomer",
      },
      executeAt: new Date("2026-03-01T00:00:00.000Z"),
      scheduledAt: new Date("2026-02-01T00:00:00.000Z"),
      schemaVersion: 1,
      context: testContext,
      persons: [{ person: "c-1", fingerprint: null }],
    });
    const { app } = await createTestApp({
      registry: registryOf(),
      adapter,
      events: [
        {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "CustomerRegistered",
          payload: { email: "ada@example.com", name: "Ada" },
          marks: { fields: ["email"] },
          person: "c-1",
        },
        {
          aggregateType: "process:customer.onboarding",
          aggregateId: "c-1",
          type: "ProcessStarted",
          payload: { state: { note: "hi", email: "ada@example.com" }, eventId: "e-1" },
          marks: { fields: ["email"] },
          person: "c-1",
        },
      ],
    });
    try {
      return await app.captureStoredSamples();
    } finally {
      await app.stop();
    }
  };

  const checked = async (options?: RegistryOptions) =>
    checkStoredSamples({
      registry: registryOf(options),
      samples: {
        ...(await captured()),
        format: STORED_SAMPLES_FORMAT,
        version: STORED_SAMPLES_VERSION,
      },
    });

  it("finds nothing wrong while the code is the one that was captured", async () => {
    expect(await checked()).toEqual([]);
  });

  it("names the kind, type, version and field a changed schema refuses", async () => {
    expect(await checked({ state: "required", command: "required" })).toMatchObject([
      {
        kind: "processState",
        type: "onboarding",
        schemaVersion: 1,
        reason: "schema",
        path: "note",
      },
      {
        kind: "scheduledCommand",
        type: "GreetCustomer",
        schemaVersion: 1,
        reason: "schema",
        path: "times",
      },
    ]);
  });

  it("names the kind and version of an upcast that fails", async () => {
    expect(await checked({ state: "throws", command: "throws" })).toMatchObject([
      { kind: "processState", reason: "upcast", schemaVersion: 1 },
      { kind: "scheduledCommand", reason: "upcast", schemaVersion: 1 },
    ]);
  });

  it("reads what a changed upcaster still reads", async () => {
    expect(await checked({ state: "upcasted", command: "upcasted" })).toEqual([]);
  });
});
