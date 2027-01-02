import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, Storage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type {
  ForgetLedger,
  ForgetLedgerEntry,
  LedgerDisclosure,
} from "../../adapter/storage/forget-ledger.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type {
  PendingRecipientDeclaration,
  TenantKeyRecord,
  TenantKeyStore,
  VersionedTenantKeyRecord,
} from "../../adapter/storage/tenant-key-store.ts";
import { DEFAULT_BACKOFF_BASE_DELAY_MS } from "../../config/defaults.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, PROCESSING_RESTRICTED } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { PersonalDataAccess } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type {
  NotifiedRecipient,
  PersonRecipient,
  RecipientDeclaration,
  SendsPersonalData,
} from "../../modules/recipient.ts";
import { PARTIAL_ADEQUACY } from "../../modules/recipient.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, standInFor } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { defineForgetLedger } from "../personal-data/forget-ledger.ts";
import { TENANT_CHECK_INTERVAL_MS } from "../personal-data/forgotten-tenant.ts";
import { reconciliationRulesOf } from "../personal-data/ledger-prune.ts";
import { masterKey } from "../personal-data/master-key.ts";
import { FORGET_LEDGER_GRACE_MS } from "../personal-data/reconciliation.ts";
import type { TenantExportPart } from "../personal-data/tenant-export.ts";
import { defineTenantKeyStore } from "../personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { RESTORE_MARK } from "../shared/restores.ts";
import type { RecipientStatus } from "../status.ts";
import { installFakeTelemetry } from "../telemetry-fake.ts";
import { type Race, type RacedRead, racedAdapter, readPart } from "../test-support.ts";
import {
  DECLARATION_LEASE_MS,
  DECLARATION_RETRY_MS,
  RECIPIENT_DECLARATION_HANDLER,
} from "./pending.ts";

type Events = Record<string, (payload?: unknown) => unknown>;

interface Notice {
  readonly port: string;
  readonly type: string;
  readonly person: string;
  readonly categories: readonly string[];
  readonly retained?: readonly string[];
  readonly presumed: boolean;
  readonly idempotencyKey: string;
  readonly persons?: readonly string[];
}

interface Sender {
  send(args: { readonly to: string | null }): Promise<void>;
}

interface CustomerRow {
  readonly customerId: string;
  readonly email?: string;
}

const START = new Date("2026-03-01T00:00:00.000Z");

// The decision as a transfer resting on it is told of.
const { safeguard: _, ...US_DECISION } = PARTIAL_ADEQUACY.US;

// What a port sends and who receives it through its one implementation, as `registryWith` splits it.
type Declared = RecipientDeclaration & SendsPersonalData<string>;

const recipientOf = ({ categories: _, formerly: __, ...recipient }: Declared) => recipient;

const implementationOf = ({ name }: Declared): string => name.toLowerCase();

// The implementation that sends to the recipient declared, with a default that does nothing.
const sends = (declared: Declared | null): Readonly<Record<string, unknown>> =>
  declared === null
    ? { memory: { default: {} } }
    : { [implementationOf(declared)]: { default: {}, recipient: recipientOf(declared) } };

// One port module whose handlers record what they are told, in `told`, and fail while
// `failing` names their port.
const recipientModule = (
  port: string,
  { categories, formerly }: SendsPersonalData<string>,
  told: Notice[],
  failing: Set<string>,
) => {
  const handler =
    (type: string) =>
    async ({
      event,
      categories,
      retained,
      presumed,
      idempotencyKey,
      persons,
    }: {
      event: StoredEvent;
      categories: readonly string[];
      retained?: readonly string[];
      presumed: boolean;
      idempotencyKey: string;
      persons?: () => AsyncIterable<string>;
    }) => {
      if (failing.has(port)) throw new Error(`${port} is down`);
      const listed: string[] = [];
      if (persons !== undefined) for await (const person of persons()) listed.push(person);
      told.push({
        port,
        type,
        person: event.aggregateId,
        categories,
        ...(retained === undefined ? {} : { retained }),
        presumed,
        idempotencyKey,
        ...(persons === undefined ? {} : { persons: listed }),
      });
    };
  return {
    sendsPersonalData: { categories, ...(formerly === undefined ? {} : { formerly }) },
    onPersonalDataForgotten: handler("PersonalDataForgotten"),
    onProcessingRestricted: handler("ProcessingRestricted"),
    onProcessingRestrictionLiftAnnounced: handler("ProcessingRestrictionLiftAnnounced"),
    onProcessingRestrictionLifted: handler("ProcessingRestrictionLifted"),
    onPersonalDataRedacted: handler("PersonalDataRedacted"),
    onTenantForgotten: handler("TenantForgotten"),
  };
};

const MAILCHIMP: Declared = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
  categories: ["contact"],
};

const AUDIENCE: Declared = {
  name: "Audience",
  kind: "processor",
  country: "DE",
  categories: ["contact"],
};

const BREVO: Declared = {
  name: "Brevo",
  kind: "third-party",
  country: "FR",
  categories: ["contact", "invoices"],
};

interface RegistryOptions {
  readonly told: Notice[];
  readonly failing?: Set<string>;
  readonly mailer?: Declared | null;
  readonly crm?: Declared | null;
  // The port name the mailer is declared under, for a rename.
  readonly mailerPort?: string;
  readonly drop?: ReadonlySet<string>;
  // Whether `invoices` is retired, the address marked in `contact` instead.
  readonly invoicesRetired?: boolean;
}

const registryWith = ({
  told,
  failing = new Set(),
  mailer = MAILCHIMP,
  crm = BREVO,
  mailerPort = "mailer",
  invoicesRetired = false,
}: RegistryOptions): Registry => {
  const recipients: Record<string, unknown> = {};
  if (mailer !== null) {
    recipients[mailerPort] = recipientModule(`customer.${mailerPort}`, mailer, told, failing);
  }
  if (crm !== null) recipients.crm = recipientModule("customer.crm", crm, told, failing);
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
        invoices: {
          basis: "legal-obligation",
          retention: "6y",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
          ...(invoicesRetired ? { retired: true } : {}),
        },
      },
    },
    aggregates: {
      customer: {
        events: {
          customerRegistered: {
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                email: personal(z.email(), { category: "contact" }),
                address: personal(z.string(), {
                  category: invoicesRetired ? "contact" : "invoices",
                }).optional(),
              }),
            evolve: ({ event }: { event: { payload: object } }) => ({ ...event.payload }),
          },
          customerSynced: {
            payload: ({ z }: EventPayloadArgs) => z.object({}),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        ports: {
          [mailerPort]: sends(mailer),
          crm: sends(crm),
        },
        recipients,
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  email: notPersonal(z.email()),
                  address: notPersonal(z.string().optional()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string; address?: string } };
                events: Events;
              }) => [
                events.customerRegistered?.({
                  email: command.payload.email,
                  ...(command.payload.address === undefined
                    ? {}
                    : { address: command.payload.address }),
                }),
              ],
            },
          },
          // Hands the customer's invoicing address to the CRM, from the state it loaded.
          syncCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: async ({
                state,
                events,
                crm: port,
              }: {
                state: { address?: string | null };
                events: Events;
                crm: Sender;
              }) => {
                await port.send({ to: state.address ?? null });
                return [events.customerSynced?.({})];
              },
            },
          },
        },
        policies: {
          welcomeOnCustomerRegistered: {
            module: {
              handler: async ({
                event,
                ...ports
              }: {
                event: { payload: { email: string | null } };
              } & Record<string, Sender>) => {
                await ports[mailerPort]?.send({ to: event.payload.email });
              },
            },
          },
          // Calls the mailer with nothing of anyone's: discloses nothing.
          pingOnCustomerSynced: {
            module: {
              handler: async (ports: Record<string, Sender>) => {
                await ports[mailerPort]?.send({ to: null });
              },
            },
          },
        },
        processes: {},
      },
    },
    readModels: {
      customers: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            customerId: f.string().primaryKey().person(),
            email: f.string().optional().personal({ category: "contact" }),
          }),
        },
        ports: { audience: sends(AUDIENCE) },
        recipients: {
          audience: recipientModule("customers.audience", AUDIENCE, told, failing),
        },
        projections: {
          customer: {
            customerRegistered: {
              project: ({
                event,
                table,
              }: {
                event: { aggregateId: string; payload: { email: string | null } };
                table: Table<CustomerRow>;
              }) =>
                table.upsert({
                  customerId: event.aggregateId,
                  ...(event.payload.email === null ? {} : { email: event.payload.email }),
                }),
            },
          },
          bounda: {
            personalDataForgotten: {
              project: ({
                event,
                table,
              }: {
                event: { payload: { personId: string } };
                table: Table<CustomerRow>;
              }) => table.delete({ customerId: event.payload.personId }),
            },
          },
        },
        queries: {
          shareCustomer: {
            payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
            repository: ({
              table,
              customerId,
            }: {
              table: Table<CustomerRow>;
              customerId: string;
            }) => table.findOne({ customerId }),
            handler: async ({
              repositoryData,
              audience,
            }: {
              repositoryData: CustomerRow | null;
              audience: Sender;
            }) => {
              await audience.send({ to: repositoryData?.email ?? null });
              return repositoryData;
            },
          },
        },
      },
    },
  } as unknown as Registry);
};

let starts = 0;

// The registry with each port's one implementation the double given, under its name and with its
// recipient, and its access log going to `onAccess`.
const registryWithDoubles = (
  registry: Registry,
  doubles: Readonly<Record<string, Readonly<Record<string, Sender>>>>,
  onAccess: (args: { readonly access: PersonalDataAccess }) => void,
): Registry => {
  const withPorts = <Entry extends { readonly ports?: object }>(name: string, entry: Entry) => ({
    ...entry,
    ports: Object.fromEntries(
      Object.entries(entry.ports ?? {}).map(([port, implementations]) => [
        port,
        Object.fromEntries(
          Object.entries(implementations).map(([implementation, module]) => [
            implementation,
            { ...(module as object), default: doubles[name]?.[port] },
          ]),
        ),
      ]),
    ),
  });
  return stamped({
    ...registry,
    audit: { onPersonalDataAccess: onAccess, onHostRejection: () => {} },
    aggregates: Object.fromEntries(
      Object.entries(registry.aggregates).map(([name, entry]) => [name, withPorts(name, entry)]),
    ),
    readModels: Object.fromEntries(
      Object.entries(registry.readModels).map(([name, entry]) => [name, withPorts(name, entry)]),
    ),
  } as unknown as Registry);
};

// A test app's doubles, each standing in for its port's one implementation.
const standingIn = (
  registry: Registry,
  doubles: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
) =>
  Object.fromEntries(
    Object.entries(doubles).map(([owner, ports]) => {
      const entry = registry.aggregates[owner] ?? registry.readModels[owner];
      return [
        owner,
        Object.fromEntries(
          Object.entries(ports).map(([port, double]) => [
            port,
            standInFor(Object.keys(entry?.ports?.[port] ?? {})[0] ?? "", double),
          ]),
        ),
      ];
    }),
  ) as never;

const sender = (calls: (string | null)[]): Sender => ({
  send: async ({ to }) => {
    calls.push(to);
  },
});

interface StartArgs {
  readonly told?: Notice[];
  readonly failing?: Set<string>;
  readonly registry?: Registry;
  readonly adapter?: Adapter;
  readonly mailerPort?: string;
  readonly clock?: ReturnType<typeof createFixedClock>;
  readonly logger?: Logger;
}

const start = async ({
  told = [],
  failing = new Set(),
  registry = registryWith({ told, failing }),
  adapter,
  mailerPort = "mailer",
  clock: given,
  logger = silentLogger,
}: StartArgs = {}) => {
  const mailed: (string | null)[] = [];
  const synced: (string | null)[] = [];
  const shared: (string | null)[] = [];
  const accesses: PersonalDataAccess[] = [];
  const ports = { [mailerPort]: sender(mailed), crm: sender(synced) };
  const onPersonalDataAccess = ({ access }: { access: PersonalDataAccess }) => {
    accesses.push(access);
  };
  // Apps that share a store each take ids of their own, as instances of one app do.
  const { app, clock } =
    adapter === undefined
      ? await createTestApp({
          registry,
          now: START,
          ports: standingIn(registry, { customer: ports, customers: { audience: sender(shared) } }),
          onPersonalDataAccess,
        })
      : await (async () => {
          starts += 1;
          const clock = given ?? createFixedClock(START);
          const app = await createApp({
            registry: registryWithDoubles(
              registry,
              { customer: ports, customers: { audience: sender(shared) } },
              onPersonalDataAccess,
            ),
            config: { storage: adapter, ports: {} } as never,
            clock,
            ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
            logger,
          });
          return { app, clock };
        })();
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown, options?: object) => Promise<unknown>
  >;
  const queries = app.queries as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
  const register = async (customerId: string, address?: string): Promise<void> => {
    await commands.registerCustomer?.({
      customerId,
      email: `${customerId}@example.com`,
      ...(address === undefined ? {} : { address }),
    });
    await app.runUntilIdle();
  };
  const notified = async (type: string): Promise<readonly NotifiedRecipient[]> => {
    const events = (await app.events.read({ limit: 1000 })).filter((event) => event.type === type);
    return (
      (events.at(-1)?.payload as { recipients?: readonly NotifiedRecipient[] } | undefined)
        ?.recipients ?? []
    );
  };
  return {
    app,
    clock,
    commands,
    queries,
    register,
    notified,
    told,
    mailed,
    synced,
    shared,
    accesses,
  };
};

