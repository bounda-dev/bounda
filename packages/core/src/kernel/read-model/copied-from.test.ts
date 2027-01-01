import { describe, expect, it } from "vitest";
import { SEVERAL_SOURCES } from "../../adapter/storage/sealed-fields.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalKey } from "../personal-data/crypto.ts";
import { carryOpening, openedFieldsOf } from "../personal-data/event-store.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { copiedFrom, fromText, type HeldSource, sourcesIn } from "./copied-from.ts";
import type { ReadValue } from "./written-key.ts";

const keyOf = (fingerprint: string): PersonalKey => ({
  fingerprint,
  cryptoKey: {} as CryptoKey,
  retained: false,
});

const read = (person: string, value: unknown, more: Partial<ReadValue> = {}): ReadValue => ({
  person,
  category: "contact",
  value,
  key: { fingerprint: `${person}-key`, retained: false },
  ...more,
});

// Each field is of whom `of` names, and of nobody without it, in the category after the space where
// there is one.
const eventOf = (
  payload: Record<string, unknown>,
  of: Readonly<Record<string, string>> = {},
  marks?: PersonalMarks,
): StoredEvent => {
  const event = stored(payload);
  return carryOpening({
    from: event,
    to: event,
    marks,
    envelopes: () => ({
      envelopes: Object.fromEntries(
        Object.entries(of).map(([field, named]) => {
          const [person = "", category = "contact"] = named.split(" ");
          const key = category === "contact" ? `${person}-key` : `${person}-${category}`;
          return [field, { person, category, before: [], key }];
        }),
      ),
      givers: {},
      shared: {},
      untold: [],
    }),
  });
};

const stored = (payload: Record<string, unknown>): StoredEvent => ({
  id: "e-1",
  aggregateType: "customer",
  aggregateId: "bo",
  version: 1,
  position: 1,
  type: "Said",
  payload,
  person: "bo",
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: false },
});

// Whom a value written in Bo's row comes from, each as `person key`.
const from = async (
  value: unknown,
  reads: readonly ReadValue[],
  event: StoredEvent | null = null,
): Promise<readonly string[]> => {
  const sources = await copiedFrom({
    keys: { forOpen: async (_, fingerprint) => keyOf(fingerprint), keptAsMuch: async () => true },
    handlings: [{ event, reads }],
    event,
    person: "bo",
    category: "contact",
    value,
  });
  expect(sources.every(({ key, fingerprint }) => key?.fingerprint === fingerprint)).toBe(true);
  return sources.map(({ person, fingerprint }) => `${person} ${fingerprint}`);
};

