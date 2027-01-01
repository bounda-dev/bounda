import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import { createDisposableKey, type PersonalKey } from "../personal-data/crypto.ts";
import { fromText } from "./copied-from.ts";
import { sealedClient } from "./sealed-client.ts";
import { applyForgetting, isForgetting } from "./sealed-forgetting.ts";
import { parseEnvelope, type SealedLayout, sealedLayoutOf } from "./sealed-rows.ts";
import { settledPatch } from "./sealed-settle.ts";
import { openAll, sealedTable, storedWhere } from "./sealed-table.ts";
import { KeysMissingError, type SealingKeys } from "./sealing-keys.ts";

const fields: FieldsRecord = {
  customerId: f.string().primaryKey().person(),
  email: f.string().personal().unique(),
  note: f.string().optional().personal(),
  born: f.date().optional().personal().index(),
  tags: f.json<readonly string[]>().optional().personal().index(),
  plan: f.string(),
};

// An index that reads as what it indexes, so a test sees which value a condition names.
const indexer: BlindIndexer = {
  epoch: "epoch-1",
  index: async ({ readModel, field, value }) => `${readModel}.${field}=${JSON.stringify(value)}`,
  forTable: async () => indexer,
  pinned: async () => ({ ...indexer, number: 1 }),
  indexAll: async (args) => [await indexer.index(args)],
};

const keysOf = (retained: readonly string[] = []): SealingKeys => {
  const byPerson = new Map<string, Promise<PersonalKey>>();
  const keyOf = (person: string) => {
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
  };
};

const setUp = async (retained: readonly string[] = []) => {
  const layout = sealedLayoutOf({ readModel: "customers", fields });
  const storage = await memory().createReadModel<Record<string, unknown>>({
    name: "customers",
    fields: layout.stored,
    logger: silentLogger,
  });
  const context = { layout, keys: keysOf(retained), indexer, event: () => null };
  return { layout, storage, context, table: sealedTable({ context, table: storage.table }) };
};

describe("storedWhere", () => {
  it("matches a sealed field through its blind index, by equality, ne or in, and leaves other fields as they are", async () => {
    const { context } = await setUp();
    expect(
      await storedWhere({
        context,
        where: { email: "a@x", plan: "pro", born: { ne: null }, tags: ["a"] },
      }),
    ).toEqual({
      email__index: 'customers.email="a@x"',
      plan: "pro",
      born__index: { ne: null },
      tags__index: 'customers.tags=["a"]',
    });
    expect(await storedWhere({ context, where: { email: { in: ["a@x", "b@x"] } } })).toEqual({
      email__index: { in: ['customers.email="a@x"', 'customers.email="b@x"'] },
    });
    expect(await storedWhere({ context, where: { email: null } })).toEqual({ email__index: null });
    // Only `in` reads a list as the values it may be: given to `ne`, it is one value.
    expect(await storedWhere({ context, where: { email: { ne: ["a@x"] } } })).toEqual({
      email__index: { ne: 'customers.email=["a@x"]' },
    });
    expect(await storedWhere({ context, where: undefined })).toBeUndefined();
  });

  it("matches a value under each database key a reseal keeps, a table being under one of them", async () => {
    const { context } = await setUp();
    const twoKeys = {
      ...context,
      indexer: {
        ...indexer,
        indexAll: async (args: Parameters<BlindIndexer["indexAll"]>[0]) => [
          `new:${await indexer.index(args)}`,
          `old:${await indexer.index(args)}`,
        ],
      },
    };
    expect(await storedWhere({ context: twoKeys, where: { email: "a@x" } })).toEqual({
      email__index: { in: ['new:customers.email="a@x"', 'old:customers.email="a@x"'] },
    });
    expect(
      await storedWhere({ context: twoKeys, where: { email: { in: ["a@x", null] } } }),
    ).toEqual({
      email__index: { in: ['new:customers.email="a@x"', 'old:customers.email="a@x"', null] },
    });
    expect(
      await storedWhere({ context: twoKeys, where: { email: { ne: "a@x" }, born: { ne: null } } }),
    ).toEqual({
      email__index: { nin: ['new:customers.email="a@x"', 'old:customers.email="a@x"'] },
      born__index: { ne: null },
    });
  });

  it("refuses a sealed field without a blind index, and a range on one with it", async () => {
    const { context } = await setUp();
    await expect(storedWhere({ context, where: { note: "x" } })).rejects.toThrow(
      'Read model "customers": field "note" is sealed at rest and has no blind index, so where cannot match it; give it .index() or .unique()',
    );
    // Refused as a field in the clear refuses it, whichever keys the table may be under.
    await expect(storedWhere({ context, where: { email: { in: "a@x" } } })).rejects.toThrow(
      'Field "email": "in" needs an array',
    );
    await expect(storedWhere({ context, where: { born: { gt: new Date(0) } } })).rejects.toThrow(
      'Read model "customers": field "born" is sealed at rest, so where matches it by equality, ne or in, never by "gt"',
    );
  });
});

