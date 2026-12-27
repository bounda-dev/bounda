import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import {
  DeadLetterNotRetriableError,
  SealedElsewhereError,
  ValidationError,
} from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataForgottenEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import { person, personal } from "../../modules/personal.ts";
import { createTestApp, expectForgotten } from "../../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { createRecordingLogger, keysOver, newStoredKey, removeKeys } from "../test-support.ts";
import { heldCommandFields, openCommandPayload, sealCommandPayload } from "./commands.ts";
import { isSealed } from "./crypto.ts";
import { type PersonalMarks, personalMarksOf } from "./marks.ts";
import { commandPlaces, type StoredCommandIdentity } from "./places.ts";
import type { FieldPlaces } from "./sealed-place.ts";

const received: unknown[] = [];
// Runs inside `remindCustomer`'s handler once, before it answers.
let whileRunning: (() => Promise<unknown>) | null = null;
let failing = false;

type Builders = Record<string, (payload?: unknown) => unknown>;

const registry = stamped({
  aggregates: {
    customer: {
      events: {
        customerInvited: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.email()) }),
          evolve: () => ({}),
        },
        customerReminded: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ to: personal(z.email()) }),
          evolve: () => ({}),
        },
      },
      commands: {
        remindCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: personal(z.email()) }),
            handler: async ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: Builders;
            }) => {
              received.push(command.payload);
              const run = whileRunning;
              whileRunning = null;
              await run?.();
              if (failing) throw new ValidationError("the mail server refused it", []);
              return [events.customerReminded?.({ to: command.payload.email })];
            },
          },
        },
        inviteCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: personal(z.email()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: Builders;
            }) => [events.customerInvited?.({ email: command.payload.email })],
          },
        },
        introduceFriend: {
          module: {
            payload: ({ z, personal, person, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                friendId: person(z.string()),
                note: personal(z.string()).optional(),
              }),
            handler: ({ command }: { command: { payload: unknown } }) => {
              received.push(command.payload);
              return [];
            },
          },
        },
      },
      policies: {
        remindOnCustomerInvited: {
          module: {
            on: "CustomerInvited",
            handler: async ({
              event,
              commands,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              commands: Record<string, (payload: unknown, options: unknown) => Promise<unknown>>;
            }) => {
              if (event.payload.email === null) return;
              await commands.remindCustomer?.(
                { customerId: event.aggregateId, email: event.payload.email },
                { delay: "1m" },
              );
            },
          },
          source: "customer",
        },
      },
      processes: {},
    },
  },
  readModels: {},
} as const satisfies HandBuiltRegistry);

const ana = { customerId: "c-1", email: "ana@example.com" };

const setup = async () => {
  received.length = 0;
  whileRunning = null;
  failing = false;
  const adapter = memory();
  const storage = await adapter.createStorage();
  const { logger, entries: logs } = createRecordingLogger();
  const { app, clock } = await createTestApp({ registry, adapter, logger });
  const runDue = async () => {
    clock.advance(60_000);
    await app.runUntilIdle();
  };
  const forgottenPayload = async () => {
    const events = await app.events.read();
    const forgotten = events.filter((event) => event.type === "PersonalDataForgotten");
    return (forgotten.at(-1) as PersonalDataForgottenEvent | undefined)?.payload;
  };
  return { app, clock, storage, logs, runDue, forgottenPayload };
};

