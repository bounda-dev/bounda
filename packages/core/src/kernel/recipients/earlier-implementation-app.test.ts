import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp, standInFor } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { readPart } from "../test-support.ts";

const DAY = 86_400_000;
const START = new Date("2026-03-01T00:00:00.000Z");

const RECIPIENTS: Readonly<Record<string, object | null>> = {
  brevo: { name: "Brevo", kind: "processor", country: "FR" },
  mailchimp: { name: "Mailchimp", kind: "processor", country: "DE" },
  "mailchimp-eu": {
    name: "Mailchimp",
    kind: "processor",
    country: "DE",
    formerly: ["mailchimp"],
  },
  memory: null,
};

interface Mailer {
  readonly provider: string;
  send(args: { readonly to: string | null }): Promise<void>;
}

interface Told {
  readonly type: string;
  readonly person: string;
  // The provider of the implementation the handler was handed.
  readonly through: string;
  readonly presumed: boolean;
  readonly persons?: readonly string[];
}

// What the world outside the app saw, over every start of it.
const outside = () => ({
  told: [] as Told[],
  built: [] as string[],
  closed: [] as string[],
  // The providers whose `create` fails.
  down: new Set<string>(),
});

type Outside = ReturnType<typeof outside>;

const recorder =
  (world: Outside) =>
  async ({
    event,
    presumed,
    mailer,
    persons,
  }: {
    event: { type: string; aggregateId: string };
    presumed: boolean;
    mailer: Mailer;
    persons?: () => AsyncIterable<string>;
  }) => {
    const { provider } = mailer;
    const listed: string[] = [];
    if (persons !== undefined) for await (const person of persons()) listed.push(person);
    world.told.push({
      type: event.type,
      person: event.aggregateId,
      through: provider,
      presumed,
      ...(persons === undefined ? {} : { persons: listed }),
    });
  };

// A customer whose address a command hands to a mailer with the implementations named, `null` for
// an app that has no mailer yet.
const registryWith = (world: Outside, implementations: readonly string[] | null): Registry => {
  const told = recorder(world);
  const mailer = {
    mailer: Object.fromEntries(
      (implementations ?? []).map((provider) => [
        provider,
        {
          recipient: RECIPIENTS[provider],
          create: () => {
            if (world.down.has(provider)) throw new Error(`${provider} has no credentials`);
            world.built.push(provider);
            return {
              provider,
              send: async () => {},
              [Symbol.asyncDispose]: async () => void world.closed.push(provider),
            };
          },
        },
      ]),
    ),
  };
  return stamped({
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "consent",
          retention: "730d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    aggregates: {
      customer: {
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({ email: personal(z.email(), { category: "contact" }) }),
            evolve: ({ event }: { event: { payload: object } }) => ({ ...event.payload }),
          },
          customerWelcomed: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        ...(implementations === null
          ? {}
          : {
              ports: mailer,
              recipients: {
                mailer: {
                  sendsPersonalData: { categories: ["contact"] },
                  onPersonalDataForgotten: told,
                  onProcessingRestricted: told,
                  onProcessingRestrictionLiftAnnounced: told,
                  onProcessingRestrictionLifted: told,
                  onPersonalDataRedacted: told,
                  onTenantForgotten: told,
                },
              },
            }),
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { customerId: string } };
                events: Record<string, (payload: object) => unknown>;
              }) => [
                events.customerRegistered?.({ email: `${command.payload.customerId}@example.com` }),
              ],
            },
          },
          welcomeCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: async ({
                state,
                events,
                mailer: port,
              }: {
                state: { email: string | null };
                events: Record<string, (payload: object) => unknown>;
                mailer: Mailer;
              }) => {
                await port.send({ to: state.email });
                return [events.customerWelcomed?.({})];
              },
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);
};

let starts = 0;

const driven = (app: BoundaApp) => {
  const commands = app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>;
  return {
    app,
    register: (customerId: string) => commands.registerCustomer?.({ customerId }),
    welcome: (customerId: string) => commands.welcomeCustomer?.({ customerId }),
    statuses: async () =>
      readPart((await app.status()).recipients).map(
        ({ implementation, declared, persons, catchingUp, failedNotices }) => ({
          implementation,
          chosen: declared?.chosen ?? null,
          persons,
          catchingUp,
          failedNotices,
        }),
      ),
  };
};