describe("recipients of personal data", () => {
  it("records what a policy hands a port of the categories its recipient receives, and tells it of a forgetting", async () => {
    const { app, register, notified, told, mailed, accesses } = await start();
    await register("c-1", "1 Main St");
    expect(mailed).toEqual(["c-1@example.com"]);
    const disclosed = accesses.filter((access) => access.operation === "disclosure");
    expect(disclosed).toEqual([
      expect.objectContaining({
        operation: "disclosure",
        persons: ["c-1"],
        detail: {
          recipient: "customer.mailer.mailchimp",
          handler: "customer.welcomeOnCustomerRegistered",
          categories: ["contact"],
        },
        outcome: "ok",
        restricted: null,
      }),
    ]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await notified("PersonalDataForgotten")).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
    expect(told).toEqual([
      {
        port: "customer.mailer",
        type: "PersonalDataForgotten",
        person: "c-1",
        categories: ["contact"],
        retained: [],
        presumed: false,
        idempotencyKey: expect.any(String),
      },
    ]);
    expect(accesses.filter((access) => access.operation === "recipientNotice")).toEqual([
      expect.objectContaining({
        persons: [],
        personCount: 1,
        outcome: "ok",
        detail: expect.objectContaining({
          recipient: "customer.mailer.mailchimp",
          event: "PersonalDataForgotten",
          categories: ["contact"],
          superseded: false,
        }),
      }),
    ]);
  });

  it("holds what it tells a recipient presumed to hold a person's data while the person's stream holds an event a newer Bounda wrote, giving up nothing", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1");
    await before.app.stop();
    const after = await start({ told, adapter });
    await after.app.runUntilIdle();
    await after.app.restrict("c-1", { ground: "accuracy-contested" });
    const raw = await adapter.createStorage();
    const { version } = await raw.eventStore.load({ aggregateType: "bounda", aggregateId: "c-1" });
    await raw.eventStore.append({
      aggregateType: "bounda",
      aggregateId: "c-1",
      expectedVersion: version,
      events: [
        {
          id: "restricted-ahead",
          aggregateType: "bounda",
          aggregateId: "c-1",
          version: version + 1,
          type: "ProcessingRestricted",
          payload: { personId: "c-1", grounds: ["accuracy-contested"] },
          timestamp: START.toISOString(),
          metadata: {
            correlationId: "c",
            causationId: "c",
            depth: 0,
            schemaVersion: 2,
            system: true,
          },
          person: "c-1",
        },
      ],
    });
    await after.app.runUntilIdle();
    // What the recipients are presumed to hold is read from the stream, which this code cannot.
    expect(told).toEqual([]);
    expect(await after.app.deadLetters.list()).toEqual([]);
    await after.app.stop();
  });

  it("records nothing for a call that hands out nothing anyone's, and tells nobody it did not reach", async () => {
    const { app, commands, register, notified, mailed, synced, accesses } = await start();
    await register("c-1");
    await register("c-2");
    await commands.syncCustomer?.({ customerId: "c-1" });
    await app.runUntilIdle();
    expect(synced).toEqual([null]);
    expect(mailed).toEqual(["c-1@example.com", "c-2@example.com", null]);
    // The command read the customer's contact, which the CRM receives: whatever it handed over,
    // it may have been that. The ping after it read nothing of anyone's.
    expect(
      accesses
        .filter((access) => access.operation === "disclosure")
        .map(({ persons, detail }) => [persons, (detail as { recipient: string }).recipient]),
    ).toEqual([
      [["c-1"], "customer.mailer.mailchimp"],
      [["c-2"], "customer.mailer.mailchimp"],
      [["c-1"], "customer.crm.brevo"],
    ]);
    expect((await app.recipientsOf("c-2")).map(({ port, status }) => [port, status])).toEqual([
      ["customer.crm", "declared"],
      ["customer.mailer", "disclosed"],
      ["customers.audience", "declared"],
    ]);
    await app.forget("c-2");
    await app.runUntilIdle();
    expect((await notified("PersonalDataForgotten")).map(({ port }) => port)).toEqual([
      "customer.mailer",
    ]);
  });

  it("records what is handed to a port that is a function itself", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      policies: Record<string, { module: { handler: (args: never) => unknown } }>;
    };
    customer.policies.welcomeOnCustomerRegistered = {
      module: {
        handler: async ({
          event,
          mailer,
        }: {
          event: { payload: { email: string | null } };
          mailer: (to: string | null) => Promise<void>;
        }) => {
          await mailer(event.payload.email);
        },
      },
    };
    const called: (string | null)[] = [];
    const { app, commands, notified } = await (async () => {
      const started = await createTestApp({
        registry,
        now: START,
        ports: standingIn(registry, {
          customer: {
            mailer: async (to: string | null) => void called.push(to),
            crm: sender([]),
          },
          customers: { audience: sender([]) },
        }),
      });
      return {
        app: started.app,
        commands: started.app.commands as unknown as Record<
          string,
          (payload: unknown) => Promise<unknown>
        >,
        notified: async () =>
          (
            (await started.app.events.read({ limit: 100 })).find(
              (event) => event.type === "PersonalDataForgotten",
            )?.payload as { recipients?: readonly NotifiedRecipient[] } | undefined
          )?.recipients ?? [],
      };
    })();
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await app.runUntilIdle();
    expect(called).toEqual(["c-1@example.com"]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect((await notified()).map(({ port }) => port)).toEqual(["customer.mailer"]);
  });

  it("records what a command hands a port from the state it loaded", async () => {
    const { app, commands, register, notified, synced } = await start();
    await register("c-1", "1 Main St");
    await commands.syncCustomer?.({ customerId: "c-1" });
    expect(synced).toEqual(["1 Main St"]);
    await app.forget("c-1", { categories: ["invoices"] });
    await app.runUntilIdle();
    expect(await notified("PersonalDataForgotten")).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        categories: [],
        retained: ["invoices"],
        presumed: false,
      },
    ]);
    // Invoices are kept under a legal obligation: the recipient restricts them.
    const [forgotten] = (await app.events.read({ limit: 100 })).filter(
      (event) => event.type === "PersonalDataForgotten",
    );
    expect(forgotten?.payload).toMatchObject({ retained: ["invoices"] });
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await notified("PersonalDataForgotten")).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        categories: ["contact"],
        retained: ["invoices"],
        presumed: false,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
  });

  it("tells every recipient once the tenant is forgotten, with every person disclosed to it, and runs nothing else", async () => {
    const failing = new Set<string>();
    const told: Notice[] = [];
    const { app, register, mailed, synced } = await start({ told, failing });
    await register("c-1", "1 Main St");
    await register("c-2");
    told.length = 0;
    mailed.length = 0;
    // The mailer is down: its notice waits as a dead letter of the forgotten app. A forgetting
    // of a person still to tell goes untold: the tenant's tells the same recipients more.
    failing.add("customer.mailer");
    await app.forget("c-2");
    const { eventId } = await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    expect(mailed).toEqual([]);
    expect(synced).toEqual([]);
    expect(told).toEqual([]);
    const letters = await app.deadLetters.list({ kind: "recipient" });
    expect(letters).toMatchObject([
      { handler: "customer.mailer.mailchimp", eventId, eventType: "TenantForgotten", person: null },
    ]);
    failing.clear();
    await app.deadLetters.retry(letters[0]?.id ?? "");
    // Only the recipients disclosed data are told: the CRM received nothing of the tenant.
    expect(told).toEqual([
      {
        port: "customer.mailer",
        type: "TenantForgotten",
        person: "default",
        categories: ["contact"],
        presumed: false,
        idempotencyKey: expect.any(String),
        persons: ["c-1"],
      },
    ]);
    await expect(app.deadLetters.retry(letters[0]?.id ?? "")).rejects.toMatchObject({
      code: "DEAD_LETTER_SETTLED",
    });
    await app.runUntilIdle();
    expect((await app.getLag()).maxLag).toBe(0);
  });

  it("presumes, with no forget ledger, no recipient holds the tenant's data when it forgets the tenant, and every one its ports ever sent through when it settles a forgetting cut short", async () => {
    // An app that marks nothing personal, so it keeps no forget ledger, with a port that receives
    // the default category: the ports the tenant's forgetting names, with whether each is presumed
    // to hold its data, the call's first try cut short before the forgetting is written, or not.
    const forgottenRecipients = async (cutShort: boolean) => {
      const adapter = memory();
      let failing = cutShort;
      const flaky: Adapter = {
        ...adapter,
        createStorage: async () => {
          const storage = await adapter.createStorage();
          const forgotten = storage.forgotten();
          return {
            ...storage,
            forgotten: () => ({
              ...forgotten,
              tenancy: {
                ...forgotten.tenancy,
                forget: async (at) => {
                  if (failing) {
                    failing = false;
                    throw new Error("the database is busy");
                  }
                  await forgotten.tenancy.forget(at);
                },
              },
            }),
          };
        },
      };
      const registry = stamped({
        aggregates: {
          counter: {
            events: {
              counted: {
                payload: ({ z, notPersonal }: EventPayloadArgs) =>
                  z.object({ by: notPersonal(z.number()) }),
                evolve: ({ state }: { state: object }) => state,
              },
            },
            commands: {},
            policies: {},
            processes: {},
            ports: { mailer: { ...sends(MAILCHIMP), ...sends(BREVO) } },
            recipients: {
              mailer: recipientModule("counter.mailer", { categories: ["default"] }, [], new Set()),
            },
          },
        },
        readModels: {},
      } as unknown as Registry);
      const sendingThrough = (mailer: string) =>
        createApp({
          registry,
          config: { storage: flaky, ports: { counter: { mailer } } } as never,
        });
      await (await sendingThrough("mailchimp")).stop();
      const app = await sendingThrough("brevo");
      if (cutShort) {
        await expect(app.forgetTenant("default")).rejects.toThrow("the database is busy");
      }
      await app.forgetTenant("default");
      await app.stop();
      const stored = await (await adapter.createStorage()).eventStore.readAll({
        afterPosition: 0,
        limit: 100,
      });
      const payload = stored.find(({ type }) => type === "TenantForgotten")?.payload as
        | { readonly recipients?: readonly NotifiedRecipient[] }
        | undefined;
      return (payload?.recipients ?? []).map(({ port, implementation, presumed }) => [
        port,
        implementation,
        presumed,
      ]);
    };
    expect(await forgottenRecipients(false)).toEqual([]);
    // The database may be a copy from before the forgetting, and no ledger says what it lost.
    expect(await forgottenRecipients(true)).toEqual([
      ["counter.mailer", "brevo", true],
      ["counter.mailer", "mailchimp", true],
    ]);
  });

  it("tells a recipient of a restriction, of its lift announced and of the lift, and of a redaction", async () => {
    const { app, clock, register, told } = await start();
    await register("c-1");
    await app.restrict("c-1", { ground: "accuracy-contested", categories: ["contact"] });
    await app.unrestrict("c-1", { notice: "1d" });
    await app.runUntilIdle();
    clock.advance(86_400_000);
    await app.runUntilIdle();
    const [registered] = (await app.exportPersonalData("c-1")).events;
    await app.redact("c-1", {
      events: [{ ...(registered as object), fields: ["email"] }],
    } as never);
    await app.runUntilIdle();
    expect(told.map(({ type, categories }) => [type, categories])).toEqual([
      ["ProcessingRestricted", ["contact"]],
      ["ProcessingRestrictionLiftAnnounced", ["contact"]],
      ["ProcessingRestrictionLifted", ["contact"]],
      ["PersonalDataRedacted", ["contact"]],
    ]);
  });

  it("tells nobody of a restriction of a category no recipient received", async () => {
    const { app, register, notified } = await start();
    await register("c-1");
    await app.restrict("c-1", { ground: "unlawful-processing", categories: ["invoices"] });
    await app.runUntilIdle();
    expect(await notified("ProcessingRestricted")).toEqual([]);
  });

  it("refuses to hand a port data of a person restricted since it was read, and hands what is read again", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const { app, register, commands, synced, accesses } = await start({ told, registry });
    await register("c-1", "1 Main St");
    await app.restrict("c-1", { ground: "legal-claims" });
    await expect(commands.syncCustomer?.({ customerId: "c-1" })).rejects.toMatchObject({
      code: PROCESSING_RESTRICTED,
    });
    expect(synced).toEqual([]);
    await commands.syncCustomer?.({ customerId: "c-1" }, { processRestricted: "legal-claims" });
    expect(synced).toEqual(["1 Main St"]);
    expect(accesses.filter((access) => access.operation === "disclosure").at(-1)).toMatchObject({
      restricted: { basis: "legal-claims", persons: ["c-1"] },
    });
  });

  it("lists what a query hands a read model's port, as of the read model's checkpoint", async () => {
    const { app, queries, register, shared, notified } = await start();
    await register("c-1");
    await queries.shareCustomer?.({ customerId: "c-1" });
    expect(shared).toEqual(["c-1@example.com"]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect((await notified("PersonalDataForgotten")).map(({ port }) => port)).toEqual([
      "customer.mailer",
      "customers.audience",
    ]);
  });

  it("retries a recipient that fails, files a dead letter once its attempts run out, and tells it again on retry", async () => {
    const failing = new Set(["customer.mailer"]);
    const { app, register, told } = await start({ failing });
    await register("c-1");
    await app.restrict("c-1", { ground: "legal-claims" });
    await app.runUntilIdle();
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({
      kind: "recipient",
      handler: "customer.mailer.mailchimp",
      eventType: "ProcessingRestricted",
      person: "c-1",
      status: "failed",
    });
    failing.clear();
    const telemetry = installFakeTelemetry();
    try {
      await app.deadLetters.retry(letter?.id as string);
      expect(
        telemetry.spans.find(({ name }) => name === "bounda.recipient customer.mailer.mailchimp")
          ?.attributes["bounda.attempt"],
      ).toBe((letter?.attempts ?? 0) + 1);
    } finally {
      telemetry.restore();
    }
    expect(told.map(({ type }) => type)).toEqual(["ProcessingRestricted"]);
  });

  it("keeps a notice's dead letter past a forgetting, and does not tell what the forgetting superseded", async () => {
    const failing = new Set(["customer.mailer"]);
    const { app, register, told, accesses } = await start({ failing });
    await register("c-1");
    await app.restrict("c-1", { ground: "legal-claims" });
    await app.runUntilIdle();
    failing.clear();
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(told.map(({ type }) => type)).toEqual(["PersonalDataForgotten"]);
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({ kind: "recipient", status: "failed" });
    await app.deadLetters.retry(letter?.id as string);
    expect(told.map(({ type }) => type)).toEqual(["PersonalDataForgotten"]);
    expect(
      accesses.filter((access) => access.operation === "recipientNotice").at(-1)?.detail,
    ).toMatchObject({ event: "ProcessingRestricted", superseded: true });
  });

  it("tells the port that took a renamed one over, and files a letter for a port no longer declared", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const first = await start({ told, adapter });
    await first.register("c-1");
    await first.register("c-2");
    await first.app.stop();
    const renamed = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
      }),
    });
    await renamed.app.forget("c-1");
    await renamed.app.runUntilIdle();
    expect(told.map(({ port, person }) => [port, person])).toEqual([
      ["customer.newsletter", "c-1"],
    ]);
    await renamed.app.stop();
    const removed = await start({ told, adapter, registry: registryWith({ told, mailer: null }) });
    await removed.app.forget("c-2");
    await removed.app.runUntilIdle();
    const letters = await removed.app.deadLetters.list();
    expect(letters).toEqual([
      expect.objectContaining({
        kind: "recipient",
        handler: "customer.newsletter.mailchimp",
        errorName: "ConfigurationError",
        errorType: "terminal",
      }),
    ]);
    expect(
      (await removed.app.recipientsOf("c-2")).find(({ port }) => port === "customer.newsletter"),
    ).toBeUndefined();
  });

  it("holds a disclosure its port made before a rename, under the key it goes by now, when applied by hand, kept apart or joined", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const first = await start({ told, adapter });
    await first.register("c-1");
    await first.app.stop();
    const disclosuresOf = async () => (await adapter.createStorage()).recipients.disclosures("c-1");
    const [made] = (await disclosuresOf()).filter(({ port }) => port === "customer.mailer");
    if (made === undefined) throw new Error("nothing disclosed");
    const { person: _, firstAt, lastAt: __, ...disclosure } = made;
    const entry: ForgetLedgerEntry = {
      personId: "c-1",
      categories: null,
      eventId: "disclosed-by-hand",
      forgottenAt: firstAt,
      reason: "requested",
      disclosure,
    };
    const renamed = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
      }),
    });
    expect((await disclosuresOf()).map(({ port }) => port)).toContain("customer.newsletter");
    const held = [
      { personId: "c-1", eventId: "disclosed-by-hand", kind: "disclosure", outcome: "held" },
    ];

    expect(await renamed.app.applyAgain([entry])).toEqual(held);
    await renamed.app.runUntilIdle();
    expect(await renamed.app.applyAgain([entry])).toEqual(held);
    // As `bounda forget-ledger stranded` and `prune` decide it, with no app running.
    const rules = reconciliationRulesOf({
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
      }),
      config: {
        runtime: { personalData: { retention: null }, dispatcher: { batchSize: 10 } },
      } as never,
      recorded: [],
    });
    expect(rules.addressOf({ port: "customer.mailer", implementation: "mailchimp" })).toEqual({
      port: "customer.newsletter",
      implementation: "mailchimp",
    });
    expect((await disclosuresOf()).filter(({ port }) => port.endsWith("newsletter"))).toHaveLength(
      (await disclosuresOf()).length,
    );
  });

  it("presumes a recipient declared after a person's data existed holds it, until told to forget it", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1");
    await before.app.stop();
    const after = await start({ told, adapter });
    await after.register("c-2");
    // The read model's port was declared all along, and was never called.
    expect((await after.app.recipientsOf("c-1")).map(({ port, status }) => [port, status])).toEqual(
      [
        ["customer.crm", "presumed"],
        ["customer.mailer", "presumed"],
        ["customers.audience", "declared"],
      ],
    );
    await after.app.restrict("c-2", { ground: "legal-claims" });
    await after.app.forget("c-1", { categories: ["contact"] });
    await after.app.runUntilIdle();
    expect(told.map(({ port, person, presumed }) => [port, person, presumed])).toEqual([
      ["customer.mailer", "c-2", false],
      ["customer.crm", "c-1", true],
      ["customer.mailer", "c-1", true],
    ]);
    expect(await after.app.recipientsOf("c-1")).toEqual([]);
  });

  it("presumes a port still holds a category its declaration named once the code retires it, and tells it to erase it at a forgetting and at a retention's end", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.register("c-2", "2 Main Street");
    await before.app.stop();
    const declared = await start({ told, adapter, registry: registryWith({ told, mailer: null }) });
    await declared.app.stop();
    const retired = await start({
      told,
      adapter,
      registry: registryWith({
        told,
        mailer: null,
        crm: { ...BREVO, categories: ["contact"] },
        invoicesRetired: true,
      }),
    });
    await retired.app.runUntilIdle();
    await retired.app.forget("c-1");
    await retired.app.runUntilIdle();
    // The contact's retention ends first, the invoices' later.
    retired.clock.set(new Date(START.getTime() + 731 * 24 * 60 * 60_000));
    await retired.app.runUntilIdle();
    retired.clock.set(new Date(START.getTime() + 6 * 366 * 24 * 60 * 60_000));
    await retired.app.runUntilIdle();
    // The forgetting of c-1 keeps its invoices under their legal obligation, until their retention
    // ends.
    expect(
      told
        .filter(({ port }) => port === "customer.crm")
        .map(({ type, person, categories, retained }) => [type, person, categories, retained]),
    ).toEqual([
      ["PersonalDataForgotten", "c-1", ["contact"], ["invoices"]],
      ["PersonalDataForgotten", "c-2", ["contact"], []],
      ["PersonalDataForgotten", "c-1", ["invoices"], []],
      ["PersonalDataForgotten", "c-2", ["invoices"], []],
    ]);
    expect(told.every(({ presumed }) => presumed)).toBe(true);
    await retired.app.stop();
  });

  // What `recipientsOf` lists the CRM as holding of the person, by status.
  const crmHolds = async (app: BoundaApp<Registry>, person: string) =>
    (await app.recipientsOf(person))
      .filter(({ port }) => port === "customer.crm")
      .map(({ status, categories }) => [status, categories.map(({ name }) => name)]);

  const crmTold = (told: readonly Notice[]) =>
    told
      .filter(({ port }) => port === "customer.crm")
      .map(({ type, person, categories, retained, presumed }) => [
        type,
        person,
        categories,
        retained ?? [],
        presumed,
      ]);

  it("presumes a port still holds a category its declaration named once it names it no more, and tells it to erase it at a forgetting", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.stop();
    await (
      await start({ told, adapter, registry: registryWith({ told, mailer: null }) })
    ).app.stop();
    const narrowed = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: { ...BREVO, categories: ["contact"] } }),
    });
    expect(await crmHolds(narrowed.app, "c-1")).toEqual([["presumed", ["contact", "invoices"]]]);
    await narrowed.app.forget("c-1");
    await narrowed.app.runUntilIdle();
    expect(crmTold(told)).toEqual([
      ["PersonalDataForgotten", "c-1", ["contact"], ["invoices"], true],
    ]);
    await narrowed.app.stop();
  });

  it("presumes a port still holds a category its declaration named once that category is retired and brought back", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.stop();
    await (
      await start({ told, adapter, registry: registryWith({ told, mailer: null }) })
    ).app.stop();
    const narrowed: Declared = { ...BREVO, categories: ["contact"] };
    await (
      await start({
        told,
        adapter,
        registry: registryWith({ told, mailer: null, crm: narrowed, invoicesRetired: true }),
      })
    ).app.stop();
    const back = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: narrowed }),
    });
    expect(await crmHolds(back.app, "c-1")).toEqual([["presumed", ["contact", "invoices"]]]);
    await back.app.stop();
  });

  it("presumes the port a renamed one joined holds what each was presumed to hold, and tells it so at a forgetting", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.stop();
    const invoicing: Declared = { ...BREVO, name: "Mailchimp", categories: ["invoices"] };
    const declared = await start({
      told,
      adapter,
      registry: registryWith({ told, crm: invoicing }),
    });
    await declared.app.runUntilIdle();
    await declared.app.stop();
    const joined = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: null,
        crm: { ...invoicing, formerly: ["customer.mailer"] },
      }),
    });
    expect(
      (await (await adapter.createStorage()).recipients.declared()).map(({ port, categories }) => [
        port,
        categories,
      ]),
    ).toEqual([
      ["customer.crm", ["invoices", "contact"]],
      ["customers.audience", ["contact"]],
    ]);
    expect(await crmHolds(joined.app, "c-1")).toEqual([["presumed", ["contact", "invoices"]]]);
    await joined.app.forget("c-1");
    await joined.app.runUntilIdle();
    expect(crmTold(told)).toEqual([
      ["PersonalDataForgotten", "c-1", ["contact"], ["invoices"], true],
    ]);
    await joined.app.stop();
  });

  it("presumes a renamed port holds no more what a forgetting told it to erase under its former key", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.stop();
    const declared = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await declared.app.runUntilIdle();
    await declared.app.forget("c-1", { categories: ["contact"] });
    await declared.app.runUntilIdle();
    await declared.app.stop();
    const renamed = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: null,
        crm: { ...BREVO, name: "Mailchimp", formerly: ["customer.mailer"] },
      }),
    });
    // The contact given again goes to no recipient.
    await renamed.register("c-1");
    expect(await crmHolds(renamed.app, "c-1")).toEqual([
      ["presumed", ["invoices"]],
      ["declared", ["contact"]],
    ]);
    await renamed.app.forget("c-1");
    await renamed.app.runUntilIdle();
    expect(crmTold(told)).toEqual([["PersonalDataForgotten", "c-1", [], ["invoices"], true]]);
    await renamed.app.stop();
  });

  it("tells a port renamed to one declared already what the former was still to be told of what came before, under its former key, then joins the two", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.register("c-2", "2 Main Street");
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    await before.app.stop();
    const invoicing: Declared = { ...BREVO, name: "Mailchimp", categories: ["invoices"] };
    const failing = new Set(["customer.mailer"]);
    const declared = await start({
      told,
      adapter,
      registry: registryWith({ told, failing, crm: invoicing }),
    });
    await declared.app.runUntilIdle();
    await declared.app.stop();
    // The CRM was told of the forgetting; the mailer, which fails, holds its catch-up.
    expect(crmTold(told)).toEqual([["PersonalDataForgotten", "c-1", [], ["invoices"], true]]);
    const joined = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: null,
        crm: { ...invoicing, formerly: ["customer.mailer"] },
      }),
    });
    expect(
      readPart((await joined.app.status()).recipients).map(({ port, catchingUp }) => [
        port,
        catchingUp,
      ]),
    ).toEqual([
      ["customer.crm", true],
      ["customers.audience", false],
    ]);
    // What is told of later waits for the former port's catch-up, told once under the key the port
    // goes by now.
    await joined.app.restrict("c-2", { ground: "legal-claims" });
    await joined.app.runUntilIdle();
    expect(crmTold(told)).toHaveLength(1);
    joined.clock.advance(86_400_000);
    await joined.app.runUntilIdle();
    expect(crmTold(told)).toEqual([
      ["PersonalDataForgotten", "c-1", [], ["invoices"], true],
      ["PersonalDataForgotten", "c-1", ["contact"], [], true],
      ["ProcessingRestricted", "c-2", ["contact", "invoices"], [], true],
    ]);
    // Each under the key of the port it was told under: a provider that answers a repeated key
    // from the first answer would never erase what the former port's notice names.
    const [own, former] = told.filter(
      ({ port, type }) => port === "customer.crm" && type === "PersonalDataForgotten",
    );
    expect(own?.idempotencyKey).not.toBe(former?.idempotencyKey);
    expect(
      (await (await adapter.createStorage()).recipients.declared()).map(
        ({ port, categories, presumedThrough, caughtUpThrough }) => [
          port,
          categories,
          caughtUpThrough === presumedThrough,
        ],
      ),
    ).toEqual([
      ["customer.crm", ["invoices", "contact"], true],
      ["customers.audience", ["contact"], true],
    ]);
    await joined.app.stop();
  });

  it("refuses a start whose code renames a port still to be told of what came before it was declared without naming it formerly, writing nothing, so the code before starts and the fix is a plain rename", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    await before.app.stop();
    // The mailer fails, so its catch-up holds and it stays behind.
    const failing = new Set(["customer.mailer"]);
    const previous = registryWith({ told, failing, crm: null });
    const declared = await start({ told, adapter, registry: previous });
    await declared.app.runUntilIdle();
    await declared.app.stop();
    const rows = async () =>
      (await (await adapter.createStorage()).recipients.declared()).map(
        ({ port, caughtUpThrough, presumedThrough }) => [port, caughtUpThrough < presumedThrough],
      );
    const held = await rows();
    expect(held).toContainEqual(["customer.mailer", true]);
    const renamed = registryWith({ told, mailerPort: "newsletter", crm: null });
    await expect(
      start({ told, adapter, mailerPort: "newsletter", registry: renamed }),
    ).rejects.toEqual(
      new ConfigurationError(
        "No port of the app declares or names in sendsPersonalData.formerly these ports, still to be told, presumed, of what came before they were declared: customer.mailer. Keep each declared, or named in sendsPersonalData.formerly of the port that took it over, until bounda status no longer says it is catching up",
      ),
    );
    expect(await rows()).toEqual(held);
    await (await start({ told, adapter, registry: previous })).app.stop();
    const named = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({
        told,
        mailerPort: "newsletter",
        mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
        crm: null,
      }),
    });
    await named.app.runUntilIdle();
    expect(
      told.filter(({ port }) => port === "customer.newsletter").map(({ type }) => type),
    ).toEqual(["PersonalDataForgotten"]);
    expect((await rows()).map(([port]) => port)).not.toContain("customer.mailer");
    await named.app.stop();
  });

  it("refuses a start on a frozen tenant whose code drops a port still behind in the store, leaving nothing in the record for the thaw", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    await before.app.stop();
    const previous = registryWith({ told, failing: new Set(["customer.mailer"]), crm: null });
    const declared = await start({ told, adapter, registry: previous });
    await declared.app.runUntilIdle();
    await declared.app.freezeTenant("default");
    await declared.app.stop();
    const keys = await adapter.createTenantKeyStore();
    await expect(
      start({ told, adapter, registry: registryWith({ told, mailer: null, crm: null }) }),
    ).rejects.toThrow(
      "still to be told, presumed, of what came before they were declared: customer.mailer.",
    );
    expect((await keys.get("default"))?.pendingRecipients).toBeUndefined();
    await (await start({ told, adapter, registry: previous })).app.stop();
  });

  it("refuses a start on a frozen tenant whose code drops a port an earlier start's waiting declaration made, and that start's instance tells it after the thaw", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.freezeTenant("default");
    await before.app.stop();
    const mailing = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    const keys = await adapter.createTenantKeyStore();
    const waiting = (await keys.get("default"))?.pendingRecipients;
    expect(waiting).toHaveLength(1);
    await expect(
      start({ told, adapter, registry: registryWith({ told, mailer: null, crm: null }) }),
    ).rejects.toThrow(
      "still to be told, presumed, of what came before they were declared: customer.mailer.",
    );
    expect((await keys.get("default"))?.pendingRecipients).toEqual(waiting);
    // The instance that started frozen follows its recipients once the tenant thaws.
    await mailing.app.unfreezeTenant("default");
    await mailing.register("c-2");
    await mailing.app.forget("c-2");
    await mailing.app.runUntilIdle();
    expect(
      told
        .filter(({ port, person }) => port === "customer.mailer" && person === "c-2")
        .map(({ type, presumed }) => [type, presumed]),
    ).toEqual([["PersonalDataForgotten", false]]);
    await mailing.app.stop();
  });

  it("starts on a forgotten tenant whose code names no more a port still to be told of the past: nothing is told any more", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.app.forget("c-1");
    await before.app.runUntilIdle();
    await before.app.stop();
    const declared = await start({
      told,
      adapter,
      registry: registryWith({ told, failing: new Set(["customer.mailer"]), crm: null }),
    });
    await declared.app.runUntilIdle();
    await declared.app.forgetTenant("default", { despiteLegalObligations: true });
    await declared.app.stop();
    const dropped = await start({
      told,
      adapter,
      mailerPort: "newsletter",
      registry: registryWith({ told, mailer: null, mailerPort: "newsletter" }),
    });
    await dropped.app.stop();
  });

  it("tells a port declared late, presumed, of what came before in a category its declaration named that the code names no more, and on the retry of the letter that held it", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main Street");
    await before.register("c-2", "2 Main Street");
    await before.app.restrict("c-1", { ground: "unlawful-processing", categories: ["invoices"] });
    await before.app.restrict("c-2", { ground: "unlawful-processing", categories: ["invoices"] });
    await before.app.runUntilIdle();
    await before.app.stop();
    const failing = new Set(["customer.crm"]);
    const clock = createFixedClock(START);
    const declared = await start({
      told,
      adapter,
      clock,
      registry: registryWith({ told, failing, mailer: null }),
    });
    // The first notice fails until its attempts run out, a letter filed; the second waits behind.
    for (let day = 0; day < 30 && (await declared.app.deadLetters.list()).length === 0; day += 1) {
      clock.advance(86_400_000);
      await declared.app.runUntilIdle();
    }
    const [letter] = await declared.app.deadLetters.list();
    expect(letter).toMatchObject({ handler: "customer.crm.brevo", person: "c-1" });
    await declared.app.stop();
    const narrowed = await start({
      told,
      adapter,
      clock,
      registry: registryWith({ told, mailer: null, crm: { ...BREVO, categories: ["contact"] } }),
    });
    clock.advance(86_400_000);
    await narrowed.app.runUntilIdle();
    await narrowed.app.deadLetters.retry(letter?.id as string);
    expect(crmTold(told)).toEqual([
      ["ProcessingRestricted", "c-2", ["invoices"], [], true],
      ["ProcessingRestricted", "c-1", ["invoices"], [], true],
    ]);
    await narrowed.app.stop();
  });

  it("reads the recipients a start on a frozen tenant declares once it thaws as declared already, in every reader", async () => {
    // What each reader says after a start that renames the mailer and declares the CRM, on a
    // tenant frozen through it or not.
    const readers = async (frozen: boolean) => {
      const adapter = memory();
      const told: Notice[] = [];
      const before = await start({
        told,
        adapter,
        registry: registryWith({ told, crm: null }),
      });
      await before.register("c-1");
      if (frozen) await before.app.freezeTenant("default");
      await before.app.stop();
      const after = await start({
        told,
        adapter,
        mailerPort: "newsletter",
        registry: registryWith({
          told,
          mailerPort: "newsletter",
          mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
        }),
      });
      if (!frozen) await after.app.freezeTenant("default");
      const statuses = ({ status, firstDisclosedAt, lastDisclosedAt }: PersonRecipient) => ({
        status,
        firstDisclosedAt,
        lastDisclosedAt,
      });
      const recipientsOf = (await after.app.recipientsOf("c-1")).map((recipient) => ({
        port: recipient.port,
        ...statuses(recipient),
      }));
      const status = readPart((await after.app.status()).recipients).map(({ port, persons }) => [
        port,
        persons,
      ]);
      const exported = (await after.app.exportPersonalData("c-1")).recipients.map(
        ({ port }) => port,
      );
      const handedBack: unknown[] = [];
      for await (const part of await after.app.exportTenant("default")) {
        if (part.kind === "person") {
          handedBack.push(part.person.recipients.map(({ port, status: held }) => [port, held]));
        }
      }
      await after.app.forgetTenant("default", { despiteLegalObligations: true });
      // Written with the forgetting, for every instance, which reads the store alone.
      const declaredStored = (await (await adapter.createStorage()).recipients.declared()).map(
        ({ port }) => port,
      );
      const stored = await (await adapter.createStorage()).eventStore.readAll({
        afterPosition: 0,
        limit: 100,
      });
      const payload = stored.find(({ type }) => type === "TenantForgotten")?.payload as
        | { readonly recipients: readonly NotifiedRecipient[] }
        | undefined;
      const forgotten = (payload?.recipients ?? []).map(({ port, presumed }) => [port, presumed]);
      await after.app.runUntilIdle();
      const notices = told.map(({ port, type, persons }) => [port, type, persons]);
      return { recipientsOf, status, exported, handedBack, forgotten, notices, declaredStored };
    };
    const frozen = await readers(true);
    expect(frozen).toEqual(await readers(false));
    expect(frozen.recipientsOf.map(({ port, status }) => [port, status])).toEqual([
      ["customer.crm", "presumed"],
      ["customer.newsletter", "disclosed"],
      ["customers.audience", "declared"],
    ]);
    expect(frozen.forgotten).toEqual([
      ["customer.crm", true],
      ["customer.newsletter", false],
    ]);
    expect(frozen.declaredStored).toEqual([
      "customer.crm",
      "customer.newsletter",
      "customers.audience",
    ]);
    expect(frozen.status).toEqual([
      ["customer.crm", 0],
      ["customer.newsletter", 1],
      ["customers.audience", 0],
    ]);
  });

  it("reads a frozen start's recipients as declared in every instance, and another instance that forgets the tenant before the thaw tells them", async () => {
    // An instance of the earlier version, running while a later one starts and renames the mailer
    // and declares the CRM: on a tenant frozen through that start, or thawed for it.
    const instances = async (frozen: boolean) => {
      const adapter = memory();
      const told: Notice[] = [];
      const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
      await earlier.register("c-1");
      await earlier.app.runUntilIdle();
      if (frozen) await earlier.app.freezeTenant("default");
      const later = await start({
        told,
        adapter,
        mailerPort: "newsletter",
        registry: registryWith({
          told,
          mailerPort: "newsletter",
          mailer: { ...MAILCHIMP, formerly: ["customer.mailer"] },
        }),
      });
      // Frozen by the later version, whose drain of the ledger records the disclosure under the
      // port's key of now.
      if (!frozen) await later.app.freezeTenant("default");
      const recipientsOf = (await earlier.app.recipientsOf("c-1")).map(({ port, status }) => [
        port,
        status,
      ]);
      const status = readPart((await earlier.app.status()).recipients).map(
        ({ port, persons, catchingUp }) => [port, persons, catchingUp],
      );
      const exported = (await earlier.app.exportPersonalData("c-1")).recipients.map(
        ({ port, status: held }) => [port, held],
      );
      const handedBack: unknown[] = [];
      for await (const part of await earlier.app.exportTenant("default")) {
        if (part.kind === "person") {
          handedBack.push(part.person.recipients.map(({ port, status: held }) => [port, held]));
        }
      }
      // The earlier instance forgets the tenant, the later one never thawed.
      await earlier.app.forgetTenant("default", { despiteLegalObligations: true });
      const storage = await adapter.createStorage();
      const declaredStored = (await storage.recipients.declared()).map(({ port }) => port);
      const payload = (await storage.eventStore.readAll({ afterPosition: 0, limit: 100 })).find(
        ({ type }) => type === "TenantForgotten",
      )?.payload as { readonly recipients: readonly NotifiedRecipient[] } | undefined;
      const forgotten = (payload?.recipients ?? []).map(({ port, presumed }) => [port, presumed]);
      const record = await (await adapter.createTenantKeyStore?.())?.get("default");
      await later.app.stop();
      return {
        recipientsOf,
        status,
        exported,
        handedBack,
        forgotten,
        declaredStored,
        pending: record?.pendingRecipients,
      };
    };
    const frozen = await instances(true);
    // Thawed, the earlier version's forgetting records again, under the key the mailer had, the
    // disclosure the ledger still holds past the database's cursor: what it tells is left out.
    const { forgotten: _, ...thawed } = await instances(false);
    expect({ ...frozen, forgotten: undefined }).toEqual({ ...thawed, forgotten: undefined });
    // The earlier version still declares the mailer under its former port, and not the CRM.
    expect(frozen.recipientsOf).toEqual([
      ["customer.mailer", "declared"],
      ["customer.newsletter", "disclosed"],
      ["customers.audience", "declared"],
    ]);
    expect(frozen.forgotten).toEqual([
      ["customer.crm", true],
      ["customer.newsletter", false],
    ]);
    expect(frozen.declaredStored).toEqual([
      "customer.crm",
      "customer.newsletter",
      "customers.audience",
    ]);
    expect(frozen.pending).toBeUndefined();
  });

  it("writes at the thaw, from any instance, what a start the freeze held declared, once, and empties the record", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await earlier.register("c-1");
    await earlier.app.freezeTenant("default");
    const later = await start({ told, adapter });
    // Stopped before the thaw, as an instance that crashed.
    await later.app.stop();
    const keys = await adapter.createTenantKeyStore();
    const [held] = (await keys.get("default"))?.pendingRecipients ?? [];
    expect(held?.ports.map(({ port }) => port).sort()).toEqual([
      "customer.crm",
      "customer.mailer",
      "customers.audience",
    ]);
    const storage = await adapter.createStorage();
    expect((await storage.recipients.declared()).map(({ port }) => port)).toEqual([
      "customer.mailer",
      "customers.audience",
    ]);
    await earlier.app.unfreezeTenant("default");
    expect((await storage.recipients.declared()).map(({ port }) => port)).toEqual([
      "customer.crm",
      "customer.mailer",
      "customers.audience",
    ]);
    expect(await keys.get("default")).not.toHaveProperty("pendingRecipients");
    expect(
      await storage.inboxLedger.get({
        handler: "bounda:recipient-declaration",
        eventId: String(held?.id),
      }),
    ).toMatchObject({ status: "succeeded", attempts: 1 });
  });

  it("writes at a start what earlier starts left pending before its own declaration, which comes last", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const first = await start({ told, adapter });
    await first.register("c-1");
    await first.app.stop();
    const keys = await adapter.createTenantKeyStore();
    const record = await keys.get("default");
    const { revision, ...kept } = record ?? { revision: 0 };
    await keys.put(
      "default",
      {
        ...(kept as Omit<NonNullable<typeof record>, "revision">),
        pendingRecipients: [
          {
            id: "earlier",
            renames: [],
            ports: [
              { port: "customer.crm", implementation: "brevo", categories: ["contact"] },
              { port: "customer.sms", implementation: "mailchimp", categories: ["contact"] },
            ],
            // Declared before any event, so the SMS port this code drops has nothing left to be
            // told of the past.
            position: 0,
            at: "2026-02-01T00:00:00.000Z",
          },
        ],
      },
      revision,
    );
    await start({ told, adapter });
    const storage = await adapter.createStorage();
    expect(
      (await storage.recipients.declared()).map(({ port, categories }) => [port, categories]),
    ).toEqual([
      ["customer.crm", ["contact", "invoices"]],
      ["customer.mailer", ["contact"]],
      ["customer.sms", ["contact"]],
      ["customers.audience", ["contact"]],
    ]);
    expect(await keys.get("default")).not.toHaveProperty("pendingRecipients");
  });

  it("hands a tenant back with the recipients declared as the freeze held them when the export began", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await earlier.register("c-1", "1 Main Street");
    await earlier.app.freezeTenant("default");
    const later = await start({
      told,
      adapter,
      registry: registryWith({ told, crm: { ...BREVO, categories: ["contact"] } }),
    });
    const crm = async (
      parts: AsyncIterable<TenantExportPart> | AsyncIterator<TenantExportPart>,
    ) => {
      const held: unknown[] = [];
      const iterator = Symbol.asyncIterator in parts ? parts[Symbol.asyncIterator]() : parts;
      for (let part = await iterator.next(); part.done !== true; part = await iterator.next()) {
        if (part.value.kind !== "person") continue;
        for (const { port, status, categories } of part.value.person.recipients) {
          if (port === "customer.crm") held.push([status, categories.map(({ name }) => name)]);
        }
      }
      return held;
    };
    const parts = (await later.app.exportTenant("default"))[Symbol.asyncIterator]();
    expect((await parts.next()).value).toMatchObject({ kind: "header" });
    // A start declares the CRM for more categories while the export is under way.
    await start({ told, adapter });
    expect(await crm(parts)).toEqual([["presumed", ["contact"]]]);
    expect(await crm(await later.app.exportTenant("default"))).toEqual([
      ["presumed", ["contact", "invoices"]],
    ]);
  });

  it("tells the recipients of a forgotten tenant each port it disclosed to or may have, presumed or not", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1");
    await before.app.stop();
    const after = await start({ told, adapter });
    await after.register("c-2");
    await after.app.runUntilIdle();
    // More persons than one page of persons() holds.
    const storage = await adapter.createStorage();
    const many = Array.from({ length: 600 }, (_, index) => `m-${String(index).padStart(3, "0")}`);
    await storage.recipients.disclose(
      many.map((person) => ({
        person,
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            } as const,
          },
        },
        country: "US",
        category: "contact",
      })),
      START.toISOString(),
    );
    told.length = 0;
    after.accesses.length = 0;
    await after.app.forgetTenant("default", { despiteLegalObligations: true });
    await after.app.runUntilIdle();
    // The tenant's notice is about no one person.
    expect(
      after.accesses
        .filter(({ operation }) => operation === "recipientNotice")
        .map(({ persons }) => persons),
    ).toEqual([[], []]);
    expect(
      told.map(({ port, type, categories, presumed, persons }) => [
        port,
        type,
        categories,
        presumed,
        persons,
      ]),
    ).toEqual([
      ["customer.crm", "TenantForgotten", ["contact", "invoices"], true, []],
      // Presumed to hold c-1's, which no disclosure recorded, besides those it was disclosed.
      ["customer.mailer", "TenantForgotten", ["contact"], true, ["c-2", ...many].sort()],
    ]);
  });

  it("tells a recipient declared late, presumed and in order, what was forgotten, restricted or redacted before", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1");
    await before.register("c-2");
    await before.app.forget("c-1");
    await before.app.restrict("c-2", { ground: "legal-claims", categories: ["contact"] });
    await before.app.restrict("c-2", { ground: "unlawful-processing", categories: ["invoices"] });
    await before.app.runUntilIdle();
    await before.app.stop();
    const failing = new Set(["customer.mailer"]);
    const after = await start({ told, failing, adapter });
    await after.app.unrestrict("c-2", { notice: "given" });
    await after.app.runUntilIdle();
    // The mailer fails: it holds its catch-up, and every later notice waits behind it.
    expect(told.map(({ port, type, person }) => [port, type, person])).toEqual([
      ["customer.crm", "PersonalDataForgotten", "c-1"],
      ["customer.crm", "ProcessingRestricted", "c-2"],
      ["customer.crm", "ProcessingRestricted", "c-2"],
      ["customer.crm", "ProcessingRestrictionLifted", "c-2"],
    ]);
    expect(told.slice(0, 3).map(({ presumed, categories }) => [presumed, categories])).toEqual([
      [true, ["contact", "invoices"]],
      [true, ["contact"]],
      [true, ["invoices"]],
    ]);
    // Its notices wait for their retry, the later ones behind the first.
    expect(await after.app.deadLetters.list()).toEqual([]);
    failing.clear();
    after.clock.advance(86_400_000);
    await after.app.runUntilIdle();
    expect(told.slice(4).map(({ port, type, person }) => [port, type, person])).toEqual([
      ["customer.mailer", "PersonalDataForgotten", "c-1"],
      ["customer.mailer", "ProcessingRestricted", "c-2"],
      ["customer.mailer", "ProcessingRestrictionLifted", "c-2"],
    ]);
  });

  it("refuses a disclosure of data the person's stream moved past since it was read", async () => {
    const told: Notice[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let waited = false;
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      policies: Record<string, { module: { handler: (args: never) => unknown } }>;
    };
    customer.policies.welcomeOnCustomerRegistered = {
      module: {
        handler: async ({
          event,
          mailer,
        }: {
          event: { payload: { email: string | null } };
          mailer: Sender;
        }) => {
          if (!waited) {
            waited = true;
            reach();
            await held;
          }
          await mailer.send({ to: event.payload.email });
        },
      },
    };
    const { app, commands, mailed, notified } = await start({ told, registry });
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    const running = app.runUntilIdle();
    await reached;
    await app.forget("c-1");
    release();
    await running;
    await app.runUntilIdle();
    expect(mailed).toEqual([null]);
    expect(await notified("PersonalDataForgotten")).toEqual([]);
  });

  it("reads the head of the stream with each read that opens personal data only in an app where a port of an aggregate or a read model tells a recipient", async () => {
    // The heads of the stream read while a command loads c-1's state.
    const headsRead = async (registry: Registry): Promise<number> => {
      const adapter = memory();
      let heads = 0;
      const counting = (storage: Storage): Storage => ({
        ...storage,
        eventStore: {
          ...storage.eventStore,
          lastPosition: () => {
            heads += 1;
            return storage.eventStore.lastPosition();
          },
        },
      });
      const { app } = await createTestApp({
        registry,
        adapter: { ...adapter, createStorage: async () => counting(await adapter.createStorage()) },
        ports: standingIn(registry, {
          customer: { mailer: sender([]), crm: sender([]) },
          customers: { audience: sender([]) },
        }),
      });
      const commands = app.commands as unknown as Record<string, (payload: unknown) => unknown>;
      await commands.registerCustomer?.({
        customerId: "c-1",
        email: "c-1@example.com",
        address: "1 Main St",
      });
      await app.runUntilIdle();
      heads = 0;
      await commands.syncCustomer?.({ customerId: "c-1" });
      const read = heads;
      await app.stop();
      return read;
    };
    const { customers } = registryWith({ told: [] }).readModels;
    const { recipients: _, ...shared } = customers as typeof customers & { recipients: object };
    const unshared = { ...shared, ports: { audience: sends(null) } };
    const withoutReadModelRecipients = (registry: Registry): Registry =>
      ({ ...registry, readModels: { customers: unshared } }) as Registry;
    const aggregateOnly = withoutReadModelRecipients(registryWith({ told: [] }));
    const none = withoutReadModelRecipients(registryWith({ told: [], mailer: null, crm: null }));
    // Each reads it twice more: before the state, to check that none of it was redacted since, and
    // after it, to check that the database was not restored.
    expect(await headsRead(registryWith({ told: [] }))).toBeGreaterThan(2);
    expect(await headsRead(aggregateOnly)).toBeGreaterThan(2);
    expect(await headsRead(none)).toBe(2);
  });

  it("presumes no recipient holds what existed when the database went back, the ledger holding what was disclosed", async () => {
    const { app, register, notified } = await start();
    await register("c-1");
    await app.restored();
    await app.forget("c-1");
    await app.runUntilIdle();
    // Told as the ledger recorded it, the one recipient the data reached and no other.
    expect(await notified("PersonalDataForgotten")).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact"],
        retained: [],
        presumed: false,
      },
    ]);
  });

  it("records what a process step hands a port from the event and the state it read", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      processes: Record<string, unknown>;
    };
    customer.processes.onboarding = {
      module: {
        config: ({ events }: { events: { customer: { CustomerRegistered: unknown } } }) => ({
          startedBy: [events.customer.CustomerRegistered],
          timeout: "30d",
        }),
      },
      handlers: {
        customer: {
          customerRegistered: {
            handler: async ({
              event,
              crm,
            }: {
              event: { payload: { address?: string | null } };
              crm: Sender;
            }) => {
              await crm.send({ to: event.payload.address ?? null });
            },
          },
        },
      },
    };
    const { app, register, synced, accesses } = await start({ told, registry });
    await register("c-1", "1 Main St");
    expect(synced).toEqual(["1 Main St"]);
    expect(
      accesses.filter((access) => access.operation === "disclosure").map(({ detail }) => detail),
    ).toContainEqual({
      recipient: "customer.crm.brevo",
      handler: "customer.onboarding",
      categories: ["contact", "invoices"],
    });
    await app.stop();
  });

  it("checks every call of a run again, so a second call after a forgetting is refused", async () => {
    const told: Notice[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let calls = 0;
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      policies: Record<string, { module: { handler: (args: never) => unknown } }>;
    };
    customer.policies.welcomeOnCustomerRegistered = {
      module: {
        handler: async ({
          event,
          mailer,
        }: {
          event: { payload: { email: string | null } };
          mailer: Sender;
        }) => {
          await mailer.send({ to: event.payload.email });
          calls += 1;
          if (calls === 1) {
            reach();
            await held;
          }
          await mailer.send({ to: event.payload.email });
        },
      },
    };
    const { app, commands, mailed } = await start({ told, registry });
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    const running = app.runUntilIdle();
    await reached;
    await app.forget("c-1");
    release();
    await running;
    await app.runUntilIdle();
    // The first call went before the forgetting, and told it; the second was refused, and the
    // run tried again on what is left.
    expect(mailed).toEqual(["c-1@example.com", null, null]);
    expect(told.map(({ type, person }) => [type, person])).toEqual([
      ["PersonalDataForgotten", "c-1"],
    ]);
  });

  it("decides a command again when what it read changed before its port was called", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    let app: Awaited<ReturnType<typeof start>>["app"] | undefined;
    let changes = 0;
    const customer = registry.aggregates.customer as unknown as {
      commands: Record<string, { module: Record<string, unknown> }>;
    };
    const sync = customer.commands.syncCustomer?.module ?? {};
    customer.commands.syncCustomer = {
      module: {
        ...sync,
        handler: async ({
          state,
          events,
          crm,
        }: {
          state: { address?: string | null };
          events: Events;
          crm: Sender;
        }) => {
          if (changes === 0) {
            changes += 1;
            await app?.restrict("c-1", { ground: "legal-claims", categories: ["invoices"] });
          }
          await crm.send({ to: state.address ?? null });
          return [events.customerSynced?.({})];
        },
      },
    };
    const started = await start({ told, registry });
    app = started.app;
    await started.register("c-1");
    await started.commands.syncCustomer?.({ customerId: "c-1" });
    expect(started.synced).toEqual([null]);
  });

  it("lets a policy or a process that names a basis disclose restricted data, recorded with it", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      policies: Record<string, { module: Record<string, unknown> }>;
      processes: Record<string, unknown>;
    };
    const sendAddress = async ({
      event,
      crm,
    }: {
      event: { payload: { address?: string | null } };
      crm: Sender;
    }) => {
      await crm.send({ to: event.payload.address ?? null });
    };
    customer.policies.welcomeOnCustomerRegistered = { module: { handler: async () => {} } };
    customer.policies.syncOnCustomerRegistered = {
      module: { restricted: "legal-claims", handler: sendAddress },
    };
    customer.processes.archive = {
      module: {
        config: ({ events }: { events: { customer: { CustomerRegistered: unknown } } }) => ({
          startedBy: [events.customer.CustomerRegistered],
          timeout: "30d",
        }),
        restricted: "legal-claims",
      },
      handlers: { customer: { customerRegistered: { handler: sendAddress } } },
    };
    const { app, commands, synced, accesses } = await start({ told, registry });
    await commands.registerCustomer?.({
      customerId: "c-1",
      email: "c-1@example.com",
      address: "1 Main St",
    });
    await app.restrict("c-1", { ground: "legal-claims" });
    await app.runUntilIdle();
    expect(synced).toEqual(["1 Main St", "1 Main St"]);
    expect(
      accesses
        .filter((access) => access.operation === "disclosure")
        .map(({ detail, restricted }) => [(detail as { handler: string }).handler, restricted]),
    ).toEqual([
      [
        "customer.syncOnCustomerRegistered",
        { basis: "legal-claims", persons: ["c-1"], personCount: 1 },
      ],
      ["customer.archive", { basis: "legal-claims", persons: ["c-1"], personCount: 1 }],
    ]);
  });

  it("refuses what a query hands a port while its read model has not caught up with a change of the person", async () => {
    const { app, queries, register, shared } = await start();
    await register("c-1");
    const [registered] = (await app.exportPersonalData("c-1")).events;
    await app.redact("c-1", {
      events: [{ ...(registered as object), fields: ["email"] }],
    } as never);
    await expect(queries.shareCustomer?.({ customerId: "c-1" })).rejects.toMatchObject({
      code: "CONCURRENCY_CONFLICT",
      streamId: "bounda:c-1",
    });
    expect(shared).toEqual([]);
    await app.runUntilIdle();
    await queries.shareCustomer?.({ customerId: "c-1" });
    expect(shared).toEqual([null]);
  });

  it("hands what a query reads while its read model rests behind a change of the person it does not handle", async () => {
    const { app, queries, register, shared } = await start();
    await register("c-1");
    await app.restrict("c-1", { ground: "unlawful-processing", categories: ["invoices"] });
    await queries.shareCustomer?.({ customerId: "c-1" });
    expect(shared).toEqual(["c-1@example.com"]);
  });

  it("reports every recipient in the app's status", async () => {
    const { app, register } = await start();
    await register("c-1");
    expect(
      readPart((await app.status()).recipients).map(({ port, persons }) => [port, persons]),
    ).toEqual([
      ["customer.crm", 0],
      ["customer.mailer", 1],
      ["customers.audience", 0],
    ]);
  });

  it("lists every recipient in the export, with the category's basis and the transfer's safeguard", async () => {
    const { app, register } = await start();
    await register("c-1");
    const { recipients } = await app.exportPersonalData("c-1");
    expect(recipients).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        name: "Brevo",
        laws: { gdpr: { kind: "third-party", transfer: null } },
        country: "FR",
        status: "declared",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: null,
        lastDisclosedAt: null,
        declared: true,
      },
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        name: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        status: "disclosed",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: START.toISOString(),
        lastDisclosedAt: START.toISOString(),
        declared: true,
      },
      {
        port: "customers.audience",
        implementation: "audience",
        name: "Audience",
        laws: { gdpr: { kind: "processor", transfer: null } },
        country: "DE",
        status: "declared",
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } } }],
        firstDisclosedAt: null,
        lastDisclosedAt: null,
        declared: true,
      },
    ]);
  });

  it("sums in the tenant export every person's recipients, where each is and the transfer's safeguard", async () => {
    const { app, register } = await start();
    await register("c-1");
    await register("c-2");
    await app.runUntilIdle();
    await app.freezeTenant("default");
    const parts: TenantExportPart[] = [];
    for await (const part of await app.exportTenant("default")) parts.push(part);
    const listed = parts.flatMap((part) => (part.kind === "recipient" ? [part.recipient] : []));
    expect(listed).toEqual(
      (await app.exportPersonalData("c-1")).recipients.map((recipient) => ({
        ...recipient,
        persons: 2,
      })),
    );
    expect(listed.filter(({ laws }) => laws.gdpr?.transfer !== null)).toEqual([
      expect.objectContaining({
        port: "customer.mailer",
        country: "US",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        status: "disclosed",
      }),
    ]);
    expect(parts.at(-1)).toMatchObject({ kind: "end", counts: { persons: 2, recipients: 3 } });
  });

  it("keeps every transfer a recipient received a person's data under, and lists each apart in recipientsOf, the export and the tenant export, and counts each once forgotten", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const scc = { ...BREVO, country: "US", safeguard: "standard-contractual-clauses" } as const;
    const first = await start({ told, adapter, registry: registryWith({ told, crm: scc }) });
    await first.register("c-1", "1 Main St");
    await first.commands.syncCustomer?.({ customerId: "c-1" });
    await first.app.stop();
    // The recipient comes under the decision on the Data Privacy Framework since.
    const later = new Date("2026-03-02T00:00:00.000Z");
    const adequate = {
      ...scc,
      safeguard: "data-privacy-framework",
    } as const;
    const second = await start({
      told,
      adapter,
      clock: createFixedClock(later),
      registry: registryWith({ told, crm: adequate }),
    });
    await second.commands.syncCustomer?.({ customerId: "c-1" });
    await second.commands.syncCustomer?.({ customerId: "c-1" });
    const identity = {
      port: "customer.crm",
      implementation: "brevo",
      name: "Brevo",
      country: "US",
    };
    const transfers = [
      {
        ...identity,
        laws: {
          gdpr: {
            kind: "third-party",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        status: "disclosed",
        categories: [
          { name: "contact", laws: { gdpr: { basis: "consent" } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: START.toISOString(),
        lastDisclosedAt: START.toISOString(),
        declared: true,
      },
      {
        ...identity,
        laws: {
          gdpr: {
            kind: "third-party",
            transfer: {
              safeguard: "data-privacy-framework",
              article: "45",
              regime: "US",
              partialAdequacy: US_DECISION,
            },
          },
        },
        status: "disclosed",
        categories: [
          { name: "contact", laws: { gdpr: { basis: "consent" } } },
          { name: "invoices", laws: { gdpr: { basis: "legal-obligation" } } },
        ],
        firstDisclosedAt: later.toISOString(),
        lastDisclosedAt: later.toISOString(),
        declared: true,
      },
    ];
    const ofCrm = (listed: readonly { readonly port: string; readonly status: string }[]) =>
      listed.filter(({ port, status }) => port === "customer.crm" && status === "disclosed");
    expect(ofCrm(await second.app.recipientsOf("c-1"))).toEqual(transfers);
    const exported = await second.app.exportPersonalData("c-1");
    expect(ofCrm(exported.recipients)).toEqual(transfers);
    await second.app.freezeTenant("default");
    const parts: TenantExportPart[] = [];
    for await (const part of await second.app.exportTenant("default")) parts.push(part);
    await second.app.unfreezeTenant("default");
    expect(
      ofCrm(parts.flatMap((part) => (part.kind === "recipient" ? [part.recipient] : []))),
    ).toEqual(transfers.map((transfer) => ({ ...transfer, persons: 1 })));
    await second.app.forget("c-1");
    await second.app.runUntilIdle();
    expect(told.filter(({ port }) => port === "customer.crm")).toHaveLength(1);
    const counted = (await forgottenIn(second.app)).filter(({ port }) => port === "customer.crm");
    expect(
      counted.map(({ laws, status, persons, categories }) => ({
        safeguard: laws.gdpr?.transfer?.safeguard,
        status,
        persons,
        categories,
      })),
    ).toEqual(
      ["data-privacy-framework", "standard-contractual-clauses"].map((safeguard) => ({
        safeguard,
        status: "disclosed",
        // The invoices the legal obligation keeps are still listed with it.
        persons: 0,
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } }, persons: 1 }],
      })),
    );
  });

  // What the tenant export says of the recipients forgotten persons were listed with.
  const forgottenIn = async (app: BoundaApp) => {
    await app.freezeTenant("default");
    const parts: TenantExportPart[] = [];
    for await (const part of await app.exportTenant("default")) parts.push(part);
    await app.unfreezeTenant("default");
    return parts.flatMap((part) =>
      part.kind === "forgottenRecipient" ? [part.forgottenRecipient] : [],
    );
  };

  const MAILER = {
    port: "customer.mailer",
    implementation: "mailchimp",
    name: "Mailchimp",
    laws: {
      gdpr: {
        kind: "processor",
        transfer: {
          safeguard: "standard-contractual-clauses",
          article: "46(2)(c)",
          regime: "US",
          partialAdequacy: null,
        },
      },
    },
    country: "US",
    declared: true,
  } as const;

  const CRM = {
    port: "customer.crm",
    implementation: "brevo",
    name: "Brevo",
    laws: { gdpr: { kind: "third-party", transfer: null } },
    country: "FR",
    declared: true,
  } as const;

  it("counts a person forgotten in part under the categories forgotten, and whole once nothing a recipient held of them is left", async () => {
    const { app, commands, register } = await start();
    await register("c-1", "1 Main St");
    await commands.syncCustomer?.({ customerId: "c-1" });
    await register("c-2");
    await app.forget("c-1", { categories: ["contact"] });
    await app.runUntilIdle();
    const contact = { name: "contact", laws: { gdpr: { basis: "consent" } }, persons: 1 };
    // The CRM still holds the invoices, which a legal obligation keeps past the whole forgetting.
    const partly = [
      { ...CRM, status: "disclosed", persons: 0, categories: [contact] },
      { ...MAILER, status: "disclosed", persons: 1, categories: [contact] },
    ];
    expect(await forgottenIn(app)).toEqual(partly);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await forgottenIn(app)).toEqual(partly);
    expect((await app.recipientsOf("c-1")).map(({ port, status }) => [port, status])).toEqual([
      ["customer.crm", "disclosed"],
    ]);
    await app.forget("c-2");
    await app.runUntilIdle();
    expect(await forgottenIn(app)).toEqual([
      partly[0],
      { ...MAILER, status: "disclosed", persons: 2, categories: [{ ...contact, persons: 2 }] },
    ]);
  });

  it("counts the recipients a retention took a person off, as a forgetting asked for does", async () => {
    const { app, clock, register } = await start();
    await register("c-1");
    clock.set(new Date(START.getTime() + 731 * 24 * 60 * 60_000));
    await app.runUntilIdle();
    expect(
      (await app.events.read({ limit: 100 }))
        .filter(({ type }) => type === "PersonalDataForgotten")
        .map(({ payload }) => (payload as { reason: string }).reason),
    ).toEqual(["retention"]);
    expect(await forgottenIn(app)).toEqual([
      {
        ...MAILER,
        status: "disclosed",
        persons: 1,
        categories: [{ name: "contact", laws: { gdpr: { basis: "consent" } }, persons: 1 }],
      },
    ]);
  });

  it("counts a recipient presumed to hold a forgotten person's data as presumed, under the identity it has as they are forgotten", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1");
    await before.app.stop();
    const after = await start({ told, adapter });
    await after.app.forget("c-1");
    await after.app.runUntilIdle();
    const contact = [{ name: "contact", laws: { gdpr: { basis: "consent" } }, persons: 1 }];
    expect(await forgottenIn(after.app)).toEqual([
      { ...CRM, status: "presumed", persons: 1, categories: contact },
      { ...MAILER, status: "presumed", persons: 1, categories: contact },
    ]);
    await after.app.stop();
  });

  it("records recipientsOf in the access log, and refuses an empty id", async () => {
    const { app, register, accesses } = await start();
    await register("c-1");
    await app.recipientsOf("c-1");
    expect(accesses.at(-1)).toMatchObject({
      operation: "recipientsOf",
      persons: ["c-1"],
      detail: { recipients: 3 },
      outcome: "ok",
    });
    await expect(app.recipientsOf("")).rejects.toThrow("recipientsOf needs the id of the person");
  });

  it("records a recipientsOf that fails with no count", async () => {
    const base = memory();
    const down = new Error("disclosures unavailable");
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          recipients: {
            ...storage.recipients,
            disclosures: async () => {
              throw down;
            },
          },
        };
      },
    };
    const { app, accesses } = await start({ adapter });
    await expect(app.recipientsOf("c-1")).rejects.toBe(down);
    expect(accesses.at(-1)).toMatchObject({
      operation: "recipientsOf",
      persons: ["c-1"],
      detail: null,
      outcome: "failed",
      errorName: "Error",
      errorCode: null,
    });
    await app.stop();
  });
});