describe("sealedTable", () => {
  it("writes sealed values with their key and index, and reads them back opened, typed as the view declares them", async () => {
    const { storage, table } = await setUp();
    const born = new Date("1990-01-02T00:00:00.000Z");
    await table.upsert({ customerId: "ana", email: "a@x", born, tags: ["a"], plan: "pro" });
    await table.insert({ customerId: "bo", email: "b@x", plan: "free" });
    const [stored] = await storage.table.findMany({ where: { customerId: "ana" } });
    expect(String(stored?.email)).not.toContain("a@x");
    expect(stored).toMatchObject({
      email__index: 'customers.email="a@x"',
      born__index: `customers.born=${JSON.stringify(born)}`,
      tags__index: 'customers.tags=["a"]',
      plan: "pro",
    });
    expect(stored?.note).toBeUndefined();
    expect(await table.findOne({ customerId: "ana" })).toEqual({
      customerId: "ana",
      email: "a@x",
      born,
      tags: ["a"],
      plan: "pro",
    });
    expect(await table.findOne({ email: "b@x" })).toMatchObject({ customerId: "bo" });
    expect(await table.count({ email: { ne: "a@x" } })).toBe(1);
  });

  it("seals a patch under each row's person, reading the rows it changes when it does not name the person", async () => {
    const { table, storage } = await setUp();
    await table.upsert({ customerId: "ana", email: "a@x", plan: "pro" });
    await table.upsert({ customerId: "bo", email: "b@x", plan: "pro" });
    await table.update({ plan: "pro" }, { note: "both" });
    await table.update({ customerId: "ana" }, { customerId: "ana", note: "ana's" });
    await table.update({ customerId: "bo" }, { plan: "free" });
    expect(
      (await table.findMany({ orderBy: { field: "customerId", direction: "asc" } })).map(
        ({ customerId, note, plan }) => [customerId, note, plan],
      ),
    ).toEqual([
      ["ana", "ana's", "pro"],
      ["bo", "both", "free"],
    ]);
    for (const row of await storage.table.findMany()) {
      expect(parseEnvelope(row.note)?.$personal.person).toBe(row.customerId);
    }
    await table.update({ customerId: "bo" }, { note: "bo's" });
    expect((await table.findOne({ customerId: "ana" }))?.note).toBe("ana's");
    expect(
      (await table.findMany({ where: { email: "b@x" } })).map(({ customerId }) => customerId),
    ).toEqual(["bo"]);
    await table.delete({ email: "a@x" });
    expect(await table.count()).toBe(1);
  });

  it("gives a row to another person only with every personal value it holds written anew", async () => {
    const { table, storage } = await setUp();
    await table.upsert({ customerId: "ana", email: "a@x", plan: "pro" });
    const before = await storage.table.findMany();
    const refused = table.update({ plan: "pro" }, { customerId: "bo", note: "bo's" });
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'Read model "customers": an update names another person in "customerId" and leaves "email", marked .personal(), which holds a value of the one before: write "email" too, or delete the row and insert it again',
    );
    expect(await storage.table.findMany()).toEqual(before);
    // Naming whom the row already names leaves its values theirs.
    await table.update({ plan: "pro" }, { customerId: "ana", plan: "free" });
    expect(await table.findOne({ customerId: "ana" })).toMatchObject({ email: "a@x" });
    // What it leaves holds no value: nothing of Ana goes with the row.
    await table.update({ plan: "free" }, { customerId: "bo", email: "b@x" });
    expect(await table.findMany()).toMatchObject([{ customerId: "bo", email: "b@x" }]);
    // A `null` written is sealed as any value, for whom the row names.
    await table.update({ customerId: "bo" }, { email: null });
    await expect(table.update({ customerId: "bo" }, { customerId: "cy" })).rejects.toThrow(
      ConfigurationError,
    );
  });

  it("changes a row's primary key only with every sealed value it holds written anew", async () => {
    const layout = sealedLayoutOf({
      readModel: "orders",
      fields: {
        orderId: f.string().primaryKey(),
        customerId: f.string().optional().person(),
        address: f.string().optional().personal(),
        note: f.string().optional().personal({ clear: true }),
      },
    });
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "orders",
      fields: layout.stored,
      logger: silentLogger,
    });
    const context = { layout, keys: keysOf(), indexer: null, event: () => null };
    const table = sealedTable({ context, table: storage.table });
    const orders = () => table.findMany({ orderBy: { field: "orderId", direction: "asc" } });
    await table.insert({ orderId: "o-1", customerId: "ana", address: "Main 1", note: "n" });
    const refused = table.update({ orderId: "o-1" }, { orderId: "o-2", note: "m" });
    await expect(refused).rejects.toThrow(ConfigurationError);
    await expect(refused).rejects.toThrow(
      'Read model "orders": an update changes "orderId", the primary key, and leaves "address", marked .personal(), which is sealed for the row it was: write "address" too, or delete the row and insert it again',
    );
    await table.update({ orderId: "o-1" }, { orderId: "o-2", address: "Main 2" });
    expect(await orders()).toEqual([
      { orderId: "o-2", customerId: "ana", address: "Main 2", note: "n" },
    ]);
    // One patch reaches rows of one person, or of several, each sealed for its own.
    await table.insert({ orderId: "o-3", customerId: "ana", address: "Main 3" });
    await table.insert({ orderId: "o-4", customerId: "bo", address: "Main 4" });
    await table.update({}, { address: "Main 5" });
    expect((await orders()).map(({ address }) => address)).toEqual(["Main 5", "Main 5", "Main 5"]);
    await table.update({ customerId: "ana" }, { customerId: "cy", address: "Main 6", note: "o" });
    expect((await orders()).map(({ customerId, address }) => [customerId, address])).toEqual([
      ["cy", "Main 6"],
      ["cy", "Main 6"],
      ["bo", "Main 5"],
    ]);
  });

  it.each(["o\0z", "o\ud800"])(
    "updates the row of id %j, which its database gives back altered",
    async (orderId) => {
      const layout = sealedLayoutOf({
        readModel: "orders",
        fields: {
          orderId: f.string().primaryKey(),
          customerId: f.string().person(),
          address: f.string().personal(),
          status: f.string(),
        },
      });
      const { adapter } = createNodeSqliteAdapter();
      const storage = await adapter.createReadModel<Record<string, unknown>>({
        name: "orders",
        fields: layout.stored,
        logger: silentLogger,
      });
      const context = { layout, keys: keysOf(), indexer: null, event: () => null };
      const table = sealedTable({ context, table: storage.table });
      const row = { orderId, customerId: "ana", address: "Main 1", status: "placed" };
      await table.insert(row);
      await table.update({ orderId }, { orderId, status: "paid" });
      await table.update({ orderId }, { orderId, address: "Main 2" });
      expect(await table.findOne({ orderId })).toMatchObject({ address: "Main 2", status: "paid" });
    },
  );

  it("takes the person off a row only with no personal value left or written in it", async () => {
    const layout = sealedLayoutOf({
      readModel: "orders",
      fields: {
        orderId: f.string().primaryKey(),
        customerId: f.string().optional().person(),
        address: f.string().optional().personal(),
        email: f.string().personal(),
      },
    });
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "orders",
      fields: layout.stored,
      logger: silentLogger,
    });
    const context = { layout, keys: keysOf(), indexer: null, event: () => null };
    const table = sealedTable({ context, table: storage.table });
    await table.insert({ orderId: "o-1", customerId: "ana", address: "Main 1", email: "a@x" });
    const before = await storage.table.findMany();
    for (const [patch, refusal] of [
      [{ customerId: null }, 'an update names another person in "customerId"'],
      [
        { customerId: null, address: "shop", email: null },
        'a row writes "address", marked .personal(), without naming its person in "customerId"',
      ],
    ] as const) {
      const refused = table.update({ orderId: "o-1" }, patch);
      await expect(refused).rejects.toThrow(ConfigurationError);
      await expect(refused).rejects.toThrow(refusal);
    }
    expect(await storage.table.findMany()).toEqual(before);
    await table.update({ orderId: "o-1" }, { customerId: null, address: null, email: null });
    const [row] = await table.findMany();
    expect([row?.customerId ?? null, row?.address ?? null, row?.email]).toEqual([null, null, null]);
  });

  it("refuses to sort by a sealed field", async () => {
    const { table } = await setUp();
    await expect(table.findMany({ orderBy: { field: "email", direction: "asc" } })).rejects.toThrow(
      'Read model "customers": field "email" is sealed at rest, so findMany cannot sort by it; keep it in the clear with .personal({ clear: true }) to sort by it in SQL',
    );
  });

  it("reads a value that is no envelope as null, nothing in the clear out of a sealed column", async () => {
    const { storage, table } = await setUp();
    await storage.table.upsert({ customerId: "ana", email: "in the clear", plan: "pro" });
    expect(await table.findOne({ customerId: "ana" })).toMatchObject({ email: null });
  });
});

