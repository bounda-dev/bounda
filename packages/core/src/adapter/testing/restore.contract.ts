import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, ProjectConfig, RuntimeRole } from "../../config/types.ts";
import { type Clock, createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { DurationInput } from "../../contracts/duration.ts";
import {
  ForgetLedgerUnreconciledError,
  ReadModelRestoringError,
  RestoreUnreconciledError,
  TenantForgottenError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { type BoundaApp, createApp } from "../../kernel/app.ts";
import { BACKFILL_LEASE_MS } from "../../kernel/personal-data/backfill.ts";
import { EARLIER_ANSWERS_FILED } from "../../kernel/personal-data/earlier-answers.ts";
import {
  defineForgetLedger,
  type ForgetLedgerSource,
} from "../../kernel/personal-data/forget-ledger.ts";
import type { KeyWrapperDefinition } from "../../kernel/personal-data/key-wrapper.ts";
import { pruneTenantForgetLedger } from "../../kernel/personal-data/ledger-prune.ts";
import { masterKey } from "../../kernel/personal-data/master-key.ts";
import { FORGET_LEDGER_GRACE_MS } from "../../kernel/personal-data/reconciliation.ts";
import { RESEAL_SWITCH_MS } from "../../kernel/personal-data/reseal.ts";
import { listStrandedForgetLedgerEntries } from "../../kernel/personal-data/stranded.ts";
import {
  defineTenantKeyStore,
  type TenantKeySource,
} from "../../kernel/personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import { UNWRAPPED_KEY_TTL_MS } from "../../kernel/personal-data/wrapped-keys.ts";
import { projectionSubscriberName } from "../../kernel/projection/runner.ts";
import {
  GENERATION_INTERVAL_MS,
  RESTORE_COUNT_MARK,
  RESTORE_GENERATION,
  RESTORES_FOUND,
} from "../../kernel/shared/restores.ts";
import { createMemoryForgetLedgers } from "../../memory/forget-ledger.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { PersonalDataForgottenEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { ProcessingRestriction, RestrictionGround } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import {
  expectForgotten,
  expectTenantForgotten,
  TenantNotForgottenError,
} from "../../testing/expect-forgotten.ts";
import { expectRedacted } from "../../testing/expect-redacted.ts";
import { stamped } from "../../testing/stamped.ts";
import { type Adapter, isAdapter } from "../adapter.ts";
import type { AdapterDefinition } from "../adapter-definition.ts";
import {
  type ForgetLedger,
  type ForgetLedgerEntry,
  LANDED_PER_MS,
  type LedgerRestriction,
} from "../storage/forget-ledger.ts";
import type { InspectedStore } from "../storage/inspection.ts";
import { FROM_FIELD_SUFFIX, storedFields } from "../storage/sealed-fields.ts";
import type { Table } from "../storage/table.ts";

/**
 * One database an app runs on, and the operator's tools for it.
 */
export interface RestoreTarget {
  /**
   * The app's storage, over the database `backUp` copies.
   */
  readonly storage: Adapter;
  /**
   * Where the forget ledger lives: anything a restore of the storage's database leaves alone.
   */
  readonly forgetLedger: ForgetLedgerSource;
  /**
   * Another store of the same kind as `forgetLedger`, apart from it and from the database: the one
   * a ledger moved from, which the contract names among `formerForgetLedgers`.
   */
  readonly formerForgetLedger: ForgetLedgerSource;
  /**
   * Copies the storage's database, with an app open on it, as a backup tool does.
   */
  backUp(): Promise<void>;
  /**
   * Puts the copy back, and resolves to the storage an app opens on it from then on: `storage`
   * itself for a restore made in place. Called with an app open on `storage` only when the
   * contract's `hot` is `true`, given then the adapter that app opened, through which a file the
   * tenant's keys encrypt is restored; and after it stopped otherwise.
   */
  restore(opened?: Adapter): Promise<Adapter>;
}

export interface RestoreContractArgs {
  /**
   * A fresh, empty database, with a ledger store apart from it.
   */
  readonly create: () => Promise<RestoreTarget>;
  /**
   * Whether the database can be restored under a running app, in place, as the restore tools of
   * PostgreSQL and SQLite do: then the contract also restores under one.
   */
  readonly hot: boolean;
}

export interface RestoreContractFunction {
  (args: RestoreContractArgs): void;
}

interface CustomerState {
  readonly email: string | null;
}

interface CustomerRow {
  readonly customerId: string;
  readonly email: string;
  readonly name: string;
}

type Builders = Readonly<Record<string, (payload?: unknown) => unknown>>;

// Every handler that fails quotes the personal field it read, as a careless one does, so a dead
// letter holds it.
const registry = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "restore-contract",
      state: { initialState: { email: null } satisfies CustomerState },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string()), name: personal(z.string()) }),
          evolve: ({ event }: { event: { payload: { email: string | null } } }) => ({
            email: event.payload.email,
          }),
        },
        customerNoted: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ note: personal(z.string()) }),
          evolve: ({ state }: { state: CustomerState }) => state,
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                email: notPersonal(z.string()),
                name: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string; name: string } };
              events: Builders;
            }) => [
              events.customerRegistered?.({
                email: command.payload.email,
                name: command.payload.name,
              }),
            ],
          },
        },
        confirmCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            rejections: ({ state }: { state: CustomerState }) => ({
              NotYet: `${state.email ?? "This customer"} cannot be confirmed yet`,
            }),
            handler: ({ reject }: { reject: (name: "NotYet") => never }) => reject("NotYet"),
          },
        },
        noteCustomer: {
          module: {
            payload: ({ z, personal, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), note: personal(z.string()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { note: string } };
              events: Builders;
            }) => [events.customerNoted?.({ note: command.payload.note })],
          },
        },
      },
      policies: {
        welcomeOnCustomerRegistered: {
          module: {
            handler: async ({ event }: { event: { payload: { email: string | null } } }) => {
              throw new ValidationError(`the mailer refuses ${event.payload.email}`, []);
            },
          },
        },
      },
      processes: {
        onboarding: {
          module: {
            config: ({
              events,
            }: {
              events: { customer: { CustomerRegistered: string; CustomerNoted: string } };
            }) => ({
              startedBy: [events.customer.CustomerRegistered],
              completedBy: [events.customer.CustomerNoted],
            }),
            state: ({ z, personal }: CommandPayloadArgs) =>
              z.object({ email: personal(z.string()).optional() }),
          },
          handlers: {
            customer: {
              customerRegistered: {
                handler: ({ event }: { event: { payload: { email: string | null } } }) =>
                  event.payload.email === null ? {} : { email: event.payload.email },
              },
            },
          },
        },
      },
    },
  },
  readModels: {
    customers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().notPersonal(),
          name: f.string().notPersonal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: StoredEvent<
                "CustomerRegistered",
                { email: string | null; name: string | null }
              >;
              table: Table<CustomerRow>;
            }) => {
              await table.upsert({
                customerId: event.aggregateId,
                email: event.payload.email ?? "",
                name: event.payload.name ?? "",
              });
            },
          },
        },
        bounda: {
          personalDataForgotten: {
            project: async ({
              event,
              table,
            }: {
              event: PersonalDataForgottenEvent;
              table: Table<CustomerRow>;
            }) => {
              await table.delete({ customerId: event.payload.personId });
            },
          },
        },
      },
      queries: {
        getCustomer: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<CustomerRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: CustomerRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

// The registry with events alone, and that once it names the fields of a registration anew.
const eventsAlone = stamped({
  aggregates: { customer: { ...registry.aggregates.customer, policies: {}, processes: {} } },
  readModels: {},
} as unknown as Registry);
// As it was before it marked any field of a registration.
const withoutMarks = stamped({
  aggregates: {
    customer: {
      ...eventsAlone.aggregates.customer,
      events: {
        ...registry.aggregates.customer?.events,
        customerRegistered: {
          ...registry.aggregates.customer?.events.customerRegistered,
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ email: notPersonal(z.string()), name: notPersonal(z.string()) }),
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);
const renamed = stamped({
  aggregates: {
    customer: {
      ...eventsAlone.aggregates.customer,
      events: {
        ...registry.aggregates.customer?.events,
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ mail: personal(z.string()), fullName: personal(z.string()) }),
          evolve: ({ event }: { event: { payload: { mail: string | null } } }) => ({
            email: event.payload.mail,
          }),
        },
      },
      upcasts: {
        customerRegistered: {
          upcasts: [
            ({ email, name }: { email: string | null; name: string | null }) => ({
              mail: email,
              fullName: name,
            }),
          ],
        },
      },
    },
  },
  readModels: {},
} as unknown as Registry);

interface SealedRow {
  readonly customerId: string;
  readonly email: string | null;
}

interface HandleRow {
  readonly customerId: string;
  readonly handle?: string | null;
}

// A copy of an email that quotes none of it, as a hash or a reformatted value is.
const handleOf = (email: string): string => [...email].reverse().join("");

interface ContactRow {
  readonly customerId: string;
  readonly email: string | null;
}

// The customers with their email kept in the clear, for SQL to sort and filter by.
const clear = stamped({
  ...registry,
  readModels: {
    contacts: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().optional().personal({ clear: true }),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: StoredEvent<"CustomerRegistered", { email: string | null }>;
              table: Table<ContactRow>;
            }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
          },
        },
        bounda: {
          personalDataForgotten: {
            project: ({
              event,
              table,
            }: {
              event: PersonalDataForgottenEvent;
              table: Table<ContactRow>;
            }) => table.delete({ customerId: event.payload.personId }),
          },
        },
      },
      queries: {
        contactOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<ContactRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: ContactRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

interface GuestRow {
  readonly customerId: string;
  readonly email: string | null;
  readonly anasEmail: string | null;
}

// The customers, with Ana's email copied into the row of everyone else.
const guests = stamped({
  ...registry,
  readModels: {
    guests: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().optional().personal({ clear: true }),
          anasEmail: f.string().optional().personal({ clear: true }),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: StoredEvent<"CustomerRegistered", { email: string | null }>;
              table: Table<GuestRow>;
            }) => {
              const ana = await table.findOne({ customerId: "ana" });
              await table.upsert({
                customerId: event.aggregateId,
                email: event.payload.email,
                anasEmail: ana?.email ?? null,
              });
            },
          },
        },
        bounda: clear.readModels.contacts?.projections.bounda,
      },
      queries: {
        guestOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<GuestRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: GuestRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

// Leaves the table of the guests as 0.8.0 wrote it, its rows saying nothing of whom they were
// copied from.
const asBeforeSources = async (storage: Adapter): Promise<void> => {
  const name = "guests";
  const stored = storedFields({
    readModel: name,
    fields: guests.readModels.guests?.view.fields({ f: fieldBuilder }) ?? {},
  });
  const without = <Value>(record: Readonly<Record<string, Value>>): Record<string, Value> =>
    Object.fromEntries(
      Object.entries(record).filter(([field]) => !field.endsWith(FROM_FIELD_SUFFIX)),
    );
  const logger = silentLogger;
  const now = await storage.createReadModel<Record<string, unknown>>({
    name,
    fields: stored,
    logger,
  });
  const rows = await now.table.findMany({});
  await now.close();
  await storage.dropReadModel({
    name,
    subscriber: projectionSubscriberName(name),
    decide: async () => true,
  });
  const before = await storage.createReadModel<Record<string, unknown>>({
    name,
    fields: without(stored),
    logger,
  });
  for (const row of rows) await before.table.upsert(without(row));
  await before.close();
};

// The customers of an app that declares no personal data, with the read models given.
const named = (readModels: object): Registry =>
  stamped({
    aggregates: {
      customer: {
        stateFingerprint: "restore-contract-named",
        state: { initialState: {} },
        events: {
          customerRegistered: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ email: notPersonal(z.string()) }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        commands: {
          registerCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({
                  customerId: notPersonal(z.string()),
                  email: notPersonal(z.string()),
                  name: notPersonal(z.string()),
                }),
              handler: ({
                command,
                events,
              }: {
                command: { payload: { email: string } };
                events: Builders;
              }) => [events.customerRegistered?.({ email: command.payload.email })],
            },
          },
        },
        policies: {},
        processes: {},
      },
    },
    readModels,
  } as unknown as Registry);

const directory = {
  contacts: {
    view: {
      fields: ({ f }: FieldsArgs) => ({
        customerId: f.string().primaryKey().notPersonal(),
        email: f.string().notPersonal(),
      }),
    },
    projections: {
      customer: {
        customerRegistered: clear.readModels.contacts?.projections.customer?.customerRegistered,
      },
    },
    queries: clear.readModels.contacts?.queries,
  },
};

// Tallies that name nobody: an app that declares no personal data, which needs no forget ledger,
// and whose restores are counted all the same.
const unmarked = stamped({
  aggregates: {
    tally: {
      stateFingerprint: "restore-contract-unmarked",
      state: { initialState: { count: 0 } },
      events: {
        tallied: {
          payload: ({ z }: EventPayloadArgs) => z.object({ count: z.number() }),
          evolve: ({ state }: { state: { count: number } }) => ({ count: state.count + 1 }),
        },
      },
      commands: {
        tally: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ tallyId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Builders }) => [events.tallied?.({ count: 1 })],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

// The customers with their email sealed at rest, found by its blind index, and no projection of
// the forgetting: nothing but the key forgets them; and a handle derived from the email, which
// only a rebuild takes back once the email is redacted.
const sealed = stamped({
  ...registry,
  readModels: {
    handles: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          handle: f.string().optional().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: StoredEvent<"CustomerRegistered", { email: string | null }>;
              table: Table<HandleRow>;
            }) =>
              table.upsert({
                customerId: event.aggregateId,
                handle: event.payload.email === null ? null : handleOf(event.payload.email),
              }),
          },
        },
      },
      queries: {
        handleOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<HandleRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: HandleRow | null }) => repositoryData,
        },
      },
    },
    sealedCustomers: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().personal().unique(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: StoredEvent<"CustomerRegistered", { email: string | null }>;
              table: Table<SealedRow>;
            }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
          },
        },
      },
      queries: {
        sealedCustomer: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          repository: ({ table, customerId }: { table: Table<SealedRow>; customerId: string }) =>
            table.findOne({ customerId }),
          handler: ({ repositoryData }: { repositoryData: SealedRow | null }) => repositoryData,
        },
        sealedByEmail: {
          payload: ({ z }: PayloadArgs) => z.object({ email: z.string() }),
          repository: ({ table, email }: { table: Table<SealedRow>; email: string }) =>
            table.findOne({ email }),
          handler: ({ repositoryData }: { repositoryData: SealedRow | null }) => repositoryData,
        },
      },
    },
  },
} as unknown as Registry);

// A newsletter address under a consent, a tax id kept by law for six years, and a name in the
// default category.
const categorized = stamped({
  aggregates: {
    customer: {
      stateFingerprint: "restore-contract-categorized",
      state: { initialState: {} },
      events: {
        customerBilled: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              newsletter: personal(z.string(), { category: "marketing" }),
              taxId: personal(z.string(), { category: "invoices" }),
              name: personal(z.string()),
            }),
          evolve: () => ({}),
        },
      },
      commands: {
        billCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                newsletter: notPersonal(z.string()),
                taxId: notPersonal(z.string()),
                name: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { newsletter: string; taxId: string; name: string } };
              events: Builders;
            }) => [
              events.customerBilled?.({
                newsletter: command.payload.newsletter,
                taxId: command.payload.taxId,
                name: command.payload.name,
              }),
            ],
          },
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
      },
    },
  },
} as unknown as Registry);

// The same once nobody keeps the tax id by law any more, so a forgetting would reach it.
const unexempted = {
  ...categorized,
  personalData: {
    ...categorized.personalData,
    categories: {
      ...categorized.personalData?.categories,
      invoices: { ...categorized.personalData?.categories.invoices, basis: "contract" },
    },
  },
} as unknown as Registry;

// The same with the newsletter address in another category, among them one kept a week.
const billedIn = (category: "trial" | "invoices" | "marketing"): Registry => {
  const { customer } = categorized.aggregates;
  return {
    ...categorized,
    aggregates: {
      customer: {
        ...customer,
        events: {
          customerBilled: {
            ...customer?.events.customerBilled,
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                newsletter: personal(z.string(), { category }),
                taxId: personal(z.string(), { category: "invoices" }),
                name: personal(z.string()),
              }),
          },
        },
      },
    },
    personalData: {
      ...categorized.personalData,
      categories: {
        ...categorized.personalData?.categories,
        trial: { ...categorized.personalData?.categories.marketing, retention: "7d" },
      },
    },
  } as unknown as Registry;
};

// The same with the newsletter address under another name since, or under that one too.
const billedAs = (
  addresses: Readonly<Record<string, "trial" | "invoices" | "marketing">>,
): Registry => {
  const base = billedIn("marketing");
  const { customer } = base.aggregates;
  return {
    ...base,
    aggregates: {
      customer: {
        ...customer,
        events: {
          customerBilled: {
            ...customer?.events.customerBilled,
            payload: ({ z, personal }: EventPayloadArgs) =>
              z.object({
                ...Object.fromEntries(
                  Object.entries(addresses).map(([name, category]) => [
                    name,
                    personal(z.string(), { category }),
                  ]),
                ),
                taxId: personal(z.string(), { category: "invoices" }),
                name: personal(z.string()),
              }),
          },
        },
        upcasts: {
          customerBilled: {
            upcasts: [
              ({ newsletter, ...rest }: Readonly<Record<string, string | null>>) => ({
                ...rest,
                ...Object.fromEntries(Object.keys(addresses).map((name) => [name, newsletter])),
              }),
            ],
          },
        },
      },
    },
  } as unknown as Registry;
};

// The same with the newsletter address alone marked, or nothing, as before it was known to be
// personal.
const newsletterAlone = (marked: boolean): Registry => {
  const { customer } = categorized.aggregates;
  return {
    ...categorized,
    aggregates: {
      customer: {
        ...customer,
        events: {
          customerBilled: {
            ...customer?.events.customerBilled,
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                newsletter: marked
                  ? personal(z.string(), { category: "marketing" })
                  : notPersonal(z.string()),
                taxId: notPersonal(z.string()),
                name: notPersonal(z.string()),
              }),
          },
        },
      },
    },
  } as unknown as Registry;
};

// A storage whose walk of personal data stops for good past a position, as a process that died:
// the adapter a file under its tenant's keys opens included, which is the one the app uses.
const stoppingPast = (adapter: Adapter, position: number): Adapter => {
  const { encryptedFile } = adapter;
  return {
    ...adapter,
    ...(encryptedFile === undefined
      ? {}
      : {
          encryptedFile: {
            ...encryptedFile,
            open: async (args) => stoppingPast(await encryptedFile.open(args), position),
          },
        }),
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      return {
        ...opened,
        transact: (work) =>
          opened.transact((transaction) =>
            work({
              ...transaction,
              eventStore: {
                ...transaction.eventStore,
                reseal: (events) =>
                  events.some((event) => event.position > position)
                    ? Promise.reject(new Error("the process stopped"))
                    : transaction.eventStore.reseal(events),
              },
            }),
          ),
      };
    },
  };
};

