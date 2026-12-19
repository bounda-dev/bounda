import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter, Storage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { EventStore, StoredEventTypeMarks } from "../../adapter/storage/event-store.ts";
import type { SealedValue } from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent, testMetadata } from "../../adapter/testing/fixtures.ts";
import type { Config } from "../../config/types.ts";
import { type Clock, createFixedClock } from "../../contracts/clock.ts";
import { ConfigurationError, TenantForgottenError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { EVENT_LINEAGE } from "../aggregate/stored-lineage.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { ledgerFor } from "../test-support.ts";
import { BACKFILL_FOLLOW_INTERVAL_MS, BACKFILL_LEASE_MS } from "./backfill.ts";
import { categoryOf, isSealed } from "./crypto.ts";
import type { ExportedEvent } from "./export.ts";
import { RECORDED_PERSONAL_DATA } from "./ledger-in-force.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { masterKey } from "./master-key.ts";
import { listStrandedForgetLedgerEntries } from "./stranded.ts";
import type { TenantExportedEvent } from "./tenant-export.ts";
import { defineTenantKeyStore } from "./tenant-key-source.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-03-01T00:00:00.000Z");

// What a deploy marks of a note: nothing, the note in the default category or as an invoice, as an
// invoice of the agent who took it, the note's field dropped from its schema by an upcast that keeps
// it, or the note's type retired. The email is always marked, so every note names its customer, or
// its agent.
// `earlier` knows nothing of notes, as an app before them. `back` takes `NoteTaken` back as
// `NoteKept`, with it in its `formerly`, marking the note as `default` does, and `backRetired`
// retires `NoteKept`; neither takes notes. `customerRetired` retires the whole customer aggregate.
type Deploy =
  | "earlier"
  | "clear"
  | "default"
  | "invoices"
  | "agent"
  | "dropped"
  | "retired"
  | "back"
  | "backRetired"
  | "customerRetired";

