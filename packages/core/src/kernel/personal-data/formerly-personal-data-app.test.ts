import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { IdempotentAnswerErasedError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type {
  PersonalDataForgottenEvent,
  PersonalDataRedactedPayload,
} from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { BACKFILL_PREFIX } from "./backfill.ts";
import { isSealed } from "./crypto.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

interface HandlerArgs {
  readonly event: StoredEvent;
  readonly state: object;
  readonly command: { readonly payload: Record<string, string> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

interface NoteRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly length: number | null;
}

// What refuses while it is in `failing`.
const failing = new Set<string>();

type Marking = "marked" | "unmarked";

const marks = (args: EventPayloadArgs | CommandPayloadArgs, marking: Marking) =>
  marking === "marked"
    ? { person: args.person, personal: args.personal }
    : { person: args.notPersonal, personal: args.notPersonal };

const same = ({ state }: HandlerArgs) => state;

const orderOpened = (marking: Marking) => ({
  payload: (args: EventPayloadArgs) =>
    args.z.object({ customerId: marks(args, marking).person(args.z.string()) }),
  begin: () => ({}),
});

// A note's text, the customer it names, and its length in the clear: the second version calls the
// length its size.
const noted = (marking: Marking, version: 1 | 2) => ({
  payload: (args: EventPayloadArgs) => {
    const { person, personal } = marks(args, marking);
    const { z, notPersonal } = args;
    return z.object({
      customerId: person(z.string()),
      note: personal(z.string()),
      ...(version === 1 ? { length: notPersonal(z.number()) } : { size: notPersonal(z.number()) }),
    });
  },
  evolve: same,
});

const sized = [({ length, ...rest }: { length: number }) => ({ ...rest, size: length })];

const command = (
  event: string,
  fields: readonly string[],
  payload: (p: Record<string, string>) => object,
) => ({
  module: {
    payload: ({ z, notPersonal }: CommandPayloadArgs) =>
      z.object(Object.fromEntries(fields.map((field) => [field, notPersonal(z.string())]))),
    handler: ({ command: { payload: given }, events }: HandlerArgs) => [
      events[event]?.(payload(given)),
    ],
  },
});

const openOrder = command("orderOpened", ["orderId", "customerId"], ({ customerId }) => ({
  customerId,
}));

const addNote = (event: string, version: 1 | 2) =>
  command(event, ["orderId", "customerId", "note"], ({ customerId, note = "" }) => ({
    customerId,
    note,
    ...(version === 1 ? { length: note.length } : { size: note.length }),
  }));

// Fails while `failing` holds it, its error quoting the note.
const alert = {
  module: {
    handler: ({ event }: HandlerArgs) => {
      if (failing.has("alert")) {
        throw new Error(`cannot alert on ${(event.payload as { note: string }).note}`);
      }
    },
  },
};

const noteLengths = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      orderId: f.string().primaryKey().notPersonal(),
      customerId: f.string().person(),
      length: f.number().notPersonal().optional(),
    }),
  },
  // Named after the event as it was: it projects the event of now all the same.
  projections: {
    order: {
      noteAdded: {
        project: async ({
          event,
          table,
        }: {
          event: StoredEvent;
          table: { upsert: (row: NoteRow) => Promise<void> };
        }) => {
          const { customerId, note } = event.payload as { customerId: string; note: string | null };
          await table.upsert({
            orderId: event.aggregateId,
            customerId,
            length: note === null ? null : note.length,
          });
        },
      },
    },
    bounda: {
      personalDataForgotten: {
        project: ({
          event,
          table,
        }: {
          event: PersonalDataForgottenEvent;
          table: { delete: (where: { customerId: string }) => Promise<void> };
        }) => table.delete({ customerId: event.payload.personId }),
      },
    },
  },
  queries: {},
};

interface EchoRow {
  readonly orderId: string;
  readonly customerId: string;
  readonly echo?: string | null;
}

// The note reversed: derived from it without quoting it, so only a rebuild, or the redaction's
// own hiding of what derives from what it reached, takes it away.
const noteEchoes = {
  view: {
    fields: ({ f }: FieldsArgs) => ({
      orderId: f.string().primaryKey().notPersonal(),
      customerId: f.string().person(),
      echo: f.string().personal().optional(),
    }),
  },
  projections: {
    order: {
      noteAdded: {
        project: async ({
          event,
          table,
        }: {
          event: StoredEvent;
          table: { upsert: (row: EchoRow) => Promise<void> };
        }) => {
          const { customerId, note } = event.payload as { customerId: string; note: string | null };
          await table.upsert({
            orderId: event.aggregateId,
            customerId,
            echo: note === null ? null : [...note].reverse().join(""),
          });
        },
      },
    },
  },
  queries: {
    allEchoes: {
      handler: ({ table }: { table: { findMany: () => Promise<readonly EchoRow[]> } }) =>
        table.findMany(),
    },
  },
};

