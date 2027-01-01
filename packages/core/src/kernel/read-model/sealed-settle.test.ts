import { describe, expect, it } from "vitest";
import { SealedElsewhereError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { DatabaseIndexer } from "../personal-data/blind-index.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { createDisposableKey, type PersonalKey, seal, unseal } from "../personal-data/crypto.ts";
import { rowPlaces } from "../personal-data/places.ts";
import { eachPerson } from "../test-support.ts";
import { parseEnvelope, sealedLayoutOf } from "./sealed-rows.ts";
import {
  layoutDigest,
  settledMark,
  settledPatch,
  settlePage,
  settleUnsettled,
} from "./sealed-settle.ts";
import { openReadModelSealing, settleReadModels } from "./sealing.ts";
import type { SealingKeys } from "./sealing-keys.ts";

const fields: FieldsRecord = {
  customerId: f.string().primaryKey().optional().person(),
  email: f.string().personal().index(),
  born: f.date().optional().personal(),
  tags: f.json<readonly string[]>().optional().personal(),
  joined: f.date().optional().personal({ clear: true }),
  phone: f.string().personal({ clear: true }),
  plan: f.string().optional(),
};

const indexer: DatabaseIndexer = {
  epoch: "epoch-1",
  index: async ({ field, value }) => `${field}=${JSON.stringify(value)}`,
  forTable: async () => indexer,
  pinned: async () => ({ ...indexer, number: 1 }),
  indexAll: async (args) => [await indexer.index(args)],
  held: async () => indexer,
};

interface Keys {
  readonly keys: SealingKeys;
  readonly keyOf: (person: string) => Promise<PersonalKey>;
}

// One key per person, those named in `retained` kept by a forgetting, those in `gone` destroyed.
const keysOf = (retained: readonly string[] = [], gone: readonly string[] = []): Keys => {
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
    keyOf,
    keys: {
      forWrite: (person) => (person === null ? createDisposableKey() : keyOf(person)),
      forCopy: keyOf,
      inPlaceOf: keyOf,
      forOpen: async (person, fingerprint) => {
        if (gone.includes(person)) return null;
        const key = await keyOf(person);
        return key.fingerprint === fingerprint ? key : null;
      },
      kept: async (person) => retained.includes(person),
      categoryOf: async (person, fingerprint) =>
        (await keyOf(person)).fingerprint === fingerprint ? "default" : null,
      keptAsMuch: async () => true,
    },
  };
};

const layout = sealedLayoutOf({ readModel: "customers", fields });
const contextOf = (keys: SealingKeys) => ({ layout, keys, indexer, event: () => null });

const sealedFor = async (field: string, key: PersonalKey, person: string, value: unknown) =>
  JSON.stringify(
    await seal({
      place: rowPlaces({ readModel: "customers", key: person, person })(field).place,
      key,
      person,
      category: "default",
      value,
    }),
  );

// Ana's value in Bo's row, as a projection that copied it there seals it.
const sealedForBoth = async ({
  source,
  own,
  value,
}: {
  readonly source: PersonalKey;
  readonly own: PersonalKey;
  readonly value: unknown;
}) => {
  const { place } = rowPlaces({ readModel: "customers", key: "bo", person: "bo" })("email");
  return sealedFor(
    "email",
    own,
    "bo",
    await seal({ key: source, place, person: "ana", category: "default", value }),
  );
};