describe("recipients and the forget ledger", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  const startWithLedger = async (
    storage: Adapter,
    ledger: Adapter,
    told: Notice[],
    logger: Logger = silentLogger,
  ) => {
    const app = await createApp({
      registry: registryWith({ told }),
      config: {
        storage,
        ports: {},
        runtime: { personalData: { forgetLedger: { store: ledger } } },
      } as never,
      clock: createFixedClock(START),
      ids: createSequentialIdGenerator({ prefix: `app-${stops.length}` }),
      logger,
    });
    stops.push(() => app.stop());
    return app;
  };

  it("has a disclosure in the ledger before the port is called", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const seen: (readonly ForgetLedgerEntry[])[] = [];
    const registry = registryWithDoubles(
      registryWith({ told: [] }),
      {
        customer: {
          mailer: {
            send: async () => {
              seen.push(await ledger.read({ limit: 10 }));
            },
          },
          crm: sender([]),
        },
        customers: { audience: sender([]) },
      },
      () => {},
    );
    const app = await createApp({
      registry,
      config: {
        storage,
        ports: {},
        runtime: { personalData: { forgetLedger: { store: ledgerAdapter } } },
      } as never,
      clock: createFixedClock(START),
      ids: createSequentialIdGenerator({ prefix: "ledgered" }),
    });
    stops.push(() => app.stop());
    const commands = app.commands as unknown as Record<
      string,
      (payload: unknown) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await app.runUntilIdle();
    expect(seen).toEqual([
      [
        expect.objectContaining({
          personId: "c-1",
          // The transfer it rests on now, kept as it is.
          disclosure: {
            port: "customer.mailer",
            implementation: "mailchimp",
            recipient: "Mailchimp",
            laws: {
              gdpr: {
                kind: "processor",
                transfer: {
                  safeguard: "standard-contractual-clauses",
                  article: "46(2)(c)",
                  regime: "US",
                  partialAdequacy: null,
                },
              },
            },
            country: "US",
            category: "contact",
          },
        }),
      ],
    ]);
  });

  it("keeps each disclosure in the ledger, and records again at start one the store lost", async () => {
    const storage = memory();
    const ledgerAdapter = memory();
    const told: Notice[] = [];
    const lost = new Date(START.getTime() - FORGET_LEDGER_GRACE_MS - 60_000).toISOString();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const entry: ForgetLedgerEntry = {
      personId: "c-9",
      categories: null,
      eventId: "lost-disclosure",
      forgottenAt: lost,
      reason: "requested",
      disclosure: {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "standard-contractual-clauses",
              article: "46(2)(c)",
              regime: "US",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        category: "contact",
      },
    };
    await ledger.append([entry]);
    const logged: unknown[] = [];
    const app = await startWithLedger(storage, ledgerAdapter, told, {
      ...silentLogger,
      info: (message, fields) => {
        logged.push([message, fields]);
      },
    });
    expect(logged).toContainEqual([
      "disclosure recorded again from the forget ledger",
      { personId: "c-9", port: "customer.mailer" },
    ]);
    expect(await app.forgetAgain([entry])).toEqual([]);
    expect(
      (await app.recipientsOf("c-9")).map(({ port, status, firstDisclosedAt }) => [
        port,
        status,
        firstDisclosedAt,
      ]),
    ).toEqual([["customer.mailer", "disclosed", lost]]);
    await app.forget("c-9");
    await app.runUntilIdle();
    expect(told.map(({ port, person }) => [port, person])).toEqual([["customer.mailer", "c-9"]]);
  });

  it("keeps a later transfer of a disclosure in the ledger under an entry of its own, and records it again beside the one the store holds when the store lost it", async () => {
    const ledgerAdapter = memory();
    const scc = { ...BREVO, country: "US", safeguard: "standard-contractual-clauses" } as const;
    const adequate = {
      ...scc,
      safeguard: "data-privacy-framework",
    } as const;
    const startOn = async (storage: Adapter, crm: Declared, now: Date): Promise<BoundaApp> => {
      const app = await createApp({
        registry: registryWithDoubles(
          registryWith({ told: [], crm }),
          {
            customer: { mailer: sender([]), crm: sender([]) },
            customers: { audience: sender([]) },
          },
          () => {},
        ),
        config: {
          storage,
          ports: {},
          runtime: { personalData: { forgetLedger: { store: ledgerAdapter } } },
        } as never,
        clock: createFixedClock(now),
        ids: createSequentialIdGenerator({ prefix: `transfers-${now.getTime()}` }),
      });
      stops.push(() => app.stop());
      return app;
    };
    const commands = (app: BoundaApp) =>
      app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>;
    const storage = memory();
    const first = await startOn(storage, scc, START);
    await commands(first).registerCustomer?.({
      customerId: "c-1",
      email: "c-1@example.com",
      address: "1 Main St",
    });
    await commands(first).syncCustomer?.({ customerId: "c-1" });
    await first.runUntilIdle();
    await first.stop();
    const later = new Date("2026-03-02T00:00:00.000Z");
    const second = await startOn(storage, adequate, later);
    await commands(second).syncCustomer?.({ customerId: "c-1" });
    await second.stop();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const entries = (await ledger.read({ limit: 100 })).filter(
      ({ disclosure }) => disclosure?.port === "customer.crm",
    );
    // One entry for each category under each transfer, each under an id of its own.
    expect(
      entries
        .map(({ forgottenAt, disclosure }) => [
          forgottenAt,
          disclosure?.laws.gdpr?.transfer?.safeguard,
          disclosure?.category,
        ])
        .sort(),
    ).toEqual([
      [START.toISOString(), "standard-contractual-clauses", "contact"],
      [START.toISOString(), "standard-contractual-clauses", "invoices"],
      [later.toISOString(), "data-privacy-framework", "contact"],
      [later.toISOString(), "data-privacy-framework", "invoices"],
    ]);
    expect(new Set(entries.map(({ eventId }) => eventId)).size).toBe(4);
    // A copy that kept the first transfer and lost the later one.
    const copy = memory();
    const restored = await copy.createStorage();
    await restored.transact((transaction) =>
      transaction.recipients.disclose(
        entries
          .filter(({ forgottenAt }) => forgottenAt === START.toISOString())
          .map(({ disclosure }) => ({ person: "c-1", ...(disclosure as LedgerDisclosure) })),
        START.toISOString(),
      ),
    );
    await restored.close();
    const third = await startOn(copy, adequate, new Date("2026-03-03T00:00:00.000Z"));
    expect(
      (await third.recipientsOf("c-1"))
        .filter(({ port }) => port === "customer.crm")
        .map(({ status, laws, firstDisclosedAt }) => [
          status,
          laws.gdpr?.transfer?.safeguard,
          firstDisclosedAt,
        ]),
    ).toEqual([
      ["disclosed", "standard-contractual-clauses", START.toISOString()],
      ["disclosed", "data-privacy-framework", later.toISOString()],
    ]);
  });

  it("starts on a ledger that keeps a transfer on adequacy with its scope, as a declaration wrote it before, and lists it so", async () => {
    const ledgerAdapter = memory();
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const adequacy = { safeguard: "adequacy", article: "45", regime: "US" } as const;
    const scoped = { scope: "data-privacy-framework", ...US_DECISION };
    await ledger.append([
      {
        personId: "c-9",
        categories: null,
        eventId: "disclosed-before",
        forgottenAt: new Date(START.getTime() - FORGET_LEDGER_GRACE_MS - 60_000).toISOString(),
        reason: "requested",
        disclosure: {
          port: "customer.mailer",
          implementation: "mailchimp",
          recipient: "Mailchimp",
          laws: { gdpr: { kind: "processor", transfer: { ...adequacy, partialAdequacy: scoped } } },
          country: "US",
          category: "contact",
        },
      },
    ]);
    const app = await startWithLedger(memory(), ledgerAdapter, []);
    expect(
      (await app.recipientsOf("c-9")).map(({ status, laws }) => [status, laws.gdpr?.transfer]),
    ).toMatchObject([["disclosed", { ...adequacy, partialAdequacy: US_DECISION }]]);
  });

  it("presumes nothing after a restore when the ledger keeps every disclosure", async () => {
    const app = await startWithLedger(memory(), memory(), []);
    const commands = app.commands as unknown as Record<
      string,
      (payload: unknown) => Promise<unknown>
    >;
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await app.runUntilIdle();
    await app.restored();
    expect((await app.recipientsOf("c-1")).map(({ status }) => status)).not.toContain("presumed");
  });
});

