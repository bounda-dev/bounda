import { afterEach, describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { SealedElsewhereError, ValidationError } from "../../contracts/errors.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, expectForgotten } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

// Whoever writes to the database without the app's keys: copies into their own records what is
// sealed for someone else, names themself in someone else's, or moves values within a record. No
// read hands out a value outside the place it was sealed for, and what they broke stops no one else.

interface Personal {
  readonly email: string | null;
  readonly nick: string | null;
}

interface ContactRow extends Personal {
  readonly contactId: string;
  readonly customerId: string;
}

const DAY = 24 * 60 * 60_000;

// What each reminder that ran was given.
const reminded: unknown[] = [];
// The greetings the policy heard of.
const greeted: string[] = [];
// The customers whose reminder fails, and whose registration the audit fails on.
const failing = new Set<string>();

const contact = ({ z, personal }: CommandPayloadArgs | EventPayloadArgs) => ({
  email: personal(z.string()),
  nick: personal(z.string()),
});

const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "contact",
      state: { initialState: { email: null, nick: null } },
      events: {
        customerRegistered: {
          payload: (args: EventPayloadArgs) => args.z.object(contact(args)),
          evolve: ({ event }: { event: { payload: Personal } }) => event.payload,
        },
        customerGreeted: {
          payload: (args: EventPayloadArgs) =>
            args.z.object({ greeting: args.personal(args.z.string()) }),
          evolve: ({ state }: { state: Personal }) => state,
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: (args: CommandPayloadArgs) =>
              args.z.object({ customerId: args.person(args.z.string()), ...contact(args) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: Personal };
              events: Record<string, (payload: unknown) => unknown>;
            }) => {
              const { email, nick } = command.payload;
              return [events.customerRegistered?.({ email, nick })];
            },
          },
        },
        greetCustomer: {
          module: {
            payload: ({ z, person }: CommandPayloadArgs) =>
              z.object({ customerId: person(z.string()) }),
            handler: ({
              state,
              events,
            }: {
              state: Personal;
              events: Record<string, (payload: unknown) => unknown>;
            }) => [events.customerGreeted?.({ greeting: `Hello ${state.email}` })],
          },
        },
        remindCustomer: {
          module: {
            payload: (args: CommandPayloadArgs) =>
              args.z.object({ customerId: args.person(args.z.string()), ...contact(args) }),
            handler: ({ command }: { command: { payload: Personal & { customerId: string } } }) => {
              const { customerId, email } = command.payload;
              if (failing.has(customerId)) throw new ValidationError(`cannot reach ${email}`, []);
              reminded.push(command.payload);
              return [];
            },
          },
        },
      },
      policies: {
        followOnCustomerGreeted: {
          module: {
            handler: ({ event }: { event: { payload: { greeting: string } } }) => {
              greeted.push(event.payload.greeting);
            },
          },
        },
      },
      processes: {},
    },
  },
  readModels: {
    contacts: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          contactId: f.string().primaryKey().notPersonal(),
          customerId: f.string().index().person(),
          email: f.string().personal().unique(),
          nick: f.string().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: Personal };
              table: Table<ContactRow>;
            }) =>
              table.upsert({
                contactId: `contact-${event.aggregateId}`,
                customerId: event.aggregateId,
                ...event.payload,
              }),
          },
        },
      },
      queries: {
        contact: {
          payload: ({ z }: PayloadArgs) => z.object({ contactId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { contactId: string } };
            table: Table<ContactRow>;
          }) => table.findOne({ contactId: query.payload.contactId }),
        },
      },
    },
    audit: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: Personal };
              table: Table<{ customerId: string; email: string | null }>;
            }) => {
              if (failing.has(event.aggregateId)) {
                throw new Error(`cannot audit ${event.payload.email}`);
              }
              return table.upsert({
                customerId: event.aggregateId,
                email: event.payload.email,
              });
            },
          },
        },
      },
      queries: {},
    },
  },
} as unknown as Registry);

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  reminded.length = 0;
  greeted.length = 0;
  failing.clear();
  for (const stop of stops.splice(0)) await stop();
});

