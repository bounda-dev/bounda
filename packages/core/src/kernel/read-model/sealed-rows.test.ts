import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { ConfigurationError, SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { BlindIndexer } from "../personal-data/blind-index.ts";
import { createDisposableKey, type PersonalKey } from "../personal-data/crypto.ts";
import { carryOpening } from "../personal-data/event-store.ts";
import { fromText } from "./copied-from.ts";
import {
  openRow,
  parseEnvelope,
  placesOfRow,
  sealedLayoutOf,
  sealedValues,
} from "./sealed-rows.ts";
import type { SealingKeys } from "./sealing-keys.ts";
import type { Handling, ReadValue } from "./written-key.ts";

const fields: FieldsRecord = {
  id: f.string().primaryKey(),
  customerId: f.string().optional().person(),
  email: f.string().personal(),
  born: f.date().optional().personal(),
  phone: f.string().personal({ clear: true }),
  nickname: f.string().optional().personal({ clear: true }),
};

const keysOf = (retained: readonly string[] = []) => {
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
  const keys: SealingKeys = {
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
  return { keys, keyOf };
};

const layout = sealedLayoutOf({ readModel: "customers", fields });

describe("sealedLayoutOf", () => {
  it("names the person field, the personal fields, whether one is kept in the clear and whether one has a blind index", () => {
    expect(layout).toMatchObject({ person: "customerId", clear: true, indexed: false });
    expect(layout.personal.map(({ field }) => field)).toEqual([
      "email",
      "born",
      "phone",
      "nickname",
    ]);
    const sealedOnly = sealedLayoutOf({
      readModel: "notes",
      fields: { id: f.string().primaryKey(), note: f.string().personal().index() },
    });
    expect(sealedOnly).toMatchObject({ person: null, clear: false, indexed: true });
  });
});

describe("placesOfRow", () => {
  // What a value was sealed with: said any other way, it no longer opens.
  const rowKey = (type: typeof fields, key: unknown) =>
    placesOfRow({
      layout: sealedLayoutOf({ readModel: "customers", fields: type }),
      key,
      person: "ana",
    })("email");

  it("names a row by its text key as it is, and by a key of another type as that type is indexed", () => {
    expect(rowKey(fields, "r-1")).toEqual({
      place: ["readModel", "customers", "r-1", "email"],
      named: ["ana"],
    });
    const dated = { ...fields, id: f.date().primaryKey() };
    expect(rowKey(dated, "2026-01-01T00:00:00Z").place).toEqual([
      "readModel",
      "customers",
      '"2026-01-01T00:00:00.000Z"',
      "email",
    ]);
  });
});

describe("sealedValues and openRow", () => {
  it("seals a whole row, a blank required field as null with no key in force, a blank optional one as nothing, and opens it back typed", async () => {
    const { keys, keyOf } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    const stored = await sealedValues({
      context,
      values: { id: "r-1", customerId: "ana", email: null, phone: "555" },
      key: "r-1",
      person: "ana",
      whole: true,
    });
    const key = await keyOf("ana");
    expect(stored).toMatchObject({
      email__key: "forgotten",
      born: null,
      born__key: null,
      phone: "555",
      phone__key: key.fingerprint,
      nickname__key: null,
    });
    expect(parseEnvelope(stored.email)?.$personal.person).toBe("ana");
    expect((await openRow({ context, stored, hideRetained: false })).row).toEqual({
      id: "r-1",
      customerId: "ana",
      email: null,
      born: null,
      phone: "555",
      nickname: undefined,
    });
    const born = new Date("1990-01-02T00:00:00.000Z");
    const dated = await sealedValues({
      context,
      values: { born },
      key: "r-1",
      person: "ana",
      whole: false,
    });
    expect(Object.keys(dated)).toEqual(["born", "born__key", "born__from"]);
    const patched = { id: "r-1", customerId: "ana", ...dated };
    expect((await openRow({ context, stored: patched, hideRetained: false })).row).toEqual({
      id: "r-1",
      customerId: "ana",
      born,
    });
  });

  it("leaves out of a patch the fields it does not change, and refuses a value of no person", async () => {
    const { keys } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    expect(
      await sealedValues({
        context,
        values: { phone: undefined, id: "r" },
        key: "r",
        person: "ana",
        whole: false,
      }),
    ).toEqual({ phone: undefined, id: "r" });
    await expect(
      sealedValues({ context, values: { phone: "1" }, key: "r", person: null, whole: false }),
    ).rejects.toThrow(
      'a row writes "phone", marked .personal(), without naming its person in "customerId"',
    );
    const blank = await sealedValues({
      context,
      values: { id: "r", email: null, phone: null },
      key: "r",
      person: null,
      whole: false,
    });
    expect(parseEnvelope(blank.email)?.$personal.person).toBe("");
    expect(blank.phone__key).toBeNull();
  });

  it("notes the fields under a key a forgetting kept, leaving those unopened when asked", async () => {
    const { keys, keyOf } = keysOf(["bo"]);
    const context = { layout, keys, indexer: null, event: () => null };
    const stored = await sealedValues({
      context,
      values: { id: "r", customerId: "bo", email: "b@x", phone: "1" },
      key: "r",
      person: "bo",
      whole: true,
    });
    const bo = await keyOf("bo");
    expect(stored.phone__key).toBe(`retained:${bo.fingerprint}`);
    const shown = await openRow({ context, stored, hideRetained: false });
    expect(shown).toMatchObject({
      retained: true,
      retainedFields: ["email", "phone"],
    });
    expect(shown.row.email).toBe("b@x");
    const hidden = await openRow({ context, stored, hideRetained: true });
    expect(hidden.row.email).toBeNull();
    expect(hidden.row.phone).toBe("1");
    expect(hidden.inForce).toBe(false);
    // Its key field names the kept key as it was before, until the forgetting is projected.
    expect(
      await openRow({
        context,
        stored: { id: "r", customerId: "bo", phone: "1", phone__key: bo.fingerprint },
        hideRetained: true,
      }),
    ).toMatchObject({ retained: true, retainedFields: ["phone"], inForce: false });
    // And one under a key gone since is no more in force than a sealed one is.
    expect(
      await openRow({
        context,
        stored: { id: "r", customerId: "ana", phone: "1", phone__key: "gone" },
        hideRetained: true,
      }),
    ).toMatchObject({ retained: false, inForce: false });
    const ana = await keyOf("ana");
    const unmarked = await openRow({
      context,
      stored: { id: "r", customerId: "ana", phone: "1", phone__key: ana.fingerprint },
      hideRetained: true,
    });
    expect(unmarked).toEqual({
      row: { id: "r", customerId: "ana", phone: "1" },
      retained: false,
      retainedFields: [],
      retainedOf: [],
      inForce: true,
    });
  });

  it("counts a value of several persons as restricted only while all of their keys are there", async () => {
    const { keys, keyOf } = keysOf(["cy"]);
    const context = { layout, keys, indexer: null, event: () => null };
    const from = await Promise.all(
      ["ana", "cy"].map(async (person) => {
        const key = await keyOf(person);
        return { person, category: "default", fingerprint: key.fingerprint, key };
      }),
    );
    const stored = await sealedValues({
      context,
      values: { id: "r", customerId: "bo", email: "both" },
      key: "r",
      person: "bo",
      whole: false,
      from,
    });
    expect(await openRow({ context, stored, hideRetained: true })).toMatchObject({
      retained: true,
      retainedOf: ["cy"],
    });
    const forOpen: typeof keys.forOpen = async (person, fingerprint) =>
      person === "ana" ? null : keys.forOpen(person, fingerprint);
    expect(
      await openRow({
        context: { ...context, keys: { ...keys, forOpen } },
        stored: { ...stored, email__key: "forgotten" },
        hideRetained: true,
      }),
    ).toMatchObject({ row: { email: null }, retained: false, inForce: false });
  });

  it("tells whoever asks of each value it opens, sealed or in the clear, with the key it is under", async () => {
    const { keys, keyOf } = keysOf(["bo"]);
    const opened: unknown[] = [];
    const context = {
      layout,
      keys,
      indexer: null,
      event: () => null,
      onOpen: (read: unknown) => {
        opened.push(read);
      },
    };
    const ana = await sealedValues({
      context,
      values: { id: "a", customerId: "ana", email: "a@x", phone: "1" },
      key: "a",
      person: "ana",
      whole: true,
    });
    const anaKey = await keyOf("ana");
    await openRow({ context, stored: ana, hideRetained: false });
    expect(opened).toEqual([
      { person: "ana", fingerprint: anaKey.fingerprint },
      { person: "ana", fingerprint: anaKey.fingerprint },
    ]);
    const bo = await sealedValues({
      context,
      values: { id: "b", customerId: "bo", email: "b@x", phone: "2" },
      key: "b",
      person: "bo",
      whole: true,
    });
    const boKey = await keyOf("bo");
    opened.length = 0;
    await openRow({ context, stored: bo, hideRetained: false });
    expect(opened).toEqual([
      { person: "bo", fingerprint: boKey.fingerprint, retained: true },
      { person: "bo", fingerprint: boKey.fingerprint, retained: true },
    ]);
    opened.length = 0;
    await openRow({ context, stored: bo, hideRetained: true });
    expect(opened).toEqual([{ person: "bo", fingerprint: boKey.fingerprint, retained: true }]);
    opened.length = 0;
    // Nothing to read, a key gone, a clear value without its key field or its person: no one.
    await openRow({
      context,
      stored: { id: "a", customerId: "ana", email: ana.email, phone: null, phone__key: "k" },
      hideRetained: false,
    });
    await openRow({
      context,
      stored: { id: "d", customerId: "dan", phone: "3", phone__key: null },
      hideRetained: false,
    });
    await openRow({
      context,
      stored: { id: "e", phone: "4", phone__key: "k" },
      hideRetained: false,
    });
    expect(opened).toEqual([{ person: "ana", fingerprint: anaKey.fingerprint }]);
    opened.length = 0;
    const gone = { $personal: { ...parseEnvelope(bo.email)?.$personal, key: "gone" } };
    await openRow({
      context,
      stored: { ...ana, email: JSON.stringify(gone) },
      hideRetained: false,
    });
    expect(opened).toEqual([{ person: "ana", fingerprint: anaKey.fingerprint }]);
  });

  it("opens a sealed value only in its field of a row that names its person", async () => {
    const { keys, keyOf } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    const born = new Date("1990-01-02T00:00:00.000Z");
    const stored = await sealedValues({
      context,
      values: { id: "r", customerId: "ana", email: "a@x", born },
      key: "r",
      person: "ana",
      whole: true,
    });
    await keyOf("bo");
    const open = (row: Record<string, unknown>) =>
      openRow({ context, stored: row, hideRetained: false });
    for (const copied of [
      { ...stored, customerId: "bo" },
      { ...stored, customerId: null },
      { ...stored, email: stored.born },
      { ...stored, id: "r-2" },
    ]) {
      await expect(open(copied)).rejects.toThrow(
        'The sealed value in "email" of a row of read model customers does not open there',
      );
    }
    // Nor for whom an edited envelope says it is.
    const envelope = parseEnvelope(stored.email)?.$personal;
    const boKey = (await keyOf("bo")).fingerprint;
    const renamed = JSON.stringify({ $personal: { ...envelope, person: "bo", key: boKey } });
    await expect(open({ ...stored, customerId: "bo", email: renamed })).rejects.toThrow(
      SealedElsewhereError,
    );
  });

  it("refuses what a statement selected without the row's key or person, or under another field's name", async () => {
    const { keys, keyOf } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    const stored = await sealedValues({
      context,
      values: { id: "r", customerId: "ana", email: "a@x", born: new Date(0) },
      key: "r",
      person: "ana",
      whole: true,
    });
    await keyOf("bo");
    const selected = (row: Record<string, unknown>) =>
      openRow({ context, stored: row, hideRetained: false, selected: true });
    const { id, customerId, ...sealed } = stored;
    for (const [row, missing] of [
      [{ id, ...sealed }, '"customerId", the field marked .person()'],
      [{ customerId, ...sealed }, '"id", the primary key'],
      [sealed, '"customerId", the field marked .person(), and "id", the primary key'],
    ] as const) {
      const refused = selected(row);
      await expect(refused).rejects.toBeInstanceOf(ConfigurationError);
      await expect(refused).rejects.toThrow(
        `a statement run through client selected "email", marked .personal(), without ${missing}: select it too`,
      );
    }
    const renamed = selected({ id, customerId, email: stored.born });
    await expect(renamed).rejects.toBeInstanceOf(ConfigurationError);
    await expect(renamed).rejects.toThrow(
      'answered "born", marked .personal(), under the name "email": select each sealed field under its own name',
    );
    // What was sealed for another row stays that, whatever name it comes under.
    await expect(selected({ ...stored, id: "r-2" })).rejects.toThrow(SealedElsewhereError);
    // With nothing sealed among what it selected, a row need say neither.
    expect((await selected({ nickname: null })).row).toEqual({ nickname: null });
  });

  it("reads a row that names no one, a required field as null", async () => {
    const { keys } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    const { customerId: _none, ...stored } = await sealedValues({
      context,
      values: { id: "r", customerId: null, email: null },
      key: "r",
      person: null,
      whole: true,
    });
    for (const selected of [false, true]) {
      const { row } = await openRow({ context, stored, hideRetained: false, selected });
      expect(row).toMatchObject({ id: "r", email: null });
    }
  });

  it("tells whoever asks of a value sealed elsewhere, which then reads as null", async () => {
    const { keys } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    const stored = await sealedValues({
      context,
      values: { id: "r", customerId: "ana", email: "a@x", phone: "1" },
      key: "r",
      person: "ana",
      whole: true,
    });
    const met: SealedElsewhereError[] = [];
    const { row } = await openRow({
      context,
      stored: { ...stored, id: "r-2" },
      hideRetained: false,
      onElsewhere: (error) => met.push(error),
    });
    expect(row).toMatchObject({ id: "r-2", email: null, phone: "1" });
    expect(met.map(({ field }) => field)).toEqual(["email"]);
  });

  it("binds a row's values to its key however the database gives it back", async () => {
    const { keys } = keysOf();
    for (const [field, written, read] of [
      [f.string(), "a\ud800", "a\ufffd"],
      [f.string(), "a\0b", "a"],
      [f.number(), 7, 7],
      [f.date(), new Date(5), new Date(5)],
      [f.json(), { b: 1, a: 2 }, { a: 2, b: 1 }],
    ] as const) {
      const keyed = sealedLayoutOf({
        readModel: "customers",
        fields: {
          id: (field as ReturnType<typeof f.string>).primaryKey(),
          customerId: f.string().person(),
          email: f.string().personal(),
        },
      });
      const context = { layout: keyed, keys, indexer: null, event: () => null };
      const stored = await sealedValues({
        context,
        values: { id: written, customerId: "ana", email: "a@x" },
        key: written,
        person: "ana",
        whole: true,
      });
      const { row } = await openRow({
        context,
        stored: { ...stored, id: read },
        hideRetained: false,
      });
      expect(row.email).toBe("a@x");
    }
  });

  it("keeps with a value what the row or the event it came from says it was sealed in, and tells it of what it reads", async () => {
    const { keys, keyOf } = keysOf();
    const from = pendingEvent({
      aggregateId: "ana",
      version: 1,
      payload: { card: "4111" },
    }) as StoredEvent;
    const key = await keyOf("ana");
    const moved = carryOpening({
      from,
      to: { ...from },
      envelopes: () => ({
        envelopes: {
          card: { person: "ana", category: "contact", before: ["cards"], key: key.fingerprint },
        },
        givers: {},
        shared: {},
        untold: [],
      }),
    });
    const written = async (email: string, handlings: readonly Handling[], event = from) => {
      const context = {
        layout,
        keys,
        indexer: null,
        event: () => event,
        handlings: () => handlings,
      };
      const values = { id: "r", customerId: "ana", email };
      const args = { context, values, key: "r", person: "ana", whole: true };
      return sealedValues(args);
    };
    const beforeOf = async (...args: Parameters<typeof written>) =>
      parseEnvelope((await written(...args)).email)?.$personal.before;
    // What `client.raw` wrote is sealed once the batch is at another event.
    expect(await beforeOf("4111", [{ event: moved, reads: [] }])).toEqual(["cards", "contact"]);
    expect(await beforeOf("4111", [], moved)).toEqual(["cards", "contact"]);
    expect(await beforeOf("4111", [{ event: null, reads: [] }])).toBeUndefined();

    const reads: ReadValue[] = [];
    for (const stored of [await written("4111", [], moved), await written("5500", [])]) {
      await openRow({
        context: { layout, keys, onRead: (read) => reads.push(read) },
        stored: { ...stored, born: null },
        hideRetained: false,
      });
    }
    expect(reads.map(({ value, sealedIn }) => [value, sealedIn])).toEqual([
      ["4111", ["default", "cards", "contact"]],
      ["5500", undefined],
    ]);
    expect(await beforeOf("4111", [{ event: from, reads }])).toEqual(["cards", "contact"]);
    expect(await beforeOf("5500", [{ event: from, reads }])).toBeUndefined();
    const others = reads.map((read) => ({ ...read, person: "bo" }));
    expect(await beforeOf("4111", [{ event: from, reads: others }])).toBeUndefined();
  });

  it("notes what is read in the clear under the key its key field names, looked up only for one kept", async () => {
    const { keys, keyOf } = keysOf(["bo"]);
    const { fingerprint } = await keyOf("bo");
    const looked: string[] = [];
    const read = async (customerId: string, phone__key: string) => {
      const reads: unknown[] = [];
      await openRow({
        context: {
          layout,
          keys: {
            ...keys,
            forOpen: (person, name) => {
              looked.push(person);
              return keys.forOpen(person, name);
            },
          },
          onRead: (one) => {
            reads.push(one);
          },
        },
        stored: { id: "r", customerId, phone: "1", phone__key },
        hideRetained: false,
      });
      return reads;
    };
    const value = { category: "default", value: "1" };
    expect(await read("ana", "k")).toEqual([
      { ...value, person: "ana", key: { fingerprint: "k", retained: false } },
    ]);
    expect(await read("ana", "forgotten")).toEqual([]);
    expect(looked).toEqual([]);
    expect(await read("bo", `retained:${fingerprint}`)).toMatchObject([
      { ...value, person: "bo", key: { fingerprint, retained: true } },
    ]);
    // Gone since: it says whose the value is, and no key to write it under.
    expect(await read("bo", "retained:gone")).toEqual([
      { ...value, person: "bo", key: { fingerprint: "gone", retained: false }, whoseOnly: true },
    ]);
    expect(looked).toEqual(["bo", "bo"]);
  });

  it("tells of a value in the clear whose row's person has no key whoever it was copied from, each beside the others, and that it may be a copy where nothing says it is not", async () => {
    const { keys, keyOf } = keysOf();
    const from = await Promise.all(
      ["ana", "cy"].map(async (person) => ({
        person,
        fingerprint: (await keyOf(person)).fingerprint,
      })),
    );
    const read = async (stored: Record<string, unknown>, selected = false) => {
      const reads: ReadValue[] = [];
      await openRow({
        context: {
          layout,
          keys,
          onRead: (one) => {
            reads.push(one);
          },
        },
        stored: { id: "r", customerId: "bo", phone: "1", ...stored },
        hideRetained: false,
        selected,
      });
      return reads.map(({ person, whoseOnly, unsure, from: others }) => [
        person,
        whoseOnly,
        unsure,
        others?.map((other) => other.person),
      ]);
    };
    expect(await read({ phone__key: "forgotten", phone__from: fromText(from) })).toEqual([
      ["ana", undefined, undefined, ["cy"]],
      ["cy", undefined, undefined, ["ana"]],
    ]);
    const gone = fromText([{ person: "ana", fingerprint: "gone" }]);
    expect(await read({ phone__key: "forgotten", phone__from: gone })).toEqual([
      ["ana", true, undefined, undefined],
    ]);
    expect(await read({ phone__key: null, phone__from: fromText(from) })).toEqual([
      ["bo", true, true, undefined],
    ]);
    expect(await read({}, true)).toEqual([["bo", true, true, undefined]]);
    expect(await read({ phone__from: fromText(from) }, true)).toEqual([
      ["bo", true, true, ["ana", "cy"]],
    ]);
    expect(await read({ phone__key: "k" }, true)).toEqual([["bo", undefined, true, undefined]]);
    expect(await read({ phone__key: "k", phone__from: null }, true)).toEqual([
      ["bo", undefined, undefined, undefined],
    ]);
  });

  it("tells of a value the driver wrote that it is the person's own once an event of the batch gave it as theirs", async () => {
    const { keys } = keysOf();
    const read = async (person: string, name: string) => {
      const said: StoredEvent = {
        ...pendingEvent({ aggregateId: "bo", version: 1, payload: { name } }),
        position: 1,
      };
      const event = carryOpening({
        from: said,
        to: said,
        envelopes: () => ({
          envelopes: { name: { person, category: "default", before: [], key: "k" } },
          givers: {},
          shared: {},
          untold: [],
        }),
      });
      const reads: ReadValue[] = [];
      await openRow({
        context: {
          layout,
          keys,
          onRead: (one) => {
            reads.push(one);
          },
          unsettled: () => [
            { event: null, reads: [] },
            { event, reads: [] },
          ],
        },
        stored: { id: "r", customerId: "bo", phone: "1" },
        hideRetained: false,
      });
      return reads.map(({ unsure }) => unsure);
    };
    expect(await read("bo", "1")).toEqual([undefined]);
    expect(await read("bo", "12")).toEqual([true]);
    expect(await read("ana", "1")).toEqual([true]);
  });

  it("reads a value copied from someone under a key kept and one in force as kept", async () => {
    const { keys, keyOf } = keysOf(["ana"]);
    const kept = await keyOf("ana");
    const inForce = { ...(await createDisposableKey()), retained: false };
    const reads: ReadValue[] = [];
    await openRow({
      context: {
        layout,
        keys: {
          ...keys,
          forOpen: async (_, fingerprint) => (fingerprint === kept.fingerprint ? kept : inForce),
          categoryOf: async () => "default",
        },
        onRead: (one) => {
          reads.push(one);
        },
      },
      stored: {
        id: "r",
        customerId: "bo",
        phone: "1",
        phone__key: "forgotten",
        phone__from: fromText([
          { person: "ana", fingerprint: inForce.fingerprint },
          { person: "ana", fingerprint: kept.fingerprint },
        ]),
      },
      hideRetained: false,
    });
    expect(
      reads.map(({ key, from }) => [key.fingerprint, from?.map((of) => of.fingerprint)]),
    ).toEqual([[kept.fingerprint, [inForce.fingerprint]]]);
  });

  it("gives a value its blind index only under a key the person holds, and none to a blank one", async () => {
    const indexed = sealedLayoutOf({
      readModel: "customers",
      fields: {
        id: f.string().primaryKey(),
        customerId: f.string().person(),
        email: f.string().personal().index(),
      },
    });
    const indexer: BlindIndexer = {
      epoch: "epoch-1",
      index: async ({ field, value }) => `${field}=${JSON.stringify(value)}`,
      forTable: async () => indexer,
      pinned: async () => ({ ...indexer, number: 1 }),
      indexAll: async (args) => [await indexer.index(args)],
    };
    const { keys } = keysOf();
    const sealed = (person: string, email: string | null, under: SealingKeys) =>
      sealedValues({
        context: { layout: indexed, keys: under, indexer, event: () => null },
        values: { id: "r-1", customerId: person, email },
        key: "r-1",
        person,
        whole: true,
      });
    expect((await sealed("ana", "ana@example.com", keys)).email__index).toBe(
      'email="ana@example.com"',
    );
    expect((await sealed("ana", null, keys)).email__index).toBeNull();
    // Written under a key no one keeps, as what an event gave a category since forgotten.
    const gone = await sealed("ana", "ana@example.com", {
      ...keys,
      forWrite: () => createDisposableKey(),
    });
    expect(parseEnvelope(gone.email)?.$personal.person).toBe("ana");
    expect(gone.email__index).toBeNull();
  });

  it("reads a date that is no string as it is, and a value that is no envelope or not JSON as null", async () => {
    const { keys } = keysOf();
    const context = { layout, keys, indexer: null, event: () => null };
    expect(parseEnvelope("{")).toBeNull();
    expect(parseEnvelope('{"a":1}')).toBeNull();
    expect(parseEnvelope(3)).toBeNull();
    expect(
      (await openRow({ context, stored: { id: "r", email: "{", born: null }, hideRetained: false }))
        .row,
    ).toEqual({ id: "r", email: null, born: null });
  });
});