describe("settledPatch", () => {
  it("seals values left in the clear in sealed fields as the field's type reads them, under the row's person", async () => {
    const { keys, keyOf } = keysOf();
    const key = await keyOf("ana");
    const patch = await settledPatch({
      context: contextOf(keys),
      stored: {
        customerId: "ana",
        email: "a@x",
        born: "1990-01-02T00:00:00.000Z",
        tags: '["a"]',
        phone: "555",
        phone__key: key.fingerprint,
      },
    });
    expect(patch).toMatchObject({
      email__key: key.fingerprint,
      email__index: 'email="a@x"',
      born__key: key.fingerprint,
      tags__key: key.fingerprint,
    });
    expect(patch).not.toHaveProperty("phone");
    expect(patch).not.toHaveProperty("born__index");
    const opened = async (field: string) => {
      const sealed = parseEnvelope(patch?.[field]);
      if (sealed === null) throw new Error(`"${field}" is not sealed`);
      return unseal({
        key,
        sealed,
        ...rowPlaces({ readModel: "customers", key: "ana", person: "ana" })(field),
      });
    };
    expect(await opened("born")).toBe("1990-01-02T00:00:00.000Z");
    expect(await opened("tags")).toEqual(["a"]);
    expect(await opened("email")).toBe("a@x");
  });

  it("keeps text that is no JSON as it is in a JSON field, and seals a non-string value as its JSON", async () => {
    const { keys } = keysOf();
    const patch = await settledPatch({
      context: contextOf(keys),
      stored: { customerId: "ana", email: 7, tags: "not json", phone: "555", phone__key: "k" },
    });
    expect(String(patch?.tags)).toMatch(/^\{"\$personal":/);
    expect(patch?.email__index).toBe('email="7"');
  });

  it("fills the key field of a sealed value from its envelope, marked when a forgetting kept the key, and its blind index when its key opens it", async () => {
    const { keys, keyOf } = keysOf(["bo"], ["cy"]);
    const ana = await keyOf("ana");
    const bo = await keyOf("bo");
    const cy = await keyOf("cy");
    const settle = async (person: string, key: PersonalKey) =>
      settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: person,
          email: await sealedFor("email", key, person, `${person}@x`),
          phone: "1",
          phone__key: "k",
        },
      });
    expect(await settle("ana", ana)).toEqual({
      email__key: ana.fingerprint,
      email__index: 'email="ana@x"',
    });
    expect(await settle("bo", bo)).toEqual({
      email__key: `retained:${bo.fingerprint}`,
      email__index: 'email="bo@x"',
    });
    expect(await settle("cy", cy)).toEqual({ email__key: "forgotten", email__index: null });
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "ana",
          email: await sealedFor("email", ana, "ana", "a@x"),
          email__key: ana.fingerprint,
          email__index: "set",
          phone: "1",
          phone__key: "k",
        },
      }),
    ).toBeNull();
  });

  it("opens an envelope in a field now kept in the clear, a date as a date, and leaves one whose key is gone in a field that needs a value", async () => {
    const { keys, keyOf } = keysOf([], ["cy"]);
    const ana = await keyOf("ana");
    const cy = await keyOf("cy");
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "ana",
          joined: await sealedFor("joined", ana, "ana", "2026-01-01T00:00:00.000Z"),
          phone: await sealedFor("phone", ana, "ana", "555"),
          email: await sealedFor("email", ana, "ana", "a@x"),
          email__key: ana.fingerprint,
          email__index: "set",
        },
      }),
    ).toEqual({
      joined: new Date("2026-01-01T00:00:00.000Z"),
      joined__key: ana.fingerprint,
      phone: "555",
      phone__key: ana.fingerprint,
    });
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "cy",
          joined: await sealedFor("joined", cy, "cy", "2026-01-01T00:00:00.000Z"),
          phone: await sealedFor("phone", cy, "cy", "555"),
          email: await sealedFor("email", cy, "cy", "c@x"),
          email__key: cy.fingerprint,
        },
      }),
    ).toEqual({ joined: null, joined__key: "forgotten", phone__key: "forgotten" });
  });

  it("gives a value in the clear of a field kept in the clear the key of its person, marked when a forgetting kept it", async () => {
    const { keys, keyOf } = keysOf(["bo"]);
    const bo = await keyOf("bo");
    const ana = await keyOf("ana");
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "bo",
          phone: "555",
          email: await sealedFor("email", bo, "bo", "b@x"),
          email__key: `retained:${bo.fingerprint}`,
          email__index: "set",
        },
      }),
    ).toEqual({ phone__key: `retained:${bo.fingerprint}` });
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "ana",
          phone: "555",
          phone__key: null,
          email: await sealedFor("email", ana, "ana", "a@x"),
          email__key: ana.fingerprint,
          email__index: "set",
        },
      }),
    ).toEqual({ phone__key: ana.fingerprint });
  });

  it("seals a value kept in the clear, its field sealed since, as its key field says: under the key kept, or one no one keeps when that is gone", async () => {
    const inForce = { ...(await createDisposableKey()), retained: false };
    const kept = { ...(await createDisposableKey()), retained: true };
    const keys = {
      ...keysOf().keys,
      forWrite: async (person: string | null) =>
        person === null ? createDisposableKey() : inForce,
      forOpen: async (_: string, fingerprint: string) =>
        [inForce, kept].find((one) => one.fingerprint === fingerprint) ?? null,
      inPlaceOf: async (_: string, [read]: readonly { readonly key: PersonalKey }[]) =>
        read?.key === kept ? kept : createDisposableKey(),
    } as SealingKeys;
    const noted = async (note: string | null, context: object = {}) => {
      const patch = await settledPatch({
        context: { ...contextOf(keys), ...context },
        stored: { customerId: "ana", email: "a@x", email__key: note, phone: "1", phone__key: "k" },
      });
      expect(parseEnvelope(patch?.email)?.$personal.person).toBe("ana");
      return patch?.email__key;
    };
    expect(await noted(`retained:${kept.fingerprint}`)).toBe(`retained:${kept.fingerprint}`);
    expect(await noted(inForce.fingerprint)).toBe(inForce.fingerprint);
    expect(await noted(null)).toBe(inForce.fingerprint);
    const gone = await noted("retained:gone");
    expect([inForce.fingerprint, kept.fingerprint, "retained:gone"]).not.toContain(gone);
    // Of what a projection wrote around the runtime, a key field says nothing.
    expect(await noted(`retained:${kept.fingerprint}`, { handlings: () => [] })).toBe(
      inForce.fingerprint,
    );
  });
});