describe("a forgotten tenant's recipients and its forget ledger", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
  });

  const env = {
    BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  };

  interface KeyedArgs {
    readonly storage: Adapter;
    readonly ledger: Adapter | ReturnType<typeof defineForgetLedger> | null;
    readonly tenantKeys: ReturnType<typeof createMemoryTenantKeyStore>;
    readonly told: Notice[];
    readonly failing?: Set<string>;
    readonly logger?: Logger;
  }

  // An app with keys of its own, as one that runs for good, whose ports are doubles.
  const keyed = async ({
    storage,
    ledger,
    tenantKeys,
    told,
    failing = new Set(),
    logger = silentLogger,
  }: KeyedArgs): Promise<BoundaApp> => {
    const app = await createApp({
      registry: registryWithDoubles(
        registryWith({ told, failing }),
        {
          customer: { mailer: sender([]), crm: sender([]) },
          customers: { audience: sender([]) },
        },
        () => undefined,
      ),
      config: {
        storage,
        ports: {},
        runtime: {
          personalData: {
            keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
            tenantKeys: defineTenantKeyStore(() => tenantKeys),
            ...(ledger === null ? {} : { forgetLedger: { store: ledger } }),
          },
        },
      } as never,
      env,
      clock: createFixedClock(START),
      ids: createSequentialIdGenerator({ prefix: `keyed-${stops.length}` }),
      logger,
    });
    stops.push(() => app.stop());
    return app;
  };

  const registerOn = async (app: BoundaApp, customerId: string): Promise<void> => {
    await (
      app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
    ).registerCustomer?.({ customerId, email: `${customerId}@example.com` });
    await app.runUntilIdle();
  };

  interface RestoredArgs {
    readonly ledger: (ledger: Adapter) => KeyedArgs["ledger"];
    readonly logger?: Logger;
    /**
     * Runs once the copy is back, before the app starts again on it.
     */
    readonly onRestored?: () => void;
  }

  // A tenant forgotten after a disclosure made since the copy its database is then restored from
  // was taken, and the app started again on that copy.
  const restoredAfterForgetting = async ({ ledger, logger, onRestored }: RestoredArgs) => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-forgotten-recipients-"));
    const file = join(directory, "store.db");
    const copy = join(directory, "copy.db");
    const tenantKeys = createMemoryTenantKeyStore();
    const ledgerAdapter = memory();
    const told: Notice[] = [];
    const first = createNodeSqliteAdapter(file);
    const before = await keyed({
      storage: first.adapter,
      ledger: ledger(ledgerAdapter),
      tenantKeys,
      told,
    });
    await registerOn(before, "c-0");
    first.db.exec(`VACUUM INTO '${copy}'`);
    await registerOn(before, "c-1");
    told.length = 0;
    await before.forgetTenant("default", { despiteLegalObligations: true });
    // Stopped before its notices went out.
    await before.stop();
    first.db.close();
    copyFileSync(copy, file);
    onRestored?.();
    const after = await keyed({
      storage: createNodeSqliteAdapter(file).adapter,
      ledger: ledger(ledgerAdapter),
      tenantKeys,
      told,
      ...(logger === undefined ? {} : { logger }),
    });
    await after.runUntilIdle();
    return {
      after,
      told,
      ledger: await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT }),
    };
  };

  const presumedAll = [
    {
      port: "customer.crm",
      type: "TenantForgotten",
      person: "default",
      categories: ["contact", "invoices"],
      presumed: true,
      idempotencyKey: expect.any(String),
      persons: [],
    },
    {
      port: "customer.mailer",
      type: "TenantForgotten",
      person: "default",
      categories: ["contact"],
      presumed: true,
      idempotencyKey: expect.any(String),
      persons: ["c-0"],
    },
    {
      port: "customers.audience",
      type: "TenantForgotten",
      person: "default",
      categories: ["contact"],
      presumed: true,
      idempotencyKey: expect.any(String),
      persons: [],
    },
  ];

  it("tells the recipients a copy restored after the forgetting lost, from the ledger, then clears it", async () => {
    const { after, told, ledger } = await restoredAfterForgetting({ ledger: (store) => store });
    expect(told).toEqual([
      {
        port: "customer.mailer",
        type: "TenantForgotten",
        person: "default",
        categories: ["contact"],
        presumed: false,
        idempotencyKey: expect.any(String),
        persons: ["c-0", "c-1"],
      },
    ]);
    // Every recipient told: no copy restored from now on needs the ledger's disclosures.
    expect(await ledger.read({ limit: 10 })).toEqual([]);
    expect(await ledger.readMark(RESTORE_MARK)).toEqual([]);
    // Nor does a forgotten tenant's start or stop raise a mark the clear would have to remove.
    await after.stop();
    expect(await ledger.readMark(RESTORE_MARK)).toEqual([]);
  });

  it("presumes every declared recipient holds the tenant's data when the ledger cannot be read", async () => {
    const errors: unknown[] = [];
    let down = false;
    const { told, ledger } = await restoredAfterForgetting({
      ledger: (store) =>
        defineForgetLedger(async ({ tenant }) => {
          const inner = await store.createForgetLedger({ tenant });
          const read: ForgetLedger["read"] = (args) =>
            down ? Promise.reject(new Error("ledger down")) : inner.read(args);
          const readLanded: ForgetLedger["readLanded"] = (args) =>
            down
              ? Promise.reject(new Error("ledger down"))
              : (inner.readLanded as NonNullable<ForgetLedger["readLanded"]>).call(inner, args);
          return { ...inner, read, readLanded };
        }),
      onRestored: () => {
        down = true;
      },
      logger: {
        ...silentLogger,
        error: (message, fields) => {
          errors.push([message, fields]);
        },
      },
    });
    expect(told).toEqual(presumedAll);
    expect(errors).toContainEqual([
      "the forget ledger could not be read for the disclosures the database lost: every declared recipient is presumed to hold the tenant's data",
      { tenant: "default", errorName: "Error" },
    ]);
    expect(await ledger.read({ limit: 10 })).toEqual([]);
  });

  it("reads the disclosures a copy lost by where they landed, presuming every declared recipient while that read fails", async () => {
    let down = false;
    const { told } = await restoredAfterForgetting({
      ledger: (store) =>
        defineForgetLedger(async ({ tenant }) => {
          const inner = await store.createForgetLedger({ tenant });
          // Read by time as before, by landing not at all once restored.
          const readLanded: ForgetLedger["readLanded"] = (args) =>
            down
              ? Promise.reject(new Error("ledger down"))
              : (inner.readLanded as NonNullable<ForgetLedger["readLanded"]>).call(inner, args);
          return { ...inner, readLanded };
        }),
      onRestored: () => {
        down = true;
      },
    });
    expect(told).toEqual(presumedAll);
  });

  it("never settles a copy without a ledger, which could only presume every declared recipient: the app does not start", async () => {
    await expect(restoredAfterForgetting({ ledger: () => null })).rejects.toThrow(
      "so runtime.personalData.forgetLedger is required",
    );
  });

  it("tells, on a forgetting settled again after it was cut short, the recipients the ledger holds disclosures to", async () => {
    const told: Notice[] = [];
    const inner = memory();
    let failing = false;
    const flaky: Adapter = {
      ...inner,
      createStorage: async () => {
        const storage = await inner.createStorage();
        // What settles the forgetting writes through.
        const forgotten = storage.forgotten();
        const transact: Storage["transact"] = (work) => {
          if (!failing) return forgotten.transact(work);
          failing = false;
          return Promise.reject(new Error("the database went away"));
        };
        return { ...storage, forgotten: () => ({ ...forgotten, transact }) };
      },
    };
    const { app, register } = await start({ told, adapter: flaky });
    await register("c-0");
    told.length = 0;
    failing = true;
    await expect(app.forgetTenant("default", { despiteLegalObligations: true })).rejects.toThrow(
      "the database went away",
    );
    // The database settled again may be a copy that lost disclosures: the ledger holds them.
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    // The one the data reached, as disclosed, and no other presumed.
    expect(told).toEqual([
      {
        port: "customer.mailer",
        type: "TenantForgotten",
        person: "default",
        categories: ["contact"],
        presumed: false,
        idempotencyKey: expect.any(String),
        persons: ["c-0"],
      },
    ]);
  });

  it("keeps the ledger, pruned past keepFor, until every recipient is told, and clears it then", async () => {
    const told: Notice[] = [];
    const failing = new Set<string>();
    const ledgerAdapter = memory();
    const registry = registryWith({ told, failing });
    const { app } = await createTestApp({
      registry,
      now: START,
      config: {
        runtime: { personalData: { forgetLedger: { store: ledgerAdapter, keepFor: "1d" } } },
      },
      ports: standingIn(registry, {
        customer: { mailer: sender([]), crm: sender([]) },
        customers: { audience: sender([]) },
      }),
    });
    stops.push(() => app.stop());
    await registerOn(app, "c-1");
    failing.add("customer.mailer");
    const ledger = await ledgerAdapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    const old: ForgetLedgerEntry = {
      personId: "c-old",
      categories: null,
      eventId: "old-forgetting",
      forgottenAt: new Date(START.getTime() - 2 * 86_400_000).toISOString(),
      reason: "requested",
    };
    // Before the forgetting, whose fence refuses any entry after it.
    await ledger.append([old]);
    await app.forgetTenant("default", { despiteLegalObligations: true });
    await app.runUntilIdle();
    const [letter] = await app.deadLetters.list({ kind: "recipient" });
    expect(letter).toMatchObject({
      handler: "customer.mailer.mailchimp",
      eventType: "TenantForgotten",
    });
    // A copy restored now would still need the disclosure to tell the mailer; the old entry is
    // past keepFor.
    expect((await ledger.read({ limit: 10 })).map(({ personId }) => personId)).toEqual(["c-1"]);
    expect((await app.status()).forgottenTenant).toEqual({
      recipientsTold: false,
      forgetLedgerCleared: false,
      fileKeysDestroyed: true,
    });
    failing.clear();
    await app.deadLetters.retry(letter?.id ?? "");
    await app.runUntilIdle();
    expect(told.map(({ port, type }) => [port, type])).toContainEqual([
      "customer.mailer",
      "TenantForgotten",
    ]);
    expect(await ledger.read({ limit: 10 })).toEqual([]);
    expect((await app.status()).forgottenTenant).toEqual({
      recipientsTold: true,
      forgetLedgerCleared: true,
      fileKeysDestroyed: true,
    });
  });
});

