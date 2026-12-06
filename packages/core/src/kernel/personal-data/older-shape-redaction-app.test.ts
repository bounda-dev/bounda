import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { PersonalDataRedactedPayload } from "../../modules/bounda-events.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { createTestKeys } from "../../testing/index.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { isSealed } from "./crypto.ts";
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
      formerly: ["AddressSet", "PhoneSet"],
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
  ({ aggregates: { customer }, readModels: {} }) as unknown as Registry;

const before = registryOf(contactBefore);
const after = registryOf(contactAfter);

// The address in capitals since: what the upcast makes of the value, which reads `null` as a
// forgotten one does, or, `careless`, cannot.
const shouting = (careless: boolean) =>
  registryOf({
    ...contactAfter,
    upcasts: {
      contactSet: {
        formerly: ["AddressSet", "PhoneSet"],
        upcasts: [
          ({ value }: { value: string | null }, context: UpcastContext) =>
            context.type === "AddressSet"
              ? { address: careless || value !== null ? (value as string).toUpperCase() : null }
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
      formerly: ["AddressSet", "PhoneSet"],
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
}

let starts = 0;

// An instance of the app, with ids of its own. Each start later than the one before, past the
// lease of the backfill's walk it left, unless it starts `beside` one.
const start = async (store: Store, registry: Registry, options: StartOptions = {}) => {
  starts += 1;
  const startedAt = options.beside?.startedAt ?? new Date(START.getTime() + starts * 10 * 60_000);
  const adapter = store.open();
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
      const { app, adapter } = await start(store, shouting(false), beside ? { beside: older } : {});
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
    const beside = await start(store, shouting(true), { beside: older });
    const [stored] = await contactOf(beside.adapter);
    await expect(beside.app.redact("c-1", { events: [address(stored)] } as never)).rejects.toThrow(
      `redact cannot reach the event ${stored?.id}: its upcasts cannot read "address" once what it comes from is gone`,
    );
    await beside.stop();
    await older.stop();

    const { app, adapter } = await start(store, shouting(true));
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
      ({ aggregates: { person }, readModels: {} }) as unknown as Registry;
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