const onElsewhere = (error: Error): void => {
  throw error;
};

describe("settling a table", () => {
  const setUp = async (rows: number) => {
    const { keys } = keysOf();
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "customers",
      fields: layout.stored,
      logger: silentLogger,
    });
    for (let index = 0; index < rows; index += 1) {
      const id = `c-${String(index).padStart(3, "0")}`;
      await storage.table.upsert({ customerId: id, email: `${id}@x`, phone: "1", phone__key: "k" });
    }
    return { storage, context: contextOf(keys) };
  };

  it("settles page after page in primary key order, each row by its key alone", async () => {
    const { storage, context } = await setUp(101);
    const first = await settlePage({
      context,
      table: storage.table,
      after: undefined,
      onElsewhere,
    });
    expect(first).toEqual({ last: "c-099", done: false });
    const stored = await storage.table.findMany({
      orderBy: { field: "customerId", direction: "asc" },
    });
    expect(stored.filter((row) => String(row.email).startsWith('{"$personal"'))).toHaveLength(100);
    expect(stored.at(-1)?.email).toBe("c-100@x");
    expect(
      await settlePage({ context, table: storage.table, after: first.last, onElsewhere }),
    ).toEqual({
      last: "c-100",
      done: true,
    });
    expect(
      (await storage.table.findMany()).every((row) => String(row.email).startsWith('{"$personal"')),
    ).toBe(true);
    expect(
      await settlePage({ context, table: storage.table, after: "c-100", onElsewhere }),
    ).toEqual({
      last: undefined,
      done: true,
    });
  });

  it("seals what a write around the runtime left, past one batch, each row by its key alone", async () => {
    const { storage, context } = await setUp(101);
    await storage.transact({
      subscriber: "projection:customers",
      wait: true,
      work: (transaction) => settleUnsettled({ context, transaction }),
    });
    const stored = await storage.table.findMany();
    expect(stored).toHaveLength(101);
    expect(stored.every((row) => String(row.email).startsWith('{"$personal"'))).toBe(true);
    expect(new Set(stored.map((row) => row.email)).size).toBe(101);
  });
});