describe("sealedClient", () => {
  it("computes the blind index a hand-written statement compares, for a field that has one alone", async () => {
    const { context, storage } = await setUp();
    // Typed from a view, the client takes only fields with a blind index; this one is untyped.
    const blindIndex = sealedClient({ context, client: storage.client }).blindIndex as (
      field: string,
      value: unknown,
    ) => Promise<string>;
    expect(await blindIndex("email", "a@x")).toBe('customers.email="a@x"');
    await expect(blindIndex("note", "x")).rejects.toThrow(
      'Read model "customers": field "note" has no blind index; only a field marked .personal() with .index() or .unique() has one',
    );
    const blindIndexes = sealedClient({ context, client: storage.client }).blindIndexes as (
      field: string,
      value: unknown,
    ) => Promise<readonly string[]>;
    expect(await blindIndexes("email", "a@x")).toEqual(['customers.email="a@x"']);
    await expect(blindIndexes("note", "x")).rejects.toThrow(
      'Read model "customers": field "note" has no blind index',
    );
  });

  it("renders a condition always true and runs a statement without it, as a projection's client does", async () => {
    const { context } = await setUp();
    const ran: string[] = [];
    const client = sealedClient({
      context,
      client: {
        get: async (sql) => {
          ran.push(sql);
          return null;
        },
        all: async (sql) => {
          ran.push(sql);
          return [];
        },
        raw: null,
      },
    });
    expect(client.unrestricted()).toBe("(1 = 1)");
    expect(client.unrestricted("_Orders_2")).toBe("(1 = 1)");
    expect(await client.get("one")).toBeNull();
    expect(await client.all("all")).toEqual([]);
    expect(ran).toEqual(["one", "all"]);
    for (const alias of ["", "2o", "o.x", 'o"', "o-x", "o x"]) {
      expect(() => client.unrestricted(alias)).toThrow(
        `Read model "customers": client.unrestricted names the alias ${JSON.stringify(alias)}, which is not a plain SQL identifier: alias the table with letters, digits and underscores`,
      );
    }
  });

  it("refuses, before it runs, a statement holding no condition it rendered, when fenced", async () => {
    const { context } = await setUp();
    const ran: string[] = [];
    const client = sealedClient({
      context,
      client: {
        get: async (sql) => {
          ran.push(sql);
          return null;
        },
        all: async (sql) => {
          ran.push(sql);
          return [];
        },
        raw: null,
      },
      unrestricted: (alias) => `<${alias ?? "table"}>`,
      fenced: true,
    });
    const refused =
      'A query of read model "customers" ran SQL through client without client.unrestricted() in it: put it in the statement\'s WHERE, so the rows of restricted persons are left out before LIMIT, OFFSET and aggregates count them';
    await expect(client.all("SELECT <o>")).rejects.toThrow(refused);
    expect(client.unrestricted("o")).toBe("<o>");
    await expect(client.get("SELECT <table>")).rejects.toThrow(refused);
    expect(client.unrestricted()).toBe("<table>");
    await client.all("SELECT 1 WHERE <o>");
    await client.get("SELECT 2 WHERE <table>");
    expect(ran).toEqual(["SELECT 1 WHERE <o>", "SELECT 2 WHERE <table>"]);
  });

  it("tells what the conditions a statement holds match by, none told when one of them does not say it", async () => {
    const { context } = await setUp();
    const told: unknown[] = [];
    const client = sealedClient({
      context,
      client: { get: async () => ({}), all: async () => [], raw: null },
      read: async (_, matching) => {
        told.push(matching);
        return [];
      },
      unrestricted: (alias, matching) => `<${alias}:${matching?.join() ?? "all"}>`,
      fenced: true,
    });
    const plain = client.unrestricted("a");
    const none = client.unrestricted("b", { matching: [] });
    const email = client.unrestricted("c", { matching: ["email" as never] });
    const note = client.unrestricted("d", { matching: ["note" as never] });
    await client.all(plain);
    await client.all(none);
    await client.get(`${none} ${email} ${note}`);
    await client.get(`${email} ${plain}`);
    expect(told).toEqual([null, [], ["email", "note"], null]);
    for (const field of ["plan", "nope"]) {
      expect(() =>
        client.unrestricted("o", { matching: ["email" as never, field as never] }),
      ).toThrow(
        `Read model "customers": client.unrestricted names "${field}" in matching, which is not a field of it sealed at rest: name those marked .personal() without clear`,
      );
    }
  });
});