// A customer's address and phone, each its own event in the first version, one event since: the
// chain tells them apart by the name each was stored under.
const contactBefore = {
  state: { initialState: {} },
  events: {
    addressSet: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ value: personal(z.string()) }),
      evolve: same,
    },
    phoneSet: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ value: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    setAddress: command("addressSet", ["customerId", "value"], ({ value }) => ({ value })),
    setPhone: command("phoneSet", ["customerId", "value"], ({ value }) => ({ value })),
  },
  policies: {},
  processes: {},
};

// What the chain saw of each event it upcast.
const contexts: UpcastContext[] = [];

const contactAfter = {
  state: { initialState: {} },
  events: {
    contactSet: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).optional(),
          phone: personal(z.string()).optional(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      merged: ["PhoneSet"],
      upcasts: [
        ({ value }: { value: string }, context: UpcastContext) => {
          contexts.push(context);
          return context.type === "AddressSet" ? { address: value } : { phone: value };
        },
      ],
    },
  },
  commands: {
    setAddress: command("contactSet", ["customerId", "value"], ({ value }) => ({ address: value })),
  },
  policies: {},
  processes: {},
};

const orderOf = (marking: Marking) => ({
  state: { initialState: {} },
  events: { orderOpened: orderOpened(marking), noteAdded: noted(marking, 1) },
  commands: { openOrder, addNote: addNote("noteAdded", 1) },
  policies: { alertOnNoteAdded: alert },
  processes: {},
});

const registryOf = (
  order: object,
  contact: object,
  readModels: object = { noteLengths, noteEchoes },
) =>
  stamped({
    aggregates: { order, customer: contact },
    readModels,
  } as unknown as Registry);

// The app before the rename, its notes' personal fields marked or not.
const before = registryOf(orderOf("marked"), contactBefore);
const beforeUnmarked = registryOf(orderOf("unmarked"), contactBefore);

// `NoteAdded` is `RemarkAdded`, whose length became its size; what reacts to it keeps its name.
const after = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), remarkAdded: noted("marked", 2) },
    upcasts: { remarkAdded: { formerly: ["NoteAdded"], upcasts: sized } },
    commands: { openOrder, addNote: addNote("remarkAdded", 2) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// The customer's address and phone merged into one event, the order as before.
const merged = registryOf(orderOf("marked"), contactAfter);

// A customer's address, personal, and the phone of their shop, which is not: one event since, a
// value marked as the address was and the kind of contact in the clear, so the marks of the
// address are the merged event's.
const shopBefore = registryOf(orderOf("marked"), {
  ...contactBefore,
  events: {
    addressSet: contactBefore.events.addressSet,
    phoneSet: {
      payload: ({ z, notPersonal }: EventPayloadArgs) =>
        z.object({ value: notPersonal(z.string()) }),
      evolve: same,
    },
  },
});

// `AddressSet` and `PhoneSet` merged, `formerly` naming the one whose identity the event keeps.
const shopMergedAs = (names: {
  readonly formerly?: readonly string[];
  readonly merged: readonly string[];
}) =>
  registryOf(orderOf("marked"), {
    state: { initialState: {} },
    events: {
      contactSet: {
        payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
          z.object({ value: personal(z.string()), kind: notPersonal(z.string()) }),
        evolve: same,
      },
    },
    upcasts: {
      contactSet: {
        ...names,
        upcasts: [
          ({ value }: { value: string }, { type }: UpcastContext) => ({
            value,
            kind: type === "AddressSet" ? "address" : "phone",
          }),
        ],
      },
    },
    commands: {
      setAddress: command("contactSet", ["customerId", "value"], ({ value }) => ({
        value,
        kind: "address",
      })),
    },
    policies: {},
    processes: {},
  });

// The rename alone, the payload as it was.
const renamedOnly = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), remarkAdded: noted("marked", 1) },
    upcasts: { remarkAdded: { formerly: ["NoteAdded"] } },
    commands: { openOrder, addNote: addNote("remarkAdded", 1) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// The order aggregate renamed `purchase`, its events as they were.
const purchase = stamped({
  aggregates: {
    purchase: {
      ...orderOf("marked"),
      state: { initialState: {}, aggregateId: "orderId", formerly: ["order"] },
    },
    customer: contactBefore,
  },
  readModels: {},
} as unknown as Registry);

// `RemarkAdded`, renamed from `NoteAdded`, retired: its upcast module keeps only `formerly`.
const retired = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked") },
    retired: { remarkAdded: { retired: true } },
    upcasts: { remarkAdded: { formerly: ["NoteAdded"] } },
    commands: { openOrder },
    policies: {},
    processes: {},
  },
  contactBefore,
  {},
);