interface StartArgs {
  readonly world: Outside;
  readonly adapter: Adapter;
  // The implementation chosen, `null` for an app with no mailer.
  readonly mailer: string | null;
  readonly implementations?: readonly string[];
  readonly clock?: ReturnType<typeof createFixedClock>;
  readonly logger?: Logger;
}

const start = async ({
  world,
  adapter,
  mailer,
  implementations = ["brevo", "mailchimp", "memory"],
  clock = createFixedClock(START),
  logger = silentLogger,
}: StartArgs) => {
  starts += 1;
  return driven(
    await createApp({
      registry: registryWith(world, mailer === null ? null : implementations),
      config: {
        storage: adapter,
        ports: mailer === null ? {} : { customer: { mailer } },
      } as never,
      clock,
      ids: createSequentialIdGenerator({ prefix: `earlier-${starts}` }),
      logger,
    }),
  );
};

// A database where c-1 and c-2 were welcomed through Mailchimp, and Brevo has been chosen since.
const sentThroughMailchimp = async () => {
  const world = outside();
  const adapter = memory();
  const before = await start({ world, adapter, mailer: "mailchimp" });
  for (const person of ["c-1", "c-2"]) {
    await before.register(person);
    await before.welcome(person);
  }
  await before.app.stop();
  world.built.length = 0;
  world.closed.length = 0;
  return { world, adapter };
};

describe("the recipient of an implementation the app does not send through any more", () => {
  it("is told through that implementation, built when first needed and closed when the app stops, and the one chosen through its own", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const after = await start({ world, adapter, mailer: "brevo" });
    expect(world.built).toEqual(["brevo"]);
    await after.welcome("c-2");
    expect(await after.statuses()).toEqual([
      { implementation: "brevo", chosen: true, persons: 1, catchingUp: false, failedNotices: 0 },
      {
        implementation: "mailchimp",
        chosen: false,
        persons: 2,
        catchingUp: false,
        failedNotices: 0,
      },
      { implementation: "memory", chosen: false, persons: 0, catchingUp: false, failedNotices: 0 },
    ]);
    await after.app.forget("c-1");
    await after.app.restrict("c-2", { ground: "legal-claims" });
    await after.app.runUntilIdle();
    expect(world.told).toEqual([
      { type: "PersonalDataForgotten", person: "c-1", through: "mailchimp", presumed: false },
      { type: "ProcessingRestricted", person: "c-2", through: "brevo", presumed: false },
      { type: "ProcessingRestricted", person: "c-2", through: "mailchimp", presumed: false },
    ]);
    expect(world.built).toEqual(["brevo", "mailchimp"]);
    await after.app.stop();
    expect(world.closed).toEqual(["mailchimp", "brevo"]);
  });

  it("is told each person of its own once the tenant is forgotten", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const after = await start({ world, adapter, mailer: "brevo" });
    await after.welcome("c-2");
    await after.app.forgetTenant("default", { despiteLegalObligations: true });
    await after.app.runUntilIdle();
    const forgotten = { type: "TenantForgotten", person: "default", presumed: false };
    expect(world.told).toEqual([
      { ...forgotten, through: "brevo", persons: ["c-2"] },
      { ...forgotten, through: "mailchimp", persons: ["c-1", "c-2"] },
    ]);
    await after.app.stop();
  });

  it("is told each person disclosed under the file's former name once the tenant is forgotten before a start under the new one", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const before = await start({ world, adapter, mailer: "mailchimp" });
    await before.app.forgetTenant("default", { despiteLegalObligations: true });
    await before.app.stop();
    expect(world.told).toEqual([]);
    const renamed = await start({
      world,
      adapter,
      mailer: "brevo",
      implementations: ["brevo", "mailchimp-eu"],
    });
    await renamed.app.runUntilIdle();
    expect(world.told).toEqual([
      {
        type: "TenantForgotten",
        person: "default",
        through: "mailchimp-eu",
        presumed: false,
        persons: ["c-1", "c-2"],
      },
    ]);
    await renamed.app.stop();
  });

  it("is told again, as a handler that fails is, while the implementation cannot be built", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const clock = createFixedClock(START);
    const after = await start({ world, adapter, mailer: "brevo", clock });
    world.down.add("mailchimp");
    await after.app.forget("c-1");
    await after.app.runUntilIdle();
    expect(world.told).toEqual([]);
    expect(await after.app.deadLetters.list()).toEqual([]);
    world.down.clear();
    clock.advance(DAY);
    await after.app.runUntilIdle();
    expect(world.told.map(({ person, through }) => [person, through])).toEqual([
      ["c-1", "mailchimp"],
    ]);
    await after.app.stop();
  });

  it("is told by a dead letter once the file is gone, which a later file that names it in recipient.formerly retries", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const warnings: unknown[] = [];
    const gone = await start({
      world,
      adapter,
      mailer: "brevo",
      implementations: ["brevo"],
      logger: { ...silentLogger, warn: (message, fields) => void warnings.push([message, fields]) },
    });
    expect(warnings).toEqual([
      [
        "a recipient holds personal data and the app has not the implementation it went through: what it is told of goes to dead letters",
        { recipient: "customer.mailer.mailchimp", persons: 2 },
      ],
    ]);
    await gone.app.forget("c-1");
    await gone.app.runUntilIdle();
    expect(world.told).toEqual([]);
    const [letter, ...others] = await gone.app.deadLetters.list();
    expect(others).toEqual([]);
    expect(letter).toMatchObject({
      kind: "recipient",
      handler: "customer.mailer.mailchimp",
      eventType: "PersonalDataForgotten",
      errorType: "terminal",
    });
    expect(await gone.statuses()).toEqual([
      { implementation: "brevo", chosen: true, persons: 0, catchingUp: false, failedNotices: 0 },
      {
        implementation: "mailchimp",
        chosen: null,
        persons: 1,
        catchingUp: false,
        failedNotices: 1,
      },
    ]);
    await gone.app.stop();

    const renamed = await start({
      world,
      adapter,
      mailer: "brevo",
      implementations: ["brevo", "mailchimp-eu"],
    });
    expect(await renamed.statuses()).toEqual([
      { implementation: "brevo", chosen: true, persons: 0, catchingUp: false, failedNotices: 0 },
      {
        implementation: "mailchimp-eu",
        chosen: false,
        persons: 1,
        catchingUp: false,
        failedNotices: 1,
      },
    ]);
    await renamed.app.deadLetters.retry(letter?.id ?? "");
    await renamed.app.forget("c-2");
    await renamed.app.runUntilIdle();
    expect(world.told.map(({ person, through }) => [person, through])).toEqual([
      ["c-1", "mailchimp-eu"],
      ["c-2", "mailchimp-eu"],
    ]);
    await renamed.app.stop();
  });
});

