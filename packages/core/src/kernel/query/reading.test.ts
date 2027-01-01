import { describe, expect, it } from "vitest";
import type { RestrictedReads } from "../../adapter/storage/restricted-persons.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import { createDisposableKey, type PersonalKey, seal } from "../personal-data/crypto.ts";
import { rowPlaces } from "../personal-data/places.ts";
import { sealedLayoutOf } from "../read-model/sealed-rows.ts";
import type { SealingKeyRing } from "../read-model/sealing-keys.ts";
import { type ReadingArgs, reading } from "./reading.ts";

const fields: FieldsRecord = {
  orderId: f.string().primaryKey(),
  customerId: f.string().optional().person(),
  email: f.string().personal({ category: "profile" }),
};

const indexer: BlindIndexer = {
  epoch: "epoch-1",
  index: async ({ field, value }) => `${field}=${JSON.stringify(value)}`,
  forTable: async () => indexer,
  pinned: async () => ({ ...indexer, number: 1 }),
  indexAll: async (args) => [await indexer.index(args)],
};

// One key per person, those named kept by a forgetting; `fetches` says whose keys each read asked for.
const keysOf = (
  retained: readonly string[] = [],
): SealingKeyRing & { readonly fetches: string[][] } => {
  const fetches: string[][] = [];
  const byPerson = new Map<string, Promise<PersonalKey>>();
  const keyOf = (person: string): Promise<PersonalKey> => {
    const known = byPerson.get(person);
    if (known !== undefined) return known;
    const created = createDisposableKey().then((key) => ({
      ...key,
      retained: retained.includes(person),
    }));
    byPerson.set(person, created);
    return created;
  };
  return {
    fetches,
    fetch: async (persons) => {
      fetches.push([...persons]);
    },
    forWrite: (person) => (person === null ? createDisposableKey() : keyOf(person)),
    forCopy: keyOf,
    inPlaceOf: keyOf,
    forOpen: async (person, fingerprint) => {
      const key = await keyOf(person);
      return key.fingerprint === fingerprint ? key : null;
    },
    kept: async (person) => retained.includes(person),
    categoryOf: async (person, fingerprint) =>
      (await keyOf(person)).fingerprint === fingerprint ? "default" : null,
    keptAsMuch: async () => true,
    fetchKeeping: async () => {},
  };
};

const setUp = async (viewFields: FieldsRecord = fields, retained: readonly string[] = []) => {
  const adapter = memory();
  const layout = sealedLayoutOf({ readModel: "customers", fields: viewFields });
  const storage = await adapter.createReadModel<Record<string, unknown>>({
    name: "customers",
    fields: layout.stored,
    logger: silentLogger,
  });
  const keys = keysOf(retained);
  const stores = (view: "unrestricted" | "retained" | "all" = "unrestricted") =>
    reading({ storage, layout, keys, indexer: null, view });
  return { storage, layout, keys, stores: stores(), storesIn: stores };
};

// A condition every statement holds, so a client over it runs any SQL once it rendered one.
const noRestrictions: RestrictedReads<Record<string, unknown>> = {
  unrestricted: {} as never,
  retained: {} as never,
  condition: () => "",
  among: async () => new Set(),
};

const fenced = (args: ReadingArgs) => {
  const stores = reading(args);
  stores.client.unrestricted();
  return stores;
};

