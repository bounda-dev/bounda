import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { isSealed } from "./crypto.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;

// Every reminder run, `NotifyCustomer:{"customerId":"c-1","email":"ada@example.com"}`; the
// commands that fail while they are in `failing`.
const ran: string[] = [];
const failing = new Set<string>();

const remind = (fields: (args: CommandPayloadArgs) => object) => ({
  module: {
    payload: (args: CommandPayloadArgs) =>
      args.z.object({ customerId: args.person(args.z.string()), ...fields(args) }),
    handler: ({ command }: { command: { type: string; payload: unknown } }) => {
      if (failing.has(command.type)) throw new ValidationError(command.type, []);
      ran.push(`${command.type}:${JSON.stringify(command.payload)}`);
      return [];
    },
  },
});

// A customer registered with an email, which a redaction may find wrong.
const customer = (commands: Readonly<Record<string, unknown>>) => ({
  events: {
    customerRegistered: {
      payload: ({ z, person, personal }: EventPayloadArgs) =>
        z.object({ customerId: person(z.string()), email: personal(z.string()) }),
      evolve: ({ state }: { state: object }) => state,
    },
  },
  commands: {
    registerCustomer: {
      module: {
        payload: ({ z, person, personal }: CommandPayloadArgs) =>
          z.object({ customerId: person(z.string()), email: personal(z.string()) }),
        handler: ({
          command,
          events,
        }: {
          command: { payload: unknown };
          events: Record<string, (payload: unknown) => unknown>;
        }) => [events.customerRegistered?.(command.payload)],
      },
    },
    ...commands,
  },
  policies: {},
  processes: {},
});

const app = (commands: Readonly<Record<string, unknown>>): Registry =>
  stamped({
    personalData: {
      automatedDecisions: {},
      categories: {
        contact: {
          basis: "contract",
          retention: "2y",
          purposes: ["Remind the customer"],
          sources: ["data-subject"],
        },
      },
    },
    aggregates: { customer: customer(commands) },
    readModels: {},
  } as unknown as Registry);

// Before: a reminder takes the customer's name, sealed, and their `mail`, in the clear or sealed in
// `contact`.
const clear = app({
  remindCustomer: remind(({ z, personal, notPersonal }) => ({
    name: personal(z.string()),
    mail: notPersonal(z.string()),
  })),
});
const sealed = app({
  remindCustomer: remind(({ z, personal }) => ({
    name: personal(z.string()),
    mail: personal(z.string(), { category: "contact" as never }),
  })),
});

// After: the reminder is `NotifyCustomer`, which takes an `email`, marked in the default category.
const renamed = app({
  notifyCustomer: {
    ...remind(({ z, personal }) => ({ name: personal(z.string()), email: personal(z.string()) })),
    upcasts: {
      formerly: ["RemindCustomer"],
      upcasts: [
        ({ customerId, name, mail }: { customerId: string; name: string; mail: string }) => ({
          customerId,
          name,
          email: mail,
        }),
      ],
    },
  },
});

const ADA = { customerId: "c-1", email: "ada@example.com" };
const REMINDER = { customerId: "c-1", name: "Ada", mail: "ada@example.com" };
const NOTIFIED = `NotifyCustomer:${JSON.stringify({ customerId: "c-1", name: "Ada", email: ADA.email })}`;

interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
  failing.clear();
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return {
    open: () => adapter,
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-command-evolution-personal-"));
  directories.push(directory);
  return {
    open: () => {
      const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

let starts = 0;

// An instance of the app, with ids of its own; each start an hour after the one before, past the
// lease of the backfill's walk the one before left.
const start = async (store: Store, registry: Registry) => {
  starts += 1;
  const clock = createFixedClock(new Date(START.getTime() + starts * HOUR));
  const started = await createApp<Registry>({
    registry,
    config: {
      storage: store.open(),
      runtime: { personalData: store.personalData },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => started.stop());
  return { app: started, clock };
};

const send = (
  app: BoundaApp<Registry>,
  type: string,
  payload: object,
  options?: object,
): Promise<unknown> =>
  (app.commands as Record<string, (payload: object, options?: object) => Promise<unknown>>)[type]?.(
    payload,
    options,
  ) as Promise<unknown>;

// Registers the customer, schedules a reminder of them a day later, and files the letter of one
// that failed.
const remindAda = async (store: Store, registry: Registry): Promise<void> => {
  const { app, clock } = await start(store, registry);
  await send(app, "registerCustomer", ADA);
  failing.add("RemindCustomer");
  await send(app, "remindCustomer", REMINDER, { delay: "10m" });
  clock.advance(10 * 60_000);
  await app.runUntilIdle();
  failing.clear();
  await send(app, "remindCustomer", REMINDER, { delay: "1d" });
  await app.runUntilIdle();
  await app.stop();
};

const storedOf = async (store: Store) => {
  const storage = await store.open().createStorage();
  const [entry] = await storage.scheduler.list();
  const [letter] = await storage.deadLetterStore.list();
  return { entry, letter };
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("personal data of a scheduled command that was renamed or changed, on %s", (_name, storeOf) => {
  it("seals, in the shape the command takes now, a value its upcasts move into a field marked since, and runs it so", async () => {
    const store = storeOf();
    await remindAda(store, clear);
    expect(await storedOf(store)).toMatchObject({
      entry: {
        command: { type: "RemindCustomer", payload: { mail: REMINDER.mail } },
        schemaVersion: 1,
      },
      letter: { eventType: "RemindCustomer", payload: { mail: REMINDER.mail } },
    });

    const { app, clock } = await start(store, renamed);
    await app.runUntilIdle();
    const { entry, letter } = await storedOf(store);
    for (const written of [entry?.command.payload, letter?.payload]) {
      const payload = written as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(["customerId", "email", "name"]);
      expect(payload.customerId).toBe("c-1");
      expect(isSealed(payload.name)).toBe(true);
      expect(isSealed(payload.email)).toBe(true);
    }
    expect(entry).toMatchObject({ command: { type: "RemindCustomer" }, schemaVersion: 2 });
    expect(entry?.persons?.map(({ person }) => person)).toEqual(["c-1"]);
    expect(letter).toMatchObject({ eventType: "RemindCustomer", schemaVersion: 2 });

    clock.advance(24 * HOUR);
    await app.runUntilIdle();
    await app.deadLetters.retry(letter?.id ?? "");
    expect(ran).toEqual([NOTIFIED, NOTIFIED]);
  });

  it("exports a command stored under a former name and shape under its current ones, each field in the category its envelope names", async () => {
    const store = storeOf();
    await remindAda(store, sealed);

    const { app } = await start(store, renamed);
    await app.runUntilIdle();
    expect(await storedOf(store)).toMatchObject({
      entry: { schemaVersion: 1 },
      letter: { schemaVersion: 1 },
    });
    const exported = await app.exportPersonalData("c-1");
    expect(exported.scheduledCommands).toMatchObject([
      {
        type: "NotifyCustomer",
        data: { name: "Ada", email: "ada@example.com" },
        categories: { name: "default", email: "contact" },
      },
    ]);
    expect(exported.deadLetters).toMatchObject([
      {
        kind: "scheduled",
        handler: "NotifyCustomer",
        data: { name: "Ada", email: "ada@example.com" },
        categories: { name: "default", email: "contact" },
      },
    ]);
    for (const { data } of [...exported.scheduledCommands, ...exported.deadLetters]) {
      expect(data).not.toHaveProperty("mail");
    }

    await app.freezeTenant("default");
    const held: unknown[] = [];
    for await (const part of await app.exportTenant("default")) {
      if (part.kind === "scheduledCommand") held.push(part.scheduledCommand);
      if (part.kind === "deadLetter") held.push(part.deadLetter);
    }
    const asNow = {
      payload: { customerId: "c-1", name: "Ada", email: "ada@example.com" },
      categories: { name: "default", email: "contact" },
    };
    expect(held).toMatchObject([
      { type: "NotifyCustomer", ...asNow },
      { kind: "scheduled", handler: "NotifyCustomer", eventType: "NotifyCustomer", ...asNow },
    ]);
    expect(held[1]).not.toHaveProperty("schemaVersion");
  });

  it("cancels a command and removes a letter that hold a redacted value under a former name and shape", async () => {
    const store = storeOf();
    await remindAda(store, clear);

    const { app } = await start(store, renamed);
    const storage = await store.open().createStorage();
    const [registered] = await storage.eventStore.readByPerson({
      person: "c-1",
      afterPosition: 0,
      limit: 10,
    });
    await app.redact("c-1", {
      events: [
        {
          aggregateType: "customer",
          aggregateId: registered?.aggregateId ?? "",
          type: "CustomerRegistered",
          id: registered?.id ?? "",
          fields: ["email"],
        },
      ],
    } as never);
    const reminders = (await storage.scheduler.list()).filter(
      ({ command }) => command.type === "RemindCustomer",
    );
    expect(reminders).toEqual([]);
    expect(await storage.deadLetterStore.list()).toEqual([]);
  });

  it("keeps the letters of a renamed command as the letters of a command the app runs", async () => {
    const store = storeOf();
    await remindAda(store, sealed);

    const { app } = await start(store, renamed);
    expect(await app.deadLetters.list()).toMatchObject([{ handler: "NotifyCustomer" }]);
    expect((await app.status()).deadLetterRetention).toMatchObject({ withoutHandler: 0 });
  });
});
