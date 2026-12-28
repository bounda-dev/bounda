import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ValidationError } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { ledgerFor } from "../test-support.ts";

const START = new Date("2026-05-01T00:00:00.000Z");

// The reminders that ran, by the payload each handler read, and whether they fail.
const ran: unknown[] = [];
let failing = false;

afterEach(() => {
  ran.length = 0;
  failing = false;
});

// How the reminder takes the email: as `email` or `mail`; as `email`, which an upcast renames
// `mail`; as `email`, beside a `note` an upcast adds; or as `email` or, in marketing, `mail`, which
// an upcast merges into it.
type Reminder = "email" | "mail" | "renamed" | "noted" | "paired" | "merged";

const upcastsOf: Readonly<Record<Reminder, readonly ((payload: never) => unknown)[]>> = {
  email: [],
  mail: [],
  renamed: [({ mail, ...rest }: { readonly mail: unknown }) => ({ ...rest, email: mail })],
  noted: [(payload: object) => ({ ...payload, note: "hello" })],
  paired: [],
  merged: [
    ({ mail, email, ...rest }: { readonly mail?: unknown; readonly email?: unknown }) => ({
      ...rest,
      email: email ?? mail,
    }),
  ],
};

// The email is in `category`; the default one when it is `undefined`.
const registryOf = (
  category: "marketing" | "billing" | undefined,
  reminder: Reminder = "email",
): Registry =>
  stamped({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                email: personal(z.email(), category === undefined ? undefined : { category }),
              }),
            evolve: () => ({}),
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.email()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string } };
                events: Record<string, (payload?: unknown) => unknown>;
              }) => [events.customerRegistered?.({ email: command.payload.email })],
            },
          },
          remindCustomer: {
            module: {
              payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  [reminder === "mail" ? "mail" : "email"]: personal(
                    reminder === "paired" ? z.email().optional() : z.email(),
                    category === undefined ? undefined : { category },
                  ),
                  ...(reminder === "paired"
                    ? { mail: personal(z.email().optional(), { category: "marketing" }) }
                    : {}),
                  ...(reminder === "noted" ? { note: notPersonal(z.string()) } : {}),
                }),
              handler: ({ command }: { command: { payload: unknown } }) => {
                if (failing) throw new ValidationError("nobody is home", []);
                ran.push(command.payload);
                return [];
              },
            },
            ...(upcastsOf[reminder].length === 0
              ? {}
              : { upcasts: { upcasts: upcastsOf[reminder] } }),
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels: {},
    personalData: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        marketing: {
          basis: "consent",
          retention: "2y",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
        billing: {
          basis: "contract",
          retention: "2y",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
  } as unknown as Registry);

let starts = 0;

