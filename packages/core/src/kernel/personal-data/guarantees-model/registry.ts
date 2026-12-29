import type { Table } from "../../../adapter/storage/table.ts";
import type {
  CommandPayloadArgs,
  EventPayloadArgs,
  PayloadArgs,
} from "../../../modules/payload.ts";
import type { PersonalDataModule } from "../../../modules/personal-data.ts";
import type { ProcessStateArgs } from "../../../modules/process.ts";
import type { Registry } from "../../../modules/registry.ts";
import type { FieldsArgs } from "../../../modules/view.ts";
import { stamped } from "../../../testing/stamped.ts";
import { gdpr } from "../../laws/gdpr.ts";
import { keepsNothing, under } from "../../test-support.ts";

export type Category = "default" | "invoices" | "contracts" | "records" | "contact";

/**
 * What a deploy declares. `invoices` and `contracts` are kept by law for 6 years in every one, and
 * nothing is in `contracts` until a deploy moves the address there; `records`, kept past
 * a request under an exemption an objection ends, or under none; `contact`, on consent; and the
 * invoice's address is marked in the category named, or in none yet. The app is under the GDPR
 * alone, or also under a law that requires nothing kept and lets nothing outlive a forgetting:
 * what the GDPR requires stays kept under both, and what it only lets be kept does not. Under both,
 * `invoices` and `contracts` give each law its own basis, one by each law's name and the other with
 * `otherwise`; under the GDPR alone each gives it alone, as one law takes it. The tenant is under
 * all of them, or under the other one once it has left one of both: without the GDPR nothing
 * requires `invoices` nor `contracts` kept, and a forgetting takes them.
 */
export interface Declaration {
  readonly laws: Laws;
  // The law the tenant left, of two; `null` for none.
  readonly left: Laws[number] | null;
  readonly records: { readonly exempt: boolean; readonly retention: "6y" | "30d" };
  readonly contact: { readonly retention: "1y" | "30d" };
  // How long the app keeps a person nobody names, `null` for ever.
  readonly idle: "3y" | null;
  readonly address: Category | null;
  // What the process reads what a forgetting kept on, `null` for no basis.
  readonly follows: "erasure-exemption" | null;
}

export const GDPR_ALONE = ["gdpr"] as const;
export const BOTH = ["gdpr", "keeps-nothing"] as const;
export type Laws = typeof GDPR_ALONE | typeof BOTH;

const LAWS = { gdpr, "keeps-nothing": keepsNothing };

export const FIRST: Declaration = {
  laws: GDPR_ALONE,
  left: null,
  records: { exempt: true, retention: "6y" },
  contact: { retention: "1y" },
  idle: null,
  address: "records",
  follows: "erasure-exemption",
};

// The laws the tenant is under: an app under one leaves its tenants none to leave.
export const lawsLeft = ({
  laws,
  left,
}: Pick<Declaration, "laws" | "left">): readonly Laws[number][] =>
  laws.length === 1 ? laws : laws.filter((law) => law !== left);

interface EntryRow {
  readonly entryId: string;
  readonly customerId: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly taxId?: string | null;
  readonly address?: string | null;
  readonly note?: string | null;
}

interface AccountRow {
  readonly customerId: string;
  readonly visits: number;
  readonly taxId: string | null;
  readonly lastTaxId: string | null;
}

interface HistoryRow {
  readonly customerId: string;
  readonly taxIds: readonly string[] | null;
}

interface MirrorRow {
  readonly mirrorId: string;
  readonly customerId: string;
  readonly taxId: string | null;
  readonly told: string | null;
}

interface Folding {
  readonly state: { readonly read: readonly unknown[] };
  readonly event: { readonly payload: Readonly<Record<string, unknown>> };
}

interface Handling {
  readonly command: { readonly payload: Readonly<Record<string, string>> };
  readonly state: { readonly read: readonly unknown[] };
  readonly events: Readonly<Record<string, (payload: unknown) => unknown>>;
}