const personalData = {
  laws: ["gdpr"],
  automatedDecisions: {},
  categories: {
    invoices: {
      basis: "legal-obligation",
      retention: "6y",
      purposes: ["Bill the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    },
  },
};

type Handler = (args: {
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload: unknown) => unknown>;
}) => unknown[];

const same = ({ state }: { readonly state: object }) => state;

const command = (payload: (args: CommandPayloadArgs) => unknown, handler: Handler) => ({
  module: { payload, handler },
});

const registerCustomer = command(
  ({ z, notPersonal }) =>
    z.object({ customerId: notPersonal(z.string()), name: notPersonal(z.string()) }),
  ({ command: { payload }, events }) => [events.customerRegistered?.({ name: payload.name })],
);

const takeNote = command(
  ({ z, notPersonal }) =>
    z.object({
      customerId: notPersonal(z.string()),
      email: notPersonal(z.string()),
      note: notPersonal(z.string()),
      agentId: notPersonal(z.string()).optional(),
    }),
  ({ command: { payload }, events }) => [
    events.noteTaken?.({
      email: payload.email,
      note: payload.note,
      topic: "support",
      ...(payload.agentId === undefined ? {} : { agentId: payload.agentId }),
    }),
  ],
);

const noteOfDeploy = ({ z, personal, person, notPersonal }: EventPayloadArgs, deploy: Deploy) => {
  if (deploy === "clear") return { note: notPersonal(z.string()) };
  if (deploy === "agent")
    return {
      agentId: person(z.string()),
      note: personal(z.string(), { category: "invoices" as never }),
    };
  if (deploy === "default" || deploy === "back") return { note: personal(z.string()) };
  if (deploy === "invoices")
    return { note: personal(z.string(), { category: "invoices" as never }) };
  return {};
};

const noteTaken = (deploy: Deploy) => ({
  payload: (args: EventPayloadArgs) =>
    args.z.object({
      email: args.personal(args.z.string()),
      ...noteOfDeploy(args, deploy),
      topic: args.notPersonal(args.z.string()),
    }),
  evolve: same,
});

// Whether `invoices` is declared, retired with its whole declaration, or dropped.
type Invoices = "declared" | "retired" | "dropped";

const personalDataOf = (invoices: Invoices) =>
  invoices === "dropped"
    ? {}
    : {
        personalData: {
          ...personalData,
          categories: {
            invoices: {
              ...personalData.categories.invoices,
              ...(invoices === "retired" ? { retired: true } : {}),
            },
          },
        },
      };

// The deploys whose code has a module that takes notes.
const NOTE_TAKERS: ReadonlySet<Deploy> = new Set([
  "clear",
  "default",
  "invoices",
  "agent",
  "dropped",
]);

const upcastsOf = (deploy: Deploy) => {
  if (deploy === "dropped") {
    return { upcasts: { noteTaken: { upcasts: [(payload: object) => ({ ...payload })] } } };
  }
  if (deploy === "back" || deploy === "backRetired") {
    return { upcasts: { noteKept: { formerly: ["NoteTaken"] } } };
  }
  return {};
};

// `ReminderSent` never had a module, and is retired in every deploy: only a store written past the
// runtime holds one.
const registryOf = (deploy: Deploy, invoices: Invoices = "declared"): Registry =>
  deploy === "customerRetired"
    ? stamped({
        ...personalDataOf(invoices),
        retiredAggregates: { customer: { state: { retired: true }, literals: {} } },
        aggregates: {},
        readModels: {},
      } as unknown as Registry)
    : stamped({
        ...personalDataOf(invoices),
        aggregates: {
          customer: {
            state: { initialState: {} },
            events: {
              customerRegistered: {
                payload: ({ z, notPersonal }: EventPayloadArgs) =>
                  z.object({ name: notPersonal(z.string()) }),
                evolve: same,
              },
              ...(NOTE_TAKERS.has(deploy) ? { noteTaken: noteTaken(deploy) } : {}),
              ...(deploy === "back" ? { noteKept: noteTaken(deploy) } : {}),
            },
            retired: {
              reminderSent: { retired: true },
              ...(deploy === "retired" ? { noteTaken: { retired: true } } : {}),
              ...(deploy === "backRetired" ? { noteKept: { retired: true } } : {}),
            },
            ...upcastsOf(deploy),
            commands: {
              registerCustomer,
              ...(NOTE_TAKERS.has(deploy) ? { takeNote } : {}),
            },
            policies: {},
            processes: {},
          },
        },
        readModels: {},
      } as unknown as Registry);

const stops: (() => Promise<void>)[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

let starts = 0;

interface StartOptions {
  readonly logger?: Logger;
  readonly invoices?: Invoices;
  // What the app's storage comes from in place of `adapter`, whose forget ledger it keeps.
  readonly storage?: Adapter;
}

const start = async (
  adapter: Adapter,
  deploy: Deploy,
  clock = createFixedClock(START),
  { logger = silentLogger, storage = adapter, invoices }: StartOptions = {},
) => {
  starts += 1;
  const app = await createApp({
    registry: registryOf(deploy, invoices),
    config: {
      storage,
      runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger,
  });
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.unshift(stop);
  return { app, stop };
};

const send = (app: BoundaApp, type: string, payload: object) =>
  (app.commands as unknown as Record<string, (payload: object) => Promise<unknown>>)[type]?.(
    payload,
  );

const note = (app: BoundaApp, customerId: string, text: string, agentId?: string) =>
  send(app, "takeNote", {
    customerId,
    email: `${customerId}@example.com`,
    note: text,
    ...(agentId === undefined ? {} : { agentId }),
  });

const storageOf = (adapter: Adapter) => adapter.createStorage();

const setsOf = async (adapter: Adapter, type = "NoteTaken") =>
  (await (await storageOf(adapter)).eventStore.marksOf({ aggregateType: "customer", type })).map(
    ({ marks }) => marks,
  );

// The names of the lineages of the customer's events the store recorded, `NoteTaken:current`.
const lineageOf = async (adapter: Adapter): Promise<readonly string[]> =>
  (await (await storageOf(adapter)).eventStore.lineageNames())
    .filter(({ kind }) => kind === EVENT_LINEAGE)
    .map(({ name, role }) => `${name}:${role}`)
    .sort();

const notes = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (await (await storageOf(adapter)).eventStore.readAll({ afterPosition: 0, limit: 100 })).filter(
    ({ type }) => type === "NoteTaken",
  );

const noteOf = (event: StoredEvent | undefined): unknown =>
  (event?.payload as { note?: unknown } | undefined)?.note;

const shown = ({ type, data, categories, restricted, redacted }: ExportedEvent) => ({
  type,
  data,
  categories,
  restricted,
  redacted,
});

const exported = async (app: BoundaApp, customerId: string) =>
  (await app.exportPersonalData(customerId)).events
    .filter(({ type }) => type === "NoteTaken")
    .map(shown);

const marks = (
  categories: Readonly<Record<string, string>>,
  holds: readonly string[] = ["email", "note", "topic"],
) => ({
  person: null,
  fields: Object.keys(categories).sort(),
  categories,
  holds,
});

const emailOnly = marks({ email: "default" });
const asInvoice = marks({ email: "default", note: "invoices" });
const asDefault = marks({ email: "default", note: "default" });

const adapters: readonly [string, () => Adapter][] = [
  ["memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

describe.each(adapters)("the marks a start records, on %s", (_name, adapterOf) => {
  it("records every event type's marks, one that marks nothing too, once per set however often it starts", async () => {
    const adapter = adapterOf();
    await (await start(adapter, "clear")).stop();
    await (await start(adapter, "clear")).stop();
    const recorded = (sets: readonly StoredEventTypeMarks[]) =>
      sets
        .filter(({ aggregateType }) => aggregateType === "customer")
        .map(({ type, marks: set }) => [type, set]);
    expect(recorded(await (await storageOf(adapter)).eventStore.marksOf())).toEqual([
      ["CustomerRegistered", null],
      ["NoteTaken", emailOnly],
    ]);
    await (await start(adapter, "invoices")).stop();
    await (await start(adapter, "clear")).stop();
    await (await start(adapter, "invoices")).stop();
    expect(recorded(await (await storageOf(adapter)).eventStore.marksOf())).toEqual([
      ["CustomerRegistered", null],
      ["NoteTaken", emailOnly],
      ["NoteTaken", asInvoice],
    ]);
  });

  it("widens what a set holds when a start on the same marks holds more, and never narrows it", async () => {
    const adapter = adapterOf();
    await (await start(adapter, "dropped")).stop();
    expect(await setsOf(adapter)).toEqual([marks({ email: "default" }, ["email", "topic"])]);
    await (await start(adapter, "clear")).stop();
    await (await start(adapter, "dropped")).stop();
    expect(await setsOf(adapter)).toEqual([emailOnly]);
  });

  it("seals a retired type's notes an older instance wrote in the clear after a newer one marked them, as the newer one marked them", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await note(first.app, "c-1", "call after five");
    await first.stop();
    // The newer deploy starts, and stops before it walked a single event.
    await (await start(adapter, "invoices")).stop();
    // An instance of the older one restarts after it, and writes another note in the clear.
    const older = await start(adapter, "clear");
    await note(older.app, "c-2", "prefers email");
    await older.stop();
    expect(await setsOf(adapter)).toEqual([emailOnly, asInvoice]);
    expect((await notes(adapter)).map(noteOf)).toEqual(["call after five", "prefers email"]);

    const retired = await start(adapter, "retired");
    await retired.app.runUntilIdle();

    const sealed = await notes(adapter);
    for (const [event, customer] of [
      [sealed[0], "c-1"],
      [sealed[1], "c-2"],
    ] as const) {
      const value = noteOf(event);
      expect(event?.person).toBe(customer);
      expect(value).toMatchObject({ $personal: { person: customer } });
      expect(isSealed(value) && categoryOf(value)).toBe("invoices");
      expect(event?.payload).toMatchObject({ topic: "support" });
    }
    expect(JSON.stringify(sealed)).not.toMatch(/call after five|prefers email/);
    expect(await exported(retired.app, "c-2")).toEqual([
      {
        type: "NoteTaken",
        data: { email: "c-2@example.com", note: "prefers email" },
        categories: { email: "default", note: "invoices" },
        restricted: [],
        redacted: [],
      },
    ]);
  });

  it("seals a retired aggregate's notes an older instance wrote in the clear after a newer one marked them, as the newer one marked them, and exports and redacts them", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await note(first.app, "c-1", "call after five");
    await first.stop();
    await (await start(adapter, "invoices")).stop();
    const older = await start(adapter, "clear");
    await note(older.app, "c-2", "prefers email");
    await older.stop();

    const { app } = await start(adapter, "customerRetired");
    await app.runUntilIdle();

    const sealed = await notes(adapter);
    for (const [event, customer] of [
      [sealed[0], "c-1"],
      [sealed[1], "c-2"],
    ] as const) {
      const value = noteOf(event);
      expect(event?.person).toBe(customer);
      expect(isSealed(value) && categoryOf(value)).toBe("invoices");
    }
    expect(JSON.stringify(sealed)).not.toMatch(/call after five|prefers email/);
    const written = {
      type: "NoteTaken",
      categories: { email: "default", note: "invoices" },
      restricted: [],
    };
    expect(await exported(app, "c-2")).toEqual([
      { ...written, data: { email: "c-2@example.com", note: "prefers email" }, redacted: [] },
    ]);
    const late = sealed[1];
    if (late === undefined) throw new Error("no second note");
    await app.redact("c-2", {
      events: [
        {
          id: late.id,
          aggregateType: late.aggregateType,
          aggregateId: late.aggregateId,
          type: late.type,
          fields: ["note"],
        },
      ],
    } as never);
    expect(await exported(app, "c-2")).toEqual([
      { ...written, data: { email: "c-2@example.com", note: null }, redacted: ["note"] },
    ]);
  });

  it("seals what an older instance wrote after the newer one had walked every event, once the type is retired", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await note(first.app, "c-1", "call after five");
    await first.stop();
    const newer = await start(adapter, "invoices");
    await newer.app.runUntilIdle();
    await newer.stop();
    expect(categoryOf(noteOf((await notes(adapter))[0]) as never)).toBe("invoices");
    const older = await start(adapter, "clear");
    await note(older.app, "c-2", "prefers email");
    await older.stop();

    const retired = await start(adapter, "retired");
    await retired.app.runUntilIdle();

    const [, late] = await notes(adapter);
    expect(isSealed(noteOf(late))).toBe(true);
    expect(categoryOf(noteOf(late) as never)).toBe("invoices");
    expect(await exported(retired.app, "c-2")).toEqual([
      expect.objectContaining({
        data: { email: "c-2@example.com", note: "prefers email" },
        categories: { email: "default", note: "invoices" },
      }),
    ]);
  });

  it("seals, once marks went A, B and back to A, what B wrote in the clear as A marked it, A's set recorded once", async () => {
    const adapter = adapterOf();
    const a = await start(adapter, "invoices");
    await note(a.app, "c-1", "call after five");
    await a.stop();
    const b = await start(adapter, "clear");
    await note(b.app, "c-2", "prefers email");
    await b.stop();
    await (await start(adapter, "invoices")).stop();
    expect(await setsOf(adapter)).toEqual([asInvoice, emailOnly]);
    const [writtenByA] = await notes(adapter);

    const retired = await start(adapter, "retired");
    await retired.app.runUntilIdle();

    const [first, second] = await notes(adapter);
    expect(noteOf(first)).toEqual(noteOf(writtenByA));
    expect(categoryOf(noteOf(second) as never)).toBe("invoices");
    expect(await exported(retired.app, "c-2")).toEqual([
      expect.objectContaining({
        data: { email: "c-2@example.com", note: "prefers email" },
        categories: { email: "default", note: "invoices" },
      }),
    ]);
  });

  it("exports and redacts a retired type's value still in the clear under the category its recorded marks give, before the walk seals it", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await note(first.app, "c-1", "call after five");
    await note(first.app, "c-1", "prefers email");
    await first.stop();
    await (await start(adapter, "invoices")).stop();
    const { app } = await start(adapter, "retired");

    expect(await exported(app, "c-1")).toEqual([
      {
        type: "NoteTaken",
        data: { email: "c-1@example.com", note: "call after five" },
        categories: { email: "default", note: "invoices" },
        restricted: [],
        redacted: [],
      },
      {
        type: "NoteTaken",
        data: { email: "c-1@example.com", note: "prefers email" },
        categories: { email: "default", note: "invoices" },
        restricted: [],
        redacted: [],
      },
    ]);
    await app.restrict("c-1", { ground: "unlawful-processing", categories: ["invoices"] });
    const [, second] = await notes(adapter);
    if (second === undefined) throw new Error("no second note");
    await app.redact("c-1", {
      events: [
        {
          id: second.id,
          aggregateType: second.aggregateType,
          aggregateId: second.aggregateId,
          type: second.type,
          fields: ["note"],
        },
      ],
    } as never);
    await app.runUntilIdle();

    expect(await exported(app, "c-1")).toEqual([
      {
        type: "NoteTaken",
        data: { email: "c-1@example.com", note: "call after five" },
        categories: { email: "default", note: "invoices" },
        restricted: ["note"],
        redacted: [],
      },
      {
        type: "NoteTaken",
        data: { email: "c-1@example.com", note: null },
        categories: { email: "default", note: "invoices" },
        restricted: ["note"],
        redacted: ["note"],
      },
    ]);
    expect(JSON.stringify(await notes(adapter))).not.toMatch(/call after five|prefers email/);
  });

  it("refuses to retire a type the store holds events of that no start recorded marks for, naming it, until a start with its module", async () => {
    const adapter = adapterOf();
    await (await storageOf(adapter)).eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "NoteTaken",
          payload: { email: "c-1@example.com", note: "call after five", topic: "support" },
        }),
      ],
    });
    const refused = start(adapter, "retired");
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      "The store holds events of retired types this code cannot seal:\n- customer.NoteTaken is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it",
    );
    expect(await (await storageOf(adapter)).eventStore.marksOf()).toEqual([]);

    await (await start(adapter, "default")).stop();
    expect(await setsOf(adapter)).toEqual([asDefault]);
    const { app } = await start(adapter, "retired");
    await app.runUntilIdle();
    expect(categoryOf(noteOf((await notes(adapter))[0]) as never)).toBe("default");
  });

  it("refuses to prune the forget ledger of a store holding a retired type no start recorded marks for, as the start does", async () => {
    const adapter = adapterOf();
    await (await storageOf(adapter)).eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "NoteTaken",
          payload: { email: "c-1@example.com", note: "call after five", topic: "support" },
        }),
      ],
    });
    // An intention left in the ledger, which only the database tells whether it was applied.
    await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "e-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);
    const prune = () =>
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: registryOf("retired"),
        config: {
          storage: adapter,
          runtime: {
            personalData: { forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" } },
          },
        } as Config,
        now: new Date(START.getTime() + 32 * 86_400_000),
      });
    await expect(prune()).rejects.toThrow(
      "customer.NoteTaken is retired, but no start has recorded what it marks personal yet",
    );
    await (await start(adapter, "default")).stop();
    await expect(prune()).resolves.toBeDefined();
  });

  it("refuses to retire a type and drop the category its recorded marks seal in, in one deploy, naming both, at start, prune and rebuild, and starts once the category is retired", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "invoices");
    await send(first.app, "registerCustomer", { customerId: "c-1", name: "Ana" });
    await note(first.app, "c-1", "paid in full");
    await first.app.runUntilIdle();
    await first.stop();
    const refusal =
      'The store holds events of retired types this code cannot seal:\n- customer.NoteTaken is retired, and its recorded marks seal values in the category "invoices", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true';
    // An intention left in the ledger, which only the database tells whether it was applied.
    await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
      {
        personId: "c-1",
        categories: null,
        eventId: "e-c-1",
        forgottenAt: START.toISOString(),
        reason: "requested",
        committed: false,
      },
    ]);

    await expect(start(adapter, "retired", undefined, { invoices: "dropped" })).rejects.toThrow(
      refusal,
    );
    await expect(
      pruneTenantForgetLedger({
        logger: silentLogger,
        registry: registryOf("retired", "dropped"),
        config: {
          storage: adapter,
          runtime: {
            personalData: { forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" } },
          },
        } as Config,
        now: new Date(START.getTime() + 32 * 86_400_000),
      }),
    ).rejects.toThrow(refusal);
    const customers = {
      view: {
        fields: ({ f }: FieldsArgs) => ({ customerId: f.string().primaryKey().notPersonal() }),
      },
      projections: { customer: { customerRegistered: { project: () => undefined } } },
      queries: {},
    };
    await expect(
      rebuildReadModel({
        registry: stamped({
          ...registryOf("retired", "dropped"),
          readModels: { customers },
        } as never),
        config: {
          storage: adapter,
          runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
        } as Config,
        name: "customers",
      }),
    ).rejects.toThrow(refusal);

    const { app } = await start(adapter, "retired", undefined, { invoices: "retired" });
    await app.runUntilIdle();
    expect(categoryOf(noteOf((await notes(adapter))[0]) as never)).toBe("invoices");
    const told = await app.exportPersonalData("c-1");
    expect(told.categories.invoices).toMatchObject({ retired: true, held: true });
    expect(await exported(app, "c-1")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ note: "paid in full" }) }),
    ]);
  });

  it("refuses to retire a type whose recorded marks would seal what it left in the clear in a category dropped in the same deploy, sealing nothing", async () => {
    const adapter = adapterOf();
    const older = await start(adapter, "clear");
    await send(older.app, "registerCustomer", { customerId: "c-1", name: "Ana" });
    await note(older.app, "c-1", "call after five");
    await older.app.runUntilIdle();
    await older.stop();
    // A deploy that marks the note an invoice records its marks, and stops before its walk.
    await (await start(adapter, "invoices")).stop();
    expect(await setsOf(adapter)).toEqual([emailOnly, asInvoice]);
    expect(noteOf((await notes(adapter))[0])).toBe("call after five");

    await expect(start(adapter, "retired", undefined, { invoices: "dropped" })).rejects.toThrow(
      'customer.NoteTaken is retired, and its recorded marks seal values in the category "invoices", which bounda.personal-data.ts neither declares nor retires',
    );
    expect(noteOf((await notes(adapter))[0])).toBe("call after five");
    expect(await (await storageOf(adapter)).personalKeys.recordedCategories()).not.toContain(
      "invoices",
    );
  });

  it("leaves a frozen tenant's store unwritten at start, recording the marks once it thaws", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await first.app.freezeTenant(DEFAULT_TENANT);
    await first.stop();

    const frozen = await start(adapter, "invoices");
    expect(await setsOf(adapter)).toEqual([emailOnly]);
    await frozen.app.runUntilIdle();
    expect(await setsOf(adapter)).toEqual([emailOnly]);
    await frozen.app.unfreezeTenant(DEFAULT_TENANT);
    await frozen.app.runUntilIdle();
    expect(await setsOf(adapter)).toEqual([emailOnly, asInvoice]);
  });

  it("refuses to retire a type whose module only a start on the frozen tenant ran, saying so, until that instance's first pass since the thaw records its marks", async () => {
    const adapter = adapterOf();
    // Events an earlier Bounda wrote, which recorded no marks.
    const first = await start(adapter, "earlier");
    await (await storageOf(adapter)).eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "NoteTaken",
          payload: { email: "c-1@example.com", note: "call after five", topic: "support" },
        }),
      ],
    });
    await first.app.freezeTenant(DEFAULT_TENANT);
    await first.stop();
    const frozen = await start(adapter, "default");
    await frozen.app.unfreezeTenant(DEFAULT_TENANT);

    const refused = start(adapter, "retired");
    await expect(refused).rejects.toThrow(
      "customer.NoteTaken is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it",
    );
    // Nor its lineage, which that pass records with them.
    expect(await lineageOf(adapter)).toEqual([
      "CustomerRegistered:current",
      "ReminderSent:retired",
    ]);
    await frozen.app.runUntilIdle();
    expect(await setsOf(adapter)).toEqual([asDefault]);
    expect(await lineageOf(adapter)).toEqual([
      "CustomerRegistered:current",
      "NoteTaken:current",
      "ReminderSent:retired",
    ]);
    await (await start(adapter, "retired")).stop();
    await frozen.stop();
  });

  it("keeps a retirement a start recorded after the thaw over the lineage the frozen start of the code before it left for its pass, which warns and records none", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "earlier");
    await first.app.freezeTenant(DEFAULT_TENANT);
    await first.stop();
    const warnings: string[] = [];
    const frozen = await start(adapter, "default", undefined, {
      logger: { ...silentLogger, warn: (message) => warnings.push(message) },
    });
    await frozen.app.unfreezeTenant(DEFAULT_TENANT);
    await (await start(adapter, "retired")).stop();

    await frozen.app.runUntilIdle();
    expect(await lineageOf(adapter)).toEqual([
      "CustomerRegistered:current",
      "NoteTaken:retired",
      "ReminderSent:retired",
    ]);
    expect(warnings).toEqual([
      "the lineages recorded since this instance started refuse its code, which records none of its own: deploy the newer code",
    ]);
    await expect(start(adapter, "default")).rejects.toThrow(
      'customer.NoteTaken: "NoteTaken" was retired, so no event takes its name again',
    );
    await frozen.stop();
  });

  it("tells to take a type a start recorded retired back under another name when no start recorded its marks, which starts, seals what was left in the clear and retires under that name", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "earlier");
    await first.app.freezeTenant(DEFAULT_TENANT);
    await first.stop();
    const frozen = await start(adapter, "clear");
    await frozen.app.unfreezeTenant(DEFAULT_TENANT);
    await (await start(adapter, "retired")).stop();
    // The instance of the code before the retirement writes a note, and stops before the first pass
    // since the thaw would record its marks.
    await note(frozen.app, "c-1", "call after five");
    await frozen.stop();
    expect(await setsOf(adapter)).toEqual([]);
    expect(await lineageOf(adapter)).toContain("NoteTaken:retired");

    await expect(start(adapter, "retired")).rejects.toThrow(
      'The store holds events of retired types this code cannot seal:\n- customer.NoteTaken is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance\'s first pass since. Let an instance that started with its module on the frozen tenant run that pass, or take it back for one deploy under another name, with "NoteTaken" in its formerly, on a tenant that is not frozen, then retire it under that name: a start recorded "NoteTaken" retired, so no event takes its name again',
    );
    const back = await start(adapter, "back");
    await back.app.runUntilIdle();
    await back.stop();
    const { app } = await start(adapter, "backRetired");
    await app.runUntilIdle();
    expect(categoryOf(noteOf((await notes(adapter))[0]) as never)).toBe("default");
    expect(await lineageOf(adapter)).toEqual([
      "CustomerRegistered:current",
      "NoteKept:retired",
      "NoteTaken:former",
      "ReminderSent:retired",
    ]);
  });

  it("records nothing on a forgotten tenant, nor refuses a retired type there that no start recorded marks for, at start or listing what is stranded", async () => {
    const adapter = adapterOf();
    const first = await start(adapter, "clear");
    await note(first.app, "c-1", "call after five");
    await (await storageOf(adapter)).eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 1,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 2,
          type: "ReminderSent",
          payload: { channel: "post" },
        }),
      ],
    });
    await first.app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await first.stop();
    const before = await (await storageOf(adapter)).eventStore.marksOf();
    const lineage = await lineageOf(adapter);

    await (await start(adapter, "invoices")).stop();
    await (await start(adapter, "retired")).stop();
    expect(await (await storageOf(adapter)).eventStore.marksOf()).toEqual(before);
    expect(await lineageOf(adapter)).toEqual(lineage);
    expect(lineage).toContain("NoteTaken:current");
    await expect(
      listStrandedForgetLedgerEntries({
        registry: registryOf("retired"),
        config: {
          storage: adapter,
          runtime: { personalData: { forgetLedger: { store: ledgerFor(adapter) } } },
        } as Config,
        now: START,
      }),
    ).resolves.toEqual({ tenant: DEFAULT_TENANT, entries: [], unreached: [] });
  });
});

