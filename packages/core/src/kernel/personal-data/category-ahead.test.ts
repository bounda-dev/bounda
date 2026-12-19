import { afterEach, describe, expect, it } from "vitest";
import { testPersonalKey } from "../../adapter/testing/fixtures.ts";
import { DEFAULT_BACKOFF_BASE_DELAY_MS } from "../../config/defaults.ts";
import type { Config } from "../../config/types.ts";
import { CategoryAheadError, ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { ReactionForgetFunction } from "../../modules/policy.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { createRecordingLogger } from "../test-support.ts";

const DAY = 86_400_000;

const touch = {
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
      events.customerTouched?.({ note: "kept" }),
    ],
  },
};

const erase = {
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object({ customerId: notPersonal(z.string()) }),
    handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
      events.erasureRequested?.({}),
    ],
  },
};

// The app as it runs: one personal field, in the default category, and a policy that forgets.
const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerTouched: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ note: personal(z.string()) }),
          evolve: () => ({}),
        },
        erasureRequested: {
          payload: ({ z }: EventPayloadArgs) => z.object({}),
          evolve: () => ({}),
        },
      },
      commands: { touchCustomer: touch, requestErasure: erase },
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
            },
          },
        },
      },
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

// The same app once the code that declares the `profile` category is deployed.
const newer = {
  ...registry,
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
} as unknown as Registry;

const config: Omit<Config, "storage" | "ports"> = {
  runtime: {
    personalData: { retention: "30d" },
    policies: { retry: { strategy: "none" } },
  },
};

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const started = async (
  adapter: ReturnType<typeof memory>,
  booted: Registry,
  { logger }: { readonly logger?: ReturnType<typeof createRecordingLogger>["logger"] } = {},
) => {
  const { app, clock } = await createTestApp({
    registry: booted,
    config,
    adapter,
    ...(logger === undefined ? {} : { logger }),
  });
  stops.push(() => app.stop());
  const commands = app.commands as unknown as Record<
    string,
    (payload: { customerId: string }) => Promise<unknown>
  >;
  const run = async (command: string, customerId: string): Promise<void> => {
    await commands[command]?.({ customerId });
    await app.runUntilIdle();
  };
  const forgotten = async (): Promise<readonly PersonalDataForgottenPayload[]> =>
    (await app.events.read({ limit: 1000 }))
      .filter((event) => event.type === "PersonalDataForgotten")
      .map((event) => event.payload as PersonalDataForgottenPayload);
  return { app, clock, run, forgotten };
};