describe("the recipients presumed to hold what existed before their port declared them", () => {
  // c-1 registered by an app with no mailer, then the implementations chosen in turn.
  const chosenInTurn = async (...mailers: readonly string[]) => {
    const world = outside();
    const adapter = memory();
    const before = await start({ world, adapter, mailer: null });
    await before.register("c-1");
    await before.app.stop();
    for (const mailer of mailers.slice(0, -1)) {
      await (await start({ world, adapter, mailer })).app.stop();
    }
    return {
      world,
      after: await start({ world, adapter, mailer: mailers.at(-1) ?? null }),
    };
  };

  const restricted = async ({ world, after }: Awaited<ReturnType<typeof chosenInTurn>>) => {
    await after.app.restrict("c-1", { ground: "legal-claims" });
    await after.app.runUntilIdle();
    await after.app.stop();
    return world.told.map(({ through, presumed }) => [through, presumed]);
  };

  it("are the one its port first sent through, and none chosen after it", async () => {
    const started = await chosenInTurn("mailchimp", "brevo");
    const holding = (await started.after.app.recipientsOf("c-1")).map(
      ({ implementation, status }) => [implementation, status],
    );
    expect(holding).toEqual([
      ["mailchimp", "presumed"],
      ["brevo", "declared"],
    ]);
    expect(await restricted(started)).toEqual([["mailchimp", true]]);
  });

  it("are the one its port was first declared with on a frozen tenant, whichever the starts before the thaw chose after it", async () => {
    const world = outside();
    const adapter = memory();
    const before = await start({ world, adapter, mailer: null });
    await before.register("c-1");
    await before.app.freezeTenant("default");
    await before.app.stop();
    for (const mailer of ["mailchimp", "brevo"]) {
      await (await start({ world, adapter, mailer })).app.stop();
    }
    const after = await start({ world, adapter, mailer: "mailchimp" });
    expect(
      (await after.app.recipientsOf("c-1")).map(({ implementation, status }) => [
        implementation,
        status,
      ]),
    ).toEqual([["mailchimp", "presumed"]]);
    await after.app.unfreezeTenant("default");
    expect(await restricted({ world, after })).toEqual([["mailchimp", true]]);
  });

  it("are none of a port that first sent nothing out of the app", async () => {
    expect(await restricted(await chosenInTurn("memory", "mailchimp"))).toEqual([]);
  });
});