describe("a forgotten tenant's start on a database of its own", () => {
  const env = {
    BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  };

  const onFile = () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-retired-marks-"));
    directories.push(directory);
    const tenantKeys = createMemoryTenantKeyStore();
    const ledger = memory();
    const file = (name: string) => join(directory, name);
    // Without keys, the code names neither a key wrapper nor a tenant key store.
    const startOn = async (name: string, registry: Registry, keys = true) => {
      starts += 1;
      const sqlite = createNodeSqliteAdapter(file(name));
      const close = (): void => {
        if (sqlite.db.isOpen) sqlite.db.close();
      };
      try {
        const app = await createApp({
          registry,
          config: {
            storage: sqlite.adapter,
            runtime: {
              personalData: keys
                ? {
                    keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
                    tenantKeys: defineTenantKeyStore(() => tenantKeys),
                    forgetLedger: { store: ledger },
                  }
                : {},
            },
          } as Config,
          env,
          clock: createFixedClock(START),
          ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
          logger: silentLogger,
        });
        const stop = async (): Promise<void> => {
          await app.stop();
          close();
        };
        stops.unshift(stop);
        return { app, adapter: sqlite.adapter, db: sqlite.db, stop };
      } catch (error) {
        close();
        throw error;
      }
    };
    return { file, startOn };
  };

  // A `ReminderSent` written past the runtime, of a type no start recorded marks for.
  const reminded = async (adapter: Adapter, version: number) =>
    (await storageOf(adapter)).eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: version - 1,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version,
          type: "ReminderSent",
          payload: { channel: "post" },
        }),
      ],
    });

  it("starts forgotten on a copy from before the forgetting, as its keys tell it, recording no marks there nor refusing a retired type", async () => {
    const at = onFile();
    const first = await at.startOn("store.db", registryOf("clear"));
    await note(first.app, "c-1", "call after five");
    await reminded(first.adapter, 2);
    first.db.exec(`VACUUM INTO '${at.file("copy.db")}'`);
    await first.app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await first.stop();

    const restored = await at.startOn("copy.db", registryOf("invoices"));
    await expect(restored.app.exportPersonalData("c-1")).rejects.toThrow(TenantForgottenError);
    expect(await setsOf(restored.adapter)).toEqual([emailOnly]);
  });

  it("refuses code that names no keys as forgotten, where only the database's fence tells it, before a retired type no start recorded marks for", async () => {
    const at = onFile();
    const unmarked = registryOf("retired", "dropped");
    const first = await at.startOn("store.db", unmarked);
    await send(first.app, "registerCustomer", { customerId: "c-1", name: "Ada" });
    await reminded(first.adapter, 2);
    await first.app.forgetTenant(DEFAULT_TENANT, { despiteLegalObligations: true });
    await first.stop();

    await expect(at.startOn("store.db", unmarked, false)).rejects.toThrow(TenantForgottenError);
  });
});