describe("recipient declarations", () => {
  // The registry with the mailer's port module or its implementation another.
  const registryOf = ({
    port = recipientModule("customer.mailer", MAILCHIMP, [], new Set()),
    implementation = { default: {}, recipient: recipientOf(MAILCHIMP) },
  }: {
    readonly port?: object;
    readonly implementation?: object;
  }): Registry => {
    const registry = registryWith({ told: [] });
    const customer = registry.aggregates.customer as unknown as {
      recipients: Record<string, unknown>;
      ports: Record<string, unknown>;
    };
    customer.recipients.mailer = port;
    customer.ports.mailer = { mailchimp: implementation };
    return registry;
  };
  const failing = async (
    parts: Parameters<typeof registryOf>[0],
    message: string,
  ): Promise<void> => {
    await expect(createTestApp({ registry: registryOf(parts) })).rejects.toThrow(
      new ConfigurationError(message),
    );
  };
  const module = (sendsPersonalData: unknown, drop?: string) => {
    const full = recipientModule("customer.mailer", MAILCHIMP, [], new Set());
    const { [drop ?? "-"]: _, ...rest } = { ...full, sendsPersonalData } as Record<string, unknown>;
    return { port: rest };
  };
  const through = (recipient: unknown) => ({ implementation: { default: {}, recipient } });
  const MAILCHIMP_RECIPIENT = recipientOf(MAILCHIMP);
  const BREVO_RECIPIENT = recipientOf(BREVO);

  it("refuses a recipient without a name, a kind or a country, and a port without its categories", async () => {
    await failing(
      through({ ...MAILCHIMP_RECIPIENT, name: " " }),
      'Port customer.mailer, implementation "mailchimp": recipient.name must name who receives the data',
    );
    await failing(
      through({ ...MAILCHIMP_RECIPIENT, kind: "partner" }),
      'Port customer.mailer, implementation "mailchimp": recipient.kind "partner" is none of "processor", "joint-controller", "third-party"',
    );
    await failing(
      through({ ...MAILCHIMP_RECIPIENT, country: "XX" }),
      'Port customer.mailer, implementation "mailchimp": recipient.country "XX" is not an ISO 3166-1 alpha-2 code',
    );
    await failing(
      module({ categories: [] }),
      "Port customer.mailer: sendsPersonalData.categories must list the categories of personal data the port sends",
    );
    await failing(
      module({ categories: ["profile"] }),
      'Port customer.mailer: sendsPersonalData.categories names "profile", which the app does not have',
    );
    await failing(
      module({ categories: ["contact", "contact"] }),
      "Port customer.mailer: sendsPersonalData.categories names a category twice",
    );
    await failing(
      through("Mailchimp"),
      'Port customer.mailer, implementation "mailchimp": recipient must be an object, { name, kind, country }, or null',
    );
  });

  const OTHERS =
    '"standard-contractual-clauses", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"';

  it("refuses a safeguard in the EEA, and in a country an adequacy decision covers whole", async () => {
    await failing(
      through({ ...BREVO_RECIPIENT, safeguard: "standard-contractual-clauses" }),
      'Port customer.mailer, implementation "mailchimp": recipient.country FR is in the European Economic Area, so it takes no safeguard: remove it',
    );
    await failing(
      through({ ...BREVO_RECIPIENT, country: "RE", safeguard: "adequacy" }),
      'Port customer.mailer, implementation "mailchimp": recipient.country RE is in the European Economic Area, so it takes no safeguard: remove it',
    );
    for (const safeguard of ["adequacy", "standard-contractual-clauses"]) {
      await failing(
        through({ ...MAILCHIMP_RECIPIENT, country: "CH", safeguard }),
        'Port customer.mailer, implementation "mailchimp": an adequacy decision of the European Commission covers recipient.country CH whole, so it takes no safeguard: remove it',
      );
    }
  });

  it("asks a transfer no adequacy decision covers for a safeguard of articles 46 to 49", async () => {
    const { safeguard: _, ...unsafe } = MAILCHIMP_RECIPIENT as Readonly<Record<string, unknown>>;
    const IN =
      'Port customer.mailer, implementation "mailchimp": recipient.country IN is outside the European Economic Area and no adequacy decision of the European Commission covers it';
    await failing(
      through({ ...unsafe, country: "IN" }),
      `${IN}: declare the safeguard the transfer rests on, one of ${OTHERS}`,
    );
    for (const safeguard of ["adequacy", "data-privacy-framework"]) {
      await failing(
        through({ ...MAILCHIMP_RECIPIENT, country: "IN", safeguard }),
        `${IN}, and recipient.safeguard is "${safeguard}": declare the safeguard the transfer rests on, one of ${OTHERS}`,
      );
    }
  });

  it("asks a transfer to a country of a partial decision for the decision's safeguard, or another", async () => {
    const { safeguard: _, ...unsafe } = MAILCHIMP_RECIPIENT as Readonly<Record<string, unknown>>;
    for (const [country, { safeguard, decision, covers, condition }] of Object.entries(
      PARTIAL_ADEQUACY,
    )) {
      const has = `Port customer.mailer, implementation "mailchimp": recipient.country ${country} has an adequacy decision, ${decision}, for ${covers} alone`;
      const declare = `: once you verified the recipient is ${condition}, declare safeguard: "${safeguard}", or the one the transfer rests on otherwise: one of ${OTHERS}`;
      await failing(through({ ...unsafe, country }), `${has}${declare}`);
      const another = country === "CA" ? "data-privacy-framework" : "pipeda";
      for (const written of ["adequacy", another]) {
        await failing(
          through({ ...unsafe, country, safeguard: written }),
          `${has}, and recipient.safeguard is "${written}"${declare}`,
        );
      }
    }
  });

  it("starts with every safeguard its country takes, and tells what the transfer rests on", async () => {
    const { safeguard: _, ...unsafe } = MAILCHIMP_RECIPIENT as Readonly<Record<string, unknown>>;
    const transferOf = async (recipient: unknown) => {
      const { app } = await createTestApp({
        registry: registryOf(through(recipient)),
        ports: { customer: { mailer: "mailchimp" } } as never,
      });
      const statuses = (await app.status()).recipients as readonly RecipientStatus[];
      return statuses.find(({ port }) => port === "customer.mailer")?.declared?.recipient?.laws.gdpr
        .transfer;
    };
    expect(await transferOf({ ...unsafe, country: "CH" })).toEqual({
      safeguard: "adequacy",
      article: "45",
      regime: "CH",
      partialAdequacy: null,
    });
    for (const [country, { safeguard, ...told }] of Object.entries(PARTIAL_ADEQUACY)) {
      expect(await transferOf({ ...unsafe, country, safeguard })).toEqual({
        safeguard,
        article: "45",
        regime: country,
        partialAdequacy: told,
      });
      expect(await transferOf({ ...unsafe, country, safeguard: "derogation" })).toEqual({
        safeguard: "derogation",
        article: "49",
        regime: country,
        partialAdequacy: null,
      });
    }
  });

  it("refuses a recipient without one of its handlers, or with a malformed former key", async () => {
    await failing(
      module({ categories: ["contact"] }, "onProcessingRestrictionLiftAnnounced"),
      "Port customer.mailer: it sends personal data, so it exports onProcessingRestrictionLiftAnnounced, which tells its recipient of ProcessingRestrictionLiftAnnounced",
    );
    await failing(
      module({ categories: ["contact"], formerly: ["mailer"] }),
      'Port customer.mailer: sendsPersonalData.formerly must list keys such as "customer.mailer", the port\'s before a rename',
    );
    await failing(
      module({ categories: ["contact"], formerly: ["customer.crm"] }),
      "Port customer.mailer: sendsPersonalData.formerly names customer.crm, which is a port of the app",
    );
    await failing(
      module({ categories: ["contact"], formerly: ["customer.mailer"] }),
      "Port customer.mailer: sendsPersonalData.formerly names customer.mailer, which is a port of the app",
    );
  });

  it("refuses a recipient declared on a port without an implementation", async () => {
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      recipients: Record<string, unknown>;
    };
    customer.recipients.ghost = recipientModule("customer.ghost", MAILCHIMP, told, new Set());
    await expect(createTestApp({ registry })).rejects.toThrow(
      "Port customer.ghost: it sends personal data and has no implementation in infrastructure/ghost/",
    );
  });

  it("warns at start of a recipient that holds data of persons and whose port is gone", async () => {
    const adapter = memory();
    const told: Notice[] = [];
    const first = await start({ told, adapter });
    await first.register("c-1");
    // The audience, still declared, holds c-1's data too and is not warned of.
    await first.queries.shareCustomer?.({ customerId: "c-1" });
    await first.app.stop();
    const warnings: [string, unknown][] = [];
    const logger: Logger = {
      ...silentLogger,
      warn: (message, fields) => {
        warnings.push([message, fields]);
      },
    };
    const { app } = await createTestApp({
      registry: registryWith({ told, mailer: null }),
      adapter,
      logger,
    });
    await app.stop();
    expect(
      warnings.filter(
        ([message]) =>
          message ===
          "a recipient holds personal data and the app has not the implementation it went through: what it is told of goes to dead letters",
      ),
    ).toEqual([
      [
        "a recipient holds personal data and the app has not the implementation it went through: what it is told of goes to dead letters",
        { recipient: "customer.mailer.mailchimp", persons: 1 },
      ],
    ]);
  });
});