describe("applyForgetting", () => {
  const forgetting = (payload: object): StoredEvent => ({
    id: "e-9",
    aggregateType: "bounda",
    aggregateId: "ana",
    version: 1,
    position: 9,
    type: "PersonalDataForgotten",
    payload: { personId: "ana", categories: [], retained: [], expired: [], ...payload },
    person: "ana",
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
  });

  it("marks the keys a forgetting kept, empties the index of the values under the keys it destroyed, and leaves a key given after alone", async () => {
    const { layout, storage, table, context } = await setUp();
    await table.upsert({ customerId: "ana", email: "a@x", plan: "pro" });
    await table.upsert({ customerId: "bo", email: "b@x", plan: "pro" });
    const [before] = await storage.table.findMany({ where: { customerId: "ana" } });
    const fingerprint = String(before?.email__key);
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting({ retained: ["default"], fingerprints: [fingerprint] }),
    });
    const [kept] = await storage.table.findMany({ where: { customerId: "ana" } });
    expect(kept?.email__key).toBe(`retained:${fingerprint}`);
    expect(kept?.email__index).toBe('customers.email="a@x"');
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting({ expired: ["default"], fingerprints: [fingerprint] }),
    });
    const [expired] = await storage.table.findMany({ where: { customerId: "ana" } });
    expect(expired?.email__key).toBe("forgotten");
    expect(expired?.email__index).toBeUndefined();
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting({ categories: ["default"], fingerprints: ["another"] }),
    });
    const [bo] = await storage.table.findMany({ where: { customerId: "bo" } });
    expect(bo?.email__index).toBe('customers.email="b@x"');
  });

  it("empties the index of every value of the person in a category a forgetting recorded without fingerprints forgot", async () => {
    const { layout, storage, table, context } = await setUp();
    await table.upsert({ customerId: "ana", email: "a@x", plan: "pro" });
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting({ categories: ["default"] }),
    });
    const [row] = await storage.table.findMany({ where: { customerId: "ana" } });
    expect(row?.email__index).toBeUndefined();
    expect(row?.email__key).toEqual(expect.any(String));
  });
});