// One deploy after another, each started once the last stopped for longer than the backfill
// counts an instance as running: what `act` does, then stopped.
const deploys = (adapter: () => Adapter, clock = createFixedClock(START)) => ({
  clock,
  deploy: async (deploy: Deploy, act: (app: BoundaApp) => unknown = () => undefined) => {
    const started = await start(adapter(), deploy, clock);
    await act(started.app);
    await started.stop();
    clock.advance(2 * BACKFILL_FOLLOW_INTERVAL_MS);
  },
});

// An operator accepts at once what the marks moved to a category that keeps less, which the walk
// then moves.
const walked = async (app: BoundaApp) => {
  await app.acceptPersonalDataChanges();
  await app.runUntilIdle();
};

const sealedLast = async (adapter: Adapter) =>
  (
    await (
      await storageOf(adapter)
    ).eventStore.marksOf({
      aggregateType: "customer",
      type: "NoteTaken",
    })
  ).map(({ sealedThrough }) => sealedThrough !== null);

// The adapter, whose storage runs `hook` once, after its first read of every set of marks
// recorded: what lands between a start's first read of them and the lease it takes.
const afterFirstMarksRead = (adapter: Adapter, hook: () => Promise<unknown>): Adapter => {
  let pending = true;
  return {
    ...adapter,
    createStorage: async () => {
      const storage = await adapter.createStorage();
      const marksOf: EventStore["marksOf"] = async (args) => {
        const read = await storage.eventStore.marksOf(args);
        if (pending && args === undefined) {
          pending = false;
          await hook();
        }
        return read;
      };
      return {
        ...storage,
        eventStore: new Proxy(storage.eventStore, {
          get: (target, property, receiver) =>
            property === "marksOf" ? marksOf : Reflect.get(target, property, receiver),
        }),
      };
    },
  };
};