// A storage whose process dies as soon as it commits an event of Bounda's own, as a start that
// forgets someone again does: it writes nothing after.
const dyingOnceCommitted = (adapter: Adapter): Adapter => {
  const { encryptedFile } = adapter;
  return {
    ...adapter,
    ...(encryptedFile === undefined
      ? {}
      : {
          encryptedFile: {
            ...encryptedFile,
            open: async (args) => dyingOnceCommitted(await encryptedFile.open(args)),
          },
        }),
    createStorage: async (...args) => {
      const opened = await adapter.createStorage(...args);
      let dead = false;
      const alive = async <Result>(write: () => Promise<Result>): Promise<Result> => {
        if (dead) throw new Error("the process died");
        return write();
      };
      return {
        ...opened,
        checkpointStore: {
          ...opened.checkpointStore,
          set: (...row) => alive(() => opened.checkpointStore.set(...row)),
          compareAndSet: (...row) => alive(() => opened.checkpointStore.compareAndSet(...row)),
          remove: (row) => alive(() => opened.checkpointStore.remove(row)),
        },
        transact: (work) =>
          alive(async () => {
            let committed = false;
            const result = await opened.transact((transaction) =>
              work({
                ...transaction,
                eventStore: {
                  ...transaction.eventStore,
                  append: (appended) => {
                    committed ||= appended.aggregateType === "bounda";
                    return transaction.eventStore.append(appended);
                  },
                },
              }),
            );
            if (!committed) return result;
            dead = true;
            throw new Error("the process died");
          }),
      };
    },
  };
};

// When a process dies, as it commits its `nth` transaction, and whether it got there.
interface Death {
  readonly nth: number;
  met: boolean;
}

// A storage whose process dies then: that transaction and every one after it fail.
const dyingAt = (adapter: Adapter, death: Death): Adapter => {
  const { encryptedFile } = adapter;
  let begun = 0;
  const over = (opened: Adapter): Adapter => ({
    ...opened,
    createStorage: async (...args) => {
      const storage = await opened.createStorage(...args);
      return {
        ...storage,
        transact: (work) =>
          storage.transact(async (transaction) => {
            begun += 1;
            const dies = begun >= death.nth;
            const done = await work(transaction);
            if (!dies) return done;
            death.met = true;
            throw new Error("the process stopped");
          }),
      };
    },
  });
  return {
    ...over(adapter),
    ...(encryptedFile === undefined
      ? {}
      : {
          encryptedFile: {
            ...encryptedFile,
            open: async (args) => over(await encryptedFile.open(args)),
          },
        }),
  };
};

// A storage that goes down once a declared restore is counted, as the declaration reads the
// database again: `once` for that one read, `dead` for good, as a process that died.
const downOnceCounted = (adapter: Adapter, mode: "once" | "dead"): Adapter => {
  const state = { counted: false, over: false };
  const down = (): void => {
    if (!state.counted || state.over) return;
    state.over = mode === "once";
    throw new Error("the database is down");
  };
  const wrapped = (inner: Adapter): Adapter => {
    const { encryptedFile } = inner;
    return {
      ...inner,
      ...(encryptedFile === undefined
        ? {}
        : {
            encryptedFile: {
              ...encryptedFile,
              open: async (args) => wrapped(await encryptedFile.open(args)),
            },
          }),
      createStorage: async (...args) => {
        const opened = await inner.createStorage(...args);
        return {
          ...opened,
          eventStore: {
            ...opened.eventStore,
            lastPosition: async () => {
              down();
              return opened.eventStore.lastPosition();
            },
          },
          checkpointStore: {
            ...opened.checkpointStore,
            compareAndSet: async (subscriber, expected, position) => {
              if (mode === "dead") down();
              const moved = await opened.checkpointStore.compareAndSet(
                subscriber,
                expected,
                position,
              );
              state.counted ||= moved && subscriber === RESTORES_FOUND;
              return moved;
            },
          },
        };
      },
    };
  };
  return wrapped(adapter);
};

const billOf = (person: string) => ({
  newsletter: `${person}.newsletter@example.com`,
  taxId: `${person}-TAX-2026-0001`,
  name: `${person} Billedname`,
});

// Each case starts and stops apps several times and commits hundreds of write transactions, each
// synced to disk: a file database on a Windows runner took up to about 13 s, and once more than
// 30 s, for what takes a few hundred milliseconds elsewhere, waiting on nothing but the disk.
const RESTORE_CASE_TIMEOUT_MS = 60_000;
// How long a case waits for what an instance does behind the clock, on a runner as slow as above
// or a server other tests share, within the case's own timeout.
const BACKGROUND_WAIT_MS = 20_000;

const START = new Date("2026-11-09T09:00:00.000Z");
const DAY_MS = 24 * 60 * 60_000;
// Longer than the scenario runs for, so no periodic reconciliation hides a restore the app missed.
const RECONCILE_EVERY_MS = DAY_MS;
// When the scheduled commands written before the copy fall due.
const NOTE_DELAY_MS = 60 * 60_000;

// Two master keys, the second the one a rotation moves to.
const bytes = (seed: number): string =>
  btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, index) => (seed + index * 7) % 256)));
const env = { RESTORE_KEY_1: bytes(1), RESTORE_KEY_2: bytes(2) };
const BEFORE_ROTATION = masterKey({ from: "RESTORE_KEY_1" });
const ROTATED = masterKey({ from: "RESTORE_KEY_2", previous: ["RESTORE_KEY_1"] });
const AFTER_ROTATION = masterKey({ from: "RESTORE_KEY_2" });

/**
 * What a person writes: every value is distinct enough that finding it anywhere means it is
 * theirs.
 */
const valuesOf = (person: string) => ({
  email: `${person}.restore-contract@example.com`,
  name: `${person} Restorecontractname`,
  note: `${person} restore-contract note`,
});

type Commands = Readonly<
  Record<
    string,
    (
      payload: unknown,
      options?: { readonly idempotencyKey?: string; readonly delay?: string },
    ) => Promise<unknown>
  >
>;
interface StartOptions {
  // The implementation of the mailer chosen.
  readonly mailer?: string;
  readonly role?: RuntimeRole;
  readonly registry?: Registry;
  readonly formers?: readonly ForgetLedgerSource[];
  readonly keepFor?: DurationInput;
  // How long the app keeps a person idle, for good when it is left out.
  readonly retention?: DurationInput;
}

type Queries = Readonly<Record<string, (payload: unknown) => Promise<unknown>>>;

interface Started {
  readonly app: BoundaApp;
  readonly commands: Commands;
  readonly queries: Queries;
}

/**
 * A ledger whose reads fail while `failing` is set.
 */
const faultyLedger = (source: ForgetLedgerSource) => {
  // `marksFailing` fails the raised marks alone, `entriesFailing` the reads of entries alone, and
  // `commitsFailing` what tells it that an entry it holds committed.
  const state = {
    failing: false,
    marksFailing: false,
    entriesFailing: false,
    commitsFailing: false,
  };
  // Each ledger the apps opened, as it is, for what a test writes to it directly.
  const opened: ForgetLedger[] = [];
  const down = (): void => {
    if (state.failing) throw new Error("the ledger is down");
  };
  const definition = defineForgetLedger(async (args) => {
    const inner: ForgetLedger =
      source.kind === "bounda-forget-ledger"
        ? await source.create(args)
        : await source.createForgetLedger({ tenant: args.tenant, keepForMs: args.keepForMs });
    opened.push(inner);
    return {
      ...inner,
      append: async (entries, options) => {
        down();
        if (state.commitsFailing && entries.some(({ committed }) => committed !== false)) {
          throw new Error("the ledger takes no commit");
        }
        return inner.append(entries, options);
      },
      read: async (readArgs) => {
        down();
        if (state.entriesFailing) throw new Error("the ledger's entries are down");
        return inner.read(readArgs);
      },
      readLanded: async (readArgs) => {
        down();
        if (state.entriesFailing) throw new Error("the ledger's entries are down");
        return inner.readLanded(readArgs);
      },
      readMark: async (name) => {
        down();
        return inner.readMark(name);
      },
      raiseMark: async (name, mark) => {
        down();
        if (state.marksFailing) throw new Error("the ledger's marks are down");
        return inner.raiseMark(name, mark);
      },
    };
  });
  return { definition, state, opened };
};

/**
 * What every adapter must guarantee when its database is restored from a backup, with the app
 * running or at its next start: nobody forgotten after the copy was taken can be read again
 * anywhere (events, read models, snapshots, idempotency records, scheduled commands, dead letters,
 * process state, export, the database's own rows), and the app goes on working. Call it inside a
 * `describe` of the adapter's test file.
 */
// The adapter the app opened: a file its adapter encrypts under the tenant's keys opens only
// through them, as the app holds them.
const ignored = async (): Promise<void> => undefined;

// The registry with a mailer out of the EEA that a policy hands every customer's email to.
const withMailer = (base: typeof registry): Registry =>
  ({
    ...base,
    aggregates: {
      customer: {
        ...base.aggregates.customer,
        ports: {
          mailer: {
            mailchimp: {
              default: { send: ignored },
              recipient: {
                name: "Mailchimp",
                kind: "processor",
                country: "US",
                safeguard: "standard-contractual-clauses",
              },
            },
          },
        },
        recipients: {
          mailer: {
            sendsPersonalData: { categories: ["default"] },
            onPersonalDataForgotten: ignored,
            onProcessingRestricted: ignored,
            onProcessingRestrictionLiftAnnounced: ignored,
            onProcessingRestrictionLifted: ignored,
            onPersonalDataRedacted: ignored,
            onTenantForgotten: ignored,
          },
        },
        policies: {
          ...base.aggregates.customer?.policies,
          mailOnCustomerRegistered: {
            module: {
              handler: async ({
                event,
                mailer,
              }: {
                event: { payload: { email: string | null } };
                mailer: { send(args: { readonly to: string | null }): Promise<void> };
              }) => {
                await mailer.send({ to: event.payload.email });
              },
            },
          },
        },
      },
    },
  }) as unknown as Registry;

// The same with a second provider, so the configuration says which one the mailer sends through.
const withTwoMailers = (base: typeof registry): Registry => {
  const { customer } = withMailer(base).aggregates as unknown as {
    readonly customer: {
      readonly ports: { readonly mailer: { readonly mailchimp: { readonly recipient: object } } };
    };
  };
  const { mailchimp } = customer.ports.mailer;
  return {
    ...base,
    aggregates: {
      customer: {
        ...customer,
        ports: {
          mailer: {
            brevo: { ...mailchimp, recipient: { name: "Brevo", kind: "processor", country: "FR" } },
            mailchimp,
          },
        },
        policies: base.aggregates.customer?.policies,
      },
    },
  } as unknown as Registry;
};

// What the registry's own handlers were handed: every email and note a command, a policy or a process
// read, with what runs as the policy is.
interface Tape {
  readonly handed: string[];
  onWelcome: () => Promise<void>;
}

const taped = (tape: Tape): Registry => {
  const customer = registry.aggregates.customer as unknown as {
    readonly commands: Readonly<Record<string, { readonly module: object }>>;
  };
  const hand = (who: string, value: string | null | undefined): void => {
    tape.handed.push(`${who}:${value ?? "nobody"}`);
  };
  return stamped({
    ...registry,
    aggregates: {
      customer: {
        ...customer,
        commands: {
          ...customer.commands,
          printCustomer: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ state }: { state: CustomerState }) => {
                hand("print", state.email);
                return [];
              },
            },
          },
          noteCustomer: {
            module: {
              ...customer.commands.noteCustomer?.module,
              handler: ({
                command,
                state,
              }: {
                command: { payload: { note: string } };
                state: CustomerState;
              }) => {
                hand("note", command.payload.note);
                hand("note", state.email);
                return [];
              },
            },
          },
        },
        policies: {
          welcomeOnCustomerRegistered: {
            module: {
              handler: async ({ event }: { event: { payload: { email: string | null } } }) => {
                hand("policy", event.payload.email);
                await tape.onWelcome();
              },
            },
          },
        },
        processes: {
          onboarding: {
            ...(customer as unknown as { processes: { onboarding: object } }).processes.onboarding,
            handlers: {
              customer: {
                customerRegistered: {
                  handler: ({ event }: { event: { payload: { email: string | null } } }) => {
                    hand("process", event.payload.email);
                    return {};
                  },
                },
              },
            },
          },
        },
      },
    },
  } as unknown as Registry);
};

const openedAs = (definition: AdapterDefinition | undefined): Adapter => {
  if (definition === undefined || !isAdapter(definition)) {
    throw new Error("The app holds no adapter there");
  }
  return definition;
};