const emailOf = (customerId: string): string => `${customerId}@example.com`;
const nickOf = (customerId: string): string => `the nick of ${customerId}`;

// Ana, Mallory and Bo, each with their registration, its row, the answer to it, a reminder a day
// from now and the dead letter of one that failed; and the audit's last failure, on Bo.
const setUp = async () => {
  const { adapter, db } = createNodeSqliteAdapter();
  const { app, clock } = await createTestApp({
    registry,
    adapter,
    config: { runtime: { overrides: { customer: { snapshot: { every: 1 } } } } },
  });
  stops.push(() => app.stop());
  const send = (type: string, payload: object, options?: object): Promise<unknown> =>
    (app.commands as Record<string, (payload: object, options?: object) => Promise<unknown>>)[
      type
    ]?.(payload, options) as Promise<unknown>;
  const given = (customerId: string) => ({
    customerId,
    email: emailOf(customerId),
    nick: nickOf(customerId),
  });
  const register = (customerId: string) =>
    send("registerCustomer", given(customerId), { idempotencyKey: `register-${customerId}` });
  for (const customerId of ["ana", "mallory", "bo"]) {
    await register(customerId);
    failing.add(customerId);
    await send("remindCustomer", given(customerId), { delay: "1m" });
  }
  await app.runUntilIdle();
  clock.advance(60_000);
  await app.runUntilIdle();
  failing.clear();
  for (const customerId of ["ana", "mallory", "bo"]) {
    await send("remindCustomer", given(customerId), { delay: "1d" });
  }
  await app.runUntilIdle();
  const run = (sql: string, ...values: string[]): void => {
    const { changes } = db.prepare(sql).run(...values);
    if (Number(changes) !== 1) throw new Error(`${changes} rows changed by ${sql}`);
  };
  const query = (customerId: string): Promise<unknown> =>
    (app.queries as Record<string, (payload: object) => Promise<unknown>>).contact?.({
      contactId: `contact-${customerId}`,
    }) as Promise<unknown>;
  return { adapter, app, clock, db, send, given, register, run, query };
};

type SetUp = Awaited<ReturnType<typeof setUp>>;

const REGISTRATION = `"type" = 'CustomerRegistered' AND "aggregate_id"`;

// One column of Mallory's row as Ana's holds it.
const copied = (table: string, column: string, of: string): string =>
  `UPDATE "bounda_${table}" SET "${column}" = (SELECT "${column}" FROM "bounda_${table}" WHERE ${of} = 'ana') WHERE ${of} = 'mallory'`;

const swapped = (table: string, of: string): string =>
  `UPDATE "bounda_${table}" SET "payload" = json_set("payload", '$.email', json("payload" -> 'nick'), '$.nick', json("payload" -> 'email')) WHERE ${of} = 'ana'`;

const letterOf = ({ db }: SetUp, customerId: string): string =>
  (
    db
      .prepare(`SELECT "id" FROM "bounda_dead_letters" WHERE "aggregate_id" = ?`)
      .get(customerId) as { id: string }
  ).id;

interface Case {
  readonly what: string;
  readonly change: readonly string[];
  readonly read: (on: SetUp) => Promise<unknown>;
  readonly record: RegExp;
  readonly field: string;
}

const NO_SNAPSHOTS = `DELETE FROM "bounda_snapshots"`;