const unsettledNote = [
  "The store holds events of retired types this code cannot seal:",
  `- customer.NoteTaken is retired, but its recorded marks give "note" different categories (default, invoices), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its module declaring note, optional and marked in the category to keep, let the backfill catch up, then retire it`,
].join("\n");

// Once a start recorded the type retired.
const unsettledRetiredNote = [
  "The store holds events of retired types this code cannot seal:",
  `- customer.NoteTaken is retired, but its recorded marks give "note" different categories (default, invoices), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: take it back for one deploy under another name, with "NoteTaken" in its formerly, declaring note, optional and marked in the category to keep, let the backfill catch up, then retire it under that name: a start recorded "NoteTaken" retired, so no event takes its name again`,
].join("\n");

describe.each(adapters)(
  "retiring a type whose recorded marks give a field different categories, on %s",
  (_name, adapterOf) => {
    it("seals what was left in the clear as the set a walk last sealed under alone marks it, once marks went A, B, C and back to A", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", async (app) => {
        await note(app, "c-1", "call after five");
        await walked(app);
      });
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      await deploy("invoices", walked);
      expect(await sealedLast(adapter)).toEqual([false, false, true]);
      // Back to A, which walks every event again and catches up as far as B did.
      await deploy("default", walked);
      expect(await sealedLast(adapter)).toEqual([true, false, false]);
      await deploy("clear", (app) => note(app, "c-3", "ring twice"));
      expect(await setsOf(adapter)).toEqual([asDefault, emailOnly, asInvoice]);

      const retired = await start(adapter, "retired", clock);
      await retired.app.runUntilIdle();

      // A's walk sealed again as A marks it what B's had sealed as B marks it.
      const [first, second, late] = await notes(adapter);
      expect(categoryOf(noteOf(first) as never)).toBe("default");
      expect(categoryOf(noteOf(second) as never)).toBe("default");
      expect(isSealed(noteOf(late))).toBe(true);
      expect(categoryOf(noteOf(late) as never)).toBe("default");
      expect(await exported(retired.app, "c-3")).toEqual([
        expect.objectContaining({
          data: { email: "c-3@example.com", note: "ring twice" },
          categories: { email: "default", note: "default" },
        }),
      ]);
    });

    it("seals what was left in the clear for the person the set a walk last sealed under alone names, whatever person another set named, and leaves what that set sealed with its own person", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("agent", (app) => note(app, "c-1", "call after five", "a-1"));
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      await deploy("default", walked);
      await deploy("clear", (app) => note(app, "c-3", "ring twice"));

      const { app } = await start(adapter, "retired", clock);
      await app.runUntilIdle();

      const sealedAs = (event: StoredEvent | undefined) => {
        const sealedNote = noteOf(event) as SealedValue;
        return [event?.person, sealedNote.$personal.person, categoryOf(sealedNote)];
      };
      const [byAgent, walkedOver, late] = await notes(adapter);
      expect(sealedAs(byAgent)).toEqual(["a-1", "a-1", "invoices"]);
      expect(sealedAs(walkedOver)).toEqual(["c-2", "c-2", "default"]);
      expect(sealedAs(late)).toEqual(["c-3", "c-3", "default"]);
      expect(await exported(app, "c-3")).toEqual([
        expect.objectContaining({
          data: { email: "c-3@example.com", note: "ring twice" },
          categories: { email: "default", note: "default" },
        }),
      ]);
      expect(await exported(app, "a-1")).toEqual([
        expect.objectContaining({
          data: { email: "c-1@example.com", note: "call after five" },
          categories: { email: "default", note: "invoices" },
        }),
      ]);
    });

    it("checks it against the set a walk of other code sealed under alone before the start took its walk's lease", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", (app) => note(app, "c-1", "call after five"));
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      const invoices = await start(adapter, "invoices", clock);

      // That walk catches up alone once the start read the marks to name its own walk by.
      const { app } = await start(adapter, "retired", clock, {
        storage: afterFirstMarksRead(adapter, () => walked(invoices.app)),
      });
      expect(await sealedLast(adapter)).toEqual([false, false, true]);
      await app.runUntilIdle();
      const [first, second] = await notes(adapter);
      expect(categoryOf(noteOf(first) as never)).toBe("invoices");
      expect(categoryOf(noteOf(second) as never)).toBe("invoices");
    });

    it("holds the set it checked it against from its start: a walk of other code that catches up after it records no set sealed", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", (app) => note(app, "c-1", "call after five"));
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      await deploy("invoices", walked);
      const other = await start(adapter, "default", clock);

      await start(adapter, "retired", clock);
      await other.app.runUntilIdle();
      expect(await sealedLast(adapter)).toEqual([false, false, true]);
    });

    it("holds its walk, refuses redactions and exports, and the next start, once a walk of other code caught up alone while its lease had lapsed", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", async (app) => {
        await note(app, "c-1", "call after five");
        await walked(app);
      });
      await deploy("invoices", (app) => note(app, "c-2", "send the invoice"));
      await deploy("clear", (app) => note(app, "c-3", "ring twice"));
      const errors: [string, unknown][] = [];
      const logger: Logger = {
        ...silentLogger,
        error: (message, fields) => errors.push([message, fields]),
      };
      // Code that marks no note, started before the retirement, which it could not start after.
      const other = await start(adapter, "clear", clock);
      const retired = await start(adapter, "retired", clock, { logger });

      // It walks nothing for longer than its lease and a follow interval, while code that marks no
      // note catches up alone.
      clock.advance(BACKFILL_LEASE_MS + BACKFILL_FOLLOW_INTERVAL_MS);
      await walked(other.app);
      await other.stop();
      expect(await sealedLast(adapter)).toEqual([false, false, true]);

      await retired.app.runUntilIdle();
      expect(errors).toContainEqual([
        "personal data written before its marks could not be sealed",
        expect.objectContaining({ errorName: "ConfigurationError" }),
      ]);
      const late = (await notes(adapter))[2];
      expect(noteOf(late)).toBe("ring twice");
      await expect(
        retired.app.redact("c-3", {
          events: [
            {
              id: late?.id,
              aggregateType: late?.aggregateType,
              aggregateId: late?.aggregateId,
              type: late?.type,
              fields: ["note"],
            },
          ],
        } as never),
      ).rejects.toThrow(unsettledRetiredNote);
      await expect(exported(retired.app, "c-3")).rejects.toThrow(unsettledRetiredNote);
      await expect(start(adapter, "retired", clock)).rejects.toThrow(unsettledRetiredNote);
    });

    it("refuses a redaction of a value left in the clear that the marks its transaction reads no longer mark for the person, though those it was checked against did", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", async (app) => {
        await note(app, "c-1", "call after five");
        await walked(app);
      });
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      await deploy("agent");
      let between: (() => Promise<unknown>) | null = null;
      const storage: Adapter = {
        ...adapter,
        createStorage: async () => {
          const opened = await adapter.createStorage();
          const transact: Storage["transact"] = async (work) => {
            const hook = between;
            between = null;
            await hook?.();
            return opened.transact(work);
          };
          return { ...opened, transact };
        },
      };
      const { app } = await start(adapter, "retired", clock, { storage });
      const late = (await notes(adapter))[1];
      // Once the redaction was checked, a walk of other code catches up alone under the agent's
      // set, which names the agent the late note does not name.
      between = async () => {
        const { eventStore } = await storageOf(adapter);
        const sets = (await eventStore.marksOf({ aggregateType: "customer", type: "NoteTaken" }))
          .filter(({ marks }) => marks?.person === "agentId")
          .map(({ aggregateType, type, fingerprint }) => ({ aggregateType, type, fingerprint }));
        await eventStore.recordSealed({ sets, through: await eventStore.lastPosition() });
      };
      await expect(
        app.redact("c-2", {
          events: [
            {
              id: late?.id,
              aggregateType: late?.aggregateType,
              aggregateId: late?.aggregateId,
              type: late?.type,
              fields: ["note"],
            },
          ],
        } as never),
      ).rejects.toThrow(`redact cannot reach the event ${late?.id}: it holds "note" in the clear`);
      expect(between).toBeNull();
      expect(noteOf((await notes(adapter))[1])).toBe("prefers email");
    });

    it("refuses to retire it while no walk sealed under one of them alone, naming the field and the way out", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      await deploy("default", (app) => note(app, "c-1", "call after five"));
      await deploy("clear", (app) => note(app, "c-2", "prefers email"));
      await deploy("invoices");
      const refused = start(adapter, "retired", clock);
      await expect(refused).rejects.toThrow(ConfigurationError);
      await expect(refused).rejects.toThrow(unsettledNote);
      // The refused start took its walk's lease and gave it back: a walk on other marks counts it
      // running a follow interval longer.
      clock.advance(2 * BACKFILL_FOLLOW_INTERVAL_MS);

      // A walk alone under a set that marks no note settles nothing.
      await deploy("clear", walked);
      expect(await sealedLast(adapter)).toEqual([false, true, false]);
      await expect(start(adapter, "retired", clock)).rejects.toThrow(unsettledNote);
      clock.advance(2 * BACKFILL_FOLLOW_INTERVAL_MS);

      await deploy("invoices", walked);
      const { app } = await start(adapter, "retired", clock);
      await app.runUntilIdle();
      const [first, second] = await notes(adapter);
      expect(categoryOf(noteOf(first) as never)).toBe("invoices");
      expect(categoryOf(noteOf(second) as never)).toBe("invoices");
    });

    it("refuses to prune the forget ledger of such a store, as the start does", async () => {
      const adapter = adapterOf();
      const { deploy } = deploys(() => adapter);
      await deploy("default", (app) => note(app, "c-1", "call after five"));
      await deploy("clear");
      await deploy("invoices");
      // An intention left in the ledger, which only the database tells whether it was applied.
      await (await ledgerFor(adapter).createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        {
          personId: "c-1",
          categories: null,
          eventId: "e-c-1",
          forgottenAt: START.toISOString(),
          reason: "requested",
          committed: false,
        },
      ]);
      await expect(
        pruneTenantForgetLedger({
          logger: silentLogger,
          registry: registryOf("retired"),
          config: {
            storage: adapter,
            runtime: {
              personalData: { forgetLedger: { store: ledgerFor(adapter), keepFor: "30d" } },
            },
          } as Config,
          now: new Date(START.getTime() + 32 * 86_400_000),
        }),
      ).rejects.toThrow(unsettledNote);
    });

    it("exports a value a deploy sealed under another category than the set a walk last sealed under alone gives under its envelope's, restricted and kept by it, in a person's export and a tenant's", async () => {
      const adapter = adapterOf();
      const { deploy, clock } = deploys(() => adapter);
      const customers = ["c-1", "c-2", "c-3"];
      await deploy("default", async (app) => {
        for (const customer of customers) await note(app, customer, `call ${customer}`);
        await walked(app);
      });
      // Sealed as invoices as they are written, by code whose walk never catches up.
      await deploy("invoices", async (app) => {
        for (const customer of customers) await note(app, customer, `bill ${customer}`);
      });
      expect(await sealedLast(adapter)).toEqual([true, false]);
      expect((await notes(adapter)).map((event) => categoryOf(noteOf(event) as never))).toEqual([
        ...customers.map(() => "default"),
        ...customers.map(() => "invoices"),
      ]);

      const { app } = await start(adapter, "retired", clock);
      await app.restrict("c-1", { ground: "unlawful-processing", categories: ["invoices"] });
      await app.restrict("c-2", { ground: "unlawful-processing", categories: ["default"] });
      // Its invoices key is kept, restricted, under the legal obligation the category names.
      await app.forget("c-3");

      const told = (
        email: string | null,
        text: string | null,
        category: string,
        restricted: readonly string[],
      ) => ({
        type: "NoteTaken",
        data: { email, note: text },
        categories: { email: "default", note: category },
        restricted,
        redacted: [],
      });
      expect(await exported(app, "c-1")).toEqual([
        told("c-1@example.com", "call c-1", "default", []),
        told("c-1@example.com", "bill c-1", "invoices", ["note"]),
      ]);
      expect(await exported(app, "c-2")).toEqual([
        told("c-2@example.com", "call c-2", "default", ["email", "note"]),
        told("c-2@example.com", "bill c-2", "invoices", ["email"]),
      ]);
      expect(await exported(app, "c-3")).toEqual([
        told(null, null, "default", []),
        told(null, "bill c-3", "invoices", ["note"]),
      ]);

      await app.freezeTenant(DEFAULT_TENANT);
      const events: TenantExportedEvent[] = [];
      for await (const part of await app.exportTenant(DEFAULT_TENANT)) {
        if (part.kind === "event" && part.event.type === "NoteTaken") events.push(part.event);
      }
      expect(
        events.map(({ person, categories, restricted }) => [person, categories.note, restricted]),
      ).toEqual([
        ["c-1", "default", []],
        ["c-2", "default", ["email", "note"]],
        ["c-3", "default", []],
        ["c-1", "invoices", ["note"]],
        ["c-2", "invoices", ["email"]],
        ["c-3", "invoices", ["note"]],
      ]);
    });
  },
);