export const restoreContract: RestoreContractFunction = ({ create, hot }) => {
  describe("restore contract", () => {
    const stops: (() => Promise<void>)[] = [];
    // Where the tenant's key lives, apart from the database: a restore of it leaves the store as
    // it is, as one of another database, a KV namespace or a KMS does.
    let tenantKeys: TenantKeySource = defineTenantKeyStore(() => createMemoryTenantKeyStore());

    beforeEach(() => {
      const store = createMemoryTenantKeyStore();
      tenantKeys = defineTenantKeyStore(() => store);
    });

    afterEach(async () => {
      for (const stop of stops.splice(0).reverse()) await stop();
    });

    const start = async (
      storage: Adapter,
      forgetLedger: ForgetLedgerSource | null,
      keyWrapper: KeyWrapperDefinition,
      clock: Clock,
      {
        role = "all",
        registry: chosen = registry,
        formers = [],
        keepFor,
        retention,
        mailer,
      }: StartOptions = {},
    ): Promise<Started> => {
      const app = await createApp({
        registry: chosen,
        config: {
          storage,
          ...(mailer === undefined ? {} : { ports: { customer: { mailer } } as never }),
          runtime: {
            role,
            personalData: {
              keyWrapper,
              tenantKeys,
              ...(retention === undefined ? {} : { retention }),
              ...(forgetLedger === null
                ? {}
                : {
                    forgetLedger: {
                      store: forgetLedger,
                      reconcileEvery: RECONCILE_EVERY_MS,
                      ...(keepFor === undefined ? {} : { keepFor }),
                    },
                  }),
              ...(formers.length === 0 ? {} : { formerForgetLedgers: formers }),
            },
            policies: { retry: { strategy: "none" } },
            ...(chosen.aggregates.customer === undefined
              ? {}
              : { overrides: { customer: { snapshot: { every: 1 } } } }),
          },
        },
        clock,
        env,
      });
      stops.push(() => app.stop());
      return {
        app,
        commands: app.commands as unknown as Commands,
        queries: app.queries as unknown as Queries,
      };
    };

    // Everything a person leaves behind: events, a read model row, a snapshot, an idempotency
    // record of a rejection that quotes them, a scheduled command, a dead letter and a process.
    const write = async ({ app, commands }: Started, person: string): Promise<void> => {
      const { email, name, note } = valuesOf(person);
      await commands.registerCustomer?.(
        { customerId: person, email, name },
        { idempotencyKey: `register-${person}` },
      );
      await commands
        .confirmCustomer?.({ customerId: person }, { idempotencyKey: `confirm-${person}` })
        .catch(() => undefined);
      await commands.noteCustomer?.({ customerId: person, note }, { delay: "1h" });
      await app.runUntilIdle();
    };

    // The ids of the person's `PersonalDataForgotten`, in order.
    const forgettings = async (app: BoundaApp, person: string): Promise<readonly string[]> =>
      (await app.events.read({ limit: 1_000 }))
        .filter((event) => event.type === "PersonalDataForgotten" && event.aggregateId === person)
        .map((event) => event.id);

    // Every table of the storage, and what the app reads back of the person.
    const expectForgottenIn = async ({ app, queries }: Started, person: string): Promise<void> => {
      await expectForgotten(openedAs(app.config.storage), person, {
        values: Object.values(valuesOf(person)),
        places: {
          query: await queries.getCustomer?.({ customerId: person }),
          export: await app.exportPersonalData(person),
          "dead letters": await app.deadLetters.list(),
        },
      });
    };

    // Every event of the person whose fields hold the value, as their export lists them.
    const holding = async (app: BoundaApp, person: string, value: unknown) =>
      (await app.exportPersonalData(person)).events.flatMap((event) => {
        const fields = Object.entries(event.data)
          .filter(([, held]) => held === value)
          .map(([field]) => field);
        return fields.length === 0
          ? []
          : [
              {
                aggregateType: event.aggregateType,
                aggregateId: event.aggregateId,
                type: event.type,
                id: event.id,
                fields,
              },
            ];
      });

    // The ids of the person's `PersonalDataRedacted`, in order.
    const redactions = async (app: BoundaApp, person: string): Promise<readonly string[]> =>
      (await app.events.read({ limit: 1_000 }))
        .filter((event) => event.type === "PersonalDataRedacted" && event.aggregateId === person)
        .map((event) => event.id);

    // Nothing the app hands out or stores reads the old value, and the sealed read model finds
    // nothing by it.
    const expectRedactedIn = async (
      { app, queries }: Started,
      person: string,
      value: string,
    ): Promise<void> => {
      const exported = await app.exportPersonalData(person);
      expect(JSON.stringify(exported)).not.toContain(value);
      expect(await queries.sealedCustomer?.({ customerId: person })).toEqual({
        customerId: person,
        email: null,
      });
      expect(await queries.sealedByEmail?.({ email: value })).toBeNull();
      const handle = (await queries.handleOf?.({ customerId: person })) as HandleRow | null;
      expect(handle?.handle ?? null).toBeNull();
      await expectRedacted(openedAs(app.config.storage), person, {
        values: [value, handleOf(value)],
        places: { export: exported, "dead letters": await app.deadLetters.list() },
      });
    };

    const expectReadable = async ({ app, queries }: Started, person: string): Promise<void> => {
      const { email, name } = valuesOf(person);
      expect(await queries.getCustomer?.({ customerId: person })).toEqual({
        customerId: person,
        email,
        name,
      });
      const exported = await app.exportPersonalData(person);
      expect(exported.events[0]?.data).toEqual({ email, name });
    };

    const scenario = async (restoring: "hot" | "at start"): Promise<void> => {
      const target = await create();
      const clock = createFixedClock(START);
      // Before the copy: ana, bob and dan register, cy registers and is forgotten.
      const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
      for (const person of ["ana", "bob", "cy", "dan"]) await write(first, person);
      const cyForgotten = (await first.app.forget("cy")).eventIds;
      await first.app.runUntilIdle();
      await target.backUp();

      // After the copy: ana is forgotten, the master key rotates, then bob and eve, who registered
      // after the copy, are forgotten, and more is written.
      const anaForgotten = (await first.app.forget("ana")).eventIds;
      await first.app.runUntilIdle();
      await first.app.stop();
      clock.advance(60_000);
      const rotated = await start(target.storage, target.forgetLedger, ROTATED, clock);
      await rotated.app.runUntilIdle();
      await write(rotated, "eve");
      const bobForgotten = (await rotated.app.forget("bob")).eventIds;
      await rotated.app.forget("eve");
      await rotated.app.runUntilIdle();
      for (const person of ["ana", "bob", "cy", "eve"]) {
        await expectForgottenIn(rotated, person);
      }

      let storage: Adapter;
      let restored: Started;
      if (restoring === "hot") {
        storage = await target.restore(openedAs(rotated.app.config.storage));
      } else {
        await rotated.app.stop();
        storage = await target.restore();
      }
      // The scheduled commands in the copy fall due: ana's and bob's must not run.
      clock.advance(NOTE_DELAY_MS);
      if (restoring === "hot") {
        restored = rotated;
        await restored.app.runUntilIdle();
        // Settled by the pass that delivered it, after which a read is served.
        expect((await restored.app.exportPersonalData("nobody")).events).toEqual([]);
      } else {
        restored = await start(storage, target.forgetLedger, ROTATED, clock);
      }

      // Everyone forgotten after the copy was taken, and still holding a key in it, is forgotten
      // again; cy, forgotten before it, and eve, who is not in it, are not.
      // The forgettings the copy lost are committed again, as the ledger recorded them before they
      // committed: under their own ids.
      expect(await forgettings(restored.app, "ana")).toEqual(anaForgotten);
      expect(await forgettings(restored.app, "bob")).toEqual(bobForgotten);
      for (const person of ["ana", "bob"]) {
        await expectForgottenIn(restored, person);
        // What the copy remembered of their commands is erased with them: a retry runs nothing.
        const { email, name } = valuesOf(person);
        await expect(
          restored.commands.registerCustomer?.(
            { customerId: person, email, name },
            { idempotencyKey: `register-${person}` },
          ),
        ).rejects.toMatchObject({ code: "IDEMPOTENT_ANSWER_ERASED" });
      }
      expect(await forgettings(restored.app, "cy")).toEqual(cyForgotten);
      expect(await forgettings(restored.app, "eve")).toEqual([]);
      await expectForgottenIn(restored, "cy");
      await expectForgottenIn(restored, "eve");
      expect(await restored.app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
      // Found by the newest event this instance saw under a running app, by the ledger's mark at
      // start.
      expect((await restored.app.status()).restoresFound).toBe(1);

      // dan, whom nobody forgot, reads as before, his key rewrapped again under the new master key.
      await restored.app.runUntilIdle();
      await expectReadable(restored, "dan");
      const noted = (await restored.app.events.read({ limit: 1_000 }))
        .filter((event) => event.type === "CustomerNoted")
        .map((event) => event.aggregateId);
      expect(noted).toContain("dan");
      expect(noted).not.toContain("ana");
      expect(noted).not.toContain("bob");

      // The app goes on: a new person registers and is projected, dan is forgotten.
      await write(restored, "fay");
      await expectReadable(restored, "fay");
      await restored.app.forget("dan");
      await restored.app.runUntilIdle();
      await expectForgottenIn(restored, "dan");
      await restored.app.stop();

      // A normal start forgets nobody again, and opens fay's key without the old master key.
      clock.advance(60_000);
      const next = await start(storage, target.forgetLedger, AFTER_ROTATION, clock);
      await expectReadable(next, "fay");
      for (const person of ["ana", "bob", "dan"]) {
        expect((await forgettings(next.app, person)).length).toBe(1);
      }
    };

    it(
      "forgets again at the start after a restore whoever was forgotten since the copy, everywhere, and goes on",
      async () => {
        await scenario("at start");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "forgets again, at the worker's next pass, whoever a restore under the running app brings back",
      async () => {
        await scenario("hot");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // The ledger the source opens for the tenant, as an app does, for what a test reads of it.
    const ledgerOf = async (source: ForgetLedgerSource): Promise<ForgetLedger> =>
      source.kind === "bounda-forget-ledger"
        ? source.create({ env, tenant: DEFAULT_TENANT })
        : source.createForgetLedger({ tenant: DEFAULT_TENANT });

    it(
      "applies at the next start an entry that lands in the ledger long after its time, once the database read past it",
      async () => {
        const target = await create();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(first, person);
        const lateAt = clock.now().toISOString();
        clock.advance(60 * 60_000);
        await first.app.forget("bob");
        await first.app.runUntilIdle();
        await first.app.stop();
        // A start reads the ledger past bob's forgetting.
        clock.advance(60_000);
        const second = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await second.app.runUntilIdle();
        await second.app.stop();
        // Ana's, given up for the ledger's timeout an hour before, lands only now.
        await ledger.append([
          {
            personId: "ana",
            categories: null,
            eventId: "ana-late",
            forgottenAt: lateAt,
            reason: "requested",
            committed: false,
          },
        ]);
        clock.advance(60_000);
        const next = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await next.app.runUntilIdle();
        expect(await forgettings(next.app, "ana")).toEqual(["ana-late"]);
        await expectForgottenIn(next, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts one restore more where two were counted with one number, as by an instance that could not read the ledger's count",
      async () => {
        const target = await create();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        expect((await first.app.restored()).counted).toBe(true);
        await first.app.runUntilIdle();
        expect((await first.app.status()).restoresFound).toBe(1);
        await first.app.stop();
        // The same number, counted a moment later.
        clock.advance(1_000);
        await ledger.raiseMark(RESTORE_COUNT_MARK, {
          value: 1,
          raisedAt: clock.now().toISOString(),
        });
        clock.advance(60_000);
        const next = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await next.app.runUntilIdle();
        expect((await next.app.status()).restoresFound).toBe(2);
        // Counted once: a later start counts nothing more.
        await next.app.stop();
        const again = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await again.app.runUntilIdle();
        expect((await again.app.status()).restoresFound).toBe(2);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // A forgetting the copy lacks stays in the ledger, pruned with no app running, until an app
    // applies it again; then it goes. `hot` prunes beside the app the copy was restored under.
    const pruneScenario = async (
      restoring: "hot" | "at start",
      skip: (reason: string) => void,
    ): Promise<void> => {
      const target = await create();
      const ledger = await ledgerOf(target.forgetLedger);
      stops.push(async () => ledger.close?.());
      if (ledger.prune === undefined) return skip("the ledger expires its entries on its own");
      const clock = createFixedClock(START);
      const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
      for (const person of ["ana", "bob"]) await write(first, person);
      await target.backUp();
      const anaForgotten = (await first.app.forget("ana")).eventIds;
      await first.app.runUntilIdle();
      const [{ forgottenAt } = { forgottenAt: "" }] = await ledger.read({ limit: 1 });

      let storage: Adapter;
      if (restoring === "hot") {
        storage = await target.restore(openedAs(first.app.config.storage));
      } else {
        await first.app.stop();
        storage = await target.restore();
      }
      const config: Config = {
        storage,
        runtime: {
          personalData: {
            keyWrapper: BEFORE_ROTATION,
            tenantKeys,
            forgetLedger: { store: target.forgetLedger, keepFor: "1d" },
          },
        },
      };
      const later = new Date(START.getTime() + 2 * 24 * 60 * 60_000);
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, env, now: later }),
      ).toEqual({
        tenant: DEFAULT_TENANT,
        before: forgottenAt,
        entries: 0,
        unapplied: true,
        named: true,
        former: false,
        stranded: false,
      });
      expect((await ledger.read({ limit: 10 })).map(({ personId }) => personId)).toContain("ana");

      clock.advance(60_000);
      const restored =
        restoring === "hot"
          ? first
          : await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
      await restored.app.runUntilIdle();
      if (restoring === "hot") {
        // Settled by the pass that delivered it, after which a read is served.
        expect((await restored.app.exportPersonalData("nobody")).events).toEqual([]);
      }
      expect(await forgettings(restored.app, "ana")).toEqual(anaForgotten);
      await expectForgottenIn(restored, "ana");
      await expectReadable(restored, "bob");

      // Beside the running app, now that its database holds every entry.
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, env, now: later }),
      ).toEqual({
        tenant: DEFAULT_TENANT,
        before: new Date(later.getTime() - 24 * 60 * 60_000).toISOString(),
        entries: 1,
        unapplied: false,
        named: true,
        former: false,
        stranded: false,
      });
      expect(await ledger.read({ limit: 10 })).toEqual([]);
    };

    it(
      "keeps, pruning with no app running, what a copy restored while the app was stopped lacks, until its start applies it",
      async (context) => {
        await pruneScenario("at start", (reason) => context.skip(reason));
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "keeps, pruning beside the app, what a copy restored under it lacks, until its next pass applies it",
      async (context) => {
        await pruneScenario("hot", (reason) => context.skip(reason));
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "prunes, with no app running, the intentions nothing can apply, and keeps those a key or a restore still needs",
      async (context) => {
        const target = await create();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        if (ledger.prune === undefined)
          return context.skip("the ledger expires its entries on its own");
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob", "cy"]) await write(first, person);
        await first.app.forget("bob");
        await first.app.restrict("cy", { ground: "objection-pending" });
        await first.app.runUntilIdle();
        const bobKeys = (await ledger.read({ limit: 100 })).find(
          ({ personId }) => personId === "bob",
        )?.fingerprints;
        expect(bobKeys?.length).toBeGreaterThan(0);
        const minutes = (minute: number): string =>
          new Date(START.getTime() + minute * 60_000).toISOString();
        const intention = (personId: string, minute: number): ForgetLedgerEntry => ({
          personId,
          categories: null,
          eventId: `019a6b1e-0000-7000-8000-0000000000${String(60 + minute).padStart(2, "0")}`,
          forgottenAt: minutes(minute),
          reason: "requested",
          committed: false,
        });
        await ledger.append([
          // A forgetting whose commit never happened, of keys bob no longer holds.
          {
            ...intention("bob", -6),
            fingerprints: bobKeys ?? [],
            reached: { generation: 0, position: 0 },
          },
          // A lift of cy's restrictions that never committed, which nothing commits again.
          {
            ...intention("cy", -5),
            restriction: {
              type: "ProcessingRestrictionLifted",
              payload: {
                personId: "cy",
                grounds: ["objection-pending"],
                categories: null,
                lifts: [],
                restrictions: [],
              },
            },
          },
          // A forgetting of any key of ana's, who holds them still.
          intention("ana", -4),
        ]);
        const config: Config = {
          storage: target.storage,
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: { store: target.forgetLedger, keepFor: "1d" },
            },
          },
        };
        const later = new Date(START.getTime() + 2 * 24 * 60 * 60_000);
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toEqual({
          tenant: DEFAULT_TENANT,
          before: minutes(-4),
          entries: 2,
          unapplied: true,
          named: true,
          former: false,
          stranded: false,
        });
        expect((await ledger.read({ limit: 1 }))[0]?.personId).toBe("ana");

        // Once ana holds no key, an intention written where the database has not reached stays.
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await ledger.append([
          {
            ...intention("bob", -3),
            reached: { generation: Number.MAX_SAFE_INTEGER, position: 0 },
          },
        ]);
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toEqual({
          tenant: DEFAULT_TENANT,
          before: minutes(-3),
          entries: 1,
          unapplied: true,
          named: true,
          former: false,
          stranded: false,
        });
        expect((await ledger.read({ limit: 1 }))[0]?.forgottenAt).toBe(minutes(-3));
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "prunes, with no app running, a redaction's and a retention's intention as the app's reconciliation decides them",
      async (context) => {
        const target = await create();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        if (ledger.prune === undefined)
          return context.skip("the ledger expires its entries on its own");
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(first, person);
        const registered = (await first.app.events.read({ limit: 1_000 })).find(
          (event) => event.type === "CustomerRegistered" && event.aggregateId === "ana",
        );
        if (registered === undefined) throw new Error("ana registered");
        const redacted = {
          id: registered.id,
          aggregateType: "customer",
          aggregateId: "ana",
          type: "CustomerRegistered",
          fields: ["email"],
        };
        const minutes = (minute: number): string =>
          new Date(START.getTime() + minute * 60_000).toISOString();
        await ledger.append([
          // bob's forgetting for inactivity whose commit never happened, which this app's
          // retention, which forgets nobody, would never commit again.
          {
            personId: "bob",
            categories: null,
            eventId: "019a6b1e-0000-7000-8000-000000000054",
            forgottenAt: minutes(-6),
            reason: "retention",
            committed: false,
          },
          // ana's redaction whose commit never happened, which would still seal her email.
          {
            personId: "ana",
            categories: null,
            eventId: "019a6b1e-0000-7000-8000-000000000055",
            forgottenAt: minutes(-5),
            reason: "requested",
            committed: false,
            redaction: { events: [redacted] },
          },
        ]);
        const config: Config = {
          storage: target.storage,
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: { store: target.forgetLedger, keepFor: "1d" },
            },
          },
        };
        const later = new Date(START.getTime() + 2 * 24 * 60 * 60_000);
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toEqual({
          tenant: DEFAULT_TENANT,
          before: minutes(-5),
          entries: 1,
          unapplied: true,
          named: true,
          former: false,
          stranded: false,
        });
        expect((await ledger.read({ limit: 1 }))[0]?.personId).toBe("ana");

        // Once redacted, ana's email reads as redacted: nothing is left for the intention to seal.
        await first.app.redact("ana", { events: [redacted] } as never);
        await first.app.runUntilIdle();
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toMatchObject({
          before: new Date(later.getTime() - 24 * 60 * 60_000).toISOString(),
          unapplied: false,
        });
        expect(await ledger.read({ limit: 10 })).toEqual([]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "prunes a store the configuration no longer names apart from its cursor, tells what it keeps there that no app reads, and applies it again by hand",
      async (context) => {
        const target = await create();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        if (ledger.prune === undefined)
          return context.skip("the ledger expires its entries on its own");
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(first, person);
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await target.backUp();
        clock.advance(60_000);
        await first.app.forget("bob");
        await first.app.runUntilIdle();
        await first.app.stop();
        const storage = await target.restore();
        const bob = (await ledger.read({ limit: 10 })).find(({ personId }) => personId === "bob");
        if (bob === undefined) throw new Error("bob's forgetting is in the ledger");

        // The ledger moved to another store, which holds none of the entries the copy lacks.
        const ledgers = createMemoryForgetLedgers();
        const moved = defineForgetLedger(({ tenant }) => ledgers.ledgerOf(tenant));
        const config: Config = {
          storage,
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: { store: moved, keepFor: "1d" },
            },
          },
        };
        const later = new Date(START.getTime() + 2 * 24 * 60 * 60_000);
        const pruned = () =>
          pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            store: target.forgetLedger,
            now: later,
          });
        expect(await pruned()).toEqual({
          tenant: DEFAULT_TENANT,
          before: bob.forgottenAt,
          entries: 1,
          unapplied: true,
          named: false,
          former: false,
          stranded: true,
        });
        expect(new Set((await ledger.read({ limit: 10 })).map(({ personId }) => personId))).toEqual(
          new Set(["bob"]),
        );

        // Listed as no app applies it, through a tenant whose configuration still names the store.
        const project: ProjectConfig = ({ tenant }) =>
          tenant === "holder"
            ? {
                ...config,
                runtime: {
                  personalData: {
                    ...config.runtime?.personalData,
                    forgetLedger: { store: target.forgetLedger, keepFor: "1d" },
                  },
                },
              }
            : config;
        const listed = await listStrandedForgetLedgerEntries({
          config: project,
          registry,
          env,
          tenants: ["holder"],
          now: later,
        });
        expect(listed.entries).toEqual([bob]);

        // Applied again by hand, it is forgotten, and recorded in the ledger the configuration
        // names; then it goes from the store left behind.
        clock.advance(60_000);
        const restored = await start(storage, moved, BEFORE_ROTATION, clock);
        await restored.app.runUntilIdle();
        expect(await forgettings(restored.app, "bob")).toEqual([]);
        expect(await restored.app.applyAgain(listed.entries, { actor: "ops" })).toEqual([
          { personId: "bob", eventId: bob.eventId, kind: "forgetting", outcome: "applied" },
        ]);
        await restored.app.runUntilIdle();
        await expectForgottenIn(restored, "bob");
        expect(await forgettings(restored.app, "bob")).toEqual([bob.eventId]);
        expect(
          (await ledgers.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).map(
            ({ eventId }) => eventId,
          ),
        ).toContain(bob.eventId);
        expect(
          (await restored.app.applyAgain(listed.entries)).map(({ outcome }) => outcome),
        ).toEqual(["held"]);
        await restored.app.stop();
        expect(
          (
            await listStrandedForgetLedgerEntries({
              config: project,
              registry,
              env,
              tenants: ["holder"],
              now: later,
            })
          ).entries,
        ).toEqual([]);
        expect(await pruned()).toEqual({
          tenant: DEFAULT_TENANT,
          before: new Date(later.getTime() - 24 * 60 * 60_000).toISOString(),
          entries: 1,
          unapplied: false,
          named: false,
          former: false,
          stranded: false,
        });
        expect(await ledger.read({ limit: 10 })).toEqual([]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "applies again to a copy a forgetting written in the store the ledger moved to by a writer whose clock runs behind where the copy read the store it left",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        // The store the ledger leaves, whose writers' clocks ran an hour ahead.
        const left = createMemoryForgetLedgers({ now: () => Date.now() + 3_600_000 });
        const before = defineForgetLedger(({ tenant }) => left.ledgerOf(tenant));
        const first = await start(target.storage, before, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(first, person);
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await first.app.stop();
        // Its start reads ana's entries, where they landed.
        clock.advance(60_000);
        const again = await start(target.storage, before, BEFORE_ROTATION, clock);
        await again.app.runUntilIdle();
        await target.backUp();
        await again.app.stop();

        // Moved: this store's writers' clocks run behind every landing the copy read.
        clock.advance(60_000);
        const moved = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await moved.app.forget("bob");
        await moved.app.runUntilIdle();
        await moved.app.stop();
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        const [bob] = (await ledger.read({ limit: 10 })).filter(
          ({ personId }) => personId === "bob",
        );
        expect(bob).toBeDefined();
        expect(
          (await ledger.readLanded({ limit: 10 })).every(
            ({ landed }) => landed > (Date.now() + 3_600_000 - 600_000) * LANDED_PER_MS,
          ),
        ).toBe(true);

        // The copy read the store left an hour ahead, and none of this one.
        const storage = await target.restore();
        clock.advance(60_000);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await restored.app.runUntilIdle();
        await expectForgottenIn(restored, "bob");
        expect(await forgettings(restored.app, "bob")).toEqual([bob?.eventId]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // A ledger moved without its entries leaves them in the store it left, which the configuration
    // names among `formerForgetLedgers`: the reconciliation reads it as it reads the ledger in force.
    // An app on the store it moves from writes ana and bob, the copy taken, and forgets ana there.
    const forgottenBeforeTheMove = async (
      target: RestoreTarget,
      former: ForgetLedgerSource,
      clock: FixedClock,
    ) => {
      const first = await start(target.storage, former, BEFORE_ROTATION, clock);
      for (const person of ["ana", "bob"]) await write(first, person);
      await first.app.runUntilIdle();
      await target.backUp();
      await first.app.forget("ana");
      await first.app.runUntilIdle();
      const kept = await forgettings(first.app, "ana");
      expect(kept).toHaveLength(1);
      return { first, kept };
    };

    it(
      "applies at the start, to a copy taken before it, a forgetting kept only in a former ledger and counts the restore it tells",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const former = target.formerForgetLedger;
        const { first, kept } = await forgottenBeforeTheMove(target, former, clock);
        await first.app.stop();

        const storage = await target.restore();
        clock.advance(1_000);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          formers: [former],
        });
        await restored.app.runUntilIdle();
        // Settled by the pass that read it, whichever look found the restore it tells.
        expect((await restored.app.exportPersonalData("nobody")).events).toEqual([]);
        await expectForgottenIn(restored, "ana");
        expect(await forgettings(restored.app, "ana")).toEqual(kept);
        await expectReadable(restored, "bob");
        expect((await restored.app.status()).restoresFound).toBe(1);
        await restored.app.stop();

        // The next start finds nothing more to apply, nor another restore.
        clock.advance(1_000);
        const next = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          formers: [former],
        });
        await next.app.runUntilIdle();
        expect(await forgettings(next.app, "ana")).toEqual(kept);
        expect((await next.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "applies, at the worker's next pass, a forgetting kept only in a former ledger to a copy restored under the running app",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const former = target.formerForgetLedger;
        const { first, kept } = await forgottenBeforeTheMove(target, former, clock);
        await first.app.stop();

        const moved = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          formers: [former],
        });
        await moved.app.runUntilIdle();
        await target.restore(openedAs(moved.app.config.storage));
        clock.advance(GENERATION_INTERVAL_MS);
        await moved.app.runUntilIdle();
        // Settled by the pass that delivered it, after which a read is served.
        expect((await moved.app.exportPersonalData("nobody")).events).toEqual([]);
        await expectForgottenIn(moved, "ana");
        expect(await forgettings(moved.app, "ana")).toEqual(kept);
        await expectReadable(moved, "bob");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "prunes in its periodic pass a former ledger past keepFor, once the database applied what it held, its copy restored first",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const former = target.formerForgetLedger;
        const first = await start(target.storage, former, BEFORE_ROTATION, clock, {
          keepFor: "2d",
        });
        for (const person of ["ana", "bob"]) await write(first, person);
        await first.app.runUntilIdle();
        await target.backUp();
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await first.app.stop();
        const left = await ledgerOf(former);
        stops.push(async () => left.close?.());
        expect((await left.read({ limit: 10 })).map(({ personId }) => personId)).toContain("ana");

        // The copy lacks ana's forgetting, which only the former ledger holds: the start applies it.
        const storage = await target.restore();
        clock.advance(60_000);
        const moved = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          formers: [former],
          keepFor: "2d",
        });
        await moved.app.runUntilIdle();
        await expectForgottenIn(moved, "ana");
        // Past keepFor and a round of the periodic reconciliation, what it held goes: the database
        // holds every forgetting there, and nothing applies any other entry.
        clock.advance(RECONCILE_EVERY_MS + 3 * 24 * 60 * 60_000);
        await moved.app.runUntilIdle();
        if (left.prune !== undefined) expect(await left.read({ limit: 10 })).toEqual([]);
        await expectForgottenIn(moved, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // The ledger the source opens for a tenant, as an app of that tenant does.
    const ledgerFor = async (source: ForgetLedgerSource, tenant: string): Promise<ForgetLedger> =>
      source.kind === "bounda-forget-ledger"
        ? source.create({ env, tenant })
        : source.createForgetLedger({ tenant });

    it(
      "applies again what was applied again by hand to a copy taken before it, whose start reads the record of the application, kept keepFor from then",
      async () => {
        const target = await create();
        // The ledger the configuration names now; bob's forgetting is stranded in the store it
        // named before, which the database never applied.
        const ledgers = createMemoryForgetLedgers();
        const moved = defineForgetLedger(({ tenant }) => ledgers.ledgerOf(tenant));
        const clock = createFixedClock(START);
        const restored = await start(target.storage, moved, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(restored, person);
        const bob: ForgetLedgerEntry = {
          personId: "bob",
          categories: null,
          eventId: "019a6b1e-0000-7000-8000-000000000073",
          forgottenAt: new Date(START.getTime() + 1_000).toISOString(),
          reason: "requested",
        };
        const ledger = await ledgerOf(target.forgetLedger);
        stops.push(async () => ledger.close?.());
        await ledger.append([bob]);
        clock.advance(60_000);
        await restored.app.runUntilIdle();
        expect(await forgettings(restored.app, "bob")).toEqual([]);
        // A copy taken after bob's forgetting was made, before it is applied again by hand.
        await target.backUp();

        clock.advance(60 * 60_000);
        const appliedAt = clock.now().toISOString();
        expect(await restored.app.applyAgain([bob], { actor: "ops" })).toEqual([
          { personId: "bob", eventId: bob.eventId, kind: "forgetting", outcome: "applied" },
        ]);
        await restored.app.runUntilIdle();
        expect(
          (await ledgers.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).filter(
            ({ appliedAgain }) => appliedAgain !== undefined,
          ),
        ).toEqual([
          expect.objectContaining({
            personId: "bob",
            forgottenAt: appliedAt,
            appliedAgain: { eventId: bob.eventId, forgottenAt: bob.forgottenAt, committed: true },
          }),
        ]);
        await restored.app.stop();

        // The copy lacks bob's forgetting, and its cursor is before the record: a prune keeps it,
        // though older than keepFor, and the next start applies it again, under its own id.
        const copy = await target.restore();
        const config: Config = {
          storage: copy,
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: { store: moved, keepFor: "1d" },
            },
          },
        };
        const later = new Date(Date.parse(appliedAt) + 2 * 24 * 60 * 60_000);
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toMatchObject({
          unapplied: true,
          named: true,
        });
        clock.advance(60_000);
        const again = await start(copy, moved, BEFORE_ROTATION, clock);
        await again.app.runUntilIdle();
        await expectForgottenIn(again, "bob");
        expect(await forgettings(again.app, "bob")).toEqual([bob.eventId]);
        await again.app.stop();
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config,
            env,
            now: later,
          }),
        ).toMatchObject({
          unapplied: false,
        });
        expect(await ledgers.ledgerOf(DEFAULT_TENANT).read({ limit: 10 })).toEqual([]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "lists, applies and prunes a tenant's entries in a store a definition opens only for another tenant, through that tenant's ledger, and leaves that tenant's alone",
      async (context) => {
        const target = await create();
        // The default tenant's ledger is a store of its own now; the target's store is what the
        // definition opens for `holder`, and holds what the default tenant's ledger held before.
        const own = createMemoryForgetLedgers();
        const inTarget = async (tenant: string): Promise<ForgetLedger> => {
          const ledger = await ledgerFor(target.forgetLedger, tenant);
          return {
            ...ledger,
            storeId: ledger.storeId ?? target.forgetLedger,
            forTenant: (other) => inTarget(other),
          };
        };
        const routed = defineForgetLedger(({ tenant }) =>
          tenant === "holder" ? inTarget(tenant) : { ...own.ledgerOf(tenant), storeId: own },
        );
        const stranded = await ledgerFor(target.forgetLedger, DEFAULT_TENANT);
        stops.push(async () => stranded.close?.());
        if (stranded.prune === undefined || stranded.tenants === undefined) {
          return context.skip("the ledger's store neither lists its tenants nor is pruned");
        }
        const clock = createFixedClock(START);
        const first = await start(target.storage, routed, BEFORE_ROTATION, clock);
        await write(first, "bob");
        await first.app.stop();
        const lost: ForgetLedgerEntry = {
          personId: "bob",
          categories: null,
          eventId: "019a6b1e-0000-7000-8000-000000000071",
          forgottenAt: new Date(START.getTime() - 60_000).toISOString(),
          reason: "requested",
        };
        const theirs = {
          ...lost,
          personId: "hal",
          eventId: "019a6b1e-0000-7000-8000-000000000072",
        };
        await stranded.append([lost]);
        const holders = await ledgerFor(target.forgetLedger, "holder");
        stops.push(async () => holders.close?.());
        await holders.append([theirs]);

        const config = (keepFor?: "1d"): Config => ({
          storage: target.storage,
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: keepFor === undefined ? { store: routed } : { store: routed, keepFor },
            },
          },
        });
        // The walk opens no database but the tenant's own.
        const project: ProjectConfig = () => config();
        const list = () =>
          listStrandedForgetLedgerEntries({
            config: project,
            registry,
            env,
            tenants: ["holder"],
            now: START,
          });
        expect(await list()).toEqual({ tenant: DEFAULT_TENANT, entries: [lost], unreached: [] });

        clock.advance(60_000);
        const restarted = await start(target.storage, routed, BEFORE_ROTATION, clock);
        expect(await restarted.app.applyAgain((await list()).entries)).toEqual([
          { personId: "bob", eventId: lost.eventId, kind: "forgetting", outcome: "applied" },
        ]);
        await restarted.app.runUntilIdle();
        await expectForgottenIn(restarted, "bob");
        await restarted.app.stop();
        expect((await list()).entries).toEqual([]);
        expect(await holders.read({ limit: 10 })).toEqual([theirs]);

        const later = new Date(START.getTime() + 2 * 24 * 60 * 60_000);
        expect(
          await pruneTenantForgetLedger({
            logger: silentLogger,
            registry,
            config: config("1d"),
            env,
            store: routed,
            through: "holder",
            now: later,
          }),
        ).toEqual({
          tenant: DEFAULT_TENANT,
          before: new Date(later.getTime() - 24 * 60 * 60_000).toISOString(),
          entries: 1,
          unapplied: false,
          named: false,
          former: false,
          stranded: false,
        });
        expect(await stranded.read({ limit: 10 })).toEqual([]);
        expect(await holders.read({ limit: 10 })).toEqual([theirs]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // Every fingerprint of a key `store` keeps.
    const fingerprintsOf = async (storage: Adapter, store: InspectedStore) =>
      new Set(
        (await storage.inspect())
          .filter((table) => table.store === store)
          .flatMap(({ rows }) => rows.map(({ fingerprint }) => String(fingerprint))),
      );

    it(
      "reseals every person's data under new keys, and a copy from before forgets again whoever was forgotten since",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob", "dan"]) await write(first, person);
        await target.backUp();
        const storage = openedAs(first.app.config.storage);
        const old = await fingerprintsOf(storage, "personalKeys");
        await first.app.rotateTenantKey({ reseal: true });
        await first.app.runUntilIdle();
        clock.advance(RESEAL_SWITCH_MS);
        await first.app.runUntilIdle();
        expect(await first.app.status()).toMatchObject({
          keyRotation: { reseal: { superseded: 0 } },
        });
        // No old key is named anywhere but in the record of what superseded what.
        for (const { name, store, rows } of await storage.inspect()) {
          if (store === "supersededKeys") {
            expect(rows.every((row) => row.key === null)).toBe(true);
            continue;
          }
          const text = JSON.stringify(rows);
          expect(
            [...old].filter((fingerprint) => text.includes(fingerprint)),
            name,
          ).toEqual([]);
        }
        await expectReadable(first, "dan");
        await expectReadable(first, "ana");
        const bobForgotten = (await first.app.forget("bob")).eventIds;
        await first.app.runUntilIdle();
        await expectForgottenIn(first, "bob");
        await first.app.stop();

        // The copy holds the keys the reseal replaced: the ledger names them with bob's.
        const restored = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
        );
        await restored.app.runUntilIdle();
        expect(await forgettings(restored.app, "bob")).toEqual(bobForgotten);
        await expectForgottenIn(restored, "bob");
        await expectReadable(restored, "dan");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // The kinds of event the storage's catalogue holds, each as `aggregateType.type@schemaVersion`.
    const catalogueOf = async (storage: Adapter): Promise<readonly string[]> => {
      const stores = await storage.createStorage();
      try {
        return (await stores.eventStore.types())
          .map(
            ({ aggregateType, type, schemaVersion }) => `${aggregateType}.${type}@${schemaVersion}`,
          )
          .sort();
      } finally {
        await stores.close();
      }
    };

    it(
      "restores the catalogue of event types with the copy, and records again a kind an append writes after it",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        const opened = openedAs(first.app.config.storage);
        const copied = await catalogueOf(opened);
        expect(copied).toContain("customer.CustomerRegistered@1");
        expect(copied).not.toContain("customer.CustomerNoted@1");
        // ana's note falls due after the copy, and completes her onboarding: kinds the copy does
        // not hold.
        clock.advance(NOTE_DELAY_MS);
        await first.app.runUntilIdle();
        const written = await catalogueOf(opened);
        expect(written).toContain("customer.CustomerNoted@1");
        expect(written.length).toBeGreaterThan(copied.length);
        await first.app.stop();

        // Read through the adapter an app opened, which holds the key of a file the tenant's key
        // encrypts.
        const restored = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
        );
        const reopened = openedAs(restored.app.config.storage);
        expect(await catalogueOf(reopened)).toEqual(copied);
        await restored.app.runUntilIdle();
        expect(await catalogueOf(reopened)).toEqual(written);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "restores with the copy the marks event types were seen with, how far each was sealed, and the kinds that opened a stream, and records again a set seen after it",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        const registered = { aggregateType: "customer", type: "CustomerRegistered" };
        const record = async (storage: Adapter, fingerprint: string): Promise<void> => {
          const stores = await storage.createStorage();
          try {
            await stores.eventStore.recordMarks({
              marks: [{ ...registered, fingerprint, marks: null }],
              at: "2026-01-01T00:00:00.000Z",
            });
          } finally {
            await stores.close();
          }
        };
        const seen = async (storage: Adapter): Promise<unknown> => {
          const stores = await storage.createStorage();
          try {
            return {
              marks: (await stores.eventStore.marksOf(registered)).map(
                ({ fingerprint }) => fingerprint,
              ),
              openings: (await stores.eventStore.types())
                .filter(({ opened }) => opened)
                .map(
                  ({ aggregateType, type, schemaVersion }) =>
                    `${aggregateType}.${type}@${schemaVersion}`,
                )
                .sort(),
            };
          } finally {
            await stores.close();
          }
        };
        // A type no module of the app names, so no walk of it seals under its set.
        const archived = { aggregateType: "archive", type: "Archived", fingerprint: "kept" };
        const seal = async (storage: Adapter, through: number): Promise<void> => {
          const stores = await storage.createStorage();
          try {
            await stores.eventStore.recordMarks({
              marks: [{ ...archived, marks: null }],
              at: "2026-01-01T00:00:00.000Z",
            });
            await stores.eventStore.recordSealed({ sets: [archived], through });
          } finally {
            await stores.close();
          }
        };
        const sealedThrough = async (storage: Adapter): Promise<unknown> => {
          const stores = await storage.createStorage();
          try {
            return (await stores.eventStore.marksOf(archived)).map((set) => set.sealedThrough);
          } finally {
            await stores.close();
          }
        };
        const opened = openedAs(first.app.config.storage);
        // The set the start recorded for the type comes first.
        const { marks: started } = (await seen(opened)) as { readonly marks: readonly string[] };
        expect(started).toHaveLength(1);
        await record(opened, "before");
        await seal(opened, 5);
        await target.backUp();
        await seal(opened, 9);
        expect(await sealedThrough(opened)).toEqual([9]);
        const copied = await seen(opened);
        expect(copied).toMatchObject({
          marks: [...started, "before"],
          openings: expect.arrayContaining(["customer.CustomerRegistered@1"]),
        });
        await record(opened, "after");
        expect(await seen(opened)).toMatchObject({ marks: [...started, "before", "after"] });
        await first.app.stop();

        const restored = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
        );
        const reopened = openedAs(restored.app.config.storage);
        expect(await seen(reopened)).toEqual(copied);
        expect(await sealedThrough(reopened)).toEqual([5]);
        await record(reopened, "after");
        expect(await seen(reopened)).toMatchObject({ marks: [...started, "before", "after"] });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "files answers under the database's key a copy from before a reseal holds, once a restore of it is found",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        await first.app.rotateTenantKey({ reseal: true });
        await first.app.runUntilIdle();
        // A generation written after the copy, which tells the copy apart once it is back.
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        await target.restore(openedAs(first.app.config.storage));
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        const { email, name } = valuesOf("dan");
        const register = () =>
          first.commands.registerCustomer?.(
            { customerId: "dan", email, name },
            { idempotencyKey: "register-dan" },
          );
        const answer = await register();
        await first.app.runUntilIdle();
        // Past the time this instance takes what the store says as true: it holds no other key.
        clock.advance(UNWRAPPED_KEY_TTL_MS);
        expect(await register()).toEqual(answer);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // A copy taken by a version that filed answers by the caller's key itself, in the clear: the
    // app files it under the key's HMAC, erased, before a retry of it can run the command again.
    const earlierAnswerScenario = async (restoring: "hot" | "at start"): Promise<void> => {
      const target = await create();
      const clock = createFixedClock(START);
      const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
      await write(first, "ana");
      const stores = await openedAs(first.app.config.storage).createStorage();
      await stores.idempotencyStore.put({
        key: "earlier-1",
        answer: {
          fingerprint: "fp",
          outcome: { aggregateType: "customer", aggregateId: "zed", version: 1 },
        },
        expiresAt: new Date(START.getTime() + 86_400_000).toISOString(),
        persons: [],
        now: clock.now(),
      });
      await stores.checkpointStore.remove(EARLIER_ANSWERS_FILED);
      await stores.close();
      await target.backUp();
      // What the app writes after the copy is how a restore under it is found.
      await write(first, "bob");
      if (restoring === "at start") await first.app.stop();
      const storage = await target.restore(
        restoring === "hot" ? openedAs(first.app.config.storage) : undefined,
      );
      clock.advance(60_000);
      const restored =
        restoring === "hot"
          ? first
          : await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
      await restored.app.runUntilIdle();
      const { email, name } = valuesOf("zed");
      await expect(
        restored.commands.registerCustomer?.(
          { customerId: "zed", email, name },
          { idempotencyKey: "earlier-1" },
        ),
      ).rejects.toMatchObject({ code: "IDEMPOTENT_ANSWER_ERASED" });
      expect(
        (await restored.app.events.read({ limit: 1_000 })).filter(
          (event) => event.aggregateId === "zed",
        ),
      ).toEqual([]);
      const after = await openedAs(restored.app.config.storage).createStorage();
      const kept = await after.idempotencyStore.list({ now: clock.now() });
      await after.close();
      expect(JSON.stringify(kept)).not.toContain("earlier-1");
    };

    it(
      "files under its key's HMAC, before a retry runs it, an answer a restored copy kept by the key itself",
      async () => {
        await earlierAnswerScenario("at start");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "files under its key's HMAC an answer a copy restored under the running app kept by the key itself",
      async () => {
        await earlierAnswerScenario("hot");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "deletes, from a copy restored from before forgetTenant, the fields kept in the clear before anything reads them",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: clear,
        });
        await write(first, "ana");
        expect(
          await (
            first.queries as unknown as Record<string, (payload: unknown) => unknown>
          ).contactOf?.({ customerId: "ana" }),
        ).toEqual({ customerId: "ana", email: valuesOf("ana").email });
        await target.backUp();
        await first.app.forgetTenant(DEFAULT_TENANT);
        await expectTenantForgotten(openedAs(first.app.config.storage), {
          values: [valuesOf("ana").email],
        });
        await first.app.stop();

        const storage = await target.restore();
        clock.advance(60_000);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: clear,
        });
        await expect(
          (
            restored.queries as unknown as Record<string, (payload: unknown) => unknown>
          ).contactOf?.({ customerId: "ana" }),
        ).rejects.toThrow(TenantForgottenError);
        await expectTenantForgotten(openedAs(restored.app.config.storage), {
          values: [valuesOf("ana").email],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "keeps a copy restored from before forgetTenant unreadable, and forgets the tenant again in it at the start",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await write(first, "bob");
        await target.backUp();
        await first.app.forgetTenant(DEFAULT_TENANT);
        await first.app.stop();

        const storage = await target.restore();
        const values = ["ana", "bob"].flatMap((person) => Object.values(valuesOf(person)));
        // The copy still holds the persons' keys, wrapped under a tenant key that no longer exists,
        // and the read model's fields not marked personal, in the clear until the next start.
        // A file encrypted under the tenant's keys opens to nothing but the app.
        if (storage.encryptedFile === undefined) {
          const before = await expectTenantForgotten(storage, { values }).catch(
            (error: unknown) => error,
          );
          expect(before).toBeInstanceOf(TenantNotForgottenError);
          const { found, problems } = before as TenantNotForgottenError;
          expect(problems).toEqual(
            expect.arrayContaining([expect.stringContaining("is not marked forgotten")]),
          );
          expect(found.map(({ value }) => value).sort()).toEqual(
            ["ana", "bob"]
              .flatMap((person) => [valuesOf(person).email, valuesOf(person).name])
              .sort(),
          );
          expect(new Set(found.map(({ store }) => store)).size).toBe(1);
          expect(found[0]?.store).toMatch(/rm_customers$/);
        }

        clock.advance(60_000);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await expect(
          restored.commands.registerCustomer?.({
            customerId: "cy",
            email: valuesOf("cy").email,
            name: valuesOf("cy").name,
          }),
        ).rejects.toThrow(TenantForgottenError);
        await expect(restored.app.exportPersonalData("ana")).rejects.toThrow(TenantForgottenError);
        await expectTenantForgotten(openedAs(restored.app.config.storage), { values });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "reconciles at the start after a restore whatever the copy says of a failed reconciliation",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        // A reconciliation fails, and its hold is in the copy.
        state.failing = true;
        clock.advance(RECONCILE_EVERY_MS);
        await first.app.runUntilIdle();
        expect(await first.app.getLag()).toMatchObject({ forgetLedger: { reconciled: false } });
        await target.backUp();
        state.failing = false;
        const anaForgotten = (await first.app.forget("ana")).eventIds;
        await first.app.runUntilIdle();
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(restored.app, "ana")).toEqual(anaForgotten);
        expect(await restored.app.getLag()).toMatchObject({ forgetLedger: { reconciled: true } });
        await expectForgottenIn(restored, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "forgets again whoever a restore under an instance that runs no worker brings back",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const web = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          role: "web",
        });
        web.app.start();
        await write(web, "ana");
        await target.backUp();
        const anaForgotten = (await web.app.forget("ana")).eventIds;
        await web.app.catchUpReadModels();
        await expectForgottenIn(web, "ana");
        await target.restore(openedAs(web.app.config.storage));
        clock.advance(GENERATION_INTERVAL_MS);
        // Its watch reconciles and catches the read models up by itself.
        await vi.waitFor(
          async () => {
            expect(await forgettings(web.app, "ana")).toEqual(anaForgotten);
            await expectForgottenIn(web, "ana");
          },
          { timeout: BACKGROUND_WAIT_MS },
        );
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // A tally of the app that declares no personal data, handled through.
    const tally = async ({ app, commands }: Started, tallyId: string): Promise<void> => {
      await commands.tally?.({ tallyId });
      await app.runUntilIdle();
    };

    it(
      "refuses to start without a forget ledger an app that declares personal data, and counts once a restore an operator declares of one that declares none",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        await expect(start(target.storage, null, BEFORE_ROTATION, clock)).rejects.toThrow(
          "The registry marks fields personal() or person(), so runtime.personalData.forgetLedger is required",
        );
        const options = { registry: unmarked };
        const first = await start(target.storage, null, BEFORE_ROTATION, clock, options);
        await tally(first, "t-1");
        await target.backUp();
        await tally(first, "t-2");
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, null, BEFORE_ROTATION, clock, options);
        // Nothing outside the database says it went back; a restore made in place counted itself,
        // and declaring it after counts it no more, nor does declaring it again.
        expect((await restored.app.status()).restoresFound).toBeLessThanOrEqual(1);
        await restored.app.restored();
        expect((await restored.app.status()).restoresFound).toBe(1);
        await restored.app.restored();
        expect((await restored.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "ends in the copy what the retention ended of a person forgotten there, who came back after it",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const options = { retention: "30d" } as const;
        const open = (storage: Adapter) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, options);
        const first = await open(target.storage);
        await write(first, "ana");
        await first.app.forget("ana");
        const { email, name, note } = valuesOf("ana");
        await first.commands.noteCustomer?.({ customerId: "ana", note }, { delay: "5000d" });
        await first.app.runUntilIdle();
        await target.backUp();
        await first.commands.registerCustomer?.({ customerId: "ana", email, name });
        await first.app.runUntilIdle();
        // Her process times out first, which is activity of hers.
        for (const days of [8, 31]) {
          clock.advance(days * 24 * 60 * 60_000);
          await first.app.runUntilIdle();
        }
        await expectForgottenIn(first, "ana");
        const forgotten = await forgettings(first.app, "ana");
        expect(forgotten).toHaveLength(2);
        await first.app.stop();

        const restored = await open(await target.restore());
        expect(await forgettings(restored.app, "ana")).toEqual(forgotten);
        await expectForgottenIn(restored, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts once, in a copy restored from before a forgetting, the recipient it took the person off, as it commits again",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const options = { registry: withMailer(registry) };
        const counted = async ({ app }: Started) => {
          const stores = await openedAs(app.config.storage).createStorage();
          try {
            return await stores.recipients.forgottenCounts();
          } finally {
            await stores.close();
          }
        };
        const first = await start(
          target.storage,
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
          options,
        );
        for (const person of ["ana", "bob"]) await write(first, person);
        await target.backUp();
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        const mailchimp = {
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
          status: "disclosed",
          persons: 1,
        };
        const expected = [
          { ...mailchimp, category: null },
          { ...mailchimp, category: "default" },
        ];
        expect(await counted(first)).toEqual(expect.arrayContaining(expected));
        expect(await counted(first)).toHaveLength(2);
        await first.app.stop();

        const restored = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
          options,
        );
        await restored.app.runUntilIdle();
        await expectForgottenIn(restored, "ana");
        expect(await counted(restored)).toEqual(expect.arrayContaining(expected));
        expect(await counted(restored)).toHaveLength(2);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // Of an app that declared a mailer after the copy was taken, and chose another provider since.
    const mailersOf = async (restoring: "hot" | "at start"): Promise<void> => {
      const target = await create();
      const clock = createFixedClock(START);
      const mailed = (storage: Adapter, mailer: string) =>
        start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: withTwoMailers(registry),
          mailer,
        });
      const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
      for (const person of ["ana", "bob"]) await write(first, person);
      await target.backUp();
      await first.app.stop();
      const declared = await mailed(target.storage, "mailchimp");
      await declared.app.runUntilIdle();
      await declared.app.stop();
      let running = await mailed(target.storage, "brevo");
      await running.app.runUntilIdle();
      if (restoring === "hot") {
        await target.restore(openedAs(running.app.config.storage));
        await running.app.restored();
      } else {
        await running.app.stop();
        running = await mailed(await target.restore(), "brevo");
      }
      expect(
        (await running.app.recipientsOf("bob")).map(({ implementation, status }) => [
          implementation,
          status,
        ]),
      ).toEqual([
        ["mailchimp", "presumed"],
        ["brevo", "declared"],
      ]);
      await running.app.forget("ana");
      const [forgotten] = (await running.app.events.read({ limit: 1_000 })).filter(
        ({ type, aggregateId }) => type === "PersonalDataForgotten" && aggregateId === "ana",
      );
      expect(forgotten?.payload).toMatchObject({
        recipients: [{ port: "customer.mailer", implementation: "mailchimp", presumed: true }],
      });
    };

    it(
      "presumes, in a copy restored from before a port was declared, the implementation it was first declared with",
      () => mailersOf("at start"),
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "presumes it in a copy restored under the running app",
      () => mailersOf("hot"),
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "commits at the restored start a forgetting the ledger recorded before a commit that never happened",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        const written = await openedAs(first.app.config.storage).createStorage();
        const key = await written.personalKeys.get("ana", "default");
        await written.close();
        // What a forget records before it commits, left alone by a process that stopped in between.
        const intention = {
          personId: "ana",
          categories: null,
          eventId: "019a6b1e-0000-7000-8000-00000000a7a0",
          forgottenAt: clock.now().toISOString(),
          reason: "requested" as const,
          fingerprints: key === null ? [] : [key.fingerprint],
        };
        await opened[0]?.append([intention]);
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(restored.app, "ana")).toEqual([intention.eventId]);
        await expectForgottenIn(restored, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // What a forget records before it commits: an intention, until the stream copies its commit.
    const intentionOf = async (started: Started, person: string, at: Date) => {
      const written = await openedAs(started.app.config.storage).createStorage();
      const key = await written.personalKeys.get(person, "default");
      await written.close();
      return {
        personId: person,
        categories: null,
        eventId: `019a6b1e-0000-7000-8000-${person.padStart(12, "0")}`,
        forgottenAt: at.toISOString(),
        reason: "requested" as const,
        fingerprints: key === null ? [] : [key.fingerprint],
        committed: false as const,
      };
    };

    it(
      "commits at the next start, counting no restore, a forgetting whose commit never happened",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        // Left alone by a process that stopped between the intention and the commit.
        const intention = await intentionOf(first, "ana", clock.now());
        await opened[0]?.append([intention]);
        await first.app.stop();

        clock.advance(FORGET_LEDGER_GRACE_MS);
        const next = await start(target.storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(next.app, "ana")).toEqual([intention.eventId]);
        await expectForgottenIn(next, "ana");
        expect((await next.app.status()).restoresFound).toBe(0);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "commits on a periodic round, counting no restore, a forgetting whose commit never happened",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        const intention = await intentionOf(first, "ana", clock.now());
        await opened[0]?.append([intention]);
        clock.advance(RECONCILE_EVERY_MS);
        await first.app.runUntilIdle();
        expect(await forgettings(first.app, "ana")).toEqual([intention.eventId]);
        await expectForgottenIn(first, "ana");
        expect((await first.app.status()).restoresFound).toBe(0);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts a restore, at the next start, for a forgetting whose commit the ledger holds and the database lost",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        // What the stream copies once a forgetting committed, of a database that lost it since
        // while nothing told the ledger's mark.
        const { committed: _, ...copied } = await intentionOf(first, "ana", clock.now());
        await opened[0]?.append([copied]);
        await first.app.stop();

        clock.advance(FORGET_LEDGER_GRACE_MS);
        const next = await start(target.storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(next.app, "ana")).toEqual([copied.eventId]);
        expect((await next.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts no restore more for a forgetting the ledger takes only after the restore that lost it was counted",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        // A forgetting committed after the copy, whose copy to the ledger, given up for its
        // timeout, lands only once the restore that lost it is counted and reconciled.
        const { committed: _, ...late } = await intentionOf(first, "ana", clock.now());
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        await first.app.stop();

        const storage = await target.restore();
        clock.advance(1);
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        expect((await restored.app.status()).restoresFound).toBe(1);
        await opened.at(-1)?.append([late]);
        await restored.app.stop();
        clock.advance(FORGET_LEDGER_GRACE_MS);
        const next = await start(storage, definition, BEFORE_ROTATION, clock);
        await next.app.runUntilIdle();
        expect(await forgettings(next.app, "ana")).toEqual([late.eventId]);
        expect((await next.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts a declared restore once, however often the declaration is made again after it failed or went through",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const declared = (started: Started, options?: { readonly again?: boolean }) =>
          started.app.restored(options);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await first.app.stop();

        // A copy of the database as it stood, which nothing but the operator can tell apart.
        const restored = await start(target.storage, definition, BEFORE_ROTATION, clock);
        expect((await restored.app.status()).restoresFound).toBe(0);
        // The mark the declaration raises is down: it fails, and counts nothing it cannot finish.
        state.marksFailing = true;
        await expect(restored.app.restored()).rejects.toThrow("the ledger's marks are down");
        state.marksFailing = false;
        expect(await restored.app.restored()).toEqual({ counted: true });
        expect((await restored.app.status()).restoresFound).toBe(1);
        expect(await declared(restored)).toEqual({ counted: false });
        await restored.app.stop();
        // Run again by an operator, as `bounda restored` is, before the database moved on.
        const again = await start(target.storage, definition, BEFORE_ROTATION, clock);
        expect(await declared(again)).toEqual({ counted: false });
        expect((await again.app.status()).restoresFound).toBe(1);
        // Told the database is a copy taken right then, it counts it.
        expect(await again.app.restored({ again: true })).toEqual({ counted: true });
        expect((await again.app.status()).restoresFound).toBe(2);
        expect(await declared(again)).toEqual({ counted: false });
        await expectReadable(again, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.each([
      ["the next pass", "once"],
      ["the start after a crash", "dead"],
    ] as const)(
      "handles by %s a declared restore that failed once it was counted, counting it once",
      async (_, mode) => {
        const target = await create();
        const clock = createFixedClock(START);
        const storage = downOnceCounted(target.storage, mode);
        const first = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await expect(first.app.restored()).rejects.toThrow("the database is down");
        clock.advance(GENERATION_INTERVAL_MS);
        const next =
          mode === "once"
            ? first
            : await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await next.app.runUntilIdle();
        expect((await next.app.status()).restoresFound).toBe(1);
        // Handled: declared again where that left the database, it counts nothing.
        expect(await next.app.restored()).toEqual({ counted: false });
        await expectReadable(next, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "forgets again whom a copy restored under the running app brought back, though its declaration failed once it was counted",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const storage = downOnceCounted(target.storage, "once");
        const first = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob"]) await write(first, person);
        await target.backUp();
        clock.advance(1);
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await target.restore(openedAs(first.app.config.storage));
        await expect(first.app.restored()).rejects.toThrow("the database is down");
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        await expectForgottenIn(first, "ana");
        await expectReadable(first, "bob");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // Where the database stands, as an intention keeps it.
    const reachedOf = async (started: Started) => {
      const written = await openedAs(started.app.config.storage).createStorage();
      try {
        return {
          position: await written.eventStore.lastPosition(),
          generation: await written.checkpointStore.get(RESTORE_GENERATION),
        };
      } finally {
        await written.close();
      }
    };

    it.skipIf(!hot)(
      "counts once, at the next start, a restore under the running app whose only witness stopped before it looked again",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        // The copy lacks bob, whom only this instance saw, and nothing else.
        await write(first, "bob");
        await target.restore(openedAs(first.app.config.storage));
        await first.app.stop();
        const next = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        expect((await next.app.status()).restoresFound).toBe(1);
        await next.app.stop();
        const again = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        expect((await again.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "counts, at a pass of an instance that saw nothing of what a restore under it lost, the restore another instance's stop left in the ledger",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        const second = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await second.app.runUntilIdle();
        await target.backUp();
        await write(first, "bob");
        await target.restore(openedAs(first.app.config.storage));
        await first.app.stop();
        await second.app.runUntilIdle();
        expect((await second.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts once a restore found by a start the ledger's entries could not be read for, which a later start reconciles",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        const anaForgotten = (await first.app.forget("ana")).eventIds;
        await first.app.runUntilIdle();
        await first.app.stop();

        const storage = await target.restore();
        state.entriesFailing = true;
        // Found before the reconciliation, which fails the start.
        await expect(start(storage, definition, BEFORE_ROTATION, clock)).rejects.toThrow(
          ForgetLedgerUnreconciledError,
        );
        state.entriesFailing = false;
        const reconciled = await start(storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(reconciled.app, "ana")).toEqual(anaForgotten);
        expect((await reconciled.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts at the start a restore that lost a forgetting committed a moment before, while the ledger's mark took nothing",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        state.marksFailing = true;
        await first.app.forget("ana");
        await first.app.stop();
        state.marksFailing = false;

        // A committed entry's commit came before it: no grace waits for it, so a forgetting made
        // again before the grace ended cannot hide the restore.
        const storage = await target.restore();
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        expect((await restored.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts every restore found, past one counted on a copy a later restore took back",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        await write(first, "bob");
        await first.app.stop();
        const once = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
        );
        expect((await once.app.status()).restoresFound).toBe(1);
        await once.app.stop();
        // The same copy again: it holds no count, and the ledger holds one.
        const twice = await start(
          await target.restore(),
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
        );
        expect((await twice.app.status()).restoresFound).toBe(2);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts a restore that lost a committed forgetting whose person an earlier intention forgot again first",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        // A forgetting of ana that never committed, before the one that did.
        const earlier = await intentionOf(first, "ana", new Date(START.getTime() - 2 * 60_000));
        await opened[0]?.append([earlier]);
        state.marksFailing = true;
        await first.app.forget("ana");
        await first.app.stop();
        state.marksFailing = false;

        clock.advance(FORGET_LEDGER_GRACE_MS);
        const restored = await start(await target.restore(), definition, BEFORE_ROTATION, clock);
        expect(await forgettings(restored.app, "ana")).toEqual([earlier.eventId]);
        expect((await restored.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts at the start a restore an intention written past the copy tells, though it forgets nobody again yet",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        await write(first, "bob");
        // Left by a process that stopped between the intention and the commit, past the copy.
        await opened[0]?.append([
          { ...(await intentionOf(first, "bob", clock.now())), reached: await reachedOf(first) },
        ]);
        state.marksFailing = true;
        await first.app.stop();
        state.marksFailing = false;

        const restored = await start(await target.restore(), definition, BEFORE_ROTATION, clock);
        expect((await restored.app.status()).restoresFound).toBe(1);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts, in an app with no personal data and no ledger, a restore an operator declares of a copy taken after the last one was handled",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const options = { registry: unmarked };
        const first = await start(target.storage, null, BEFORE_ROTATION, clock, options);
        await tally(first, "t-1");
        await first.app.restored();
        expect((await first.app.status()).restoresFound).toBe(1);
        // Written to, copied, written to again, then put back to the copy.
        await tally(first, "t-2");
        await target.backUp();
        await tally(first, "t-3");
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, null, BEFORE_ROTATION, clock, options);
        await restored.app.restored();
        expect((await restored.app.status()).restoresFound).toBe(2);
        await restored.app.restored();
        expect((await restored.app.status()).restoresFound).toBe(2);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "counts a restore the ledger tells after one was handled, though the database stands where that one left it",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await first.app.restored();
        expect((await first.app.status()).restoresFound).toBe(1);
        // A forgetting committed since, which the database lost while nothing told the mark.
        clock.advance(1);
        const { committed: _, ...copied } = await intentionOf(first, "ana", clock.now());
        await opened[0]?.append([copied]);
        await first.app.stop();

        clock.advance(FORGET_LEDGER_GRACE_MS);
        const next = await start(target.storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(next.app, "ana")).toEqual([copied.eventId]);
        expect((await next.app.status()).restoresFound).toBe(2);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "restricts again whoever a restore brings back unrestricted, and lifts again whoever it brings back restricted, each change once, with its id",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob", "cy"]) await write(first, person);
        await first.app.restrict("bob", { ground: "objection-pending" });
        await target.backUp();
        const anaRestricted = (await first.app.restrict("ana", { ground: "legal-claims" }))
          .eventIds;
        const bobLifted = (await first.app.unrestrict("bob", { notice: "given" })).eventIds;
        const cyAnnounced = (await first.app.unrestrict("cy", { notice: "given" })).eventIds;
        expect(cyAnnounced).toEqual([]);
        await first.app.runUntilIdle();
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await restored.app.runUntilIdle();
        const changes = (await restored.app.events.read({ limit: 1_000 })).filter(
          (event) => event.aggregateType === "bounda" && event.type !== "PersonalDataForgotten",
        );
        expect(changes.map(({ id }) => id)).toEqual([
          expect.any(String),
          ...anaRestricted,
          ...bobLifted,
        ]);
        expect(await restored.queries.getCustomer?.({ customerId: "ana" })).toBeNull();
        await expectReadable(restored, "bob");
        await expectReadable(restored, "cy");
        expect((await restored.app.exportPersonalData("ana")).restrictions).toEqual([
          { ground: "legal-claims", categories: null, since: START.toISOString() },
        ]);
        await expect(
          restored.commands.confirmCustomer?.({ customerId: "ana" }),
        ).rejects.toMatchObject({ code: "PROCESSING_RESTRICTED" });
        await restored.app.stop();

        const again = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock);
        await again.app.runUntilIdle();
        expect(
          (await again.app.events.read({ limit: 1_000 })).filter(
            (event) => event.aggregateType === "bounda" && event.type !== "PersonalDataForgotten",
          ),
        ).toHaveLength(3);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "commits at the restored start every restriction the ledger recorded before a commit that never happened, beside the one the person holds already, and none a lift committed and took",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        for (const person of ["ana", "bob", "cy"]) await write(first, person);
        const intention = (personId: string, eventId: string, minute: number) => ({
          personId,
          categories: null,
          eventId,
          forgottenAt: new Date(START.getTime() + minute * 60_000).toISOString(),
          reason: "requested" as const,
          committed: false as const,
          restriction: {
            type: "ProcessingRestricted" as const,
            payload: {
              personId,
              ground: "accuracy-contested" as const,
              categories: null,
              callsOff: [],
              restrictions: [
                {
                  ground: "accuracy-contested" as const,
                  categories: null,
                  since: new Date(START.getTime() + minute * 60_000).toISOString(),
                },
              ],
            },
          },
        });
        // Each was left by a process that stopped before its commit. Ana's alone; bob's before a
        // restriction and a lift, which commits it and takes it with the rest, as the copy holds;
        // cy's beside the same restriction asked again, which the copy holds too.
        await opened[0]?.append([
          intention("ana", "019a6b1e-0000-7000-8000-00000000a7a1", -2),
          intention("bob", "019a6b1e-0000-7000-8000-00000000a7a2", -2),
          intention("cy", "019a6b1e-0000-7000-8000-00000000a7a3", 1),
        ]);
        const bobRestricted = (await first.app.restrict("bob", { ground: "objection-pending" }))
          .eventIds;
        const bobLifted = (await first.app.unrestrict("bob", { notice: "given" })).eventIds;
        const cyRestricted = (await first.app.restrict("cy", { ground: "accuracy-contested" }))
          .eventIds;
        await target.backUp();
        await first.app.stop();
        clock.advance(5 * 60_000);

        const storage = await target.restore();
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        await restored.app.runUntilIdle();
        const changesOf = async (person: string) =>
          (await restored.app.events.read({ limit: 1_000 }))
            .filter((event) => event.aggregateType === "bounda" && event.aggregateId === person)
            .map(({ id }) => id);
        expect(await restored.queries.getCustomer?.({ customerId: "ana" })).toBeNull();
        await expectReadable(restored, "bob");
        expect(await changesOf("bob")).toEqual([
          ...bobRestricted,
          "019a6b1e-0000-7000-8000-00000000a7a2",
          ...bobLifted,
        ]);
        expect((await restored.app.exportPersonalData("cy")).restrictions).toEqual([
          { ground: "accuracy-contested", categories: null, since: START.toISOString() },
        ]);
        expect(await changesOf("cy")).toEqual([
          ...cyRestricted,
          "019a6b1e-0000-7000-8000-00000000a7a3",
        ]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "commits at the restored start the restriction the ledger never saw commit, and not the lift it never saw commit before it: the person stays restricted",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const open = async (storage: Adapter) => {
          const app = await createApp({
            registry: categorized,
            config: {
              storage,
              runtime: {
                personalData: {
                  keyWrapper: BEFORE_ROTATION,
                  tenantKeys,
                  forgetLedger: { store: definition, reconcileEvery: RECONCILE_EVERY_MS },
                },
              },
            },
            clock,
            env,
          });
          stops.push(() => app.stop());
          return app;
        };
        const first = await open(target.storage);
        await (first.commands as unknown as Commands).billCustomer?.({
          customerId: "dee",
          ...billOf("dee"),
        });
        const day = (n: number) =>
          new Date(START.getTime() - (5 - n) * 24 * 60 * 60_000).toISOString();
        const change = (n: number, restriction: LedgerRestriction, seen: boolean) => ({
          personId: "dee",
          categories: null,
          eventId: `019a6b1e-0000-7000-8000-00000000a7b${n}`,
          forgottenAt: day(n),
          reason: "requested" as const,
          ...(seen ? {} : { committed: false as const }),
          restriction,
        });
        const claims = (categories: readonly string[], since: string) => ({
          ground: "legal-claims" as const,
          categories,
          since,
        });
        const restricted = (
          ground: RestrictionGround,
          categories: readonly string[] | null,
          restrictions: readonly ProcessingRestriction[],
        ): LedgerRestriction => ({
          type: "ProcessingRestricted",
          payload: { personId: "dee", ground, categories, callsOff: [], restrictions },
        });
        // Legal claims restricted by category on two days, the first category lifted on the third
        // and accuracy contested on the fourth: the ledger saw the first two commit, and the lift
        // may never have.
        await opened[0]?.append([
          change(1, restricted("legal-claims", ["invoices"], [claims(["invoices"], day(1))]), true),
          change(
            2,
            restricted("legal-claims", ["marketing"], [claims(["invoices", "marketing"], day(1))]),
            true,
          ),
          change(
            3,
            {
              type: "ProcessingRestrictionLifted",
              payload: {
                personId: "dee",
                grounds: ["legal-claims"],
                categories: ["invoices"],
                lifts: [],
                restrictions: [claims(["marketing"], day(2))],
              },
            },
            false,
          ),
          change(
            4,
            restricted("accuracy-contested", null, [
              { ground: "accuracy-contested", categories: null, since: day(4) },
              claims(["marketing"], day(2)),
            ]),
            false,
          ),
        ]);
        await target.backUp();
        await first.stop();

        const restored = await open(await target.restore());
        await restored.runUntilIdle();
        expect((await restored.exportPersonalData("dee")).restrictions).toEqual([
          { ground: "accuracy-contested", categories: null, since: day(4) },
          { ground: "legal-claims", categories: ["invoices", "marketing"], since: day(1) },
        ]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "does not start on a restored copy a ledger cannot read, and applies the whole restore once it can",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await write(first, "bob");
        await target.backUp();
        const anaForgotten = (await first.app.forget("ana")).eventIds;
        const bobForgotten = (await first.app.forget("bob")).eventIds;
        await first.app.runUntilIdle();
        await first.app.stop();

        const storage = await target.restore();
        state.failing = true;
        await expect(start(storage, definition, BEFORE_ROTATION, clock)).rejects.toThrow(
          ForgetLedgerUnreconciledError,
        );
        state.failing = false;
        const restored = await start(storage, definition, BEFORE_ROTATION, clock);
        expect(await forgettings(restored.app, "ana")).toEqual(anaForgotten);
        expect(await forgettings(restored.app, "bob")).toEqual(bobForgotten);
        await expectForgottenIn(restored, "ana");
        await expectForgottenIn(restored, "bob");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "forgets again only the categories a partial forgetting named, and keeps readable what the law keeps",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = async (storage: Adapter) => {
          const app = await createApp({
            registry: categorized,
            config: {
              storage,
              runtime: {
                personalData: {
                  keyWrapper: BEFORE_ROTATION,
                  tenantKeys,
                  forgetLedger: { store: target.forgetLedger, reconcileEvery: RECONCILE_EVERY_MS },
                },
              },
            },
            clock,
            env,
          });
          stops.push(() => app.stop());
          return app;
        };
        const read = async (app: BoundaApp, person: string) =>
          (await app.exportPersonalData(person)).events[0]?.data;
        const first = await open(target.storage);
        const commands = first.commands as unknown as Commands;
        for (const person of ["ana", "bob"]) {
          await commands.billCustomer?.({ customerId: person, ...billOf(person) });
        }
        await target.backUp();
        // Ana withdraws her consent to the newsletter; bob is forgotten as a whole.
        const anaForgotten = (await first.forget("ana", { categories: ["marketing"] })).eventIds;
        const bobForgotten = (await first.forget("bob")).eventIds;
        await first.runUntilIdle();
        await first.stop();

        const storage = await target.restore();
        const restored = await open(storage);
        expect(await forgettings(restored, "ana")).toEqual(anaForgotten);
        expect(await forgettings(restored, "bob")).toEqual(bobForgotten);
        const ana = billOf("ana");
        const bob = billOf("bob");
        expect(await read(restored, "ana")).toEqual({
          newsletter: null,
          taxId: ana.taxId,
          name: ana.name,
        });
        expect(await read(restored, "bob")).toEqual({
          newsletter: null,
          taxId: bob.taxId,
          name: null,
        });
        await expectForgotten(openedAs(restored.config.storage), "ana", {
          categories: ["marketing"],
          values: [ana.newsletter],
        });
        await expectForgotten(openedAs(restored.config.storage), "bob", {
          values: [bob.newsletter, bob.name],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    const taxIdOf = async ({ app }: Started, person: string): Promise<unknown> =>
      (await app.exportPersonalData(person)).events[0]?.data.taxId;

    it(
      "applies again a forgetting made under a declaration nobody accepted as the one accepted has it, destroying nothing more",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, chosen: Registry) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: chosen });
        const first = await open(target.storage, categorized);
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await target.backUp();
        await first.app.stop();
        const redeployed = await open(target.storage, unexempted);
        await redeployed.app.forget("ana");
        await redeployed.app.runUntilIdle();
        await redeployed.app.stop();

        const restored = await open(await target.restore(), unexempted);
        await restored.app.runUntilIdle();
        expect(await restored.app.personalDataChanges()).toMatchObject([{ category: "invoices" }]);
        expect(await taxIdOf(restored, "ana")).toBe(billOf("ana").taxId);
        expect(await restored.app.previewPersonalDataChanges()).toMatchObject({
          changes: [{ category: "invoices", persons: 1, restricted: 0, recipients: [] }],
          behind: 0,
        });
        await restored.app.acceptPersonalDataChanges();
        await restored.app.runUntilIdle();
        expect(await taxIdOf(restored, "ana")).toBeNull();
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "does not ask again for what was accepted after the copy was taken",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, chosen: Registry) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: chosen });
        const first = await open(target.storage, categorized);
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await target.backUp();
        await first.app.stop();
        clock.advance(60_000);
        const redeployed = await open(target.storage, unexempted);
        await redeployed.app.acceptPersonalDataChanges();
        await redeployed.app.forget("ana");
        await redeployed.app.runUntilIdle();
        expect(await taxIdOf(redeployed, "ana")).toBeNull();
        await redeployed.app.stop();

        const restored = await open(await target.restore(), unexempted);
        await restored.app.runUntilIdle();
        expect(await restored.app.personalDataChanges()).toEqual([]);
        expect(await taxIdOf(restored, "ana")).toBeNull();
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "takes where a walk the database finished after the copy was taken went what that walk had yet to reach, once, whatever starts come before its own ends",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const persons = ["ana", "bob", "cho"] as const;
        const open = (storage: Adapter, category: Parameters<typeof billedIn>[0]) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
            registry: billedIn(category),
          });
        // Where each newsletter address is, and the field as the database accepted it.
        const held = async ({ app }: Started) => {
          const stores = await openedAs(app.config.storage).createStorage();
          try {
            const events = await stores.eventStore.readAll({ afterPosition: 0, limit: 1_000 });
            const billed = persons.map((person) => {
              const event = events.find(({ aggregateId }) => aggregateId === person);
              if (event === undefined) throw new Error(`${person} was billed nothing`);
              const { newsletter } = event.payload as {
                newsletter: { $personal: { category?: string } };
              };
              return { position: event.position, category: newsletter.$personal.category };
            });
            const fields = Object.entries((await stores.acceptedDeclaration.get())?.fields ?? {});
            const field = fields.find(([id]) => id.endsWith(":newsletter"))?.[1];
            return { billed, field, categories: billed.map(({ category }) => category) };
          } finally {
            await stores.close();
          }
        };
        const first = await open(target.storage, "trial");
        for (const person of persons) {
          await first.commands.billCustomer?.({ customerId: person, ...billOf(person) });
        }
        await first.app.runUntilIdle();
        const [ana, bob] = (await held(first)).billed;
        await first.app.stop();
        clock.advance(60_000);
        // The walk to what keeps for longer took the first address, and the copy was taken.
        const cut = await open(stoppingPast(target.storage, ana?.position ?? 0), "invoices");
        await cut.app.runUntilIdle().catch(() => undefined);
        expect((await held(cut)).categories).toEqual(["invoices", "trial", "trial"]);
        await target.backUp();
        await cut.app.stop();
        clock.advance(60_000);
        const finishing = await open(target.storage, "invoices");
        await finishing.app.runUntilIdle();
        expect((await held(finishing)).categories).toEqual(["invoices", "invoices", "invoices"]);
        await finishing.app.stop();

        // Under code that marks it where less is kept, which the database would ask about.
        const copy = await target.restore();
        const starts: unknown[] = [];
        for (const _ of persons) {
          // Past the lease the last walk that stopped holds.
          clock.advance(BACKFILL_LEASE_MS);
          const again = await open(stoppingPast(copy, bob?.position ?? 0), "marketing");
          await again.app.runUntilIdle().catch(() => undefined);
          const { field, categories } = await held(again);
          expect(categories).toEqual(["invoices", "invoices", "trial"]);
          starts.push(field);
          await again.app.stop();
        }
        expect(starts[0]).toMatchObject({ categories: ["invoices", "marketing"] });
        expect(starts).toEqual([starts[0], starts[0], starts[0]]);
        clock.advance(BACKFILL_LEASE_MS);
        const restored = await open(copy, "marketing");
        await restored.app.runUntilIdle();
        expect((await held(restored)).categories).toEqual(["invoices", "invoices", "invoices"]);
        expect(await restored.app.personalDataChanges()).toMatchObject([
          { category: "marketing", moved: { from: "invoices" } },
        ]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.each([
      {
        where: "in the clear, as before it was marked",
        from: newsletterAlone(false),
        to: newsletterAlone(true),
        last: newsletterAlone(true),
        forgottenFirst: false,
      },
      {
        // Kept by law through the forgetting, until its field moved to what keeps nothing past one.
        where: "under a key no entry named",
        from: billedIn("invoices"),
        to: billedIn("marketing"),
        last: billedIn("invoices"),
        forgottenFirst: true,
      },
    ])(
      "destroys what the database destroyed once its field had moved, where the copy holds it $where, though the process dies half way",
      async ({ from, to, last, forgottenFirst }) => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, chosen: Registry) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: chosen });
        const newsletterOf = async ({ app }: Started, person: string): Promise<unknown> =>
          (await app.exportPersonalData(person)).events[0]?.data.newsletter;
        const first = await open(target.storage, from);
        for (const person of ["ana", "bob"]) {
          await first.commands.billCustomer?.({ customerId: person, ...billOf(person) });
        }
        await first.app.runUntilIdle();
        await target.backUp();
        if (forgottenFirst) await first.app.forget("ana");
        await first.app.stop();
        clock.advance(60_000);
        const moved = await open(target.storage, to);
        await moved.app.acceptPersonalDataChanges();
        await moved.app.runUntilIdle();
        if (!forgottenFirst) await moved.app.forget("ana");
        // What the forgetting kept and nothing keeps any more goes at the retention's next pass.
        clock.advance(DAY_MS);
        await moved.app.runUntilIdle();
        const { newsletter } = billOf("ana");
        const { storage } = moved.app.config;
        await expectForgotten(openedAs(storage), "ana", { values: [newsletter] });
        await moved.app.stop();

        const copy = await target.restore();
        clock.advance(60_000);
        // It dies before it seals anything, as it applies the entries or as its walk goes.
        await open(stoppingPast(copy, 0), last)
          .then(async ({ app }) => {
            await app.runUntilIdle().catch(() => undefined);
            await app.stop();
          })
          .catch(() => undefined);
        clock.advance(BACKFILL_LEASE_MS);
        const restored = await open(copy, last);
        await restored.app.runUntilIdle();
        expect(JSON.stringify(await restored.app.exportPersonalData("ana"))).not.toContain(
          newsletter,
        );
        await expectForgotten(openedAs(restored.app.config.storage), "ana", {
          values: [newsletter],
        });
        expect(await newsletterOf(restored, "bob")).toBe(billOf("bob").newsletter);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.each([
      {
        what: "a value whose field moved, was renamed and moved to what keeps it less",
        from: "trial",
        deploys: [
          billedIn("invoices"),
          billedAs({ mailing: "invoices" }),
          billedAs({ mailing: "marketing" }),
        ],
        forgets: null,
        holds: { mailing: billOf("ana").newsletter },
        waits: 1,
      },
      {
        what: "the half the law keeps of a value whose field was split, and not the one forgotten",
        from: "marketing",
        deploys: [billedAs({ newsletter: "marketing", mailing: "invoices" })],
        forgets: "marketing",
        holds: { newsletter: null, mailing: billOf("ana").newsletter },
        waits: 0,
      },
    ] as const)(
      "holds $what since the copy, wherever a start dies",
      async ({ from, deploys, forgets, holds, waits }) => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, chosen: Registry) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: chosen });
        const seen = async ({ app }: Started) => ({
          data: (await app.exportPersonalData("ana")).events[0]?.data,
          waits: (await app.personalDataChanges()).length,
        });
        const last = deploys[deploys.length - 1] as Registry;
        let live = await open(target.storage, billedIn(from));
        await live.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await live.app.runUntilIdle();
        await target.backUp();
        for (const deployed of deploys) {
          await live.app.stop();
          clock.advance(60_000);
          live = await open(target.storage, deployed);
          await live.app.runUntilIdle();
        }
        if (forgets !== null) await live.app.forget("ana", { categories: [forgets] as never });
        await live.app.runUntilIdle();
        const { taxId, name } = billOf("ana");
        const expected = { data: { ...holds, taxId, name }, waits };
        expect(await seen(live)).toEqual(expected);
        await live.app.stop();
        // Past the days of where the copy has the first.
        clock.advance(8 * DAY_MS);

        for (let death: Death = { nth: 0, met: true }; death.met; ) {
          death = { nth: death.nth + 1, met: false };
          const copy = await target.restore();
          clock.advance(60_000);
          const dying = await open(dyingAt(copy, death), last).catch(() => null);
          await dying?.app.runUntilIdle().catch(() => undefined);
          await dying?.app.stop().catch(() => undefined);
          clock.advance(BACKFILL_LEASE_MS);
          const restored = await open(copy, last);
          await restored.app.runUntilIdle();
          expect(await seen(restored)).toEqual(expected);
          await restored.app.stop();
        }
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "keeps what the law kept of someone forgotten, its field moved in time to where it is kept longer, wherever a start dies",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const receipted = (category: "receipts" | "invoices"): Registry => {
          const { personalData, ...base } = billedIn(category as "invoices");
          const { invoices } = personalData?.categories ?? {};
          return {
            ...base,
            personalData: {
              ...personalData,
              categories: {
                ...personalData?.categories,
                receipts: { ...invoices, retention: "30d" },
              },
            },
          } as unknown as Registry;
        };
        const open = (storage: Adapter, category: "receipts" | "invoices") =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
            registry: receipted(category),
          });
        const seen = async ({ app }: Started) => {
          const [event] = (await app.exportPersonalData("ana")).events;
          return { data: event?.data, restricted: [...(event?.restricted ?? [])].sort() };
        };
        const { newsletter, taxId } = billOf("ana");
        const expected = {
          data: { newsletter, taxId, name: null },
          restricted: ["newsletter", "taxId"],
        };
        const first = await open(target.storage, "receipts");
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await first.app.runUntilIdle();
        clock.advance(28 * DAY_MS);
        await target.backUp();
        await first.app.forget("ana");
        await first.app.stop();
        clock.advance(60_000);
        const moved = await open(target.storage, "invoices");
        await moved.app.runUntilIdle();
        clock.advance(3 * DAY_MS);
        await moved.app.runUntilIdle();
        expect(await seen(moved)).toEqual(expected);
        await moved.app.stop();

        for (let death: Death = { nth: 0, met: true }; death.met; ) {
          death = { nth: death.nth + 1, met: false };
          const copy = await target.restore();
          clock.advance(60_000);
          const dying = await open(dyingAt(copy, death), "invoices").catch(() => null);
          await dying?.app.runUntilIdle().catch(() => undefined);
          await dying?.app.stop().catch(() => undefined);
          clock.advance(BACKFILL_LEASE_MS);
          const restored = await open(copy, "invoices");
          await restored.app.runUntilIdle();
          expect(await seen(restored)).toEqual(expected);
          await restored.app.stop();
        }
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.each([
      { where: "told of its commit after the later one's", moved: false },
      { where: "kept in the store the ledger moved from", moved: true },
    ])(
      "destroys what a forgetting destroyed before a later one the law keeps more from, the earlier $where, though the process dies half way",
      async ({ moved }) => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition: first, state } = faultyLedger(target.forgetLedger);
        const last = moved ? target.formerForgetLedger : first;
        const formers = moved ? [first] : [];
        const open = (storage: Adapter) =>
          start(storage, last, BEFORE_ROTATION, clock, { registry: billedIn("invoices"), formers });
        const { newsletter } = billOf("ana");

        const live = await start(target.storage, first, BEFORE_ROTATION, clock, {
          registry: billedIn("marketing"),
        });
        await live.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await live.app.runUntilIdle();
        await target.backUp();
        clock.advance(60_000);
        state.commitsFailing = !moved;
        await live.app.forget("ana");
        await live.app.stop();
        clock.advance(DAY_MS);
        // Her newsletter address is kept by law from here on, as her second bill has it.
        const later = await open(target.storage);
        await later.commands.billCustomer?.({ customerId: "ana", ...billOf("ana again") });
        state.commitsFailing = false;
        await later.app.forget("ana");
        clock.advance(DAY_MS);
        await later.app.runUntilIdle();
        await expectForgotten(openedAs(later.app.config.storage), "ana", { values: [newsletter] });
        await later.app.stop();

        const copy = await target.restore();
        clock.advance(60_000);
        await open(stoppingPast(copy, 0))
          .then(async ({ app }) => {
            await app.runUntilIdle().catch(() => undefined);
            await app.stop();
          })
          .catch(() => undefined);
        clock.advance(BACKFILL_LEASE_MS);
        const restored = await open(copy);
        await restored.app.runUntilIdle();
        expect(JSON.stringify(await restored.app.exportPersonalData("ana"))).not.toContain(
          newsletter,
        );
        await expectForgotten(openedAs(restored.app.config.storage), "ana", {
          values: [newsletter],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "waits for no move of what a retention destroyed before its field moved, wherever a start that applies its forgettings again dies",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, category: Parameters<typeof billedIn>[0]) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
            registry: billedIn(category),
          });
        const first = await open(target.storage, "marketing");
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await first.app.runUntilIdle();
        await target.backUp();
        // The retention destroys the newsletter address, and ana asks for the rest later.
        clock.advance(731 * 24 * 60 * 60_000);
        await first.app.runUntilIdle();
        clock.advance(60_000);
        await first.app.forget("ana");
        await first.app.stop();
        clock.advance(60_000);
        // Nobody's data is left in what keeps the newsletter for longer, so it moves unasked.
        const moved = await open(target.storage, "trial");
        await moved.app.runUntilIdle();
        expect(await moved.app.personalDataChanges()).toEqual([]);
        await moved.app.stop();

        for (let death: Death = { nth: 0, met: true }; death.met; ) {
          death = { nth: death.nth + 1, met: false };
          const copy = await target.restore();
          const dying = await open(dyingAt(copy, death), "trial").catch(() => null);
          await dying?.app.runUntilIdle().catch(() => undefined);
          await dying?.app.stop().catch(() => undefined);
          clock.advance(BACKFILL_LEASE_MS);
          const restored = await open(copy, "trial");
          await restored.app.runUntilIdle();
          expect(await restored.app.personalDataChanges()).toEqual([]);
          expect(await forgettings(restored.app, "ana")).toHaveLength(2);
          await restored.app.stop();
        }
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "destroys what a move had ended before the copy noted when its person was active, wherever a start dies",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, category: Parameters<typeof billedIn>[0]) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
            registry: billedIn(category),
          });
        const { newsletter } = billOf("ana");
        const first = await open(target.storage, "marketing");
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await target.backUp();
        await first.app.stop();
        clock.advance(60_000);
        await (await open(target.storage, "trial")).app.stop();
        clock.advance(731 * DAY_MS);

        for (let death: Death = { nth: 0, met: true }; death.met; ) {
          death = { nth: death.nth + 1, met: false };
          const copy = await target.restore();
          const dying = await open(dyingAt(copy, death), "invoices").catch(() => null);
          await dying?.app.runUntilIdle().catch(() => undefined);
          await dying?.app.stop().catch(() => undefined);
          clock.advance(BACKFILL_LEASE_MS);
          const restored = await open(copy, "invoices");
          await restored.app.runUntilIdle();
          const { events } = await restored.app.exportPersonalData("ana");
          expect(JSON.stringify(events)).not.toContain(newsletter);
          expect(events[0]?.data).toMatchObject({ taxId: billOf("ana").taxId });
          await restored.app.stop();
        }
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "takes again under a running app what was accepted after the copy was taken",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const open = (storage: Adapter, chosen: Registry) =>
          start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: chosen });
        const first = await open(target.storage, categorized);
        await first.commands.billCustomer?.({ customerId: "ana", ...billOf("ana") });
        await first.app.stop();
        const redeployed = await open(target.storage, unexempted);
        await redeployed.app.runUntilIdle();
        await target.backUp();
        clock.advance(60_000);
        await redeployed.app.acceptPersonalDataChanges();
        await redeployed.app.forget("ana");
        await redeployed.app.runUntilIdle();

        await target.restore(openedAs(redeployed.app.config.storage));
        clock.advance(GENERATION_INTERVAL_MS);
        await redeployed.app.runUntilIdle();
        expect(await redeployed.app.personalDataChanges()).toEqual([]);
        await redeployed.app.runUntilIdle();
        expect(await taxIdOf(redeployed, "ana")).toBeNull();
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "keeps a read model restored in its own database from before a forgetting unreadable for that person, with no projection of the forgetting",
      async () => {
        const storageTarget = await create();
        const rowsTarget = await create();
        const clock = createFixedClock(START);
        const open = async (rows: Adapter): Promise<BoundaApp> => {
          const app = await createApp({
            registry: sealed,
            config: {
              storage: storageTarget.storage,
              readModels: { sealedCustomers: rows },
              runtime: {
                personalData: {
                  keyWrapper: BEFORE_ROTATION,
                  tenantKeys,
                  forgetLedger: { store: storageTarget.forgetLedger },
                },
                policies: { retry: { strategy: "none" } },
              },
            },
            clock,
            env,
          });
          stops.push(() => app.stop());
          return app;
        };
        const { email, name } = valuesOf("ana");
        const first = await open(rowsTarget.storage);
        await (first.commands as unknown as Commands).registerCustomer?.({
          customerId: "ana",
          email,
          name,
        });
        await first.runUntilIdle();
        const queries = (app: BoundaApp) => app.queries as unknown as Queries;
        expect(await queries(first).sealedCustomer?.({ customerId: "ana" })).toEqual({
          customerId: "ana",
          email,
        });
        await rowsTarget.backUp();
        await first.forget("ana");
        await first.runUntilIdle();
        await first.stop();

        const rows = await rowsTarget.restore();
        if (rows.encryptedFile === undefined)
          await expectForgotten(rows, "ana", { values: [email] });
        const restored = await open(rows);
        await restored.catchUpReadModels();
        expect(await queries(restored).sealedCustomer?.({ customerId: "ana" })).toEqual({
          customerId: "ana",
          email: null,
        });
        expect(await queries(restored).sealedByEmail?.({ email })).toBeNull();
        await expectForgotten(openedAs(restored.config.readModels.sealedCustomers), "ana", {
          values: [email],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "seals again, with its id, a redaction a restore undid, so the old value reads nowhere once reconciled",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const options = { registry: sealed };
        const first = await start(
          target.storage,
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
          options,
        );
        await write(first, "ana");
        await write(first, "bob");
        await target.backUp();
        const { email } = valuesOf("ana");
        const wrong = await holding(first.app, "ana", email);
        expect(wrong.map(({ type }) => type)).toContain("CustomerRegistered");
        const redacted = (await first.app.redact("ana", { events: wrong })).eventIds;
        await first.app.runUntilIdle();
        await expectRedactedIn(first, "ana", email);
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, options);
        await restored.app.runUntilIdle();
        expect(await redactions(restored.app, "ana")).toEqual(redacted);
        await expectRedactedIn(restored, "ana", email);
        expect(await restored.queries.sealedCustomer?.({ customerId: "bob" })).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
        expect(await restored.queries.handleOf?.({ customerId: "bob" })).toEqual({
          customerId: "bob",
          handle: handleOf(valuesOf("bob").email),
        });
        await restored.app.stop();

        const again = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, options);
        await again.app.runUntilIdle();
        expect(await redactions(again.app, "ana")).toEqual(redacted);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "seals again two redactions of one event a restore undid, though the code has renamed the fields each names",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: eventsAlone,
        });
        const { email, name } = valuesOf("ana");
        await first.commands.registerCustomer?.({ customerId: "ana", email, name });
        await first.app.runUntilIdle();
        await target.backUp();
        const redacted: string[] = [];
        for (const value of [email, name]) {
          const events = await holding(first.app, "ana", value);
          redacted.push(...(await first.app.redact("ana", { events })).eventIds);
          clock.advance(1_000);
        }
        await first.app.stop();

        const storage = await target.restore();
        // Past the lease of the instance the copy was taken of, which may read only the old names.
        clock.advance(BACKFILL_LEASE_MS * 2);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: renamed,
        });
        await restored.app.runUntilIdle();
        expect([...(await redactions(restored.app, "ana"))].sort()).toEqual([...redacted].sort());
        const exported = await restored.app.exportPersonalData("ana");
        expect(exported.events[0]?.data).toEqual({ mail: null, fullName: null });
        await expectRedacted(openedAs(restored.app.config.storage), "ana", {
          values: [email, name],
          places: { export: exported },
        });
        expect((await restored.app.status()).forgetLedger).toMatchObject({
          waiting: 0,
          blocked: 0,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "seals again a redaction a restore undid of an event the copy holds from before its type marked any field, and leaves another person's",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: withoutMarks,
        });
        const { email, name } = valuesOf("ana");
        await first.commands.registerCustomer?.({ customerId: "ana", email, name });
        const bea = valuesOf("bea");
        await first.commands.registerCustomer?.({
          customerId: "bea",
          email: bea.email,
          name: bea.name,
        });
        await first.app.runUntilIdle();
        await target.backUp();
        await first.app.stop();

        clock.advance(BACKFILL_LEASE_MS * 2);
        const marked = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: eventsAlone,
        });
        await marked.app.runUntilIdle();
        const events = (await holding(marked.app, "ana", email)).map((event) => ({
          ...event,
          fields: ["email"],
        }));
        const { eventIds } = await marked.app.redact("ana", { events });
        await marked.app.stop();

        const storage = await target.restore();
        clock.advance(BACKFILL_LEASE_MS * 2);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: eventsAlone,
        });
        const read = async (person: string): Promise<unknown> =>
          (await restored.app.exportPersonalData(person)).events[0]?.data;
        expect(await read("ana")).toEqual({ email: null, name });
        await restored.app.runUntilIdle();
        expect(await redactions(restored.app, "ana")).toEqual(eventIds);
        expect(await read("ana")).toEqual({ email: null, name });
        expect(await read("bea")).toEqual({ email: bea.email, name: bea.name });
        await expectRedacted(openedAs(restored.app.config.storage), "ana", {
          values: [email],
          places: { export: await restored.app.exportPersonalData("ana") },
        });
        expect((await restored.app.status()).forgetLedger).toMatchObject({
          waiting: 0,
          blocked: 0,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "forgets again someone forgotten since a copy from before any field was marked, though every field was renamed since, and leaves another person",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const first = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: withoutMarks,
        });
        const [ana, bea] = [valuesOf("ana"), valuesOf("bea")];
        for (const [customerId, { email, name }] of [
          ["ana", ana],
          ["bea", bea],
        ] as const) {
          await first.commands.registerCustomer?.({ customerId, email, name });
        }
        await first.app.runUntilIdle();
        await target.backUp();
        await first.app.stop();

        clock.advance(BACKFILL_LEASE_MS * 2);
        const marked = await start(target.storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: eventsAlone,
        });
        await marked.app.runUntilIdle();
        await marked.app.forget("ana");
        await marked.app.runUntilIdle();
        await marked.app.stop();

        const storage = await target.restore();
        clock.advance(BACKFILL_LEASE_MS * 2);
        const restored = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          registry: renamed,
        });
        await restored.app.runUntilIdle();
        const exported = JSON.stringify(await restored.app.exportPersonalData("ana"));
        expect(exported).not.toContain(ana.email);
        expect(exported).not.toContain(ana.name);
        expect((await restored.app.exportPersonalData("bea")).events[0]?.data).toEqual({
          mail: bea.email,
          fullName: bea.name,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "commits at the restored start a redaction the ledger recorded before a commit that never happened",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, opened } = faultyLedger(target.forgetLedger);
        const options = { registry: sealed };
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock, options);
        await write(first, "ana");
        const { email } = valuesOf("ana");
        const wrong = await holding(first.app, "ana", email);
        const eventId = "019a6b1e-0000-7000-8000-00000000ad01";
        await opened[0]?.append([
          {
            personId: "ana",
            categories: null,
            eventId,
            forgottenAt: new Date(START.getTime() - 2 * 60_000).toISOString(),
            reason: "requested",
            redaction: { events: wrong },
          },
        ]);
        await target.backUp();
        await first.app.stop();

        const storage = await target.restore();
        const restored = await start(storage, definition, BEFORE_ROTATION, clock, options);
        await restored.app.runUntilIdle();
        expect(await redactions(restored.app, "ana")).toEqual([eventId]);
        await expectRedactedIn(restored, "ana", email);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // An app whose read model of contacts, emails in the clear, lives in a database of its own.
    const openSplit = async (
      storage: Adapter,
      rows: Adapter,
      forgetLedger: ForgetLedgerSource,
      clock: Clock,
    ): Promise<Started> => {
      const app = await createApp({
        registry: clear,
        config: {
          storage,
          readModels: { contacts: rows },
          runtime: {
            personalData: {
              keyWrapper: BEFORE_ROTATION,
              tenantKeys,
              forgetLedger: { store: forgetLedger, reconcileEvery: RECONCILE_EVERY_MS },
            },
            policies: { retry: { strategy: "none" } },
          },
        },
        clock,
        env,
      });
      stops.push(() => app.stop());
      return {
        app,
        commands: app.commands as unknown as Commands,
        queries: app.queries as unknown as Queries,
      };
    };

    const contactOf = (
      { app }: Started,
      person: string,
      options?: { readonly includeRestricted: "legal-claims" },
    ): Promise<unknown> =>
      (
        app.queries as unknown as Record<
          string,
          (payload: unknown, options?: unknown) => Promise<unknown>
        >
      ).contactOf?.({ customerId: person }, options) ?? Promise.resolve(undefined);

    it.each([
      { did: "forgot", role: "all" },
      { did: "forgot", role: "web" },
      { did: "redacted", role: "web" },
    ] as const)(
      "shows in no read model whom a start that died $did again, before the next one, in the $role role, resolves",
      async ({ did, role }) => {
        const target = await create();
        const clock = createFixedClock(START);
        const options = { registry: clear } as const;
        const first = await start(
          target.storage,
          target.forgetLedger,
          BEFORE_ROTATION,
          clock,
          options,
        );
        await write(first, "ana");
        await write(first, "bob");
        await target.backUp();
        if (did === "forgot") await first.app.forget("ana");
        else {
          const { email } = valuesOf("ana");
          const events = (await holding(first.app, "ana", email)).filter(
            ({ type }) => type === "CustomerRegistered",
          );
          await first.app.redact("ana", { events });
        }
        await first.app.runUntilIdle();
        const after = did === "forgot" ? null : { customerId: "ana" };
        expect(await contactOf(first, "ana")).toEqual(after);
        await first.app.stop();

        const storage = await target.restore();
        clock.advance(60_000);
        await expect(
          start(dyingOnceCommitted(storage), target.forgetLedger, BEFORE_ROTATION, clock, options),
        ).rejects.toThrow(ForgetLedgerUnreconciledError);
        const next = await start(storage, target.forgetLedger, BEFORE_ROTATION, clock, {
          ...options,
          role,
        });
        expect(await contactOf(next, "ana")).toEqual(after);
        expect(await contactOf(next, "bob")).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // ana and bob registered before the copy of the stream; eve after it, ana was forgotten and bob
    // restricted after it: the read model's database holds what the stream the restore undoes
    // wrote, and the copy's positions are taken again by what the ledger commits once more.
    const aheadOfTheCopy = async () => {
      const storageTarget = await create();
      const rowsTarget = await create();
      const clock = createFixedClock(START);
      const first = await openSplit(
        storageTarget.storage,
        rowsTarget.storage,
        storageTarget.forgetLedger,
        clock,
      );
      for (const person of ["ana", "bob"]) await write(first, person);
      await storageTarget.backUp();
      await write(first, "eve");
      await first.app.forget("ana");
      await first.app.restrict("bob", { ground: "accuracy-contested" });
      await first.app.runUntilIdle();
      expect(await contactOf(first, "eve")).toEqual({
        customerId: "eve",
        email: valuesOf("eve").email,
      });
      return { storageTarget, rowsTarget, clock, first };
    };

    // What the read model serves once the stream is restored: nobody the copy does not hold, nobody
    // forgotten since, and nobody restricted since unless a basis is named.
    const expectContactsOfTheCopy = async (restored: Started): Promise<void> => {
      expect(await contactOf(restored, "eve")).toBeNull();
      expect(await contactOf(restored, "ana")).toBeNull();
      expect(await contactOf(restored, "bob")).toBeNull();
      expect(await contactOf(restored, "bob", { includeRestricted: "legal-claims" })).toEqual({
        customerId: "bob",
        email: valuesOf("bob").email,
      });
      await expectForgotten(openedAs(restored.app.config.readModels.contacts), "ana", {
        values: [valuesOf("ana").email],
      });
      await expectForgotten(openedAs(restored.app.config.readModels.contacts), "eve", {
        values: [valuesOf("eve").email],
      });
    };

    it(
      "projects again from the start, before it serves, a read model in a database of its own that holds what the stream a restore undid wrote",
      async () => {
        const { storageTarget, rowsTarget, clock, first } = await aheadOfTheCopy();
        await first.app.stop();
        const storage = await storageTarget.restore();
        const restored = await openSplit(
          storage,
          rowsTarget.storage,
          storageTarget.forgetLedger,
          clock,
        );
        await expectContactsOfTheCopy(restored);
        await restored.app.unrestrict("bob", { notice: "given" });
        await restored.app.runUntilIdle();
        expect(await contactOf(restored, "bob")).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
        await write(restored, "fay");
        expect(await contactOf(restored, "fay")).toEqual({
          customerId: "fay",
          email: valuesOf("fay").email,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "refuses a query read from a stream restored under it, and serves the read model in a database of its own once projected again",
      async () => {
        const { storageTarget, first } = await aheadOfTheCopy();
        await storageTarget.restore(openedAs(first.app.config.storage));
        await expect(first.app.exportPersonalData("bob")).rejects.toMatchObject({
          code: "RESTORE_UNRECONCILED",
        });
        // Settled before the refusal: the ledger reconciled with the copy, the read model holding
        // the stream the restore undid projected again from the start.
        await expectContactsOfTheCopy(first);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // ana registered and was projected, the read model's database was copied, and ana forgotten.
    const behindTheStream = async () => {
      const storageTarget = await create();
      const rowsTarget = await create();
      const clock = createFixedClock(START);
      const first = await openSplit(
        storageTarget.storage,
        rowsTarget.storage,
        storageTarget.forgetLedger,
        clock,
      );
      await write(first, "ana");
      await write(first, "bob");
      await rowsTarget.backUp();
      await first.app.forget("ana");
      await first.app.runUntilIdle();
      expect(await contactOf(first, "ana")).toBeNull();
      return { storageTarget, rowsTarget, clock, first };
    };

    it(
      "catches up, before it serves, a read model in a database of its own restored from before a forgetting",
      async () => {
        const { storageTarget, rowsTarget, clock, first } = await behindTheStream();
        await first.app.stop();
        const rows = await rowsTarget.restore();
        const restored = await openSplit(
          storageTarget.storage,
          rows,
          storageTarget.forgetLedger,
          clock,
        );
        expect(await contactOf(restored, "ana")).toBeNull();
        expect(await contactOf(restored, "bob")).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
        await expectForgotten(openedAs(restored.app.config.readModels.contacts), "ana", {
          values: [valuesOf("ana").email],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "serves nothing of a read model in a database of its own restored from before a forgetting while the tenant is frozen, and catches it up once it thaws",
      async () => {
        const { storageTarget, rowsTarget, clock, first } = await behindTheStream();
        const keyed = openedAs(first.app.config.storage);
        await first.app.stop();
        const rows = await rowsTarget.restore();
        // Frozen once the copy is back, as a restore refuses a frozen tenant.
        const storage = await keyed.createStorage();
        await storage.fence.set({
          state: "frozen",
          tenant: DEFAULT_TENANT,
          since: clock.now().toISOString(),
        });
        const restored = await openSplit(
          storageTarget.storage,
          rows,
          storageTarget.forgetLedger,
          clock,
        );
        await expect(contactOf(restored, "ana")).rejects.toBeInstanceOf(ReadModelRestoringError);
        await restored.app.unfreezeTenant(DEFAULT_TENANT);
        await restored.app.runUntilIdle();
        expect(await contactOf(restored, "ana")).toBeNull();
        expect(await contactOf(restored, "bob")).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "refuses a query of a read model whose database of its own was restored under it from before a forgetting, until it caught up",
      async () => {
        const { rowsTarget, first } = await behindTheStream();
        await rowsTarget.restore(openedAs(first.app.config.readModels.contacts));
        const refused = contactOf(first, "ana");
        await expect(refused).rejects.toBeInstanceOf(ReadModelRestoringError);
        await expect(refused).rejects.toMatchObject({ readModel: "contacts" });
        await first.app.runUntilIdle();
        expect(await contactOf(first, "ana")).toBeNull();
        expect(await contactOf(first, "bob")).toEqual({
          customerId: "bob",
          email: valuesOf("bob").email,
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "refuses every read while the ledger cannot be reconciled with a restore under it, and serves once it is",
      async () => {
        const target = await create();
        const clock = createFixedClock(START);
        const { definition, state } = faultyLedger(target.forgetLedger);
        const first = await start(target.storage, definition, BEFORE_ROTATION, clock);
        await write(first, "ana");
        await target.backUp();
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        state.failing = true;
        await target.restore(openedAs(first.app.config.storage));
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const refused = first.queries.getCustomer?.({ customerId: "ana" });
          await expect(refused).rejects.toBeInstanceOf(RestoreUnreconciledError);
          await expect(refused).rejects.toMatchObject({
            cause: { message: "the ledger is down" },
          });
        }
        // An export of nobody reads the header alone, and a stream hands out nothing.
        await expect(first.app.exportPersonalData("nobody")).rejects.toBeInstanceOf(
          RestoreUnreconciledError,
        );
        await expect(first.app.streamPersonalData("nobody")).rejects.toBeInstanceOf(
          RestoreUnreconciledError,
        );
        // What the runtime keeps of handlers that failed opens personal data as a query does.
        await expect(first.app.deadLetters.list()).rejects.toBeInstanceOf(RestoreUnreconciledError);
        await expect(first.app.subscriberFailures.list()).rejects.toBeInstanceOf(
          RestoreUnreconciledError,
        );
        state.failing = false;
        // The read under way when the ledger answers was read before it.
        await expect(first.queries.getCustomer?.({ customerId: "ana" })).rejects.toMatchObject({
          code: "RESTORE_UNRECONCILED",
        });
        expect(await first.queries.getCustomer?.({ customerId: "ana" })).toBeNull();
        await expectForgottenIn(first, "ana");
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // ana and bob registered, their welcome, their onboarding and a note of each still to run, the
    // database copied then, and ana forgotten: the copy, put back under the app, brings her work back.
    const withWorkInTheCopy = async (role: RuntimeRole = "all") => {
      const target = await create();
      const clock = createFixedClock(START);
      const { definition, state } = faultyLedger(target.forgetLedger);
      const tape: Tape = { handed: [], onWelcome: ignored };
      const first = await start(target.storage, definition, BEFORE_ROTATION, clock, {
        role,
        registry: taped(tape),
      });
      for (const person of ["bob", "ana"]) {
        const { email, name, note } = valuesOf(person);
        await first.commands.registerCustomer?.({ customerId: person, email, name });
        await expect(
          first.commands.confirmCustomer?.(
            { customerId: person },
            { idempotencyKey: `c-${person}` },
          ),
        ).rejects.toThrow(email);
        await first.commands.noteCustomer?.({ customerId: person, note }, { delay: "1h" });
      }
      await target.backUp();
      await first.app.forget("ana");
      const putBack = async (): Promise<void> => {
        await target.restore(openedAs(first.app.config.storage));
      };
      return { first, clock, state, tape, putBack };
    };
    const ofAna = Object.values(valuesOf("ana"));
    const expectNothingOfAna = (handed: unknown): void => {
      for (const value of ofAna) expect(JSON.stringify(handed)).not.toContain(value);
    };

    it.skipIf(!hot).each<[RuntimeRole, "reject" | "replay" | "print"]>([
      ["all", "reject"],
      ["all", "replay"],
      ["all", "print"],
      ["web", "reject"],
      ["web", "replay"],
      ["web", "print"],
    ])(
      "hands no command, nor answers it with, whom a restore under it brought back (role %s, %s)",
      async (role, command) => {
        const { first, tape, putBack } = await withWorkInTheCopy(role);
        await putBack();
        // The first call that meets the copy, before any pass or read does.
        const answer = await (command === "print"
          ? first.commands.printCustomer?.({ customerId: "ana" })
          : first.commands.confirmCustomer?.(
              { customerId: "ana" },
              command === "replay" ? { idempotencyKey: "c-ana" } : {},
            )
        )?.catch((error: Error) => error.message);
        expectNothingOfAna([answer, tape.handed]);
        expect(tape.handed).toEqual(command === "print" ? ["print:nobody"] : []);
        if (command === "reject") expect(answer).toBe("This customer cannot be confirmed yet");
        await expect(first.commands.confirmCustomer?.({ customerId: "bob" })).rejects.toThrow(
          valuesOf("bob").email,
        );
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "refuses every command that reads while the ledger cannot be reconciled with a restore under it, and answers once it is",
      async () => {
        const { first, state, tape, putBack } = await withWorkInTheCopy();
        state.failing = true;
        await putBack();
        const refused = { code: "RESTORE_UNRECONCILED", cause: { message: "the ledger is down" } };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(
            first.commands.confirmCustomer?.({ customerId: "ana" }),
          ).rejects.toMatchObject(refused);
          await expect(
            first.commands.confirmCustomer?.({ customerId: "ana" }, { idempotencyKey: "c-ana" }),
          ).rejects.toMatchObject(refused);
          await expect(first.commands.printCustomer?.({ customerId: "ana" })).rejects.toMatchObject(
            refused,
          );
        }
        expect(tape.handed).toEqual([]);
        state.failing = false;
        await first.commands.printCustomer?.({ customerId: "ana" });
        await first.commands.printCustomer?.({ customerId: "bob" });
        expect(tape.handed).toEqual(["print:nobody", `print:${valuesOf("bob").email}`]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "runs no work while the ledger cannot be reconciled with a restore under it, and everyone else's once it is, no attempt spent",
      async () => {
        const { first, clock, state, tape, putBack } = await withWorkInTheCopy();
        state.failing = true;
        await putBack();
        clock.advance(NOTE_DELAY_MS);
        for (let pass = 0; pass < 4; pass += 1) {
          clock.advance(NOTE_DELAY_MS);
          await first.app.runUntilIdle();
        }
        expect(tape.handed).toEqual([]);
        // What wakes a host then is the next try of the ledger, not the work overdue.
        const due = await first.app.nextDueAt();
        expect(due?.getTime()).toBeGreaterThan(clock.now().getTime());
        state.failing = false;
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        const { email, note } = valuesOf("bob");
        expect([...tape.handed].sort()).toEqual(
          [
            `note:${email}`,
            `note:${note}`,
            "policy:nobody",
            `policy:${email}`,
            "process:nobody",
            `process:${email}`,
          ].sort(),
        );
        expect(await first.app.deadLetters.list()).toEqual([]);
        await expectForgotten(openedAs(first.app.config.storage), "ana", { values: ofAna });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "runs nothing of whom a restore in the middle of a pass brought back",
      async () => {
        const { first, clock, tape, putBack } = await withWorkInTheCopy();
        // The process, which the same pass delivers to next, reads its events from the copy.
        let restores = 0;
        tape.onWelcome = async () => {
          restores += 1;
          if (restores === 1) await putBack();
        };
        clock.advance(NOTE_DELAY_MS);
        await first.app.runUntilIdle();
        clock.advance(GENERATION_INTERVAL_MS);
        await first.app.runUntilIdle();
        expectNothingOfAna(tape.handed);
        expect(tape.handed).toContain(`process:${valuesOf("bob").email}`);
        expect(tape.handed).toContain(`note:${valuesOf("bob").note}`);
        expect(await first.app.deadLetters.list()).toEqual([]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // A database copied before its app declared the read model, whose table is then newer than the
    // copy: the restore tools of some engines leave a table the copy does not hold as it is.
    const newerThanTheCopy = async (
      before: readonly string[],
      ledger: "with a ledger" | "without one",
    ) => {
      const target = await create();
      const clock = createFixedClock(START);
      const forgetLedger = ledger === "with a ledger" ? target.forgetLedger : null;
      const former = await start(target.storage, forgetLedger, BEFORE_ROTATION, clock, {
        registry: ledger === "with a ledger" ? registry : named({}),
      });
      for (const person of before) await register(former, person);
      await target.backUp();
      await former.app.stop();
      const openAgain = (storage: Adapter): Promise<Started> =>
        start(storage, forgetLedger, BEFORE_ROTATION, clock, {
          registry: ledger === "with a ledger" ? clear : named(directory),
        });
      const first = await openAgain(target.storage);
      await register(first, "ana");
      expect(await contactOf(first, "ana")).toEqual({
        customerId: "ana",
        email: valuesOf("ana").email,
      });
      return { target, first, openAgain };
    };
    const register = async ({ app, commands }: Started, person: string): Promise<void> => {
      const { email, name } = valuesOf(person);
      await commands.registerCustomer?.({ customerId: person, email, name });
      await app.runUntilIdle();
    };
    const expectOnlyOfTheCopy = async (
      restored: Started,
      before: readonly string[],
    ): Promise<void> => {
      expect(await contactOf(restored, "ana")).toBeNull();
      for (const person of before) {
        expect(await contactOf(restored, person)).toEqual({
          customerId: person,
          email: valuesOf(person).email,
        });
      }
      const tables = await openedAs(restored.app.config.storage).inspect();
      const contacts = tables.find(({ name }) => name.endsWith("rm_contacts"));
      expect(contacts?.rows).toHaveLength(before.length);
    };

    // With nobody in the copy, the stream holds nothing the read model projects.
    const newer: readonly (readonly ["with a ledger" | "without one", readonly string[]])[] = [
      ["with a ledger", ["bob"]],
      ["with a ledger", []],
      ["without one", ["bob"]],
      ["without one", []],
    ];

    it.each(newer)(
      "leaves in a read model newer than the copy only what the copy's stream projects, at the next start (%s, holding %j)",
      async (ledger, before) => {
        const { target, first, openAgain } = await newerThanTheCopy(before, ledger);
        await first.app.stop();
        const restored = await openAgain(await target.restore());
        await restored.app.runUntilIdle();
        await expectOnlyOfTheCopy(restored, before);
        await register(restored, "eve");
        await expectOnlyOfTheCopy(restored, [...before, "eve"]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // Restored in place. An engine whose restore drops the table answers no query of it until a pass
    // opens it again.
    const restoredUnder = async (target: RestoreTarget, { app }: Started): Promise<void> => {
      const storage = openedAs(app.config.storage);
      await target.restore(storage);
      const left = (await storage.inspect()).some(({ name }) => name.endsWith("rm_contacts"));
      if (!left) await app.runUntilIdle();
    };

    it.skipIf(!hot).each(newer)(
      "leaves in a read model newer than a copy restored under the app only what the copy's stream projects (%s, holding %j)",
      async (ledger, before) => {
        const { target, first } = await newerThanTheCopy(before, ledger);
        await restoredUnder(target, first);
        if (ledger === "without one") {
          // A pass before anyone says so projects the copy's stream from the start.
          await first.app.runUntilIdle();
          await first.app.restored();
        }
        // Refused, or answered from the copy: never from what the restore undid.
        expect(await contactOf(first, "ana").catch(() => null)).toBeNull();
        await first.app.runUntilIdle();
        await expectOnlyOfTheCopy(first, before);
        await register(first, "eve");
        await expectOnlyOfTheCopy(first, [...before, "eve"]);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "empties a read model newer than a copy restored under a frozen tenant once it thaws",
      async () => {
        const { target, first } = await newerThanTheCopy([], "with a ledger");
        await restoredUnder(target, first);
        // The fence alone: freezing through the app finds the restore first.
        const storage = await openedAs(first.app.config.storage).createStorage();
        await storage.fence.set({
          state: "frozen",
          tenant: DEFAULT_TENANT,
          since: START.toISOString(),
        });
        await storage.close();
        await first.app.runUntilIdle();
        await first.app.unfreezeTenant(DEFAULT_TENANT);
        await first.app.runUntilIdle();
        await expectOnlyOfTheCopy(first, []);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    // Ana and Bob registered, and copied by code from before rows said whom they were copied from.
    const copiedBeforeSources = async (role: RuntimeRole = "all") => {
      const target = await create();
      const clock = createFixedClock(START);
      const open = (storage: Adapter, as: RuntimeRole = role): Promise<Started> =>
        start(storage, target.forgetLedger, BEFORE_ROTATION, clock, { registry: guests, role: as });
      const former = await open(target.storage, "all");
      await register(former, "ana");
      await register(former, "bob");
      await asBeforeSources(openedAs(former.app.config.storage));
      await target.backUp();
      await former.app.stop();
      return { target, open };
    };
    const guestOf = async ({ queries }: Started, customerId: string): Promise<GuestRow | null> => {
      const asked = queries as unknown as {
        readonly guestOf: (payload: { customerId: string }) => Promise<GuestRow | null>;
      };
      const row = await asked.guestOf({ customerId });
      return row === null ? null : { ...row, anasEmail: row.anasEmail ?? null };
    };
    const bobWith = (anasEmail: string | null) => ({
      customerId: "bob",
      email: valuesOf("bob").email,
      anasEmail,
    });
    const expectNoCopyOfAna = async (started: Started): Promise<void> => {
      expect(await guestOf(started, "bob")).toEqual(bobWith(null));
      expect(await guestOf(started, "ana")).toBeNull();
      expect(JSON.stringify(await started.app.exportPersonalData("bob"))).not.toContain(
        valuesOf("ana").email,
      );
      await expectForgotten(openedAs(started.app.config.storage), "ana", {
        values: [valuesOf("ana").email],
      });
    };

    it.each(["all", "web"] as const)(
      "shows nothing copied from whom was forgotten since a copy whose rows do not say whom they were copied from, from the first read (%s)",
      async (role) => {
        const { target, open } = await copiedBeforeSources(role);
        const first = await open(target.storage);
        await first.app.forget("ana");
        await first.app.stop();
        // A start that stops before anything is read leaves it to the next.
        const stopped = await open(await target.restore());
        await stopped.app.stop();
        await expectNoCopyOfAna(await open(openedAs(stopped.app.config.storage)));
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "leaves in the database no value copied from whom was forgotten since such a copy, though nothing reads it",
      async () => {
        const { target, open } = await copiedBeforeSources();
        const first = await open(target.storage);
        await first.app.forget("ana");
        await first.app.stop();
        const restored = await open(await target.restore());
        await restored.app.runUntilIdle();
        await expectForgotten(openedAs(restored.app.config.storage), "ana", {
          values: [valuesOf("ana").email],
        });
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it(
      "answers whole from such a copy when nobody was forgotten since, and forgets from it later",
      async () => {
        const { target, open } = await copiedBeforeSources();
        const restored = await open(await target.restore());
        expect(await guestOf(restored, "bob")).toEqual(bobWith(valuesOf("ana").email));
        await restored.app.forget("ana");
        await restored.app.runUntilIdle();
        await expectNoCopyOfAna(restored);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );

    it.skipIf(!hot)(
      "shows nothing copied from whom was forgotten since such a copy, restored under the app",
      async () => {
        const { target, open } = await copiedBeforeSources();
        const first = await open(target.storage);
        await first.app.forget("ana");
        await first.app.runUntilIdle();
        await expectNoCopyOfAna(first);
        await target.restore(openedAs(first.app.config.storage));
        // Refused until a pass finds the restore, or answered without her: never with her email.
        const met = await guestOf(first, "bob").catch(() => null);
        expect(JSON.stringify(met)).not.toContain(valuesOf("ana").email);
        await first.app.runUntilIdle();
        await expectNoCopyOfAna(first);
      },
      RESTORE_CASE_TIMEOUT_MS,
    );
  });
};
