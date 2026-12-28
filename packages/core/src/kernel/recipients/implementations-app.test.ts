import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import {
  DEFAULT_TABLE_PREFIX,
  quoteIdentifier,
  schemaMigrationsTableFor,
  storageTableNameFor,
} from "../../adapter/sql/index.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../../adapter/storage/forget-ledger.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, PROCESSING_RESTRICTED } from "../../contracts/errors.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp, standInFor } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { personalDataInventory } from "../personal-data/inventory.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { readPart } from "../test-support.ts";

const START = new Date("2026-03-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

const SCC = {
  safeguard: "standard-contractual-clauses",
  article: "46(2)(c)",
  regime: "US",
  partialAdequacy: null,
};

type MailerName = "brevo" | "mailchimp" | "memory";

interface Mailer {
  send(args: { readonly to: string | null }): Promise<void>;
  readonly letters: { send(args: { readonly to: string | null }): Promise<void> };
}

// A customer whose address a command hands to a mailer with two providers and an in-memory
// implementation, through which nothing leaves the app.
const registryWith = (accesses: PersonalDataAccess[] = []) => {
  const sent: [MailerName, string | null][] = [];
  const mailer = (name: MailerName): Mailer => {
    const send: Mailer["send"] = async ({ to }) => void sent.push([name, to]);
    return { send, letters: { send } };
  };
  const registry = stamped({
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
    audit: {
      onPersonalDataAccess: ({ access }: { access: PersonalDataAccess }) =>
        void accesses.push(access),
      onHostRejection: () => {},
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
        ports: {
          mailer: {
            brevo: {
              default: mailer("brevo"),
              recipient: { name: "Brevo", kind: "processor", country: "FR" },
            },
            mailchimp: {
              default: mailer("mailchimp"),
              recipient: {
                name: "Mailchimp",
                kind: "processor",
                country: "US",
                safeguard: "standard-contractual-clauses",
              },
            },
            memory: { default: mailer("memory"), recipient: null },
          },
        },
        recipients: {
          mailer: {
            sendsPersonalData: { categories: ["contact"] },
            onPersonalDataForgotten: () => {},
            onProcessingRestricted: () => {},
            onProcessingRestrictionLiftAnnounced: () => {},
            onProcessingRestrictionLifted: () => {},
            onPersonalDataRedacted: () => {},
            onTenantForgotten: () => {},
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.string()) }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string } };
                events: Record<string, (payload: object) => unknown>;
              }) => [events.customerRegistered?.({ email: command.payload.email })],
            },
          },
          writeToCustomer: {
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
                await port.letters.send({ to: state.email });
                return [events.customerWelcomed?.({})];
              },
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
  return { registry, sent };
};

let starts = 0;

const commandsOf = (app: Pick<BoundaApp, "commands">) =>
  app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>;

const start = async (
  mailer: MailerName,
  adapter: Adapter = memory(),
  day = 0,
  ledger?: Adapter,
) => {
  starts += 1;
  const accesses: PersonalDataAccess[] = [];
  const { registry, sent } = registryWith(accesses);
  const config = {
    storage: adapter,
    ports: { customer: { mailer } },
    ...(ledger === undefined
      ? {}
      : { runtime: { personalData: { forgetLedger: { store: ledger } } } }),
  } as never;
  const app = await createApp({
    registry,
    config,
    clock: createFixedClock(new Date(START.getTime() + day * DAY)),
    ids: createSequentialIdGenerator({ prefix: `implementations-${starts}` }),
    logger: silentLogger,
  });
  const commands = commandsOf(app);
  return {
    app,
    sent,
    inventory: personalDataInventory({ registry, config }),
    register: (customerId: string) =>
      commands.registerCustomer?.({ customerId, email: `${customerId}@example.com` }),
    welcome: (customerId: string) => commands.welcomeCustomer?.({ customerId }),
    writeTo: (customerId: string) => commands.writeToCustomer?.({ customerId }),
    disclosed: () =>
      accesses
        .filter(({ operation }) => operation === "disclosure")
        .map(({ detail }) => (detail as { recipient: string }).recipient),
  };
};

const row = (overrides: object) => ({
  port: "customer.mailer",
  categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
  declared: true,
  ...overrides,
});

const BREVO = {
  implementation: "brevo",
  name: "Brevo",
  country: "FR",
  laws: { gdpr: { kind: "processor", transfer: null } },
};
const MAILCHIMP = {
  implementation: "mailchimp",
  name: "Mailchimp",
  country: "US",
  laws: { gdpr: { kind: "processor", transfer: SCC } },
};
const at = (day: number): string => new Date(START.getTime() + day * DAY).toISOString();
const NEVER = { firstDisclosedAt: null, lastDisclosedAt: null };