describe("restoring a copy of a store whose recorded marks give a field different categories", () => {
  const onFile = () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-retired-marks-"));
    directories.push(directory);
    const opened = (file: string) => {
      const sqlite = createNodeSqliteAdapter(file);
      const close = (): void => {
        if (sqlite.db.isOpen) sqlite.db.close();
      };
      stops.push(async () => close());
      return { adapter: sqlite.adapter, close };
    };
    const tenantKeys = createMemoryTenantKeyStore();
    const ledger = memory();
    const env = {
      BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    };
    const startOn = async (adapter: Adapter, deploy: Deploy, clock: Clock) => {
      starts += 1;
      const app = await createApp({
        registry: registryOf(deploy),
        config: {
          storage: adapter,
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
              tenantKeys: defineTenantKeyStore(() => tenantKeys),
              forgetLedger: { store: ledger, keepFor: "30d" },
            },
          },
        } as Config,
        env,
        clock,
        ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
        logger: silentLogger,
      });
      stops.unshift(() => app.stop());
      return app;
    };
    return { file: (name: string) => join(directory, name), opened, startOn };
  };

  it("refuses to retire it on a copy taken before a walk sealed under one of them alone, and seals by that walk on one taken after", async () => {
    const at = onFile();
    const clock = createFixedClock(START);
    const deploy = async (deploy: Deploy, act: (app: BoundaApp) => unknown = () => undefined) => {
      const { adapter, close } = at.opened(at.file("store.db"));
      const app = await at.startOn(adapter, deploy, clock);
      await act(app);
      await app.stop();
      close();
      clock.advance(2 * BACKFILL_FOLLOW_INTERVAL_MS);
    };
    await deploy("default", (app) => note(app, "c-1", "call after five"));
    await deploy("clear", (app) => note(app, "c-2", "prefers email"));
    await deploy("invoices");
    copyFileSync(at.file("store.db"), at.file("before.db"));
    await deploy("invoices", walked);
    await deploy("clear", (app) => note(app, "c-3", "ring twice"));
    copyFileSync(at.file("store.db"), at.file("after.db"));

    await expect(
      at.startOn(at.opened(at.file("before.db")).adapter, "retired", clock),
    ).rejects.toThrow(unsettledNote);

    const after = at.opened(at.file("after.db")).adapter;
    const app = await at.startOn(after, "retired", clock);
    await app.runUntilIdle();
    const [, , late] = await notes(after);
    expect(isSealed(noteOf(late))).toBe(true);
    expect(categoryOf(noteOf(late) as never)).toBe("invoices");
  });
});