describe("the recipients a start on a frozen tenant declares, across instances", () => {
  // A memory adapter whose tenant key store puts through `put`, given the store beneath.
  const intercepted = (
    put: (args: {
      readonly tenant: string;
      readonly record: TenantKeyRecord;
      readonly expected: number | null;
      readonly store: TenantKeyStore;
    }) => Promise<boolean>,
  ) => {
    const adapter = memory();
    const store = createMemoryTenantKeyStore();
    const keys: TenantKeyStore = {
      ...store,
      put: (tenant, record, expected) => put({ tenant, record, expected, store }),
    };
    return {
      adapter: {
        ...adapter,
        ephemeralKeys: { ...adapter.ephemeralKeys, tenantKeys: defineTenantKeyStore(() => keys) },
      } as Adapter,
      store,
    };
  };
  const passThrough = ({
    tenant,
    record,
    expected,
    store,
  }: Parameters<Parameters<typeof intercepted>[0]>[0]) => store.put(tenant, record, expected);

  const EARLIER: PendingRecipientDeclaration = {
    id: "earlier",
    renames: [],
    ports: [{ port: "customer.crm", implementation: "brevo", categories: ["contact"] }],
    position: 1,
    at: START.toISOString(),
  };

  const withPending = async (
    store: TenantKeyStore,
    held: readonly PendingRecipientDeclaration[],
  ) => {
    const { revision, ...record } = (await store.get("default")) as VersionedTenantKeyRecord;
    await store.put("default", { ...record, pendingRecipients: held }, revision);
  };

  const holding = async (adapter: Adapter, id: string) =>
    (await adapter.createStorage()).inboxLedger.tryClaim({
      handler: RECIPIENT_DECLARATION_HANDLER,
      eventId: id,
      now: START,
      leaseMs: DECLARATION_LEASE_MS,
    });

  // What `work` resolves to, `clock` moved on while it waits.
  const waited = async <T>(clock: ReturnType<typeof createFixedClock>, work: Promise<T>) => {
    let done = false;
    const settled = work.finally(() => {
      done = true;
    });
    while (!done) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      clock.advance(DECLARATION_RETRY_MS);
    }
    return settled;
  };

  const crmCategories = async (adapter: Adapter) =>
    (await (await adapter.createStorage()).recipients.declared()).find(
      ({ port }) => port === "customer.crm",
    )?.categories;

  it("declares nothing at a start that finds the tenant forgotten meanwhile, and fails one whose record it cannot write", async () => {
    let mode: "forget" | "fail" | "pass" = "pass";
    const { adapter, store } = intercepted(async (args) => {
      if (args.record.pendingRecipients === undefined || mode === "pass") return passThrough(args);
      if (mode === "fail") throw new Error("the key store is down");
      const current = (await args.store.get(args.tenant)) as VersionedTenantKeyRecord;
      const { revision, ...record } = current;
      await args.store.put(
        args.tenant,
        { ...record, keys: [], forgotten: { at: START.toISOString(), eventId: "e-1" } },
        revision,
      );
      return false;
    });
    const told: Notice[] = [];
    const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await earlier.register("c-1");
    await earlier.app.freezeTenant("default");
    mode = "fail";
    await expect(start({ told, adapter })).rejects.toThrow("the key store is down");
    mode = "forget";
    const later = await start({ told, adapter });
    expect((await store.get("default"))?.pendingRecipients).toBeUndefined();
    expect((await store.get("default"))?.forgotten).not.toBeNull();
    await later.app.stop();
  });

  it("writes them, older ones first, at a frozen start that finds the tenant thawed meanwhile, waiting for one another instance holds", async () => {
    let thawing = false;
    const { adapter, store } = intercepted(async (args) => {
      const put = await passThrough(args);
      if (thawing && args.record.pendingRecipients !== undefined) {
        thawing = false;
        await (await adapter.createStorage()).fence.set({ state: "open" });
        // Another instance claims the earlier declaration as the thaw lets it.
        await holding(adapter, EARLIER.id);
      }
      return put;
    });
    const told: Notice[] = [];
    const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await earlier.register("c-1");
    await earlier.app.freezeTenant("default");
    await withPending(store, [EARLIER]);
    thawing = true;
    const clock = createFixedClock(START);
    const later = await waited(clock, start({ told, adapter, clock }));
    expect((await store.get("default"))?.pendingRecipients).toBeUndefined();
    expect(await crmCategories(adapter)).toEqual(["contact", "invoices"]);
    await later.app.stop();
  });

  it("waits at a start on a thawed tenant for one another instance holds, then writes its own last", async () => {
    const { adapter, store } = intercepted(passThrough);
    const told: Notice[] = [];
    const earlier = await start({ told, adapter, registry: registryWith({ told, crm: null }) });
    await earlier.register("c-1");
    await withPending(store, [EARLIER]);
    await holding(adapter, EARLIER.id);
    const clock = createFixedClock(START);
    const later = await waited(clock, start({ told, adapter, clock }));
    expect((await store.get("default"))?.pendingRecipients).toBeUndefined();
    expect(await crmCategories(adapter)).toEqual(["contact", "invoices"]);
    await later.app.stop();
  });

  it.each(["unfreezeTenant", "forgetTenant"] as const)(
    "waits in %s for one another instance holds, and leaves none in the record",
    async (operation) => {
      const { adapter, store } = intercepted(passThrough);
      const told: Notice[] = [];
      const clock = createFixedClock(START);
      const earlier = await start({
        told,
        adapter,
        clock,
        registry: registryWith({ told, crm: null }),
      });
      await earlier.register("c-1");
      // Claimed by an instance that stopped before the freeze came.
      await withPending(store, [EARLIER]);
      await holding(adapter, EARLIER.id);
      await earlier.app.freezeTenant("default");
      await waited<unknown>(
        clock,
        operation === "unfreezeTenant"
          ? earlier.app.unfreezeTenant("default")
          : earlier.app.forgetTenant("default", { despiteLegalObligations: true }),
      );
      expect((await store.get("default"))?.pendingRecipients).toBeUndefined();
      expect(await crmCategories(adapter)).toEqual(["contact"]);
    },
  );

  it("reports the recipients in the status as the record held them last when it does not answer", async () => {
    let down = false;
    const { adapter, store } = intercepted(passThrough);
    const told: Notice[] = [];
    const earlier = await start({
      told,
      adapter,
      registry: registryWith({ told, crm: null }),
    });
    await earlier.register("c-1");
    await earlier.app.freezeTenant("default");
    await start({ told, adapter });
    const get = store.get;
    store.get = async (tenant) => {
      if (down) throw new Error("the key store is down");
      return get(tenant);
    };
    const ports = async () =>
      readPart((await earlier.app.status()).recipients).map(({ port }) => port);
    const read = await ports();
    expect(read).toContain("customer.crm");
    down = true;
    expect(await ports()).toEqual(read);
  });

  it("writes them on a pass of any instance once it reads them, leaves one another instance holds to a later pass, and logs one it cannot write", async () => {
    let failing = false;
    const { adapter, store } = intercepted(async (args) => {
      if (failing) throw new Error("the key store is down");
      return passThrough(args);
    });
    const told: Notice[] = [];
    const errors: string[] = [];
    const clock = createFixedClock(START);
    const earlier = await start({
      told,
      adapter,
      clock,
      registry: registryWith({ told, crm: null }),
      logger: {
        ...silentLogger,
        error: (message, fields) => {
          errors.push(`${message}: ${JSON.stringify(fields)}`);
        },
      },
    });
    await earlier.register("c-1");
    await withPending(store, [EARLIER]);
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    await earlier.app.runUntilIdle();
    expect((await store.get("default"))?.pendingRecipients).toBeUndefined();
    expect(await crmCategories(adapter)).toEqual(["contact"]);

    const LATER = {
      ...EARLIER,
      id: "later",
      ports: [{ port: "customer.crm", implementation: "brevo", categories: ["invoices"] }],
    };
    await withPending(store, [LATER]);
    await holding(adapter, LATER.id);
    clock.advance(TENANT_CHECK_INTERVAL_MS);
    await earlier.app.runUntilIdle();
    expect((await store.get("default"))?.pendingRecipients).toEqual([LATER]);
    expect(errors).toEqual([]);

    clock.advance(DECLARATION_LEASE_MS + TENANT_CHECK_INTERVAL_MS);
    failing = true;
    await earlier.app.runUntilIdle();
    expect(errors).toEqual([
      'the declarations of recipients the freeze held could not be written yet: {"errorName":"Error"}',
    ]);
    expect(await crmCategories(adapter)).toEqual(["contact", "invoices"]);
  });
});

