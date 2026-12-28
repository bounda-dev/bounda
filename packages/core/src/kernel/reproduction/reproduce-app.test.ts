import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConfigurationError,
  DeadLetterNotRetriableError,
  NotFoundError,
  ValidationError,
} from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import type { CapturedFailure } from "./reproduce.ts";

class Refused extends Error {
  override readonly name = "Refused";
}

type Payload = Readonly<Record<string, unknown>>;

interface Reaction {
  readonly event: { readonly aggregateId: string; readonly payload: Payload };
  readonly commands: Readonly<Record<string, (payload: Payload) => Promise<unknown>>>;
  readonly mailer: {
    readonly send: (to: unknown) => Promise<void>;
    readonly "send.now": (to: unknown) => Promise<void>;
    readonly config: { readonly live: boolean };
    readonly quote: { readonly price: () => Promise<{ readonly amount: number }> };
  };
}

interface Handling {
  readonly command: { readonly aggregateId: string; readonly payload: Payload };
  readonly state: Payload;
  readonly events: Readonly<Record<string, (payload?: Payload) => unknown>>;
}

// What each handler does, set by each test: the bug, and then its fix.
let onRegistered: (args: Reaction) => unknown = () => undefined;
let onRenamed: (args: Reaction) => unknown = () => undefined;
let onStep: (args: Reaction & { readonly state: Payload }) => unknown = () => undefined;
let onDeadline: () => unknown = () => ({ reminder: null });
let onRemind: (args: Handling) => unknown = () => [];

const evolve = ({ state, event }: { state: object; event: { payload: object } }) => ({
  ...state,
  ...event.payload,
});

const registered = ({
  z,
  personal,
  notPersonal,
}: Pick<EventPayloadArgs, "z" | "notPersonal"> & {
  readonly personal: EventPayloadArgs["personal"] | EventPayloadArgs["notPersonal"];
}) => ({
  email: personal(z.string()),
  born: personal(z.string()).optional(),
  age: personal(z.number()).optional(),
  vip: personal(z.boolean()).optional(),
  address: personal(
    z.object({ city: z.string(), tags: z.record(z.string(), z.string()) }),
  ).optional(),
  phones: personal(z.array(z.string())).optional(),
  guestIds: notPersonal(z.array(z.string())).optional(),
  note: notPersonal(z.string()).optional(),
  referrerId: notPersonal(z.string()).optional(),
});

const registry = stamped({
  aggregates: {
    customer: {
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object(registered({ z, personal, notPersonal })),
          evolve,
        },
        customerRenamed: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
          evolve,
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                ...registered({ z, personal: notPersonal, notPersonal }),
              }),
            handler: ({ command, events }: Handling) => {
              const { customerId: _, ...payload } = command.payload;
              return [events.customerRegistered?.(payload)];
            },
          },
        },
        renameCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
            handler: ({ command, events }: Handling) => [
              events.customerRenamed?.({ email: command.payload.email }),
            ],
          },
        },
        remindCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: personal(z.string()) }),
            handler: (args: Handling) => onRemind(args),
          },
        },
      },
      policies: {
        welcomeOnCustomerRegistered: {
          module: { handler: (args: Reaction) => onRegistered(args) },
        },
        defendOnCustomerRenamed: {
          module: { restricted: "legal-claims", handler: (args: Reaction) => onRenamed(args) },
        },
      },
      processes: {
        onboarding: {
          module: {
            config: ({ events }: { events: { customer: Record<string, string> } }) => ({
              startedBy: [events.customer.CustomerRegistered],
              timeout: "48h",
            }),
            state: ({ z, deadline }: PayloadArgs & { deadline: () => never }) =>
              z.object({ steps: z.number().default(0), reminder: deadline() }),
          },
          handlers: {
            customer: {
              customerRegistered: {
                handler: ({ after }: { after: (delay: string) => string }) => ({
                  steps: 1,
                  reminder: after("1h"),
                }),
              },
              customerRenamed: {
                handler: (args: Reaction & { state: Payload }) => onStep(args),
              },
            },
          },
          deadlines: { reminder: { handler: () => onDeadline() } },
        },
      },
      ports: { mailer: { smtp: { default: {} } } },
    },
    visit: {
      events: {
        visitBooked: {
          payload: ({ z, person }: EventPayloadArgs) => z.object({ guest: person(z.string()) }),
          evolve,
        },
      },
      commands: {
        bookVisit: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ visitId: notPersonal(z.string()), guest: notPersonal(z.string()) }),
            handler: ({ command, events }: Handling) => [
              events.visitBooked?.({ guest: command.payload.guest }),
            ],
          },
        },
      },
      policies: {},
      processes: {},
    },
    account: {
      events: {
        accountOpened: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ limit: notPersonal(z.number()) }),
          evolve,
        },
        accountDebited: {
          payload: ({ z }: EventPayloadArgs) => z.object({}),
          evolve,
        },
      },
      commands: {
        openAccount: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ accountId: notPersonal(z.string()), limit: notPersonal(z.number()) }),
            handler: ({ command, events }: Handling) => [
              events.accountOpened?.({ limit: command.payload.limit }),
            ],
          },
        },
        debitAccount: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ accountId: notPersonal(z.string()), amount: notPersonal(z.number()) }),
            handler: ({ command, state, events }: Handling) => {
              if (Number(command.payload.amount) > Number(state.limit)) {
                throw new Refused(`${command.aggregateId} has a limit of ${state.limit}`);
              }
              return [events.accountDebited?.({})];
            },
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as HandBuiltRegistry) as unknown as Registry;

