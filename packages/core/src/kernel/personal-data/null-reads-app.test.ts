import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { Config } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { ledgerFor } from "../test-support.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");

interface Given {
  readonly consent: boolean;
  readonly email: string | null;
}

// What an upcast makes of an email it lowers: one that reads a forgotten email as `null`, one that
// cannot, and one that cannot either, checking what it reads as a schema's parse does.
const LOWERED = {
  careful: (email: string | null) => email?.toLowerCase() ?? null,
  careless: (email: string | null) => (email as string).toLowerCase(),
  checking: (email: string | null) => {
    if (typeof email !== "string") throw new TypeError("not an email");
    return email.toLowerCase();
  },
};

// The email given with the consent to use it, lowered since where that consent is given.
const registryOf = (lowered: keyof typeof LOWERED): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          emailGiven: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                consent: notPersonal(z.boolean()),
                email: personal(z.string()).nullable(),
              }),
            evolve: ({ state }: { readonly state: object }) => state,
          },
        },
        upcasts: {
          emailGiven: {
            upcasts: [
              ({ consent, email }: Given) => ({
                consent,
                email: consent ? LOWERED[lowered](email) : null,
              }),
            ],
          },
        },
        commands: {
          giveEmail: {
            module: {
              payload: ({ z, notPersonal, personal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), email: personal(z.string()) }),
              handler: ({
                command: { payload },
                events,
              }: {
                readonly command: { readonly payload: { readonly email: string } };
                readonly events: Record<string, (payload: unknown) => unknown>;
              }) => [events.emailGiven?.({ consent: true, email: payload.email })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {
      customers: {
        view: {
          fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().notPersonal() }),
          holdsPersonalData: false,
        },
        projections: { customer: { emailGiven: { project: () => undefined } } },
        queries: {},
      },
    },
  } as unknown as Registry);

const REFUSAL =
  'An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n- customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1';

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const configOf = (adapter: Adapter) =>
  ({
    storage: adapter,
    runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" } } },
  }) as Config;

// A store an app that reads `null` wrote an email to.
const written = async (): Promise<Adapter> => {
  const adapter = memory();
  const app = await createApp({
    registry: registryOf("careful"),
    config: configOf(adapter),
    ids: createSequentialIdGenerator({ prefix: "app" }),
    clock: createFixedClock(START),
  });
  stops.push(() => app.stop());
  await (
    app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>
  ).giveEmail?.({ customerId: "c-1", email: "Ann@Example.com" });
  await app.runUntilIdle();
  await app.stop();
  return adapter;
};

describe("an upcast that cannot read null in a field marked personal", () => {
  it("refuses a test app, and starts one whose upcast reads it", async () => {
    await expect(createTestApp({ registry: registryOf("careless") })).rejects.toThrow(
      new ConfigurationError(REFUSAL),
    );
    const { app } = await createTestApp({ registry: registryOf("careful") });
    stops.push(() => app.stop());
  });

  it("refuses a test app whose upcast checks it reads a string", async () => {
    await expect(createTestApp({ registry: registryOf("checking") })).rejects.toThrow(
      new ConfigurationError(REFUSAL),
    );
  });

  it("refuses a rebuild of a read model, and rebuilds it with an upcast that reads it", async () => {
    const adapter = await written();
    const rebuild = (careless: boolean) =>
      rebuildReadModel({
        registry: registryOf(careless ? "careless" : "careful"),
        config: configOf(adapter),
        name: "customers",
      });

    await expect(rebuild(true)).rejects.toThrow(new ConfigurationError(REFUSAL));
    await expect(rebuild(false)).resolves.toBeDefined();
  });

  it("refuses a prune of the forget ledger, and prunes it with an upcast that reads it", async () => {
    const adapter = await written();
    // An intention left in the ledger, which only the database tells whether it was applied.
    await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "e-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    const prune = (careless: boolean) =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: registryOf(careless ? "careless" : "careful"),
        config: configOf(adapter),
        now: new Date(START.getTime() + 32 * 86_400_000),
      });

    await expect(prune(true)).rejects.toThrow(new ConfigurationError(REFUSAL));
    await expect(prune(false)).resolves.toBeDefined();
  });
});