const chosenIn = ({ inventory }: Awaited<ReturnType<typeof start>>) =>
  inventory.recipients.map(({ port, implementation, name, chosen }) => [
    port,
    implementation,
    name,
    chosen,
  ]);

describe("the recipient of the implementation chosen", () => {
  it("is none when nothing leaves the app through it: the record names no provider as chosen, and nothing is recorded or exported", async () => {
    const started = await start("memory");
    const { app, sent } = started;
    await started.register("c-1");
    await started.welcome("c-1");
    expect(sent).toEqual([["memory", "c-1@example.com"]]);
    expect(chosenIn(started)).toEqual([
      ["customer.mailer", "brevo", "Brevo", false],
      ["customer.mailer", "mailchimp", "Mailchimp", false],
    ]);
    expect(started.disclosed()).toEqual([]);
    expect(await app.recipientsOf("c-1")).toEqual([]);
    expect((await app.exportPersonalData("c-1")).recipients).toEqual([]);
    expect(
      readPart((await app.status()).recipients).map(({ implementation, declared, persons }) => [
        implementation,
        declared?.chosen,
        declared?.recipient?.name ?? null,
        persons,
      ]),
    ).toEqual([
      ["brevo", false, "Brevo", 0],
      ["mailchimp", false, "Mailchimp", 0],
      ["memory", true, null, 0],
    ]);
    await app.stop();
  });

  it("is the provider's that the data went to, in the record, the access log and the export", async () => {
    for (const [mailer, recipient] of [
      ["mailchimp", MAILCHIMP],
      ["brevo", BREVO],
    ] as const) {
      const started = await start(mailer);
      const { app } = started;
      await started.register("c-1");
      expect((await app.exportPersonalData("c-1")).recipients).toEqual([
        row({ ...recipient, ...NEVER, status: "declared" }),
      ]);
      await started.welcome("c-1");
      expect(started.sent).toEqual([[mailer, "c-1@example.com"]]);
      expect(started.inventory.recipients.filter(({ chosen }) => chosen)).toEqual([
        {
          port: "customer.mailer",
          chosen: true,
          categories: ["contact"],
          ...recipient,
        },
      ]);
      expect(started.disclosed()).toEqual([`customer.mailer.${mailer}`]);
      expect((await app.exportPersonalData("c-1")).recipients).toEqual([
        row({
          ...recipient,
          status: "disclosed",
          firstDisclosedAt: at(0),
          lastDisclosedAt: at(0),
        }),
      ]);
      await app.stop();
    }
  });

  it("is told of what a method the port groups in an object sent, refused as any other for a restricted person", async () => {
    const started = await start("brevo");
    const { app, sent } = started;
    await started.register("c-1");
    await started.writeTo("c-1");
    expect(sent).toEqual([["brevo", "c-1@example.com"]]);
    expect(started.disclosed()).toEqual(["customer.mailer.brevo"]);
    expect(await app.recipientsOf("c-1")).toEqual([
      row({ ...BREVO, status: "disclosed", firstDisclosedAt: at(0), lastDisclosedAt: at(0) }),
    ]);
    await app.restrict("c-1", { ground: "accuracy-contested" });
    await expect(started.writeTo("c-1")).rejects.toMatchObject({ code: PROCESSING_RESTRICTED });
    expect(sent).toHaveLength(1);
    await app.forget("c-1");
    const told = (await app.events.read())
      .filter(({ type }) => type === "PersonalDataForgotten")
      .map(({ payload }) => payload);
    expect(told).toMatchObject([
      {
        recipients: [{ port: "customer.mailer", implementation: "brevo", categories: ["contact"] }],
      },
    ]);
    await app.stop();
  });

  it("changes with the implementation chosen, and what went to the earlier one stays listed as its own", async () => {
    const storage = memory();
    const before = await start("mailchimp", storage);
    await before.register("c-1");
    await before.welcome("c-1");
    await before.app.stop();
    const mailchimp = row({
      ...MAILCHIMP,
      status: "disclosed",
      firstDisclosedAt: at(0),
      lastDisclosedAt: at(0),
    });

    const inMemory = await start("memory", storage, 1);
    await inMemory.welcome("c-1");
    expect(await inMemory.app.recipientsOf("c-1")).toEqual([mailchimp]);
    await inMemory.app.stop();

    const after = await start("brevo", storage, 2);
    expect(chosenIn(after)).toEqual([
      ["customer.mailer", "brevo", "Brevo", true],
      ["customer.mailer", "mailchimp", "Mailchimp", false],
    ]);
    expect(await after.app.recipientsOf("c-1")).toEqual([
      mailchimp,
      row({ ...BREVO, ...NEVER, status: "declared" }),
    ]);
    await after.welcome("c-1");
    expect((await after.app.exportPersonalData("c-1")).recipients).toEqual([
      row({ ...BREVO, status: "disclosed", firstDisclosedAt: at(2), lastDisclosedAt: at(2) }),
      mailchimp,
    ]);
    await after.app.stop();
  });

  it("refuses the data of a restricted person through every implementation, one nothing leaves the app through included", async () => {
    for (const mailer of ["memory", "mailchimp"] as const) {
      const started = await start(mailer);
      await started.register("c-1");
      await started.app.restrict("c-1", { ground: "accuracy-contested" });
      await expect(started.welcome("c-1"), mailer).rejects.toMatchObject({
        code: PROCESSING_RESTRICTED,
      });
      expect(started.sent).toEqual([]);
      expect(started.disclosed()).toEqual([]);
      await started.app.stop();
    }
  });
});