describe.each(adapters)(
  "an upcast that drops a sealed field from the schema, on %s",
  (_name, adapterOf) => {
    it("keeps the value it held sealed in its envelope, unopened, as it rewrites the event in its current shape", async () => {
      const adapter = adapterOf();
      const first = await start(adapter, "invoices");
      await note(first.app, "c-1", "call after five");
      await first.stop();
      const [written] = await notes(adapter);

      // Once the first start's lease, given back, no longer counts as running.
      const later = createFixedClock(new Date(START.getTime() + 2 * BACKFILL_FOLLOW_INTERVAL_MS));
      const { app } = await start(adapter, "dropped", later);
      await app.runUntilIdle();

      const [rewritten] = await notes(adapter);
      expect(rewritten?.metadata.schemaVersion).toBe(2);
      expect(noteOf(rewritten)).toEqual(noteOf(written));
      expect(isSealed((rewritten?.payload as { email?: unknown } | undefined)?.email)).toBe(true);
      expect(JSON.stringify(rewritten)).not.toContain("call after five");
      expect(await exported(app, "c-1")).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ email: "c-1@example.com", note: "call after five" }),
          categories: expect.objectContaining({ note: "invoices" }),
        }),
      ]);
    });
  },
);

describe("an app whose only personal data is of a retired type", () => {
  const env = {
    BOUNDA_MASTER_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  };

  const deployment = () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-retired-marks-"));
    directories.push(directory);
    return {
      file: join(directory, "store.db"),
      tenantKeys: createMemoryTenantKeyStore(),
      ledger: memory(),
    };
  };

  type Deployment = ReturnType<typeof deployment>;

  interface Keeps {
    readonly keys: boolean;
    readonly ledger: boolean;
  }

  const startAt = async (
    at: Deployment,
    deploy: Deploy,
    keeps: Keeps = { keys: true, ledger: true },
  ) => {
    starts += 1;
    const sqlite = createNodeSqliteAdapter(at.file);
    const close = () => {
      if (sqlite.db.isOpen) sqlite.db.close();
    };
    try {
      const app = await createApp({
        registry: registryOf(deploy, deploy === "retired" ? "dropped" : "declared"),
        config: {
          storage: sqlite.adapter,
          runtime: {
            personalData: {
              ...(keeps.keys
                ? {
                    keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
                    tenantKeys: defineTenantKeyStore(() => at.tenantKeys),
                  }
                : {}),
              ...(keeps.ledger ? { forgetLedger: { store: at.ledger, keepFor: "30d" } } : {}),
            },
          },
        } as Config,
        env,
        clock: createFixedClock(START),
        ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
        logger: silentLogger,
      });
      const stop = async () => {
        await app.stop();
        close();
      };
      stops.unshift(stop);
      return { app, stop, adapter: sqlite.adapter };
    } catch (error) {
      close();
      throw error;
    }
  };

  it("still needs keys and a forget ledger, which the registry alone no longer asks for, and forgets its person", async () => {
    const at = deployment();
    const first = await startAt(at, "default");
    await note(first.app, "c-1", "call after five");
    await first.stop();

    await expect(startAt(at, "retired", { keys: false, ledger: true })).rejects.toThrow(
      "The registry marks personal fields, or an earlier deploy did for events the store holds, so runtime.personalData.keyWrapper must wrap their keys",
    );
    await expect(startAt(at, "retired", { keys: true, ledger: false })).rejects.toThrow(
      RECORDED_PERSONAL_DATA,
    );

    const { app, adapter } = await startAt(at, "retired");
    expect(await exported(app, "c-1")).toEqual([
      expect.objectContaining({
        data: { email: "c-1@example.com", note: "call after five" },
        categories: { email: "default", note: "default" },
      }),
    ]);
    await app.forget("c-1");
    await app.runUntilIdle();
    expect(await exported(app, "c-1")).toEqual([
      {
        type: "NoteTaken",
        data: { email: null, note: null },
        categories: { email: "default", note: "default" },
        restricted: [],
        redacted: [],
      },
    ]);
    expect(JSON.stringify(await notes(adapter))).not.toContain("call after five");
  });
});