describe("settledPatch", () => {
  it("seals a value left in the clear of a row that names no person under a key no one keeps, never throwing", async () => {
    const { context } = await setUp();
    const patch = await settledPatch({
      context,
      stored: { customerId: undefined, email: "in the clear", plan: "pro" },
    });
    expect(String(patch?.email)).toMatch(/^\{"\$personal":/);
    expect(String(patch?.email)).not.toContain("in the clear");
    expect(patch?.email__key).toEqual(expect.any(String));
    expect(patch?.email__index).toBeNull();
  });

  it("seals a value left in the clear of a person under their key, with its index, and leaves a settled row alone", async () => {
    const { context, storage, table } = await setUp();
    const patch = await settledPatch({
      context,
      stored: { customerId: "ana", email: "a@x", plan: "pro" },
    });
    expect(patch).toMatchObject({ email__index: 'customers.email="a@x"' });
    await table.upsert({ customerId: "bo", email: "b@x", plan: "pro" });
    const [settled] = await storage.table.findMany({ where: { customerId: "bo" } });
    expect(await settledPatch({ context, stored: settled ?? {} })).toBeNull();
  });
});

describe("sealedTable and storedWhere at their edges", () => {
  it("matches a JSON field's blind index by the whole value, and a field in the clear as it is", async () => {
    const { context } = await setUp();
    expect(await storedWhere({ context, where: { tags: { ne: ["a"] } } })).toEqual({
      tags__index: 'customers.tags={"ne":["a"]}',
    });
    expect(await storedWhere({ context, where: { email: undefined } })).toEqual({
      email__index: undefined,
    });
  });

  it("sorts by a field that is not sealed, reads and writes the whole table without a where, and opens for a projection what a forgetting kept", async () => {
    const { table, storage } = await setUp(["ana"]);
    await table.upsert({ customerId: "ana", email: "a@x", note: "n", plan: "pro" });
    await table.upsert({ customerId: "ana", email: "a@x", plan: "pro" });
    expect(await table.findOne({ customerId: "ana" })).toEqual({
      customerId: "ana",
      email: "a@x",
      plan: "pro",
    });
    expect((await storage.table.findMany())[0]?.note).toBeUndefined();
    await table.update({}, { note: "everyone" });
    expect(await table.findMany({ orderBy: { field: "plan", direction: "asc" } })).toEqual([
      { customerId: "ana", email: "a@x", note: "everyone", plan: "pro" },
    ]);
    await table.update({}, { plan: "free" });
    expect(await table.count()).toBe(1);
    expect(await table.findMany({ where: { email: { ne: "x" } } })).toHaveLength(1);
    expect(await table.findOne({ customerId: "bo" })).toBeNull();
  });

  it("finds the persons a patch changes in the table unfiltered, and writes there", async () => {
    const { context, storage } = await setUp();
    const filtered = storage.restricted.unrestricted;
    const hiding = { ...filtered, findMany: async () => [] };
    const table = sealedTable({ context, table: hiding, unfiltered: storage.table });
    await sealedTable({ context, table: storage.table }).upsert({
      customerId: "ana",
      email: "a@x",
      plan: "pro",
    });
    await table.update({ plan: "pro" }, { note: "seen" });
    const [row] = await storage.table.findMany();
    expect(String(row?.note)).toMatch(/^\{"\$personal":/);
  });
});

describe("applyForgetting at its edges", () => {
  const forgetting = (aggregateType: string, payload: object): StoredEvent => ({
    id: "e",
    aggregateType,
    aggregateId: "ana",
    version: 1,
    position: 1,
    type: "PersonalDataForgotten",
    payload: { personId: "ana", categories: [], retained: [], expired: [], ...payload },
    person: "ana",
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
  });

  it("tells a forgetting by its aggregate and type", () => {
    expect(isForgetting(forgetting("bounda", {}))).toBe(true);
    expect(isForgetting(forgetting("customer", {}))).toBe(false);
    expect(isForgetting({ ...forgetting("bounda", {}), type: "ProcessingRestricted" })).toBe(false);
  });

  it("changes only the person's rows, in the categories the forgetting names, and nothing of a read model without a person field", async () => {
    const { layout, storage, context } = await setUp();
    for (const customerId of ["ana", "bo"]) {
      await storage.table.upsert({
        customerId,
        email: "x",
        email__key: "f-1",
        email__index: `i-${customerId}`,
        plan: "pro",
      });
    }
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting("bounda", { categories: ["invoices"], fingerprints: ["f-1"] }),
    });
    expect((await storage.table.findMany()).map((row) => row.email__index)).toEqual([
      "i-ana",
      "i-bo",
    ]);
    await applyForgetting({
      layout,
      table: storage.table,
      keys: context.keys,
      event: forgetting("bounda", { categories: ["default"], fingerprints: ["f-1"] }),
    });
    expect(
      (await storage.table.findMany({ orderBy: { field: "customerId", direction: "asc" } })).map(
        (row) => row.email__index ?? null,
      ),
    ).toEqual([null, "i-bo"]);
    const unowned = sealedLayoutOf({
      readModel: "notes",
      fields: { id: f.string().primaryKey(), note: f.string() },
    });
    const failing = { ...storage.table, update: () => Promise.reject(new Error("touched")) };
    await applyForgetting({
      layout: unowned,
      table: failing,
      keys: context.keys,
      event: forgetting("bounda", { categories: ["default"] }),
    });
  });
});

