import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { Config, RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { type Logger, silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataRedactedPayload, RedactedEvent } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { createTestKeys } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { checkedString, createRecordingLogger, readPart } from "../test-support.ts";
import { isSealed } from "./crypto.ts";
import { pruneTenantForgetLedger } from "./ledger-prune.ts";
import { RESEAL_SWITCH_MS } from "./reseal.ts";
import { listStrandedForgetLedgerEntries } from "./stranded.ts";
import { DEFAULT_TENANT } from "./tenant-keys.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

interface HandlerArgs {
  readonly state: object;
  readonly command: { readonly payload: Record<string, string> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

const same = ({ state }: HandlerArgs) => state;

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

const valued = {
  payload: ({ z, personal }: EventPayloadArgs) => z.object({ value: personal(z.string()) }),
  evolve: same,
};

// A customer's address and phone, each its own event first.
const contactBefore = {
  state: { initialState: {} },
  events: { addressSet: valued, phoneSet: valued },
  commands: {
    setAddress: command("addressSet", ["customerId", "value"], ({ value }) => ({ value })),
    setPhone: command("phoneSet", ["customerId", "value"], ({ value }) => ({ value })),
  },
  policies: {},
  processes: {},
};

// One event since, which names the value after what it is; how many floors up the address is
// stays in the clear.
const contactAfter = {
  state: { initialState: {} },
  events: {
    contactSet: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).optional(),
          phone: personal(z.string()).optional(),
          floors: notPersonal(z.number()).optional(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      merged: ["PhoneSet"],
      upcasts: [
        ({ value }: { value: string | null }, context: UpcastContext) =>
          context.type === "AddressSet" ? { address: value, floors: 2 } : { phone: value },
      ],
    },
  },
  commands: {
    setAddress: command("contactSet", ["customerId", "value"], ({ value }) => ({ address: value })),
  },
  policies: {},
  processes: {},
};

const registryOf = (customer: object) =>
  stamped({ aggregates: { customer }, readModels: {} } as unknown as Registry);

const before = registryOf(contactBefore);
const after = registryOf(contactAfter);

// What an upcast that cannot read `null` takes of a string: checking what it reads, which the start
// cannot judge, or as it is, which the start refuses.
const READS = { checked: checkedString, unchecked: (value: unknown) => value as string };

type Careless = keyof typeof READS;

// The address in capitals since: what the upcast makes of the value, which reads `null` as a
// forgotten one does, or, `careless`, cannot.
const shouting = (careless: Careless | null) =>
  registryOf({
    ...contactAfter,
    upcasts: {
      contactSet: {
        formerly: ["AddressSet"],
        merged: ["PhoneSet"],
        upcasts: [
          ({ value }: { value: string | null }, context: UpcastContext) =>
            context.type === "AddressSet"
              ? {
                  address:
                    careless === null
                      ? (value?.toUpperCase() ?? null)
                      : READS[careless](value).toUpperCase(),
                }
              : { phone: value },
        ],
      },
    },
  });

// An address the upcast makes of nothing the event holds, the same for every one.
const placeholder = registryOf({
  ...contactAfter,
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      merged: ["PhoneSet"],
      upcasts: [
        ({ value }: { value: string | null }, context: UpcastContext) =>
          context.type === "AddressSet" ? { address: "unknown" } : { phone: value },
      ],
    },
  },
});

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
  const directory = mkdtempSync(join(tmpdir(), "bounda-older-shape-"));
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

interface StartOptions {
  readonly through?: (adapter: Adapter) => Adapter;
  // An instance still running, which this one starts at the same time as, as a rolling deploy
  // starts it.
  readonly beside?: { readonly startedAt: Date };
  readonly personalData?: NonNullable<RuntimeConfig["personalData"]>;
  readonly logger?: Logger;
}

let starts = 0;

// An instance of the app, with ids of its own. Each start later than the one before, past the
// lease of the backfill's walk it left, unless it starts `beside` one.
const start = async (store: Store, registry: Registry, options: StartOptions = {}) => {
  starts += 1;
  const startedAt = options.beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const adapter = store.open();
  const clock = createFixedClock(startedAt);
  const app = await createApp<Registry>({
    registry,
    config: {
      storage: (options.through ?? ((open: Adapter) => open))(adapter),
      runtime: {
        policies: { retry: { strategy: "none" } },
        personalData: options.personalData ?? store.personalData,
      },
    },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: options.logger ?? silentLogger,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  stops.push(stop);
  return { app, adapter, stop, startedAt, clock };
};

const send = (app: BoundaApp<Registry>, type: string, payload: object): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object) => Promise<StoredDispatch>>)[type]?.(
    payload,
  ) as Promise<StoredDispatch>;

const contactOf = async (adapter: Adapter): Promise<readonly StoredEvent[]> =>
  (
    await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
  ).filter(({ aggregateType }) => aggregateType === "customer");

const redactedOf = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ type }) => type === "PersonalDataRedacted")
    .map(({ payload }) =>
      (payload as PersonalDataRedactedPayload).events.map(({ type, fields }) => ({ type, fields })),
    );

const contactData = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).events
    .filter(({ aggregateType }) => aggregateType === "customer")
    .map(({ type, data, redacted }) => ({ type, data, redacted }));

const ledgerOf = async (store: Store): Promise<readonly ForgetLedgerEntry[]> =>
  (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).read({ limit: 100 });

// The address of `c-1` as its export names it now.
const address = (event: StoredEvent | undefined) => {
  if (event === undefined) throw new Error("no such event");
  return {
    aggregateType: "customer",
    aggregateId: "c-1",
    type: "ContactSet",
    id: event.id,
    fields: ["address"],
  };
};

// Whether the field of a stored event holds a value sealed for good by a redaction.
const redactedIn = (event: StoredEvent | undefined, field: string): boolean => {
  const value = (event?.payload as Record<string, unknown> | undefined)?.[field];
  return isSealed(value) && value.$personal.redacted === true;
};

// Code from before writes the address; the code of now starts on it before its walk ran.
const writtenBefore = async (store: Store) => {
  const first = await start(store, before);
  await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
  await first.app.runUntilIdle();
  await first.stop();
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("a redaction of an event stored in an older shape, on %s", (_name, storeOf) => {
  it("reaches a field as the export names it in the current shape, writing the event in that shape first, as the walk writes it, and seals it for good there", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const { app, adapter } = await start(store, after);
    const [stored] = await contactOf(adapter);
    expect(stored).toMatchObject({ type: "AddressSet", metadata: { schemaVersion: 1 } });

    await app.redact("c-1", { events: [address(stored)] } as never);

    const [rewritten] = await contactOf(adapter);
    expect(rewritten).toMatchObject({ type: "AddressSet", metadata: { schemaVersion: 2 } });
    const payload = rewritten?.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["address", "floors"]);
    expect(redactedIn(rewritten, "address")).toBe(true);
    expect(payload.floors).toBe(2);
    expect(await redactedOf(adapter)).toEqual([[{ type: "AddressSet", fields: ["address"] }]]);
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: null }, redacted: ["address"] },
    ]);
    // The walk finds it in the shape it writes, and leaves it so.
    await app.runUntilIdle();
    const [walked] = await contactOf(adapter);
    expect(redactedIn(walked, "address")).toBe(true);
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: null }, redacted: ["address"] },
    ]);
  });

  it("leaves the event, while code before it runs beside it, in the shape that code reads, sealing for good the stored field the value comes from", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, after, { beside: older });
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", { events: [address(stored)] } as never);

    const [kept] = await contactOf(adapter);
    expect(kept).toMatchObject({ type: "AddressSet", metadata: { schemaVersion: 1 } });
    expect(redactedIn(kept, "value")).toBe(true);
    expect(await redactedOf(adapter)).toEqual([[{ type: "AddressSet", fields: ["value"] }]]);
    expect(await contactData(app)).toMatchObject([{ type: "ContactSet", data: { address: null } }]);
    expect(await contactData(older.app)).toEqual([
      { type: "AddressSet", data: { value: null }, redacted: ["value"] },
    ]);
  });

  it("keeps the field listed as redacted, beside code before it and once the walk writes the event in its current shape", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter, stop } = await start(store, after, { beside: older });
    const [stored] = await contactOf(adapter);
    await app.redact("c-1", { events: [address(stored)] } as never);
    const redacted = [{ type: "ContactSet", data: { address: null }, redacted: ["address"] }];
    expect(await contactData(app)).toEqual(redacted);
    await older.stop();
    await stop();

    const later = await start(store, after);
    await later.app.runUntilIdle();

    const [walked] = await contactOf(later.adapter);
    expect(walked).toMatchObject({ metadata: { schemaVersion: 2 } });
    expect(redactedIn(walked, "address")).toBe(true);
    expect(await contactData(later.app)).toEqual(redacted);
  });

  it("refuses a field no shape of the event holds, and one the current shape holds in the clear", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const { app, adapter } = await start(store, after);
    const [stored] = await contactOf(adapter);
    const asked = (fields: readonly string[]) =>
      app.redact("c-1", { events: [{ ...address(stored), fields }] } as never);

    await expect(asked(["phone"])).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds no "phone"`,
    );
    await expect(asked(["floors"])).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds "floors" in the clear`,
    );
    const [untouched] = await contactOf(adapter);
    expect(untouched).toMatchObject({ metadata: { schemaVersion: 1 } });
    expect(await ledgerOf(store)).toEqual([]);
  });

  it("refuses, beside code before it, a field the current shape holds in the clear, and one no stored value gives", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, after, { beside: older });
    const [stored] = await contactOf(adapter);
    const asked = (fields: readonly string[]) =>
      app.redact("c-1", { events: [{ ...address(stored), fields }] } as never);

    await expect(asked(["floors"])).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds "floors" in the clear`,
    );
    await expect(asked(["phone"])).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds no "phone"`,
    );
    expect(await ledgerOf(store)).toEqual([]);
  });

  it("refuses, beside code before it, a marked field its upcast makes of nothing the event holds, which no seal would make unreadable", async () => {
    const store = storeOf();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, placeholder, { beside: older });
    const [stored] = await contactOf(adapter);

    await expect(app.redact("c-1", { events: [address(stored)] } as never)).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: its upcasts make "address" of nothing it holds for the person`,
    );
    expect(redactedIn((await contactOf(adapter))[0], "value")).toBe(false);
    expect(await ledgerOf(store)).toEqual([]);
  });
});

describe("a redaction of an event stored in an older shape whose upcast makes a field of a value", () => {
  it("reaches the field as the export gives it, in the shape it is written in first, or by the value it comes from beside code before it", async () => {
    for (const beside of [false, true]) {
      const store = inMemory();
      await writtenBefore(store);
      const older = await start(store, before);
      const { app, adapter } = await start(store, shouting(null), beside ? { beside: older } : {});
      const [stored] = await contactOf(adapter);
      expect(await contactData(app)).toMatchObject([{ data: { address: "BILBAO" } }]);

      await app.redact("c-1", { events: [address(stored)] } as never);

      const [redacted] = await contactOf(adapter);
      expect(redacted?.metadata.schemaVersion).toBe(beside ? 1 : 2);
      expect(redactedIn(redacted, beside ? "value" : "address")).toBe(true);
      expect(await contactData(app)).toMatchObject([{ data: { address: null } }]);
    }
  });

  it("refuses, beside code before it, a field its upcast cannot read once the value it comes from is gone, which it reaches once written in its current shape", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const older = await start(store, before);
    const beside = await start(store, shouting("checked"), { beside: older });
    const [stored] = await contactOf(beside.adapter);
    await expect(beside.app.redact("c-1", { events: [address(stored)] } as never)).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: its upcasts cannot read "address" once what it comes from is gone`,
    );
    // Named as the stored shape holds it, sealing it would leave the event unreadable all the same.
    await expect(
      beside.app.redact("c-1", { events: [{ ...address(stored), fields: ["value"] }] } as never),
    ).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: its upcasts cannot read "value" once what it comes from is gone`,
    );
    await beside.app.runUntilIdle();
    await beside.stop();
    await older.stop();

    const { app, adapter } = await start(store, shouting("checked"));
    await app.redact("c-1", { events: [address(stored)] } as never);
    const [rewritten] = await contactOf(adapter);
    expect(redactedIn(rewritten, "address")).toBe(true);
    expect(await contactData(app)).toMatchObject([{ data: { address: null } }]);
  });
});

describe("a redaction of an event stored in an older shape, refused by its transaction", () => {
  it("commits its refusal row and withdraws it in the forget ledger, so neither a reconciliation nor a hand applies it", async () => {
    const store = inMemory();
    await writtenBefore(store);
    // The event as the transaction reads it: its value gone, as a restore under the running app
    // leaves it.
    const emptied = new Set<string>();
    const through = (adapter: Adapter): Adapter => ({
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          transact: (work) =>
            storage.transact((transaction) =>
              work({
                ...transaction,
                eventStore: {
                  ...transaction.eventStore,
                  readOne: async (args) => {
                    const event = await transaction.eventStore.readOne(args);
                    return event !== null && emptied.has(args.eventId)
                      ? { ...event, payload: {} }
                      : event;
                  },
                },
              }),
            ),
        };
      },
    });
    const { app, adapter } = await start(store, after, { through });
    const [stored] = await contactOf(adapter);
    emptied.add(stored?.id ?? "");

    await expect(app.redact("c-1", { events: [address(stored)] } as never)).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds no "address"`,
    );

    const held = await ledgerOf(store);
    expect(held).toMatchObject([
      { personId: "c-1", redaction: { events: [{ ...address(stored), type: "AddressSet" }] } },
      { personId: "c-1", eventId: `${held[0]?.eventId}:refused`, redaction: { events: [] } },
    ]);
    emptied.clear();
    await app.runUntilIdle();
    expect(await app.applyAgain(held)).toEqual([
      expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
      expect.objectContaining({ kind: "redaction", outcome: "inapplicable" }),
    ]);
    expect(await redactedOf(adapter)).toEqual([]);
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: "Bilbao" }, redacted: [] },
    ]);
  });
});