describe("sealCommandPayload and openCommandPayload", () => {
  const marks = (shape: z.ZodRawShape) =>
    personalMarksOf({ schema: z.object(shape), path: "aggregates.customer.commands.c" });

  const placesFor = (type: string, ...persons: readonly string[]): FieldPlaces =>
    commandPlaces({
      dedupeKey: "command:c",
      type,
      aggregateId: "c-1",
      persons: (persons.length === 0 ? ["c-1"] : persons).map((person) => ({ person })),
    });

  it("seals the marked fields with the key of the aggregate's person, creating it", async () => {
    const storage = await memory().createStorage();
    const sealed = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { customerId: "c-1", email: "ana@example.com" },
      marks: marks({ customerId: z.string(), email: personal(z.email()) }),
      keys: keysOver(storage.personalKeys),
    });
    const key = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(sealed.persons).toEqual([{ person: "c-1", fingerprint: key?.fingerprint }]);
    const payload = sealed.payload as { customerId: unknown; email: unknown };
    expect(payload.customerId).toBe("c-1");
    expect(isSealed(payload.email)).toBe(true);
    expect(
      await openCommandPayload({
        payload,
        places: placesFor("RemindCustomer"),
        keys: keysOver(storage.personalKeys),
      }),
    ).toEqual({
      payload: { customerId: "c-1", email: "ana@example.com" },
      forgotten: false,
      opened: [{ person: "c-1", fingerprint: key?.fingerprint }],
      envelopes: { email: { person: "c-1", category: DEFAULT_PERSONAL_CATEGORY } },
    });
  });

  it("seals the fields of each category under the person's key of that category", async () => {
    const storage = await memory().createStorage();
    const sealed = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { email: "ana@example.com", iban: "ES00", name: "Ana" },
      marks: marks({
        email: personal(z.email(), { category: "profile" }),
        iban: personal(z.string(), { category: "invoices" }),
        name: personal(z.string(), { category: "profile" }),
      }),
      keys: keysOver(storage.personalKeys),
    });
    const profile = await storage.personalKeys.get("c-1", "profile");
    const invoices = await storage.personalKeys.get("c-1", "invoices");
    expect(profile?.fingerprint).not.toBe(invoices?.fingerprint);
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
    expect(sealed.persons).toEqual([
      { person: "c-1", fingerprint: profile?.fingerprint },
      { person: "c-1", fingerprint: invoices?.fingerprint },
    ]);
    const payload = sealed.payload as Record<string, SealedValue>;
    expect(payload.email?.$personal).toMatchObject({
      category: "profile",
      key: profile?.fingerprint,
    });
    expect(payload.iban?.$personal).toMatchObject({
      category: "invoices",
      key: invoices?.fingerprint,
    });
    await storage.personalKeys.remove("c-1", invoices?.fingerprint ?? "");
    expect(
      await openCommandPayload({
        payload,
        places: placesFor("RemindCustomer"),
        keys: keysOver(storage.personalKeys),
      }),
    ).toEqual({
      payload: { email: "ana@example.com", iban: null, name: "Ana" },
      forgotten: true,
      opened: [{ person: "c-1", fingerprint: profile?.fingerprint }],
      envelopes: {
        email: { person: "c-1", category: "profile" },
        iban: { person: "c-1", category: "invoices" },
        name: { person: "c-1", category: "profile" },
      },
    });
  });

  it("tells of a value that moved what it was sealed in before", async () => {
    const storage = await memory().createStorage();
    const { payload } = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { email: "ana@example.com", name: "Ana" },
      marks: marks({ email: personal(z.email()), name: personal(z.string()) }),
      keys: keysOver(storage.personalKeys),
      moved: [{ value: "ana@example.com", sealedIn: ["cards", DEFAULT_PERSONAL_CATEGORY] }],
    });
    const sealed = payload as Record<string, SealedValue>;
    expect(sealed.email?.$personal.before).toEqual(["cards"]);
    expect(sealed.name?.$personal).not.toHaveProperty("before");
  });

  it("seals under the person a field names, and keeps the key in force", async () => {
    const storage = await memory().createStorage();
    const kept = await storage.personalKeys.add(
      "f-1",
      DEFAULT_PERSONAL_CATEGORY,
      await newStoredKey(),
    );
    const sealed = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "IntroduceFriend",
      aggregateId: "c-1",
      payload: { customerId: "c-1", friendId: "f-1", note: "old friend" },
      marks: marks({ friendId: person(z.string()), note: personal(z.string()) }),
      keys: keysOver(storage.personalKeys),
    });
    expect(sealed.persons).toEqual([{ person: "f-1", fingerprint: kept.fingerprint }]);
    expect(await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
  });

  it("leaves a payload with nothing to seal as it is, naming no one and keying no one", async () => {
    const storage = await memory().createStorage();
    const shape = { friendId: person(z.string()), note: personal(z.string()).optional() };
    for (const [payload, payloadMarks] of [
      [{ friendId: "f-1" }, marks(shape)],
      [{ friendId: "f-1", note: "hi" }, null],
      ["not an object", marks(shape)],
    ] as const) {
      expect(
        await sealCommandPayload({
          dedupeKey: "command:c",
          type: "IntroduceFriend",
          aggregateId: "c-1",
          payload,
          marks: payloadMarks,
          keys: keysOver(storage.personalKeys),
        }),
      ).toEqual({ payload, persons: [] });
    }
    expect(await storage.personalKeys.get("f-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
  });

  it.each([undefined, "", 42n])(
    "refuses a person field that names no one: %s",
    async (friendId) => {
      const storage = await memory().createStorage();
      await expect(
        sealCommandPayload({
          dedupeKey: "command:c",
          type: "IntroduceFriend",
          aggregateId: "c-1",
          payload: { friendId, note: "hi" },
          marks: marks({ friendId: person(z.string()), note: personal(z.string()) }),
          keys: keysOver(storage.personalKeys),
        }),
      ).rejects.toThrow(
        new ValidationError('Command IntroduceFriend names no person in "friendId"', [
          { path: ["friendId"], message: "Expected a non-empty string" },
        ]),
      );
    },
  );

  it("refuses a payload that carries an envelope, marked or not", async () => {
    const storage = await memory().createStorage();
    const envelope = { $personal: { person: "c-1", key: "k", iv: "iv", data: "d" } };
    for (const [payload, payloadMarks] of [
      [
        { friendId: "f-1", note: envelope },
        marks({ friendId: person(z.string()), note: personal(z.string()) }),
      ],
      [{ friendId: "f-1", note: envelope }, null],
    ] as const) {
      await expect(
        sealCommandPayload({
          dedupeKey: "command:c",
          type: "IntroduceFriend",
          aggregateId: "c-1",
          payload,
          marks: payloadMarks,
          keys: keysOver(storage.personalKeys),
        }),
      ).rejects.toThrow(
        new ValidationError(
          'Command IntroduceFriend carries a sealed value in "note": personal fields are sealed by the runtime, never by a caller',
          [{ path: ["note"], message: "Expected a value, not an envelope" }],
        ),
      );
    }
    expect(await storage.personalKeys.get("f-1", DEFAULT_PERSONAL_CATEGORY)).toBeNull();
  });

  it("opens to null, telling it forgotten, a field whose key is gone or was replaced", async () => {
    const storage = await memory().createStorage();
    const { payload } = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { email: "ana@example.com", plan: "pro" },
      marks: marks({ email: personal(z.email()), plan: z.string() }),
      keys: keysOver(storage.personalKeys),
    });
    await removeKeys(storage.personalKeys, "c-1");
    const forgotten = {
      payload: { email: null, plan: "pro" },
      forgotten: true,
      opened: [],
      envelopes: { email: { person: "c-1", category: DEFAULT_PERSONAL_CATEGORY } },
    };
    expect(
      await openCommandPayload({
        payload,
        places: placesFor("RemindCustomer"),
        keys: keysOver(storage.personalKeys),
      }),
    ).toEqual(forgotten);
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    expect(
      await openCommandPayload({
        payload,
        places: placesFor("RemindCustomer"),
        keys: keysOver(storage.personalKeys),
      }),
    ).toEqual(forgotten);
  });

  it("names a person by a numeric id, as text", async () => {
    const storage = await memory().createStorage();
    const sealed = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "IntroduceFriend",
      aggregateId: "c-1",
      payload: { friendId: 7, note: "hi" },
      marks: marks({ friendId: person(z.number()), note: personal(z.string()) }),
      keys: keysOver(storage.personalKeys),
    });
    expect(sealed.persons.map((held) => held.person)).toEqual(["7"]);
  });

  it("reads each person's key once, and opens each field under its own person's key", async () => {
    const storage = await memory().createStorage();
    const shape = {
      friendId: person(z.string()),
      a: personal(z.string()),
      b: personal(z.string()),
    };
    const sealedFor = async (friendId: string, a: string, b: string) =>
      (
        await sealCommandPayload({
          dedupeKey: "command:c",
          type: "IntroduceFriend",
          aggregateId: "c-1",
          payload: { friendId, a, b },
          marks: marks(shape),
          keys: keysOver(storage.personalKeys),
        })
      ).payload as Record<string, unknown>;
    const introduced = placesFor("IntroduceFriend", "f-1", "f-2");
    const ana = await sealedFor("f-1", "a1", "b1");
    const bo = await sealedFor("f-2", "a2", "b2");
    const reads: string[] = [];
    const keys = keysOver({
      ...storage.personalKeys,
      find: (person: string, fingerprint: string) => {
        reads.push(person);
        return storage.personalKeys.find(person, fingerprint);
      },
    });
    const anaKey = await storage.personalKeys.get("f-1", DEFAULT_PERSONAL_CATEGORY);
    const boKey = await storage.personalKeys.get("f-2", DEFAULT_PERSONAL_CATEGORY);
    expect(await openCommandPayload({ payload: ana, places: introduced, keys })).toEqual({
      payload: { friendId: "f-1", a: "a1", b: "b1" },
      forgotten: false,
      opened: [{ person: "f-1", fingerprint: anaKey?.fingerprint }],
      envelopes: {
        a: { person: "f-1", category: DEFAULT_PERSONAL_CATEGORY },
        b: { person: "f-1", category: DEFAULT_PERSONAL_CATEGORY },
      },
    });
    expect(reads).toEqual(["f-1"]);
    expect(
      await openCommandPayload({ payload: { a: ana.a, b: bo.b }, places: introduced, keys }),
    ).toEqual({
      payload: { a: "a1", b: "b2" },
      forgotten: false,
      opened: [
        { person: "f-1", fingerprint: anaKey?.fingerprint },
        { person: "f-2", fingerprint: boKey?.fingerprint },
      ],
      envelopes: {
        a: { person: "f-1", category: DEFAULT_PERSONAL_CATEGORY },
        b: { person: "f-2", category: DEFAULT_PERSONAL_CATEGORY },
      },
    });
  });

  it("opens a field only in the command it was sealed for, and only for those that command names", async () => {
    const storage = await memory().createStorage();
    const keys = keysOver(storage.personalKeys);
    const { payload } = await sealCommandPayload({
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { email: "ana@example.com", backup: "ana@example.org" },
      marks: marks({ email: personal(z.email()), backup: personal(z.email()) }),
      keys,
    });
    const { email, backup } = payload as Record<string, unknown>;
    const own = {
      dedupeKey: "command:c",
      type: "RemindCustomer",
      aggregateId: "c-1",
      persons: [{ person: "c-1" }],
    };
    const open = (held: unknown, command: StoredCommandIdentity) =>
      openCommandPayload({ payload: held, places: commandPlaces(command), keys });
    expect(await open(payload, own)).toMatchObject({
      payload: { email: "ana@example.com", backup: "ana@example.org" },
    });
    for (const other of [
      { ...own, dedupeKey: "command:d" },
      { ...own, type: "CallCustomer" },
      { ...own, aggregateId: "c-2" },
      { ...own, persons: [{ person: "c-2" }] },
      { ...own, persons: [] },
      { ...own, persons: undefined },
    ]) {
      await expect(open(payload, other)).rejects.toThrow(SealedElsewhereError);
    }
    await expect(open({ email: backup, backup: email }, own)).rejects.toThrow(
      'The sealed value in "email" of command RemindCustomer, scheduled as command:c does not open there',
    );
  });

  it("opens a payload that holds nothing sealed as it is", async () => {
    const storage = await memory().createStorage();
    for (const payload of [{ email: "ana@example.com" }, "text", null]) {
      expect(
        await openCommandPayload({
          payload,
          places: placesFor("RemindCustomer"),
          keys: keysOver(storage.personalKeys),
        }),
      ).toEqual({
        payload,
        forgotten: false,
        opened: [],
        envelopes: {},
      });
    }
  });

  it("holds of a person the fields the command marks and every field sealed for them, as the payload has them", () => {
    const envelopes = {
      email: { person: "c-1", category: "invoices" },
      former: { person: "c-1", category: DEFAULT_PERSONAL_CATEGORY },
      friend: { person: "f-1", category: DEFAULT_PERSONAL_CATEGORY },
    };
    const payload = { email: "a", former: "b", friend: "c", note: "d" };
    const marks: PersonalMarks = {
      person: null,
      fields: ["email", "note", "absent"],
      categories: {},
    };
    expect(heldCommandFields({ marks, payload, envelopes, person: "c-1" })).toEqual([
      "email",
      "note",
      "former",
    ]);
    expect(heldCommandFields({ marks: null, payload, envelopes, person: "c-1" })).toEqual([
      "email",
      "former",
    ]);
    expect(heldCommandFields({ marks, payload: "text", envelopes: {}, person: "c-1" })).toEqual([]);
  });
});

