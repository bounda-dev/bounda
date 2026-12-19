import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";

interface DeliveryRow {
  readonly invoiceId: string;
  readonly customerId: string;
  readonly address: string | null;
}

interface MailingRow {
  readonly customerId: string;
  readonly email: string | null;
}

type Events = Record<string, (payload: unknown) => unknown>;

const registry = stamped({
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
      contact: {
        basis: "consent",
        retention: "1y",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string(), { category: "contact" as never }) }),
          evolve: () => ({}),
        },
        invoiceIssued: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              invoiceId: notPersonal(z.string()),
              address: personal(z.string(), { category: "invoices" as never }),
            }),
          evolve: () => ({}),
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
              events: Events;
            }) => [events.customerRegistered?.({ email: command.payload.email })],
          },
        },
        issueInvoice: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                invoiceId: notPersonal(z.string()),
                address: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { invoiceId: string; address: string } };
              events: Events;
            }) => [
              events.invoiceIssued?.({
                invoiceId: command.payload.invoiceId,
                address: command.payload.address,
              }),
            ],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {
    // The event's field is kept by law; the column that copies it is in a category a forgetting
    // does not keep.
    deliveries: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          invoiceId: f.string().primaryKey().notPersonal(),
          customerId: f.string().index().person(),
          address: f
            .string()
            .index()
            .personal({ category: "contact" as never }),
        }),
      },
      projections: {
        customer: {
          invoiceIssued: {
            project: ({
              event,
              table,
            }: {
              event: {
                aggregateId: string;
                payload: { invoiceId: string; address: string | null };
              };
              table: Table<DeliveryRow>;
            }) =>
              table.upsert({
                invoiceId: event.payload.invoiceId,
                customerId: event.aggregateId,
                address: event.payload.address,
              }),
          },
        },
      },
      queries: {
        deliveriesOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { customerId: string } };
            table: Table<DeliveryRow>;
          }) =>
            table.findMany({
              where: { customerId: query.payload.customerId },
              orderBy: { field: "invoiceId", direction: "asc" },
            }),
        },
        deliveriesAt: {
          payload: ({ z }: PayloadArgs) => z.object({ address: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { address: string } };
            table: Table<DeliveryRow>;
          }) => table.findMany({ where: { address: query.payload.address } }),
        },
      },
    },
    // The other way round: the column is kept by law, the event's field is not.
    mailings: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          email: f.string().personal({ category: "invoices" as never }),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              table: Table<MailingRow>;
            }) => table.upsert({ customerId: event.aggregateId, email: event.payload.email }),
          },
        },
      },
      queries: {
        mailings: {
          handler: ({ table }: { table: Table<MailingRow> }) => table.findMany(),
        },
      },
    },
  },
} as unknown as Registry);

const adapters: readonly (readonly [string, () => Adapter])[] = [
  ["in memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const setUp = async (adapter: Adapter) => {
  const { app, clock } = await createTestApp({ registry, adapter });
  stops.push(() => app.stop());
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  const queries = app.queries as unknown as Record<
    string,
    (payload?: unknown, options?: { includeRestricted?: RestrictionBasis }) => Promise<unknown>
  >;
  const register = async (customerId: string) => {
    await commands.registerCustomer?.({ customerId, email: `${customerId}@example.com` });
    await app.runUntilIdle();
  };
  const invoice = async (customerId: string, invoiceId: string, address: string) => {
    await commands.issueInvoice?.({ customerId, invoiceId, address });
    await app.runUntilIdle();
  };
  const deliveries = () => queries.deliveriesOf?.({ customerId: "ana" });
  const deliveriesAt = (address: string) => queries.deliveriesAt?.({ address });
  // From then on the clock moves on every read, as a real one does between a forgetting asked for
  // and its keys kept.
  const tick = () => {
    const now = clock.now;
    clock.now = () => {
      clock.advance(1);
      return now();
    };
  };
  return { app, queries, register, invoice, deliveries, deliveriesAt, tick };
};

const OLD = { invoiceId: "i-1", customerId: "ana", address: "1 Old St" };
const NEW = { invoiceId: "i-2", customerId: "ana", address: "2 New St" };

describe.each(adapters)(
  "a column in another category than the event's field, %s",
  (_, adapterOf) => {
    it("stays forgotten through a rebuild once the person holds a key of its category again", async () => {
      const { app, register, invoice, deliveries, deliveriesAt } = await setUp(adapterOf());
      await register("ana");
      await invoice("ana", "i-1", "1 Old St");
      expect(await deliveries()).toEqual([OLD]);
      expect(await deliveriesAt("1 Old St")).toEqual([OLD]);
      await app.forget("ana");
      await app.runUntilIdle();
      expect(await deliveries()).toEqual([{ ...OLD, address: null }]);
      expect(await deliveriesAt("1 Old St")).toEqual([]);
      // Back, with a key of the column's category the forgetting never covered.
      await register("ana");
      await invoice("ana", "i-2", "2 New St");
      expect(await deliveries()).toEqual([{ ...OLD, address: null }, NEW]);
      // The event still opens, kept by law: its copy went with the category it was kept in.
      await app.rebuildReadModel("deliveries");
      expect(await deliveries()).toEqual([{ ...OLD, address: null }, NEW]);
      // Nor does its blind index find the row by the value it no longer reads.
      expect(await deliveriesAt("1 Old St")).toEqual([]);
      expect(await deliveriesAt("2 New St")).toEqual([NEW]);
    });

    it("leaves no blind index of the value through a rebuild while the person holds no key", async () => {
      const { app, invoice, deliveries, deliveriesAt } = await setUp(adapterOf());
      await invoice("ana", "i-1", "1 Old St");
      await app.forget("ana");
      await app.runUntilIdle();
      await app.rebuildReadModel("deliveries");
      expect(await deliveries()).toEqual([{ ...OLD, address: null }]);
      expect(await deliveriesAt("1 Old St")).toEqual([]);
    });

    it("stays forgotten through a rebuild after a consent withdrawn and given again", async () => {
      const { app, register, invoice, deliveries } = await setUp(adapterOf());
      await register("ana");
      await invoice("ana", "i-1", "1 Old St");
      await app.forget("ana", { categories: ["contact" as never] });
      await app.runUntilIdle();
      expect(await deliveries()).toEqual([{ ...OLD, address: null }]);
      await register("ana");
      await invoice("ana", "i-2", "2 New St");
      await app.rebuildReadModel("deliveries");
      expect(await deliveries()).toEqual([{ ...OLD, address: null }, NEW]);
    });

    it("stays under the key a forgetting kept through a rebuild, out of a query that names no basis", async () => {
      const { app, queries, register, invoice, tick } = await setUp(adapterOf());
      tick();
      await invoice("ana", "i-1", "1 Old St");
      await register("ana");
      const mailing = { customerId: "ana", email: "ana@example.com" };
      expect(await queries.mailings?.()).toEqual([mailing]);
      await app.forget("ana", { categories: ["invoices" as never] });
      await app.runUntilIdle();
      await invoice("ana", "i-2", "2 New St");
      const kept = async () => {
        expect(await queries.mailings?.()).toEqual([]);
        expect(
          await queries.mailings?.(undefined, { includeRestricted: "erasure-exemption" }),
        ).toEqual([mailing]);
      };
      await kept();
      await app.rebuildReadModel("mailings");
      await kept();
    });
  },
);