describe("a redaction recorded after the walk rewrote its event, restored from a copy taken before", () => {
  // Code of now walks the event into its shape, and the address is redacted there; the copy holds
  // it as code before wrote it.
  const redactedAfterTheWalk = async () => {
    const store = onFile();
    await writtenBefore(store);
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const walking = await start(store, after);
    await walking.app.runUntilIdle();
    const [walked] = await contactOf(walking.adapter);
    expect(walked).toMatchObject({ metadata: { schemaVersion: 2 } });
    await walking.app.redact("c-1", { events: [address(walked)] } as never);
    await walking.stop();
    return { store, backup };
  };

  it("redacts again, as the reconciliation applies the ledger's entry, by the names of the current shape", async () => {
    const { backup } = await redactedAfterTheWalk();
    const [copied] = await contactOf(backup.open());
    expect(copied).toMatchObject({ metadata: { schemaVersion: 1 } });

    const { app, adapter } = await start(backup, after);
    await app.runUntilIdle();
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: null }, redacted: ["address"] },
    ]);
    const [again] = await contactOf(adapter);
    expect(again).toMatchObject({ metadata: { schemaVersion: 2 } });
    expect(await redactedOf(adapter)).toEqual([[{ type: "AddressSet", fields: ["address"] }]]);
  });

  it("redacts again by hand the entry a ledger it no longer reads holds", async () => {
    const { store, backup } = await redactedAfterTheWalk();
    const entries = await ledgerOf(store);
    const elsewhere = memory();
    const { app } = await start(backup, after, {
      personalData: { ...store.personalData, forgetLedger: { store: elsewhere } },
    });

    expect(await app.applyAgain(entries)).toEqual([
      expect.objectContaining({ kind: "redaction", outcome: "applied" }),
    ]);
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: null }, redacted: ["address"] },
    ]);
  });
});

describe("a redaction of a field an upcast carries along and no schema declares any more", () => {
  const noted = (fields: readonly string[], more: object) =>
    registryOf({
      state: { initialState: {} },
      events: {
        contactSet: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object(
              Object.fromEntries(
                fields.map((field) => [
                  field,
                  field === "source" ? notPersonal(z.string()) : personal(z.string()),
                ]),
              ),
            ),
          evolve: same,
        },
      },
      commands: {
        setContact: command(
          "contactSet",
          ["customerId", ...fields],
          ({ customerId: _, ...rest }) => rest,
        ),
      },
      policies: {},
      processes: {},
      ...more,
    });
  const was = noted(["mail", "note", "source"], {});
  // The note stays beside, under its own name and under one that says more of it.
  const now = noted(["email"], {
    upcasts: {
      contactSet: {
        upcasts: [
          ({ mail, ...rest }: Record<string, string | null>) => ({
            ...rest,
            email: mail,
            hint: rest.note,
          }),
        ],
      },
    },
  });
  const written = async (store: Store) => {
    const first = await start(store, was);
    await send(first.app, "setContact", {
      customerId: "c-1",
      mail: "ada@example.com",
      note: "ring twice",
      source: "web",
    });
    const [event] = await contactOf(first.adapter);
    const { app, stop } = first;
    return { app, stop, naming: (fields: string[]) => ({ ...address(event), fields }) };
  };

  it.each([[["email", "note"]], [["note"]], [["hint"]]])(
    "takes %j as the export gives them, before the event is written without them",
    async (fields) => {
      const store = onFile();
      const { stop, naming } = await written(store);
      await stop();
      const { app, adapter } = await start(store, now);
      expect(await contactData(app)).toMatchObject([
        { data: { email: "ada@example.com", note: "ring twice", hint: "ring twice" } },
      ]);

      await app.redact("c-1", { events: [naming(fields)] } as never);

      const email = fields.includes("email") ? null : "ada@example.com";
      const redacted = Object.fromEntries(fields.map((field) => [field, null]));
      expect(await redactedOf(adapter)).toEqual([[{ type: "ContactSet", fields }]]);
      expect(await contactData(app)).toEqual([
        { type: "ContactSet", data: { email, ...redacted }, redacted: expect.any(Array) },
      ]);
      await app.runUntilIdle();
      const [walked] = await contactOf(adapter);
      expect(walked).toMatchObject({ metadata: { schemaVersion: 2 } });
      expect(Object.keys(walked?.payload as object).sort()).toEqual(
        [...new Set(["email", ...fields])].sort(),
      );
      expect(fields.every((field) => redactedIn(walked, field))).toBe(true);
    },
  );

  it("is refused for one held in the clear", async () => {
    const store = onFile();
    const { stop, naming } = await written(store);
    await stop();
    const { app } = await start(store, now);
    await expect(
      app.redact("c-1", { events: [naming(["email", "source"])] } as never),
    ).rejects.toThrow(/"source"/);
  });

  it("is applied again on a copy from before it", async () => {
    const store = onFile();
    const { app, stop, naming } = await written(store);
    const backup = store.copy?.() as Store;
    await app.redact("c-1", { events: [naming(["note"])] } as never);
    await stop();
    const entries = await ledgerOf(store);
    const copy = await start(backup, now, {
      personalData: { ...store.personalData, forgetLedger: { store: memory() } },
    });

    expect(await copy.app.applyAgain(entries)).toEqual([
      expect.objectContaining({ kind: "redaction", outcome: "applied" }),
    ]);
    expect(await redactedOf(copy.adapter)).toEqual([
      [{ type: "ContactSet", fields: ["note", "hint"] }],
    ]);
    expect(await contactData(copy.app)).toMatchObject([
      { data: { email: "ada@example.com", note: null, hint: null } },
    ]);
  });
});

// A person's name and the name they go by, renamed: what was `name` is `fullName`, and `name` is
// what was `alias`.
const personBefore = {
  state: { initialState: {} },
  events: {
    personNamed: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ name: personal(z.string()), alias: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    namePerson: command("personNamed", ["personId", "name", "alias"], ({ name, alias }) => ({
      name,
      alias,
    })),
  },
  policies: {},
  processes: {},
};

const personAfter = {
  ...personBefore,
  events: {
    personNamed: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ fullName: personal(z.string()), name: personal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    personNamed: {
      upcasts: [
        ({ name, alias }: { name: string | null; alias: string | null }) => ({
          fullName: name,
          name: alias,
        }),
      ],
    },
  },
  commands: {
    namePerson: command("personNamed", ["personId", "name", "alias"], ({ name, alias }) => ({
      fullName: name,
      name: alias,
    })),
  },
};

describe("what code before a rename of a field writes after a redaction", () => {
  it("is settled by the names of the current shape, which take each value where it is now", async () => {
    const store = inMemory();
    const named = (person: object) =>
      stamped({ aggregates: { person }, readModels: {} } as unknown as Registry);
    const older = await start(store, named(personBefore));
    await send(older.app, "namePerson", { personId: "c-1", name: "Ana Pérez", alias: "Ani" });
    await older.app.runUntilIdle();
    const { app, adapter } = await start(store, named(personAfter), { beside: older });
    const people = async () =>
      (
        await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
      ).filter(({ aggregateType }) => aggregateType === "person");
    const [first] = await people();
    await app.redact("c-1", {
      events: [
        {
          aggregateType: "person",
          aggregateId: "c-1",
          type: "PersonNamed",
          id: first?.id,
          fields: ["fullName"],
        },
      ],
    } as never);
    // Work running at the redaction writes the name it read, as the code before it names it.
    await send(older.app, "namePerson", { personId: "c-1", name: "Ana Pérez", alias: "Ana" });

    await app.runUntilIdle();
    const names = (await app.exportPersonalData("c-1")).events
      .filter(({ aggregateType }) => aggregateType === "person")
      .map(({ data }) => data);
    expect(names).toEqual([
      { fullName: null, name: "Ani" },
      { fullName: null, name: "Ana" },
    ]);
  });
});

// The address of now as code that marks nothing of it reads it: no rewrite seals it in the current
// shape, so a redaction reaches the stored field it comes from.
const unmarked = registryOf({
  ...contactAfter,
  events: {
    contactSet: {
      payload: ({ z, notPersonal }: EventPayloadArgs) =>
        z.object({
          address: notPersonal(z.string()).optional(),
          phone: notPersonal(z.string()).optional(),
          floors: notPersonal(z.number()).optional(),
        }),
      evolve: same,
    },
  },
});

// An upcast that cannot read any event of then.
const unreadable = registryOf({
  ...contactAfter,
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      merged: ["PhoneSet"],
      upcasts: [
        () => {
          throw new Error("no shape of then reads");
        },
      ],
    },
  },
});

// The address moved twice: first to where it is, then to what it is.
const movedTwice = registryOf({
  ...contactAfter,
  upcasts: {
    contactSet: {
      formerly: ["AddressSet"],
      merged: ["PhoneSet"],
      upcasts: [
        ({ value }: { value: string | null }, context: UpcastContext) =>
          context.type === "AddressSet" ? { location: value } : { phone: value },
        ({ location, phone }: { location?: string | null; phone?: string | null }) =>
          location === undefined ? { phone } : { address: location, floors: 2 },
      ],
    },
  },
});

// The intention of a redaction, as a ledger holds it, applied again by hand.
const intended = (events: readonly object[]): ForgetLedgerEntry =>
  ({
    personId: "c-1",
    categories: null,
    eventId: "by-hand",
    forgottenAt: START.toISOString(),
    reason: "requested",
    committed: false,
    redaction: { events },
  }) as ForgetLedgerEntry;

describe("a redaction of an event stored in an older shape, reached by its upcasts", () => {
  it("refuses an event its upcasts cannot read, and leaves it applied again by hand", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, unreadable);
    const [stored] = await contactOf(adapter);

    await expect(app.redact("c-1", { events: [address(stored)] } as never)).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: its upcasts cannot read what it holds`,
    );
    await app.applyAgain([intended([address(stored)])]);
    expect(redactedIn((await contactOf(adapter))[0], "value")).toBe(false);
  });

  it("writes it in its current shape through every upcast between", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, movedTwice);
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", { events: [address(stored)] } as never);

    const [rewritten] = await contactOf(adapter);
    expect(rewritten).toMatchObject({ metadata: { schemaVersion: 3 } });
    expect(redactedIn(rewritten, "address")).toBe(true);
  });

  it("leaves it in the shape it is stored in when a field asked is one only that shape holds", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, after);
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", {
      events: [{ ...address(stored), fields: ["address", "value"] }],
    } as never);

    const [kept] = await contactOf(adapter);
    expect(kept).toMatchObject({ metadata: { schemaVersion: 1 } });
    expect(redactedIn(kept, "value")).toBe(true);
    expect(await redactedOf(adapter)).toEqual([[{ type: "AddressSet", fields: ["value"] }]]);
    // The current shape holds no field asked, so nothing names them as it would.
    const redactions = (
      await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
    )
      .filter(({ type }) => type === "PersonalDataRedacted")
      .flatMap(({ payload }) => (payload as PersonalDataRedactedPayload).events);
    expect(redactions).toHaveLength(1);
    expect(redactions[0]).not.toHaveProperty("current");
  });

  it("reaches, for code that no longer marks a field, the stored field its value comes from, sealed for the person", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, unmarked);
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", { events: [address(stored)] } as never);

    const [kept] = await contactOf(adapter);
    expect(kept).toMatchObject({ metadata: { schemaVersion: 1 } });
    expect(redactedIn(kept, "value")).toBe(true);
  });

  it("redacts again, beside code before it, a value already redacted, as nothing left to redact", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, after, { beside: older });
    const [stored] = await contactOf(adapter);
    await app.redact("c-1", { events: [address(stored)] } as never);

    await app.redact("c-1", { events: [address(stored)] } as never);

    expect(await redactedOf(adapter)).toEqual([[{ type: "AddressSet", fields: ["value"] }]]);
  });

  it("applies again by hand what it reaches, past a field held in the clear and one no shape holds", async () => {
    // Every field asked held by the current shape, it is written in it first; one only no shape
    // holds leaves it in the shape it is stored in.
    for (const [fields, schemaVersion, field] of [
      [["address", "floors"], 2, "address"],
      [["address", "phone"], 1, "value"],
    ] as const) {
      const store = inMemory();
      await writtenBefore(store);
      const { app, adapter } = await start(store, after);
      const [stored] = await contactOf(adapter);

      expect(await app.applyAgain([intended([{ ...address(stored), fields }])])).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "applied" }),
      ]);

      const [redacted] = await contactOf(adapter);
      expect(redacted).toMatchObject({ metadata: { schemaVersion } });
      expect(redactedIn(redacted, field)).toBe(true);
    }
  });

  it("leaves, applied again by hand beside code before it, a field its upcasts cannot read once what it comes from is gone", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, shouting("checked"), { beside: older });
    const [stored] = await contactOf(adapter);

    await app.applyAgain([intended([address(stored)])]);
    // Named as the stored shape holds it, a field its upcasts cannot read as null is left too.
    await app.applyAgain([
      { ...intended([{ ...address(stored), fields: ["value"] }]), eventId: "by-hand-stored" },
    ]);

    expect(redactedIn((await contactOf(adapter))[0], "value")).toBe(false);
    await app.runUntilIdle();
  });

  it("records the intention applied again by hand naming each target as asked where the store holds no such event", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, before);
    const [stored] = await contactOf(adapter);
    const target = {
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "AddressSet",
      id: stored?.id,
      fields: ["value"],
    };
    const missing = { ...target, id: "no-such-event" };
    const misnamed = { ...target, type: "PhoneSet" };

    await app.applyAgain([intended([target, missing, misnamed])]);

    expect(redactedIn((await contactOf(adapter))[0], "value")).toBe(true);
    expect((await ledgerOf(store)).map(({ redaction }) => redaction?.events)).toContainEqual([
      target,
      missing,
      misnamed,
    ]);
  });
});

// A note of then that names in the clear what kind of contact its value is; the code of now reads
// it to tell where the value goes, and keeps it as a label in the clear.
const notedBefore = registryOf({
  state: { initialState: {} },
  events: {
    contactNoted: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ value: personal(z.string()), kind: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    noteContact: command("contactNoted", ["customerId", "value", "kind"], ({ value, kind }) => ({
      value,
      kind,
    })),
  },
  policies: {},
  processes: {},
});

const notedWith = (label: "personal" | "notPersonal") =>
  registryOf({
    state: { initialState: {} },
    events: {
      contactNoted: {
        payload: ({ z, ...marks }: EventPayloadArgs) =>
          z.object({
            address: marks.personal(z.string()).optional(),
            phone: marks.personal(z.string()).optional(),
            label: marks[label](z.string()),
          }),
        evolve: same,
      },
    },
    upcasts: {
      contactNoted: {
        upcasts: [
          ({ value, kind }: { value: string | null; kind: string }) =>
            kind === "home" ? { address: value, label: kind } : { phone: value, label: kind },
        ],
      },
    },
    commands: {
      noteContact: command("contactNoted", ["customerId", "value", "kind"], ({ value, kind }) =>
        kind === "home" ? { address: value, label: kind } : { phone: value, label: kind },
      ),
    },
    policies: {},
    processes: {},
  });

const notedAfter = notedWith("notPersonal");

describe("a redaction of an event stored in an older shape that holds in the clear what its upcast reads", () => {
  const noted = async (store: Store) => {
    const first = await start(store, notedBefore);
    await send(first.app, "noteContact", { customerId: "c-1", value: "Bilbao", kind: "home" });
    await first.app.runUntilIdle();
    await first.stop();
  };
  const asked = (event: StoredEvent | undefined, fields: readonly string[]) => ({
    aggregateType: "customer",
    aggregateId: "c-1",
    type: "ContactNoted",
    id: event?.id,
    fields,
  });

  it("reads it with what it holds sealed, writing the event in its current shape", async () => {
    const store = inMemory();
    await noted(store);
    const { app, adapter } = await start(store, notedAfter);
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", { events: [asked(stored, ["address"])] } as never);

    const [rewritten] = await contactOf(adapter);
    expect(rewritten).toMatchObject({ metadata: { schemaVersion: 2 } });
    expect(redactedIn(rewritten, "address")).toBe(true);
  });

  it("tells what else it sealed of what the event held in the clear, for the read models that copied it", async () => {
    for (const [label, sealed] of [
      [
        "personal",
        [
          "read-models:sealed-clear-at:",
          "read-models:sealed-clear-through:",
          "read-models:sealed-clear:",
        ],
      ],
      ["notPersonal", []],
    ] as const) {
      const store = inMemory();
      await noted(store);
      const { app, adapter } = await start(store, notedWith(label));
      const [stored] = await contactOf(adapter);
      await app.redact("c-1", { events: [asked(stored, ["address"])] } as never);
      const rows = await (await adapter.createStorage()).checkpointStore.list();
      expect(
        rows
          .map(({ subscriber }) => subscriber)
          .filter((row) => /sealed-(clear|kept)/.test(row))
          .sort(),
      ).toEqual(sealed.map((prefix) => `${prefix}customer.ContactNoted`));
    }
  });

  it("reaches a field asked as it was stored there alone, though one held in the clear has the same value", async () => {
    const store = inMemory();
    const first = await start(store, notedBefore);
    await send(first.app, "noteContact", { customerId: "c-1", value: "home", kind: "home" });
    await first.app.runUntilIdle();
    await first.stop();
    const { app, adapter } = await start(store, notedAfter);
    const [stored] = await contactOf(adapter);

    await app.redact("c-1", { events: [asked(stored, ["value"])] } as never);

    const [kept] = await contactOf(adapter);
    expect(kept).toMatchObject({ metadata: { schemaVersion: 1 }, payload: { kind: "home" } });
    expect(redactedIn(kept, "value")).toBe(true);
  });

  it("refuses, beside code before it, a field whose value comes from one held in the clear that nothing marks", async () => {
    const store = inMemory();
    await noted(store);
    const older = await start(store, notedBefore);
    const { app, adapter } = await start(store, notedAfter, { beside: older });
    const [stored] = await contactOf(adapter);

    await expect(
      app.redact("c-1", { events: [asked(stored, ["label"])] } as never),
    ).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: it holds "kind", which "label" comes from, in the clear`,
    );
    expect(await ledgerOf(store)).toEqual([]);
  });
});

