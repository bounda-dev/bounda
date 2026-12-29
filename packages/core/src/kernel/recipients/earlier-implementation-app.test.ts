import { describe, expect, it } from "vitest";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createTestApp, standInFor } from "../../testing/index.ts";
import { readPart } from "../test-support.ts";
import { DAY, outside, registryWith, START, start } from "./mailers.test-support.ts";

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