describe("personal data in delayed commands", () => {
  it("stores a delayed command's personal fields sealed and runs it with them in the clear", async () => {
    const { app, storage, runDue } = await setup();
    await app.commands.remindCustomer(ana, { delay: "1m" });
    const [entry] = await storage.scheduler.list();
    const key = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(entry?.persons).toEqual([{ person: "c-1", fingerprint: key?.fingerprint }]);
    expect(isSealed((entry?.command.payload as { email?: unknown } | undefined)?.email)).toBe(true);
    expect(JSON.stringify(entry)).not.toContain("ana@example.com");
    await runDue();
    expect(received).toEqual([ana]);
    expect(await storage.scheduler.list()).toEqual([]);
    await app.stop();
  });

  it("seals what a policy schedules from its unit of work", async () => {
    const { app, storage, runDue } = await setup();
    await app.commands.inviteCustomer(ana);
    await app.runUntilIdle();
    const [entry] = await storage.scheduler.list();
    expect(entry?.command.type).toBe("RemindCustomer");
    expect(entry?.persons?.map((held) => held.person)).toEqual(["c-1"]);
    expect(JSON.stringify(entry)).not.toContain("ana@example.com");
    await runDue();
    expect(received).toEqual([ana]);
    await app.stop();
  });

  it("seals what it stores with an idempotency key too", async () => {
    const { app, storage } = await setup();
    await app.commands.remindCustomer(ana, { delay: "1m", idempotencyKey: "remind-1" });
    expect(JSON.stringify(await storage.scheduler.list())).not.toContain("ana@example.com");
    await app.stop();
  });

  it("cancels a person's delayed commands on forget, and names them in PersonalDataForgotten", async () => {
    const { app, storage, runDue, forgottenPayload } = await setup();
    await app.commands.remindCustomer(ana, { delay: "1m" });
    await app.commands.remindCustomer(
      { customerId: "c-2", email: "bo@example.com" },
      { delay: "1m" },
    );
    await app.commands.introduceFriend(
      { customerId: "c-2", friendId: "c-1", note: "met at school" },
      { delay: "2m" },
    );
    const named = (await storage.scheduler.list()).filter((entry) =>
      entry.persons?.some((held) => held.person === "c-1"),
    );
    expect(named).toHaveLength(2);

    await app.forget("c-1");
    expect(await forgottenPayload()).toEqual({
      personId: "c-1",
      reason: "requested",
      whole: true,
      categories: [DEFAULT_PERSONAL_CATEGORY],
      retained: [],
      expired: [],
      fingerprints: [expect.any(String)],
      cancelledCommands: named.map((entry) => ({
        commandId: entry.dedupeKey.replace(/^command:/, ""),
        type: entry.command.type,
      })),
      removedDeadLetters: [],
    });
    expect((await storage.scheduler.list()).map((entry) => entry.command.aggregateId)).toEqual([
      "c-2",
    ]);
    await runDue();
    await runDue();
    expect(received).toEqual([{ customerId: "c-2", email: "bo@example.com" }]);
    await expectForgotten(app, "c-1", { places: { received } });
    await app.stop();
  });

  it("dead-letters a delayed command sealed, shows it opened, and removes it on forget", async () => {
    const { app, clock, storage, runDue, forgottenPayload } = await setup();
    failing = true;
    await app.commands.remindCustomer(ana, { delay: "1m" });
    await runDue();
    const [stored] = await storage.deadLetterStore.list();
    const key = await storage.personalKeys.get("c-1", DEFAULT_PERSONAL_CATEGORY);
    expect(stored?.persons).toEqual([{ person: "c-1", fingerprint: key?.fingerprint }]);
    expect(JSON.stringify(stored)).not.toContain("ana@example.com");
    const opened = {
      ...stored,
      payload: ana,
      errorMessage: "the mail server refused it",
      errorStack: expect.stringContaining("the mail server refused it"),
    };
    expect(await app.deadLetters.list()).toEqual([opened]);
    expect(await app.deadLetters.get(stored?.id ?? "")).toEqual(opened);
    expect(await app.deadLetters.discard(stored?.id ?? "")).toEqual({
      ...opened,
      status: "discarded",
      resolvedAt: clock.now().toISOString(),
    });

    await app.forget("c-1");
    expect(await storage.deadLetterStore.list()).toEqual([]);
    expect(await forgottenPayload()).toEqual({
      personId: "c-1",
      reason: "requested",
      whole: true,
      categories: [DEFAULT_PERSONAL_CATEGORY],
      retained: [],
      expired: [],
      fingerprints: [key?.fingerprint],
      cancelledCommands: [],
      removedDeadLetters: [{ id: stored?.id, commandType: "RemindCustomer" }],
    });
    await expectForgotten(app, "c-1");
    await app.stop();
  });

  it("retries a dead-lettered delayed command with its payload opened", async () => {
    const { app, runDue } = await setup();
    failing = true;
    await app.commands.remindCustomer(ana, { delay: "1m" });
    await runDue();
    failing = false;
    const [letter] = await app.deadLetters.list();
    expect(await app.deadLetters.retry(letter?.id ?? "")).toMatchObject({
      payload: ana,
      status: "retried",
    });
    expect(received).toEqual([ana, ana]);
    await app.stop();
  });

  it.each([
    ["answers", false],
    ["fails", true],
  ])(
    "writes nothing, no dead letter either, for a run a forget overtakes while its handler %s",
    async (_, fails) => {
      const { app, storage, runDue, forgottenPayload } = await setup();
      failing = fails;
      await app.commands.remindCustomer(ana, { delay: "1m" });
      whileRunning = () => app.forget("c-1");
      await runDue();
      expect(whileRunning).toBeNull();
      expect(received).toEqual([ana]);
      expect((await app.events.read()).map((event) => event.type)).toEqual([
        "PersonalDataForgotten",
      ]);
      expect((await forgottenPayload())?.cancelledCommands).toHaveLength(1);
      expect(await storage.deadLetterStore.list()).toEqual([]);
      expect(await storage.scheduler.list()).toEqual([]);
      await app.stop();
    },
  );

  it("drops, never running it, a delayed command sealed under a key its person no longer holds", async () => {
    const { app, storage, logs, runDue } = await setup();
    await app.commands.remindCustomer(ana, { delay: "1m" });
    await removeKeys(storage.personalKeys, "c-1");
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, await newStoredKey());
    await runDue();
    expect(received).toEqual([]);
    expect(await storage.scheduler.list()).toEqual([]);
    expect(await storage.deadLetterStore.list()).toEqual([]);
    expect(logs).toContainEqual({
      level: "warn",
      message: "scheduled command dropped: its person was forgotten",
      fields: { command: "RemindCustomer", dedupeKey: expect.stringMatching(/^command:/) },
    });
    await app.stop();
  });

  it("refuses to retry a dead letter whose person was forgotten since, and shows its fields as null", async () => {
    const { app, storage, runDue } = await setup();
    failing = true;
    await app.commands.remindCustomer(ana, { delay: "1m" });
    await runDue();
    failing = false;
    await removeKeys(storage.personalKeys, "c-1");
    const [letter] = await app.deadLetters.list();
    expect(letter?.payload).toEqual({ customerId: "c-1", email: null });
    await expect(app.deadLetters.retry(letter?.id ?? "")).rejects.toThrow(
      new DeadLetterNotRetriableError(
        'Command "RemindCustomer" holds personal data of a person forgotten since',
      ),
    );
    expect(received).toEqual([ana]);
    expect((await app.deadLetters.get(letter?.id ?? ""))?.status).toBe("failed");
    await app.stop();
  });

  it("runs a delayed command stored before its fields were marked as it was written, beyond forget's reach", async () => {
    const { app, storage, runDue, forgottenPayload } = await setup();
    await storage.scheduler.schedule({
      dedupeKey: "command:legacy",
      command: { type: "RemindCustomer", aggregateId: "c-1", payload: ana },
      executeAt: new Date("2026-01-01T00:00:30.000Z"),
      scheduledAt: new Date("2026-01-01T00:00:30.000Z"),
      context: { correlationId: "legacy", causationId: "legacy", depth: 0 },
    });
    await app.forget("c-1");
    expect((await forgottenPayload())?.cancelledCommands).toEqual([]);
    await runDue();
    expect(received).toEqual([ana]);
    await app.stop();
  });
});