// A profile of then whose market, in the clear, may hold what the nationality does; the code of now
// names the nationality otherwise.
const profileBefore = registryOf({
  state: { initialState: {} },
  events: {
    profileSet: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ nationality: personal(z.string()), market: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    setProfile: command(
      "profileSet",
      ["customerId", "nationality", "market"],
      ({ nationality, market }) => ({ nationality, market }),
    ),
  },
  policies: {},
  processes: {},
});

const profileAfter = registryOf({
  state: { initialState: {} },
  events: {
    profileSet: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ citizenship: personal(z.string()), market: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    profileSet: {
      upcasts: [
        ({ nationality, market }: { nationality: string | null; market: string }) => ({
          citizenship: nationality,
          market,
        }),
      ],
    },
  },
  commands: {
    setProfile: command(
      "profileSet",
      ["customerId", "nationality", "market"],
      ({ nationality, market }) => ({ citizenship: nationality, market }),
    ),
  },
  policies: {},
  processes: {},
});

// `notedAfter`, trimming the address it reads.
const trimmedAfter = registryOf({
  state: { initialState: {} },
  events: {
    contactNoted: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).optional(),
          phone: personal(z.string()).optional(),
          label: notPersonal(z.string()),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactNoted: {
      upcasts: [
        ({ value, kind }: { value: string | null; kind: string }) =>
          kind === "home"
            ? { address: value === null ? null : value.trim(), label: kind }
            : { phone: value, label: kind },
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A contact of then held as one personal value, split since into its address and its phone.
const nestedBefore = registryOf({
  state: { initialState: {} },
  events: {
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ contact: personal(z.object({ address: z.string(), phone: z.string() })) }),
      evolve: same,
    },
  },
  commands: {
    saveContact: command(
      "contactSaved",
      ["customerId", "address", "phone"],
      ({ address, phone }) => ({ contact: { address, phone } }),
    ),
  },
  policies: {},
  processes: {},
});

const nestedAfter = registryOf({
  state: { initialState: {} },
  events: {
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).nullable(),
          phone: personal(z.string()).nullable(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactSaved: {
      upcasts: [
        ({ contact }: { contact: { address: string; phone: string } | null }) => ({
          address: contact?.address ?? null,
          phone: contact?.phone ?? null,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// An email of then kept beside the consent to use it; the code of now reads it only with that
// consent.
const consentedBefore = registryOf({
  state: { initialState: {} },
  events: {
    emailGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ consent: personal(z.boolean()), email: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    giveEmail: command("emailGiven", ["customerId", "consent", "email"], ({ consent, email }) => ({
      consent: consent === "yes",
      email,
    })),
  },
  policies: {},
  processes: {},
});

const consentedAfter = registryOf({
  state: { initialState: {} },
  events: {
    emailGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ email: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    emailGiven: {
      upcasts: [
        ({ consent, email }: { consent: boolean | null; email: string | null }) => ({
          email: consent ? email : null,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A name of then in two parts, joined since, and only while both are there.
const namedBefore = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ firstName: personal(z.string()), lastName: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    nameCustomer: command(
      "customerNamed",
      ["customerId", "firstName", "lastName"],
      ({ firstName, lastName }) => ({ firstName, lastName }),
    ),
  },
  policies: {},
  processes: {},
});

const namedAfter = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ fullName: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    customerNamed: {
      upcasts: [
        ({ firstName, lastName }: { firstName: string | null; lastName: string | null }) => ({
          fullName: firstName === null || lastName === null ? null : `${firstName} ${lastName}`,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A contact of then whose value nothing marked, and the kind that tells where it goes; the code of
// now marks what it becomes.
const notedInTheClear = registryOf({
  state: { initialState: {} },
  events: {
    contactNoted: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({
          value: notPersonal(z.string()),
          kind: notPersonal(z.string()),
          note: personal(z.string()).optional(),
        }),
      evolve: same,
    },
  },
  commands: {
    noteContact: command("contactNoted", ["customerId", "value", "kind"], ({ value, kind }) => ({
      value,
      kind,
    })),
  },
  policies: {},
  processes: {},
});

const notedMarked = registryOf({
  state: { initialState: {} },
  events: {
    contactNoted: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).nullable().optional(),
          phone: personal(z.string()).nullable().optional(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactNoted: {
      upcasts: [
        ({ value, kind }: { value: string | null; kind: string | null }) =>
          kind === "home" ? { address: value === null ? null : value.trim() } : { phone: value },
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// `consentedAfter`, normalising the email it reads.
const normalisedAfter = registryOf({
  state: { initialState: {} },
  events: {
    emailGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ email: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    emailGiven: {
      upcasts: [
        ({ consent, email }: { consent: boolean | null; email: string | null }) => ({
          email: consent && email !== null ? email.trim().toLowerCase() : null,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A name of then beside its title, held in the clear; joined since into one, which `keeps` the
// title beside it.
const titledBefore = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ title: notPersonal(z.string()), name: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    nameCustomer: command("customerNamed", ["customerId", "title", "name"], ({ title, name }) => ({
      title,
      name,
    })),
  },
  policies: {},
  processes: {},
});

const titledAfter = (keeps: boolean) =>
  registryOf({
    state: { initialState: {} },
    events: {
      customerNamed: {
        payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
          z.object({
            ...(keeps ? { title: notPersonal(z.string()) } : {}),
            fullName: personal(z.string()),
          }),
        evolve: same,
      },
    },
    upcasts: {
      customerNamed: {
        upcasts: [
          ({ title, name }: { title: string; name: string | null }) => ({
            ...(keeps ? { title } : {}),
            fullName: `${title} ${name}`,
          }),
        ],
      },
    },
    commands: {},
    policies: {},
    processes: {},
  });

// An address of then beside the one before it, in the clear; the code of now reads the one before
// where the address is gone, and keeps it as a field of its own.
const movedBefore = registryOf({
  state: { initialState: {} },
  events: {
    customerMoved: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ value: personal(z.string()), previous: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    moveCustomer: command(
      "customerMoved",
      ["customerId", "value", "previous"],
      ({ value, previous }) => ({ value, previous }),
    ),
  },
  policies: {},
  processes: {},
});

const movedAfter = registryOf({
  state: { initialState: {} },
  events: {
    customerMoved: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ address: personal(z.string()), previous: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    customerMoved: {
      upcasts: [
        ({ value, previous }: { value: string | null; previous: string }) => ({
          address: value ?? previous,
          previous,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A name of then in two parts beside the consent to use it; joined since, with that consent, into
// what is left of the parts, an empty name once both are gone.
const consentedNameBefore = registryOf({
  state: { initialState: {} },
  events: {
    nameGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          consent: personal(z.boolean()),
          first: personal(z.string()),
          last: personal(z.string()),
        }),
      evolve: same,
    },
  },
  commands: {
    giveName: command(
      "nameGiven",
      ["customerId", "consent", "first", "last"],
      ({ consent, first, last }) => ({ consent: consent === "yes", first, last }),
    ),
  },
  policies: {},
  processes: {},
});

const consentedNameAfter = registryOf({
  state: { initialState: {} },
  events: {
    nameGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ fullName: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    nameGiven: {
      upcasts: [
        ({
          consent,
          first,
          last,
        }: {
          consent: boolean | null;
          first: string | null;
          last: string | null;
        }) => ({ fullName: consent ? `${first ?? ""} ${last ?? ""}`.trim() : null }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// The same, a name in its place where the consent is not given.
const anonymousNameAfter = registryOf({
  state: { initialState: {} },
  events: {
    nameGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ fullName: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    nameGiven: {
      upcasts: [
        ({
          consent,
          first,
          last,
        }: {
          consent: boolean | null;
          first: string | null;
          last: string | null;
        }) => ({ fullName: consent ? `${first ?? ""} ${last ?? ""}`.trim() : "anonymous" }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A date of birth a consent guards then; only the year since, which the upcast, `careless` as it
// is, cannot make of a date it reads as `null`.
const bornBefore = registryOf({
  state: { initialState: {} },
  events: {
    birthGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ consent: personal(z.boolean()), dob: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    giveBirth: command("birthGiven", ["customerId", "consent", "dob"], ({ consent, dob }) => ({
      consent: consent === "yes",
      dob,
    })),
  },
  policies: {},
  processes: {},
});

const bornAfterOf = (careless: Careless) =>
  registryOf({
    state: { initialState: {} },
    events: {
      birthGiven: {
        payload: ({ z, personal }: EventPayloadArgs) =>
          z.object({ born: personal(z.string()).nullable() }),
        evolve: same,
      },
    },
    upcasts: {
      birthGiven: {
        upcasts: [
          ({ consent, dob }: { consent: boolean | null; dob: string }) => ({
            born: consent ? READS[careless](dob).slice(0, 4) : null,
          }),
        ],
      },
    },
    commands: {},
    policies: {},
    processes: {},
  });

// An address of then in two parts beside the consent to use it; one value since, with that
// consent, nested once or, `deep`, twice.
const consentedAddressBefore = registryOf({
  state: { initialState: {} },
  events: {
    addressGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          consent: personal(z.boolean()),
          street: personal(z.string()),
          city: personal(z.string()),
        }),
      evolve: same,
    },
  },
  commands: {
    giveAddress: command(
      "addressGiven",
      ["customerId", "consent", "street", "city"],
      ({ consent, street, city }) => ({ consent: consent === "yes", street, city }),
    ),
  },
  policies: {},
  processes: {},
});

const consentedAddressAfter = (deep: boolean) =>
  registryOf({
    state: { initialState: {} },
    events: {
      addressGiven: {
        payload: ({ z, personal }: EventPayloadArgs) => {
          const parts = z.object({ street: z.string().nullable(), city: z.string().nullable() });
          return z.object({
            address: personal(deep ? z.object({ home: parts }) : parts).nullable(),
          });
        },
        evolve: same,
      },
    },
    upcasts: {
      addressGiven: {
        upcasts: [
          ({
            consent,
            street,
            city,
          }: {
            consent: boolean | null;
            street: string | null;
            city: string | null;
          }) => ({
            address: consent ? (deep ? { home: { street, city } } : { street, city }) : null,
          }),
        ],
      },
    },
    commands: {},
    policies: {},
    processes: {},
  });

// A name of then beside the opt-in to greet by it, held in the clear; a greeting since, with that
// opt-in, which keeps its opening once the name is gone.
const greetedBefore = registryOf({
  state: { initialState: {} },
  events: {
    nameGiven: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ optIn: notPersonal(z.boolean()), name: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    giveName: command("nameGiven", ["customerId", "optIn", "name"], ({ optIn, name }) => ({
      optIn: optIn === "yes",
      name,
    })),
  },
  policies: {},
  processes: {},
});

const greetedAfter = registryOf({
  state: { initialState: {} },
  events: {
    nameGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ greeting: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    nameGiven: {
      upcasts: [
        ({ optIn, name }: { optIn: boolean | null; name: string | null }) => ({
          greeting: optIn ? `Hi ${name ?? ""}` : null,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// An address of then in two parts, joined since; the upcast, which checks the first part it reads,
// reads either part as `null`, but, counting them, not both.
const partedBefore = registryOf({
  state: { initialState: {} },
  events: {
    addressParted: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ first: personal(z.string()), second: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    partAddress: command(
      "addressParted",
      ["customerId", "first", "second"],
      ({ first, second }) => ({ first, second }),
    ),
  },
  policies: {},
  processes: {},
});

const partedAfter = registryOf({
  state: { initialState: {} },
  events: {
    addressParted: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ address: personal(z.string()), parts: notPersonal(z.number()) }),
      evolve: same,
    },
  },
  upcasts: {
    addressParted: {
      upcasts: [
        ({ first, second }: { first: string | null; second: string | null }) => ({
          address: first === null ? (second ?? "") : `${checkedString(first)}${second ?? ""}`,
          parts: first === null && second === null ? (null as unknown as string).length : 2,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A place of then held in the clear beside the consent to use it; the code of now reads it only
// with that consent, as it is or, `coded`, as the code of the city it names.
const placeGivenBefore = registryOf({
  state: { initialState: {} },
  events: {
    placeGiven: {
      payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
        z.object({ consent: personal(z.boolean()), value: notPersonal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    givePlace: command("placeGiven", ["customerId", "consent", "value"], ({ consent, value }) => ({
      consent: consent === "yes",
      value,
    })),
  },
  policies: {},
  processes: {},
});

const CITIES: Readonly<Record<string, string>> = { BIO: "Bilbao" };

const placeGivenAfter = (coded: boolean) =>
  registryOf({
    state: { initialState: {} },
    events: {
      placeGiven: {
        payload: ({ z, personal }: EventPayloadArgs) =>
          z.object({ address: personal(z.string()).nullable() }),
        evolve: same,
      },
    },
    upcasts: {
      placeGiven: {
        upcasts: [
          ({ consent, value }: { consent: boolean | null; value: string | null }) => ({
            address: consent ? (coded ? (CITIES[value ?? ""] ?? null) : value) : null,
          }),
        ],
      },
    },
    commands: {},
    policies: {},
    processes: {},
  });

// An address, the same in each code, and a contact of then held as one value, split since.
const settledBefore = registryOf({
  state: { initialState: {} },
  events: {
    addressSet: valued,
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ contact: personal(z.object({ address: z.string(), phone: z.string() })) }),
      evolve: same,
    },
  },
  commands: {
    setAddress: command("addressSet", ["customerId", "value"], ({ value }) => ({ value })),
    saveContact: command(
      "contactSaved",
      ["customerId", "address", "phone"],
      ({ address, phone }) => ({ contact: { address, phone } }),
    ),
  },
  policies: {},
  processes: {},
});

const settledAfter = registryOf({
  state: { initialState: {} },
  events: {
    addressSet: valued,
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).nullable(),
          phone: personal(z.string()).nullable(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactSaved: {
      upcasts: [
        ({ contact }: { contact: { address: string; phone: string } | null }) => ({
          address: contact?.address ?? null,
          phone: contact?.phone ?? null,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])(
  "a redaction beside code before it of an event stored in an older shape, on %s",
  (_name, storeOf) => {
    // What code before writes, read by it and by the code of now beside it.
    const writtenThen = async (
      store: Store,
      then: Registry,
      now: Registry,
      write: (app: BoundaApp<Registry>) => Promise<unknown>,
    ) => {
      const first = await start(store, then);
      await write(first.app);
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, then);
      const { app, adapter } = await start(store, now, { beside: older });
      const [stored] = await contactOf(adapter);
      return { older, app, adapter, stored };
    };
    const asked = (event: StoredEvent | undefined, type: string, fields: readonly string[]) => ({
      aggregateType: "customer",
      aggregateId: "c-1",
      type,
      id: event?.id,
      fields,
    });

    it("seals the stored field the value comes from, never one in the clear that holds the same value", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        profileBefore,
        profileAfter,
        (then) => send(then, "setProfile", { customerId: "c-1", nationality: "ES", market: "ES" }),
      );

      await app.redact("c-1", { events: [asked(stored, "ProfileSet", ["citizenship"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "nationality")).toBe(true);
      expect(kept?.payload).toMatchObject({ market: "ES" });
      expect(await redactedOf(adapter)).toEqual([
        [{ type: "ProfileSet", fields: ["nationality"] }],
      ]);
      const [now] = await contactData(app);
      expect(now?.data).toEqual({ citizenship: null });
      expect(now?.redacted).not.toContain("market");
      expect(await contactData(older.app)).toEqual([
        { type: "ProfileSet", data: { nationality: null }, redacted: ["nationality"] },
      ]);
    });

    it("seals the value alone, never the kind in the clear that tells where it goes", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(store, notedBefore, trimmedAfter, (then) =>
        send(then, "noteContact", { customerId: "c-1", value: " Bilbao ", kind: "home" }),
      );

      await app.redact("c-1", { events: [asked(stored, "ContactNoted", ["address"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "value")).toBe(true);
      expect(kept?.payload).toMatchObject({ kind: "home" });
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ address: null }]);
    });

    it("seals the value a consent guards, never the consent", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        consentedBefore,
        consentedAfter,
        (then) =>
          send(then, "giveEmail", { customerId: "c-1", consent: "yes", email: "ann@example.com" }),
      );

      await app.redact("c-1", { events: [asked(stored, "EmailGiven", ["email"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "email")).toBe(true);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([[{ type: "EmailGiven", fields: ["email"] }]]);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ email: null }]);
      expect(await contactData(older.app)).toEqual([
        { type: "EmailGiven", data: { consent: true, email: null }, redacted: ["email"] },
      ]);
    });

    it("seals every value a field is made of, though the null of each alone empties it", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        namedBefore,
        namedAfter,
        (then) =>
          send(then, "nameCustomer", { customerId: "c-1", firstName: "Ann", lastName: "Smith" }),
      );

      await app.redact("c-1", { events: [asked(stored, "CustomerNamed", ["fullName"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "firstName")).toBe(true);
      expect(redactedIn(kept, "lastName")).toBe(true);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ fullName: null }]);
      expect(await contactData(older.app)).toEqual([
        {
          type: "CustomerNamed",
          data: { firstName: null, lastName: null },
          redacted: ["firstName", "lastName"],
        },
      ]);
    });

    it("seals a value held in the clear that nothing marked then, never the kind that tells where it goes", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(
        store,
        notedInTheClear,
        notedMarked,
        (then) => send(then, "noteContact", { customerId: "c-1", value: " Bilbao ", kind: "home" }),
      );

      await app.redact("c-1", { events: [asked(stored, "ContactNoted", ["address"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "value")).toBe(true);
      expect(kept?.payload).toMatchObject({ kind: "home" });
      expect(await redactedOf(adapter)).toEqual([[{ type: "ContactNoted", fields: ["value"] }]]);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ address: null }]);
    });

    it("refuses a field whose stored source feeds another field of the current shape, and seals it asked with both", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(store, nestedBefore, nestedAfter, (then) =>
        send(then, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" }),
      );

      await expect(
        app.redact("c-1", { events: [asked(stored, "ContactSaved", ["address"])] } as never),
      ).rejects.toThrow(
        `redact cannot reach the event ${stored?.id}: redacting "address" would also change "phone"`,
      );
      expect(redactedIn((await contactOf(adapter))[0], "contact")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([]);
      expect(await ledgerOf(store)).toEqual([]);
      expect(await contactData(app)).toEqual([
        { type: "ContactSaved", data: { address: "Bilbao", phone: "600" }, redacted: [] },
      ]);

      await app.redact("c-1", {
        events: [asked(stored, "ContactSaved", ["address", "phone"])],
      } as never);

      expect(redactedIn((await contactOf(adapter))[0], "contact")).toBe(true);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([
        { address: null, phone: null },
      ]);
    });

    it("seals the email a consent guards, never the consent, where the upcast normalises the email", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        consentedBefore,
        normalisedAfter,
        (then) =>
          send(then, "giveEmail", {
            customerId: "c-1",
            consent: "yes",
            email: " Ann@Example.com ",
          }),
      );

      await app.redact("c-1", { events: [asked(stored, "EmailGiven", ["email"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "email")).toBe(true);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([[{ type: "EmailGiven", fields: ["email"] }]]);
      expect(await contactData(older.app)).toEqual([
        { type: "EmailGiven", data: { consent: true, email: null }, redacted: ["email"] },
      ]);
    });

    it("seals the value a consent sealed beside it guards, held in the clear, never the consent", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        placeGivenBefore,
        placeGivenAfter(false),
        (then) => send(then, "givePlace", { customerId: "c-1", consent: "yes", value: "Bilbao" }),
      );

      await app.redact("c-1", { events: [asked(stored, "PlaceGiven", ["address"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "value")).toBe(true);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(JSON.stringify(kept?.payload)).not.toContain("Bilbao");
      expect(await redactedOf(adapter)).toEqual([[{ type: "PlaceGiven", fields: ["value"] }]]);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ address: null }]);
      expect(await contactData(older.app)).toEqual([
        { type: "PlaceGiven", data: { consent: true, value: null }, redacted: ["value"] },
      ]);
    });

    it("refuses a field made of a code it holds in the clear and the consent that guards it, either of which may only guard what the other gives", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        placeGivenBefore,
        placeGivenAfter(true),
        (then) => send(then, "givePlace", { customerId: "c-1", consent: "yes", value: "BIO" }),
      );

      await expect(
        app.redact("c-1", { events: [asked(stored, "PlaceGiven", ["address"])] } as never),
      ).rejects.toThrow(
        `redact cannot reach the event ${stored?.id}: it cannot tell which of the fields "address" comes from holds its value`,
      );
      expect((await contactOf(adapter))[0]?.payload).toEqual(stored?.payload);
      expect(await redactedOf(adapter)).toEqual([]);
      expect(await ledgerOf(store)).toEqual([]);

      expect(await app.applyAgain([intended([asked(stored, "PlaceGiven", ["address"])])])).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "reconciled" }),
      ]);
      expect((await contactOf(adapter))[0]?.payload).toEqual(stored?.payload);
      await older.stop();
      const alone = await start(store, placeGivenAfter(true));
      expect(redactedIn((await contactOf(alone.adapter))[0], "address")).toBe(true);
    });

    it("seals the name a full name is joined from, never the title beside it in the clear, kept since or not", async () => {
      for (const keeps of [true, false]) {
        const store = storeOf();
        const { older, app, adapter, stored } = await writtenThen(
          store,
          titledBefore,
          titledAfter(keeps),
          (then) => send(then, "nameCustomer", { customerId: "c-1", title: "Dr", name: "Ann" }),
        );

        await app.redact("c-1", {
          events: [asked(stored, "CustomerNamed", ["fullName"])],
        } as never);

        const [kept] = await contactOf(adapter);
        expect(redactedIn(kept, "name")).toBe(true);
        expect(kept?.payload).toMatchObject({ title: "Dr" });
        expect(await redactedOf(adapter)).toEqual([[{ type: "CustomerNamed", fields: ["name"] }]]);
        expect(await contactData(older.app)).toEqual([
          { type: "CustomerNamed", data: { name: null }, redacted: ["name"] },
        ]);
      }
    });

    it("seals the value alone where the field falls back to one in the clear the current shape keeps as a field of its own", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(store, movedBefore, movedAfter, (then) =>
        send(then, "moveCustomer", { customerId: "c-1", value: "Bilbao", previous: "Getxo" }),
      );

      await app.redact("c-1", { events: [asked(stored, "CustomerMoved", ["address"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "value")).toBe(true);
      expect(kept?.payload).toMatchObject({ previous: "Getxo" });
      expect(await redactedOf(adapter)).toEqual([[{ type: "CustomerMoved", fields: ["value"] }]]);
    });

    it("seals the parts a name is joined from, never the consent that guards what is left of them", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        consentedNameBefore,
        consentedNameAfter,
        (then) =>
          send(then, "giveName", { customerId: "c-1", consent: "yes", first: "Ann", last: "Lee" }),
      );

      await app.redact("c-1", { events: [asked(stored, "NameGiven", ["fullName"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "first")).toBe(true);
      expect(redactedIn(kept, "last")).toBe(true);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([
        [{ type: "NameGiven", fields: ["first", "last"] }],
      ]);
      // Null, as the field is once the walk writes it in its current shape, sealed for good.
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ fullName: null }]);
      expect(await contactData(older.app)).toEqual([
        {
          type: "NameGiven",
          data: { consent: true, first: null, last: null },
          redacted: ["first", "last"],
        },
      ]);
    });

    it("seals the parts a name is joined from, never the consent that sends it to another name", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        consentedNameBefore,
        anonymousNameAfter,
        (then) =>
          send(then, "giveName", { customerId: "c-1", consent: "yes", first: "Ann", last: "Lee" }),
      );

      await app.redact("c-1", { events: [asked(stored, "NameGiven", ["fullName"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "first")).toBe(true);
      expect(redactedIn(kept, "last")).toBe(true);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([
        [{ type: "NameGiven", fields: ["first", "last"] }],
      ]);
      expect(await contactData(older.app)).toEqual([
        {
          type: "NameGiven",
          data: { consent: true, first: null, last: null },
          redacted: ["first", "last"],
        },
      ]);
    });

    it("refuses to start beside it an upcast it can tell cannot read null, naming the type, the upcast and the field", async () => {
      const cases = [
        {
          earlier: before,
          later: shouting("unchecked"),
          write: (then: BoundaApp<Registry>) =>
            send(then, "setAddress", { customerId: "c-1", value: "Bilbao" }),
          problem:
            'customer.ContactSet: its upcaster from version 1 throws when "value" is null in an event stored in version 1 as AddressSet',
        },
        {
          earlier: bornBefore,
          later: bornAfterOf("unchecked"),
          write: (then: BoundaApp<Registry>) =>
            send(then, "giveBirth", { customerId: "c-1", consent: "yes", dob: "1990-05-01" }),
          problem:
            'customer.BirthGiven: its upcaster from version 1 throws when "dob" is null in an event stored in version 1',
        },
      ];
      for (const { earlier, later, write, problem } of cases) {
        await expect(writtenThen(storeOf(), earlier, later, write)).rejects.toThrow(
          `Make these read null:\n- ${problem}`,
        );
      }
    });

    it("refuses a year made of a date its upcast cannot read as null, though the consent that guards it reads so", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(
        store,
        bornBefore,
        bornAfterOf("checked"),
        (then) => send(then, "giveBirth", { customerId: "c-1", consent: "yes", dob: "1990-05-01" }),
      );

      await expect(
        app.redact("c-1", { events: [asked(stored, "BirthGiven", ["born"])] } as never),
      ).rejects.toThrow(
        `redact cannot reach the event ${stored?.id}: its upcasts cannot read "born" once what it comes from is gone`,
      );
      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "consent")).toBe(false);
      expect(redactedIn(kept, "dob")).toBe(false);
      expect(await redactedOf(adapter)).toEqual([]);
      expect(await ledgerOf(store)).toEqual([]);
    });

    it("seals the parts an address nests, once or twice deep, never the consent that guards them", async () => {
      for (const deep of [false, true]) {
        const store = storeOf();
        const { older, app, adapter, stored } = await writtenThen(
          store,
          consentedAddressBefore,
          consentedAddressAfter(deep),
          (then) =>
            send(then, "giveAddress", {
              customerId: "c-1",
              consent: "yes",
              street: "Gran Vía",
              city: "Bilbao",
            }),
        );

        await app.redact("c-1", {
          events: [asked(stored, "AddressGiven", ["address"])],
        } as never);

        const [kept] = await contactOf(adapter);
        expect(redactedIn(kept, "street")).toBe(true);
        expect(redactedIn(kept, "city")).toBe(true);
        expect(redactedIn(kept, "consent")).toBe(false);
        expect(await redactedOf(adapter)).toEqual([
          [{ type: "AddressGiven", fields: ["street", "city"] }],
        ]);
        expect((await contactData(app)).map(({ data }) => data)).toEqual([{ address: null }]);
        expect(await contactData(older.app)).toEqual([
          {
            type: "AddressGiven",
            data: { consent: true, street: null, city: null },
            redacted: ["street", "city"],
          },
        ]);
      }
    });

    it("seals the name a greeting is made of, never the opt-in in the clear that guards what is left of it", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(
        store,
        greetedBefore,
        greetedAfter,
        (then) => send(then, "giveName", { customerId: "c-1", optIn: "yes", name: "Ann" }),
      );

      await app.redact("c-1", { events: [asked(stored, "NameGiven", ["greeting"])] } as never);

      const [kept] = await contactOf(adapter);
      expect(redactedIn(kept, "name")).toBe(true);
      expect(kept?.payload).toMatchObject({ optIn: true });
      expect(await redactedOf(adapter)).toEqual([[{ type: "NameGiven", fields: ["name"] }]]);
      expect((await contactData(app)).map(({ data }) => data)).toEqual([{ greeting: null }]);
    });

    it("names what it sealed in the stored shape both as stored, for code before it, and as the current shape names it", async () => {
      const store = storeOf();
      const { app, adapter, stored } = await writtenThen(
        store,
        greetedBefore,
        greetedAfter,
        (then) => send(then, "giveName", { customerId: "c-1", optIn: "yes", name: "Ann" }),
      );

      await app.redact("c-1", { events: [asked(stored, "NameGiven", ["greeting"])] } as never);

      const storage = await adapter.createStorage();
      const redactions = (await storage.eventStore.readAll({ afterPosition: 0, limit: 100 }))
        .filter(({ type }) => type === "PersonalDataRedacted")
        .map(({ payload }) => (payload as PersonalDataRedactedPayload).events);
      expect(redactions).toEqual([
        [
          expect.objectContaining({
            type: "NameGiven",
            fields: ["name"],
            schemaVersion: 1,
            current: { schemaVersion: 2, fields: ["greeting"] },
          }),
        ],
      ]);
    });

    it("applies nothing of an entry naming a field as the stored shape holds it, which its upcast cannot read as null, while code before it runs, and all of it once that code stops, sealing the field of the current shape it gives", async () => {
      const store = storeOf();
      const first = await start(store, before);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, before);
      const { app, adapter } = await start(store, shouting("checked"), { beside: older });
      const [addressSet, phoneSet] = await contactOf(adapter);
      // As code before it recorded it, naming the fields as that code names them.
      const targets = [
        asked(addressSet, "AddressSet", ["value"]),
        asked(phoneSet, "PhoneSet", ["value"]),
      ];

      expect(await app.applyAgain([intended(targets)])).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "reconciled" }),
      ]);
      expect(await redactedOf(adapter)).toEqual([]);
      await older.stop();
      const later = await start(store, shouting("checked"));

      expect(await redactedOf(later.adapter)).toEqual([
        [
          { type: "AddressSet", fields: ["address"] },
          { type: "PhoneSet", fields: ["value"] },
        ],
      ]);
      expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
        { address: null },
        { phone: null },
      ]);
      await later.stop();
      const registry = shouting("checked");
      const config: Config = {
        storage: store.open(),
        runtime: {
          personalData: {
            ...store.personalData,
            forgetLedger: { store: store.ledger, keepFor: "30d" },
          },
        },
      };
      const now = new Date(START.getTime() + 40 * 24 * 60 * 60_000);
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now }),
      ).toMatchObject({ unapplied: false });
      expect((await listStrandedForgetLedgerEntries({ config, registry, now })).entries).toEqual(
        [],
      );
    });

    it("refuses to freeze the tenant while a redaction waits for code before it to stop, freezing nothing, and freezes it with the redaction applied once that code has stopped", async () => {
      const store = storeOf();
      const { older, app, adapter, stored } = await writtenThen(
        store,
        nestedBefore,
        nestedAfter,
        (then) => send(then, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" }),
      );
      await (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        intended([asked(stored, "ContactSaved", ["address"])]),
      ]);

      await expect(app.freezeTenant(DEFAULT_TENANT)).rejects.toMatchObject({
        name: "ValidationError",
        message:
          "The forget ledger holds a redaction, by-hand, that waits to apply to an event stored in an older shape, while an instance of the previous code runs or until the backfill writes the event in its current shape: the tenant is not frozen without it, so freeze it again once the deploy has finished",
        issues: [{ path: [], message: "Expected no redaction waiting to apply" }],
      });
      // The ledger takes entries again, as the database takes every write.
      const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
      expect(await ledger.fence.read()).toEqual({ state: "open" });
      expect((await app.status()).frozenTenant).toBeNull();
      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });
      await app.forget("c-2");
      expect((await ledgerOf(store)).map(({ personId }) => personId)).toContain("c-2");
      expect(redactedIn((await contactOf(adapter))[0], "contact")).toBe(false);

      await older.stop();
      const later = await start(store, nestedAfter);
      const { frozenAt } = await later.app.freezeTenant(DEFAULT_TENANT);
      expect((await later.app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
      expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
        { address: null, phone: "600" },
      ]);
    });

    it("applies nothing of a redaction the reconciliation cannot apply whole, and all of it once code before it stops", async () => {
      const store = storeOf();
      const first = await start(store, nestedBefore);
      await send(first.app, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" });
      await send(first.app, "saveContact", { customerId: "c-1", address: "Getxo", phone: "700" });
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, nestedBefore);
      const { adapter } = await start(store, nestedAfter, { beside: older });
      const [whole, part] = await contactOf(adapter);
      // The second, by another person, lands after it.
      await (await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append([
        intended([
          asked(whole, "ContactSaved", ["address", "phone"]),
          asked(part, "ContactSaved", ["address"]),
        ]),
        {
          ...intended([{ ...asked(part, "ContactSaved", ["address"]), aggregateId: "c-2" }]),
          personId: "c-2",
          eventId: "by-hand-later",
        },
      ]);

      const beside = await start(store, nestedAfter, { beside: older });

      expect(await redactedOf(beside.adapter)).toEqual([]);
      expect(
        (await contactOf(beside.adapter)).map((event) => redactedIn(event, "contact")),
      ).toEqual([false, false]);
      await older.stop();
      const later = await start(store, nestedAfter);
      expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
        { address: null, phone: null },
        { address: null, phone: "700" },
      ]);
    });

    it("leaves to the reconciliation a redaction applied again by hand that it cannot apply whole, which applies it once code before it stops", async () => {
      const cases = [
        // The address comes from a stored field that gives the phone too.
        {
          earlier: nestedBefore,
          later: nestedAfter,
          type: "ContactSaved",
          write: (then: BoundaApp<Registry>) =>
            send(then, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" }),
        },
        // From two the upcast cannot read as `null` together.
        {
          earlier: partedBefore,
          later: partedAfter,
          type: "AddressParted",
          write: (then: BoundaApp<Registry>) =>
            send(then, "partAddress", { customerId: "c-1", first: "Bil", second: "bao" }),
        },
      ];
      for (const { earlier, later, type, write } of cases) {
        const store = storeOf();
        const { older, app, adapter, stored } = await writtenThen(store, earlier, later, write);

        expect(await app.applyAgain([intended([asked(stored, type, ["address"])])])).toEqual([
          expect.objectContaining({ kind: "redaction", outcome: "reconciled" }),
        ]);

        // Named by the entry it applies, under whose id the database will hold it.
        await expect(app.freezeTenant(DEFAULT_TENANT)).rejects.toThrow(
          "The forget ledger holds a redaction, by-hand, that waits",
        );
        expect(await redactedOf(adapter)).toEqual([]);
        expect((await contactOf(adapter))[0]?.payload).toEqual(stored?.payload);
        await older.stop();
        const alone = await start(store, later);
        expect(redactedIn((await contactOf(alone.adapter))[0], "address")).toBe(true);
      }
    });

    it("settles what code before it wrote after a redaction, through a stored field that gives more, once that code stops", async () => {
      const store = storeOf();
      const older = await start(store, settledBefore);
      const now = await start(store, settledAfter, { beside: older });
      await send(older.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      const [address] = await contactOf(now.adapter);
      await now.app.redact("c-1", { events: [asked(address, "AddressSet", ["value"])] } as never);
      await send(older.app, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" });
      await send(older.app, "setAddress", { customerId: "c-1", value: "Bilbao" });

      await now.app.runUntilIdle();

      const [, contact, again] = await contactOf(now.adapter);
      expect(redactedIn(contact, "contact")).toBe(false);
      expect(redactedIn(again, "value")).toBe(false);
      await older.stop();
      await now.stop();
      const later = await start(store, settledAfter);
      await later.app.runUntilIdle();
      expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
        { value: null },
        { address: null, phone: "600" },
        { value: null },
      ]);
    });

    it("applies again by hand a redaction of the fields a personal object sealed for the person gives", async () => {
      const store = storeOf();
      const first = await start(store, nestedBefore);
      await send(first.app, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" });
      await first.app.runUntilIdle();
      await first.stop();
      const { app, adapter } = await start(store, nestedAfter);
      const [stored] = await contactOf(adapter);

      expect(
        await app.applyAgain([intended([asked(stored, "ContactSaved", ["address", "phone"])])]),
      ).toEqual([expect.objectContaining({ kind: "redaction", outcome: "applied" })]);

      expect((await contactData(app)).map(({ data }) => data)).toEqual([
        { address: null, phone: null },
      ]);
    });
  },
);

// An email of then, marked; what is made of it since is marked nowhere, so the backfill never
// writes the event in its current shape. A phone stays marked.
const emailedBefore = registryOf({
  state: { initialState: {} },
  events: {
    emailGiven: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    giveEmail: command("emailGiven", ["customerId", "email"], ({ email }) => ({ email })),
  },
  policies: {},
  processes: {},
});

const unmarkedAfter = (upcast: (payload: { email: string }) => object) =>
  registryOf({
    state: { initialState: {} },
    events: {
      emailGiven: {
        payload: ({ z, notPersonal }: EventPayloadArgs) =>
          z.object({
            domain: notPersonal(z.string()).nullable(),
            contact: notPersonal(z.string()).nullable().optional(),
          }),
        evolve: same,
      },
      phoneSet: valued,
    },
    upcasts: { emailGiven: { upcasts: [upcast] } },
    commands: {},
    policies: {},
    processes: {},
  });

const BLOCKED =
  "a redaction the forget ledger holds names a target this code can never apply, as the error says, and applies every other one; it is read again on every reconciliation, and the prune keeps it while that target's event holds the person's data";

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])(
  "a redaction this code can never apply whole to an event stored in an older shape, on %s",
  (_name, storeOf) => {
    const cases = [
      // As the code of then recorded it, naming the field as it names it.
      {
        upcast: ({ email }: { email: string }) => ({
          domain: checkedString(email).split("@")[1] ?? null,
        }),
        fields: ["email"],
        why: 'its upcasts cannot read "email" once what it comes from is gone',
      },
      // As code that marked the contact recorded it.
      {
        upcast: ({ email }: { email: string | null }) => ({
          contact: email,
          domain: email?.split("@")[1] ?? null,
        }),
        fields: ["contact"],
        why: 'redacting "contact" would also change "domain"',
      },
    ];

    it("applies nothing of it, warns of it on every reconciliation, counts it blocked in the status, keeps it in the prune, and holds no freeze", async () => {
      for (const { upcast, fields, why } of cases) {
        const store = storeOf();
        const first = await start(store, emailedBefore);
        await send(first.app, "giveEmail", { customerId: "c-1", email: "ann@example.com" });
        await first.app.runUntilIdle();
        await first.stop();
        const [stored] = await contactOf(first.adapter);
        const target = {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "EmailGiven",
          id: stored?.id,
          fields,
        };
        const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
        await ledger.append([intended([target])]);
        // Another entry landed after it: each reconciliation reads it again all the same.
        await ledger.append([
          {
            personId: "c-2",
            categories: null,
            eventId: "later",
            forgottenAt: START.toISOString(),
            reason: "requested",
          },
        ]);
        const recording = createRecordingLogger("omit");
        const registry = unmarkedAfter(upcast);
        const { app, adapter } = await start(store, registry, { logger: recording.logger });
        await app.runUntilIdle();

        const [kept] = await contactOf(adapter);
        expect(kept).toMatchObject({ metadata: { schemaVersion: 1 } });
        expect(isSealed((kept?.payload as Record<string, unknown> | undefined)?.email)).toBe(true);
        expect(redactedIn(kept, "email")).toBe(false);
        expect(await redactedOf(adapter)).toEqual([]);
        const warned = {
          level: "warn",
          message: BLOCKED,
          fields: expect.objectContaining({
            personId: "c-1",
            eventId: "by-hand",
            errorName: "ValidationError",
            errorMessage: `redact cannot reach the event ${stored?.id}: ${why}`,
          }),
        };
        expect(recording.entries).toContainEqual(warned);
        expect((await app.status()).forgetLedger).toMatchObject({
          reconciled: true,
          waiting: 0,
          blocked: 1,
        });
        const config: Config = {
          storage: store.open(),
          runtime: {
            personalData: {
              ...store.personalData,
              forgetLedger: { store: store.ledger, keepFor: "30d" },
            },
          },
        };
        const now = new Date(START.getTime() + 40 * 24 * 60 * 60_000);
        expect(
          await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now }),
        ).toMatchObject({ unapplied: true });
        expect((await ledgerOf(store)).map(({ redaction }) => redaction?.events)).toContainEqual([
          target,
        ]);

        const { frozenAt } = await app.freezeTenant(DEFAULT_TENANT);
        expect((await app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
        expect(
          recording.entries.filter((entry) => entry.level === "warn" && entry.message === BLOCKED),
          // At the start twice, as the later entry tells a restore, and before the freeze.
        ).toHaveLength(3);
      }
    });
  },
);

// The domain of the email, marked since, so the event is written in its current shape once no code
// before it runs; the upcast, which checks the email it reads, cannot read it as `null`.
const markedAfter = registryOf({
  state: { initialState: {} },
  events: {
    emailGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ domain: personal(z.string()).nullable() }),
      evolve: same,
    },
  },
  upcasts: {
    emailGiven: {
      upcasts: [
        ({ email }: { email: string }) => ({ domain: checkedString(email).split("@")[1] ?? null }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])(
  "a redaction naming, by the schema version of the stored shape, a field its upcast cannot read as null, beside code before it, on %s",
  (_name, storeOf) => {
    it("waits for that code to stop where this code maps the field onto the current shape, rather than taking it for one no code can ever apply", async () => {
      const store = storeOf();
      const first = await start(store, emailedBefore);
      await send(first.app, "giveEmail", { customerId: "c-1", email: "ann@example.com" });
      await first.app.runUntilIdle();
      await first.stop();
      const [stored] = await contactOf(first.adapter);
      const older = await start(store, emailedBefore);
      const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
      await ledger.append([
        intended([
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "EmailGiven",
            id: stored?.id,
            fields: ["email"],
            schemaVersion: 1,
          },
        ]),
      ]);
      const { app } = await start(store, markedAfter, { beside: older });

      expect((await app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });
    });
  },
);

describe("what code before a change of shape writes after a redaction, settled by its scrub", () => {
  // The fields each redaction the forget ledger holds names, event by event.
  const redactedFields = async (store: Store) =>
    (await ledgerOf(store)).flatMap(({ redaction }) =>
      redaction === undefined ? [] : [redaction.events.map(({ fields }) => fields)],
    );

  it("names a value written again by the field of the current shape it reaches, through every upcast between", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const older = await start(store, before);
    const { app, adapter } = await start(store, movedTwice, { beside: older });
    const [stored] = await contactOf(adapter);
    await app.redact("c-1", { events: [address(stored)] } as never);
    await send(older.app, "setAddress", { customerId: "c-1", value: "Bilbao" });

    await app.runUntilIdle();

    expect(await redactedFields(store)).toEqual([[["address"]], [["address"]]]);
  });

  it("reads what it holds in the clear to place it", async () => {
    const store = inMemory();
    const first = await start(store, notedBefore);
    await send(first.app, "noteContact", { customerId: "c-1", value: "Bilbao", kind: "home" });
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, notedBefore);
    const { app, adapter } = await start(store, notedAfter, { beside: older });
    const [stored] = await contactOf(adapter);
    const noted = (event: StoredEvent | undefined) => ({
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "ContactNoted",
      id: event?.id,
      fields: ["address"],
    });
    await app.redact("c-1", { events: [noted(stored)] } as never);
    await send(older.app, "noteContact", { customerId: "c-1", value: "Bilbao", kind: "home" });

    await app.runUntilIdle();

    expect(await redactedFields(store)).toEqual([[["address"]], [["address"]]]);
  });
});

describe("a redaction applied again by hand naming a marked field the event lacks", () => {
  it("seals the fields it holds, and adds none", async () => {
    const store = inMemory();
    const { app, adapter } = await start(store, after);
    await send(app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    const [stored] = await contactOf(adapter);

    expect(
      await app.applyAgain([intended([{ ...address(stored), fields: ["address", "phone"] }])]),
    ).toEqual([expect.objectContaining({ kind: "redaction", outcome: "applied" })]);

    const [redacted] = await contactOf(adapter);
    expect(Object.keys(redacted?.payload as object)).toEqual(["address"]);
    expect(redactedIn(redacted, "address")).toBe(true);
  });
});

describe("a redaction applied again by hand naming, as an earlier shape held them, a field that shape lacks", () => {
  it("writes the event in its current shape, sealing the field the others give there, and adds none", async () => {
    const store = inMemory();
    await writtenBefore(store);
    const { app, adapter } = await start(store, after);
    const [stored] = await contactOf(adapter);
    expect(stored).toMatchObject({ metadata: { schemaVersion: 1 } });

    expect(
      await app.applyAgain([
        intended([{ ...address(stored), fields: ["value", "phone"], schemaVersion: 1 }]),
      ]),
    ).toEqual([expect.objectContaining({ kind: "redaction", outcome: "applied" })]);

    const [redacted] = await contactOf(adapter);
    expect(redacted).toMatchObject({ type: "AddressSet", metadata: { schemaVersion: 2 } });
    expect(Object.keys(redacted?.payload as object).sort()).toEqual(["address", "floors"]);
    expect(redactedIn(redacted, "address")).toBe(true);
  });
});

// A contact of then held as one personal value beside an email, split since into its address and
// its phone.
const nestedMailBefore = registryOf({
  state: { initialState: {} },
  events: {
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          contact: personal(z.object({ address: z.string(), phone: z.string() })),
          email: personal(z.string()),
        }),
      evolve: same,
    },
  },
  commands: {
    saveContact: command(
      "contactSaved",
      ["customerId", "address", "phone", "email"],
      ({ address, phone, email }) => ({ contact: { address, phone }, email }),
    ),
  },
  policies: {},
  processes: {},
});

const nestedMailAfter = registryOf({
  state: { initialState: {} },
  events: {
    contactSaved: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({
          address: personal(z.string()).nullable(),
          phone: personal(z.string()).nullable(),
          email: personal(z.string()).nullable(),
        }),
      evolve: same,
    },
  },
  upcasts: {
    contactSaved: {
      upcasts: [
        ({
          contact,
          email,
        }: {
          contact: { address: string; phone: string } | null;
          email: string | null;
        }) => ({ address: contact?.address ?? null, phone: contact?.phone ?? null, email }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

const targetOf = (
  event: StoredEvent | undefined,
  type: string,
  fields: readonly string[],
  schemaVersion?: number,
) => ({
  aggregateType: "customer",
  aggregateId: "c-1",
  type,
  id: event?.id,
  fields,
  ...(schemaVersion === undefined ? {} : { schemaVersion }),
});

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("a redaction code of now recorded, which code before it reconciles, on %s", (_name, storeOf) => {
  it("applies none of what the settling of a redaction left while code before it reconciles it, and all of it once that code stops", async () => {
    const store = storeOf();
    const older = await start(store, settledBefore);
    const now = await start(store, settledAfter, { beside: older });
    await send(older.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    const [address] = await contactOf(now.adapter);
    await now.app.redact("c-1", { events: [targetOf(address, "AddressSet", ["value"])] } as never);
    await send(older.app, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" });
    await send(older.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
    await now.app.runUntilIdle();
    expect((await ledgerOf(store)).at(-1)?.redaction?.events).toEqual([
      expect.objectContaining({ type: "ContactSaved", fields: ["address"], schemaVersion: 2 }),
      expect.objectContaining({ type: "AddressSet", fields: ["value"], schemaVersion: 1 }),
    ]);

    // Code before, as its periodic round reads the ledger past the grace.
    const olderAgain = await start(store, settledBefore);

    expect(await redactedOf(olderAgain.adapter)).toEqual([
      [{ type: "AddressSet", fields: ["value"] }],
    ]);
    expect((await olderAgain.app.status()).forgetLedger).toMatchObject({ waiting: 1 });
    for (const instance of [olderAgain, older, now]) await instance.stop();
    const later = await start(store, settledAfter);
    await later.app.runUntilIdle();
    expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
      { value: null },
      { address: null, phone: "600" },
      { value: null },
    ]);
  });

  it("leaves where it stands an entry that waits for code of now, though another lands after it, so no prune removes it before code of now applies it", async () => {
    const store = storeOf();
    const first = await start(store, nestedBefore);
    await send(first.app, "saveContact", { customerId: "c-1", address: "Bilbao", phone: "600" });
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, nestedBefore);
    const now = await start(store, nestedAfter, { beside: older });
    const [stored] = await contactOf(now.adapter);
    const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    // As code of now records it, in the schema version of its type now.
    await ledger.append([intended([targetOf(stored, "ContactSaved", ["address"], 2)])]);
    await ledger.append([
      {
        personId: "c-2",
        categories: null,
        eventId: "later",
        forgottenAt: START.toISOString(),
        reason: "requested",
      },
    ]);
    const beside = await start(store, nestedAfter, { beside: older });
    expect((await beside.app.status()).forgetLedger).toMatchObject({ waiting: 1 });

    // Code before, as its periodic round or its start reads the ledger.
    const olderAgain = await start(store, nestedBefore, { beside: older });

    expect((await olderAgain.app.status()).forgetLedger).toMatchObject({ waiting: 1 });
    expect(await redactedOf(olderAgain.adapter)).toEqual([]);
    const refused = await olderAgain.app.freezeTenant(DEFAULT_TENANT).catch((error) => error);
    expect(refused).toBeInstanceOf(SchemaAheadError);
    expect(refused).toMatchObject({ redaction: "by-hand", schemaVersion: 2, known: 1 });
    expect((refused as Error).message).toBe(
      `The redaction by-hand names the fields of event ${stored?.id} (customer.ContactSaved of customer:c-1, position 1) in schema version 2 of newer code, and this code reads customer.ContactSaved up to schema version 1. Deploy that code on every instance; roll forward, never back`,
    );
    for (const instance of [olderAgain, beside, now, older]) await instance.stop();
    const config: Config = {
      storage: store.open(),
      runtime: {
        personalData: {
          ...store.personalData,
          forgetLedger: { store: store.ledger, keepFor: "30d" },
        },
      },
    };
    const at = new Date(START.getTime() + 40 * 24 * 60 * 60_000);
    // Code before keeps it too, as `bounda forget-ledger prune` runs it while the deploy goes on.
    for (const registry of [nestedBefore, nestedAfter]) {
      expect(
        await pruneTenantForgetLedger({ logger: silentLogger, registry, config, now: at }),
      ).toMatchObject({ unapplied: true });
    }
    expect((await ledgerOf(store)).map(({ eventId }) => eventId)).toContain("by-hand");
    const later = await start(store, nestedAfter);
    await later.app.runUntilIdle();
    expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
      { address: null, phone: "600" },
    ]);
  });
});

describe("a redaction code of now recorded, restored from a copy that code before it starts on first", () => {
  it("is applied by none of it there, and whole by code of now", async () => {
    const store = onFile();
    const first = await start(store, nestedMailBefore);
    await send(first.app, "saveContact", {
      customerId: "c-1",
      address: "Bilbao",
      phone: "600",
      email: "ann@example.com",
    });
    await first.app.runUntilIdle();
    await first.stop();
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const walking = await start(store, nestedMailAfter);
    await walking.app.runUntilIdle();
    const [walked] = await contactOf(walking.adapter);
    expect(walked).toMatchObject({ metadata: { schemaVersion: 2 } });
    await walking.app.redact("c-1", {
      events: [targetOf(walked, "ContactSaved", ["address", "email"])],
    } as never);
    await walking.stop();

    const older = await start(backup, nestedMailBefore);

    expect(await redactedOf(older.adapter)).toEqual([]);
    await older.stop();
    const later = await start(backup, nestedMailAfter);
    await later.app.runUntilIdle();
    expect((await contactData(later.app)).map(({ data }) => data)).toEqual([
      { address: null, phone: "600", email: null },
    ]);
  });
});

describe("a redaction recorded before a rename that gives the name of a field to another", () => {
  const people = (person: object) =>
    stamped({ aggregates: { person }, readModels: {} } as unknown as Registry);
  const named = async (store: Store) => {
    const first = await start(store, people(personBefore));
    await send(first.app, "namePerson", { personId: "c-1", name: "Ana Pérez", alias: "Ani" });
    await first.app.runUntilIdle();
    await first.stop();
  };
  const peopleOf = async (adapter: Adapter) =>
    (
      await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 })
    ).filter(({ aggregateType }) => aggregateType === "person");
  const namesOf = async (app: BoundaApp<Registry>) =>
    (await app.exportPersonalData("c-1")).events
      .filter(({ aggregateType }) => aggregateType === "person")
      .map(({ data }) => data);
  const nameOf = (event: StoredEvent | undefined, schemaVersion?: number) => ({
    ...targetOf(event, "PersonNamed", ["name"], schemaVersion),
    aggregateType: "person",
  });

  it("seals, restored from a copy taken before it, the field named so then, written in the current shape", async () => {
    const store = onFile();
    await named(store);
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const older = await start(store, people(personBefore));
    const [stored] = await peopleOf(older.adapter);
    await older.app.redact("c-1", { events: [nameOf(stored)] } as never);
    await older.stop();

    const { app, adapter } = await start(backup, people(personAfter));

    expect(await namesOf(app)).toEqual([{ fullName: null, name: "Ani" }]);
    expect(await peopleOf(adapter)).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ schemaVersion: 2 }) }),
    ]);
  });

  // Each of the two redacted by code before the rename, and the copy from before either.
  const bothRedacted = async () => {
    const store = onFile();
    await named(store);
    const backup = store.copy?.();
    if (backup === undefined) throw new Error("no copy");
    const older = await start(store, people(personBefore));
    const [stored] = await peopleOf(older.adapter);
    for (const field of ["name", "alias"]) {
      await older.app.redact("c-1", {
        events: [{ ...nameOf(stored), fields: [field] }],
      } as never);
      older.clock.advance(1_000);
    }
    await older.stop();
    return { store, backup };
  };

  it("seals, restored from a copy taken before two redactions of one event, the field each named so then", async () => {
    const { backup } = await bothRedacted();

    const { app } = await start(backup, people(personAfter));

    expect(await namesOf(app)).toEqual([{ fullName: null, name: null }]);
    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("seals both once a former ledger that holds one of them is back, though the start met it down", async () => {
    const { store, backup } = await bothRedacted();
    const entries = await ledgerOf(store);
    const holding = async (field: string): Promise<Adapter> => {
      const ledger = memory();
      await (await ledger.createForgetLedger({ tenant: DEFAULT_TENANT })).append(
        entries.filter(({ redaction }) => redaction?.events[0]?.fields.includes(field)),
      );
      return ledger;
    };
    const former = await holding("alias");
    let down = true;
    const personalData = {
      ...store.personalData,
      forgetLedger: { store: await holding("name") },
      formerForgetLedgers: [
        {
          ...former,
          createForgetLedger: async (args: Parameters<Adapter["createForgetLedger"]>[0]) => {
            const opened = await former.createForgetLedger(args);
            const unlessDown = <Read>(read: () => Promise<Read>): Promise<Read> =>
              down ? Promise.reject(new Error("the former ledger is down")) : read();
            return {
              ...opened,
              read: (given) => unlessDown(() => opened.read(given)),
              readLanded: (given) => unlessDown(() => opened.readLanded(given)),
            } satisfies typeof opened;
          },
        },
      ],
    };
    await expect(start(backup, people(personAfter), { personalData })).rejects.toThrow(
      "The forget ledger could not be read",
    );
    expect(redactedIn((await peopleOf(backup.open()))[0], "name")).toBe(true);
    down = false;

    const { app } = await start(backup, people(personAfter), { personalData });
    expect(await namesOf(app)).toEqual([{ fullName: null, name: null }]);
    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("seals, two redactions of one event applied again by hand, the field each named so then", async () => {
    const { store, backup } = await bothRedacted();
    const entries = await ledgerOf(store);
    const { app } = await start(backup, people(personAfter), {
      personalData: { ...store.personalData, forgetLedger: { store: memory() } },
    });

    expect((await app.applyAgain(entries)).map(({ outcome }) => outcome)).toEqual([
      "applied",
      "applied",
    ]);
    expect(await namesOf(app)).toEqual([{ fullName: null, name: null }]);
    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it.each([
    ["memory", inMemory],
    ["SQLite file", onFile],
  ])(
    "seals, applied again by hand beside code before it, the stored field named so then (%s)",
    async (_name, storeOf) => {
      const store = storeOf();
      await named(store);
      const older = await start(store, people(personBefore));
      const { app, adapter } = await start(store, people(personAfter), { beside: older });
      const [stored] = await peopleOf(adapter);

      expect(await app.applyAgain([intended([nameOf(stored, 1)])])).toEqual([
        expect.objectContaining({ kind: "redaction", outcome: "applied" }),
      ]);

      expect(redactedIn((await peopleOf(adapter))[0], "name")).toBe(true);
      expect(await namesOf(app)).toEqual([{ fullName: null, name: "Ani" }]);
      expect(await namesOf(older.app)).toEqual([{ name: null, alias: "Ani" }]);
    },
  );
});

// A day past `keepFor`, as the ledger the prune runs on keeps it.
const KEEP_FOR = "30d";
const PAST_KEEP_FOR_MS = 31 * 24 * 60 * 60_000;

const keptFor = (store: Store): NonNullable<RuntimeConfig["personalData"]> => ({
  ...store.personalData,
  forgetLedger: { store: store.ledger, keepFor: KEEP_FOR },
});

// A forgetting of nobody, which lands after the redaction.
const later: ForgetLedgerEntry = {
  personId: "c-2",
  categories: null,
  eventId: "later",
  forgottenAt: START.toISOString(),
  reason: "requested",
};

describe("a redaction that names its fields in a shape older than the one its event is stored in", () => {
  // The address of then, recorded by code before, after the walk wrote the event in its current
  // shape.
  const walkedWithEntry = async (store: Store) => {
    await writtenBefore(store);
    const walking = await start(store, after);
    await walking.app.runUntilIdle();
    const [walked] = await contactOf(walking.adapter);
    expect(walked).toMatchObject({ metadata: { schemaVersion: 2 } });
    const entry = intended([{ ...address(walked), fields: ["value"], schemaVersion: 1 }]);
    return { walking, walked, entry };
  };

  it("applies none of it, warns of it as one this code can never apply, counts it blocked, and keeps it in the app's prune until its event holds nothing of the person's", async () => {
    const store = inMemory();
    const { walking, walked, entry } = await walkedWithEntry(store);
    await walking.stop();
    const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([entry]);
    await ledger.append([later]);
    const recording = createRecordingLogger();
    const { app, clock } = await start(store, after, {
      logger: recording.logger,
      personalData: keptFor(store),
    });

    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 1 });
    expect(
      recording.entries.find(({ level, message }) => level === "warn" && message === BLOCKED)
        ?.fields,
    ).toMatchObject({
      eventId: "by-hand",
      errorMessage: `redact cannot reach the event ${walked?.id}: it names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster reads back`,
    });
    expect(await contactData(app)).toEqual([
      { type: "ContactSet", data: { address: "Bilbao" }, redacted: [] },
    ]);
    clock.advance(PAST_KEEP_FOR_MS);
    await app.runUntilIdle();
    // Carried under a later time too, which names it.
    expect(
      (await ledgerOf(store)).map(({ eventId, appliedAgain }) => appliedAgain?.eventId ?? eventId),
    ).toEqual(["by-hand", "later", "by-hand"]);

    // Redacted again by the name the export gives it, it holds nothing the entry is kept for.
    await app.redact("c-1", { events: [address(walked)] } as never);
    clock.advance(PAST_KEEP_FOR_MS);
    await app.runUntilIdle();
    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
    expect(
      (await ledgerOf(store)).map(({ eventId, appliedAgain }) => appliedAgain?.eventId ?? eventId),
    ).not.toContain("by-hand");
  });

  it("is applied by hand as one left to the reconciliation, and the prune of a stopped app keeps it", async () => {
    const store = inMemory();
    const { walking, entry } = await walkedWithEntry(store);

    expect(await walking.app.applyAgain([entry])).toEqual([
      expect.objectContaining({ kind: "redaction", outcome: "reconciled" }),
    ]);
    await walking.stop();
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry: after,
        config: { storage: store.open(), runtime: { personalData: keptFor(store) } },
        now: new Date(walking.startedAt.getTime() + PAST_KEEP_FOR_MS),
      }),
    ).toMatchObject({ unapplied: true });
    expect(
      (await ledgerOf(store)).map(({ eventId, appliedAgain }) => appliedAgain?.eventId ?? eventId),
    ).toEqual(["by-hand"]);
  });
});

// `namedBefore`, its name joined since, trimmed by an upcast that cannot read `null`, which checks
// what it reads.
const trimmedNameAfter = registryOf({
  state: { initialState: {} },
  events: {
    customerNamed: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ fullName: personal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    customerNamed: {
      upcasts: [
        ({ firstName, lastName }: { firstName: string; lastName: string }) => ({
          fullName: `${checkedString(firstName).trim()} ${checkedString(lastName).trim()}`,
        }),
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

// A city of then given by its code, which an upcast reads only as one it knows, and names since.
const cityCodedBefore = registryOf({
  state: { initialState: {} },
  events: {
    citySet: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ code: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: { setCity: command("citySet", ["customerId", "code"], ({ code }) => ({ code })) },
  policies: {},
  processes: {},
});

const cityNamedAfter = registryOf({
  state: { initialState: {} },
  events: {
    citySet: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ city: personal(z.string()) }),
      evolve: same,
    },
  },
  upcasts: {
    citySet: {
      upcasts: [
        ({ code }: { code: string }) => {
          const city = CITIES[code];
          if (city === undefined) throw new Error(`no city has the code ${code}`);
          return { city };
        },
      ],
    },
  },
  commands: {},
  policies: {},
  processes: {},
});

describe("a redaction that names a field of an earlier shape this code cannot map onto the current one", () => {
  const cases = [
    {
      name: "a field joined with another since",
      before: namedBefore,
      after: trimmedNameAfter,
      write: ["nameCustomer", { customerId: "c-1", firstName: "Ann", lastName: "Lee" }],
      type: "CustomerNamed",
      field: "firstName",
    },
    {
      name: "a field an upcast reads only as it holds it",
      before: cityCodedBefore,
      after: cityNamedAfter,
      write: ["setCity", { customerId: "c-1", code: "BIO" }],
      type: "CitySet",
      field: "code",
    },
  ] as const;
  // As code before recorded it, in the schema version of its type then, while that code runs.
  const recordedBeside = async ({ before: then, after: now, write, type, field }: Case) => {
    const store = inMemory();
    const first = await start(store, then);
    await send(first.app, write[0], write[1]);
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, then);
    const [stored] = await contactOf((await start(store, now, { beside: older })).adapter);
    const ledger = await store.ledger.createForgetLedger({ tenant: DEFAULT_TENANT });
    await ledger.append([intended([targetOf(stored, type, [field], 1)])]);
    return { store, older, stored };
  };
  type Case = (typeof cases)[number];

  it.each(cases)(
    "waits for code before it while that code runs, which may apply it, and holds every freeze: $name",
    async (named) => {
      const { store, older } = await recordedBeside(named);
      const beside = await start(store, named.after, { beside: older });

      expect((await beside.app.status()).forgetLedger).toMatchObject({ waiting: 1, blocked: 0 });
      await expect(beside.app.freezeTenant(DEFAULT_TENANT)).rejects.toMatchObject({
        name: "ValidationError",
        issues: [{ path: [], message: "Expected no redaction waiting to apply" }],
      });
      expect(await contactOf(beside.adapter)).toEqual([
        expect.objectContaining({ metadata: expect.objectContaining({ schemaVersion: 1 }) }),
      ]);
    },
  );

  it("seals, once code before it stops, every field of the current shape the field gives, one another gives too included, and warns of that one", async () => {
    const named = cases[0];
    const { store, older, stored } = await recordedBeside(named);
    await older.stop();
    const recording = createRecordingLogger();
    const { app, adapter } = await start(store, named.after, { logger: recording.logger });

    expect(await redactedOf(adapter)).toEqual([[{ type: "CustomerNamed", fields: ["fullName"] }]]);
    expect((await contactData(app)).map(({ data }) => data)).toEqual([{ fullName: null }]);
    expect(await contactOf(adapter)).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ schemaVersion: 2 }) }),
    ]);
    expect(
      recording.entries.find(
        ({ level, message }) =>
          level === "warn" && message.startsWith("a redaction sealed fields beside those it names"),
      )?.fields,
    ).toMatchObject({ personId: "c-1", events: [{ eventId: stored?.id, fields: ["fullName"] }] });
    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 0 });
  });

  it("keeps as one this code can never apply, once code before it stops, one whose field it cannot tell what of the current shape it gives, and holds no freeze", async () => {
    const named = cases[1];
    const { store, older, stored } = await recordedBeside(named);
    await older.stop();
    const recording = createRecordingLogger();
    const { app } = await start(store, named.after, {
      logger: recording.logger,
      personalData: keptFor(store),
    });

    expect((await app.status()).forgetLedger).toMatchObject({ waiting: 0, blocked: 1 });
    expect(
      recording.entries.find(({ level, message }) => level === "warn" && message === BLOCKED)
        ?.fields,
    ).toMatchObject({
      eventId: "by-hand",
      errorMessage: `redact cannot reach the event ${stored?.id}: its upcasts cannot read "code" once what it comes from is gone, and which fields of its current shape that gives cannot be told`,
    });
    const { frozenAt } = await app.freezeTenant(DEFAULT_TENANT);
    expect((await app.status()).frozenTenant).toEqual({ frozenAt, whole: true });
    expect(
      await pruneTenantForgetLedger({
        logger: silentLogger,
        registry: named.after,
        config: { storage: store.open(), runtime: { personalData: keptFor(store) } },
        now: new Date(Date.parse(frozenAt) + PAST_KEEP_FOR_MS),
      }),
    ).toMatchObject({ unapplied: true });
  });
});

// What a policy and a projection of the code of now are handed of a redaction's targets.
const heard: { readonly by: string; readonly events: readonly object[] }[] = [];

const targetsOf = (events: readonly RedactedEvent[]) =>
  events.map(({ type, fields, schemaVersion }) => ({ type, fields, schemaVersion }));

const heardBy =
  (by: string) =>
  ({ event }: { readonly event: { readonly payload: PersonalDataRedactedPayload } }) => {
    heard.push({ by, events: targetsOf(event.payload.events) });
  };

// `after`, with a policy and a read model that hear of every redaction.
const hearing = stamped({
  aggregates: {
    customer: {
      ...contactAfter,
      policies: {
        boundaHeardOnPersonalDataRedacted: {
          module: { handler: heardBy("policy") },
          source: "bounda",
        },
      },
    },
  },
  readModels: {
    redactions: {
      view: { fields: ({ f }: FieldsArgs) => ({ eventId: f.string().primaryKey().notPersonal() }) },
      projections: { bounda: { personalDataRedacted: { project: heardBy("projection") } } },
      queries: {},
    },
  },
} as unknown as Registry);

const exportedRedactions = async (app: BoundaApp<Registry>) =>
  (await app.exportPersonalData("c-1")).redactions.map(({ events }) =>
    events.map(({ fields }) => fields),
  );

const tenantRedactions = async (app: BoundaApp<Registry>) => {
  await app.freezeTenant(DEFAULT_TENANT);
  const events: object[] = [];
  const entries: object[] = [];
  for await (const part of await app.exportTenant(DEFAULT_TENANT)) {
    if (part.kind === "event" && part.event.type === "PersonalDataRedacted") {
      events.push(targetsOf((part.event.payload as PersonalDataRedactedPayload).events));
    }
    if (part.kind === "forgetLedgerEntry")
      entries.push(targetsOf(part.entry.redaction?.events ?? []));
  }
  // The ledger's entries come out in no order a test can name.
  const sorted = (parts: object[]) =>
    parts.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { events: sorted(events), entries: sorted(entries) };
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])(
  "what is handed out of a redaction of an event stored in an older shape, on %s",
  (_name, storeOf) => {
    it("names its fields in the shape the code reads: as the redaction that reached the stored shape named them beside, or as the upcasts carry them, while code before it reads them in its own", async () => {
      heard.length = 0;
      const store = storeOf();
      const first = await start(store, before);
      await send(first.app, "setAddress", { customerId: "c-1", value: "Bilbao" });
      await send(first.app, "setPhone", { customerId: "c-1", value: "600" });
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, before);
      const { app, adapter } = await start(store, hearing, { beside: older });
      const [addressSet, phoneSet] = await contactOf(adapter);

      // Reached in the shape code before it reads, named in both.
      await app.redact("c-1", { events: [address(addressSet)] } as never);
      // Named by code before it, in the only shape it reads.
      await older.app.redact("c-1", {
        events: [
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "PhoneSet",
            id: phoneSet?.id,
            fields: ["value"],
          },
        ],
      } as never);
      await app.runUntilIdle();

      const addressNow = { type: "ContactSet", fields: ["address"], schemaVersion: 2 };
      const phoneNow = { type: "ContactSet", fields: ["phone"], schemaVersion: 2 };
      expect([...heard].sort((a, b) => a.by.localeCompare(b.by))).toEqual([
        { by: "policy", events: [addressNow] },
        { by: "policy", events: [phoneNow] },
        { by: "projection", events: [addressNow] },
        { by: "projection", events: [phoneNow] },
      ]);
      expect(await exportedRedactions(app)).toEqual([[["address"]], [["phone"]]]);
      expect(await exportedRedactions(older.app)).toEqual([[["value"]], [["value"]]]);
      await older.stop();
      expect(await tenantRedactions(app)).toEqual({
        events: [[addressNow], [phoneNow]],
        entries: [[addressNow], [phoneNow]],
      });
      // The store keeps them as recorded, and the ledger as each intention named them.
      expect(await redactedOf(adapter)).toEqual([
        [{ type: "AddressSet", fields: ["value"] }],
        [{ type: "PhoneSet", fields: ["value"] }],
      ]);
      expect(
        (await ledgerOf(store))
          .map(({ redaction }) => targetsOf(redaction?.events ?? []))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ).toEqual([
        [{ type: "AddressSet", fields: ["address"], schemaVersion: 2 }],
        [{ type: "PhoneSet", fields: ["value"], schemaVersion: 1 }],
      ]);
    });
  },
);

// A phone of then, which the code of now holds without its leading zeros, reading a forgotten one
// as `null`, through a loop that never ends on a value that takes any read.
const phonedBefore = registryOf({
  state: { initialState: {} },
  events: {
    phoneGiven: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ phone: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    givePhone: command("phoneGiven", ["customerId", "phone"], ({ phone }) => ({ phone })),
  },
  policies: {},
  processes: {},
});

const unpaddedAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        phoneGiven: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ phone: personal(z.string()) }),
          evolve: same,
        },
      },
      upcasts: {
        phoneGiven: {
          upcasts: [
            ({ phone }: { phone: string | null }) => {
              let unpadded = phone ?? "";
              while (unpadded.startsWith("0")) unpadded = unpadded.slice(1);
              return { phone: unpadded };
            },
          ],
        },
      },
      commands: {},
      policies: {
        boundaHeardOnPersonalDataRedacted: {
          module: { handler: heardBy("policy") },
          source: "bounda",
        },
      },
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

describe("an upcast that never ends on what it reads of a value that takes any read", () => {
  it("starts, hands out a redaction code before it recorded, and reads the event it redacted", async () => {
    heard.length = 0;
    const store = inMemory();
    const first = await start(store, phonedBefore);
    await send(first.app, "givePhone", { customerId: "c-1", phone: "0034600" });
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, phonedBefore);
    const { app, adapter } = await start(store, unpaddedAfter, { beside: older });
    const [stored] = await contactOf(adapter);
    expect((await contactData(app)).map(({ data }) => data)).toEqual([{ phone: "34600" }]);

    await older.app.redact("c-1", {
      events: [
        {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "PhoneGiven",
          id: stored?.id,
          fields: ["phone"],
        },
      ],
    } as never);
    await app.runUntilIdle();

    expect(heard).toEqual([
      { by: "policy", events: [{ type: "PhoneGiven", fields: ["phone"], schemaVersion: 1 }] },
    ]);
    expect(await contactData(app)).toEqual([
      { type: "PhoneGiven", data: { phone: null }, redacted: ["phone"] },
    ]);
  });
});

interface Row extends Readonly<Record<string, unknown>> {
  readonly customerId: string;
}

// A read model of the customer's event in its current shape, `fields` its columns but the id, each
// copied from the event, with a query of a customer's row.
const copiedBy = (
  event: string,
  fields: Readonly<Record<string, (f: FieldsArgs["f"]) => unknown>>,
) => ({
  view: {
    fields: ({ f }: FieldsArgs) => ({
      customerId: f.string().primaryKey().person(),
      ...Object.fromEntries(Object.entries(fields).map(([field, column]) => [field, column(f)])),
    }),
  },
  projections: {
    customer: {
      [event]: {
        project: ({
          event: { aggregateId, payload },
          table,
        }: {
          readonly event: { readonly aggregateId: string; readonly payload: Row };
          readonly table: Table<Row>;
        }) =>
          table.upsert({
            customerId: aggregateId,
            ...Object.fromEntries(Object.keys(fields).map((field) => [field, payload[field]])),
          }),
      },
    },
  },
  queries: {
    [`${event}Of`]: {
      payload: ({ z }: PayloadArgs) => z.object({ customerId: z.string() }),
      handler: ({
        query,
        table,
      }: {
        readonly query: { readonly payload: { readonly customerId: string } };
        readonly table: Table<Row>;
      }) => table.findOne({ customerId: query.payload.customerId }),
    },
  },
});

// An email of then; the code of now also says, in the clear, whether one was given, which a read
// model keeps in a column that holds no `null`.
const flaggedAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        emailGiven: {
          payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              email: personal(z.string()).nullable(),
              hasEmail: notPersonal(z.boolean()),
            }),
          evolve: same,
        },
      },
      upcasts: {
        emailGiven: {
          upcasts: [({ email }: { email: string | null }) => ({ email, hasEmail: email !== null })],
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {
    emails: copiedBy("emailGiven", {
      email: (f) => f.string().optional().personal(),
      hasEmail: (f) => f.boolean(),
    }),
  },
} as unknown as Registry);