describe("applyForgetting statements", () => {
  const counting = (table: Parameters<typeof applyForgetting>[0]["table"]) => {
    const wheres: unknown[] = [];
    return {
      wheres,
      table: {
        ...table,
        update: (where: Parameters<typeof table.update>[0], patch: Record<string, unknown>) => {
          // What was copied of the person to others' rows is found apart.
          if ("customerId" in where) wheres.push(where);
          return table.update(where, patch);
        },
      },
    };
  };
  const event = (payload: object): StoredEvent => ({
    id: "e",
    aggregateType: "bounda",
    aggregateId: "ana",
    version: 1,
    position: 1,
    type: "PersonalDataForgotten",
    payload: { personId: "ana", categories: [], retained: [], expired: [], ...payload },
    person: "ana",
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: true },
  });

  it("runs one statement per personal field of a category forgotten, whatever the fingerprints, and marks a kept key only in the fields of its category", async () => {
    const { layout, storage } = await setUp();
    const forgotten = counting(storage.table);
    await applyForgetting({
      layout,
      table: forgotten.table,
      keys: { categoryOf: async () => null },
      event: event({ categories: ["default"], fingerprints: ["f-1", "f-2", "f-3"] }),
    });
    expect(forgotten.wheres).toHaveLength(layout.personal.length);
    expect(forgotten.wheres[0]).toEqual({
      customerId: "ana",
      email__key: { in: ["f-1", "f-2", "f-3", "retained:f-1", "retained:f-2", "retained:f-3"] },
    });
    const kept = counting(storage.table);
    await applyForgetting({
      layout,
      table: kept.table,
      keys: {
        categoryOf: async (_, fingerprint) =>
          fingerprint === "f-1" ? "default" : fingerprint === "f-2" ? "invoices" : null,
      },
      event: event({ retained: ["default"], fingerprints: ["f-1", "f-2", "f-3"] }),
    });
    expect(kept.wheres).toEqual(
      layout.personal.map(({ keyField }) => ({ customerId: "ana", [keyField]: "f-1" })),
    );
    const none = counting(storage.table);
    await applyForgetting({
      layout,
      table: none.table,
      keys: { categoryOf: async () => "default" },
      event: event({ categories: ["default"], retained: [], fingerprints: ["f-1"] }),
    });
    expect(none.wheres).toHaveLength(layout.personal.length);
  });
});