const PERSON = "customer-ana-1";
const EMAIL = "ana.garcia@example.com";
const HOUR_MS = 60 * 60 * 1000;

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  onRegistered = () => undefined;
  onRenamed = () => undefined;
  onStep = () => undefined;
  onDeadline = () => ({ reminder: null });
  onRemind = () => [];
  vi.useRealTimers();
});

// The mailer production has: up, unless a test says what it does.
const production = async (mailer: object = { send: async () => undefined }) => {
  const accesses: PersonalDataAccess[] = [];
  let refusing = false;
  const adapter = memory();
  const tested = await createTestApp<Registry>({
    registry,
    adapter,
    now: new Date("2026-05-04T10:00:00.000Z"),
    ports: { customer: { mailer } },
    config: {
      runtime: {
        policies: { retry: { strategy: "none" } },
        processes: { retry: { strategy: "none" } },
      },
    },
    onPersonalDataAccess: ({ access }) => {
      if (refusing) throw new Error("the access log is down");
      accesses.push(access);
    },
  });
  stops.push(() => tested.app.stop());
  const run = async (name: string, payload: Payload, options?: object) => {
    const command = Reflect.get(tested.app.commands, name) as (
      payload: Payload,
      options?: object,
    ) => Promise<unknown>;
    return command(payload, options);
  };
  const letter = async (): Promise<string> => {
    await tested.app.runUntilIdle();
    const letters = await tested.app.deadLetters.list();
    expect(letters).toHaveLength(1);
    return letters[0]?.id ?? "";
  };
  return {
    ...tested,
    adapter,
    accesses,
    run,
    letter,
    captured: async () => tested.app.captureReproduction(await letter()),
    logDown: () => {
      refusing = true;
    },
  };
};

// The test a developer commits: the file as JSON brings it back.
const retried = async ({ reproduction }: CapturedFailure, mailer?: object) => {
  const file: unknown = JSON.parse(JSON.stringify(reproduction));
  const { app } = await createTestApp<Registry>({
    registry,
    reproduction: file,
    ...(mailer === undefined ? {} : { ports: { customer: { mailer } } }),
  });
  stops.push(() => app.stop());
  return app.deadLetters.retry(reproduction.letter.id);
};

const textOf = (captured: CapturedFailure): string => JSON.stringify(captured);

// Beside a whole run, and more so under Stryker, a wait of under a second alone takes several.
const WAIT = { timeout: 25_000 };