const CASES: readonly Case[] = [
  {
    what: "an event given another's values",
    change: [copied("events", "payload", REGISTRATION)],
    read: ({ app }) => app.exportPersonalData("mallory"),
    record: /^event \S+ \(CustomerRegistered of customer:mallory\)$/,
    field: "email",
  },
  {
    what: "an event given another's values and their name",
    change: [copied("events", "payload", REGISTRATION), copied("events", "person", REGISTRATION)],
    read: ({ app }) => app.exportPersonalData("ana"),
    record: /^event \S+ \(CustomerRegistered of customer:mallory\)$/,
    field: "email",
  },
  {
    what: "another's event made to name whoever changed it",
    change: [`UPDATE "bounda_events" SET "person" = 'mallory' WHERE ${REGISTRATION} = 'ana'`],
    read: ({ app }) => app.exportPersonalData("mallory"),
    record: /^event \S+ \(CustomerRegistered of customer:ana\)$/,
    field: "email",
  },
  {
    what: "another's event moved to a stream of their own",
    change: [`UPDATE "bounda_events" SET "aggregate_id" = 'eve' WHERE ${REGISTRATION} = 'ana'`],
    read: ({ send }) => send("greetCustomer", { customerId: "eve" }),
    record: /^event \S+ \(CustomerRegistered of customer:eve\)$/,
    field: "email",
  },
  {
    what: "an event with its fields swapped",
    change: [swapped("events", REGISTRATION)],
    read: ({ app }) => app.exportPersonalData("ana"),
    record: /^event \S+ \(CustomerRegistered of customer:ana\)$/,
    field: "email",
  },
  {
    what: "a row given another's value",
    change: [copied("rm_contacts", "email", `"customer_id"`)],
    read: ({ query }) => query("mallory"),
    record: /^a row of read model contacts$/,
    field: "email",
  },
  {
    what: "a row given another's value and their name",
    change: [
      copied("rm_contacts", "email", `"customer_id"`),
      `UPDATE "bounda_rm_contacts" SET "customer_id" = 'ana' WHERE "contact_id" = 'contact-mallory'`,
    ],
    read: ({ query }) => query("mallory"),
    record: /^a row of read model contacts$/,
    field: "email",
  },
  {
    what: "another's row made to name whoever changed it",
    change: [
      `UPDATE "bounda_rm_contacts" SET "customer_id" = 'mallory' WHERE "customer_id" = 'ana'`,
    ],
    read: ({ query }) => query("ana"),
    record: /^a row of read model contacts$/,
    field: "email",
  },
  {
    what: "a row with its fields swapped",
    change: [
      `UPDATE "bounda_rm_contacts" SET "email" = "nick", "nick" = "email" WHERE "customer_id" = 'ana'`,
    ],
    read: ({ query }) => query("ana"),
    record: /^a row of read model contacts$/,
    field: "email",
  },
  {
    what: "a dead letter given the text of another's",
    change: [
      copied("dead_letters", "error_message", `"aggregate_id"`),
      copied("dead_letters", "person", `"aggregate_id"`),
    ],
    read: (on) => on.app.deadLetters.get(letterOf(on, "mallory")),
    record: /^dead letter \S+$/,
    field: "errorMessage",
  },
  {
    what: "a dead letter given the payload of another's",
    change: [
      copied("dead_letters", "payload", `"aggregate_id"`),
      copied("dead_letters", "persons", `"aggregate_id"`),
    ],
    read: (on) => on.app.deadLetters.retry(letterOf(on, "mallory")),
    record: /^command RemindCustomer, scheduled as command:\S+$/,
    field: "email",
  },
  {
    what: "a subscriber's failure given the text of another's dead letter",
    change: [
      `UPDATE "bounda_subscriber_failures" SET "error_message" = (SELECT "error_message" FROM "bounda_dead_letters" WHERE "aggregate_id" = 'ana')`,
    ],
    read: ({ app }) => app.subscriberFailures.list(),
    record: /^the last failure of subscriber projection:audit, on event \S+$/,
    field: "errorMessage",
  },
  {
    what: "a remembered answer given another's",
    change: [
      ...["outcome", "persons"].map(
        (column) =>
          `UPDATE "bounda_idempotency_keys" SET "${column}" = (SELECT "${column}" FROM "bounda_idempotency_keys" WHERE "persons" LIKE '%"ana"%') WHERE "persons" LIKE '%"mallory"%'`,
      ),
    ],
    read: ({ register }) => register("mallory"),
    record: /^the remembered answer \S+$/,
    field: "answer",
  },
];