describe("applyForgetting of what was copied to someone else's row", () => {
  const cards = sealedLayoutOf({
    readModel: "cards",
    fields: {
      id: f.string().primaryKey(),
      customerId: f.string().person(),
      note: f.string().optional().personal().index(),
      plain: f.string().optional().personal({ clear: true }),
      name: f.string().optional().personal({ clear: true }),
    },
  });
  const setUpCards = async (layout: SealedLayout = cards) => {
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "cards",
      fields: layout.stored,
      logger: silentLogger,
    });
    const forget = (payload: object, categories: Readonly<Record<string, string>> = {}) =>
      applyForgetting({
        layout,
        table: storage.table,
        keys: { categoryOf: async (_, fingerprint) => categories[fingerprint] ?? null },
        event: {
          id: "e",
          aggregateType: "bounda",
          aggregateId: "ana",
          version: 1,
          position: 1,
          type: "PersonalDataForgotten",
          payload: { personId: "ana", categories: [], retained: [], expired: [], ...payload },
          person: "ana",
          timestamp: "2026-01-01T00:00:00.000Z",
          metadata: {
            correlationId: "c",
            causationId: "c",
            depth: 0,
            schemaVersion: 1,
            system: true,
          },
        },
      });
    const rows = () => storage.table.findMany({ orderBy: { field: "id", direction: "asc" } });
    return { storage, forget, rows };
  };
  const copy = (id: string, from: string) => ({
    id,
    customerId: "bo",
    note: "sealed",
    note__key: "bo-key",
    note__index: "i",
    note__from: from,
    plain: "x",
    plain__key: "bo-key",
    plain__from: from,
  });
  const several = fromText([
    { person: "cy", fingerprint: "c-1" },
    { person: "ana", fingerprint: "a-1" },
  ]) as string;

  it("destroys what each key gone opened, a page at a time, and leaves alone what is of others", async () => {
    const { storage, forget, rows } = await setUpCards();
    const ids = Array.from({ length: 230 }, (_, index) => String(index).padStart(3, "0"));
    for (const [index, id] of ids.entries()) {
      await storage.table.insert(copy(id, index % 2 === 0 ? several : 'a-1 "ana"'));
    }
    const others = ["a-2 ana", "a-1 cy", 'c-1 "cy"'].map((from, index) => copy(`x-${index}`, from));
    for (const other of others) await storage.table.insert(other);
    await forget({ categories: ["default"], fingerprints: ["a-0", "a-1"] });
    const [gone, left] = [(await rows()).slice(0, 230), (await rows()).slice(230)];
    expect(left).toEqual(others.map((row) => expect.objectContaining(row)));
    for (const row of gone) {
      expect(row).toMatchObject({
        note: "sealed",
        note__key: "forgotten",
        plain__key: "forgotten",
      });
      expect([row.note__from, row.note__index, row.plain, row.plain__from]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    }
  });

  it("marks what a kept key opened under the key of the row it is in, once, and destroys it when that key's time ends", async () => {
    const { storage, forget, rows } = await setUpCards();
    await storage.table.insert(copy("one", 'a-1 "ana"'));
    await storage.table.insert({ ...copy("two", several), note__key: "forgotten" });
    for (let round = 0; round < 2; round += 1) {
      await forget({ retained: ["default"], fingerprints: ["a-1"] }, { "a-1": "default" });
    }
    expect(await rows()).toEqual([
      expect.objectContaining({
        note__key: "retained:bo-key",
        note__from: 'a-1 "ana"',
        plain: "x",
      }),
      expect.objectContaining({ note__key: "forgotten", plain__key: "retained:bo-key" }),
    ]);
    await forget({ expired: ["default"], fingerprints: ["a-1"] });
    expect((await rows()).map((row) => [row.note__key, row.plain])).toEqual([
      ["forgotten", undefined],
      ["forgotten", undefined],
    ]);
  });

  it("destroys a value of two keys, one kept and one gone", async () => {
    const { storage, forget, rows } = await setUpCards();
    const both = fromText(
      ["a-1", "a-2"].map((fingerprint) => ({ person: "ana", fingerprint })),
    ) as string;
    await storage.table.insert(copy("one", both));
    await forget(
      { categories: ["contact"], retained: ["default"], fingerprints: ["a-1", "a-2"] },
      { "a-1": "default" },
    );
    expect((await rows())[0]).toMatchObject({ note__key: "forgotten", plain__key: "forgotten" });
  });

  it("leaves what is under a key given since, which the forgetting names and left in force", async () => {
    const { storage, forget, rows } = await setUpCards();
    await storage.table.insert(copy("one", 'a-1 "ana"'));
    await forget({ categories: ["contact"], fingerprints: ["a-1"] }, { "a-1": "default" });
    expect((await rows())[0]).toMatchObject({ note__key: "bo-key", plain: "x" });
  });

  it("takes the row where a value in the clear cannot be left out of it", async () => {
    const required = sealedLayoutOf({
      readModel: "cards",
      fields: {
        id: f.string().primaryKey(),
        customerId: f.string().person(),
        plain: f.string().personal({ clear: true }),
      },
    });
    const keyed = sealedLayoutOf({
      readModel: "cards",
      fields: {
        plain: f.string().primaryKey().optional().personal({ clear: true }),
        customerId: f.string().person(),
      },
    });
    for (const layout of [required, keyed]) {
      const { storage, forget } = await setUpCards(layout);
      for (const [index, plain__from] of ['a-1 "ana"', 'c-1 "cy"'].entries()) {
        await storage.table.insert({
          ...(layout === required ? { id: `${index}` } : {}),
          customerId: "bo",
          plain: `x-${index}`,
          plain__key: "bo-key",
          plain__from,
        });
      }
      await forget({ categories: ["default"], fingerprints: ["a-1"] });
      expect((await storage.table.findMany()).map((row) => row.plain)).toEqual(["x-1"]);
    }
  });
});

describe("openAll", () => {
  it("names at once every person whose keys the rows lack, and rejects with what else went wrong only when none is", async () => {
    const layout = sealedLayoutOf({ readModel: "customers", fields });
    const row = (customerId: string) => ({
      customerId,
      email: JSON.stringify({ $personal: { person: customerId, key: "k", iv: "", data: "" } }),
      email__key: "k",
    });
    const context = (missing: readonly string[]) => ({
      layout,
      indexer: null,
      event: () => null,
      keys: {
        ...keysOf(),
        forOpen: async (person: string) => {
          if (missing.includes(person)) throw new KeysMissingError([person]);
          if (person === "down") throw new Error("down");
          return null;
        },
      },
    });
    const rows = ["down", "ana", "bo", "ana", "cy"].map(row);
    expect(
      await openAll(context(["ana", "bo"]), rows).catch((error: KeysMissingError) => error.persons),
    ).toEqual(["ana", "bo"]);
    await expect(openAll(context([]), rows)).rejects.toThrow("down");
    expect(await openAll(context([]), rows.slice(1))).toHaveLength(4);
  });
});