describe("a test app given doubles for several implementations of a port", () => {
  // c-1 and c-2 sent through Mailchimp, then c-1 through Brevo, and what each double is told.
  const sentThroughBoth = async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const second = await start({ world, adapter, mailer: "brevo" });
    await second.welcome("c-1");
    await second.app.stop();
    world.built.length = 0;
    const double = (provider: string) =>
      standInFor(provider, { provider: `${provider} double`, send: async () => {} });
    const testApp = async (mailer: unknown) => {
      const { app } = await createTestApp({
        registry: registryWith(world, ["brevo", "mailchimp", "memory"]),
        adapter,
        now: START,
        ports: { customer: { mailer } } as never,
      });
      return app;
    };
    return { world, double, testApp };
  };

  it("sends through the first, and tells each recipient through its own, building none", async () => {
    const { world, double, testApp } = await sentThroughBoth();
    const app = await testApp([double("brevo"), double("mailchimp")]);
    expect(
      readPart((await app.status()).recipients)
        .filter(({ declared }) => declared?.chosen === true)
        .map(({ implementation }) => implementation),
    ).toEqual(["brevo"]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(world.told.map(({ person, through }) => [person, through])).toEqual([
      ["c-1", "brevo double"],
      ["c-1", "mailchimp double"],
    ]);
    expect(world.built).toEqual([]);
    await app.stop();
  });

  it("refuses two for one implementation, one the port does not have, and a double that stands in for none", async () => {
    const { double, testApp } = await sentThroughBoth();
    for (const [mailer, message] of [
      [
        [double("brevo"), double("brevo")],
        'createTestApp was given two doubles standing in for "brevo"',
      ],
      [[double("brevo"), double("sendgrid")], 'implementation "sendgrid" not found'],
      [[double("brevo"), { send: async () => {} }], "holds only what standInFor returns"],
    ] as const) {
      const refused = testApp(mailer);
      await expect(refused, message).rejects.toBeInstanceOf(ConfigurationError);
      await expect(refused).rejects.toThrow(message);
    }
  });

  it("names every double to give when one is still missing", async () => {
    const { testApp, double } = await sentThroughBoth();
    const app = await testApp([double("memory"), double("brevo")]);
    await app.forget("c-1");
    await expect(app.runUntilIdle()).rejects.toThrow(
      'mailer: [standInFor("memory", <double>), standInFor("brevo", <double>), standInFor("mailchimp", <double>)] } }, the one it sends through first.',
    );
    await app.stop();
  });

  it("names the one to give alone when what the test gave stands in for none", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const { app } = await createTestApp({
      registry: registryWith(world, ["brevo", "mailchimp", "memory"]),
      adapter,
      now: START,
      ports: { customer: { mailer: { send: async () => {} } } } as never,
    });
    await app.forget("c-1");
    await expect(app.runUntilIdle()).rejects.toThrow(
      'Pass createTestApp ports: { customer: { mailer: standInFor("mailchimp", <double>) } }.',
    );
    await app.stop();
  });
});

describe("a test app asked for an implementation it was not given", () => {
  it("builds none, and says which double to give it", async () => {
    const { world, adapter } = await sentThroughMailchimp();
    const given = async (mailer: unknown) => {
      const { app } = await createTestApp({
        registry: registryWith(world, ["brevo", "mailchimp", "memory"]),
        adapter,
        now: START,
        ports: { customer: { mailer } } as never,
      });
      return app;
    };
    const double = { provider: "double", send: async () => {} };
    const app = await given(standInFor("brevo", double));
    await app.forget("c-1");
    await expect(app.runUntilIdle()).rejects.toThrow(
      'Port customer.mailer: this test app was not given its implementation "mailchimp", which its recipient is told through. Pass createTestApp ports: { customer: { mailer: [standInFor("brevo", <double>), standInFor("mailchimp", <double>)] } }, the one it sends through first.',
    );
    await app.stop();
    expect(world.built).toEqual([]);
    const standing = await given(standInFor("mailchimp", double));
    await standing.forget("c-2");
    await standing.runUntilIdle();
    expect(world.told.map(({ person, through }) => [person, through])).toContainEqual([
      "c-2",
      "double",
    ]);
    await standing.stop();
  });
});