describe("a sealed value where whoever wrote to the database put it", () => {
  it.each(CASES)("does not open in $what", async ({ change, read, record, field }) => {
    const on = await setUp();
    on.db.exec(NO_SNAPSHOTS);
    for (const sql of change) on.run(sql);
    const refused = await read(on).then(
      (value) => ({ value }),
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(SealedElsewhereError);
    expect(refused).toMatchObject({
      code: "SEALED_ELSEWHERE",
      record: expect.stringMatching(record),
      field,
    });
  });

  it("reaches no handler from a scheduled command given another's payload, which ends in a letter that is discarded", async () => {
    const on = await setUp();
    on.run(copied("scheduled_commands", "payload", `"aggregate_id"`));
    on.run(copied("scheduled_commands", "persons", `"aggregate_id"`));
    const before = letterOf(on, "mallory");
    on.clock.advance(DAY);
    await on.app.runUntilIdle();
    expect(reminded).toEqual([on.given("ana"), on.given("bo")]);

    const { id } = on.db
      .prepare(
        `SELECT "id" FROM "bounda_dead_letters" WHERE "aggregate_id" = 'mallory' AND "id" <> ?`,
      )
      .get(before) as { id: string };
    await expect(on.app.deadLetters.list()).rejects.toThrow(SealedElsewhereError);
    expect(await on.app.deadLetters.discard(id)).toMatchObject({
      id,
      status: "discarded",
      errorName: "SealedElsewhereError",
      errorCode: "SEALED_ELSEWHERE",
      errorMessage: null,
      payload: { email: null, nick: null },
    });
    expect(await on.app.deadLetters.list({ status: "failed" })).toHaveLength(3);
  });

  it("runs the command of a letter whose text alone does not open there, handing the text out as nothing", async () => {
    const on = await setUp();
    on.run(copied("dead_letters", "error_message", `"aggregate_id"`));
    const letter = letterOf(on, "mallory");
    expect(await on.app.deadLetters.retry(letter)).toMatchObject({
      id: letter,
      status: "retried",
      errorMessage: null,
    });
    expect(reminded).toEqual([on.given("mallory")]);
  });

  it("fails only the subscribers of the event that holds it, as their last failure says, until it is put back", async () => {
    const on = await setUp();
    await on.register("eve");
    const stored = on.db
      .prepare(`SELECT "payload" FROM "bounda_events" WHERE "aggregate_id" = 'eve'`)
      .get() as { payload: string };
    on.run(
      `UPDATE "bounda_events" SET "payload" = (SELECT "payload" FROM "bounda_events" WHERE ${REGISTRATION} = 'ana') WHERE "aggregate_id" = 'eve'`,
    );
    await on.send("greetCustomer", { customerId: "bo" });
    await on.app.runUntilIdle();
    expect(greeted).toEqual(["Hello bo@example.com"]);
    expect(await on.query("eve")).toBeNull();
    const failure = await on.app.subscriberFailures.get("projection:contacts");
    expect(failure).toMatchObject({
      errorName: "SealedElsewhereError",
      errorCode: "SEALED_ELSEWHERE",
      person: "eve",
      resolvedAt: null,
    });

    on.run(`UPDATE "bounda_events" SET "payload" = ? WHERE "aggregate_id" = 'eve'`, stored.payload);
    on.clock.advance(DAY);
    await on.app.runUntilIdle();
    expect(await on.query("eve")).toMatchObject({ email: emailOf("eve") });
  });

  it("settles a redaction past the person's row and another's event that hold it, one no read model projects", async () => {
    const on = await setUp();
    for (const customerId of ["ana", "mallory"]) await on.send("greetCustomer", { customerId });
    await on.app.runUntilIdle();
    on.run(copied("events", "payload", `"type" = 'CustomerGreeted' AND "aggregate_id"`));
    on.run(`UPDATE "bounda_rm_contacts" SET "email" = "nick" WHERE "customer_id" = 'bo'`);
    const { id } = on.db
      .prepare(`SELECT "id" FROM "bounda_events" WHERE ${REGISTRATION} = 'bo'`)
      .get() as { id: string };
    await on.app.redact("bo", {
      events: [
        {
          aggregateType: "customer",
          aggregateId: "bo",
          type: "CustomerRegistered",
          id,
          fields: ["nick"],
        },
      ],
    });
    await on.register("cy");
    await on.app.runUntilIdle();
    // Neither its projection nor the rebuild that follows stopped.
    expect(await on.query("bo")).toMatchObject({ email: emailOf("bo"), nick: null });
    expect(await on.query("ana")).toMatchObject({ email: emailOf("ana") });
    expect(await on.query("cy")).toMatchObject({ email: emailOf("cy") });
    expect(
      (await on.app.subscriberFailures.list()).filter(({ resolvedAt }) => !resolvedAt),
    ).toEqual([]);
  });

  it("hands out nothing of a person forgotten from a snapshot made to name nobody", async () => {
    const on = await setUp();
    on.run(`UPDATE "bounda_snapshots" SET "persons" = '[]' WHERE "aggregate_id" = 'ana'`);
    await on.app.forget("ana");
    await on.send("greetCustomer", { customerId: "ana" });
    await on.app.runUntilIdle();
    expect(greeted).toEqual(["Hello null"]);
  });

  it("folds the stream from its first event past a snapshot given another's state", async () => {
    const on = await setUp();
    on.run(copied("snapshots", "state", `"aggregate_id"`));
    on.run(copied("snapshots", "persons", `"aggregate_id"`));
    await on.send("greetCustomer", { customerId: "mallory" });
    const { events } = await on.app.exportPersonalData("mallory");
    expect(events.at(-1)?.data).toEqual({ greeting: "Hello mallory@example.com" });
  });

  it("stops nothing of anyone else: they are projected, reminded, exported, restricted and forgotten as ever", async () => {
    const on = await setUp();
    const { adapter, app, clock, db, send, given, register, run, query } = on;
    for (const [table, column, of] of [
      ["events", "payload", REGISTRATION],
      ["rm_contacts", "email", `"customer_id"`],
      ["scheduled_commands", "payload", `"aggregate_id"`],
      ["dead_letters", "error_message", `"aggregate_id"`],
      ["dead_letters", "payload", `"aggregate_id"`],
      ["snapshots", "state", `"aggregate_id"`],
    ] as const) {
      run(copied(table, column, of));
    }
    await register("cy");
    await app.runUntilIdle();
    expect(await query("cy")).toMatchObject({ email: emailOf("cy"), nick: nickOf("cy") });
    expect((await app.exportPersonalData("bo")).events[0]?.data).toEqual({
      email: emailOf("bo"),
      nick: nickOf("bo"),
    });
    await app.restrict("bo", { ground: "accuracy-contested" });
    await app.unrestrict("bo", { notice: "given" });

    clock.advance(DAY);
    await app.runUntilIdle();
    expect(reminded).toEqual([given("ana"), given("bo")]);

    // Hers, and every copy: no key opens them any more.
    await app.forget("ana");
    await app.runUntilIdle();
    await expectForgotten(adapter, "ana", { values: [emailOf("ana"), nickOf("ana")] });
    // Mallory's own, though their records hold what does not open there.
    await app.forget("mallory");
    await app.runUntilIdle();
    await expectForgotten(adapter, "mallory", { values: [emailOf("mallory"), nickOf("mallory")] });
    expect(
      db.prepare(`SELECT "person" FROM "bounda_personal_keys" ORDER BY "person"`).all(),
    ).toEqual([{ person: "bo" }, { person: "cy" }]);
    await send("greetCustomer", { customerId: "bo" });
    expect((await app.exportPersonalData("bo")).events.at(-1)?.data).toEqual({
      greeting: "Hello bo@example.com",
    });
  });
});