// An address of then in two parts; one since, joined of them, which reads a part forgotten as
// nothing.
const streetedBefore = registryOf({
  state: { initialState: {} },
  events: {
    addressGiven: {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.object({ street: personal(z.string()), city: personal(z.string()) }),
      evolve: same,
    },
  },
  commands: {
    giveAddress: command("addressGiven", ["customerId", "street", "city"], ({ street, city }) => ({
      street,
      city,
    })),
  },
  policies: {},
  processes: {},
});

const joinedAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        addressGiven: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ address: personal(z.string()) }),
          evolve: same,
        },
      },
      upcasts: {
        addressGiven: {
          upcasts: [
            ({ street, city }: { street: string | null; city: string | null }) => ({
              address: [street, city].join(" "),
            }),
          ],
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {
    places: copiedBy("addressGiven", { address: (f) => f.string().optional().personal() }),
  },
} as unknown as Registry);

// An email of then, which the code of now leaves out where it reads `null`.
const optionalAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        emailGiven: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({ email: personal(z.string()).optional() }),
          evolve: same,
        },
      },
      upcasts: {
        emailGiven: {
          upcasts: [({ email }: { email: string | null }) => (email === null ? {} : { email })],
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {
    emails: copiedBy("emailGiven", { email: (f) => f.string().optional().personal() }),
  },
} as unknown as Registry);