describe("copiedFrom", () => {
  it("names whoever's value it is, holds in a text or keeps as an element, and no one for another", async () => {
    const reads = [read("ana", "Ana Ruiz"), read("cy", "Cy Moreau"), read("bo", "Bo Larsen")];
    expect(await from("Ana Ruiz", reads)).toEqual(["ana ana-key"]);
    expect(await from("hello, ANA RUIZ!", reads)).toEqual(["ana ana-key"]);
    expect(await from({ names: ["Cy Moreau", "Ana Ruiz"] }, reads)).toEqual([
      "ana ana-key",
      "cy cy-key",
    ]);
    expect(await from("Bo Larsen", reads)).toEqual([]);
    expect(await from("someone", reads)).toEqual([]);
    expect(await from("Ana Ruiz", [])).toEqual([]);
  });

  it("names whose value it is whole, not who else's it quotes", async () => {
    const reads = [read("ana", "Ana Ruiz"), read("cy", "a friend of Ana Ruiz")];
    expect(await from("a friend of Ana Ruiz", reads)).toEqual(["cy cy-key"]);
    expect(await from("Cy: a friend of Ana Ruiz", reads)).toEqual(["ana ana-key", "cy cy-key"]);
  });

  it("names whoever the event gives the value for, and not the row's person", async () => {
    const event = eventOf({ friend: "Ana Ruiz", name: "Bo Larsen" }, { friend: "ana", name: "bo" });
    expect(await from("Ana Ruiz", [], event)).toEqual(["ana ana-key"]);
    expect(await from("Bo Larsen", [], event)).toEqual([]);
    expect(await from("Bo Larsen", [read("ana", "Bo Larsen")], event)).toEqual([]);
  });

  it("takes for the row's person's what they give too, and not what a text of theirs quotes or a field of nobody's says", async () => {
    const ana = read("ana", "Ana Ruiz");
    expect(await from("Ana Ruiz", [ana, read("bo", ["ana ruiz"])])).toEqual([]);
    expect(await from("Hi Ana Ruiz", [ana, read("bo", "Ana Ruiz")])).toEqual([]);
    expect(await from("Ana Ruiz", [ana], eventOf({ said: "Ana Ruiz" }))).toEqual(["ana ana-key"]);
    expect(await from("Ana Ruiz", [ana, read("bo", "married to Ana Ruiz")])).toEqual([
      "ana ana-key",
    ]);
    expect(await from("married to Ana Ruiz", [ana, read("bo", "married to Ana Ruiz")])).toEqual([]);
  });

  it("takes for no copy a word someone else gives too within what the row's person said, and for one what holds more than their own", async () => {
    const cy = read("cy", "Lima");
    const own = [read("bo", "Calle Lima 3"), read("bo", "Madrid")];
    expect(await from("Calle Lima 3, Madrid", [cy, ...own])).toEqual([]);
    expect(await from("Calle Lima 3, Lima", [cy, ...own])).toEqual(["cy cy-key"]);
    const long = read("cy", "Santiago de Chile");
    expect(await from("a Santiago de Chile", [long, read("bo", "Santiago")])).toEqual([
      "cy cy-key",
    ]);
    expect(await from("to Santiago de Chile", [long, read("bo", "to Santiago de Chile")])).toEqual(
      [],
    );
  });

  it("tells a copy without the space around it, and one of a text longer in lower case", async () => {
    expect(await from("Ana Ruiz", [read("ana", " Ana Ruiz ")])).toEqual(["ana ana-key"]);
    expect(await from("Ana Ruiz", [read("ana", "Ana Ruiz"), read("bo", "Ana Ruiz ")])).toEqual([]);
    expect(
      await from("\u039d\u0399\u039a\u039f\u03a3.x@y.gr", [
        read("ana", "\u039d\u0399\u039a\u039f\u03a3"),
      ]),
    ).toEqual(["ana ana-key"]);
    for (const name of ["\u0130pek", "\u0130brahim \u0130nce"]) {
      expect(await from(name, [read("ana", name)])).toEqual(["ana ana-key"]);
      expect(await from(`Hi ${name}!`, [read("ana", name)])).toEqual(["ana ana-key"]);
      expect(await from(`Hi ${name}!`, [read("ana", name), read("bo", name)])).toEqual([]);
    }
  });

  it("takes for the row's person's what a row of theirs says without a key of its own", async () => {
    expect(
      await from("Lima", [read("ana", "Lima"), read("bo", "Lima", { whoseOnly: true })]),
    ).toEqual([]);
  });

  it("takes for a copy what a row of theirs may have been copied only when someone else gives it", async () => {
    const unsure = read("bo", "Lima", { unsure: true });
    expect(await from("Lima", [read("ana", "Lima"), unsure])).toEqual(["ana ana-key"]);
    expect(await from("Lima", [unsure])).toEqual([]);
    const longer = read("bo", "Lima centro", { unsure: true });
    expect(await from("Lima centro", [read("ana", "Lima"), longer])).toEqual(["ana ana-key"]);
  });

  it("takes no id of the row's person for a copy", async () => {
    expect(await from("bo", [read("ana", "BO")])).toEqual([]);
    expect(await from({ of: "bo" }, [read("ana", { friend: "bo" })])).toEqual([]);
  });

  it("follows what was copied to the row before to whom it is of, under the key in place of theirs", async () => {
    const ana: HeldSource = {
      person: "ana",
      category: "contact",
      fingerprint: "old",
      key: { ...keyOf("old"), successor: "new" },
    };
    expect(await from("Ana Ruiz", [read("bo", "Ana Ruiz", { from: [ana] })])).toEqual(["ana new"]);
    expect(await from("Ana Ruiz", [read("cy", "Ana Ruiz", { from: [ana] })])).toEqual([
      "cy cy-key",
      "ana new",
    ]);
    expect(
      await from("Ana Ruiz", [
        read("cy", "Ana Ruiz", {
          from: [{ ...ana, key: null }],
          key: { fingerprint: "k", retained: false, successor: "k-2" },
        }),
      ]),
    ).toEqual(["cy k-2", "ana old"]);
    const back = { ...ana, person: "bo", key: keyOf("bo-key") };
    expect(await from("Bo Larsen", [read("cy", "Bo Larsen", { from: [back] })])).toEqual([
      "cy cy-key",
    ]);
  });
});

