import { describe, expect, it } from "vitest";
import type { ForgetLedger, ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Table as RowTable } from "../../adapter/storage/table.ts";
import {
  pendingEvent,
  testContext,
  testDeadLetter,
  testMetadata,
} from "../../adapter/testing/fixtures.ts";
import { resolveConfig } from "../../config/schema.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import { ConcurrencyError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { type ExportOutcome, MAX_ACCESS_PERSONS } from "../../modules/audit.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { failureUnderCurrentName } from "../aggregate/lineage.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { createStoredCommands } from "../command/stored-commands.ts";
import { type AppStorage, appStorage } from "../events/app-event-store.ts";
import { gdpr } from "../laws/gdpr.ts";
import { recipientTransferOf } from "../laws/gdpr-transfer.ts";
import { buildReadModels } from "../read-model/build-read-models.ts";
import { sealedTable } from "../read-model/sealed-table.ts";
import { createSealingKeyRing } from "../read-model/sealing-keys.ts";
import type {
  ImplementationRecipient,
  RecipientRuntime,
  RecipientsRuntime,
} from "../recipients/build.ts";
import { recipientsOf } from "../recipients/listing.ts";
import { called, keysOver, sealingKeysOf, testWrapping } from "../test-support.ts";
import { sealAnswer } from "./answers.ts";
import { createAtRestSealer } from "./at-rest.ts";
import { buildPersonalCategories } from "./categories.ts";
import { sealCommandPayload } from "./commands.ts";
import { seal } from "./crypto.ts";
import { sealError } from "./errors.ts";
import type { ExportedStore } from "./export.ts";
import type { TenantExportCounts, TenantExportPart, TenantExportRecord } from "./tenant-export.ts";
import {
  recordedTenantExport,
  type StreamedTenantExport,
  streamTenantExport,
  TenantDataChangedError,
} from "./tenant-export-stream.ts";

// What a port holds of the one implementation it has, which it sends through.
const through = (recipient: ImplementationRecipient) => ({
  chosen: recipient.implementation,
  recipient,
  implementations: new Map([[recipient.implementation, recipient]]),
  formerImplementations: new Map(),
});

const NO_RECIPIENTS: RecipientsRuntime = { all: [], byPort: {}, byOwner: {} };

type Table = RowTable<Record<string, unknown>>;

const DAY = 86_400_000;
const invoices = { category: "invoices" as never };

const registry: Registry = stamped({
  aggregates: {
    customer: {
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.email()), plan: z.string() }),
          evolve: () => ({}),
        },
      },
      commands: {
        remindCustomer: {
          module: {
            payload: ({ z, personal }: CommandPayloadArgs) =>
              z.object({ customerId: z.string(), email: personal(z.email()) }),
            handler: () => [],
          },
        },
      },
      policies: {},
      processes: {},
    },
    order: {
      events: {
        orderPlaced: {
          payload: ({ z, personal, person }: EventPayloadArgs) =>
            z.object({
              customerId: person(z.string()),
              note: personal(z.string(), invoices).optional(),
              phone: personal(z.string()).optional(),
              total: z.number(),
            }),
          evolve: () => ({}),
        },
      },
      // `OrderPlaced` was `OrderCreated`.
      upcasts: { orderPlaced: { formerly: ["OrderCreated"] } },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {
    orderNotes: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey(),
          customerId: f.string().person(),
          note: f.string().personal(invoices).optional(),
          total: f.number(),
        }),
      },
      projections: {},
      queries: {},
    },
    // No field marked: its rows name nobody.
    orderTotals: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey(),
          total: f.number(),
        }),
      },
      projections: {},
      queries: {},
    },
  },
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "legal-obligation",
        retention: "60d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
    },
  },
});

const categories = buildPersonalCategories({
  module: registry.personalData,
  retention: { months: 0, ms: 30 * DAY },
});

// Orders placed before their note was named a remark: an upcast renames it.
const renamed: Registry = {
  ...registry,
  aggregates: {
    ...registry.aggregates,
    order: {
      ...registry.aggregates.order,
      upcasts: {
        orderPlaced: {
          formerly: ["OrderCreated"],
          upcasts: [
            ({ remark, ...payload }: { readonly remark?: unknown }) => ({
              ...payload,
              note: remark,
            }),
          ],
        },
      },
    },
  },
} as Registry;

const entry = (personId: string, at: number): ForgetLedgerEntry => ({
  personId,
  categories: null,
  eventId: `e-${personId}`,
  forgottenAt: new Date(Date.UTC(2026, 0, 1, 0, 0, at)).toISOString(),
  reason: "requested",
});

// A ledger that pages its entries as a store does.
const ledgerOf = (entries: readonly ForgetLedgerEntry[]): ForgetLedger => ({
  append: async () => undefined,
  read: async ({ after, limit }) =>
    entries
      .filter(
        (entry) =>
          after === undefined ||
          entry.forgottenAt > after.forgottenAt ||
          (entry.forgottenAt === after.forgottenAt && entry.eventId > after.eventId),
      )
      .slice(0, limit),
  readLanded: async () => [],
  readMark: async () => [],
  raiseMark: async () => undefined,
  clear: async () => true,
  fence: { read: async () => ({ state: "open" }), set: async (fence) => fence },
});

const setup = async (from: Registry = registry) => {
  const aggregates = buildAggregates({ registry: from, ports: {} });
  const readModels = await buildReadModels({
    registry: from,
    config: resolveConfig({ storage: memory(), readModels: { orderNotes: memory() } }, [gdpr]),
    logger: silentLogger,
  });
  const written = await memory().createStorage();
  const storage: AppStorage = appStorage({
    // The kinds of event the store held when the app started, one whose module it no longer has.
    stored: storedTypesOf([
      { aggregateType: "order", type: "OrderShipped", schemaVersion: 1, opened: false },
    ]),
    storage: written,
    aggregates,
    processes: { byName: {} },
    wrapping: testWrapping(),
    atRest: {
      ...createAtRestSealer(
        await crypto.subtle.importKey("raw", new Uint8Array(32), "HKDF", false, ["deriveKey"]),
      ),
      lookups: async (key) => [key],
      held: () => Promise.reject(new Error("not asked")),
    },
  });
  const table = (name: string): Table => {
    const readModel = readModels.byName[name];
    if (readModel === undefined) throw new Error(`no read model ${name}`);
    return sealedTable({
      context: {
        layout: readModel.layout,
        keys: createSealingKeyRing({ keys: sealingKeysOf(storage), fetching: true }),
        indexer: null,
        event: () => null,
      },
      table: readModel.storage.table,
    }) as Table;
  };
  const pages: string[] = [];
  const stream = ({
    batchSize = 2,
    ledger = null,
    recipients = NO_RECIPIENTS,
    stores = [],
    onPage = async () => {
      called(pages, "page");
    },
  }: {
    readonly batchSize?: number;
    readonly ledger?: ForgetLedger | null;
    readonly recipients?: RecipientsRuntime;
    readonly stores?: readonly ExportedStore[];
    readonly onPage?: () => Promise<void>;
  } = {}) =>
    streamTenantExport({
      storage,
      aggregates,
      storedCommands: createStoredCommands({
        aggregates,
        eventStore: storage.eventStore,
        started: [],
      }),
      failureUnderCurrentName: failureUnderCurrentName({
        eventStore: written.eventStore,
        aggregates,
      }),
      // A process whose state marks an email, as its schema would.
      processes: {
        byName: {
          "customer.watch": {
            personal: { person: null, fields: ["email"], categories: { email: "default" } },
          },
        },
      } as never,
      readModels,
      sealing: { keys: sealingKeysOf(storage), indexer: null, redactions: async () => [] },
      clock: createFixedClock(),
      batchSize,
      categories,
      recipients,
      ports: new Map([["invoices", ["order.billing", "order.ledger"]]]),
      stores,
      tenant: "acme",
      exportId: "x-1",
      ledger,
      frozenAt: "2026-01-01T00:00:00.000Z",
      onPage,
    });
  const exported = async (args?: Parameters<typeof stream>[0]): Promise<TenantExportPart[]> => {
    const { header, parts } = await stream(args);
    const all: TenantExportPart[] = [{ kind: "header", header }];
    for await (const part of parts) called(all, part);
    return all;
  };
  const append = (aggregateType: string, aggregateId: string, type: string, payload: object) =>
    storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType, aggregateId, version: 1, type, payload })],
    });
  const register = (aggregateId: string, email: string) =>
    append("customer", aggregateId, "CustomerRegistered", { email, plan: "pro" });
  const place = (aggregateId: string, payload: object) =>
    append("order", aggregateId, "OrderPlaced", payload);
  const reminder = (customerId: string, email: string) =>
    sealCommandPayload({
      type: "RemindCustomer",
      aggregateId: customerId,
      payload: { customerId, email },
      marks: aggregates.commandsByType.RemindCustomer?.command.personal ?? null,
      keys: keysOver(storage.personalKeys),
    });
  // A person's key of the default category, made when they hold none.
  const keyed = async (person: string) => {
    await storage.personalKeys.create(person, "default");
    const held = (await storage.personalKeys.list(person)).find(
      ({ category }) => category === "default",
    );
    return { person, fingerprint: held?.key.fingerprint ?? "" };
  };
  const failure = async (person: string | null, message: string, read?: readonly string[]) => {
    const error = new Error(message);
    error.stack = `Error: ${message}\n    at handler`;
    return sealError({
      error,
      person,
      ...(read === undefined ? {} : { read: await Promise.all(read.map(keyed)) }),
      keys: keysOver(storage.personalKeys),
    });
  };
  const restrict = (person: string, categories: readonly string[] | null) =>
    storage.persons.restrict(person, {
      ground: "accuracy-contested",
      categories,
      since: new Date("2026-01-01T00:00:00.000Z"),
      by: "r-1",
    });
  return {
    storage,
    written,
    stream,
    exported,
    register,
    place,
    reminder,
    failure,
    restrict,
    keyed,
    table,
    pages,
  };
};