// The tax ids of the customer's first invoice and of their last.
interface Followed {
  readonly first: string | null;
  readonly last: string | null;
  readonly steps: number;
}

interface Following {
  readonly state: Followed;
  readonly event: {
    readonly payload: { readonly taxId?: string | null; readonly email?: string | null };
  };
}

interface Projecting<Row extends object> {
  readonly event: {
    readonly id: string;
    readonly aggregateId: string;
    readonly payload: Readonly<Record<string, string | null>>;
  };
  readonly table: Table<Row>;
}

interface Querying<Row extends object> {
  readonly query: { readonly payload: Readonly<Record<string, string>> };
  readonly table: Table<Row>;
}

const said = { purposes: ["Serve the person"], sources: ["data-subject"] };

// What every category holds, as a deploy may move the address to any of them.
const ADDRESS = "identifiers";

// The state holds every value a command reads of the customer's events.
const evolve = ({ state, event }: Folding) => ({
  read: [...state.read, ...Object.values(event.payload)],
});

const entered = {
  project: ({ event, table }: Projecting<EntryRow>) =>
    table.upsert({ entryId: event.id, customerId: event.aggregateId, ...event.payload }),
};

// Dispatched by name with the customer and the fields of the event it appends, in the clear.
const appending = (event: string, fields: readonly string[]) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object(
        Object.fromEntries(
          ["customerId", ...fields].map((field) => [field, notPersonal(z.string())]),
        ),
      ),
    handler: ({ command, events }: Handling) => [
      events[event]?.(Object.fromEntries(fields.map((field) => [field, command.payload[field]]))),
    ],
  },
});

/**
 * The app under test as a deploy declares it. `heard` is told the state `peek` was given, and
 * `stepped` the one each step of the process was.
 */