describe("reading", () => {
  it("seals what it writes, opens what it reads, and notes the person of every row found, repeats included, and of none counted", async () => {
    const { storage, stores, keys } = await setUp();
    const { table } = stores;
    await table.insert({ orderId: "o-1", customerId: "ana", email: "a@x" });
    await table.insert({ orderId: "o-2", customerId: "bo", email: "b@x" });
    await table.upsert({ orderId: "o-3", customerId: "ana", email: "c@x" });
    await expect(table.insert({ orderId: "o-4", email: "d@x" })).rejects.toThrow(
      'Read model "customers": a row writes "email", marked .personal(), without naming its person in "customerId": a personal value is kept under its person\'s key',
    );
    await table.insert({ orderId: "o-4", customerId: "cy", email: "d@x" });
    await table.update({ orderId: "o-3" }, { email: "c2@x" });
    await table.delete({ orderId: "o-2" });
    expect(await table.count()).toBe(3);
    expect(stores.persons).toEqual([]);

    expect(await table.findOne({ orderId: "o-3" })).toEqual({
      orderId: "o-3",
      customerId: "ana",
      email: "c2@x",
    });
    expect(await table.findOne({ orderId: "o-2" })).toBeNull();
    expect(await table.findOne({ orderId: "o-4" })).toMatchObject({ email: "d@x" });
    expect(
      (await table.findMany({ orderBy: { field: "orderId", direction: "asc" } })).map(
        (row) => row.orderId,
      ),
    ).toEqual(["o-1", "o-3", "o-4"]);
    expect(stores.persons).toEqual(["ana", "cy", "ana", "ana", "cy"]);
    // One fetch for every row a read answers, the row's person and its envelopes' alike.
    expect(keys.fetches.at(-1)).toEqual(["ana", "ana", "ana", "ana", "cy", "cy"]);
    const stored = JSON.stringify(await storage.table.findMany());
    expect(stored).not.toContain("c2@x");
    expect(stored).toContain('{\\"$personal\\"');
  });

  it("leaves out of every read the rows of a person restricted as a whole or in a category the read model holds, and those written under a key a forgetting kept, as its view says", async () => {
    const { storage, storesIn } = await setUp(fields, ["cy"]);
    const { table } = storesIn("all");
    for (const [orderId, customerId] of [
      ["o-1", "ana"],
      ["o-2", "bo"],
      ["o-3", "cy"],
      ["o-4", "dan"],
    ] as const) {
      await table.insert({ orderId, customerId, email: `${customerId}@x` });
    }
    await storage.transact({
      subscriber: "test",
      wait: true,
      work: async ({ restrictedPersons }) => {
        await restrictedPersons.request("ana", [{ ground: "legal-claims", categories: null }]);
        await restrictedPersons.request("bo", [
          { ground: "objection-pending", categories: ["marketing"] },
        ]);
      },
    });
    const orders = async (view: "unrestricted" | "retained" | "all") => {
      const stores = storesIn(view);
      return {
        found: (
          await stores.table.findMany({ orderBy: { field: "orderId", direction: "asc" } })
        ).map((row) => [row.orderId, row.email]),
        count: await stores.table.count(),
        ana: await stores.table.findOne({ orderId: "o-1" }),
        retained: [...stores.retained],
      };
    };
    expect(await orders("unrestricted")).toEqual({
      found: [
        ["o-2", "bo@x"],
        ["o-4", "dan@x"],
      ],
      count: 2,
      ana: null,
      retained: [],
    });
    expect(await orders("retained")).toMatchObject({
      found: [
        ["o-2", "bo@x"],
        ["o-3", "cy@x"],
        ["o-4", "dan@x"],
      ],
      count: 3,
      retained: ["cy"],
    });
    expect(await orders("all")).toMatchObject({
      found: [
        ["o-1", "ana@x"],
        ["o-2", "bo@x"],
        ["o-3", "cy@x"],
        ["o-4", "dan@x"],
      ],
      count: 4,
    });
  });

  it("drops from what the client reads the rows of the persons its view leaves out, refuses one that shows a sealed value without its person, and hands its driver through", async () => {
    const { layout, keys, storage } = await setUp();
    const sealer = reading({ storage, layout, keys, indexer: null, view: "all" });
    await sealer.table.insert({ orderId: "o-1", customerId: "ana", email: "a@x" });
    await sealer.table.insert({ orderId: "o-2", customerId: "bo", email: "b@x" });
    await sealer.table.insert({ orderId: "o-3", customerId: "cy", email: "c@x" });
    const stored = await storage.table.findMany({
      orderBy: { field: "orderId", direction: "asc" },
    });
    const found = stored.map(({ orderId, customerId, email }) => ({ orderId, customerId, email }));
    const raw = { driver: true };
    const asked: string[][] = [];
    const stores = fenced({
      storage: {
        table: {} as never,
        client: {
          get: async (sql) =>
            sql === "one" ? (found[0] ?? null) : sql === "bo" ? (found[1] ?? null) : null,
          all: async (sql) =>
            sql === "without person"
              ? found.map(({ orderId, email }) => ({ orderId, email }))
              : found,
          raw,
        },
        restricted: {
          ...noRestrictions,
          among: async (persons) => {
            asked.push([...persons]);
            return new Set(persons.filter((person) => person === "bo"));
          },
        },
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect(await stores.client.get("one")).toEqual({
      orderId: "o-1",
      customerId: "ana",
      email: "a@x",
    });
    expect(await stores.client.get("bo")).toBeNull();
    expect(await stores.client.get("none")).toBeNull();
    expect((await stores.client.all("all", [1])).map((row) => row.email)).toEqual(["a@x", "c@x"]);
    await expect(stores.client.all("without person")).rejects.toThrow(
      'selected "email", marked .personal(), without "customerId", the field marked .person()',
    );
    expect(asked).toEqual([["ana"], ["bo"], ["ana", "bo", "cy"]]);
    expect(stores.client.raw).toBe(raw);
    expect(stores.unattributed).toBe(false);
    expect(stores.persons).toEqual(["ana", "ana", "cy"]);
  });

  it("reads every row through the client for a view that leaves out nobody, asking nothing", async () => {
    const { layout, keys } = await setUp();
    const found = [{ orderId: "o-1", customerId: "ana" }];
    const stores = fenced({
      storage: {
        table: {} as never,
        client: { get: async () => null, all: async () => found, raw: null },
        restricted: { ...noRestrictions, among: () => Promise.reject(new Error("not asked")) },
      },
      layout,
      keys,
      indexer: null,
      view: "all",
    });
    expect(await stores.client.all("all")).toEqual(found);
  });

  it("reads a read model that names no person as it is, whatever the view leaves out", async () => {
    const { layout, keys, storage } = await setUp({
      orderId: f.string().primaryKey(),
      total: f.number(),
    });
    const found = [{ orderId: "o-1", total: 3 }];
    await storage.table.insert({ orderId: "o-1", total: 3 });
    const stores = reading({
      storage: {
        table: storage.table,
        client: { get: async () => null, all: async () => found, raw: null },
        restricted: {} as never,
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect(await stores.table.findMany()).toEqual(found);
    // No statement needs a condition of the view.
    expect(await stores.client.all("all")).toEqual(found);
  });

  const clearFields: FieldsRecord = {
    orderId: f.string().primaryKey(),
    customerId: f.string().optional().person(),
    email: f.string().personal({ category: "profile", clear: true }),
  };

  it("refuses a row the client reads with a field kept in the clear and without the one marked person, and notes the driver taken as unattributed", async () => {
    const { layout, keys } = await setUp(clearFields);
    const stores = fenced({
      storage: {
        table: {} as never,
        client: {
          get: async () => ({ email: "a" }),
          all: async () => [{ orderId: "o-1", email: "a" }],
          raw: null,
        },
        restricted: noRestrictions,
      },
      layout,
      keys,
      indexer: null,
      view: "all",
    });
    await expect(stores.client.all("all")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(stores.client.get("one")).rejects.toThrow(
      'A query of read model "customers" read a field marked .personal({ clear: true }) through client without "customerId", the field marked .person(): select it too, so the rows of restricted persons are left out',
    );
    expect(stores.client.raw).toBeNull();
    expect(stores.unattributed).toBe(true);
  });

  it("leaves out a row the client reads with a field in the clear written under a key a forgetting kept, reading its key field by its primary key", async () => {
    const { layout, keys, storage } = await setUp(clearFields, ["cy"]);
    const writer = reading({ storage, layout, keys, indexer: null, view: "all" });
    await writer.table.insert({ orderId: "o-1", customerId: "ana", email: "a@x" });
    await writer.table.insert({ orderId: "o-3", customerId: "cy", email: "c@x" });
    const rows = [
      { orderId: "o-1", customerId: "ana", email: "a@x" },
      { orderId: "o-3", customerId: "cy", email: "c@x" },
    ];
    const stores = fenced({
      storage: {
        table: storage.table,
        client: {
          get: async () => null,
          all: async (sql) =>
            sql === "no key" ? rows.map(({ customerId, email }) => ({ customerId, email })) : rows,
          raw: null,
        },
        restricted: noRestrictions,
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect((await stores.client.all("all")).map((row) => row.orderId)).toEqual(["o-1"]);
    await expect(stores.client.all("no key")).rejects.toThrow(
      'A query of read model "customers" read a field marked .personal({ clear: true }) of a person a forgetting kept a key of through client without "orderId", its primary key: select it too, so the rows under that key are left out',
    );
    const noKept = fenced({
      storage: {
        table: storage.table,
        client: {
          get: async () => null,
          all: async () => [{ customerId: "ana", email: "a@x" }],
          raw: null,
        },
        restricted: noRestrictions,
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect(await noKept.client.all("no key")).toEqual([{ customerId: "ana", email: "a@x" }]);
  });
});

describe("reading fields kept in the clear through the client", () => {
  const clearFields: FieldsRecord = {
    orderId: f.string().primaryKey(),
    customerId: f.string().optional().person(),
    email: f.string().personal({ category: "profile", clear: true }),
  };

  it("tells a row a forgetting kept by the key field the statement selected, and reads the key fields of many rows a statement at a time", async () => {
    const { layout, keys, storage } = await setUp(clearFields, ["cy"]);
    const writer = reading({ storage, layout, keys, indexer: null, view: "all" });
    const ids = Array.from({ length: 95 }, (_, index) => `o-${String(index).padStart(3, "0")}`);
    for (const orderId of ids)
      await writer.table.insert({ orderId, customerId: "cy", email: "c@x" });
    await writer.table.insert({ orderId: "z-1", customerId: "ana", email: "a@x" });
    const stored = await storage.table.findMany({
      orderBy: { field: "orderId", direction: "asc" },
    });
    const reader = (
      rows: readonly Record<string, unknown>[],
      view: "unrestricted" | "retained",
    ) => {
      const findMany = storage.table.findMany;
      const asked: number[] = [];
      return {
        asked,
        stores: fenced({
          storage: {
            table: {
              ...storage.table,
              findMany: (args) => {
                // Whether any is a copy of someone else's is asked apart.
                if (args?.where?.email__from !== undefined) return findMany(args);
                const listed = (args?.where?.orderId as { in?: readonly unknown[] } | undefined)
                  ?.in;
                asked.push(listed?.length ?? 0);
                return findMany(args);
              },
            },
            client: { get: async () => null, all: async () => rows, raw: null },
            restricted: noRestrictions,
          },
          layout,
          keys,
          indexer: null,
          view,
        }),
      };
    };
    const selected = reader(
      stored.map(({ orderId, customerId, email, email__key }) => ({
        orderId: orderId === "z-1" ? undefined : orderId,
        customerId,
        email,
        email__key,
      })),
      "unrestricted",
    );
    expect(await selected.stores.client.all("with keys")).toEqual([
      { customerId: "ana", email: "a@x" },
    ]);
    expect(selected.asked).toEqual([]);
    const byKey = reader(
      stored.map(({ orderId, customerId, email }) => ({ orderId, customerId, email })),
      "unrestricted",
    );
    expect(await byKey.stores.client.all("without keys")).toEqual([
      { orderId: "z-1", customerId: "ana", email: "a@x" },
    ]);
    expect(byKey.asked).toEqual([90, 5]);
    const legal = reader(
      stored.map(({ customerId, email }) => ({ customerId, email })),
      "retained",
    );
    expect(await legal.stores.client.all("without keys")).toHaveLength(96);
    expect(legal.asked).toEqual([]);
  });
});

describe("reading what a copy has not caught up with", () => {
  it("leaves out a row under a key a forgetting kept even when the statement did not, and reads a row of that person under a key given after", async () => {
    const clearFields: FieldsRecord = {
      orderId: f.string().primaryKey(),
      customerId: f.string().optional().person(),
      email: f.string().personal({ category: "profile", clear: true }),
      note: f.string().optional().personal(),
    };
    const { layout, keys, storage } = await setUp(clearFields, ["cy"]);
    const writer = reading({ storage, layout, keys, indexer: null, view: "all" });
    await writer.table.insert({ orderId: "o-1", customerId: "cy", email: "old@x", note: "n" });
    await writer.table.insert({ orderId: "o-2", customerId: "cy", email: "new@x" });
    await storage.table.update({ orderId: "o-2" }, { email__key: "given-after" });
    const lagging = reading({
      storage: { ...storage, restricted: { ...storage.restricted, unrestricted: storage.table } },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect((await lagging.table.findMany()).map((row) => row.orderId)).toEqual(["o-2"]);
    const rows = [
      { orderId: "o-1", customerId: "cy", email: "old@x" },
      { orderId: "o-2", customerId: "cy", email: "new@x" },
    ];
    const client = fenced({
      storage: {
        table: storage.table,
        client: { get: async () => null, all: async () => rows, raw: null },
        restricted: noRestrictions,
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect((await client.client.all("all")).map((row) => row.orderId)).toEqual(["o-2"]);
  });

  it("reads no row by what was kept, nor one with nothing in force, while its keys are not marked", async () => {
    const twoFields: FieldsRecord = {
      orderId: f.string().primaryKey(),
      customerId: f.string().person(),
      email: f.string().optional().personal().index(),
      note: f.string().optional().personal(),
    };
    const { layout, keys, storage } = await setUp(twoFields, ["cy"]);
    const writer = reading({ storage, layout, keys, indexer, view: "all" });
    await writer.table.insert({ orderId: "kept", customerId: "cy", email: "old@x" });
    await writer.table.insert({ orderId: "mixed", customerId: "cy", email: "old@x" });
    await writer.table.insert({ orderId: "given", customerId: "ana", note: "n" });
    // The projection has not marked the kept keys yet; `mixed` was given a note since, under the
    // key its person came back with.
    const since = await createDisposableKey();
    const note = await seal({
      place: rowPlaces({ readModel: layout.readModel, key: "mixed", person: "cy" })("note").place,
      key: since,
      person: "cy",
      category: "default",
      value: "n",
    });
    await storage.table.update(
      { orderId: "mixed" },
      { note: JSON.stringify(note), note__key: since.fingerprint },
    );
    for (const orderId of ["kept", "mixed"]) {
      const [row] = await storage.table.findMany({ where: { orderId } });
      await storage.table.update(
        { orderId },
        { email__key: String(row?.email__key).replace("retained:", "") },
      );
    }
    const lagging = reading({
      storage: {
        ...storage,
        restricted: { ...noRestrictions, unrestricted: storage.table },
        client: { get: async () => null, all: () => storage.table.findMany(), raw: null },
      },
      layout,
      keys: {
        ...keys,
        forOpen: async (person, fingerprint) =>
          fingerprint === since.fingerprint ? since : keys.forOpen(person, fingerprint),
      },
      indexer,
      view: "unrestricted",
    });
    const ids = (rows: readonly Record<string, unknown>[]) => rows.map(({ orderId }) => orderId);
    expect(ids(await lagging.table.findMany()).sort()).toEqual(["given", "mixed"]);
    expect(await lagging.table.findMany({ where: { email: "old@x" } })).toEqual([]);
    lagging.client.unrestricted(undefined, { matching: [] });
    expect(ids(await lagging.client.all("")).sort()).toEqual(["given", "mixed"]);
    lagging.client.unrestricted(undefined, { matching: ["email" as never] });
    expect(ids(await lagging.client.all(""))).toEqual(["given"]);
  });
});

describe("what a statement shows under another name", () => {
  const twoFields: FieldsRecord = {
    orderId: f.string().primaryKey(),
    customerId: f.string().person(),
    email: f.string().optional().personal().index(),
    note: f.string().optional().personal({ category: "profile", clear: true }),
  };

  it("leaves out on no basis a row that shows the key or the envelope of a kept value, of whoever it is, as text or decoded, and no other", async () => {
    const { layout, keys, storage } = await setUp(twoFields, ["cy"]);
    const writer = reading({ storage, layout, keys, indexer, view: "all" });
    await writer.table.insert({ orderId: "o-1", customerId: "cy", email: "old@x" });
    await writer.table.insert({ orderId: "o-2", customerId: "ana", email: "a@x" });
    const cy = await storage.table.findOne({ orderId: "o-1" });
    const ana = await storage.table.findOne({ orderId: "o-2" });
    const asked = async (
      row: Record<string, unknown>,
      view: ReadingArgs["view"] = "unrestricted",
      matching: readonly string[] | null = [],
    ) => {
      const stores = reading({
        storage: {
          table: storage.table,
          client: { get: async () => row, all: async () => [row], raw: null },
          restricted: noRestrictions,
        },
        layout,
        keys,
        indexer,
        view,
      });
      stores.client.unrestricted(
        undefined,
        matching === null ? undefined : { matching: matching as never },
      );
      expect(await stores.client.get("")).toEqual((await stores.client.all(""))[0] ?? null);
      return stores.client.all("");
    };
    const shows = { total: cy?.email__key };
    const decoded = JSON.parse(String(cy?.email));
    for (const row of [shows, { env: cy?.email }, { env: decoded }]) {
      expect(await asked(row)).toEqual([]);
      expect(await asked(row, "unrestricted", ["email"])).toEqual([]);
      expect(await asked(row, "unrestricted", null)).toEqual([]);
      expect(await asked(row, "retained")).toEqual([row]);
      expect(await asked(row, "all")).toEqual([row]);
    }
    // In a column the view keeps in the clear, whose own value is read as it is.
    expect(await asked({ orderId: "o-9", customerId: "ana", note: cy?.email__key })).toEqual([]);
    for (const row of [
      { env: ana?.email, k: ana?.email__key },
      { env: JSON.parse(String(ana?.email)) },
      { k: "forgotten", text: "retained: until May", other: `${cy?.email__key} ` },
      { text: '{"$personal":', data: { $personal: 1 }, none: null, n: 1 },
    ]) {
      expect(await asked(row)).toEqual([row]);
    }
  });
});

describe("what the client asks of a read model with fields sealed and in the clear", () => {
  const mixed: FieldsRecord = {
    orderId: f.string().primaryKey(),
    customerId: f.string().optional().person(),
    phone: f.string().optional().personal({ category: "profile", clear: true }),
    mobile: f.string().optional().personal({ category: "profile", clear: true }),
    note: f.string().optional().personal(),
  };

  const clientOver = async (
    rows: readonly Record<string, unknown>[],
    retained: readonly string[],
  ) => {
    const { layout, keys, storage } = await setUp(mixed, retained);
    return {
      layout,
      keys,
      storage,
      stores: (view: "unrestricted" | "all" = "unrestricted") =>
        fenced({
          storage: {
            table: storage.table,
            client: { get: async () => null, all: async () => rows, raw: null },
            restricted: noRestrictions,
          },
          layout,
          keys,
          indexer: null,
          view,
        }),
    };
  };

  it("asks for neither the person nor the primary key of a row with sealed values alone, nor of one whose fields in the clear it did not select", async () => {
    const rows = [
      { note: null },
      { orderId: "o-1", customerId: "cy" },
      { customerId: "cy", note: null },
    ];
    const { stores, storage } = await clientOver(rows, ["cy"]);
    await storage.table.upsert({
      orderId: "o-1",
      customerId: "cy",
      phone: "1",
      phone__key: "retained:k",
    });
    expect(await stores().client.all("")).toEqual(rows);
  });

  it("refuses the rows of a person a forgetting kept a key of when any of them lacks its primary key, and leaves out a row with any field in the clear under that key", async () => {
    const partial = await clientOver(
      [
        { orderId: "o-1", customerId: "cy", phone: "1" },
        { customerId: "cy", phone: "2" },
      ],
      ["cy"],
    );
    await expect(partial.stores().client.all("")).rejects.toThrow("its primary key");
    const anonymous = await clientOver([{ orderId: "o-1", phone: "1" }], []);
    await expect(anonymous.stores().client.all("")).rejects.toThrow("the field marked .person()");
    const { stores, storage } = await clientOver(
      [{ orderId: "o-1", customerId: "cy", phone: "1", mobile: "2" }],
      ["cy"],
    );
    await storage.table.upsert({
      orderId: "o-1",
      customerId: "cy",
      phone: "1",
      phone__key: "plain",
      mobile: "2",
      mobile__key: "retained:k",
    });
    expect(await stores().client.all("")).toEqual([]);
  });

  it("opens a copy of someone else's value while their key is there and in force, whatever the key field says, and never shows whom it is of", async () => {
    const copyIn = async (retained: readonly string[], fingerprint?: string) => {
      const { storage, keys, storesIn } = await setUp(fields, retained);
      const [ana, bo] = [
        await keys.forWrite("ana", "x", null),
        await keys.forWrite("bo", "x", null),
      ];
      const { place } = rowPlaces({ readModel: "customers", key: "o-1", person: "bo" })("email");
      const inner = await seal({
        key: fingerprint === undefined ? ana : { ...ana, fingerprint },
        place,
        person: "ana",
        category: "profile",
        value: "a@x",
      });
      await storage.table.upsert({
        orderId: "o-1",
        customerId: "bo",
        email: JSON.stringify(
          await seal({ key: bo, place, person: "bo", category: "profile", value: inner }),
        ),
        email__key: bo.fingerprint,
        email__from: `${fingerprint ?? ana.fingerprint} "ana"`,
      });
      const all = await storesIn("all").table.findMany({});
      return {
        inForce: await storesIn().table.findMany({}),
        all,
        fetched: keys.fetches.at(-1),
      };
    };
    const row = { orderId: "o-1", customerId: "bo" };
    const held = await copyIn([]);
    expect(held.inForce).toEqual([{ ...row, email: "a@x" }]);
    expect(new Set(held.fetched)).toEqual(new Set(["ana", "bo"]));
    // Kept by a forgetting this read model has not projected yet.
    const kept = await copyIn(["ana"]);
    expect(kept.inForce).toEqual([]);
    expect(kept.all).toEqual([{ ...row, email: "a@x" }]);
    // A row of a backup, the key gone since.
    const gone = await copyIn([], "destroyed");
    expect(gone.all).toEqual([{ ...row, email: null }]);
  });

  it("leaves out a copy of what a forgetting kept of someone else, in the clear or under another name, until the read model projects it", async () => {
    const { layout, keys, storage } = await setUp(mixed, ["ana"]);
    const [ana, bo] = [await keys.forWrite("ana", "x", null), await keys.forWrite("bo", "x", null)];
    const from = `${ana.fingerprint} "ana"`;
    const { place } = rowPlaces({ readModel: "customers", key: "o-2", person: "bo" })("note");
    const seal2 = async (value: unknown) =>
      JSON.stringify(await seal({ key: bo, place, person: "bo", category: "default", value }));
    const note = await seal2(
      await seal({ key: ana, place, person: "ana", category: "default", value: "hers" }),
    );
    const own = await seal2("his");
    const phone = { phone__key: bo.fingerprint, customerId: "bo" };
    await storage.table.upsert({ orderId: "o-1", ...phone, phone: "555", phone__from: from });
    await storage.table.upsert({
      orderId: "o-2",
      customerId: "bo",
      note,
      note__key: bo.fingerprint,
      note__from: from,
    });
    await storage.table.upsert({ orderId: "o-3", ...phone, phone: "1" });
    const asked = async (
      row: Record<string, unknown>,
      view: "unrestricted" | "retained" = "unrestricted",
    ) => {
      const stores = fenced({
        storage: {
          table: storage.table,
          client: { get: async () => null, all: async () => [row], raw: null },
          restricted: noRestrictions,
        },
        layout,
        keys,
        indexer: null,
        view,
      });
      return { rows: await stores.client.all(""), stores };
    };
    for (const kept of [
      { orderId: "o-1", customerId: "bo", phone: "555" },
      { customerId: "bo", phone: "555" },
      { orderId: null, customerId: "bo", phone: "555" },
      { orderId: "o-1", customerId: "bo", phone: "555", phone__key: bo.fingerprint },
      { orderId: "o-2", customerId: "bo", shown: note },
      { shown: JSON.parse(note) as unknown },
    ]) {
      expect((await asked(kept)).rows).toEqual([]);
      expect((await asked(kept, "retained")).rows).toHaveLength(1);
    }
    for (const read of [
      { orderId: "o-3", customerId: "bo", phone: "1" },
      { customerId: "bo", phone: "1" },
      { orderId: "o-1", customerId: "bo", phone: null },
      { orderId: null, customerId: "bo", phone: "1" },
      { shown: own },
    ]) {
      expect((await asked(read)).rows).toEqual([read]);
    }
  });

  it("asks of copies only the rows a statement showed, and opens none of them", async () => {
    const { layout, keys, storage } = await setUp(mixed, ["ana"]);
    const [ana, bo] = [await keys.forWrite("ana", "x", null), await keys.forWrite("bo", "x", null)];
    for (const orderId of ["o-1", "o-2"]) {
      await storage.table.upsert({
        orderId,
        customerId: "bo",
        phone: "555",
        phone__key: bo.fingerprint,
        phone__from: `${orderId === "o-1" ? ana.fingerprint : "gone"} "ana"`,
        note: JSON.stringify({
          $personal: { person: "bo", key: bo.fingerprint, iv: "", data: "" },
        }),
      });
    }
    const found: unknown[] = [];
    const row = { orderId: "o-2", customerId: "bo", phone: "555" };
    const stores = fenced({
      storage: {
        table: {
          ...storage.table,
          findMany: async (args) => {
            const rows = await storage.table.findMany(args);
            found.push(...rows.map(({ orderId }) => orderId));
            return rows;
          },
        },
        client: { get: async () => null, all: async () => [row], raw: null },
        restricted: noRestrictions,
      },
      layout,
      keys,
      indexer: null,
      view: "unrestricted",
    });
    expect(await stores.client.all("")).toEqual([row]);
    expect(found).toEqual(["o-2"]);
  });

  it("notes, of a row that holds what a forgetting kept, whom that is of", async () => {
    const { layout, keys, storage } = await setUp(mixed, ["ana", "cy"]);
    const keyOf = async (person: string) => (await keys.forWrite(person, "x", null)).fingerprint;
    const from = `${await keyOf("ana")} "ana"`;
    const notedOf = async (row: Record<string, unknown>) => {
      const stores = reading({ storage, layout, keys, indexer: null, view: "retained" });
      await storage.table.upsert({ orderId: "o-1", phone: "555", ...row });
      expect(await stores.table.findMany()).toHaveLength(1);
      return [...stores.retained].sort();
    };
    const bo = await keyOf("bo");
    const cy = await keyOf("cy");
    expect(await notedOf({ customerId: "bo", phone__key: bo, phone__from: from })).toEqual(["ana"]);
    expect(
      await notedOf({ customerId: "bo", phone__key: `retained:${bo}`, phone__from: from }),
    ).toEqual(["ana"]);
    expect(
      await notedOf({ customerId: "cy", phone__key: `retained:${cy}`, phone__from: from }),
    ).toEqual(["ana", "cy"]);
    expect(
      await notedOf({ customerId: "cy", phone__key: `retained:${cy}`, phone__from: null }),
    ).toEqual(["cy"]);
  });

  it("notes whose rows a view that leaves out nobody read, and fetches the keys of every person a row names", async () => {
    const { stores, keys } = await clientOver(
      [
        { orderId: "o-1", customerId: "ana", phone: "1" },
        { orderId: "o-2", note: null },
      ],
      [],
    );
    const all = stores("all");
    await all.client.all("");
    expect(all.persons).toEqual(["ana"]);
    expect(keys.fetches.at(-1)).toEqual(["ana"]);
  });
});