const CONTACT_CATEGORY = {
  laws: ["gdpr"],
  automatedDecisions: {},
  categories: {
    contact: {
      basis: "contract",
      retention: "2y",
      purposes: ["Reach the customer"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    },
  },
};

interface Contact {
  readonly name: string | null;
  readonly phone: string | null;
  readonly email: string | null;
}

// A name and the phone and email that reach its holder, both in `contact`, and since version 2
// whether they can be reached, as an upcast that reads both `null` at once tells it or not.
const contactRegistryOf = (careful: boolean): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactGiven: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                name: personal(z.string()).nullable(),
                phone: personal(z.string(), { category: "contact" as never }).nullable(),
                email: personal(z.string(), { category: "contact" as never }).nullable(),
                reachable: notPersonal(z.boolean()),
              }),
            evolve: ({ state }: { readonly state: object }) => state,
          },
        },
        upcasts: {
          contactGiven: {
            upcasts: [
              ({ name, phone, email }: Contact) => ({
                name,
                phone,
                email,
                reachable:
                  name === null
                    ? false
                    : (careful ? (phone ?? email ?? "") : (phone ?? (email as string))).length > 0,
              }),
            ],
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
    personalData: CONTACT_CATEGORY,
  } as unknown as Registry);

describe("an upcast that cannot read null in the fields of a category together", () => {
  it("refuses a test app, and starts one whose upcast reads them", async () => {
    await expect(createTestApp({ registry: contactRegistryOf(false) })).rejects.toThrow(
      new ConfigurationError(
        'An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n- customer.ContactGiven: its upcaster from version 1 throws when "email", "phone" are null in an event stored in version 1',
      ),
    );
    const { app } = await createTestApp({ registry: contactRegistryOf(true) });
    stops.push(() => app.stop());
  });
});

// The names an app declares the aggregate and its process under, with those they had before.
interface Names {
  readonly aggregate: string;
  readonly aggregateFormerly?: readonly string[];
  readonly key: string;
  readonly formerly?: readonly string[];
}

const NOW: Names = { aggregate: "customer", key: "onboarding" };

// A customer onboarded by a process whose state holds what `state` gives, upcast by `upcasts`.
const onboardingRegistryOf = (
  { aggregate, aggregateFormerly, key, formerly }: Names,
  state: (args: ProcessStateArgs) => unknown,
  upcasts?: readonly ((state: never) => unknown)[],
): Registry =>
  stamped({
    aggregates: {
      [aggregate]: {
        state: {
          initialState: {},
          aggregateId: "customerId",
          ...(aggregateFormerly === undefined ? {} : { formerly: aggregateFormerly }),
        },
        events: {
          customerJoined: { evolve: ({ state: held }: { readonly state: object }) => held },
        },
        commands: {},
        policies: {},
        processes: {
          [key]: {
            module: {
              config: ({
                events,
              }: {
                events: Record<string, Record<"CustomerJoined", string>>;
              }) => ({ startedBy: [events[aggregate]?.CustomerJoined] }),
              state,
              ...(formerly === undefined ? {} : { formerly }),
            },
            handlers: {},
            ...(upcasts === undefined ? {} : { stateUpcasts: { upcasts } }),
          },
        },
      },
    },
    readModels: {},
  } as unknown as Registry);

interface Onboarded {
  readonly email: string | null;
  readonly customerId: string | null;
}

describe("a state's upcast that cannot read null in a field its state marked before", () => {
  it.each([
    ["", NOW, NOW],
    [
      " under the process's former key",
      { ...NOW, key: "signup" },
      { ...NOW, formerly: ["signup"] },
    ],
    [
      " under its aggregate's former name",
      { ...NOW, aggregate: "client" },
      { ...NOW, aggregateFormerly: ["client"] },
    ],
  ])(
    "refuses an app over a store an app that marked it wrote to%s, and starts one whose upcast reads it",
    async (_under, before, after) => {
      const adapter = memory();
      const marked = await createApp({
        registry: onboardingRegistryOf(before, ({ z, personal, person }) =>
          z.object({
            email: personal(z.string()).nullable().default(null),
            customerId: person(z.string()).nullable().default(null),
          }),
        ),
        config: configOf(adapter),
      });
      await marked.stop();
      const domained = (domain: (email: string | null) => string | null) =>
        createApp({
          registry: onboardingRegistryOf(
            after,
            ({ z, notPersonal, person }) =>
              z.object({
                domain: notPersonal(z.string()).nullable().default(null),
                customerId: person(z.string()).nullable().default(null),
              }),
            [({ email, customerId }: Onboarded) => ({ domain: domain(email), customerId })],
          ),
          config: configOf(adapter),
        });

      await expect(domained((email) => (email as string).split("@")[1] ?? null)).rejects.toThrow(
        new ConfigurationError(
          'An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:\n- the state of the process customer.onboarding: its upcaster from version 1 throws when "email" is null in a state stored in version 1',
        ),
      );
      const app = await domained((email) => email?.split("@")[1] ?? null);
      stops.push(() => app.stop());
    },
  );
});