describe("keys of a category only newer code declares", () => {
  it("refuses to forget their person as a whole, forgetting nothing, until that code runs", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { app, run, forgotten } = await started(adapter, registry);
    await run("touchCustomer", "c-1");
    // Newer code gives the person a key of the category after this app started.
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("profile"));

    const refusal = app.forget("c-1");
    await expect(refusal).rejects.toBeInstanceOf(CategoryAheadError);
    await expect(refusal).rejects.toMatchObject({ code: "SCHEMA_AHEAD", category: "profile" });
    expect(await storage.personalKeys.get("c-1", "default")).not.toBeNull();
    expect(await storage.personalKeys.get("c-1", "profile")).toEqual(testPersonalKey("profile"));
    expect(await forgotten()).toEqual([]);

    await app.stop();
    const deployed = await started(adapter, newer);
    await deployed.app.forget("c-1");
    expect(await storage.personalKeys.list("c-1")).toEqual([]);
    expect(await deployed.forgotten()).toEqual([
      expect.objectContaining({ personId: "c-1", whole: true }),
    ]);
  });

  it("refuses to start once the store recorded keys in a category the app neither declares nor retires, forgetting nothing", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    await storage.personalKeys.add("c-1", "legacy", testPersonalKey("legacy"));

    await expect(started(adapter, registry)).rejects.toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "legacy". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
      ),
    );
    expect(await storage.personalKeys.get("c-1", "legacy")).toEqual(testPersonalKey("legacy"));
  });

  it("refuses to start again once newer code recorded keys in a category this code does not declare, which that code then starts on", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { app, run } = await started(adapter, registry);
    await run("touchCustomer", "c-1");
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("profile"));
    await app.stop();

    await expect(started(adapter, registry)).rejects.toThrow(
      'categories the store has recorded: "profile"',
    );
    await expect(started(adapter, newer)).resolves.toBeDefined();
  });

  it("waits, spending no attempt, with a reaction that forgets their person, and forgets once that code runs", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { app, run, forgotten } = await started(adapter, registry);
    await run("touchCustomer", "c-1");
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("profile"));

    await run("requestErasure", "c-1");
    expect(await forgotten()).toEqual([]);
    expect(await storage.personalKeys.get("c-1", "profile")).not.toBeNull();
    expect(await storage.deadLetterStore.count()).toBe(0);
    const [event] = (await app.events.read({ limit: 1000 })).filter(
      ({ type }) => type === "ErasureRequested",
    );
    expect(
      await storage.inboxLedger.get({
        handler: "customer.forgetOnErasureRequested",
        eventId: event?.id ?? "",
      }),
    ).toMatchObject({ status: "failed", attempts: 0 });

    await app.stop();
    const deployed = await started(adapter, newer);
    deployed.clock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await deployed.app.runUntilIdle();
    expect(await deployed.forgotten()).toEqual([
      expect.objectContaining({ personId: "c-1", whole: true }),
    ]);
    expect(await storage.personalKeys.list("c-1")).toEqual([]);
  });

  it("holds the retention of their person, spending no attempt, and lets it forget them once that code runs", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { logger, entries } = createRecordingLogger("omit");
    const { app, clock, run, forgotten } = await started(adapter, registry, { logger });
    await run("touchCustomer", "c-1");
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("profile"));

    clock.set(new Date(clock.now().getTime() + 31 * DAY));
    await app.runUntilIdle();
    expect(await forgotten()).toEqual([]);
    expect(await storage.personalKeys.list("c-1")).toHaveLength(2);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "personal data past the retention waits for code that knows what newer code wrote",
      }),
    );
    // The test's keys are not wrapped, so the rotation's sweep logs errors of its own.
    expect(
      entries.filter(({ level, message }) => level === "error" && message.includes("retention")),
    ).toEqual([]);
    expect((await storage.persons.get("c-1"))?.hold?.attempts).toBe(0);

    await app.stop();
    const deployed = await started(adapter, newer);
    deployed.clock.set(new Date(clock.now().getTime() + DAY));
    await deployed.app.runUntilIdle();
    expect(await deployed.forgotten()).toEqual([
      expect.objectContaining({ personId: "c-1", reason: "retention", whole: true }),
    ]);
  });

  it("keeps what a forgetting retained under such a category", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const at = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const { app, clock, forgotten } = await started(adapter, registry);
    // Newer code forgets the person, keeping their key of the category it declares an exemption for.
    await storage.personalKeys.add("c-2", "profile", testPersonalKey("profile"));
    await storage.personalKeys.retain("c-2", "f-profile", { since: at, lastActiveAt: at });

    clock.set(new Date(clock.now().getTime() + DAY));
    await app.runUntilIdle();
    expect(await storage.personalKeys.find("c-2", "f-profile")).toMatchObject({
      category: "profile",
      retainedSince: at,
    });
    expect(await forgotten()).toEqual([]);
  });

  it("refuses to forget the tenant, whatever its legal obligations, until that code runs", async () => {
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { app, run } = await started(adapter, registry);
    await run("touchCustomer", "c-1");
    await storage.personalKeys.add("c-1", "profile", testPersonalKey("profile"));

    for (const options of [undefined, { despiteLegalObligations: true }]) {
      await expect(app.forgetTenant("default", options)).rejects.toMatchObject({
        code: "SCHEMA_AHEAD",
        category: "profile",
      });
    }
    expect(await storage.personalKeys.list("c-1")).toHaveLength(2);
  });
});