// Renamed once more: `NoteAdded`, `RemarkAdded`, `CommentAdded`, the payload as it was.
const renamedTwice = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), commentAdded: noted("marked", 1) },
    upcasts: { commentAdded: { formerly: ["NoteAdded", "RemarkAdded"] } },
    commands: { openOrder, addNote: addNote("commentAdded", 1) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// `RemarkAdded` again after `CommentAdded`, read in the size's version: renamed back, it lists the
// name it leaves.
const renamedBack = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), remarkAdded: noted("marked", 2) },
    upcasts: { remarkAdded: { formerly: ["NoteAdded", "CommentAdded"], upcasts: sized } },
    commands: { openOrder, addNote: addNote("remarkAdded", 2) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// `NoteAdded` again after `RemarkAdded`, the payload as it was.
const backToNote = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), noteAdded: noted("marked", 1) },
    upcasts: { noteAdded: { formerly: ["RemarkAdded"] } },
    commands: { openOrder, addNote: addNote("noteAdded", 1) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// `CommentAdded` listing its former names in another order, the payload as it was.
const reordered = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), commentAdded: noted("marked", 1) },
    upcasts: { commentAdded: { formerly: ["RemarkAdded", "NoteAdded"] } },
    commands: { openOrder, addNote: addNote("commentAdded", 1) },
    policies: { alertOnNoteAdded: alert },
    processes: {},
  },
  contactBefore,
);

// Retired as `RemarkAdded`, back as `CommentAdded`, read in the size's version.
const unretired = registryOf(
  {
    state: { initialState: {} },
    events: { orderOpened: orderOpened("marked"), commentAdded: noted("marked", 2) },
    upcasts: { commentAdded: { formerly: ["NoteAdded", "RemarkAdded"], upcasts: sized } },
    commands: { openOrder, addNote: addNote("commentAdded", 2) },
    policies: {},
    processes: {},
  },
  contactBefore,
  {},
);

// The phone kept apart from the address, in a category of its own.
const phonesDeclared = {
  laws: ["gdpr"],
  automatedDecisions: {},
  categories: {
    phones: {
      basis: "contract",
      retention: "2y",
      purposes: ["Call the customer"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    },
  },
};

const phonesRegistryOf = (contact: object) =>
  stamped({
    personalData: phonesDeclared,
    aggregates: { order: orderOf("marked"), customer: contact },
    readModels: {},
  } as unknown as Registry);

const phoneValue = (args: EventPayloadArgs, phone: "phones" | "clear") =>
  phone === "clear"
    ? args.notPersonal(args.z.string())
    : args.personal(args.z.string(), { category: "phones" as never });

// The address and the phone, each its own event: the phone's value in `phones`, or, in a first
// version, not personal.
const splitPhonesOf = (phone: "phones" | "clear") =>
  phonesRegistryOf({
    ...contactBefore,
    events: {
      addressSet: contactBefore.events.addressSet,
      phoneSet: {
        payload: (args: EventPayloadArgs) => args.z.object({ value: phoneValue(args, phone) }),
        evolve: same,
      },
    },
  });

// Both merged into one event, which holds no `value`, unless it declares it, optional, in `phones`.
const mergedPhonesOf = (value: "declared" | "dropped") =>
  phonesRegistryOf({
    ...contactAfter,
    events: {
      contactSet: {
        payload: (args: EventPayloadArgs) =>
          args.z.object({
            address: args.personal(args.z.string()).optional(),
            phone: phoneValue(args, "phones").optional(),
            ...(value === "declared" ? { value: phoneValue(args, "phones").optional() } : {}),
          }),
        evolve: same,
      },
    },
  });

// The merged event retired, its upcast module keeping its names.
const phonesRetired = phonesRegistryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, notPersonal }: EventPayloadArgs) =>
        z.object({ name: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  retired: { contactSet: { retired: true } },
  upcasts: { contactSet: { formerly: ["AddressSet"], merged: ["PhoneSet"] } },
  commands: {},
  policies: {},
  processes: {},
});

const unsettledValue = [
  "The store holds events of retired types this code cannot seal:",
  `- customer.ContactSet is retired, but its recorded marks give "value" different categories (default, phones), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its module declaring value, optional and marked in the category to keep, let the backfill catch up, then retire it`,
].join("\n");

