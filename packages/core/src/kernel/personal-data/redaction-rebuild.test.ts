import { afterEach, describe, expect, it } from "vitest";
import type {
  Adapter,
  CreateReadModelRebuildArgs,
  ReadModelRebuild,
  ReadModelTransaction,
} from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { createFixedClock } from "../../contracts/clock.ts";
import type { LogFields, Logger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { RedactedFields } from "../../modules/redaction.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestApp, expectRedacted, NotRedactedError } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { rebuildReadModel } from "../read-model/rebuild.ts";
import { LEASE_MS } from "../shared/lease.ts";

type Events = Record<string, (payload: unknown) => unknown>;

// A copy of the email that quotes none of it, as a hash or a reformatted value is.
const reversed = (email: string): string => [...email].reverse().join("");

// Holds the next projection of a registration into the mailing list until it is opened.
let gate: { readonly reached: () => void; readonly opened: Promise<void> } | undefined;
// The notes fail the redaction's batch while they are down; the mailing list fails every
// registration it projects.
let notesDown = false;
let mailingDown = false;

const registry = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerRegistered: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string()), plan: notPersonal(z.string()) }),
          evolve: ({ state }: { state: object }) => state,
        },
        noteAdded: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({ noteId: notPersonal(z.string()), text: personal(z.string()) }),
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
                plan: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string; plan: string } };
              events: Events;
            }) => [events.customerRegistered?.(command.payload)],
          },
        },
        addNote: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({
                customerId: notPersonal(z.string()),
                noteId: notPersonal(z.string()),
                text: notPersonal(z.string()),
              }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { noteId: string; text: string } };
              events: Events;
            }) => [events.noteAdded?.(command.payload)],
          },
        },
      },
      policies: {},
      processes: {},
    },
  },
  readModels: {
    // Kept on a database of its own.
    mailing: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          customerId: f.string().primaryKey().person(),
          handle: f.string().optional().personal(),
          plan: f.string().optional().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null; plan: string } };
              table: Table<{ customerId: string; handle: string | null; plan: string }>;
            }) => {
              if (mailingDown) throw new Error("the mailing list is down");
              const held = gate;
              gate = undefined;
              held?.reached();
              await held?.opened;
              await table.upsert({
                customerId: event.aggregateId,
                handle: event.payload.email === null ? null : reversed(event.payload.email),
                plan: event.payload.plan,
              });
            },
          },
        },
      },
      queries: {
        mailingOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { customerId: string } };
            table: Table<{ customerId: string }>;
          }) => table.findOne({ customerId: query.payload.customerId }),
        },
      },
    },
    // Keeps nothing of the person's data, as its view states.
    plans: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          plan: f.string().primaryKey().notPersonal(),
          customers: f.number(),
        }),
        holdsPersonalData: false,
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: { payload: { plan: string } };
              table: Table<{ plan: string; customers: number }>;
            }) => {
              const row = await table.findOne({ plan: event.payload.plan });
              await table.upsert({
                plan: event.payload.plan,
                customers: (row?.customers ?? 0) + 1,
              });
            },
          },
        },
      },
      queries: {
        allPlans: {
          handler: ({ table }: { table: Table<{ plan: string }> }) => table.findMany(),
        },
      },
    },
    // Projects no event a redaction of the email reaches.
    notes: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          noteId: f.string().primaryKey().notPersonal(),
          customerId: f.string().index().person(),
          text: f.string().personal(),
        }),
      },
      projections: {
        customer: {
          noteAdded: {
            project: ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { noteId: string; text: string | null } };
              table: Table<{ noteId: string; customerId: string; text: string | null }>;
            }) =>
              table.upsert({
                noteId: event.payload.noteId,
                customerId: event.aggregateId,
                text: event.payload.text,
              }),
          },
        },
        bounda: {
          personalDataRedacted: {
            project: () => {
              if (notesDown) throw new Error("the notes are down");
            },
          },
        },
      },
      queries: {
        notesOf: {
          payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
          handler: ({
            query,
            table,
          }: {
            query: { payload: { customerId: string } };
            table: Table<{ customerId: string }>;
          }) => table.findMany({ where: { customerId: query.payload.customerId } }),
        },
      },
    },
    // Marks nothing personal and projects no event a redaction of the email reaches.
    tally: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          kind: f.string().primaryKey().notPersonal(),
          count: f.number(),
        }),
        holdsPersonalData: false,
      },
      projections: {
        customer: {
          noteAdded: {
            project: async ({ table }: { table: Table<{ kind: string; count: number }> }) => {
              const row = await table.findOne({ kind: "note" });
              await table.upsert({ kind: "note", count: (row?.count ?? 0) + 1 });
            },
          },
        },
      },
      queries: {},
    },
  },
} as unknown as Registry);

