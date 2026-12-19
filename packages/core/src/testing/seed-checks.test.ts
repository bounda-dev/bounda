import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../contracts/errors.ts";
import { memory } from "../memory/index.ts";
import type { EventPayloadArgs } from "../modules/payload.ts";
import type { ProcessStateArgs } from "../modules/process.ts";
import type { Registry } from "../modules/registry.ts";
import { createTestApp, type SeededEvent } from "./index.ts";
import { stamped } from "./stamped.ts";

const same = ({ state }: { readonly state: object }) => state;

const registry = stamped({
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Bill the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, person }: EventPayloadArgs) =>
            z.object({ customerId: person(z.string()), email: personal(z.string()) }),
          evolve: same,
        },
      },
      commands: {},
      policies: {},
      processes: {
        onboarding: {
          module: {
            config: ({ events }: { events: { customer: Record<string, string> } }) => ({
              startedBy: [events.customer.CustomerRegistered],
            }),
            state: ({ z, person, personal }: ProcessStateArgs) =>
              z.object({
                customerId: person(z.string()).nullable().default(null),
                email: personal(z.string()).nullable().default(null),
              }),
          },
          handlers: {},
          stateUpcasts: { upcasts: [(state: object) => state] },
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);

const registered = (rest: Partial<SeededEvent>): SeededEvent => ({
  aggregateType: "customer",
  aggregateId: "c-1",
  type: "CustomerRegistered",
  payload: { customerId: "c-1", email: "c-1@example.com" },
  ...rest,
});

// Refused before anything is written: the adapter holds nothing after.
const refusal = async (events: readonly SeededEvent[]): Promise<unknown> => {
  const adapter = memory();
  const error = await createTestApp({ registry, adapter, events }).catch((caught) => caught);
  const held = await (await adapter.createStorage()).eventStore.readAll({
    afterPosition: 0,
    limit: 10,
  });
  expect(held).toEqual([]);
  return error;
};

const refused = (...problems: string[]) =>
  new ConfigurationError(
    `createTestApp cannot store these events:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
  );

describe("createTestApp events of an aggregate renamed or retired", () => {
  it("stores a seed under any name the aggregate had, or a retired one's, and boots again over it", async () => {
    const renamed = stamped({
      ...registry,
      aggregates: {
        client: {
          ...registry.aggregates.customer,
          state: { initialState: {}, aggregateId: "customerId", formerly: ["customer"] },
          processes: {},
        },
      },
      retiredAggregates: { invoice: { state: { retired: true }, literals: {} } },
    } as unknown as Registry);
    const events = [
      registered({}),
      registered({ aggregateType: "client", aggregateId: "c-2" }),
      {
        aggregateType: "invoice",
        aggregateId: "i-1",
        type: "InvoiceSent",
        payload: { amount: 1 },
      },
    ];
    const adapter = memory();
    const first = await createTestApp({ registry: renamed, adapter, events });
    await first.app.stop();
    const again = await createTestApp({ registry: renamed, adapter, events });
    await again.app.stop();
    expect(
      (
        await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 10 })
      ).map(({ id, aggregateType }) => `${id}:${aggregateType}`),
    ).toEqual(["seed-1:customer", "seed-2:customer", "seed-3:invoice"]);
  });
});

describe("createTestApp events of a process renamed or retired", () => {
  const customer = registry.aggregates.customer as unknown as {
    readonly processes: { readonly onboarding: { readonly module: object } };
  };
  const { onboarding } = customer.processes;
  // `customer` is `client` now, its `signup` process `onboarding`, and `welcome` retired.
  const renamed = stamped({
    ...registry,
    aggregates: {
      client: {
        ...registry.aggregates.customer,
        state: { initialState: {}, aggregateId: "customerId", formerly: ["customer"] },
        processes: {
          onboarding: {
            ...onboarding,
            module: {
              ...onboarding.module,
              config: ({ events }: { events: { client: Record<string, string> } }) => ({
                startedBy: [events.client.CustomerRegistered],
              }),
              formerly: ["signup"],
            },
          },
        },
        retiredProcesses: { welcome: { retired: true } },
      },
    },
  } as unknown as Registry);
  const instance = (aggregateType: string, aggregateId: string): SeededEvent => ({
    aggregateType,
    aggregateId,
    type: "ProcessHandled",
    payload: { state: { note: `${aggregateId} rang` }, eventId: "e-1", eventType: "X" },
    marks: { fields: ["note"] },
  });

  it("stores a seed under any name its aggregate and key had, or a retired process's, records the marks it gives, and boots again over it", async () => {
    const events = [
      instance("process:customer.signup", "c-1"),
      instance("process:client.onboarding", "c-2"),
      instance("process:client.welcome", "c-3"),
    ];
    const adapter = memory();
    const first = await createTestApp({ registry: renamed, adapter, events });
    await first.app.stop();
    const again = await createTestApp({ registry: renamed, adapter, events });
    await again.app.stop();

    const storage = await adapter.createStorage();
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 })).map(
        ({ id, aggregateType }) => `${id}:${aggregateType}`,
      ),
    ).toEqual([
      "seed-1:process:customer.signup",
      "seed-2:process:customer.signup",
      "seed-3:process:customer.welcome",
    ]);
    expect(
      (await storage.eventStore.marksOf())
        .filter(({ type, marks }) => type === "ProcessHandled" && marks?.fields.includes("note"))
        .map(({ aggregateType }) => aggregateType)
        .sort(),
    ).toEqual(["process:customer.signup", "process:customer.welcome"]);
  });

  it("refuses a key no process of the aggregate had", async () => {
    const error = await createTestApp({
      registry: renamed,
      adapter: memory(),
      events: [instance("process:customer.onboard", "c-1")],
    }).catch((caught) => caught);
    expect(error).toEqual(
      refused(
        'seed-1 (process:customer.onboard.ProcessHandled of process:customer.onboard:c-1) names the process "customer.onboard", which the registry does not have',
      ),
    );
  });
});

describe("createTestApp events that no version could have stored", () => {
  it("refuses an aggregate the registry does not have", async () => {
    expect(await refusal([registered({ aggregateType: "custmer" })])).toEqual(
      refused(
        'seed-1 (custmer.CustomerRegistered of custmer:c-1) names the aggregate "custmer", which the registry does not have',
      ),
    );
  });

  it("refuses a schema version that is not a positive integer", async () => {
    const label = (n: number) => `seed-${n} (customer.CustomerRegistered of customer:c-1)`;
    expect(
      await refusal([
        registered({ schemaVersion: 0 }),
        registered({ schemaVersion: 1.5 }),
        registered({ schemaVersion: -1 }),
        registered({ schemaVersion: 1 }),
      ]),
    ).toEqual(
      refused(
        `${label(1)} has the schema version 0, which is no positive integer`,
        `${label(2)} has the schema version 1.5, which is no positive integer`,
        `${label(3)} has the schema version -1, which is no positive integer`,
      ),
    );
  });

  it("refuses marks no schema could have given, and a person they do not name", async () => {
    const label = (n: number) => `seed-${n} (customer.CustomerRegistered of customer:c-1)`;
    expect(
      await refusal([
        registered({ person: "c-1" }),
        registered({ payload: "c-1@example.com", marks: { fields: ["email"] } }),
        registered({ marks: { person: "customerId", fields: ["email", "email", "customerId"] } }),
        registered({
          marks: { fields: ["email"], categories: { email: "health", phone: "default" } },
        }),
        registered({ marks: { person: "phone", fields: ["email"] } }),
        registered({ marks: { person: "customerId", fields: ["email"] }, person: "c-2" }),
        registered({ marks: { person: "customerId", fields: ["email"] }, person: "c-1" }),
        registered({ payload: {}, marks: { person: "customerId", fields: ["email"] } }),
      ]),
    ).toEqual(
      refused(
        `${label(1)} names the person "c-1" without marks: an event names whom its marks name`,
        `${label(2)} has marks, but its payload is no object, whose fields they could mark`,
        `${label(3)} marks "email" personal twice`,
        `${label(3)} marks "customerId" both person and personal`,
        `${label(4)} seals "email" in the category "health", which bounda.personal-data.ts neither declares nor retires`,
        `${label(4)} gives "phone" a category, but does not mark it`,
        `${label(5)} names no person in "phone"`,
        `${label(6)} names the person "c-2", but its marks name "c-1"`,
        `${label(8)} names no person in "customerId"`,
      ),
    );
  });

  it("refuses on a process's stream a process the registry does not have, a type no lifecycle has, a begin, a state type without a state, and a version the runtime never wrote another in", async () => {
    const onboarding = "process:customer.onboarding";
    const lifecycle = (rest: Partial<SeededEvent>): SeededEvent => ({
      aggregateType: onboarding,
      aggregateId: "c-1",
      type: "ProcessStarted",
      payload: { state: {}, eventId: "e-1", timeoutAt: "2026-02-01T00:00:00.000Z" },
      ...rest,
    });
    const label = (n: number, type = "ProcessStarted", stream = onboarding) =>
      `seed-${n} (${stream}.${type} of ${stream}:c-1)`;
    expect(
      await refusal([
        lifecycle({ aggregateType: "process:customer.onboard" }),
        lifecycle({ type: "CustomerRegistered" }),
        lifecycle({ begins: true }),
        lifecycle({ type: "ProcessHandled", payload: { eventId: "e-1" } }),
        lifecycle({ type: "ProcessCompleted", payload: { eventId: "e-1" }, schemaVersion: 2 }),
        lifecycle({ type: "ProcessCompleted", payload: { eventId: "e-1" }, schemaVersion: 1 }),
        lifecycle({ type: "ProcessTimedOut", payload: { state: {} }, schemaVersion: 2 }),
      ]),
    ).toEqual(
      refused(
        `${label(1, "ProcessStarted", "process:customer.onboard")} names the process "customer.onboard", which the registry does not have`,
        `${label(2, "CustomerRegistered")} is no lifecycle event of a process`,
        `${label(3)} begins its stream, which no lifecycle event of a process does`,
        `${label(4, "ProcessHandled")} carries the process's state, but its payload holds no object as "state"`,
        `${label(5, "ProcessCompleted")} has the schema version 2, but the runtime writes a ProcessCompleted only in 1`,
      ),
    );
  });

  it("refuses marks on a process's state that name nobody while it holds something personal, or another person than the one given", async () => {
    const onboarding = "process:customer.onboarding";
    const handled = (state: object, rest: Partial<SeededEvent> = {}): SeededEvent => ({
      aggregateType: onboarding,
      aggregateId: "c-1",
      type: "ProcessHandled",
      payload: { state, eventId: "e-1", eventType: "CustomerRegistered" },
      marks: { person: "customerId", fields: ["email"] },
      ...rest,
    });
    const label = (n: number) => `seed-${n} (${onboarding}.ProcessHandled of ${onboarding}:c-1)`;
    expect(
      await refusal([
        handled({ customerId: null, email: "c-1@example.com" }),
        handled({ customerId: "c-1", email: "c-1@example.com" }, { person: "c-2" }),
        handled({ customerId: null, email: null }, { person: "c-1" }),
        { ...handled({}), payload: { eventId: "e-1" } },
      ]),
    ).toEqual(
      refused(
        `${label(1)} names no person in "customerId"`,
        `${label(2)} names the person "c-2", but its marks name "c-1"`,
        `${label(3)} names the person "c-1", but its marks name nobody`,
        `${label(4)} carries the process's state, but its payload holds no object as "state"`,
        `${label(4)} has marks, but carries no state, whose fields they could mark`,
      ),
    );
  });

  it("accepts a process's state that names nobody yet, its version up to the state's, and the instance as the person of a state that marks no person field", async () => {
    const onboarding = "process:customer.onboarding";
    const { app } = await createTestApp({
      registry,
      events: [
        {
          aggregateType: onboarding,
          aggregateId: "c-1",
          type: "ProcessStarted",
          payload: { state: { customerId: null, email: null }, eventId: "e-1" },
          marks: { person: "customerId", fields: ["email"] },
          schemaVersion: 2,
        },
        {
          aggregateType: onboarding,
          aggregateId: "c-2",
          type: "ProcessStarted",
          payload: { state: { email: "c-2@example.com" }, eventId: "e-2" },
          marks: { fields: ["email"] },
          person: "c-2",
        },
      ],
    });
    await app.stop();
  });

  it("accepts marks of an event that holds none of the fields they mark, naming its stream's id", async () => {
    const { app } = await createTestApp({
      registry,
      events: [
        registered({ payload: { customerId: "c-1" }, marks: { fields: ["email"] }, person: "c-1" }),
      ],
    });
    await app.stop();
  });

  it("accepts a seed whose marks name a declared category and the person given", async () => {
    const { app } = await createTestApp({
      registry,
      events: [
        registered({
          marks: { person: "customerId", fields: ["email"], categories: { email: "invoices" } },
          person: "c-1",
        }),
      ],
    });
    await app.stop();
  });
});