// The data an app runs on, opened by each start as a restart opens it.
interface Store {
  readonly open: () => Adapter;
  readonly ledger: Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
  // A copy of the data as it is now, as a backup holds it; `null` where none can be taken.
  readonly copy: (() => Store) | null;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  failing.clear();
  contexts.length = 0;
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  const ledger = memory();
  return {
    open: () => adapter,
    ledger,
    personalData: { ...createTestKeys(), forgetLedger: { store: ledger } },
    copy: null,
  };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-formerly-personal-"));
  directories.push(directory);
  const ledger = memory();
  const personalData = { ...createTestKeys(), forgetLedger: { store: ledger } };
  const at = (file: string): Store => ({
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    ledger,
    personalData,
    copy: () => {
      const copied = join(directory, `copy-${Math.random()}.db`);
      const sqlite = createNodeSqliteAdapter(file);
      sqlite.db.exec(`VACUUM INTO '${copied}'`);
      sqlite.db.close();
      return at(copied);
    },
  });
  return at(join(directory, "store.db"));
};

let starts = 0;

// An instance of the app, with ids of its own, as each instance over one store has.
// Each start later than the one before, past the lease of the backfill's walk it left, unless it
// starts `beside` one still running, at the same time, as a rolling deploy starts it.
const start = async (
  store: Store,
  registry: Registry,
  through: (adapter: Adapter) => Adapter = (adapter) => adapter,
  beside?: { readonly startedAt: Date },
) => {
  starts += 1;
  const startedAt =
    beside === undefined ? new Date(START.getTime() + starts * 10 * 60_000) : beside.startedAt;
  const adapter = store.open();
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: through(adapter),
      runtime: { policies: { retry: { strategy: "none" } }, personalData: store.personalData },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(startedAt),
    logger: silentLogger,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  return { app, adapter, stop, startedAt };
};

// Every transaction of the store fails while `failing` holds "transact".
const failingTransactions = (adapter: Adapter): Adapter => ({
  ...adapter,
  createStorage: async () => {
    const storage = await adapter.createStorage();
    return {
      ...storage,
      transact: (work) =>
        failing.has("transact")
          ? Promise.reject(new Error("the store is down"))
          : storage.transact(work),
    };
  },
});

// The event types the forget ledger's redactions name, in its order.
const redactedTypes = async (store: Store): Promise<readonly string[]> =>
  (
    await (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 100 })
  ).flatMap(({ redaction }) =>
    redaction === undefined ? [] : redaction.events.map(({ type }) => type),
  );

const send = (
  app: BoundaApp<Registry>,
  type: string,
  payload: object,
  options?: object,
): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object, options?: object) => Promise<StoredDispatch>>)[
    type
  ]?.(payload, options) as Promise<StoredDispatch>;

// Opens order `o-<n>` for `c-1` and adds its note.
const noteOn = async (
  app: BoundaApp<Registry>,
  order: string,
  note = "ring twice",
  key?: string,
) => {
  await send(app, "openOrder", { orderId: order, customerId: "c-1" });
  return send(
    app,
    "addNote",
    { orderId: order, customerId: "c-1", note },
    key === undefined ? undefined : { idempotencyKey: key },
  );
};

// The subscribers of the backfill's walks, each named after the marks it walked for.
const walksOf = async (adapter: Adapter): Promise<readonly string[]> =>
  (await (await adapter.createStorage()).checkpointStore.list())
    .map(({ subscriber }) => subscriber)
    .filter((subscriber) => subscriber.startsWith(BACKFILL_PREFIX))
    .sort();

// What the store holds, as written.
const storedOf = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 });

const notesOf = async (adapter: Adapter) =>
  (await storedOf(adapter)).filter(
    ({ aggregateType, type }) => aggregateType === "order" && type !== "OrderOpened",
  );

const rowsOf = async (adapter: Adapter): Promise<readonly NoteRow[]> =>
  (
    await adapter.createReadModel<NoteRow>({
      name: "noteLengths",
      fields: noteLengths.view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

const echoesOf = (app: BoundaApp<Registry>): Promise<readonly EchoRow[]> =>
  (app.queries as unknown as Record<string, () => Promise<readonly EchoRow[]>>).allEchoes?.() ??
  Promise.resolve([]);

const noteData = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ aggregateType, type }) => aggregateType === "order" && type !== "OrderOpened")
    .map(({ type, aggregateId, data }) => ({ type, aggregateId, note: data.note ?? null }));

// The note an event holds as stored, sealed or not.
const noteIn = (event: StoredEvent | undefined): unknown =>
  (event?.payload as Record<string, unknown> | undefined)?.note;