describe("a disclosure that races the tenant's forgetting on another instance", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
  });

  // Where in the disclosure the other instance forgets the tenant: before the forget ledger takes
  // it, after the ledger took it and before the store records it, or once both did, as the port
  // is called.
  const MOMENTS = ["before its ledger entry", "before its store record", "at its port"] as const;

  it.each(MOMENTS)(
    "either lands first and its recipient is told, or never reaches its port: forgotten %s",
    async (moment) => {
      const adapter = memory();
      const ledgers = memory();
      const told: Notice[] = [];
      const mailed: (string | null)[] = [];
      let forgetting: (() => Promise<unknown>) | null = null;
      // Forgets the tenant once, at the moment the test names.
      const at = async (here: (typeof MOMENTS)[number]): Promise<void> => {
        if (here !== moment || forgetting === null) return;
        const forget = forgetting;
        forgetting = null;
        await forget();
      };
      const forgetLedger = defineForgetLedger(async ({ tenant }) => {
        const ledger = await ledgers.createForgetLedger({ tenant });
        return {
          ...ledger,
          append: async (entries: readonly ForgetLedgerEntry[]) => {
            const disclosing = entries.some((entry) => entry.disclosure !== undefined);
            if (disclosing) await at("before its ledger entry");
            await ledger.append(entries);
            if (disclosing) await at("before its store record");
          },
        };
      });
      const registry = registryWithDoubles(
        registryWith({ told }),
        {
          customer: {
            mailer: {
              send: async ({ to }) => {
                await at("at its port");
                mailed.push(to);
              },
            },
            crm: sender([]),
          },
          customers: { audience: sender([]) },
        },
        () => undefined,
      );
      // Instances of one app on one store, each with ids of its own, running only when asked.
      const instance = async (prefix: string): Promise<BoundaApp> => {
        const app = await createApp({
          registry,
          config: {
            storage: adapter,
            ports: {},
            runtime: { personalData: { forgetLedger: { store: forgetLedger } } },
          } as never,
          clock: createFixedClock(START),
          ids: createSequentialIdGenerator({ prefix }),
          logger: silentLogger,
        });
        stops.push(() => app.stop());
        return app;
      };
      const one = await instance("one");
      const other = await instance("other");
      await (
        one.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
      ).registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
      forgetting = () => other.forgetTenant("default", { despiteLegalObligations: true });
      // The welcome policy discloses the email to the mailer; the forgetting cuts in.
      await one.runUntilIdle().catch(() => undefined);
      expect(forgetting).toBeNull();
      await other.runUntilIdle();
      const toldOfTenant = told.filter(
        ({ port, type }) => port === "customer.mailer" && type === "TenantForgotten",
      );
      if (moment === "at its port") {
        // It landed first: the port has the email, and the mailer is told who it had.
        expect(mailed).toEqual(["c-1@example.com"]);
        expect(toldOfTenant).toMatchObject([{ persons: ["c-1"], presumed: false }]);
      } else {
        // Refused before its record: the port never had it, whatever the ledger took.
        expect(mailed).toEqual([]);
        expect(toldOfTenant).toMatchObject(
          moment === "before its store record" ? [{ persons: ["c-1"] }] : [],
        );
      }
      expect((await other.getLag()).maxLag).toBe(0);
    },
  );
});