describe("captureReproduction", () => {
  it("captures a policy's failure that depends on another aggregate, repeats it, and goes through once it is fixed", async () => {
    const { run, captured } = await production();
    onRegistered = ({ commands, event }) =>
      commands.debitAccount?.({ accountId: `account-of-${event.aggregateId}`, amount: 50 });
    await run("openAccount", { accountId: `account-of-${PERSON}`, limit: 10 });
    await run("openAccount", { accountId: "account-of-nobody", limit: 10 });
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    const failure = await captured();

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(failure.personal).toEqual(["customer.CustomerRegistered.email"]);
    expect(failure.reproduction.letter).toMatchObject({
      kind: "policy",
      handler: "customer.welcomeOnCustomerRegistered",
      eventId: "seed-2",
      errorName: "Refused",
    });
    expect(failure.reproduction.events.map(({ type }) => type)).toEqual([
      "AccountOpened",
      "CustomerRegistered",
    ]);
    expect(textOf(failure)).not.toContain(PERSON);
    expect(textOf(failure)).not.toContain("ana");
    expect(textOf(failure)).not.toContain("has a limit of");

    await expect(retried(failure)).rejects.toThrow(/has a limit of 10$/);
    onRegistered = () => undefined;
    await expect(retried(failure)).resolves.toMatchObject({ status: "retried" });
  });

  it("captures the history up to the failure alone", async () => {
    const { run, letter, app, clock } = await production();
    onRegistered = () => {
      throw new Refused("not yet");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const id = await letter();
    clock.advance(1_000);
    await run("renameCustomer", { customerId: PERSON, email: "new@example.com" });
    await app.runUntilIdle();

    const { reproduction, outcome } = await app.captureReproduction(id);

    expect(outcome).toEqual({ status: "repeats" });
    expect(reproduction.events.map(({ type }) => type)).toEqual(["CustomerRegistered"]);
  });

  it("captures a process's step, with the state of its instance", async () => {
    const { run, captured, app } = await production();
    onStep = ({ state }) => {
      if (state.steps === 1) throw new Refused("one step is too few");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await app.runUntilIdle();
    await run("renameCustomer", { customerId: PERSON, email: "other@example.com" });

    const failure = await captured();

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(failure.reproduction.letter.kind).toBe("process");
    expect(failure.reproduction.events.map(({ type }) => type)).toEqual([
      "CustomerRegistered",
      "ProcessStarted",
      "ProcessHandled",
      "CustomerRenamed",
      "ProcessFailed",
    ]);
    expect(textOf(failure)).not.toContain(PERSON);
    await expect(retried(failure)).rejects.toThrow("one step is too few");
    onStep = () => ({ steps: 2 });
    await expect(retried(failure)).resolves.toMatchObject({ status: "retried", parked: 0 });
  });

  it("captures a process's deadline", async () => {
    const { run, captured, app, clock } = await production();
    onDeadline = () => {
      throw new Refused("too late to remind");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await app.runUntilIdle();
    clock.advance(HOUR_MS);

    const failure = await captured();

    expect(failure.outcome).toEqual({ status: "repeats" });
    await expect(retried(failure)).rejects.toThrow("too late to remind");
    onDeadline = () => ({ reminder: null });
    await expect(retried(failure)).resolves.toMatchObject({ status: "retried" });
  });

  it("captures a scheduled command with what stands in for its payload", async () => {
    const { run, captured, app, clock } = await production();
    onRemind = ({ command }) => {
      if (!String(command.payload.email).includes("+")) return [];
      throw new ValidationError(`${command.payload.email} is tagged`, []);
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await run(
      "remindCustomer",
      { customerId: PERSON, email: "ana+x@example.com" },
      { delay: "1h" },
    );
    await app.runUntilIdle();
    clock.advance(HOUR_MS);

    const failure = await captured();

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(failure.personal).toContain("RemindCustomer.email");
    expect(failure.reproduction.letter.payload).toEqual({
      customerId: failure.reproduction.letter.aggregateId,
      email: expect.stringMatching(/^[a-z]{3}\+[a-z]@[a-z]{7}\.[a-z]{3}$/),
    });
    expect(textOf(failure)).not.toContain("ana+x");
    await expect(retried(failure)).rejects.toThrow("is tagged");
  });

  it("puts values of the same form in place of personal ones, wherever they were copied", async () => {
    const { run, captured } = await production();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      born: "1987-03-21",
      age: 38,
      vip: true,
      address: { city: "Donostia", tags: { Peña: "Ñandú 7" } },
      note: `Called ${EMAIL.toUpperCase()} in Donostia about ${PERSON}`,
      referrerId: "customer-bo-2",
    });

    const { reproduction, personal } = await captured();

    expect(personal).toEqual(
      ["address", "age", "born", "email", "vip"].map(
        (field) => `customer.CustomerRegistered.${field}`,
      ),
    );
    const payload = reproduction.events[0]?.payload as Payload;
    expect(payload).toEqual({
      email: expect.stringMatching(/^[a-z]{3}\.[a-z]{6}@[a-z]{7}\.[a-z]{3}$/),
      born: expect.stringMatching(/^19\d{2}-\d{2}-\d{2}$/),
      age: expect.any(Number),
      vip: null,
      address: { city: expect.stringMatching(/^[A-Z][a-z]{7}$/), tags: expect.any(Object) },
      note: expect.any(String),
      referrerId: "customer-bo-2",
    });
    expect(Number.isNaN(Date.parse(String(payload.born)))).toBe(false);
    expect(String(payload.age)).toMatch(/^[1-9]\d$/);
    const { city } = payload.address as { city: string };
    expect(payload.note).toBe(
      `Called ${payload.email} in ${city} about ${reproduction.events[0]?.aggregateId}`,
    );
    const text = JSON.stringify(reproduction);
    for (const value of [
      EMAIL,
      EMAIL.toUpperCase(),
      "Donostia",
      "Peña",
      "Ñandú",
      "1987-03-21",
      PERSON,
    ]) {
      expect(text).not.toContain(value);
    }
  });

  it("repeats what depends on a personal value's form, and says what may be behind a failure of its exact value", async () => {
    const { run, letter, app } = await production();
    onRegistered = ({ event }) => {
      const email = String(event.payload.email);
      if (!email.includes("@")) throw new ValidationError(`${email} has no at sign`, []);
      if (email.endsWith("@blocked.example")) throw new Refused("blocked");
    };
    await run("registerCustomer", { customerId: PERSON, email: "anagarcia" });
    const failure = await app.captureReproduction(await letter());
    expect(failure.outcome).toEqual({ status: "repeats" });
    await expect(retried(failure)).rejects.toThrow("has no at sign");

    await run("registerCustomer", { customerId: "customer-bo-2", email: "bo@blocked.example" });
    await app.runUntilIdle();
    const blocked = (await app.deadLetters.list()).find(({ errorName }) => errorName === "Refused");
    const other = await app.captureReproduction(blocked?.id ?? "");
    expect(other.outcome).toEqual({ status: "differs", error: null, ports: [] });
    expect(other.personal).toEqual(["customer.CustomerRegistered.email"]);
  });

  it("replaces who acted, and what is personal in a list, and gives each the same stand-in everywhere", async () => {
    const { app, letter, run } = await production();
    await run("registerCustomer", { customerId: "customer-bo-2", email: "bo@example.com" });
    onRegistered = ({ event }) => {
      if (event.payload.phones !== undefined) throw new Refused("stop");
    };
    const operator = app.as("operator-eva-7").commands as unknown as Record<
      string,
      (payload: Payload) => Promise<unknown>
    >;
    await operator.registerCustomer?.({
      customerId: PERSON,
      email: EMAIL,
      phones: ["+34 600 111 222", "+34 600 333 444"],
      guestIds: ["customer-bo-2", "table-9"],
      note: "asked by operator-eva-7 from +34 600 333 444",
    });

    const failure = await app.captureReproduction(await letter());

    expect(textOf(failure)).not.toMatch(/operator-eva-7|customer-bo-2|600 111 222|600 333 444/);
    const [event] = failure.reproduction.events;
    const { phones, guestIds, note } = (event?.payload ?? {}) as {
      readonly phones: readonly string[];
      readonly guestIds: readonly string[];
      readonly note: string;
    };
    expect(phones).toEqual([
      expect.stringMatching(/^\+\d\d \d{3} \d{3} \d{3}$/),
      expect.stringMatching(/^\+\d\d \d{3} \d{3} \d{3}$/),
    ]);
    expect(guestIds).toEqual([expect.stringMatching(/^\w{8}-\w\w-\d$/), "table-9"]);
    expect(note).toBe(`asked by ${event?.metadata.actor} from ${phones[1]}`);
    await expect(retried(failure)).rejects.toThrow("stop");
  });

  it("says what it fails with instead, when it is something else", async () => {
    const { run, captured } = await production();
    onRegistered = ({ event }) => {
      if (event.payload.email === EMAIL) throw new Refused("blocked");
      throw new ValidationError("not one of ours", []);
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    expect((await captured()).outcome).toEqual({
      status: "differs",
      error: { errorName: "ValidationError", errorCode: "VALIDATION_FAILED" },
      ports: [],
    });
  });

  it("replays a handler that awaits a port as it awaits a value", async () => {
    const { run, captured } = await production();
    onRegistered = async ({ mailer }) => {
      await (await mailer).send("x");
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    expect((await captured()).outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.send"],
      when: "resolve",
    });
  });

  it("says which ports the handler called, and what of them makes it fail the same", async () => {
    const provider = Object.assign(new Error("connection reset"), { name: "SmtpError" });
    const down = await production({
      send: async () => {
        throw provider;
      },
    });
    onRegistered = ({ mailer, event }) => mailer.send(event.payload.email);
    await down.run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const failure = await down.captured();
    expect(failure.outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.send"],
      when: "reject",
    });
    expect(failure.reproduction.ports).toBe("reject");
    await expect(retried(failure)).rejects.toMatchObject({ name: "SmtpError" });
    await expect(retried(failure, { send: async () => undefined })).resolves.toBeDefined();

    const up = await production();
    onRegistered = async ({ mailer, event }) => {
      await mailer.send(event.payload.email);
      throw new Refused("after it was sent");
    };
    await up.run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const after = await up.captured();
    expect(after.outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.send"],
      when: "resolve",
    });
    expect(after.reproduction.ports).toBe("resolve");
    await expect(retried(after)).rejects.toThrow("after it was sent");
  });

  it("says a failure depends on a port's answer when the handler hides what it did", async () => {
    const { run, captured } = await production({ quote: { price: async () => ({ amount: 90 }) } });
    onRegistered = async ({ mailer }) => {
      const amount = await mailer.quote.price().then(
        (quoted) => quoted?.amount ?? 0,
        () => 0,
      );
      if (amount > 50) throw new Refused("too dear");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    const failure = await captured();

    expect(failure.outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.quote.price"],
      when: null,
    });
    await expect(
      retried(failure, { quote: { price: async () => ({ amount: 60 }) } }),
    ).rejects.toThrow("too dear");
  });

  it("never takes an error of Bounda's own for one a port rejected with", async () => {
    const { run, captured } = await production({ quote: { price: async () => ({ amount: 90 }) } });
    onRegistered = async ({ mailer, commands, event }) => {
      const quoted = await mailer.quote.price();
      if (quoted.amount > 50) {
        await commands.renameCustomer?.({ customerId: event.aggregateId, email: quoted.amount });
      }
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    const { outcome, reproduction } = await captured();

    expect(reproduction.letter.errorCode).toBe("VALIDATION_FAILED");
    expect(outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.quote.price"],
      when: null,
    });
  });

  it("repeats in the test what it saw, whatever the handler reads of a port", async () => {
    const { run, captured } = await production({
      config: { live: true },
      "send.now": async () => undefined,
    });
    onRegistered = async ({ mailer }) => {
      if (mailer.config.live) await mailer["send.now"]("x");
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    const failure = await captured();

    expect(failure.outcome).toMatchObject({ status: "ports", when: "resolve" });
    await expect(retried(failure)).rejects.toThrow("stop");
  });

  it("takes for the port's a failure the handler words itself when the port fails", async () => {
    const { run, captured } = await production({
      send: async () => {
        throw new Error("mailbox full");
      },
    });
    onRegistered = async ({ mailer }) => {
      await mailer.send("x").catch(() => {
        throw new Refused("not told");
      });
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    const failure = await captured();

    expect(failure.outcome).toMatchObject({ status: "ports", when: "reject" });
    await expect(retried(failure)).rejects.toThrow("not told");
  });

  it("blames no port for a failure whose message can no longer be read", async () => {
    const { run, letter, app } = await production();
    onRegistered = async ({ mailer }) => {
      await mailer.send("x");
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const id = await letter();
    await app.forget(PERSON);

    const failure = await app.captureReproduction(id);

    expect(failure.outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer.send"],
      when: null,
    });
    await expect(retried(failure)).rejects.toThrow("stop");
  });

  it("stops a test app while a handler waits for a port", async () => {
    const { run, captured } = await production();
    onRegistered = ({ mailer }) => mailer.send("x");
    onRenamed = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await run("renameCustomer", { customerId: PERSON, email: "ana@example.org" });
    const { reproduction } = await captured();
    const { app } = await createTestApp<Registry>({ registry, reproduction });
    const asked = Promise.withResolvers<void>();
    onRegistered = async ({ mailer }) => {
      asked.resolve();
      await mailer.send("x");
      await mailer.send("x");
    };
    const commands = app.commands as unknown as Record<
      string,
      (payload: Payload) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "customer-bo-2", email: EMAIL });
    const idle = app.runUntilIdle();
    await asked.promise;
    await app.stop();
    await idle.catch(() => undefined);
  });

  it("does not say a port that fails is enough when the handler looks at how it did", async () => {
    const { run, captured } = await production({
      send: async () => {
        throw new Error("mailbox full");
      },
    });
    onRegistered = async ({ mailer }) => {
      await mailer.send("x").catch((error: Error) => {
        if (error.message === "mailbox full") throw error;
      });
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    expect((await captured()).outcome).toMatchObject({ status: "ports", when: null });
  });

  it("says a port the handler read is needed, though it called nothing of it", async () => {
    const { run, captured } = await production();
    onRegistered = ({ mailer: { send } }) => {
      throw new Refused(`before ${typeof send}`);
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    expect((await captured()).outcome).toEqual({
      status: "ports",
      ports: ["customer.mailer"],
      when: "resolve",
    });

    const other = await production();
    onRegistered = async ({ mailer, event }) => {
      if (event.payload.email === EMAIL) throw new Refused("blocked");
      if (event.payload.email === null) await mailer.send("nobody");
    };
    await other.run("registerCustomer", { customerId: PERSON, email: EMAIL });
    expect((await other.captured()).outcome).toEqual({
      status: "differs",
      error: null,
      ports: ["customer.mailer"],
    });
  });

  it("outlives what a handler does with an answer and never awaits", async () => {
    const { run, captured } = await production({ send: async () => ({ id: "sent-1" }) });
    onRegistered = ({ mailer }) => {
      void mailer.send("x").then((sent) => Reflect.get(Object(sent), "id").length);
      throw new Refused("stop");
    };
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    stops.push(async () => {
      process.off("unhandledRejection", unhandled);
    });
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });

    expect((await captured()).outcome).toMatchObject({ status: "ports", when: "resolve" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each([
    ["waits for what never comes", () => new Promise(() => undefined), "repeats"],
    [
      "asks a port until it hears what no double says",
      async ({ mailer }: Reaction) => {
        while ((await mailer.quote.price())?.amount !== 1);
      },
      "ports",
    ],
  ])("ends the capture of a handler that %s", async (_, handler, status) => {
    const { run, app, clock, letter } = await production({
      quote: { price: () => new Promise(() => undefined) },
    });
    onRegistered = handler;
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const idle = app.runUntilIdle();
    const isIdle = vi.fn();
    void idle.then(isIdle);
    await vi.waitFor(() => {
      clock.advance(10_000);
      expect(isIdle).toHaveBeenCalled();
    }, WAIT);
    const id = await letter();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const capturing = app.captureReproduction(id);
    const done = vi.fn();
    void capturing.finally(done);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toHaveBeenCalled();
    }, WAIT);

    const { outcome, reproduction } = await capturing;
    expect(reproduction.letter.errorCode).toBe("HANDLER_TIMEOUT");
    expect(outcome.status).toBe(status);
    // In real time, as the test runner waits for it.
    vi.useRealTimers();
    await expect(retried(await capturing)).rejects.toMatchObject({ code: "HANDLER_TIMEOUT" });
  });

  it("replaces the id of a person the store knows wherever it is, though nothing captured names them", async () => {
    const { run, captured } = await production();
    await run("registerCustomer", { customerId: "customer-bo-2", email: "bo@example.com" });
    onRegistered = ({ event }) => {
      if (event.payload.referrerId !== undefined) throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      referrerId: "customer-bo-2",
      note: "sent by customer-bo-2",
    });

    const failure = await captured();

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(textOf(failure)).not.toContain("customer-bo-2");
  });

  it("replaces a personal value copied where no mark tells of it, though its marked original is in a stream the handler never read", async () => {
    const { run, letter, app, adapter, accesses } = await production();
    const [first, last] = ["bo.first@example.com", "bo.last@example.com"];
    await run("registerCustomer", {
      customerId: "customer-bo-2",
      email: first,
      phones: ["+34 600 123 123"],
    });
    await run("renameCustomer", { customerId: "customer-bo-2", email: last });
    await run("openAccount", { accountId: `account-of-${first}`, limit: 10 });
    onRegistered = ({ commands, event }) =>
      Array.isArray(event.payload.guestIds)
        ? commands.debitAccount?.({ accountId: event.payload.guestIds[0], amount: 50 })
        : undefined;
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      guestIds: [`account-of-${first}`],
      note: `Call +34 600 123 123, write to ${last} (ref:customer-bo-2).`,
    });
    const id = await letter();
    accesses.length = 0;
    // As if they were more than are read at once.
    const { eventStore } = await adapter.createStorage();
    const readByPerson = eventStore.readByPerson.bind(eventStore);
    vi.spyOn(eventStore, "readByPerson").mockImplementation((args) =>
      readByPerson({ ...args, limit: 1 }),
    );

    const failure = await app.captureReproduction(id);

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(textOf(failure)).not.toMatch(/bo\.first|bo\.last|600 123 123|customer-bo-2/);
    expect(failure.personal).toEqual(["customer.CustomerRegistered.email"]);
    expect(accesses).toEqual([
      expect.objectContaining({ persons: [PERSON, "customer-bo-2"], outcome: "ok" }),
    ]);
    await expect(retried(failure)).rejects.toMatchObject({ name: "Refused" });
  });

  it.each([
    "«usr:bo:77»",
    "“usr:bo:77”",
    "usr:bo:77’s file",
    "see—usr:bo:77—now",
    "*usr:bo:77*",
    "@usr:bo:77",
    "usr:bo:77@h.example",
    "a+usr:bo:77",
    "https://h.example/u/usr:bo:77/x",
    "x%2Fusr%3Abo%3A77",
    "100% sure, x%2Fusr%3Abo%3A77",
    "患者usr:bo:77です",
    "Íñigo usr:bo:77 Ñ",
    "by USR:BO:77 now",
  ])("finds the person of %s, and the copies of their values", async (written) => {
    const { run, letter, app } = await production();
    await run("registerCustomer", { customerId: "usr:bo:77", email: "bo@example.com" });
    await app.runUntilIdle();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      note: `${written} or bo@example.com`,
    });

    const failure = await app.captureReproduction(await letter());

    expect(textOf(failure)).not.toMatch(/usr(:|%3A)bo|bo@example/i);
  });

  it("names a field no mark makes personal when it holds a personal value and is replaced", async () => {
    const { run, letter, app } = await production();
    await run("registerCustomer", {
      customerId: "customer-bo-2",
      email: "bo@example.com",
      address: { city: "Bilbao", tags: {} },
    });
    await app.runUntilIdle();
    onRegistered = ({ event }) => {
      if (event.payload.referrerId === "Bilbao") throw new Refused("no room");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      referrerId: "Bilbao",
      note: "customer-bo-2",
    });

    const failure = await app.captureReproduction(await letter());

    expect(failure.outcome).toMatchObject({ status: "differs", error: null });
    expect(failure.personal).toEqual([
      "customer.CustomerRegistered.email",
      "customer.CustomerRegistered.referrerId",
    ]);
  });

  it("replaces the id of a person nothing personal is stored of, one forgotten included", async () => {
    const { run, letter, app } = await production();
    await run("bookVisit", { visitId: "visit-1", guest: "guest-7" });
    await run("bookVisit", { visitId: "visit-2", guest: "acme/ana lópez".normalize("NFD") });
    await run("registerCustomer", { customerId: "eva-garcia", email: "eva@example.com" });
    await app.runUntilIdle();
    await app.forget("eva-garcia");
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      referrerId: "guest-7",
      note: "sent by guest-7, acme/ana lópez and eva-garcia.",
    });

    const failure = await app.captureReproduction(await letter());

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(textOf(failure)).not.toMatch(/guest-7|acme|eva-garcia/);
  });

  it("replaces the id of someone only a restriction is stored of", async () => {
    const { run, letter, app } = await production();
    await app.restrict("guest-8", { ground: "objection-pending" });
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      referrerId: "guest-8",
      note: "at 50%, %E0%A4%A",
    });

    const failure = await app.captureReproduction(await letter());

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(textOf(failure)).not.toContain("guest-8");
    expect(textOf(failure)).toContain("at 50%, %E0%A4%A");
  });

  it("repeats a failure whose message has a word that is also someone's name", async () => {
    const { run, letter, app } = await production();
    await run("registerCustomer", {
      customerId: "customer-bo-2",
      email: "bo@example.com",
      address: { city: "Will", tags: {} },
    });
    await app.runUntilIdle();
    onRegistered = () => {
      throw new Refused("it will be refused");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL, note: "customer-bo-2" });

    const { outcome } = await app.captureReproduction(await letter());

    expect(outcome).toEqual({ status: "repeats" });
  });

  it("finds a person's id joined to other words", async () => {
    const { run, letter, app } = await production();
    await run("registerCustomer", { customerId: "customer-bo-2", email: "bo@example.com" });
    await app.runUntilIdle();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", {
      customerId: PERSON,
      email: EMAIL,
      guestIds: ["account-of-customer-bo-2_main"],
      note: "sent to bo@example.com",
    });

    const failure = await app.captureReproduction(await letter());

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(textOf(failure)).not.toMatch(/customer-bo-2|bo@example/);
    expect(textOf(failure)).toContain("account-of-");
  });

  it("captures a failure though an event its handler did not read cannot be read", async () => {
    const { run, letter, app, adapter } = await production();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const id = await letter();
    const { eventStore } = await adapter.createStorage();
    const readByPerson = eventStore.readByPerson.bind(eventStore);
    vi.spyOn(eventStore, "readByPerson").mockImplementation(async (args) =>
      (await readByPerson(args)).map((event) => ({ ...event, schemaVersion: 99 })),
    );

    const failure = await app.captureReproduction(id);

    expect(failure.outcome).toEqual({ status: "repeats" });
    expect(eventStore.readByPerson).toHaveBeenCalled();
  });

  it("gives a handler that reads restricted data on a basis what stands in for it", async () => {
    const { run, app } = await production();
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await app.runUntilIdle();
    await app.restrict(PERSON, { ground: "objection-pending" });
    onRenamed = ({ event }) => {
      if (String(event.payload.email).includes("@")) throw new Refused("stop");
    };
    await run(
      "renameCustomer",
      { customerId: PERSON, email: "new@example.com" },
      { processRestricted: "legal-claims" },
    );

    await app.runUntilIdle();
    const defended = (await app.deadLetters.list()).find(({ kind }) => kind === "policy");
    const { reproduction } = await app.captureReproduction(defended?.id ?? "");

    expect(reproduction.letter.handler).toBe("customer.defendOnCustomerRenamed");
    expect(reproduction.events.at(-1)?.payload).toEqual({
      email: expect.stringMatching(/^[a-z]{3}@[a-z]{7}\.[a-z]{3}$/),
    });
  });

  it("captures what a process read when it failed again, on something else", async () => {
    const { run, letter, app, clock } = await production();
    onStep = ({ commands, event }) =>
      commands
        .debitAccount?.({ accountId: `account-of-${event.aggregateId}`, amount: 50 })
        .catch((error: Error) => {
          throw new ValidationError(error.message, []);
        });
    await run("openAccount", { accountId: `account-of-${PERSON}`, limit: 100 });
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    await app.runUntilIdle();
    await app.restrict(PERSON, { ground: "objection-pending" });
    await run(
      "renameCustomer",
      { customerId: PERSON, email: "new@example.com" },
      { processRestricted: "legal-claims" },
    );
    const id = await letter();
    clock.advance(HOUR_MS);
    await run("openAccount", { accountId: `account-of-${PERSON}`, limit: 10 });
    await app.unrestrict(PERSON, { notice: "given" });
    await app.runUntilIdle();
    expect((await app.deadLetters.get(id))?.errorMessage).toMatch(/has a limit of 10$/);

    const { outcome } = await app.captureReproduction(id);

    expect(outcome).toEqual({ status: "repeats" });
  });

  it("records whose data it had read when it fails", async () => {
    const { run, letter, app, adapter, accesses } = await production();
    onRegistered = ({ commands, event }) =>
      commands.debitAccount?.({ accountId: `account-of-${event.aggregateId}`, amount: 50 });
    await run("openAccount", { accountId: `account-of-${PERSON}`, limit: 10 });
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const id = await letter();
    const { persons } = await adapter.createStorage();
    vi.spyOn(persons, "restrictions").mockRejectedValue(new Error("the store is down"));
    accesses.length = 0;

    await expect(app.captureReproduction(id)).rejects.toThrow("the store is down");

    expect(accesses).toEqual([
      expect.objectContaining({
        operation: "captureReproduction",
        persons: [PERSON],
        outcome: "failed",
      }),
    ]);
  });

  it("writes nothing to the store, and is recorded in the access log with whose data it read", async () => {
    const { run, letter, app, accesses, logDown } = await production();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const id = await letter();
    const before = [await app.events.read(), await app.deadLetters.list()];
    accesses.length = 0;

    await app.captureReproduction(id);

    expect(accesses).toEqual([
      expect.objectContaining({
        operation: "captureReproduction",
        detail: { letter: id },
        persons: [PERSON],
        outcome: "ok",
      }),
    ]);
    expect([await app.events.read(), await app.deadLetters.list()]).toEqual(before);
    logDown();
    await expect(app.captureReproduction(id)).rejects.toThrow("the access log is down");
  });

  it("holds as null what a restriction or a forgetting keeps from the handlers", async () => {
    const { run, letter, app } = await production();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL, note: `To ${EMAIL}` });
    const id = await letter();
    await app.restrict(PERSON, { ground: "objection-pending" });

    const restricted = await app.captureReproduction(id);

    expect(restricted.reproduction.events[0]?.payload).toMatchObject({ email: null });
    expect(textOf(restricted)).not.toContain(EMAIL);
    expect(textOf(restricted)).not.toContain(PERSON);

    await app.unrestrict(PERSON, { notice: "given" });
    await app.forget(PERSON);
    const forgotten = await app.captureReproduction(id);
    expect(forgotten.reproduction.events[0]?.payload).toMatchObject({ email: null });
    // The message is unreadable, so another error of its class would look the same.
    expect(forgotten.outcome).toEqual({ status: "unconfirmed", ports: [] });
  });

  it("replaces what is still in the clear under a former name and shape, and keeps the shape for the upcasts", async () => {
    const reader = stamped({
      aggregates: {
        reader: {
          events: {
            readerJoined: {
              payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
                z.object({
                  userId: person(z.number()),
                  email: personal(z.string()),
                  plan: notPersonal(z.string()),
                }),
              evolve,
            },
          },
          upcasts: {
            readerJoined: {
              formerly: ["ReaderAdded"],
              upcasts: [
                ({ mail, ...rest }: { readonly mail: string }) => ({ ...rest, email: mail }),
              ],
            },
          },
          commands: {},
          policies: {
            greetOnReaderJoined: {
              module: { handler: (args: Reaction) => onRegistered(args) },
            },
          },
          processes: {},
        },
      },
      readModels: {},
    } as unknown as HandBuiltRegistry) as unknown as Registry;
    onRegistered = ({ event }) => {
      throw new Refused(`${event.payload.userId} on ${event.payload.plan}`);
    };
    const adapter = memory();
    const storage = await adapter.createStorage();
    const { app } = await createTestApp<Registry>({
      registry: reader,
      adapter,
      events: [
        {
          aggregateType: "reader",
          aggregateId: "reader-1",
          type: "ReaderAdded",
          payload: { userId: 40721, mail: EMAIL, plan: "gold" },
        },
      ],
    });
    stops.push(() => app.stop());
    // As the policy filed it before the code changed.
    await storage.deadLetterStore.add({
      id: "letter-1",
      kind: "policy",
      handler: "reader.greetOnReaderJoined",
      eventId: "seed-1",
      eventType: "ReaderJoined",
      aggregateType: "reader",
      aggregateId: "reader-1",
      person: null,
      errorType: "terminal",
      errorName: "Refused",
      errorMessage: "40721 on gold",
      attempts: 1,
      firstFailedAt: "2026-01-01T00:00:00.000Z",
      lastFailedAt: "2026-01-01T00:00:00.000Z",
    });

    const { reproduction, outcome } = await app.captureReproduction("letter-1");

    expect(outcome).toEqual({ status: "repeats" });
    expect(reproduction.events).toEqual([
      expect.objectContaining({
        type: "ReaderAdded",
        schemaVersion: 1,
        payload: {
          userId: expect.any(Number),
          mail: expect.stringMatching(/^[a-z]{3}\.[a-z]{6}@[a-z]{7}\.[a-z]{3}$/),
          plan: "gold",
        },
      }),
    ]);
    expect(JSON.stringify(reproduction)).not.toContain("40721");
    expect(JSON.stringify(reproduction)).not.toContain(EMAIL);
  });

  it("refuses a letter there is not, recorded as refused, a recipient's and one of Bounda's own events", async () => {
    const { app, adapter, accesses } = await production();
    await expect(app.captureReproduction("nothing")).rejects.toThrow(NotFoundError);
    expect(accesses).toEqual([
      expect.objectContaining({ operation: "captureReproduction", outcome: "refused" }),
    ]);
    const storage = await adapter.createStorage();
    await storage.deadLetterStore.add({
      id: "notice",
      kind: "recipient",
      handler: "customer.mailer.smtp",
      eventId: "event-1",
      eventType: "PersonalDataForgotten",
      aggregateType: "bounda",
      aggregateId: PERSON,
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "",
      attempts: 1,
      firstFailedAt: "2026-05-04T10:00:00.000Z",
      lastFailedAt: "2026-05-04T10:00:00.000Z",
    });
    await expect(app.captureReproduction("notice")).rejects.toThrow(DeadLetterNotRetriableError);
    await storage.deadLetterStore.add({
      id: "own-event",
      kind: "policy",
      handler: "customer.welcomeOnCustomerRegistered",
      eventId: "event-1",
      eventType: "PersonalDataForgotten",
      aggregateType: "bounda",
      aggregateId: PERSON,
      person: null,
      errorType: "terminal",
      errorName: "Error",
      errorMessage: "",
      attempts: 1,
      firstFailedAt: "2026-05-04T10:00:00.000Z",
      lastFailedAt: "2026-05-04T10:00:00.000Z",
    });
    await expect(app.captureReproduction("own-event")).rejects.toThrow("an event of Bounda's own");
  });
});

describe("createTestApp with a reproduction", () => {
  it("starts its clock at the failure, and refuses what is no reproduction or comes with events", async () => {
    const { run, captured } = await production();
    onRegistered = () => {
      throw new Refused("stop");
    };
    await run("registerCustomer", { customerId: PERSON, email: EMAIL });
    const { reproduction } = await captured();

    const { app, clock } = await createTestApp<Registry>({ registry, reproduction });
    stops.push(() => app.stop());
    expect(clock.now().toISOString()).toBe(reproduction.letter.lastFailedAt);
    expect(await app.deadLetters.list()).toEqual([
      expect.objectContaining({ id: reproduction.letter.id, status: "failed", errorMessage: "" }),
    ]);

    await expect(
      createTestApp<Registry>({ registry, reproduction: { ...reproduction, version: 2 } }),
    ).rejects.toThrow(ValidationError);
    await expect(createTestApp<Registry>({ registry, reproduction, events: [] })).rejects.toThrow(
      ConfigurationError,
    );
  });
});