// Starts `registry` once, runs `act` on it, walks when asked and stops.
const deployed = async (
  store: Store,
  registry: Registry,
  {
    act,
    walk = true,
  }: { readonly act?: (app: BoundaApp<Registry>) => unknown; readonly walk?: boolean } = {},
) => {
  const started = await start(store, registry);
  await act?.(started.app);
  // An operator accepts what a deploy moves to a category that keeps less, as the walk waits for.
  if (walk) {
    await started.app.acceptPersonalDataChanges();
    await started.app.runUntilIdle();
  }
  await started.stop();
};

const setContact = async (app: BoundaApp<Registry>) => {
  await send(app, "setAddress", { customerId: "c-1", value: "Bilbao" });
  await send(app, "setPhone", { customerId: "c-1", value: "600" });
};

const contactData = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ aggregateType }) => aggregateType === "customer")
    .map(({ data, categories }) => ({ data, categories }));

const target = (event: StoredEvent | undefined, type = event?.type) => {
  if (event === undefined || type === undefined) throw new Error("no such event");
  return {
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    type,
    id: event.id,
    fields: ["note"],
  };
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("personal data of an event type that was renamed, on %s", (_name, storeOf) => {
  it("seals with the marks of now a value stored in the clear under the former name, rewriting its old shape under that name, and its letter's text for its person", async () => {
    const store = storeOf();
    const first = await start(store, beforeUnmarked);
    failing.add("alert");
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();
    failing.clear();

    const { app, adapter } = await start(store, after);
    await app.runUntilIdle();
    const [note] = await notesOf(adapter);
    expect(note).toMatchObject({
      type: "NoteAdded",
      person: "c-1",
      metadata: { schemaVersion: 2 },
    });
    const payload = note?.payload as Record<string, unknown>;
    expect(isSealed(payload.note)).toBe(true);
    expect(payload).toMatchObject({ customerId: "c-1", size: 10 });
    expect(payload).not.toHaveProperty("length");
    const [letter] = await (await adapter.createStorage()).deadLetterStore.list();
    expect(isSealed(letter?.errorMessage)).toBe(true);
    expect(await noteData(app)).toEqual([
      { type: "RemarkAdded", aggregateId: "o-1", note: "ring twice" },
    ]);
  });

  it("rewrites events merged into one each by the name it was stored under", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(store, merged);
    await app.runUntilIdle();
    // The start's probe of the chain aside, which reads no stored event.
    const read = contexts.filter(({ aggregateId }) => aggregateId === "c-1");
    expect(new Set(read.map(({ type }) => type))).toEqual(new Set(["AddressSet", "PhoneSet"]));
    const contact = (await storedOf(adapter)).filter(
      ({ aggregateType }) => aggregateType === "customer",
    );
    expect(
      contact.map(({ type, metadata, payload }) => [
        type,
        metadata.schemaVersion,
        Object.keys(payload as object),
        Object.values(payload as object).every(isSealed),
      ]),
    ).toEqual([
      ["AddressSet", 2, ["address"], true],
      ["PhoneSet", 2, ["phone"], true],
    ]);
    expect(
      (await app.exportPersonalData("c-1")).events
        .filter(({ aggregateType }) => aggregateType === "customer")
        .map(({ type, data }) => [type, data]),
    ).toEqual([
      ["ContactSet", { address: "Bilbao" }],
      ["ContactSet", { phone: "600" }],
    ]);
  });

  it("repeats an answer remembered before the rename, and walks nothing again for a rename alone, the first or a later one", async () => {
    const store = storeOf();
    const first = await start(store, before);
    const answered = await noteOn(first.app, "o-1", "ring twice", "note-o-1");
    await first.app.runUntilIdle();
    const walked = await walksOf(first.adapter);
    await first.stop();

    const renamed = await start(store, renamedOnly);
    await renamed.app.runUntilIdle();
    expect(await walksOf(renamed.adapter)).toEqual(walked);
    await renamed.stop();

    const twice = await start(store, renamedTwice);
    await twice.app.runUntilIdle();
    expect(await walksOf(twice.adapter)).toEqual(walked);
    await twice.stop();

    const { app } = await start(store, renamedBack);
    expect(
      await send(
        app,
        "addNote",
        { orderId: "o-1", customerId: "c-1", note: "ring twice" },
        {
          idempotencyKey: "note-o-1",
        },
      ),
    ).toEqual({ ...answered, eventTypes: ["RemarkAdded"] });
  });

  it("walks nothing again, and rewrites nothing, once the aggregate is renamed", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    const walked = await walksOf(first.adapter);
    const stored = await storedOf(first.adapter);
    await first.stop();

    const { app, adapter } = await start(store, purchase);
    await app.runUntilIdle();
    expect(await walksOf(adapter)).toEqual(walked);
    expect(await storedOf(adapter)).toEqual(stored);
  });

  it.each([
    ["back to the name it had", renamedOnly, backToNote, "NoteAdded"],
    [
      "once more, its former names listed in another order",
      renamedTwice,
      reordered,
      "CommentAdded",
    ],
  ] as const)(
    "keeps the identity of its lineage when renamed %s: repeats an answer remembered before, and walks nothing again",
    async (_case, between, last, type) => {
      const store = storeOf();
      const first = await start(store, before);
      const answered = await noteOn(first.app, "o-1", "ring twice", "note-o-1");
      await first.app.runUntilIdle();
      const walked = await walksOf(first.adapter);
      await first.stop();
      await deployed(store, between);

      const { app, adapter } = await start(store, last);
      await app.runUntilIdle();
      expect(await walksOf(adapter)).toEqual(walked);
      const again = send(
        app,
        "addNote",
        { orderId: "o-1", customerId: "c-1", note: "ring twice" },
        { idempotencyKey: "note-o-1" },
      );
      await expect(again).resolves.toEqual({ ...answered, eventTypes: [type] });
    },
  );

  it.each([
    [
      "keeps them, merged into the identity of the type formerly names",
      { formerly: ["AddressSet"], merged: ["PhoneSet"] },
      true,
    ],
    ["erases them once, merged into a new identity", { merged: ["AddressSet", "PhoneSet"] }, false],
  ] as const)(
    "walks once for a merge, and of the answers remembered before it %s",
    async (_case, names, kept) => {
      const store = storeOf();
      const first = await start(store, shopBefore);
      const options = { idempotencyKey: "address-c-1" };
      const answered = await send(
        first.app,
        "setAddress",
        { customerId: "c-1", value: "Bilbao" },
        options,
      );
      await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
      await first.app.runUntilIdle();
      const walked = await walksOf(first.adapter);
      await first.stop();

      const { app, adapter } = await start(store, shopMergedAs(names));
      const again = send(app, "setAddress", { customerId: "c-1", value: "Bilbao" }, options);
      if (kept) {
        await expect(again).resolves.toEqual({ ...answered, eventTypes: ["ContactSet"] });
      } else {
        await expect(again).rejects.toBeInstanceOf(IdempotentAnswerErasedError);
      }
      await app.runUntilIdle();
      const walks = await walksOf(adapter);
      expect(walks).not.toEqual(walked);
      await app.stop();

      const restarted = await start(store, shopMergedAs(names));
      await restarted.app.runUntilIdle();
      expect(await walksOf(restarted.adapter)).toEqual(walks);
      expect(
        (await restarted.app.exportPersonalData("c-1")).events
          .filter(({ aggregateType }) => aggregateType === "customer")
          .map(({ type, data }) => [type, data]),
      ).toEqual([
        ["ContactSet", { value: "Bilbao" }],
        ["ContactSet", { value: "600" }],
      ]);
    },
  );

  it("redacts an event of a type merged in, asked for under the merged name or the name of now, recording the name it is stored under", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
    await send(first.app, "setPhone", { customerId: "c-1", value: "700" });
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(store, merged);
    await app.runUntilIdle();
    const [one, two] = (await storedOf(adapter)).filter(
      ({ aggregateType }) => aggregateType === "customer",
    );
    const phone = (event: StoredEvent | undefined, type: string) => ({
      ...target(event, type),
      fields: ["phone"],
    });
    await app.redact("c-1", { events: [phone(one, "PhoneSet")] } as never);
    await app.redact("c-1", { events: [phone(two, "ContactSet")] } as never);
    await app.runUntilIdle();
    expect(
      (await app.exportPersonalData("c-1")).events
        .filter(({ aggregateType }) => aggregateType === "customer")
        .map(({ type, data }) => [type, data.phone ?? null]),
    ).toEqual([
      ["ContactSet", null],
      ["ContactSet", null],
    ]);
    const redacted = (await storedOf(adapter)).filter(
      ({ type }) => type === "PersonalDataRedacted",
    );
    expect(
      redacted.map(({ payload }) =>
        (payload as PersonalDataRedactedPayload).events.map(({ type }) => type),
      ),
    ).toEqual([["PhoneSet"], ["PhoneSet"]]);
    expect(await redactedTypes(store)).toEqual(["PhoneSet", "PhoneSet"]);
  });

  it("redacts an event stored under the former name asked for under it, as an export from before names it, or under the name of now, recording the name it is stored under, which code from before reads", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await noteOn(first.app, "o-2", "leave at the door");
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(store, after);
    const [one, two] = await notesOf(adapter);
    await app.redact("c-1", { events: [target(one)] } as never);
    await app.redact("c-1", { events: [target(two, "RemarkAdded")] } as never);
    await app.runUntilIdle();
    expect(await noteData(app)).toEqual([
      { type: "RemarkAdded", aggregateId: "o-1", note: null },
      { type: "RemarkAdded", aggregateId: "o-2", note: null },
    ]);
    const redacted = (await storedOf(adapter)).filter(
      ({ type }) => type === "PersonalDataRedacted",
    );
    expect(
      redacted.map(({ payload }) =>
        (payload as PersonalDataRedactedPayload).events.map(({ type }) => type),
      ),
    ).toEqual([["NoteAdded"], ["NoteAdded"]]);
    expect(await redactedTypes(store)).toEqual(["NoteAdded", "NoteAdded"]);
  });

  it("records in the ledger, before its commit, a redaction asked under the name of now by the name the event is stored under", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(store, after, failingTransactions);
    const [note] = await notesOf(adapter);
    failing.add("transact");
    await expect(
      app.redact("c-1", { events: [target(note, "RemarkAdded")] } as never),
    ).rejects.toThrow("the store is down");
    failing.delete("transact");
    expect(await redactedTypes(store)).toEqual(["NoteAdded"]);
  });

  it("rebuilds, for a redaction's scrub scheduled before the rename, the read model that derives from the event", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    expect(await rowsOf(first.adapter)).toEqual([
      { orderId: "o-1", customerId: "c-1", length: 10 },
    ]);
    const [note] = await notesOf(first.adapter);
    await first.app.redact("c-1", { events: [target(note)] } as never);
    await first.stop();

    const { app, adapter } = await start(store, after);
    await app.runUntilIdle();
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", customerId: "c-1" }]);
  });

  it("lets code from before the rename, running beside it, take a redaction's scrub and rebuild what derives from the event, which the redaction leaves in the shape that code reads", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, before);
    const renamed = await start(store, after, undefined, older);
    const [note] = await notesOf(renamed.adapter);
    await renamed.app.redact("c-1", { events: [target(note, "RemarkAdded")] } as never);
    const [redacted] = await notesOf(renamed.adapter);
    expect(redacted).toMatchObject({ type: "NoteAdded", metadata: { schemaVersion: 1 } });
    expect(redacted?.payload).toHaveProperty("length", 10);
    await renamed.stop();

    await older.app.runUntilIdle();
    expect(await rowsOf(older.adapter)).toEqual([{ orderId: "o-1", customerId: "c-1" }]);
  });

  it("hides, once it projects a redaction from before the rename, what a read model derived from the event, until the rebuild", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    expect(await echoesOf(first.app)).toMatchObject([{ orderId: "o-1", echo: "eciwt gnir" }]);
    const [note] = await notesOf(first.adapter);
    await first.app.redact("c-1", { events: [target(note)] } as never);
    await first.stop();

    const { app } = await start(store, after);
    const rows = async () =>
      (await echoesOf(app)).map(({ orderId, echo }) => ({ orderId, echo: echo ?? null }));
    await app.catchUpReadModels();
    expect(await rows()).toEqual([{ orderId: "o-1", echo: null }]);
    await app.runUntilIdle();
    expect(await rows()).toEqual([{ orderId: "o-1", echo: null }]);
  });

  it("seals, once the renamed type is retired, a value left in the clear by the sets recorded under the name it had", async () => {
    const store = storeOf();
    const first = await start(store, beforeUnmarked);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();
    // Code that marks the note starts, recording its marks under the name of then, and stops
    // before its walk seals anything.
    await (await start(store, before)).stop();
    const [clear] = await notesOf(store.open());
    expect(noteIn(clear)).toBe("ring twice");

    const { app, adapter } = await start(store, retired);
    await app.runUntilIdle();
    const [note] = await notesOf(adapter);
    expect(note).toMatchObject({ type: "NoteAdded", person: "c-1" });
    expect(isSealed(noteIn(note))).toBe(true);
  });

  it("reads and seals, by the marks of now, an event retired under one name and back under another", async () => {
    const store = storeOf();
    const first = await start(store, beforeUnmarked);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();
    const gone = await start(store, retired);
    await gone.app.runUntilIdle();
    await gone.stop();

    const { app, adapter } = await start(store, unretired);
    await app.runUntilIdle();
    const [note] = await notesOf(adapter);
    expect(note).toMatchObject({
      type: "NoteAdded",
      person: "c-1",
      metadata: { schemaVersion: 2 },
    });
    expect(isSealed(noteIn(note))).toBe(true);
    expect(await noteData(app)).toEqual([
      { type: "CommentAdded", aggregateId: "o-1", note: "ring twice" },
    ]);
  });

  it.each([
    [
      "after the walk that rewrote them",
      true,
      [
        { data: { address: "Bilbao" }, categories: { address: "default" } },
        { data: { phone: "600" }, categories: { phone: "phones" } },
      ],
    ],
    [
      "before any walk",
      false,
      [
        { data: { value: "Bilbao" }, categories: { value: "default" } },
        { data: { value: "600" }, categories: { value: "phones" } },
      ],
    ],
  ])(
    "retires a type merged from two that marked a field of one name in different categories, none of whose events held it in the clear, %s",
    async (_when, walk, data) => {
      const store = storeOf();
      await deployed(store, splitPhonesOf("phones"), { act: setContact });
      await deployed(store, mergedPhonesOf("dropped"), { walk });

      const { app } = await start(store, phonesRetired);
      await app.runUntilIdle();
      expect(await contactData(app)).toEqual(data);
    },
  );

  it("refuses to retire it while a version that held the field in the clear may have left it so, and retires it once a walk under a version that declares the field, optional and marked, caught up", async () => {
    const store = storeOf();
    await deployed(store, splitPhonesOf("clear"), {
      act: (app) => send(app, "setPhone", { customerId: "c-1", value: "600" }),
    });
    await deployed(store, splitPhonesOf("phones"), {
      act: (app) => send(app, "setAddress", { customerId: "c-1", value: "Bilbao" }),
    });
    await deployed(store, mergedPhonesOf("dropped"));
    await expect(start(store, phonesRetired)).rejects.toThrow(unsettledValue);

    await deployed(store, mergedPhonesOf("declared"));
    const { app } = await start(store, phonesRetired);
    await app.runUntilIdle();
    expect(await contactData(app)).toEqual([
      { data: { phone: "600" }, categories: { phone: "phones" } },
      { data: { address: "Bilbao" }, categories: { address: "default" } },
    ]);
  });
});