// An email of then, of which the code of now keeps only the domain, marked nowhere.
const domainAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        emailGiven: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ domain: notPersonal(z.string()).nullable() }),
          evolve: same,
        },
      },
      upcasts: {
        emailGiven: {
          upcasts: [
            ({ email }: { email: string | null }) => ({ domain: email?.split("@")[1] ?? null }),
          ],
        },
      },
      commands: {},
      policies: {},
      processes: {},
    },
  },
  readModels: {
    domains: copiedBy("emailGiven", { domain: (f) => f.string().optional().notPersonal() }),
  },
} as unknown as Registry);

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])(
  "an event stored in an older shape whose fields code before it redacted, read by the code of now, on %s",
  (_name, storeOf) => {
    // What `write` wrote by code before, redacted by it beside the code of now, as each field of
    // `fields`, read by the code of now: through its export and a rebuild of `readModel`, beside
    // that code and once the walk wrote the event in its current shape.
    const readBeforeAndAfter = async (
      then: Registry,
      now: Registry,
      write: readonly [string, object],
      fields: readonly string[],
      readModel: string,
    ) => {
      const store = storeOf();
      const first = await start(store, then);
      await send(first.app, write[0], write[1]);
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, then);
      const beside = await start(store, now, { beside: older });
      const [stored] = await contactOf(beside.adapter);
      await older.app.redact("c-1", {
        events: [
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: stored?.type,
            id: stored?.id,
            fields,
          },
        ],
      } as never);
      await beside.app.runUntilIdle();
      const read = async (app: BoundaApp<Registry>) => {
        await app.rebuildReadModel(readModel);
        const queries = app.queries as unknown as Record<string, (payload: object) => unknown>;
        return {
          exported: await contactData(app),
          row: await queries[`${stored?.type.charAt(0).toLowerCase()}${stored?.type.slice(1)}Of`]?.(
            {
              customerId: "c-1",
            },
          ),
        };
      };
      const before = await read(beside.app);
      await older.stop();
      await beside.stop();
      const later = await start(store, now);
      await later.app.runUntilIdle();
      const [walked] = await contactOf(later.adapter);
      expect(walked?.metadata.schemaVersion).toBe(2);
      return { before, after: await read(later.app), walked };
    };

    it("keeps a field the current shape does not mark as the upcast makes it of what was redacted, never sealing it", async () => {
      const { before, after, walked } = await readBeforeAndAfter(
        emailedBefore,
        flaggedAfter,
        ["giveEmail", { customerId: "c-1", email: "ann@example.com" }],
        ["email"],
        "emails",
      );

      // A row holds no column that reads `null`.
      const read = {
        exported: [{ type: "EmailGiven", data: { email: null }, redacted: ["email"] }],
        row: { customerId: "c-1", hasEmail: false },
      };
      expect(before).toEqual(read);
      expect(after).toEqual(read);
      expect(redactedIn(walked, "email")).toBe(true);
      expect(walked?.payload).toMatchObject({ hasEmail: false });
    });

    it("reads nothing of a marked field the current shape leaves out once what it comes from is redacted, beside code before it as once the walk wrote it", async () => {
      const { before, after, walked } = await readBeforeAndAfter(
        emailedBefore,
        optionalAfter,
        ["giveEmail", { customerId: "c-1", email: "ann@example.com" }],
        ["email"],
        "emails",
      );

      const read = {
        exported: [{ type: "EmailGiven", data: {}, redacted: [] }],
        row: { customerId: "c-1" },
      };
      expect(before).toEqual(read);
      expect(after).toEqual(read);
      expect(walked?.payload).toEqual({});
    });

    it("reads, by code that marks nothing of it now, what it makes of a field code before it redacted", async () => {
      const store = storeOf();
      const first = await start(store, emailedBefore);
      await send(first.app, "giveEmail", { customerId: "c-1", email: "ann@example.com" });
      await first.app.runUntilIdle();
      await first.stop();
      const older = await start(store, emailedBefore);
      const beside = await start(store, domainAfter, { beside: older });
      const [stored] = await contactOf(beside.adapter);
      await older.app.redact("c-1", {
        events: [
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: "EmailGiven",
            id: stored?.id,
            fields: ["email"],
          },
        ],
      } as never);
      await beside.app.runUntilIdle();
      await beside.app.rebuildReadModel("domains");
      const queries = beside.app.queries as unknown as Record<string, (payload: object) => unknown>;

      expect(await queries.emailGivenOf?.({ customerId: "c-1" })).toEqual({ customerId: "c-1" });
      await older.stop();
      await beside.stop();
    });

    it("reads a marked field what was redacted gives as redacted, beside code before it as once the walk wrote it", async () => {
      const { before, after, walked } = await readBeforeAndAfter(
        streetedBefore,
        joinedAfter,
        ["giveAddress", { customerId: "c-1", street: "Kale Nagusia", city: "Bilbao" }],
        ["street"],
        "places",
      );

      const read = {
        exported: [{ type: "AddressGiven", data: { address: null }, redacted: ["address"] }],
        row: { customerId: "c-1" },
      };
      expect(before).toEqual(read);
      expect(after).toEqual(read);
      expect(redactedIn(walked, "address")).toBe(true);
    });

    it("reads a marked field what was redacted gives as redacted once a reseal wrote it again, before the walk as once it wrote it", async () => {
      const store = storeOf();
      const first = await start(store, streetedBefore);
      await send(first.app, "giveAddress", {
        customerId: "c-1",
        street: "Kale Nagusia",
        city: "Bilbao",
      });
      await first.app.runUntilIdle();
      const [given] = await contactOf(first.adapter);
      await first.app.redact("c-1", {
        events: [
          {
            aggregateType: "customer",
            aggregateId: "c-1",
            type: given?.type,
            id: given?.id,
            fields: ["street"],
          },
        ],
      } as never);
      await first.app.rotateTenantKey({ reseal: true });
      await first.app.runUntilIdle();
      first.clock.advance(RESEAL_SWITCH_MS);
      await first.app.runUntilIdle();
      expect(readPart((await first.app.status()).keyRotation)?.reseal).toMatchObject({
        superseded: 0,
      });
      await first.stop();
      const later = await start(store, joinedAfter);
      const queries = later.app.queries as unknown as Record<string, (payload: object) => unknown>;
      const read = async () => {
        await later.app.rebuildReadModel("places");
        return {
          exported: await contactData(later.app),
          row: await queries.addressGivenOf?.({ customerId: "c-1" }),
        };
      };
      const redacted = {
        exported: [{ type: "AddressGiven", data: { address: null }, redacted: ["address"] }],
        row: { customerId: "c-1" },
      };

      expect((await contactOf(later.adapter))[0]?.metadata.schemaVersion).toBe(1);
      expect(await read()).toEqual(redacted);
      // Past the lease the first left, whose clock moved on for the reseal.
      later.clock.advance(LEASE_MS);
      await later.app.runUntilIdle();
      const [walked] = await contactOf(later.adapter);
      expect(walked?.metadata.schemaVersion).toBe(2);
      expect(redactedIn(walked, "address")).toBe(true);
      expect(await read()).toEqual(redacted);
    });
  },
);