// Each start an hour after the one before, past the lease of the walk that one left: until then the
// walk rewrites nothing stored in an older shape.
const start = async (
  adapter: Adapter,
  category: "marketing" | "billing" | undefined,
  reminder?: Reminder,
  // The database of the ledger it takes.
  ledgerOf = adapter,
) => {
  starts += 1;
  const clock = createFixedClock(new Date(START.getTime() + starts * 3_600_000));
  const app = await createApp({
    registry: registryOf(category, reminder),
    config: {
      storage: adapter,
      runtime: { personalData: { forgetLedger: { store: ledgerFor(ledgerOf) } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  return Object.assign(app, { clock });
};

const sealedEmail = async (adapter: Adapter) => {
  const storage = await adapter.createStorage();
  const [event] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
  const [scheduled] = await storage.scheduler.list();
  return {
    event: (event?.payload as { email: SealedValue } | undefined)?.email.$personal,
    scheduled: (scheduled?.command.payload as { email?: SealedValue } | undefined)?.email
      ?.$personal,
    persons: scheduled?.persons,
  };
};

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("a field moved to another category, on %s", (_name, adapterOf) => {
  it("is sealed anew under its new category, so forgetting the old one no longer reaches it and forgetting the new one does", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, "marketing");
    await before.commands.registerCustomer?.({ customerId: "c-1", email: "ada@example.com" });
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "ada@example.com" },
      { delay: "1d" },
    );
    await before.runUntilIdle();
    await before.stop();
    expect((await sealedEmail(adapter)).event?.category).toBe("marketing");

    const after = await start(adapter, "billing");
    await after.runUntilIdle();
    const moved = await sealedEmail(adapter);
    expect(moved.event?.category).toBe("billing");
    expect(moved.scheduled?.category).toBe("billing");
    expect(moved.persons).toEqual([{ person: "c-1", fingerprint: moved.scheduled?.key }]);
    await after.forget("c-1", { categories: ["marketing"] });
    const [read] = await after.events.read({ limit: 1 });
    expect((await after.exportPersonalData("c-1")).events[0]?.data).toEqual({
      email: "ada@example.com",
    });
    expect(read?.type).toBe("CustomerRegistered");
    expect((await adapter.createStorage().then((s) => s.scheduler.list())).length).toBe(1);
    await after.forget("c-1", { categories: ["billing"] });
    expect((await after.exportPersonalData("c-1")).events[0]?.data).toEqual({ email: null });
    expect((await adapter.createStorage().then((s) => s.scheduler.list())).length).toBe(0);
    await after.stop();
  });

  it("is redacted under the category it was sealed anew in, and the scheduled command holding it goes", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, "marketing");
    await before.commands.registerCustomer?.({ customerId: "c-1", email: "ada@example.com" });
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "ada@example.com" },
      { delay: "1d" },
    );
    await before.runUntilIdle();
    await before.stop();

    const after = await start(adapter, "billing");
    await after.runUntilIdle();
    const [registered] = (await after.exportPersonalData("c-1")).events;
    if (registered === undefined) throw new Error("not registered");
    const redacted = await after.redact("c-1", { events: [{ ...registered, fields: ["email"] }] });
    await after.runUntilIdle();
    const [event] = await after.events.read({ after: redacted.position - 1, limit: 1 });
    expect(event?.payload).toMatchObject({
      categories: ["billing"],
      cancelledCommands: [{ type: "RemindCustomer" }],
    });
    expect((await after.exportPersonalData("c-1")).events[0]).toMatchObject({
      data: { email: null },
      categories: { email: "billing" },
      redacted: ["email"],
    });
    expect((await sealedEmail(adapter)).event?.category).toBe("billing");
    expect((await adapter.createStorage().then((s) => s.scheduler.list())).length).toBe(0);
    await after.stop();
  });

  it("moves to and from the default category, and leaves what no key opens any more as it is", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, undefined);
    await before.commands.registerCustomer?.({ customerId: "c-1", email: "ada@example.com" });
    await before.commands.registerCustomer?.({ customerId: "c-2", email: "bo@example.com" });
    await before.forget("c-2");
    await before.runUntilIdle();
    await before.stop();

    const storage = await adapter.createStorage();
    const emails = async () =>
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 10 }))
        .filter(({ type }) => type === "CustomerRegistered")
        .map(({ payload }) => (payload as { email: SealedValue }).email.$personal.category);
    const marketing = await start(adapter, "marketing");
    await marketing.runUntilIdle();
    // The default category keeps without end what marketing keeps 2 years: the move waits.
    expect(await emails()).toEqual([undefined, undefined]);
    await marketing.acceptPersonalDataChanges();
    await marketing.stop();
    const accepted = await start(adapter, "marketing");
    await accepted.runUntilIdle();
    expect(await emails()).toEqual(["marketing", undefined]);
    await accepted.stop();

    const back = await start(adapter, undefined);
    await back.runUntilIdle();
    expect((await sealedEmail(adapter)).event?.category).toBeUndefined();
    expect((await back.exportPersonalData("c-1")).events[0]?.data).toEqual({
      email: "ada@example.com",
    });
    await back.stop();
  });

  // The deploy that moves the email also gives the reminder another shape, so the walk meets a
  // scheduled one and the letter of one that failed in the shape before.
  describe.each([
    ["renamed by an upcast", "mail", "renamed", {}],
    ["beside a field an upcast adds", "email", "noted", { note: "hello" }],
  ] as const)("in a command, %s", (_shape, first, then, added) => {
    const reminded = async (adapter: Adapter) => {
      const before = await start(adapter, "marketing", first);
      const remind = (delay: string) =>
        before.commands.remindCustomer?.(
          { customerId: "c-1", [first]: "ada@example.com" },
          { delay: delay as "1s" },
        );
      failing = true;
      await remind("1s");
      before.clock.advance(1_000);
      await before.runUntilIdle();
      failing = false;
      await remind("1d");
      await before.runUntilIdle();
      await before.stop();
      const after = await start(adapter, "billing", then);
      await after.runUntilIdle();
      return after;
    };
    const stored = async (adapter: Adapter) => {
      const storage = await adapter.createStorage();
      const [scheduled] = await storage.scheduler.list();
      const [letter] = await storage.deadLetterStore.list();
      return [
        { payload: scheduled?.command.payload, persons: scheduled?.persons },
        { payload: letter?.payload, persons: letter?.persons },
      ] as readonly {
        readonly payload?: { readonly email?: SealedValue };
        readonly persons?: unknown;
      }[];
    };

    it("goes with the category it moved to, scheduled or failed", async () => {
      const adapter = adapterOf();
      const after = await reminded(adapter);
      for (const { payload, persons } of await stored(adapter)) {
        expect(payload?.email?.$personal).toMatchObject({
          category: "billing",
          before: ["marketing"],
        });
        expect(persons).toEqual([{ person: "c-1", fingerprint: payload?.email?.$personal.key }]);
      }
      await after.forget("c-1", { categories: ["billing"] });
      expect(await stored(adapter)).toEqual([{}, {}]);
      const exported = await after.exportPersonalData("c-1");
      expect([exported.scheduledCommands, exported.deadLetters]).toEqual([[], []]);
      after.clock.advance(2 * 86_400_000);
      await after.runUntilIdle();
      expect(ran).toEqual([]);
      await after.stop();
    });

    it("stays when the category it left is forgotten, and runs with it", async () => {
      const adapter = adapterOf();
      const after = await reminded(adapter);
      await after.forget("c-1", { categories: ["marketing"] });
      const [letter] = await after.deadLetters.list();
      await after.deadLetters.retry(letter?.id ?? "");
      after.clock.advance(2 * 86_400_000);
      await after.runUntilIdle();
      const payload = { customerId: "c-1", email: "ada@example.com", ...added };
      expect(ran).toEqual([payload, payload]);
      await after.stop();
    });
  });

  it("runs a command whose value an upcast merges into a field its new category already had, forgotten there before the deploy", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, "billing", "paired");
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "old@example.com" },
      { delay: "1d" },
    );
    await before.commands.remindCustomer?.(
      { customerId: "c-1", mail: "ada@example.com" },
      { delay: "1d" },
    );
    before.clock.advance(1_000);
    await before.forget("c-1", { categories: ["billing"] });
    await before.stop();

    const after = await start(adapter, "billing", "merged");
    await after.runUntilIdle();
    const [scheduled] = await (await adapter.createStorage()).scheduler.list();
    expect(scheduled?.command.payload).toMatchObject({
      email: { $personal: { category: "billing", before: ["marketing"] } },
    });
    after.clock.advance(2 * 86_400_000);
    await after.runUntilIdle();
    expect(ran).toEqual([{ customerId: "c-1", email: "ada@example.com" }]);
    await after.stop();
  });

  it("ends that value when its new category is forgotten after the deploy, before the walk reaches the command", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, "billing", "paired");
    await before.commands.remindCustomer?.(
      { customerId: "c-1", mail: "ada@example.com" },
      { delay: "1d" },
    );
    await before.runUntilIdle();
    // The code before still runs, so nothing stored in an older shape is written yet.
    const after = await start(adapter, "billing", "merged");
    before.clock.set(after.clock.now());
    await before.runUntilIdle();
    await after.runUntilIdle();
    after.clock.advance(1_000);
    await after.forget("c-1", { categories: ["billing"] });
    await before.stop();
    after.clock.advance(3_600_000);
    await after.runUntilIdle();
    after.clock.advance(2 * 86_400_000);
    await after.runUntilIdle();
    expect(ran).toEqual([]);
    await after.stop();
  });

  it("leaves a command in an older shape to newer code that starts beside with its field elsewhere", async () => {
    const adapter = adapterOf();
    const before = await start(adapter, "marketing", "email");
    await before.commands.remindCustomer?.(
      { customerId: "c-1", email: "ada@example.com" },
      { delay: "1d" },
    );
    await before.stop();

    // Newer code starts once the walk has read the scheduled command, before it writes it.
    let read = false;
    let newer: Promise<Awaited<ReturnType<typeof start>>> | undefined;
    const raced: Adapter = {
      ...adapter,
      createStorage: async (...args) => {
        const storage = await adapter.createStorage(...args);
        return {
          ...storage,
          scheduler: {
            ...storage.scheduler,
            list: async (page) => {
              const listed = await storage.scheduler.list(page);
              read ||= listed.length > 0;
              return listed;
            },
          },
          transact: async (work) => {
            if (read && newer === undefined) {
              newer = start(adapter, undefined, "noted");
              await newer;
            }
            return storage.transact(work);
          },
        };
      },
    };
    const walking = await start(raced, "billing", "noted", adapter);
    await walking.runUntilIdle();
    expect(newer).toBeDefined();
    expect((await sealedEmail(adapter)).scheduled?.category).toBe("marketing");
    await walking.stop();
    const after = await newer;
    after?.clock.advance(3_600_000);
    await after?.runUntilIdle();
    const { scheduled } = await sealedEmail(adapter);
    expect(scheduled).toMatchObject({ before: ["marketing"] });
    expect(scheduled?.category).toBeUndefined();
    await after?.stop();
  });
});