describe("personal data of an event type that was renamed, restored from a copy", () => {
  it("refuses to retire a merged type whose field a version held in the clear on a copy from before the walk that settled it, and retires it on one from after", async () => {
    const store = onFile();
    await deployed(store, splitPhonesOf("clear"), {
      act: (app) => send(app, "setPhone", { customerId: "c-1", value: "600" }),
    });
    await deployed(store, splitPhonesOf("phones"));
    await deployed(store, mergedPhonesOf("dropped"));
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    await deployed(store, mergedPhonesOf("declared"));
    const after = store.copy?.();
    if (after === undefined) throw new Error("no copy");

    await expect(start(backup, phonesRetired)).rejects.toThrow(unsettledValue);
    const { app } = await start(after, phonesRetired);
    await app.runUntilIdle();
    expect(await contactData(app)).toEqual([
      { data: { phone: "600" }, categories: { phone: "phones" } },
    ]);
  });

  it("leaves to code after the rename what that code redacted of an event stored under the name of before, in a schema version code from before it does not read", async () => {
    const store = onFile();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    await first.stop();
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const renamed = await start(store, after);
    const [note] = await notesOf(renamed.adapter);
    await renamed.app.redact("c-1", { events: [target(note, "RemarkAdded")] } as never);
    await renamed.app.runUntilIdle();
    await renamed.stop();

    const older = await start(backup, before);
    await older.app.runUntilIdle();
    expect(await noteData(older.app)).toEqual([
      { type: "NoteAdded", aggregateId: "o-1", note: "ring twice" },
    ]);
    expect((await older.app.status()).forgetLedger).toMatchObject({ waiting: 1 });
    await older.stop();
    const { app } = await start(backup, after);
    await app.runUntilIdle();
    expect(await noteData(app)).toEqual([{ type: "RemarkAdded", aggregateId: "o-1", note: null }]);
  });

  it("redacts again, after a restore from before the redaction, what the ledger names under the former name", async () => {
    const store = onFile();
    const first = await start(store, before);
    await noteOn(first.app, "o-1");
    await first.app.runUntilIdle();
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const [note] = await notesOf(first.adapter);
    const redacted = await first.app.redact("c-1", { events: [target(note)] } as never);
    await first.app.runUntilIdle();
    await first.stop();

    const { app, adapter } = await start(backup, after);
    await app.runUntilIdle();
    expect(await noteData(app)).toEqual([{ type: "RemarkAdded", aggregateId: "o-1", note: null }]);
    const again = (await storedOf(adapter)).filter(({ type }) => type === "PersonalDataRedacted");
    expect(again).toMatchObject([{ id: redacted.eventIds[0] }]);
    expect(
      again.map(({ payload }) =>
        (payload as PersonalDataRedactedPayload).events.map(({ type }) => type),
      ),
    ).toEqual([["NoteAdded"]]);
  });
});