describe("a forget ledger's disclosure written before disclosures kept the implementation", () => {
  const entriesOf = async (adapter: Adapter) => {
    const ledger = await adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    return { ledger, entries: await ledger.read({ limit: 10 }) };
  };
  const unnamed = ({ disclosure, ...entry }: ForgetLedgerEntry): ForgetLedgerEntry => {
    if (disclosure === undefined) throw new Error("The entry records no disclosure");
    const { implementation: _, ...before } = disclosure;
    return { ...entry, disclosure: before as LedgerDisclosure };
  };
  const inMemory = () => {
    const adapter = memory();
    return {
      adapter,
      age: async () => {
        const { ledger, entries } = await entriesOf(adapter);
        await ledger.append(
          entries.map((entry) => ({ ...unnamed(entry), eventId: `${entry.eventId}-before` })),
        );
      },
      left: async () => {},
    };
  };
  const onSqlite = () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const table = quoteIdentifier(
      storageTableNameFor({ prefix: DEFAULT_TABLE_PREFIX, table: "forgetLedger" }),
    );
    return {
      adapter,
      age: async () => {
        db.exec(`UPDATE ${table} SET "disclosure" = json_remove("disclosure", '$.implementation')`);
        db.exec(
          `DELETE FROM ${schemaMigrationsTableFor(DEFAULT_TABLE_PREFIX)} WHERE "scope" = 'forget-ledger' AND "version" >= 19`,
        );
      },
      left: async () => {
        expect((await entriesOf(adapter)).entries).toEqual([]);
      },
    };
  };

  it.each([
    ["in memory", inMemory],
    ["on SQLite", onSqlite],
  ] as const)("stops no start, and records nothing again, %s", async (_, create) => {
    for (const mailer of ["mailchimp", "brevo", "memory"] as const) {
      const { adapter: ledger, age, left } = create();
      const before = await start("mailchimp", memory(), 0, ledger);
      await before.register("c-1");
      await before.welcome("c-1");
      await before.app.stop();
      expect((await entriesOf(ledger)).entries).toHaveLength(1);
      await age();
      const storage = memory();
      const after = await start(mailer, storage, 1, ledger);
      await after.register("c-1");
      expect((await after.app.getLag()).forgetLedger).toMatchObject({ reconciled: true });
      const listed = await after.app.recipientsOf("c-1");
      expect(listed.filter(({ implementation }) => implementation === undefined)).toEqual([]);
      await left();
      await after.app.stop();
    }
  });
});

describe("a test app's double of a port that sends personal data", () => {
  const testApp = async (mailer: unknown) => {
    const { registry } = registryWith();
    const { app } = await createTestApp({
      registry,
      now: START,
      ports: { customer: { mailer } } as never,
    });
    const commands = commandsOf(app);
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await commands.welcomeCustomer?.({ customerId: "c-1" });
    return app;
  };

  it("stands for nobody on its own, and for the recipient of the implementation it stands in for", async () => {
    const sent: (string | null)[] = [];
    const send: Mailer["send"] = async ({ to }) => void sent.push(to);
    const double: Mailer = { send, letters: { send } };
    const alone = await testApp(double);
    expect(await alone.recipientsOf("c-1")).toEqual([]);
    await alone.stop();
    const standing = await testApp(standInFor("brevo", double));
    expect(await standing.recipientsOf("c-1")).toEqual([
      row({ ...BREVO, status: "disclosed", firstDisclosedAt: at(0), lastDisclosedAt: at(0) }),
    ]);
    await standing.stop();
    expect(sent).toEqual(["c-1@example.com", "c-1@example.com"]);
  });

  it("cannot stand in for an implementation the port does not have", async () => {
    const refused = testApp(standInFor("sendgrid", { send: async () => {} }));
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'implementation "sendgrid" not found. Available: "brevo", "mailchimp", "memory"',
    );
  });
});