// A begin-opened stream cannot be folded without the event that began it.
describe("retiring a type that opened streams of an aggregate whose state begin sets up", () => {
  // `imported` is how `TicketImported` folds: opening a stream with `begin`, or after it with
  // `evolve`.
  const ticketRegistry = (retired: boolean, imported: "begin" | "evolve" = "begin") =>
    stamped({
      aggregates: {
        ticket: {
          state: { initialState: { status: "none" } },
          events: {
            ...(retired ? {} : { ticketOpened: { begin: () => ({ status: "open" }) } }),
            ticketImported: { [imported]: () => ({ status: "imported" }) },
          },
          ...(retired ? { retired: { ticketOpened: { retired: true } } } : {}),
          commands: {
            openTicket: command(
              ({ z, notPersonal }) => z.object({ ticketId: notPersonal(z.string()) }),
              ({ events }) => [events.ticketOpened?.(undefined)],
            ),
            importTicket: command(
              ({ z, notPersonal }) => z.object({ ticketId: notPersonal(z.string()) }),
              ({ events }) => [events.ticketImported?.(undefined)],
            ),
          },
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry);

  it("is refused at start, naming the type and keeping its module as the way out", async () => {
    const adapter = memory();
    const opened = await createApp({
      registry: ticketRegistry(false),
      config: { storage: adapter },
    });
    await send(opened, "openTicket", { ticketId: "t-1" });
    await opened.stop();
    const refused = createApp({ registry: ticketRegistry(true), config: { storage: adapter } });
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'ticket.TicketOpened is retired, but it opened streams of "ticket", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
    );
    const kept = await createApp({ registry: ticketRegistry(false), config: { storage: adapter } });
    await kept.stop();
  });

  it("is refused at start when it was the one type whose begin set the state up, by what an earlier start recorded", async () => {
    const adapter = memory();
    const opened = await createApp({
      registry: ticketRegistry(false, "evolve"),
      config: { storage: adapter },
    });
    await send(opened, "openTicket", { ticketId: "t-1" });
    await opened.stop();
    await expect(
      createApp({ registry: ticketRegistry(true, "evolve"), config: { storage: adapter } }),
    ).rejects.toThrow(
      'ticket.TicketOpened is retired, but it opened streams of "ticket", whose state begin sets up',
    );
  });

  it("refuses a command on a stream an instance of earlier code opened with it after this one started, instead of letting another event open it again", async () => {
    const adapter = memory();
    const earlier = await createApp({
      registry: ticketRegistry(false),
      config: { storage: adapter },
    });
    const later = await createApp({ registry: ticketRegistry(true), config: { storage: adapter } });
    await send(earlier, "openTicket", { ticketId: "t-1" });
    const refused = send(later, "importTicket", { ticketId: "t-1" });
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'ticket.TicketOpened is retired, but it opened streams of "ticket", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
    );
    await send(later, "importTicket", { ticketId: "t-2" });
    await later.stop();
    await earlier.stop();
  });

  it("refuses it too from a snapshot this instance took while the stream held only the runtime's own events", async () => {
    const adapter = memory();
    const snapshotted = (registry: Registry): Registry => ({
      ...registry,
      aggregates: {
        ticket: { ...registry.aggregates.ticket, stateFingerprint: "fp" },
      } as Registry["aggregates"],
    });
    const earlier = await createApp({
      registry: snapshotted(ticketRegistry(false)),
      config: { storage: adapter },
    });
    const later = await createApp({
      registry: snapshotted(ticketRegistry(true)),
      config: {
        storage: adapter,
        runtime: { overrides: { ticket: { snapshot: { every: 1 } } } },
      },
    });
    const storage = await storageOf(adapter);
    await storage.eventStore.append({
      aggregateType: "ticket",
      aggregateId: "t-1",
      expectedVersion: 0,
      events: [
        {
          ...pendingEvent({
            aggregateType: "ticket",
            aggregateId: "t-1",
            version: 1,
            type: "ScheduledCommandFailed",
            payload: { commandType: "CloseTicket", error: "boom", attempts: 3 },
          }),
          metadata: { ...testMetadata, system: true },
        },
      ],
    });
    await later.runUntilIdle();
    expect(
      await storage.snapshotStore.get({ aggregateType: "ticket", aggregateId: "t-1" }),
    ).toMatchObject({ version: 1 });
    await send(earlier, "openTicket", { ticketId: "t-1" });
    await expect(send(later, "importTicket", { ticketId: "t-1" })).rejects.toThrow(
      'ticket.TicketOpened is retired, but it opened streams of "ticket", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it',
    );
    expect(
      (await storage.eventStore.load({ aggregateType: "ticket", aggregateId: "t-1" })).version,
    ).toBe(2);
    await later.stop();
    await earlier.stop();
  });
});