describe("what the runtime reads of a person's stream in the transactions that tell recipients", () => {
  const AHEAD = { code: "SCHEMA_AHEAD" } as const;

  // An event of the runtime's in the person's stream, as a Bounda that writes it in
  // `schemaVersion` writes it.
  const personEvent = (
    schemaVersion: number,
    person: string,
    type: string,
    payload: object,
  ): Omit<StoredEvent, "position" | "version"> => ({
    id: `${type}-${schemaVersion}`,
    aggregateType: "bounda",
    aggregateId: person,
    type,
    payload,
    timestamp: START.toISOString(),
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion, system: true },
    person,
  });

  const forgettingOf = (schemaVersion: number, person: string, categories: readonly string[]) =>
    personEvent(schemaVersion, person, "PersonalDataForgotten", {
      personId: person,
      reason: "requested",
      whole: false,
      categories,
      retained: [],
      expired: [],
      cancelledCommands: [],
      removedDeadLetters: [],
    });

  // A store whose transactions race as `once` sets: the event it makes of the first read it makes
  // one of is appended then, as another instance commits it.
  const raced = () => {
    const adapter = memory();
    let race: Race = async () => undefined;
    const append = async (event: Omit<StoredEvent, "position" | "version">): Promise<void> => {
      const raw = await adapter.createStorage();
      const { version } = await raw.eventStore.load({
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
      });
      await raw.eventStore.append({
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        expectedVersion: version,
        events: [{ ...event, version: version + 1 }],
      });
    };
    return {
      adapter: racedAdapter(adapter, (read) => race(read)),
      raw: () => adapter.createStorage(),
      append,
      once: (appended: (read: RacedRead) => Omit<StoredEvent, "position" | "version"> | null) => {
        let done = false;
        race = async (read) => {
          const event = done ? null : appended(read);
          if (event === null) return;
          done = true;
          await append(event);
        };
      },
    };
  };

  const loadOf = (read: RacedRead, person: string): boolean =>
    read.method === "load" && read.aggregateType === "bounda" && read.aggregateId === person;

  // c-1, with an invoicing address, registered before the mailer and the CRM were declared, which
  // are presumed to hold their data since.
  const presumed = async (store: ReturnType<typeof raced>) => {
    const told: Notice[] = [];
    const before = await start({
      told,
      adapter: store.adapter,
      registry: registryWith({ told, mailer: null, crm: null }),
    });
    await before.register("c-1", "1 Main St");
    await before.app.stop();
    return start({ told, adapter: store.adapter });
  };

  it("tells a change of a person only what a forgetting they read did not tell the recipients presumed to hold their data", async () => {
    const after = await presumed(raced());
    await after.app.forget("c-1", { categories: ["contact"] });
    await after.app.restrict("c-1", { ground: "accuracy-contested" });
    expect(await after.notified("ProcessingRestricted")).toEqual([
      {
        port: "customer.crm",
        implementation: "brevo",
        categories: ["invoices"],
        retained: [],
        presumed: true,
      },
    ]);
    await after.app.stop();
  });

  it("refuses, writing nothing, to forget a person whose stream took meanwhile an event a newer Bounda wrote while recipients are presumed to hold their data", async () => {
    const store = raced();
    const after = await presumed(store);
    const raw = await store.raw();
    const keys = await raw.personalKeys.list("c-1");
    const position = await raw.eventStore.lastPosition();
    store.once((read) => (loadOf(read, "c-1") ? forgettingOf(2, "c-1", ["contact"]) : null));
    await expect(after.app.forget("c-1")).rejects.toMatchObject(AHEAD);
    expect(await raw.eventStore.lastPosition()).toBe(position + 1);
    expect(await raw.personalKeys.list("c-1")).toEqual(keys);
    await after.app.stop();
  });

  // What a tenant export says of each port's hold on c-1.
  const heldOf = async (app: BoundaApp) => {
    await app.freezeTenant("default");
    const held: unknown[] = [];
    for await (const part of await app.exportTenant("default")) {
      if (part.kind !== "person" || part.person.personId !== "c-1") continue;
      for (const { port, status, categories } of part.person.recipients) {
        held.push([port, status, categories.map(({ name }) => name)]);
      }
    }
    return held;
  };

  it("hands a tenant back with each recipient presumed to hold only what the forgettings it reads of each person did not tell it", async () => {
    const after = await presumed(raced());
    await after.app.forget("c-1", { categories: ["contact"] });
    await after.register("c-1");
    expect(await heldOf(after.app)).toEqual([
      ["customer.crm", "presumed", ["invoices"]],
      ["customer.crm", "declared", ["contact"]],
      ["customer.mailer", "disclosed", ["contact"]],
      ["customers.audience", "declared", ["contact"]],
    ]);
    await after.app.stop();
  });

  it("aborts a tenant's export, handing out no person, at a person's stream that holds an event a newer Bounda wrote while recipients are presumed to hold their data", async () => {
    const store = raced();
    const after = await presumed(store);
    await store.append(forgettingOf(2, "c-1", ["contact"]));
    await after.app.freezeTenant("default");
    const kinds: string[] = [];
    const reading = (async () => {
      for await (const part of await after.app.exportTenant("default")) kinds.push(part.kind);
    })();
    await expect(reading).rejects.toMatchObject(AHEAD);
    expect(kinds).not.toContain("person");
    await after.app.stop();
  });

  // A disclosure to the mailer of c-9's contact the store lost, before a forgetting of it.
  const lostDisclosure: ForgetLedgerEntry = {
    personId: "c-9",
    categories: null,
    eventId: "lost-disclosure",
    forgottenAt: new Date(START.getTime() - FORGET_LEDGER_GRACE_MS - 60_000).toISOString(),
    reason: "requested",
    disclosure: {
      port: "customer.mailer",
      implementation: "mailchimp",
      recipient: "Mailchimp",
      laws: {
        gdpr: {
          kind: "processor",
          transfer: {
            safeguard: "standard-contractual-clauses",
            article: "46(2)(c)",
            regime: "US",
            partialAdequacy: null,
          },
        },
      },
      country: "US",
      category: "contact",
    },
  };

  it("records again no disclosure the store lost that a forgetting another instance committed meanwhile told its recipient to erase", async () => {
    const store = raced();
    const { app } = await start({ adapter: store.adapter });
    store.once((read) => (loadOf(read, "c-9") ? forgettingOf(1, "c-9", ["contact"]) : null));
    expect(await app.applyAgain([lostDisclosure])).toMatchObject([
      { personId: "c-9", kind: "disclosure", outcome: "inapplicable" },
    ]);
    expect(await (await store.raw()).recipients.disclosures("c-9")).toEqual([]);
    await app.stop();
  });

  it("refuses, recording nothing, a disclosure the store lost once the person's stream took meanwhile an event a newer Bounda wrote", async () => {
    const store = raced();
    const { app } = await start({ adapter: store.adapter });
    store.once((read) => (loadOf(read, "c-9") ? forgettingOf(2, "c-9", ["contact"]) : null));
    await expect(app.applyAgain([lostDisclosure])).rejects.toMatchObject(AHEAD);
    expect(await (await store.raw()).recipients.disclosures("c-9")).toEqual([]);
    await app.stop();
  });

  it("hands a recipient nothing once the person's stream took an event after their data was read, until it is read again", async () => {
    const store = raced();
    const told: Notice[] = [];
    const registry = registryWith({ told });
    const customer = registry.aggregates.customer as unknown as {
      policies: Record<string, { module: { handler: (args: never) => unknown } }>;
    };
    let runs = 0;
    customer.policies.welcomeOnCustomerRegistered = {
      module: {
        handler: async ({
          event,
          mailer,
        }: {
          event: { payload: { email: string | null } };
          mailer: Sender;
        }) => {
          runs += 1;
          await mailer.send({ to: event.payload.email });
        },
      },
    };
    const { app, clock, commands, mailed } = await start({
      told,
      registry,
      adapter: store.adapter,
    });
    store.once((read) => (loadOf(read, "c-1") ? forgettingOf(1, "c-1", ["invoices"]) : null));
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await app.runUntilIdle();
    expect(runs).toBe(1);
    expect(mailed).toEqual([]);
    clock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await app.runUntilIdle();
    expect(runs).toBe(2);
    expect(mailed).toEqual(["c-1@example.com"]);
    await app.stop();
  });

  it("hands a recipient nothing, recording no disclosure and giving up nothing, once the person's stream took an event a newer Bounda wrote after their data was read", async () => {
    const store = raced();
    const { app, clock, commands, mailed } = await start({ adapter: store.adapter });
    store.once((read) =>
      loadOf(read, "c-1")
        ? personEvent(2, "c-1", "ProcessingRestricted", { personId: "c-1", grounds: [] })
        : null,
    );
    await commands.registerCustomer?.({ customerId: "c-1", email: "c-1@example.com" });
    await app.runUntilIdle();
    clock.advance(DEFAULT_BACKOFF_BASE_DELAY_MS);
    await app.runUntilIdle();
    expect(mailed).toEqual([]);
    expect(await (await store.raw()).recipients.disclosures("c-1")).toEqual([]);
    expect(await app.deadLetters.list()).toEqual([]);
    await app.stop();
  });
});