describe("copiedFrom, of the row's person in another category", () => {
  const inBooks = (value: unknown, more: Partial<ReadValue> = {}) =>
    read("bo", value, {
      category: "books",
      key: { fingerprint: "bo-books", retained: false },
      ...more,
    });
  const books: HeldSource = {
    person: "bo",
    category: "books",
    fingerprint: "bo-books",
    key: keyOf("bo-books"),
  };

  it("names it for what is read or given there, whole or in a text", async () => {
    expect(await from("12 High St", [inBooks("12 High St")])).toEqual(["bo bo-books"]);
    expect(await from("Lives at 12 High St", [inBooks("12 High St")])).toEqual(["bo bo-books"]);
    const event = eventOf({ address: "12 High St" }, { address: "bo books" });
    expect(await from("12 High St", [], event)).toEqual(["bo bo-books"]);
    expect(await from("elsewhere", [], event)).toEqual([]);
  });

  it("takes for the column's what its category gives too, or holds it within", async () => {
    const moved = inBooks("Lima");
    expect(await from("Lima", [moved, read("bo", "Lima")])).toEqual([]);
    expect(await from("Calle Lima 3", [moved, read("bo", "Calle Lima 3")])).toEqual([]);
    expect(await from("Calle Lima 3, Lima", [moved, read("bo", "Calle Lima 3")])).toEqual([
      "bo bo-books",
    ]);
    expect(await from("Lima", [moved, read("bo", "Lima", { unsure: true })])).toEqual([
      "bo bo-books",
    ]);
  });

  it.each([
    { asMuch: true, sources: [] },
    { asMuch: false, sources: ["bo bo-books"] },
  ])(
    "takes for the column's a field on its way there where it is kept as much: $asMuch",
    async ({ asMuch, sources }) => {
      const marks = { person: null, fields: ["address"], categories: {} } satisfies PersonalMarks;
      const event = eventOf({ address: "Lima" }, { address: "bo books" }, marks);
      expect(openedFieldsOf(event)[0]).toMatchObject({ declared: "default" });
      const asked: string[][] = [];
      const found = await copiedFrom({
        keys: {
          forOpen: async (_, fingerprint) => keyOf(fingerprint),
          keptAsMuch: async (...between) => {
            asked.push(between);
            return asMuch;
          },
        },
        handlings: [],
        event,
        person: "bo",
        category: "default",
        value: "Lima",
      });
      expect(found.map(({ person, fingerprint }) => `${person} ${fingerprint}`)).toEqual(sources);
      expect(asked).toEqual([["books", "default"]]);
    },
  );

  it("goes by what the event gives over what a row read held alike", async () => {
    const event = eventOf({ address: "Lima" }, { address: "bo orders" });
    expect(await from("Lima", [inBooks("Lima")], event)).toEqual(["bo bo-orders"]);
    expect(await from("Lima, 12 High St", [inBooks("12 High St")], event)).toEqual([
      "bo bo-orders",
      "bo bo-books",
    ]);
  });

  it("follows a copy written back, and one that went through someone else's row", async () => {
    expect(await from("Lima", [read("bo", "Lima", { from: [books] })])).toEqual(["bo bo-books"]);
    expect(await from("Lima", [read("cy", "Lima", { from: [books] })])).toEqual([
      "cy cy-key",
      "bo bo-books",
    ]);
  });

  it("names a source whose key is gone, whose category nothing says any more", async () => {
    const gone: HeldSource = { ...books, category: null, key: null };
    const ofGone = inBooks("Lima", { category: null, whoseOnly: true });
    for (const one of [read("bo", "Lima", { from: [gone] }), ofGone]) {
      const sources = await copiedFrom({
        keys: { forOpen: async () => null, keptAsMuch: async () => true },
        handlings: [{ event: null, reads: [one] }],
        event: null,
        person: "bo",
        category: "contact",
        value: "Lima",
      });
      expect(sources).toEqual([gone]);
    }
  });

  it("keeps the row's person's what they give in any category, when someone else gives it", async () => {
    const ana = read("ana", "Lima");
    expect(await from("Lima", [ana, inBooks("Lima")])).toEqual(["bo bo-books"]);
    expect(await from("Lima", [ana, read("bo", "Lima", { from: [books] })])).toEqual([
      "bo bo-books",
    ]);
  });
});

describe("fromText and sourcesIn", () => {
  it("say one source or several, each back as it was, and none", () => {
    const one = [{ person: "a person with spaces", fingerprint: "Zm9v+/==" }];
    const several = [...one, { person: "several:", fingerprint: "YmFy" }];
    expect(fromText([])).toBeNull();
    expect(sourcesIn(null)).toEqual([]);
    expect(fromText(one)).toBe('Zm9v+/== "a person with spaces"');
    expect(sourcesIn(fromText(one))).toEqual(one);
    expect(sourcesIn(fromText(several))).toEqual(several);
    const odd = [{ person: "c\0-1\ud800", fingerprint: "Zm9v" }];
    expect(fromText(odd)).toBe('Zm9v "c\\u0000-1\\ud800"');
    expect(sourcesIn(fromText(odd))).toEqual(odd);
    const text = String(fromText(several));
    expect(text > SEVERAL_SOURCES.gt && text < SEVERAL_SOURCES.lt).toBe(true);
  });
});