// `namedBefore`, which also holds since the full name the two parts make, with a policy that hears
// of every redaction.
const fullNamedAfter = stamped({
  aggregates: {
    customer: {
      state: { initialState: {} },
      events: {
        customerNamed: {
          payload: ({ z, personal }: EventPayloadArgs) =>
            z.object({
              firstName: personal(z.string()).nullable(),
              lastName: personal(z.string()).nullable(),
              fullName: personal(z.string()),
            }),
          evolve: same,
        },
      },
      upcasts: {
        customerNamed: {
          upcasts: [
            (payload: { firstName: string | null; lastName: string | null }) => ({
              ...payload,
              fullName: `${payload.firstName} ${payload.lastName}`,
            }),
          ],
        },
      },
      commands: {},
      policies: {
        boundaHeardOnPersonalDataRedacted: {
          module: { handler: heardBy("policy") },
          source: "bounda",
        },
      },
      processes: {},
    },
  },
  readModels: {},
} as unknown as Registry);

describe("a redaction code before it recorded of fields the current shape makes another marked field of", () => {
  it("is handed out naming that field too, as the read of its event lists it", async () => {
    heard.length = 0;
    const store = inMemory();
    const first = await start(store, namedBefore);
    await send(first.app, "nameCustomer", { customerId: "c-1", firstName: "Ann", lastName: "Lee" });
    await first.app.runUntilIdle();
    await first.stop();
    const older = await start(store, namedBefore);
    const { app, adapter } = await start(store, fullNamedAfter, { beside: older });
    const [stored] = await contactOf(adapter);

    await older.app.redact("c-1", {
      events: [
        {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "CustomerNamed",
          id: stored?.id,
          fields: ["firstName", "lastName"],
        },
      ],
    } as never);
    await app.runUntilIdle();

    const fields = ["firstName", "lastName", "fullName"];
    expect(heard).toEqual([
      { by: "policy", events: [{ type: "CustomerNamed", fields, schemaVersion: 2 }] },
    ]);
    expect(await exportedRedactions(app)).toEqual([[fields]]);
    expect(await contactData(app)).toEqual([
      {
        type: "CustomerNamed",
        data: { firstName: null, lastName: null, fullName: null },
        redacted: fields,
      },
    ]);
  });
});