const of = <Kind extends TenantExportPart["kind"]>(
  parts: readonly TenantExportPart[],
  kind: Kind,
): Extract<TenantExportPart, { readonly kind: Kind }>[] =>
  parts.filter(
    (part): part is Extract<TenantExportPart, { readonly kind: Kind }> => part.kind === kind,
  );

describe("streamTenantExport", () => {
  it("hands out every event up to the head, its whole payload opened and its marked fields named", async () => {
    const { exported, register, place, restrict, storage } = await setup();
    await register("c-1", "ana@example.com");
    await place("o-1", { customerId: "c-1", note: "ring twice", total: 10 });
    await register("c-2", "bo@example.com");
    await place("o-2", { customerId: "c-2", total: 20 });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-3",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "order",
          aggregateId: "o-3",
          version: 1,
          type: "OrderShipped",
          payload: { carrier: "post" },
        }),
      ],
    });
    await restrict("c-2", ["invoices"]);
    const parts = await exported();
    expect(parts[0]).toEqual({
      kind: "header",
      header: {
        format: "bounda.tenant-export",
        version: 12,
        tenant: "acme",
        exportId: "x-1",
        exportedAt: "2026-01-01T00:00:00.000Z",
        position: 5,
        frozenAt: "2026-01-01T00:00:00.000Z",
        reached: { readModels: { orderNotes: 0, orderTotals: 0 }, forgetLedger: null },
        categories: {
          default: {
            laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } },
            purposes: [],
            processedFor: [],
            retired: false,
            holds: null,
            sources: [],
            retention: "30d",
            ports: [],
          },
          invoices: {
            laws: {
              gdpr: {
                basis: "legal-obligation",
                special: null,
                criminal: null,
                erasureExemptions: [{ exemption: "legal-obligation", article: "17(3)(b)" }],
              },
            },
            purposes: ["Serve the person"],
            processedFor: [],
            retired: false,
            holds: ["identifiers"],
            sources: ["data-subject"],
            retention: "60d",
            ports: ["order.billing", "order.ledger"],
          },
        },
        stores: [],
        readModels: ["orderNotes", "orderTotals"],
      },
    });
    expect(of(parts, "event").map(({ event }) => event)).toStrictEqual([
      {
        id: "customer-c-1-1",
        type: "CustomerRegistered",
        aggregateType: "customer",
        aggregateId: "c-1",
        version: 1,
        position: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        metadata: expect.any(Object),
        person: "c-1",
        payload: { email: "ana@example.com", plan: "pro" },
        categories: { email: "default" },
        restricted: [],
        redacted: [],
      },
      expect.objectContaining({
        position: 2,
        person: "c-1",
        payload: { customerId: "c-1", note: "ring twice", total: 10 },
        categories: { note: "invoices" },
        restricted: [],
      }),
      expect.objectContaining({
        position: 3,
        payload: { email: "bo@example.com", plan: "pro" },
        categories: { email: "default" },
        restricted: [],
      }),
      // No note: no field of the restricted category to mark.
      expect.objectContaining({
        position: 4,
        payload: { customerId: "c-2", total: 20 },
        categories: {},
        restricted: [],
      }),
      // A type the aggregate does not define marks nothing, and names nobody.
      expect.objectContaining({
        position: 5,
        person: null,
        payload: { carrier: "post" },
        categories: {},
        restricted: [],
      }),
    ]);
    // Written while they were not restricted.
    await storage.persons.unrestrict("c-2", await storage.persons.restrictions("c-2"));
    await place("o-4", { customerId: "c-2", note: "leave it", total: 5 });
    await restrict("c-2", ["invoices"]);
    await restrict("c-1", null);
    const again = of(await exported(), "event").map(({ event }) => event);
    expect(again.map(({ position, restricted }) => [position, restricted])).toEqual([
      [1, ["email"]],
      [2, ["note"]],
      [3, []],
      [4, []],
      [5, []],
      [6, ["note"]],
    ]);
  });

  it("restricts each field by the person its envelope names, as an event written past the runtime may hold values sealed for two persons", async () => {
    const { exported, register, restrict, storage, written } = await setup();
    await register("c-1", "ana@example.com");
    await register("c-2", "bo@example.com");
    const [ana, bo] = await written.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const envelope = (event: StoredEvent | undefined) =>
      (event?.payload as { email: unknown } | undefined)?.email;
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-1",
          version: 1,
          person: "c-1",
          payload: { customerId: "c-1", contact: envelope(ana), gift: envelope(bo), total: 10 },
        }),
      ],
    });
    const order = async () =>
      of(await exported(), "event").find(({ event }) => event.aggregateType === "order")?.event;
    expect(await order()).toMatchObject({
      person: "c-1",
      payload: { contact: "ana@example.com", gift: "bo@example.com" },
      categories: { contact: "default", gift: "default" },
      restricted: [],
    });
    await restrict("c-2", null);
    expect((await order())?.restricted).toEqual(["gift"]);
    await storage.persons.unrestrict("c-2", await storage.persons.restrictions("c-2"));
    await restrict("c-1", null);
    expect((await order())?.restricted).toEqual(["contact"]);
  });

  it("names a sealed field an upcast renamed by its current name, in the category its envelope names, and restricts it by that category", async () => {
    const { exported, restrict, storage, written } = await setup(renamed);
    const remark = await seal({
      key: await storage.personalKeys.create("c-1", "default"),
      person: "c-1",
      category: "default",
      value: "ring twice",
    });
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-1",
          version: 1,
          person: "c-1",
          payload: { customerId: "c-1", remark, total: 10 },
        }),
      ],
    });
    const order = async () => of(await exported(), "event")[0]?.event;
    const held = await order();
    expect([held?.payload, held?.categories, held?.restricted]).toEqual([
      { customerId: "c-1", note: "ring twice", total: 10 },
      { note: "default" },
      [],
    ]);
    await restrict("c-1", ["invoices"]);
    expect((await order())?.restricted).toEqual([]);
    await restrict("c-1", ["default"]);
    expect((await order())?.restricted).toEqual(["note"]);
  });

  it("names a sealed field an upcast moved where the schema declares no field by the category its envelope names", async () => {
    const memoed = {
      ...renamed,
      aggregates: {
        ...renamed.aggregates,
        order: {
          ...renamed.aggregates.order,
          upcasts: {
            orderPlaced: {
              upcasts: [
                ({ remark, ...payload }: { readonly remark?: unknown }) => ({
                  ...payload,
                  memo: remark,
                }),
              ],
            },
          },
        },
      },
    } as Registry;
    const { exported, storage, written } = await setup(memoed);
    const remark = await seal({
      key: await storage.personalKeys.create("c-1", "invoices"),
      person: "c-1",
      category: "invoices",
      value: "ring twice",
    });
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-1",
          version: 1,
          person: "c-1",
          payload: { customerId: "c-1", remark, total: 10 },
        }),
      ],
    });
    expect(of(await exported(), "event")[0]?.event.categories).toEqual({ memo: "invoices" });
  });

  it("restricts a field an upcast made of the values of two persons by the restrictions of either", async () => {
    const joined = {
      ...renamed,
      aggregates: {
        ...renamed.aggregates,
        order: {
          ...renamed.aggregates.order,
          upcasts: {
            orderPlaced: {
              upcasts: [
                ({ remark, gift, ...payload }: Readonly<Record<string, unknown>>) => ({
                  ...payload,
                  note: `${remark} / ${gift}`,
                }),
              ],
            },
          },
        },
      },
    } as Registry;
    const { exported, restrict, storage, written } = await setup(joined);
    const sealedFor = async (person: string, value: string) =>
      seal({
        key: await storage.personalKeys.create(person, "default"),
        person,
        category: "default",
        value,
      });
    // Written past the runtime: the gift's envelope names another person.
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-1",
          version: 1,
          person: "c-1",
          payload: {
            customerId: "c-1",
            remark: await sealedFor("c-1", "ring twice"),
            gift: await sealedFor("c-2", "flowers"),
            total: 10,
          },
        }),
      ],
    });
    const order = async () => of(await exported(), "event")[0]?.event;
    expect(await order()).toMatchObject({
      payload: { note: "ring twice / flowers" },
      restricted: [],
    });
    await restrict("c-2", ["default"]);
    expect((await order())?.restricted).toEqual(["note"]);
  });

  it("names the fields of a process's lifecycle event its state marks, none of one that carries no state, and none of a process it does not have", async () => {
    const { exported, written } = await setup();
    for (const process of ["customer.watch", "customer.gone"]) {
      await written.eventStore.append({
        aggregateType: `process:${process}`,
        aggregateId: "c-1",
        expectedVersion: 0,
        events: [
          pendingEvent({
            aggregateType: `process:${process}`,
            aggregateId: "c-1",
            version: 1,
            type: "ProcessHandled",
            payload: { state: { email: "ana@example.com", step: 1 } },
            person: "c-1",
          }),
        ],
      });
    }
    await written.eventStore.append({
      aggregateType: "process:customer.watch",
      aggregateId: "c-1",
      expectedVersion: 1,
      events: [
        pendingEvent({
          aggregateType: "process:customer.watch",
          aggregateId: "c-1",
          version: 2,
          type: "ProcessCompleted",
          payload: { eventId: "e-1" },
        }),
      ],
    });
    expect(
      of(await exported(), "event").map(({ event }) => [event.payload, event.categories]),
    ).toEqual([
      [{ state: { email: "ana@example.com", step: 1 } }, { email: "default" }],
      [{ state: { email: "ana@example.com", step: 1 } }, {}],
      [{ eventId: "e-1" }, {}],
    ]);
  });

  it("marks restricted the fields a forgetting kept, opened under a key it kept, and no field after", async () => {
    const { exported, register, place, storage } = await setup();
    await register("c-1", "ana@example.com");
    // Opened under two keys, one of which a forgetting keeps.
    await place("o-1", { customerId: "c-1", note: "ring twice", phone: "555", total: 10 });
    const invoiceKey = (await storage.personalKeys.list("c-1")).find(
      ({ category }) => category === "invoices",
    );
    await storage.personalKeys.retain("c-1", invoiceKey?.key.fingerprint ?? "", {
      since: "2026-01-10T00:00:00.000Z",
      lastActiveAt: "2026-01-05T00:00:00.000Z",
    });
    await place("o-2", { customerId: "c-1", note: "back again", total: 20 });
    const parts = await exported();
    expect(of(parts, "event").map(({ event }) => [event.position, event.restricted])).toEqual([
      [1, []],
      [2, ["note"]],
      [3, []],
    ]);
    expect(of(parts, "person").map(({ person }) => person)).toEqual([
      {
        personId: "c-1",
        lastActiveAt: null,
        forgottenAt: null,
        categories: {
          default: { keptUntil: null, restrictedUntil: null },
          invoices: { keptUntil: null, restrictedUntil: "2026-03-06T00:00:00.000Z" },
        },
        restrictions: [],
        recipients: [],
      },
    ]);
  });

  it("restricts a field by a key a forgetting kept only when its own person's key that opened it was kept, whatever another person's in the event was", async () => {
    const { exported, place, storage, written } = await setup();
    const keep = async (person: string) => {
      const invoiceKey = (await storage.personalKeys.list(person)).find(
        ({ category }) => category === "invoices",
      );
      await storage.personalKeys.retain(person, invoiceKey?.key.fingerprint ?? "", {
        since: "2026-01-10T00:00:00.000Z",
        lastActiveAt: "2026-01-05T00:00:00.000Z",
      });
    };
    await place("o-1", { customerId: "c-1", note: "ring twice", total: 10 });
    await keep("c-1");
    // Under the key ana holds in force since she came back.
    await place("o-2", { customerId: "c-1", note: "back again", total: 20 });
    await place("o-3", { customerId: "c-2", note: "for bo", total: 30 });
    await keep("c-2");
    const [, back, forBo] = await written.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const envelope = (event: StoredEvent | undefined) =>
      (event?.payload as { note: unknown } | undefined)?.note;
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-4",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateId: "o-4",
          version: 1,
          person: "c-1",
          payload: { customerId: "c-1", contact: envelope(back), gift: envelope(forBo), total: 40 },
        }),
      ],
    });
    const order = of(await exported(), "event").find(({ event }) => event.aggregateId === "o-4");
    expect(order?.event).toMatchObject({
      categories: { contact: "invoices", gift: "invoices" },
      restricted: ["gift"],
    });
  });

  it("hands out every person once, from their keys and their records, in order, a page at a time", async () => {
    const { exported, register, restrict, storage } = await setup();
    for (const person of ["c-3", "c-1", "c-5"]) await register(person, `${person}@example.com`);
    // Restricted without any data: a record and no key.
    await restrict("c-2", null);
    await restrict("c-4", ["invoices"]);
    // Recorded as active, and holding a key too.
    await storage.persons.record({
      person: "c-3",
      position: 1,
      lastActiveAt: "2026-01-02T00:00:00.000Z",
      forgottenAt: null,
    });
    const persons = of(await exported({ batchSize: 2 }), "person").map(({ person }) => person);
    expect(persons.map(({ personId }) => personId)).toEqual(["c-1", "c-2", "c-3", "c-4", "c-5"]);
    expect(persons[1]).toEqual({
      personId: "c-2",
      lastActiveAt: null,
      forgottenAt: null,
      categories: {},
      restrictions: [{ ground: "accuracy-contested", categories: null, since: expect.any(String) }],
      recipients: [],
    });
    expect(persons[2]).toMatchObject({
      lastActiveAt: "2026-01-02T00:00:00.000Z",
      categories: { default: { keptUntil: "2026-02-01T00:00:00.000Z", restrictedUntil: null } },
    });
    expect(persons[3]?.restrictions).toEqual([
      { ground: "accuracy-contested", categories: ["invoices"], since: expect.any(String) },
    ]);
    // A page of either store that runs out before the other.
    for (const batchSize of [1, 3, 5, 6]) {
      expect(
        of(await exported({ batchSize }), "person").map(({ person }) => person.personId),
      ).toEqual(["c-1", "c-2", "c-3", "c-4", "c-5"]);
    }
  });

  it("hands out every scheduled command and dead letter, payload and error text opened, whoever they name", async () => {
    const { exported, storage, reminder, failure, restrict } = await setup();
    const ana = await reminder("c-1", "ana@example.com");
    const bo = await reminder("c-2", "bo@example.com");
    for (const [key, sealed, executeAt] of [
      ["command:b", bo, "2026-01-02T00:00:00.000Z"],
      ["command:a", ana, "2026-01-03T00:00:00.000Z"],
      ["command:c", ana, "2026-01-01T00:00:00.000Z"],
    ] as const) {
      await storage.scheduler.schedule({
        dedupeKey: key,
        command: { type: "RemindCustomer", aggregateId: "c", payload: sealed.payload },
        executeAt: new Date(executeAt),
        scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
        context: testContext,
        persons: sealed.persons,
      });
    }
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-2"),
      ...(await failure("c-1", "no mailbox for ana@example.com", ["c-2"])),
      kind: "scheduled",
      handler: "RemindCustomer",
      eventType: "RemindCustomer",
      person: "c-1",
      readPersons: ["c-2"],
      payload: ana.payload,
      persons: ana.persons,
    });
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-1"),
      ...(await failure("c-2", "bo@example.com bounced")),
      errorStack: undefined,
      person: "c-2",
    } as never);
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-3"),
      errorMessage: "in the clear",
      person: null,
    });
    const parts = await exported();
    expect(
      of(parts, "scheduledCommand").map(({ scheduledCommand }) => scheduledCommand),
    ).toStrictEqual([
      {
        dedupeKey: "command:a",
        type: "RemindCustomer",
        aggregateId: "c",
        payload: { customerId: "c-1", email: "ana@example.com" },
        executeAt: "2026-01-03T00:00:00.000Z",
        scheduledAt: "2026-01-01T00:00:00.000Z",
        context: testContext,
        attempts: 0,
        persons: ["c-1"],
        categories: { email: "default" },
        restricted: [],
      },
      expect.objectContaining({
        dedupeKey: "command:b",
        payload: { customerId: "c-2", email: "bo@example.com" },
        persons: ["c-2"],
      }),
      expect.objectContaining({ dedupeKey: "command:c" }),
    ]);
    const letters = of(parts, "deadLetter").map(({ deadLetter }) => deadLetter);
    expect(letters.map(({ id }) => id)).toEqual(["dl-1", "dl-2", "dl-3"]);
    expect(letters[0]).toEqual({
      ...testDeadLetter("dl-1"),
      status: "failed",
      person: "c-2",
      errorName: "Error",
      errorMessage: "bo@example.com bounced",
      persons: [],
      categories: {},
      restricted: [],
    });
    expect(letters[1]).toEqual(
      expect.objectContaining({
        kind: "scheduled",
        readPersons: ["c-2"],
        errorMessage: "no mailbox for ana@example.com",
        errorStack: "Error: no mailbox for ana@example.com\n    at handler",
        payload: { customerId: "c-1", email: "ana@example.com" },
        persons: ["c-1"],
        categories: { email: "default" },
        restricted: [],
      }),
    );
    expect(letters[1]).not.toHaveProperty("$personal");
    expect(letters[2]).toMatchObject({ errorMessage: "in the clear", restricted: [] });
    expect(letters[2]).not.toHaveProperty("payload");

    // Bo is restricted: what is sealed under him, or names him, is marked.
    await restrict("c-2", null);
    const restricted = await exported();
    expect(
      of(restricted, "scheduledCommand").map(({ scheduledCommand }) => [
        scheduledCommand.dedupeKey,
        scheduledCommand.restricted,
      ]),
    ).toEqual([
      ["command:a", []],
      ["command:b", ["email"]],
      ["command:c", []],
    ]);
    expect(
      of(restricted, "deadLetter").map(({ deadLetter }) => [deadLetter.id, deadLetter.restricted]),
    ).toEqual([
      ["dl-1", ["errorMessage"]],
      ["dl-2", ["errorMessage", "errorStack"]],
      ["dl-3", []],
    ]);
    // A restriction of a category marks what holds its fields, and no text.
    await storage.persons.unrestrict("c-2", await storage.persons.restrictions("c-2"));
    await restrict("c-1", ["default"]);
    const byCategory = await exported();
    expect(
      of(byCategory, "deadLetter").map(({ deadLetter }) => [deadLetter.id, deadLetter.restricted]),
    ).toEqual([
      ["dl-1", []],
      ["dl-2", ["email", "errorMessage", "errorStack"]],
      ["dl-3", []],
    ]);
  });

  it("names a scheduled command's fields and its letter's by the category their envelopes name, the fields no mark names any more included", async () => {
    const { exported, storage, restrict } = await setup();
    // Sealed by code that marked the email in `invoices`, and the phone too.
    const { payload, persons } = await sealCommandPayload({
      type: "RemindCustomer",
      aggregateId: "c-1",
      payload: { customerId: "c-1", email: "ana@example.com", phone: "555 0100" },
      marks: {
        person: "customerId",
        fields: ["email", "phone"],
        categories: { email: "invoices", phone: "default" },
      },
      keys: keysOver(storage.personalKeys),
    });
    await storage.scheduler.schedule({
      dedupeKey: "command:a",
      command: { type: "RemindCustomer", aggregateId: "c-1", payload },
      executeAt: new Date("2026-01-02T00:00:00.000Z"),
      scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
      context: testContext,
      persons,
    });
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-1"),
      kind: "scheduled",
      handler: "RemindCustomer",
      eventType: "RemindCustomer",
      person: "c-1",
      payload,
      persons,
    });
    await restrict("c-1", ["invoices"]);

    const parts = await exported();
    const named = { email: "invoices", phone: "default" };
    expect(
      of(parts, "scheduledCommand").map(({ scheduledCommand }) => [
        scheduledCommand.categories,
        scheduledCommand.restricted,
      ]),
    ).toEqual([[named, ["email"]]]);
    expect(
      of(parts, "deadLetter").map(({ deadLetter }) => [
        deadLetter.categories,
        deadLetter.restricted,
      ]),
    ).toEqual([[named, ["email", "errorMessage"]]]);
  });

  it("hands out every subscriber's last failure, its text opened, marked while one it is sealed under is restricted", async () => {
    const { exported, storage, failure, restrict, keyed } = await setup();
    await keyed("c-1");
    const sealed = await failure("c-1", "cannot index ana@example.com", ["c-2"]);
    await storage.subscriberFailures.record({
      subscriber: "projection:a",
      position: 1,
      eventId: "e-1",
      eventType: "CustomerRegistered",
      person: "c-1",
      readPersons: ["c-2"],
      errorName: "Error",
      errorMessage: sealed.errorMessage,
      errorStack: sealed.errorStack,
      failedAt: "2026-01-01T00:00:00.000Z",
    } as never);
    await storage.subscriberFailures.record({
      subscriber: "projection:b",
      position: 2,
      eventId: "e-2",
      eventType: "OrderShipped",
      person: null,
      errorName: "Error",
      errorMessage: "no stack",
      failedAt: "2026-01-01T00:00:00.000Z",
    });
    const failures = (parts: readonly TenantExportPart[]) =>
      of(parts, "subscriberFailure").map(({ subscriberFailure }) => subscriberFailure);
    expect(failures(await exported())).toEqual([
      {
        subscriber: "projection:a",
        position: 1,
        eventId: "e-1",
        eventType: "CustomerRegistered",
        person: "c-1",
        readPersons: ["c-2"],
        errorName: "Error",
        errorMessage: "cannot index ana@example.com",
        errorStack: "Error: cannot index ana@example.com\n    at handler",
        attempts: 1,
        firstFailedAt: "2026-01-01T00:00:00.000Z",
        lastFailedAt: "2026-01-01T00:00:00.000Z",
        resolvedAt: null,
        restricted: [],
      },
      expect.objectContaining({ subscriber: "projection:b", errorMessage: "no stack" }),
    ]);
    await restrict("c-2", ["invoices"]);
    expect(failures(await exported()).map(({ restricted }) => restricted)).toEqual([
      ["errorMessage", "errorStack"],
      [],
    ]);
  });

  it("hands out every remembered answer that still opens, and what it names", async () => {
    const { exported, storage, restrict, keyed } = await setup();
    await keyed("c-1");
    const now = new Date("2026-01-01T00:00:00.000Z");
    const outcome = {
      rejected: "Taken",
      message: "ana@example.com is taken",
      aggregateType: "customer",
      aggregateId: "c-1",
    };
    for (const filed of ["h-2", "h-1", "h-3"]) {
      const sealed = await sealAnswer({
        keys: storage.personalKeys,
        atRest: storage.atRest,
        answer: { key: `confirm-${filed}`, fingerprint: "fp", outcome },
        person: "c-1",
        marks: null,
        payload: {},
        read: [],
      });
      await storage.idempotencyStore.put({
        key: filed,
        answer: filed === "h-3" ? null : sealed.answer,
        persons: filed === "h-3" ? [] : sealed.persons,
        expiresAt: "2026-01-02T00:00:00.000Z",
        now,
      });
    }
    const answers = (parts: readonly TenantExportPart[]) =>
      of(parts, "answer").map(({ answer }) => answer);
    expect(answers(await exported({ batchSize: 1 }))).toEqual([
      {
        idempotencyKey: "confirm-h-1",
        expiresAt: "2026-01-02T00:00:00.000Z",
        outcome,
        persons: ["c-1"],
        restricted: [],
      },
      expect.objectContaining({ idempotencyKey: "confirm-h-2" }),
    ]);
    await restrict("c-1", ["invoices"]);
    expect(answers(await exported()).map(({ restricted }) => restricted)).toEqual([
      ["outcome"],
      ["outcome"],
    ]);
    // Once the person is forgotten, nothing of it opens.
    for (const { key } of await storage.personalKeys.list("c-1")) {
      await storage.personalKeys.remove("c-1", key.fingerprint);
    }
    expect(answers(await exported())).toEqual([]);
  });

  it("hands out every row of every read model, every field of its view, a page at a time", async () => {
    const { exported, storage, table, restrict } = await setup();
    await storage.personalKeys.create("c-1", "invoices");
    const notes = table("orderNotes");
    for (const [orderId, customerId, note] of [
      ["o-3", "c-1", "ring twice"],
      ["o-1", "c-2", undefined],
      ["o-2", "c-1", "leave it"],
    ] as const) {
      await notes.upsert({
        orderId,
        customerId,
        ...(note === undefined ? {} : { note }),
        total: 1,
      });
    }
    await table("orderTotals").upsert({ orderId: "o-9", total: 9 });
    const rows = (parts: readonly TenantExportPart[]) =>
      of(parts, "row").map(({ readModel, row }) => [readModel, row]);
    expect(rows(await exported({ batchSize: 2 }))).toEqual([
      [
        "orderNotes",
        {
          key: "o-1",
          data: { orderId: "o-1", customerId: "c-2", note: null, total: 1 },
          person: "c-2",
          categories: {},
          restricted: [],
        },
      ],
      [
        "orderNotes",
        {
          key: "o-2",
          data: { orderId: "o-2", customerId: "c-1", note: "leave it", total: 1 },
          person: "c-1",
          categories: { note: "invoices" },
          restricted: [],
        },
      ],
      ["orderNotes", expect.objectContaining({ key: "o-3" })],
      [
        "orderTotals",
        {
          key: "o-9",
          data: { orderId: "o-9", total: 9 },
          person: null,
          categories: {},
          restricted: [],
        },
      ],
    ]);
    await restrict("c-1", ["invoices"]);
    expect(of(await exported(), "row").map(({ row }) => row.restricted)).toEqual([
      [],
      ["note"],
      ["note"],
      [],
    ]);
    // What a forgetting kept is opened, marked.
    await storage.persons.unrestrict("c-1", await storage.persons.restrictions("c-1"));
    const [kept] = await storage.personalKeys.list("c-1");
    await storage.personalKeys.retain("c-1", kept?.key.fingerprint ?? "", {
      since: "2026-01-10T00:00:00.000Z",
      lastActiveAt: "2026-01-05T00:00:00.000Z",
    });
    expect(of(await exported(), "row").map(({ row }) => [row.data.note, row.restricted])).toEqual([
      [null, []],
      ["leave it", ["note"]],
      ["ring twice", ["note"]],
      [undefined, []],
    ]);
  });

  it("marks what a command or letter holds of anyone restricted, or of a key a forgetting kept", async () => {
    const { exported, storage, reminder, restrict, keyed } = await setup();
    const ana = await reminder("c-1", "ana@example.com");
    const bo = await keyed("c-2");
    // Stored before Bounda recorded when a command was scheduled.
    await storage.scheduler.schedule({
      dedupeKey: "command:a",
      command: { type: "RemindCustomer", aggregateId: "c", payload: ana.payload },
      executeAt: new Date("2026-01-03T00:00:00.000Z"),
      scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
      context: testContext,
      persons: [...ana.persons, bo],
    });
    const scan = storage.scheduler.scan;
    Object.assign(storage.scheduler, {
      scan: async (args: Parameters<typeof scan>[0]) =>
        (await scan(args)).map(({ scheduledAt: _scheduledAt, ...entry }) => entry),
    });
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-1"),
      kind: "scheduled",
      handler: "RemindCustomer",
      eventType: "RemindCustomer",
      payload: ana.payload,
      persons: [...ana.persons, bo],
    });
    const marked = async () => {
      const parts = await exported();
      return [
        ...of(parts, "scheduledCommand").map(({ scheduledCommand }) => scheduledCommand.restricted),
        ...of(parts, "deadLetter").map(({ deadLetter }) => deadLetter.restricted),
      ];
    };
    const [command] = of(await exported(), "scheduledCommand");
    expect(command?.scheduledCommand).not.toHaveProperty("scheduledAt");
    expect(command?.scheduledCommand.persons).toEqual(["c-1", "c-2"]);
    expect(await marked()).toEqual([[], []]);
    // One of the two it names is restricted.
    await restrict("c-2", null);
    expect(await marked()).toEqual([["email"], ["email"]]);
    await storage.persons.unrestrict("c-2", await storage.persons.restrictions("c-2"));
    const [key] = await storage.personalKeys.list("c-1");
    await storage.personalKeys.retain("c-1", key?.key.fingerprint ?? "", {
      since: "2026-01-10T00:00:00.000Z",
      lastActiveAt: "2026-01-05T00:00:00.000Z",
    });
    expect(await marked()).toEqual([["email"], ["email"]]);
  });

  it("marks a row opened under a key in force, written after a forgetting kept another, as what it is", async () => {
    const { exported, storage, table } = await setup();
    await storage.personalKeys.create("c-1", "invoices");
    const notes = table("orderNotes");
    await notes.upsert({ orderId: "o-1", customerId: "c-1", note: "before", total: 1 });
    const [kept] = await storage.personalKeys.list("c-1");
    await storage.personalKeys.retain("c-1", kept?.key.fingerprint ?? "", {
      since: "2026-01-10T00:00:00.000Z",
      lastActiveAt: "2026-01-05T00:00:00.000Z",
    });
    await storage.personalKeys.create("c-1", "invoices");
    await table("orderNotes").upsert({
      orderId: "o-2",
      customerId: "c-1",
      note: "after",
      total: 2,
    });
    expect(of(await exported(), "row").map(({ row }) => [row.data.note, row.restricted])).toEqual([
      ["before", ["note"]],
      ["after", []],
    ]);
  });

  it("lists each person's recipients as recipientsOf does, their disclosures read once a page", async () => {
    const { exported, register, storage } = await setup();
    for (const person of ["c-1", "c-2", "c-3"]) await register(person, `${person}@example.com`);
    const disclosed = (person: string, category: string) => ({
      person,
      port: "customer.mailer",
      implementation: "postmark",
      recipient: "Postmark",
      laws: {
        gdpr: {
          kind: "processor" as const,
          transfer: {
            safeguard: "standard-contractual-clauses",
            article: "46(2)(c)",
            regime: "US",
            partialAdequacy: null,
          } as const,
        },
      },
      country: "US",
      category,
    });
    await storage.recipients.disclose(
      [disclosed("c-1", "default"), disclosed("c-1", "invoices"), disclosed("c-3", "default")],
      "2026-01-02T00:00:00.000Z",
    );
    // A port declared after the persons' data existed, presumed to hold it.
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "hubspot", categories: ["default"] }],
      1,
      "2026-01-03T00:00:00.000Z",
    );
    await storage.recipients.presumeThrough(3);
    const calls: string[] = [];
    const { disclosures, disclosuresOfMany } = storage.recipients;
    Object.assign(storage.recipients, {
      disclosures: async (person: string) => {
        calls.push(`one ${person}`);
        return disclosures(person);
      },
      disclosuresOfMany: async (persons: readonly string[]) => {
        calls.push(`page ${persons.join(",")}`);
        return disclosuresOfMany(persons);
      },
    });
    // The app declares the port it was presumed of, of the persons' default category.
    const crm: RecipientRuntime = {
      port: "customer.crm",
      owner: "customer",
      name: "crm",
      ...through({
        implementation: "hubspot",
        name: "HubSpot",
        laws: {
          gdpr: {
            kind: "processor" as const,
            transfer: recipientTransferOf("US", "standard-contractual-clauses"),
          },
        },
        country: "US",
      }),
      categories: ["default"],
      // What the listing never reads.
    } as unknown as RecipientRuntime;
    const runtime: RecipientsRuntime = {
      all: [crm],
      byPort: { [crm.port]: crm },
      byOwner: { customer: { crm } },
    };
    const persons = of(await exported({ batchSize: 2, recipients: runtime }), "person").map(
      ({ person }) => person,
    );
    expect(calls).toEqual(["page c-1,c-2", "page c-3"]);
    for (const { personId, recipients } of persons) {
      expect(recipients).toEqual(
        await recipientsOf({ storage, recipients: runtime, categories, personId }),
      );
    }
    expect(
      persons.map(({ recipients }) => recipients.map(({ port, status }) => `${port} ${status}`)),
    ).toEqual([
      ["customer.crm presumed", "customer.mailer disclosed"],
      ["customer.crm presumed"],
      ["customer.crm presumed", "customer.mailer disclosed"],
    ]);
  });

  it("sums the persons' recipients into one part per identity and status, after the persons, with a declared one none is listed for", async () => {
    const { exported, register, storage } = await setup();
    for (const person of ["c-1", "c-2", "c-3"]) await register(person, `${person}@example.com`);
    const disclosed = (person: string, category: string, country = "US") => ({
      person,
      port: "customer.mailer",
      implementation: "postmark",
      recipient: "Postmark",
      laws: {
        gdpr: {
          kind: "processor" as const,
          transfer:
            country === "US"
              ? ({
                  safeguard: "standard-contractual-clauses",
                  article: "46(2)(c)",
                  regime: "US",
                  partialAdequacy: null,
                } as const)
              : null,
        },
      },
      country,
      category,
    });
    await storage.recipients.disclose(
      [disclosed("c-1", "default"), disclosed("c-1", "invoices")],
      "2026-01-02T00:00:00.000Z",
    );
    await storage.recipients.disclose([disclosed("c-3", "default")], "2026-01-04T00:00:00.000Z");
    await storage.recipients.disclose([disclosed("c-1", "default")], "2026-01-05T00:00:00.000Z");
    // The same port under another identity, once it moved: a transfer of its own.
    await storage.recipients.disclose(
      [{ ...disclosed("c-2", "default", "DE"), recipient: "Postmark EU" }],
      "2026-01-03T00:00:00.000Z",
    );
    await storage.recipients.declare(
      [{ port: "customer.crm", implementation: "hubspot", categories: ["default"] }],
      1,
      "2026-01-03T00:00:00.000Z",
    );
    await storage.recipients.presumeThrough(3);
    const crm = {
      port: "customer.crm",
      ...through({
        implementation: "hubspot",
        name: "HubSpot",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: recipientTransferOf("US", "binding-corporate-rules"),
          },
        },
        country: "US",
      }),
      categories: ["default"],
    } as unknown as RecipientRuntime;
    // Declared for every person, who each hold a key of the default category.
    const ledger = {
      port: "order.ledger",
      ...through({
        implementation: "datev",
        name: "Datev",
        laws: { gdpr: { kind: "joint-controller", transfer: null } },
        country: "DE",
      }),
      categories: ["invoices", "default"],
    } as unknown as RecipientRuntime;
    // Declared under its identity now for a category no person holds a key of, so no person is
    // listed for it.
    const mailer = {
      port: "customer.mailer",
      ...through({
        implementation: "postmark",
        name: "Postmark",
        laws: { gdpr: { kind: "processor", transfer: recipientTransferOf("CH", undefined) } },
        country: "CH",
      }),
      categories: ["invoices"],
    } as unknown as RecipientRuntime;
    const runtime: RecipientsRuntime = {
      all: [crm, ledger, mailer],
      byPort: { [crm.port]: crm, [ledger.port]: ledger, [mailer.port]: mailer },
      byOwner: {},
    };
    const parts = await exported({ batchSize: 2, recipients: runtime });
    const kinds = parts.map(({ kind }) => kind);
    expect(kinds.lastIndexOf("person")).toBeLessThan(kinds.indexOf("recipient"));
    expect(kinds.lastIndexOf("recipient")).toBeLessThan(kinds.indexOf("event"));
    const scc = {
      safeguard: "standard-contractual-clauses",
      article: "46(2)(c)",
      regime: "US",
      partialAdequacy: null,
    };
    const of = (...names: string[]) =>
      names.map((name) => ({
        name,
        laws: { gdpr: { basis: name === "invoices" ? "legal-obligation" : null } },
      }));
    expect(parts.filter((part) => part.kind === "recipient").map((part) => part.recipient)).toEqual(
      [
        {
          port: "customer.crm",
          implementation: "hubspot",
          name: "HubSpot",
          laws: {
            gdpr: {
              kind: "processor",
              transfer: {
                safeguard: "binding-corporate-rules",
                article: "47",
                regime: "US",
                partialAdequacy: null,
              },
            },
          },
          country: "US",
          status: "presumed",
          categories: of("default"),
          firstDisclosedAt: null,
          lastDisclosedAt: null,
          declared: true,
          persons: 3,
        },
        {
          port: "customer.mailer",
          implementation: "postmark",
          name: "Postmark",
          laws: { gdpr: { kind: "processor", transfer: scc } },
          country: "US",
          status: "disclosed",
          categories: of("default", "invoices"),
          firstDisclosedAt: "2026-01-02T00:00:00.000Z",
          lastDisclosedAt: "2026-01-05T00:00:00.000Z",
          declared: true,
          persons: 2,
        },
        {
          port: "customer.mailer",
          implementation: "postmark",
          name: "Postmark EU",
          laws: { gdpr: { kind: "processor", transfer: null } },
          country: "DE",
          status: "disclosed",
          categories: of("default"),
          firstDisclosedAt: "2026-01-03T00:00:00.000Z",
          lastDisclosedAt: "2026-01-03T00:00:00.000Z",
          declared: true,
          persons: 1,
        },
        {
          port: "customer.mailer",
          implementation: "postmark",
          name: "Postmark",
          laws: {
            gdpr: {
              kind: "processor",
              transfer: {
                safeguard: "adequacy",
                article: "45",
                regime: "CH",
                partialAdequacy: null,
              },
            },
          },
          country: "CH",
          status: "declared",
          categories: of("invoices"),
          firstDisclosedAt: null,
          lastDisclosedAt: null,
          declared: true,
          persons: 0,
        },
        {
          port: "order.ledger",
          implementation: "datev",
          name: "Datev",
          laws: { gdpr: { kind: "joint-controller", transfer: null } },
          country: "DE",
          status: "declared",
          categories: of("default"),
          firstDisclosedAt: null,
          lastDisclosedAt: null,
          declared: true,
          persons: 3,
        },
      ],
    );
    expect(parts.at(-1)).toMatchObject({ kind: "end", counts: { persons: 3, recipients: 5 } });
  });

  it("names in its header the stores kept in another jurisdiction, as it is given them", async () => {
    const { stream } = await setup();
    const stores: ExportedStore[] = [
      {
        store: "tenant-keys",
        readModel: null,
        location: "ch",
        laws: {
          gdpr: {
            transfer: { safeguard: "adequacy", article: "45", regime: "CH", partialAdequacy: null },
          },
        },
      },
    ];
    expect((await stream({ stores })).header.stores).toEqual(stores);
  });

  it("reads each store of persons once a page, and once more only when a page was full", async () => {
    const { exported, register, restrict, storage } = await setup();
    for (const person of ["c-1", "c-2", "c-3"]) await register(person, `${person}@example.com`);
    await restrict("c-4", null);
    const calls: string[] = [];
    const scan = storage.persons.scan;
    const persons = storage.personalKeys.persons;
    Object.assign(storage.persons, {
      scan: async (args: Parameters<typeof scan>[0]) => {
        calls.push(`rows after ${args.after ?? "-"}`);
        return scan(args);
      },
    });
    Object.assign(storage.personalKeys, {
      persons: async (args: Parameters<typeof persons>[0]) => {
        calls.push(`keys after ${args.after ?? "-"}`);
        return persons(args);
      },
    });
    const ids = of(await exported({ batchSize: 2 }), "person").map(({ person }) => person.personId);
    expect(ids).toEqual(["c-1", "c-2", "c-3", "c-4"]);
    expect(calls).toEqual(["rows after -", "keys after -", "keys after c-2"]);
  });

  it("hands out every entry of the forget ledger as kept, a page at a time, and none without a ledger", async () => {
    const { exported } = await setup();
    // A disclosure with the transfer it rested on then, whatever the regime of its country now.
    const disclosed: ForgetLedgerEntry = {
      ...entry("c-4", 3),
      disclosure: {
        port: "customer.mailer",
        implementation: "mailchimp",
        recipient: "Mailchimp",
        laws: {
          gdpr: {
            kind: "processor",
            transfer: {
              safeguard: "adequacy",
              article: "45",
              regime: "EEA",
              partialAdequacy: null,
            },
          },
        },
        country: "US",
        category: "contact",
      },
    };
    const entries = [entry("c-1", 1), entry("c-2", 2), entry("c-3", 2), disclosed];
    for (const batchSize of [1, 2, 4, 5]) {
      expect(
        of(await exported({ batchSize, ledger: ledgerOf(entries) }), "forgetLedgerEntry").map(
          (part) => part.entry,
        ),
      ).toEqual(entries);
    }
    expect(of(await exported(), "forgetLedgerEntry")).toEqual([]);
  });

  it("names under the current name the event a letter, a failure, an answer, a redaction and a ledger's entry kept from before a rename name", async () => {
    const { exported, storage, written, keyed } = await setup();
    await keyed("c-1");
    await written.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          id: "o-created",
          aggregateType: "order",
          aggregateId: "o-1",
          version: 1,
          type: "OrderCreated",
          payload: { customerId: "c-1", total: 1 },
        }),
      ],
    });
    await written.eventStore.append({
      aggregateType: "bounda",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        {
          ...pendingEvent({
            id: "redacted",
            aggregateType: "bounda",
            aggregateId: "c-1",
            version: 1,
            type: "PersonalDataRedacted",
            payload: {
              personId: "c-1",
              events: [
                {
                  id: "o-created",
                  aggregateType: "order",
                  aggregateId: "o-1",
                  type: "OrderCreated",
                  fields: ["note"],
                },
              ],
              categories: ["invoices"],
              cancelledCommands: [],
              removedDeadLetters: [],
            },
            person: "c-1",
          }),
          metadata: { ...testMetadata, system: true },
        },
      ],
    });
    await storage.deadLetterStore.add({
      ...testDeadLetter("dl-1"),
      kind: "policy",
      handler: "order.notify",
      aggregateType: "order",
      aggregateId: "o-1",
      eventId: "o-created",
      eventType: "OrderCreated",
    });
    await storage.subscriberFailures.record({
      subscriber: "projection:orders",
      position: 1,
      eventId: "o-created",
      eventType: "OrderCreated",
      person: null,
      errorName: "Error",
      errorMessage: "no index",
      failedAt: "2026-01-01T00:00:00.000Z",
    });
    const sealed = await sealAnswer({
      keys: storage.personalKeys,
      atRest: storage.atRest,
      answer: {
        key: "place-o-1",
        fingerprint: "fp",
        outcome: {
          scheduled: false,
          aggregateType: "order",
          aggregateId: "o-1",
          version: 1,
          eventIds: ["o-created"],
          eventTypes: ["OrderCreated"],
          position: 1,
        },
      },
      person: "c-1",
      marks: null,
      payload: {},
      read: [],
    });
    await storage.idempotencyStore.put({
      key: "place-o-1",
      answer: sealed.answer,
      persons: sealed.persons,
      expiresAt: "2026-01-02T00:00:00.000Z",
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const redaction: ForgetLedgerEntry = {
      ...entry("c-1", 1),
      redaction: {
        events: [
          {
            id: "o-created",
            aggregateType: "order",
            aggregateId: "o-1",
            type: "OrderCreated",
            fields: ["note"],
          },
        ],
      },
    };
    const parts = await exported({ ledger: ledgerOf([redaction]) });
    const types = {
      event: of(parts, "event").map(({ event }) => event.type),
      redacted: of(parts, "event").flatMap(({ event }) =>
        event.type === "PersonalDataRedacted"
          ? (event.payload as { events: { type: string }[] }).events.map(({ type }) => type)
          : [],
      ),
      letter: of(parts, "deadLetter").map(({ deadLetter }) => deadLetter.eventType),
      failure: of(parts, "subscriberFailure").map(
        ({ subscriberFailure }) => subscriberFailure.eventType,
      ),
      answer: of(parts, "answer").map(({ answer }) =>
        "eventTypes" in answer.outcome ? answer.outcome.eventTypes : [],
      ),
      entry: of(parts, "forgetLedgerEntry").map(({ entry: kept }) =>
        kept.redaction?.events.map(({ type }) => type),
      ),
    };
    expect(types).toEqual({
      event: ["OrderPlaced", "PersonalDataRedacted"],
      redacted: ["OrderPlaced"],
      letter: ["OrderPlaced"],
      failure: ["OrderPlaced"],
      answer: [["OrderPlaced"]],
      entry: [["OrderPlaced"]],
    });
  });

  it("ends with how many parts of each kind it handed out", async () => {
    const { exported, register, table } = await setup();
    await register("c-1", "ana@example.com");
    await table("orderTotals").upsert({ orderId: "o-9", total: 9 });
    const parts = await exported({ ledger: ledgerOf([entry("c-9", 1)]) });
    expect(parts.map(({ kind }) => kind)).toEqual([
      "header",
      "person",
      "event",
      "row",
      "forgetLedgerEntry",
      "end",
    ]);
    expect(parts.at(-1)).toEqual({
      kind: "end",
      counts: {
        persons: 1,
        recipients: 0,
        forgottenRecipients: 0,
        events: 1,
        scheduledCommands: 0,
        deadLetters: 0,
        subscriberFailures: 0,
        answers: 0,
        readModelRows: 1,
        forgetLedgerEntries: 1,
      },
    });
  });

  it("vouches for the header and each page that hands something out before it does", async () => {
    const { stream, register, pages } = await setup();
    for (const person of ["c-1", "c-2", "c-3"]) await register(person, `${person}@example.com`);
    const { parts } = await stream({ batchSize: 2 });
    expect(pages).toEqual(["page"]);
    const seen: string[] = [];
    for await (const part of parts) seen.push(`${part.kind}:${pages.length}`);
    // Persons in two pages, events in two, nothing else but the end.
    expect(seen).toEqual([
      "person:2",
      "person:2",
      "person:3",
      "event:4",
      "event:4",
      "event:5",
      "end:5",
    ]);
    const refused = new Error("restored");
    await expect(
      stream({
        onPage: async () => {
          throw refused;
        },
      }),
    ).rejects.toBe(refused);
  });

  it("fails without its end when the stream comes back shorter than its head, as after a restore", async () => {
    const { stream, register, storage } = await setup();
    await register("c-1", "ana@example.com");
    await register("c-2", "bo@example.com");
    const { parts } = await stream({ batchSize: 1 });
    Object.assign(storage.eventStore, { readAll: async () => [] });
    const failure = await (async () => {
      for await (const _ of parts);
    })().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TenantDataChangedError);
    expect(failure).toMatchObject({ expectedVersion: 2, actualVersion: 2 });
  });

  it("hands out nothing past the head, and fails without its end once the stream moved past it", async () => {
    const { stream, register } = await setup();
    await register("c-1", "ana@example.com");
    await register("c-2", "bo@example.com");
    const { header, parts } = await stream({ batchSize: 1 });
    expect(header.position).toBe(2);
    await register("c-3", "cy@example.com");
    const seen: TenantExportPart[] = [];
    const reading = (async () => {
      for await (const part of parts) seen.push(part);
    })();
    const failure = await reading.then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TenantDataChangedError);
    expect(failure).toBeInstanceOf(ConcurrencyError);
    expect(failure).toMatchObject({
      tenant: "acme",
      streamId: "$all",
      expectedVersion: 2,
      actualVersion: 3,
      message: "Tenant acme's data changed while it was exported",
      code: "CONCURRENCY_CONFLICT",
    });
    expect(of(seen, "event").map(({ event }) => event.position)).toEqual([1, 2]);
    expect(seen.some(({ kind }) => kind === "end")).toBe(false);
  });
});