describe("settleReadModels", () => {
  it("settles a read model once for a layout, waiting for the lock it could not take, and leaves one without personal fields alone", async () => {
    const { keys, keyOf } = keysOf();
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "customers",
      fields: layout.stored,
      logger: silentLogger,
    });
    await storage.table.upsert({ customerId: "ana", email: "a@x", phone: "1", phone__key: "k" });
    let refusals = 1;
    const busy = {
      ...storage,
      transact: (async (args) => {
        if (refusals > 0) {
          refusals -= 1;
          return { acquired: false };
        }
        return storage.transact(args);
      }) as typeof storage.transact,
    };
    const logged: string[] = [];
    const fieldsLogged: unknown[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string, fields?: unknown) => {
        logged.push(message);
        fieldsLogged.push(fields);
      },
    };
    const ana = await keyOf("ana");
    const sealing = {
      keys: eachPerson(async (person: string) =>
        person === "ana" ? [{ category: "default", key: ana, retainedSince: null }] : [],
      ),
      indexer,
      redactions: async () => [],
    };
    const plain = sealedLayoutOf({ readModel: "plans", fields: { plan: f.string().primaryKey() } });
    await settleReadModels({
      adapterOf: () => memory(),
      readModels: [
        { name: "customers", layout, storage: busy, projectionsByEvent: {} },
        { name: "plans", layout: plain, storage, projectionsByEvent: {} },
      ],
      sealing,
      logger,
    });
    expect(logged).toEqual(["read model settled"]);
    expect(fieldsLogged).toEqual([{ readModel: "customers" }]);
    const [row] = await storage.table.findMany();
    expect(String(row?.email)).toMatch(/^\{"\$personal":/);
    expect(row?.email__index).toBe('email="a@x"');
    expect(await storage.checkpointStore.get(settledMark("customers"))).toBe(
      layoutDigest({ layout, epoch: indexer.epoch }),
    );
    await settleReadModels({
      adapterOf: () => memory(),
      readModels: [{ name: "customers", layout, storage, projectionsByEvent: {} }],
      sealing,
      logger,
    });
    expect(logged).toEqual(["read model settled"]);
    void keys;
  });

  it("settles every other row past a value sealed for someone else, which it leaves and says", async () => {
    const { keyOf } = keysOf();
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "customers",
      fields: layout.stored,
      logger: silentLogger,
    });
    const ana = await keyOf("ana");
    const copied = await sealedFor("email", ana, "ana", "a@x");
    const rest = { phone: "1", phone__key: "k" };
    await storage.table.upsert({ customerId: "bo", email: copied, email__key: "k", ...rest });
    await storage.table.upsert({ customerId: "cy", email: "c@x", ...rest });
    const warnings: unknown[] = [];
    await settleReadModels({
      adapterOf: () => memory(),
      readModels: [{ name: "customers", layout, storage, projectionsByEvent: {} }],
      sealing: {
        keys: eachPerson(async (person: string) => [
          { category: "default", key: await keyOf(person), retainedSince: null },
        ]),
        indexer,
        redactions: async () => [],
      },
      logger: { ...silentLogger, warn: (_, fields) => warnings.push(fields) },
    });
    expect(warnings).toEqual([{ readModel: "customers", error: expect.any(SealedElsewhereError) }]);
    expect(await storage.table.findOne({ customerId: "bo" })).toMatchObject({ email: copied });
    expect((await storage.table.findOne({ customerId: "bo" }))?.email__index ?? null).toBeNull();
    expect((await storage.table.findOne({ customerId: "cy" }))?.email__index).toBe('email="c@x"');
  });

  it("gives an indexer only to read models with a blind index, and refuses one without keys", async () => {
    const indexer: DatabaseIndexer = {
      epoch: "e",
      index: () => Promise.reject(new Error("not asked")),
      forTable: () => Promise.reject(new Error("not asked")),
      pinned: () => Promise.reject(new Error("not asked")),
      indexAll: () => Promise.reject(new Error("not asked")),
      held: () => Promise.reject(new Error("not asked")),
    };
    const atRest = {
      seal: () => Promise.reject(new Error("not asked")),
      open: () => Promise.reject(new Error("not asked")),
      lookup: () => Promise.reject(new Error("not asked")),
    };
    const unindexed = sealedLayoutOf({
      readModel: "notes",
      fields: { id: f.string().primaryKey().person(), note: f.string().personal() },
    });
    const indexed = sealedLayoutOf({
      readModel: "notes",
      fields: { id: f.string().primaryKey().person(), note: f.string().personal().index() },
    });
    const scheduler = { get: () => Promise.reject(new Error("not asked")) };
    const sealing = (
      layout: typeof indexed,
      databaseKey: { indexer: typeof indexer; atRest: typeof atRest } | null,
    ) =>
      openReadModelSealing({
        layouts: [layout],
        keys: eachPerson(() => []),
        eventStore: { loadMany: async () => new Map() },
        acceptedDeclaration: { get: () => Promise.reject(new Error("not asked")) },
        categories: buildPersonalCategories({ module: undefined, retention: null }),
        databaseKey,
        scheduler,
      });
    expect((await sealing(unindexed, { indexer, atRest })).indexer).toBeNull();
    expect((await sealing(unindexed, null)).indexer).toBeNull();
    expect((await sealing(indexed, { indexer, atRest })).indexer).toBe(indexer);
    await expect(sealing(indexed, null)).rejects.toThrow("A read model keeps a blind index");
  });
});