export const registryOf = (
  { laws, records, contact, address, follows }: Declaration,
  heard: (state: unknown) => void,
  stepped: (state: unknown) => void,
): Registry => {
  const personal = (category: Category | null) => (args: EventPayloadArgs | CommandPayloadArgs) => {
    const { z } = args;
    if (category === null) return args.notPersonal(z.string());
    return category === "default"
      ? args.personal(z.string())
      : args.personal(z.string(), { category: category as never });
  };
  const column = (f: FieldsArgs["f"], category: Category) =>
    category === "default"
      ? f.string().optional().personal()
      : f
          .string()
          .optional()
          .personal({ category: category as never });
  // What the GDPR requires kept the other law reads as a contract, each under its own name, so
  // that a law reading another's value shows in what a forgetting keeps.
  const both = laws.length > 1;
  return stamped({
    personalData: under(
      {
        automatedDecisions: {},
        categories: {
          invoices: {
            basis: both
              ? { gdpr: "legal-obligation", "keeps-nothing": "contract" }
              : "legal-obligation",
            retention: "6y",
            holds: ["government-ids", ADDRESS],
            ...said,
          },
          contracts: {
            basis: both ? { gdpr: "legal-obligation", otherwise: "contract" } : "legal-obligation",
            retention: "6y",
            holds: [ADDRESS],
            ...said,
          },
          records: {
            basis: records.exempt ? "public-task" : "contract",
            retention: records.retention,
            holds: [ADDRESS],
            ...said,
          },
          contact: {
            basis: "consent",
            retention: contact.retention,
            holds: [ADDRESS],
            ...said,
          },
        },
      } as unknown as PersonalDataModule,
      laws.map((name) => LAWS[name]),
    ),
    aggregates: {
      customer: {
        stateFingerprint: `address in ${address}`,
        state: { initialState: { read: [] } },
        events: {
          customerRegistered: {
            payload: (args: EventPayloadArgs) =>
              args.z.object({ name: personal("default")(args), email: personal("contact")(args) }),
            evolve,
          },
          invoiceIssued: {
            payload: (args: EventPayloadArgs) =>
              args.z.object({
                taxId: personal("invoices")(args),
                address: personal(address)(args),
                email: personal("contact")(args),
              }),
            evolve,
          },
          recordFiled: {
            payload: (args: EventPayloadArgs) => args.z.object({ note: personal("records")(args) }),
            evolve,
          },
          // Names the customer and holds nothing of theirs: their activity, which a retention
          // counts from. `said` is text of nobody's that may read as a value of theirs.
          customerVisited: {
            payload: ({ z, person, notPersonal }: EventPayloadArgs) =>
              z.object({ customerId: person(z.string()), said: notPersonal(z.string()) }),
            evolve: ({ state }: Folding) => state,
          },
        },
        commands: {
          register: appending("customerRegistered", ["name", "email"]),
          invoice: appending("invoiceIssued", ["taxId", "address", "email"]),
          file: appending("recordFiled", ["note"]),
          visit: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()), said: notPersonal(z.string()) }),
              handler: ({ command: { payload }, events }: Handling) => [
                events.customerVisited?.({ customerId: payload.customerId, said: payload.said }),
              ],
            },
          },
          peek: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ customerId: notPersonal(z.string()) }),
              handler: ({ state }: Handling) => {
                heard(state);
                return [];
              },
            },
          },
          // Always fails, quoting what it was given: its letter holds its payload and its error.
          remind: {
            module: {
              payload: (args: CommandPayloadArgs) =>
                args.z.object({
                  customerId: args.notPersonal(args.z.string()),
                  email: personal("contact")(args),
                  taxId: personal("invoices")(args),
                }),
              handler: ({ command }: Handling) => {
                throw new Error(`No reminder reaches ${command.payload.email}`);
              },
            },
          },
          // The same, of the person's name alone, in the category the app's own retention ends.
          greet: {
            module: {
              payload: (args: CommandPayloadArgs) =>
                args.z.object({
                  customerId: args.notPersonal(args.z.string()),
                  name: personal("default")(args),
                }),
              handler: ({ command }: Handling) => {
                throw new Error(`No greeting reaches ${command.payload.name}`);
              },
            },
          },
        },
        policies: {},
        // Follows each customer from their first invoice on, and writes its state whole at each
        // invoice and each visit.
        processes: {
          following: {
            module: {
              config: ({
                events,
              }: {
                readonly events: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
              }) => ({
                startedBy: [events.customer?.InvoiceIssued],
                timeout: "36500d",
              }),
              state: ({ z, personal: marked, notPersonal }: ProcessStateArgs) => {
                const text = () =>
                  marked(z.string(), { category: "invoices" as never })
                    .nullable()
                    .default(null);
                return z.object({
                  first: text(),
                  last: text(),
                  // Of `contact` in the event.
                  email: text(),
                  steps: notPersonal(z.number()).default(0),
                });
              },
              ...(follows === null ? {} : { restricted: follows }),
            },
            handlers: {
              customer: {
                invoiceIssued: {
                  handler: ({ state, event }: Following) => {
                    stepped(state);
                    const { taxId = null, email = null } = event.payload;
                    const steps = state.steps + 1;
                    return { first: state.first ?? taxId, last: taxId, email, steps };
                  },
                },
                customerVisited: {
                  handler: ({ state }: Following) => {
                    stepped(state);
                    return { steps: state.steps + 1 };
                  },
                },
              },
            },
          },
        },
      },
    },
    readModels: {
      // A row per event. Each column is in the category of the field it copies, but the address,
      // in `contact` wherever the event's is, as the event always carries the person's email.
      entries: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            entryId: f.string().primaryKey().notPersonal(),
            customerId: f.string().index().person(),
            name: column(f, "default"),
            email: f
              .string()
              .optional()
              .index()
              .personal({ category: "contact" as never }),
            taxId: f
              .string()
              .optional()
              .index()
              .personal({ category: "invoices" as never }),
            address: column(f, "contact"),
            note: column(f, "records"),
          }),
        },
        projections: {
          customer: { customerRegistered: entered, invoiceIssued: entered, recordFiled: entered },
        },
        queries: {
          entries: { handler: ({ table }: Querying<EntryRow>) => table.findMany() },
          entriesByEmail: {
            payload: ({ z }: PayloadArgs) => z.object({ email: z.string() }),
            handler: ({ query, table }: Querying<EntryRow>) =>
              table.findMany({ where: { email: query.payload.email as string } }),
          },
          entriesByTaxId: {
            payload: ({ z }: PayloadArgs) => z.object({ taxId: z.string() }),
            handler: ({ query, table }: Querying<EntryRow>) =>
              table.findMany({ where: { taxId: query.payload.taxId as string } }),
          },
        },
      },
      // A row per customer, which keeps the tax ids of their first invoice and of their last, and
      // is read and written whole at each invoice and each visit.
      accounts: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            customerId: f.string().primaryKey().person(),
            visits: f.number().notPersonal(),
            taxId: column(f, "invoices"),
            lastTaxId: column(f, "invoices"),
          }),
        },
        projections: {
          customer: {
            invoiceIssued: {
              project: async ({ event, table }: Projecting<AccountRow>) => {
                const { aggregateId: customerId, payload } = event;
                const { taxId = null } = payload;
                const row = await table.findOne({ customerId });
                await table.upsert({
                  ...(row ?? { customerId, visits: 0, taxId }),
                  lastTaxId: taxId,
                });
              },
            },
            customerVisited: {
              project: async ({ event, table }: Projecting<AccountRow>) => {
                const row = await table.findOne({ customerId: event.aggregateId });
                if (row !== null) await table.upsert({ ...row, visits: row.visits + 1 });
              },
            },
          },
        },
        queries: {
          accounts: { handler: ({ table }: Querying<AccountRow>) => table.findMany() },
        },
      },
      // A row per customer, with the tax id of every invoice in one field.
      histories: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            customerId: f.string().primaryKey().person(),
            taxIds: f
              .json()
              .optional()
              .personal({ category: "invoices" as never }),
          }),
        },
        projections: {
          customer: {
            invoiceIssued: {
              project: async ({ event, table }: Projecting<HistoryRow>) => {
                const { aggregateId: customerId, payload } = event;
                const before = (await table.findOne({ customerId }))?.taxIds ?? [];
                const taxIds = [...before, ...(payload.taxId == null ? [] : [payload.taxId])];
                await table.upsert({ customerId, taxIds: taxIds.length === 0 ? null : taxIds });
              },
            },
          },
        },
        queries: {
          histories: { handler: ({ table }: Querying<HistoryRow>) => table.findMany() },
        },
      },
      // A row per customer with the tax id of their last invoice, and one more that is the other
      // customer's and holds the same value: as the invoice gives it, and as read of that row at a
      // visit.
      mirrors: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            mirrorId: f.string().primaryKey().notPersonal(),
            customerId: f.string().index().person(),
            taxId: column(f, "invoices"),
            told: column(f, "contact"),
          }),
        },
        projections: {
          customer: {
            invoiceIssued: {
              project: async ({ event, table }: Projecting<MirrorRow>) => {
                const { aggregateId: customerId, payload } = event;
                const { taxId = null } = payload;
                await table.upsert({ mirrorId: `of ${customerId}`, customerId, taxId, told: null });
                await table.upsert({
                  mirrorId: `beside ${customerId}`,
                  customerId: customerId === "ana" ? "bo" : "ana",
                  taxId,
                  told: null,
                });
              },
            },
            customerVisited: {
              project: async ({ event, table }: Projecting<MirrorRow>) => {
                const read = await table.findOne({ mirrorId: `of ${event.aggregateId}` });
                if (read === null) return;
                await table.update(
                  { mirrorId: `beside ${event.aggregateId}` },
                  { taxId: read.taxId, told: read.taxId === null ? null : `Told ${read.taxId}` },
                );
              },
            },
          },
        },
        queries: {
          mirrors: { handler: ({ table }: Querying<MirrorRow>) => table.findMany() },
        },
      },
    },
  } as unknown as Registry);
};