describe("recordedTenantExport", () => {
  const counts = (records: number): TenantExportCounts => ({
    persons: records,
    recipients: 0,
    forgottenRecipients: 0,
    events: 1,
    scheduledCommands: 0,
    deadLetters: 0,
    subscriberFailures: 0,
    answers: 0,
    readModelRows: 0,
    forgetLedgerEntries: 0,
  });

  const streamedOf = (
    records: readonly TenantExportRecord[],
    failure?: unknown,
  ): StreamedTenantExport => ({
    header: {
      format: "bounda.tenant-export",
      version: 12,
      tenant: "acme",
      exportId: "x-1",
      exportedAt: "2026-01-01T00:00:00.000Z",
      position: 1,
      frozenAt: "2026-01-01T00:00:00.000Z",
      reached: { readModels: {}, forgetLedger: null },
      categories: {},
      stores: [],
      readModels: [],
    },
    parts: (async function* () {
      yield* records;
      if (failure !== undefined) throw failure;
      yield { kind: "end", counts: counts(records.length - 1) } as const;
    })(),
  });

  const personPart = (index: number): TenantExportRecord => ({
    kind: "person",
    person: {
      personId: `p-${String(index).padStart(3, "0")}`,
      lastActiveAt: null,
      forgottenAt: null,
      categories: {},
      restrictions: [],
      recipients: [],
    },
  });

  const eventPart: TenantExportRecord = {
    kind: "event",
    event: {
      id: "e-1",
      type: "T",
      aggregateType: "a",
      aggregateId: "1",
      version: 1,
      position: 1,
      timestamp: "2026-01-01T00:00:00.000Z",
      metadata: {} as never,
      person: null,
      payload: {},
      categories: {},
      restricted: [],
      redacted: [],
    },
  };

  const recorder = () => {
    const records: [ExportOutcome, unknown, TenantExportCounts, readonly string[]][] = [];
    const errors: unknown[] = [];
    return {
      records,
      errors,
      record: async (
        outcome: ExportOutcome,
        error: unknown,
        counted: TenantExportCounts,
        persons: readonly string[],
      ) => {
        records.push([outcome, error, counted, persons]);
      },
      onError: (error: unknown) => {
        errors.push(error);
      },
    };
  };

  it("records it started before the header, then ok with what it handed out, naming the first persons", async () => {
    const { records, record, onError } = recorder();
    const many = Array.from({ length: MAX_ACCESS_PERSONS + 1 }, (_, index) => personPart(index));
    const parts = await recordedTenantExport({
      streamed: streamedOf([...many, eventPart]),
      record,
      onError,
    });
    expect(records).toEqual([["started", undefined, { ...counts(0), events: 0 }, []]]);
    const kinds: string[] = [];
    for await (const part of parts) kinds.push(part.kind);
    expect(kinds).toEqual(["header", ...many.map(() => "person"), "event", "end"]);
    expect(records[1]).toEqual([
      "ok",
      undefined,
      counts(MAX_ACCESS_PERSONS + 1),
      many
        .slice(0, MAX_ACCESS_PERSONS)
        .map((part) => (part.kind === "person" ? part.person.personId : "")),
    ]);
  });

  it("records a reading stopped early as cancelled, and one that fails as failed, rejecting with it", async () => {
    const cancelled = recorder();
    for await (const part of await recordedTenantExport({
      streamed: streamedOf([personPart(1), eventPart]),
      ...cancelled,
    })) {
      if (part.kind === "person") break;
    }
    expect(cancelled.records.at(-1)).toEqual([
      "cancelled",
      undefined,
      { ...counts(1), events: 0 },
      ["p-001"],
    ]);
    const failing = recorder();
    const boom = new Error("boom");
    const reading = (async () => {
      for await (const _ of await recordedTenantExport({
        streamed: streamedOf([eventPart], boom),
        ...failing,
      }));
    })();
    await expect(reading).rejects.toBe(boom);
    expect(failing.records.at(-1)).toEqual(["failed", boom, { ...counts(0) }, []]);
    expect(failing.errors).toEqual([boom]);
  });
});