const adapters: readonly (readonly [string, () => Adapter])[] = [
  ["in memory", () => memory()],
  ["SQLite (node:sqlite)", () => createNodeSqliteAdapter().adapter],
];

const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  gate = undefined;
  notesDown = false;
  mailingDown = false;
  for (const stop of stops.splice(0)) await stop();
});

interface Logged {
  readonly level: keyof Logger;
  readonly message: string;
  readonly fields: LogFields | undefined;
}

const setUp = async (
  adapter: Adapter,
  { batchSize, mailing = memory() }: { batchSize?: number; mailing?: Adapter } = {},
) => {
  const logged: Logged[] = [];
  const log =
    (level: keyof Logger) =>
    (message: string, fields?: LogFields): void => {
      logged.push({ level, message, fields });
    };
  const logger: Logger = {
    debug: log("debug"),
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
  };
  let clock: ReturnType<typeof createFixedClock> | undefined;
  const start = async () => {
    const { app, clock: started } = await createTestApp({
      registry,
      adapter,
      logger,
      config: {
        readModels: { mailing },
        ...(batchSize === undefined ? {} : { runtime: { dispatcher: { batchSize } } }),
      },
    });
    stops.push(() => app.stop());
    clock ??= started;
    return app;
  };
  const app = await start();
  const commands = app.commands as unknown as Record<
    string,
    (payload: unknown) => Promise<unknown>
  >;
  const queries = app.queries as unknown as Record<string, (payload?: unknown) => Promise<unknown>>;
  const registered = async (customerId: string, email: string) => {
    await commands.registerCustomer?.({ customerId, email, plan: "pro" });
    await app.runUntilIdle();
  };
  // The person's events whose fields hold the value, as their export lists them.
  const holding = async (personId: string, value: unknown): Promise<RedactedFields[]> =>
    (await app.exportPersonalData(personId)).events.flatMap((event) => {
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
  const rebuilt = (readModel: string) =>
    logged.filter(
      ({ message, fields }) =>
        (message === "read model rebuilt" || message === "read model rebuild paused") &&
        fields?.readModel === readModel,
    );
  // The worker looks again a poll later at what waited.
  const later = () => clock?.advance(60_000);
  // A rebuild under way that wrote nothing for this long is taken over.
  const lapse = () => clock?.advance(LEASE_MS);
  return { app, start, commands, queries, registered, holding, rebuilt, logged, later, lapse };
};

// The registry, its read model of notes with other fields.
const notesAs = (fields: (args: FieldsArgs) => object): Registry =>
  ({
    ...registry,
    readModels: {
      ...registry.readModels,
      notes: { ...registry.readModels.notes, view: { fields } },
    },
  }) as Registry;

// Says whose each note is and keeps its text in the clear.
const clearNotes = ({ f }: FieldsArgs) => ({
  noteId: f.string().primaryKey().notPersonal(),
  customerId: f.string().index().person(),
  text: f.string().notPersonal(),
});

const notesModule = registry.readModels.notes as unknown as {
  readonly projections: { readonly customer: Record<string, object> };
};

// The registry, its notes projected by code written otherwise: other code, as in a deploy.
const otherNotes = {
  ...registry,
  readModels: {
    ...registry.readModels,
    notes: {
      ...notesModule,
      projections: {
        ...notesModule.projections,
        customer: {
          noteAdded: {
            project: ({
              event: { aggregateId: customerId, payload },
              table,
            }: {
              event: { aggregateId: string; payload: { noteId: string; text: string | null } };
              table: Table<{ noteId: string; customerId: string; text: string | null }>;
            }) => table.upsert({ ...payload, customerId }),
          },
        },
      },
    },
  },
} as unknown as Registry;

describe.each(adapters)("redact, rebuilding what was derived, %s", (_, adapterOf) => {
  it("hides the person's values in a read model on another database until its rebuild takes the table's place", async () => {
    const { app, queries, registered, holding } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    await registered("bo", "bo@example.com");
    expect(await queries.mailingOf?.({ customerId: "ana" })).toEqual({
      customerId: "ana",
      handle: reversed("ana@old.example"),
      plan: "pro",
    });
    const redacted = await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.catchUpReadModels({ through: redacted });
    expect(await queries.mailingOf?.({ customerId: "ana" })).toEqual({ customerId: "ana" });
    expect(await queries.mailingOf?.({ customerId: "bo" })).toEqual({
      customerId: "bo",
      handle: reversed("bo@example.com"),
      plan: "pro",
    });
    await app.runUntilIdle();
    expect(await queries.mailingOf?.({ customerId: "ana" })).toEqual({
      customerId: "ana",
      plan: "pro",
    });
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("leaves a read model whose view states it holds no personal data as it is, rebuilding none", async () => {
    const { app, queries, registered, holding, rebuilt } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    await registered("bo", "bo@example.com");
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    expect(rebuilt("plans")).toEqual([]);
    expect(await queries.allPlans?.()).toEqual([{ plan: "pro", customers: 2 }]);
    await expectRedacted(app, "ana");
  });

  it("refuses to start a read model that projects personal data and says neither whose its rows are nor that it holds none", async () => {
    const { holdsPersonalData: _, ...undeclared } = registry.readModels.plans?.view ?? {
      fields: () => ({}),
    };
    const plans = registry.readModels.plans;
    const refused = createTestApp({
      registry: {
        ...registry,
        readModels: {
          ...registry.readModels,
          plans: {
            ...plans,
            view: undeclared,
            projections: {
              customer: {
                ...plans?.projections.customer,
                noteAdded: plans?.projections.customer?.customerRegistered,
              },
              // The runtime's own events name no aggregate of the app.
              bounda: { personalDataRedacted: { project: () => undefined } },
            },
          },
        },
      } as Registry,
    });
    await expect(refused).rejects.toThrow(
      'Read model "plans" projects events with personal fields (customer.customerRegistered, customer.noteAdded), so it needs a field marked .person()',
    );
    const contradicted = createTestApp({
      registry: {
        ...registry,
        readModels: {
          ...registry.readModels,
          notes: {
            ...registry.readModels.notes,
            view: { ...registry.readModels.notes?.view, holdsPersonalData: false },
          },
        },
      } as Registry,
    });
    await expect(contradicted).rejects.toThrow(
      'Read model "notes" exports holdsPersonalData = false, so it marks no field with .personal() or .person()',
    );
  });

  it("refuses to start a read model that says whose its rows are and keeps what it derives from personal data in the clear, without a projection of PersonalDataForgotten", async () => {
    const refused = createTestApp({ registry: notesAs(clearNotes) });
    await expect(refused).rejects.toThrow(
      'Read model "notes" projects personal data (customer.noteAdded), so it needs fields marked .personal() or a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts',
    );
  });

  it.each([
    [
      "keeps what it derives in the clear without forgetting it",
      clearNotes,
      'Read model "notes" projects personal data (customer.noteAdded), so it needs fields marked .personal() or a projection of PersonalDataForgotten',
    ],
    [
      "names two persons",
      ({ f }: FieldsArgs) => ({
        noteId: f.string().primaryKey().notPersonal(),
        customerId: f.string().person(),
        authorId: f.string().person(),
        text: f.string().personal(),
      }),
      'Read model "notes" marks more than one field with .person(): customerId, authorId',
    ],
    [
      "keeps a personal field in the clear without forgetting it",
      ({ f }: FieldsArgs) => ({
        noteId: f.string().primaryKey().notPersonal(),
        customerId: f.string().person(),
        text: f.string().personal({ clear: true }),
      }),
      'Read model "notes" keeps fields marked .personal({ clear: true }) (text), so it needs a projection of PersonalDataForgotten',
    ],
    [
      "leaves a column of text unmarked",
      ({ f }: FieldsArgs) => ({
        noteId: f.string().primaryKey().notPersonal(),
        customerId: f.string().person(),
        text: f.string().personal(),
        topic: f.string(),
      }),
      "Read model notes: column topic can hold text; mark it .personal(), .person() or .notPersonal()",
    ],
  ])(
    "refuses to rebuild without an app a read model whose start it refuses: one that %s",
    async (_, fields, refusal) => {
      const refused = notesAs(fields);
      await expect(createTestApp({ registry: refused })).rejects.toThrow(refusal);
      await expect(
        rebuildReadModel({
          registry: refused,
          config: { storage: adapterOf(), readModels: { mailing: memory() } },
          name: "notes",
        }),
      ).rejects.toThrow(refusal);
    },
  );

  it("leaves a read model that projects no event the redaction reached as it is", async () => {
    const { app, commands, queries, registered, holding, rebuilt } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "likes tea" });
    await app.runUntilIdle();
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    expect(rebuilt("notes")).toEqual([]);
    expect(rebuilt("mailing")).not.toEqual([]);
    expect(await queries.notesOf?.({ customerId: "ana" })).toEqual([
      { noteId: "n-1", customerId: "ana", text: "likes tea" },
    ]);
  });

  it("waits for a read model that fails the redaction before letting the old values go", async () => {
    const { app, commands, queries, registered, holding, later } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "mail ana@old.example" });
    await app.runUntilIdle();
    notesDown = true;
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    const unsettled = await expectRedacted(app, "ana").catch((error: unknown) => error);
    expect((unsettled as NotRedactedError).found).toContainEqual(
      expect.objectContaining({ value: "a copy derived from a redacted value" }),
    );
    notesDown = false;
    later();
    await app.runUntilIdle();
    expect(await queries.notesOf?.({ customerId: "ana" })).toEqual([
      { noteId: "n-1", customerId: "ana", text: null },
    ]);
  });

  it("logs a rebuild that fails and tries it again a poll later", async () => {
    const { app, registered, holding, logged, later } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    mailingDown = true;
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    expect(
      logged.filter(
        ({ message }) => message === "a redaction could not be settled; the worker tries again",
      ),
    ).not.toEqual([]);
    mailingDown = false;
    later();
    await app.runUntilIdle();
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("waits for no rebuild under way of a read model that marks nothing personal and projects no redacted event", async () => {
    const { app, commands, registered, holding } = await setUp(adapterOf(), { batchSize: 1 });
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "likes tea" });
    await commands.addNote?.({ customerId: "ana", noteId: "n-2", text: "likes coffee" });
    await app.runUntilIdle();
    expect(await app.rebuildReadModel("tally", { maxEvents: 1 })).toMatchObject({ done: false });
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    await expectRedacted(app, "ana");
  });

  it("resumes a rebuild paused before the redaction of a read model that projects none of its events, reading each event once", async () => {
    const { app, commands, registered, holding, rebuilt, lapse } = await setUp(adapterOf(), {
      batchSize: 1,
    });
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "likes tea" });
    await commands.addNote?.({ customerId: "ana", noteId: "n-2", text: "likes coffee" });
    await app.runUntilIdle();
    expect(await app.rebuildReadModel("notes", { maxEvents: 1 })).toMatchObject({ done: false });
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    expect(await app.pendingRebuilds()).toEqual(["notes"]);
    lapse();
    await app.runUntilIdle();
    const slices = rebuilt("notes");
    expect(slices.at(-1)?.message).toBe("read model rebuilt");
    const events = slices.reduce((sum, { fields }) => sum + Number(fields?.events ?? 0), 0);
    // Every one but the registration, which it has no use for.
    expect(events).toBe((await app.events.read({ limit: 1_000 })).length - 1);
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("drops a rebuild whose process died right after it started, and settles", async () => {
    const base = adapterOf();
    let dies = true;
    const adapter: Adapter = {
      ...base,
      rebuildReadModel: async <Row extends object>(
        args: CreateReadModelRebuildArgs,
      ): Promise<ReadModelRebuild<Row>> => {
        const rebuild = await base.rebuildReadModel<Row>(args);
        if (args.name !== "notes" || !dies) return rebuild;
        dies = false;
        let transactions = 0;
        // Nothing runs after its first transaction, its abort included.
        return {
          ...rebuild,
          transact: async <T>(work: (transaction: ReadModelTransaction<Row>) => Promise<T>) => {
            transactions += 1;
            if (transactions > 1) throw new Error("the process died");
            return await rebuild.transact(work);
          },
          abort: async () => undefined,
          pause: async () => undefined,
        };
      },
    };
    const { app, commands, registered, holding, lapse } = await setUp(adapter);
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "likes tea" });
    await app.runUntilIdle();
    await expect(app.rebuildReadModel("notes")).rejects.toThrow("the process died");
    expect(await app.pendingRebuilds()).toEqual(["notes"]);
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    lapse();
    await app.runUntilIdle();
    expect(await app.pendingRebuilds()).toEqual([]);
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("drops a rebuild that other code left paused before the redaction, and settles", async () => {
    const adapter = adapterOf();
    const mailing = memory();
    const { app, commands, registered, holding, logged, lapse } = await setUp(adapter, { mailing });
    await registered("ana", "ana@old.example");
    await commands.addNote?.({ customerId: "ana", noteId: "n-1", text: "likes tea" });
    await app.runUntilIdle();
    const { app: other } = await createTestApp({
      registry: otherNotes,
      adapter,
      config: { readModels: { mailing } },
    });
    expect(await other.rebuildReadModel("notes", { maxEvents: 1 })).toMatchObject({ done: false });
    await other.stop();
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.runUntilIdle();
    lapse();
    await app.runUntilIdle();
    expect(logged).toContainEqual({
      level: "info",
      message: "read model rebuild dropped",
      fields: { readModel: "notes" },
    });
    expect(await app.pendingRebuilds()).toEqual([]);
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("leaves a rebuild that goes on elsewhere to whoever runs it, and settles once it has", async () => {
    const adapter = adapterOf();
    const mailing = memory();
    const { app, commands, registered, holding, logged, later } = await setUp(adapter, {
      batchSize: 1,
      mailing,
    });
    await registered("ana", "ana@old.example");
    for (const noteId of ["n-1", "n-2", "n-3"]) {
      await commands.addNote?.({ customerId: "ana", noteId, text: "likes tea" });
    }
    await app.runUntilIdle();
    const { app: other } = await createTestApp({
      registry: otherNotes,
      adapter,
      config: { readModels: { mailing }, runtime: { dispatcher: { batchSize: 1 } } },
    });
    stops.push(() => other.stop());
    expect(await other.rebuildReadModel("notes", { maxEvents: 1 })).toMatchObject({ done: false });
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    // Other code goes on a slice at a time, a poll of the worker apart.
    for (;;) {
      await app.runUntilIdle();
      later();
      if ((await other.rebuildReadModel("notes", { maxEvents: 1 })).done) break;
    }
    await app.runUntilIdle();
    expect(logged.filter(({ message }) => message === "read model rebuild dropped")).toEqual([]);
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("rejects in expectRedacted until the worker has rebuilt what projects the redacted events", async () => {
    const { app, registered, holding } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    const redacted = await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.catchUpReadModels({ through: redacted });
    const error = await expectRedacted(app, "ana").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NotRedactedError);
    expect((error as NotRedactedError).found).toContainEqual({
      value: "a copy derived from a redacted value",
      store: "readModel",
      row: "projecting customer.CustomerRegistered",
      field: `not rebuilt since redaction:${redacted.eventIds[0]}`,
    });
    expect((error as NotRedactedError).message).toContain("await app.runUntilIdle()");
    await app.runUntilIdle();
    await expectRedacted(app, "ana");
  });

  it("rebuilds a slice a pass, resuming a rebuild that started after the redaction", async () => {
    const { app, registered, holding, rebuilt } = await setUp(adapterOf(), { batchSize: 1 });
    for (let index = 0; index < 25; index += 1) {
      await registered(`c-${index}`, `c-${index}@old.example`);
    }
    const redacted = await app.redact("c-0", { events: await holding("c-0", "c-0@old.example") });
    const operator = await app.rebuildReadModel("mailing", { maxEvents: 2 });
    expect(operator).toMatchObject({ done: false });
    await app.runUntilIdle();
    const slices = rebuilt("mailing");
    expect(slices.length).toBeGreaterThan(2);
    expect(slices.at(-1)?.message).toBe("read model rebuilt");
    // Every event read once across the slices: none started over.
    const events = slices.reduce((sum, { fields }) => sum + Number(fields?.events ?? 0), 0);
    expect(events).toBe((await app.events.read({ limit: 1_000 })).length);
    // It had not reached the redaction yet, and went on from where it stood.
    expect(operator.position).toBeLessThan(redacted.position);
  });

  it("hides the person in a rebuild that began before the redaction, until the next one", async () => {
    const { app, queries, registered, holding } = await setUp(adapterOf(), { batchSize: 1 });
    await registered("ana", "ana@old.example");
    await registered("bo", "bo@example.com");
    expect(await app.rebuildReadModel("mailing", { maxEvents: 1 })).toMatchObject({ done: false });
    const redacted = await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.catchUpReadModels({ through: redacted });
    // The shadow derived the handle from the email before the redaction.
    expect(await app.rebuildReadModel("mailing")).toMatchObject({ done: true });
    expect(await queries.mailingOf?.({ customerId: "ana" })).toEqual({ customerId: "ana" });
    await app.runUntilIdle();
    expect(await queries.mailingOf?.({ customerId: "ana" })).toEqual({
      customerId: "ana",
      plan: "pro",
    });
    expect(await queries.mailingOf?.({ customerId: "bo" })).toEqual({
      customerId: "bo",
      handle: reversed("bo@example.com"),
      plan: "pro",
    });
  });

  it("lets a rebuild run by hand take over the worker's, and settles once it has", async () => {
    const { app, registered, holding, rebuilt, logged } = await setUp(adapterOf());
    await registered("ana", "ana@old.example");
    await registered("bo", "bo@example.com");
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    let reached = (): void => undefined;
    let open = (): void => undefined;
    const projecting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    gate = {
      reached,
      opened: new Promise<void>((resolve) => {
        open = resolve;
      }),
    };
    const working = app.runUntilIdle();
    await projecting;
    const byHand = app.rebuildReadModel("mailing");
    open();
    expect(await byHand).toMatchObject({ done: true });
    await working;
    await app.runUntilIdle();
    expect(logged.filter(({ level }) => level === "error")).toEqual([]);
    expect(
      rebuilt("mailing").filter(({ message }) => message === "read model rebuilt"),
    ).toHaveLength(1);
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
  });

  it("lets two instances rebuild the same read model, each taking over from the other quietly", async () => {
    const adapter = adapterOf();
    const { app, start, registered, holding, rebuilt, logged, later } = await setUp(adapter, {
      batchSize: 1,
    });
    for (const customerId of ["ana", "bo", "cy", "di"]) {
      await registered(customerId, `${customerId}@old.example`);
    }
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.redact("bo", { events: await holding("bo", "bo@old.example") });
    const other = await start();
    await Promise.all([app.runUntilIdle(), other.runUntilIdle()]);
    later();
    await app.runUntilIdle();
    expect(logged.filter(({ message }) => message.includes("could not be settled"))).toEqual([]);
    expect(rebuilt("mailing").at(-1)?.message).toBe("read model rebuilt");
    await expectRedacted(app, "ana", { values: [reversed("ana@old.example")] });
    await expectRedacted(app, "bo", { values: [reversed("bo@old.example")] });
  });

  it("goes on from where it stood after a restart", async () => {
    const adapter = adapterOf();
    const { app, start, registered, holding, rebuilt } = await setUp(adapter, { batchSize: 1 });
    for (const customerId of ["ana", "bo", "cy"]) {
      await registered(customerId, `${customerId}@old.example`);
    }
    await app.redact("ana", { events: await holding("ana", "ana@old.example") });
    await app.stop();
    const again = await start();
    await again.runUntilIdle();
    expect(rebuilt("mailing").at(-1)?.message).toBe("read model rebuilt");
    expect(
      await (
        again.queries as unknown as Record<string, (p: unknown) => Promise<unknown>>
      ).mailingOf?.({ customerId: "ana" }),
    ).toEqual({ customerId: "ana", plan: "pro" });
    await expectRedacted(again, "ana", { values: [reversed("ana@old.example")] });
  });
});