describe("layoutDigest", () => {
  it("tells layouts apart by their personal fields, and is never 0", () => {
    const other = sealedLayoutOf({
      readModel: "customers",
      fields: { ...fields, email: f.string().personal() },
    });
    expect(layoutDigest({ layout })).not.toBe(layoutDigest({ layout: other }));
    expect(layoutDigest({ layout })).toBeGreaterThan(0);
    // The key of the blind indexes counts for a read model that keeps them, and only for it.
    expect(layoutDigest({ layout, epoch: "a" })).not.toBe(layoutDigest({ layout, epoch: "b" }));
    expect(layoutDigest({ layout, epoch: "a" })).not.toBe(layoutDigest({ layout }));
    const unindexed = sealedLayoutOf({
      readModel: "customers",
      fields: { customerId: f.string().primaryKey().person(), born: f.date().personal() },
    });
    expect(layoutDigest({ layout: unindexed, epoch: "a" })).toBe(
      layoutDigest({ layout: unindexed }),
    );
    expect(layoutDigest({ layout })).toBe(
      layoutDigest({ layout: sealedLayoutOf({ readModel: "customers", fields }) }),
    );
    expect(settledMark("customers")).toBe("read-model:settled:customers");
  });
});

describe("settling at its edges", () => {
  it("seals a value of no one under an empty person, and gives a field without a blind index none", async () => {
    const { keys } = keysOf();
    const patch = await settledPatch({
      context: contextOf(keys),
      stored: { born: "1990-01-02T00:00:00.000Z", phone: "1", phone__key: "k" },
    });
    expect(Object.keys(patch ?? {}).sort()).toEqual(["born", "born__key"]);
    expect(parseEnvelope(patch?.born)?.$personal.person).toBe("");
  });

  it("fills a missing key field and leaves a blind index that is there, and fills none for a field without one", async () => {
    const { keys, keyOf } = keysOf();
    const ana = await keyOf("ana");
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: {
          customerId: "ana",
          email: await sealedFor("email", ana, "ana", "a@x"),
          email__index: "set",
          born: await sealedFor("born", ana, "ana", "1990-01-02T00:00:00.000Z"),
          phone: "1",
          phone__key: "k",
        },
      }),
    ).toEqual({ email__key: ana.fingerprint, born__key: ana.fingerprint });
  });

  it("computes every blind index anew when told to reindex, and patches only one that differs", async () => {
    const { keys, keyOf } = keysOf();
    const ana = await keyOf("ana");
    const email = await sealedFor("email", ana, "ana", "a@x");
    const stored = {
      customerId: "ana",
      email,
      email__key: ana.fingerprint,
      email__index: "under the key before",
    };
    expect(await settledPatch({ context: contextOf(keys), stored, reindex: true })).toEqual({
      email__index: 'email="a@x"',
    });
    expect(
      await settledPatch({
        context: contextOf(keys),
        stored: { ...stored, email__index: 'email="a@x"' },
        reindex: true,
      }),
    ).toBeNull();
    expect(await settledPatch({ context: contextOf(keys), stored })).toBeNull();
  });

  it("seals a value in the clear that has its key field, and keys a value in the clear of a field kept in the clear", async () => {
    const { storage, context } = await (async () => {
      const { keys } = keysOf();
      const created = await memory().createReadModel<Record<string, unknown>>({
        name: "customers",
        fields: layout.stored,
        logger: silentLogger,
      });
      return { storage: created, context: contextOf(keys) };
    })();
    await storage.table.upsert({
      customerId: "ana",
      email: "a@x",
      email__key: "k",
      phone: "1",
      phone__key: "k",
    });
    await storage.table.upsert({
      customerId: "bo",
      email: JSON.stringify({ $personal: { person: "bo", key: "k", iv: "i", data: "d" } }),
      email__key: "k",
      phone: "2",
    });
    await storage.transact({
      subscriber: "projection:customers",
      wait: true,
      work: (transaction) => settleUnsettled({ context, transaction }),
    });
    const [ana, bo] = await storage.table.findMany({
      orderBy: { field: "customerId", direction: "asc" },
    });
    expect(String(ana?.email)).toMatch(/^\{"\$personal":/);
    expect(bo?.phone__key).toEqual(expect.any(String));
  });

  it("binds what a projection copied through the driver to whom it read it of, sealed or in the clear", async () => {
    const { keys, keyOf } = keysOf(["cy"]);
    const read = async (person: string, value: string) => ({
      person,
      category: "default",
      value,
      key: await keyOf(person),
    });
    const reads = [await read("ana", "a@x"), await read("cy", "555")];
    const patch = await settledPatch({
      context: { ...contextOf(keys), handlings: () => [{ event: null, reads }] },
      stored: { customerId: "bo", email: "a@x", phone: "555" },
    });
    const [ana, bo, cy] = [await keyOf("ana"), await keyOf("bo"), await keyOf("cy")];
    expect(patch).toMatchObject({
      email__key: bo.fingerprint,
      email__from: `${ana.fingerprint} "ana"`,
      phone__key: `retained:${bo.fingerprint}`,
      phone__from: `${cy.fingerprint} "cy"`,
    });
    expect(patch).not.toHaveProperty("phone");
    const sealed = parseEnvelope(patch?.email);
    if (sealed === null) throw new Error("the email is not sealed");
    const places = rowPlaces({ readModel: "customers", key: "bo", person: "bo" })("email");
    expect(await unseal({ key: bo, sealed, ...places })).toMatchObject({
      $personal: { person: "ana", key: ana.fingerprint },
    });
  });

  it("settles a copy the projection read back before the row it is of", async () => {
    const { keys, keyOf } = keysOf();
    const [ana, bo] = [await keyOf("ana"), await keyOf("bo")];
    const same = { category: "default", value: "555" };
    const reads = [
      { ...same, person: "bo", key: bo, whoseOnly: true as const, unsure: true as const },
      { ...same, person: "ana", key: ana },
    ];
    expect(
      await settledPatch({
        context: { ...contextOf(keys), handlings: () => [{ event: null, reads }] },
        stored: { customerId: "bo", phone: "555" },
      }),
    ).toMatchObject({ phone__from: `${ana.fingerprint} "ana"` });
  });

  it("says of what a projection wrote over a copy whom it comes from now, and no longer whom the copy was of", async () => {
    const { keys, keyOf } = keysOf();
    const [ana, bo, cy] = [await keyOf("ana"), await keyOf("bo"), await keyOf("cy")];
    const before = `${ana.fingerprint} "ana"`;
    const settled = (stored: Record<string, unknown>) =>
      settledPatch({
        context: {
          ...contextOf(keys),
          handlings: () => [
            {
              event: null,
              reads: [{ person: "cy", category: "default", value: "c@x", key: cy }],
            },
          ],
        },
        stored: { customerId: "bo", email__from: before, phone__from: before, ...stored },
      });
    const now = { email__from: `${cy.fingerprint} "cy"`, phone__from: `${cy.fingerprint} "cy"` };
    expect(await settled({ email: "c@x", email__key: bo.fingerprint, phone: "c@x" })).toMatchObject(
      now,
    );
    expect(await settled({ email: "b@x", email__key: bo.fingerprint, phone: "1" })).toMatchObject({
      email__from: null,
      phone__from: null,
    });
  });

  it("fills beside a sealed value whom else it was copied from, and its blind index only while their key opens it", async () => {
    const copyOf = async (gone: readonly string[]) => {
      const { keys, keyOf } = keysOf([], gone);
      const [ana, bo] = [await keyOf("ana"), await keyOf("bo")];
      const email = await sealedForBoth({ source: ana, own: bo, value: "a@x" });
      const patch = await settledPatch({
        context: contextOf(keys),
        stored: { customerId: "bo", email, phone: "1", phone__key: "k" },
      });
      return { patch, ana, bo };
    };
    const held = await copyOf([]);
    expect(held.patch).toEqual({
      email__key: held.bo.fingerprint,
      email__from: `${held.ana.fingerprint} "ana"`,
      email__index: 'email="a@x"',
    });
    const lost = await copyOf(["ana"]);
    expect(lost.patch).not.toHaveProperty("email__index");
  });

  it("seals for whom it was copied from too a value kept in the clear whose field is sealed since", async () => {
    const { keys, keyOf } = keysOf();
    const [ana, bo] = [await keyOf("ana"), await keyOf("bo")];
    const patch = await settledPatch({
      context: contextOf(keys),
      stored: {
        customerId: "bo",
        email: "a@x",
        email__key: bo.fingerprint,
        email__from: `${ana.fingerprint} "ana"`,
        phone: "1",
        phone__key: "k",
      },
    });
    const sealed = parseEnvelope(patch?.email);
    if (sealed === null) throw new Error("the email is not sealed");
    const places = rowPlaces({ readModel: "customers", key: "bo", person: "bo" })("email");
    expect(await unseal({ key: bo, sealed, ...places })).toMatchObject({
      $personal: { person: "ana" },
    });
  });

  it("computes anew, page by page, a blind index computed under the database's key before", async () => {
    const { keys, keyOf } = keysOf();
    const ana = await keyOf("ana");
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "customers",
      fields: layout.stored,
      logger: silentLogger,
    });
    await storage.table.upsert({
      customerId: "ana",
      email: await sealedFor("email", ana, "ana", "a@x"),
      email__key: ana.fingerprint,
      email__index: "under the key before",
      phone: "1",
      phone__key: "k",
    });
    await settlePage({
      context: contextOf(keys),
      table: storage.table,
      after: undefined,
      onElsewhere,
    });
    expect((await storage.table.findOne({ customerId: "ana" }))?.email__index).toBe('email="a@x"');
  });

  it("goes through rows already settled without writing them again", async () => {
    const { keys } = keysOf();
    const storage = await memory().createReadModel<Record<string, unknown>>({
      name: "customers",
      fields: layout.stored,
      logger: silentLogger,
    });
    await storage.table.upsert({ customerId: "ana", email: "a@x", phone: "1", phone__key: "k" });
    const context = contextOf(keys);
    await settlePage({ context, table: storage.table, after: undefined, onElsewhere });
    const writes: unknown[] = [];
    const counting = {
      ...storage.table,
      update: (where: never, patch: never) => {
        writes.push(where);
        return storage.table.update(where, patch);
      },
    };
    expect(await settlePage({ context, table: counting, after: undefined, onElsewhere })).toEqual({
      last: "ana",
      done: true,
    });
    expect(writes).toEqual([]);
  });
});
