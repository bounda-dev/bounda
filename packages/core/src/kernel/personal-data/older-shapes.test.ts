import { describe, expect, it } from "vitest";
import {
  pendingEvent,
  testMetadata,
  testPersonalKey,
  testSealedValue,
} from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { changedBy, olderShapeOf, shapeHolding, sourcesOf } from "./older-shapes.ts";
import { redactionSeals } from "./redaction.ts";

type Upcast = (payload: Record<string, unknown>, context: UpcastContext) => unknown;

// `customer.ContactSet`, in the version after its upcasts, which `contactSet` is stored in: its
// address is personal there, its floor is not.
const registryOf = (...upcasts: readonly Upcast[]): Registry =>
  ({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactSet: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                address: personal(z.string()).optional(),
                floor: notPersonal(z.number()).optional(),
              }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        retired: { customerLeft: { retired: true } },
        upcasts: { contactSet: { formerly: ["AddressSet"], upcasts } },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  }) as unknown as Registry;

const renamed = registryOf(({ value }) => ({ address: value, floor: 2 }));

const stored = (
  payload: Record<string, unknown>,
  { type = "ContactSet", schemaVersion = 1, system = false } = {},
): StoredEvent => ({
  ...pendingEvent({ aggregateType: "customer", aggregateId: "c-1", version: 1, type, payload }),
  id: "e-1",
  person: "c-1",
  position: 1,
  metadata: { ...testMetadata, schemaVersion, system },
});

const aggregatesOf = (registry: Registry) => buildAggregates({ registry, ports: {} });

describe("olderShapeOf", () => {
  const aggregates = aggregatesOf(renamed);

  it("runs an event stored in an older shape through its upcasts, told the name it was stored under", () => {
    const seen: string[] = [];
    const told = aggregatesOf(
      registryOf(({ value }, context) => {
        seen.push(context.type);
        return { address: value };
      }),
    );
    const shape = olderShapeOf({
      event: stored({ value: "Bilbao" }, { type: "AddressSet" }),
      aggregates: told,
    });
    expect(shape?.shapesOf({ value: "Bilbao" })).toEqual([
      { value: "Bilbao" },
      { address: "Bilbao" },
    ]);
    expect(seen).toEqual(["AddressSet"]);
  });

  it("reads the fields it is told as null in the stored shape, and nothing where an upcast throws", () => {
    const shape = olderShapeOf({ event: stored({ value: "Bilbao" }), aggregates });
    expect(shape?.shapesOf({ value: "Bilbao", other: 1 }, new Set(["value"]))).toEqual([
      { value: null, other: 1 },
      { address: null, floor: 2 },
    ]);
    const throwing = aggregatesOf(
      registryOf(({ value }) => ({ address: (value as string).toUpperCase() })),
    );
    expect(
      olderShapeOf({ event: stored({ value: "Bilbao" }), aggregates: throwing })?.shapesOf({
        value: null,
      }),
    ).toBeNull();
  });

  it("is nothing for an event in its current shape, of the runtime, of a type no module reads, or retired", () => {
    expect(olderShapeOf({ event: stored({}, { schemaVersion: 2 }), aggregates })).toBeNull();
    expect(olderShapeOf({ event: stored({}, { system: true }), aggregates })).toBeNull();
    expect(olderShapeOf({ event: stored({}, { type: "Unknown" }), aggregates })).toBeNull();
    expect(olderShapeOf({ event: stored({}, { type: "CustomerLeft" }), aggregates })).toBeNull();
    expect(
      olderShapeOf({ event: { ...stored({}), aggregateType: "gift" }, aggregates }),
    ).toBeNull();
  });
});

describe("shapeHolding", () => {
  it("names the latest shape that holds the field, a null value included, and none that none holds", () => {
    const shapes = [{ value: "a", note: "n" }, { address: "a", note: null }, { address: "a" }];
    expect(shapeHolding(shapes, "address")).toBe(2);
    expect(shapeHolding(shapes, "note")).toBe(1);
    expect(shapeHolding(shapes, "value")).toBe(0);
    expect(shapeHolding(shapes, "phone")).toBeNull();
    expect(shapeHolding(["text", null], "value")).toBeNull();
  });
});

describe("olderShapeOf of an event stored past the first version", () => {
  it("upcasts it from the version it was stored in", () => {
    const twice = registryOf(
      ({ value }) => ({ address: value }),
      ({ address }) => ({ address, floor: 2 }),
    );
    const payload = { address: "Bilbao" };
    const shape = olderShapeOf({
      event: stored(payload, { schemaVersion: 2 }),
      aggregates: aggregatesOf(twice),
    });
    expect(shape?.shapesOf(payload)).toEqual([
      { address: "Bilbao" },
      { address: "Bilbao", floor: 2 },
    ]);
  });
});

describe("sourcesOf", () => {
  const found = (
    upcast: Upcast,
    payload: Record<string, unknown>,
    field: string,
    sealed: readonly string[] = [],
    marked: readonly string[] = [],
  ) => {
    const event = stored(payload);
    const shape = olderShapeOf({ event, aggregates: aggregatesOf(registryOf(upcast)) });
    if (shape === null) throw new Error("not older");
    return sourcesOf({
      shape,
      payload,
      candidates: Object.keys(payload),
      sealed: new Set(sealed),
      marked: new Set(marked),
      at: 1,
      field,
    });
  };
  const sources = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
    found(upcast, payload, field).fields;

  it("takes the stored field a field was renamed from", () => {
    expect(
      sources(({ value }) => ({ address: value }), { id: "c-1", value: "Bilbao" }, "address"),
    ).toEqual(["value"]);
  });

  it("takes every stored field a field is made of, until nothing they give is left in it", () => {
    expect(
      sources(
        ({ street, city }) => ({ address: `${street}, ${city}` }),
        { street: "Gran Vía", city: "Bilbao" },
        "address",
      ),
    ).toEqual(["street", "city"]);
    expect(
      sources(
        ({ value, previous }) => ({ address: value ?? previous }),
        { previous: "Getxo", value: "Bilbao" },
        "address",
      ),
    ).toEqual(["value", "previous"]);
  });

  it("takes none for a field no stored value gives, nor one whose null the upcasts cannot read, which it tells only of a sealed one", () => {
    expect(sources(() => ({ floor: 2 }), { value: "Bilbao" }, "floor")).toEqual([]);
    expect(
      sources(
        ({ value, id }) => ({ address: `${value}`, key: (id as string).trim() }),
        { id: "c-1", value: "Bilbao" },
        "address",
      ),
    ).toEqual(["value"]);
    const upper: Upcast = ({ value, id }) => ({
      address: (value as string).toUpperCase(),
      key: (id as string).trim(),
    });
    const payload = { id: "c-1", value: "Bilbao" };
    expect(found(upper, payload, "address")).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      held: true,
    });
    expect(found(upper, payload, "address", ["value"])).toEqual({
      fields: [],
      selectors: [],
      unread: true,
      held: true,
    });
    expect(found(() => ({ floor: 2 }), { value: "Bilbao" }, "floor").held).toBe(true);
    expect(
      found(({ value }) => ({ address: null, floor: value }), { value: "Bilbao" }, "address", [
        "value",
      ]),
    ).toEqual({ fields: [], selectors: [], unread: false, held: false });
    // Read as `null`, as a sealed one whose key is gone reads, it gives no value.
    expect(
      found(({ value }) => ({ address: value }), { value: null }, "address", ["value"]),
    ).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      held: false,
    });
    expect(
      found(({ value }) => ({ address: value ?? undefined }), { value: "Bilbao" }, "address"),
    ).toEqual({ fields: ["value"], selectors: [], unread: false, held: false });
    // Nor one that holds the value as it is, whose null the upcasts cannot read.
    const trimmed: Upcast = ({ value }) => ({ address: (value as string).trim() });
    expect(found(trimmed, { value: "Bilbao" }, "address", ["value"])).toEqual({
      fields: [],
      selectors: [],
      unread: true,
      held: true,
    });
    expect(found(trimmed, { value: "Bilbao" }, "address").unread).toBe(false);
    // A stored field that holds the value the upcasts ignore is not where it comes from.
    expect(found(() => ({ floor: 2 }), { value: 2 }, "floor")).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      held: true,
    });
  });

  it("tells, of sealed fields the upcasts read as null one at a time but not together, that it cannot take them", () => {
    const either: Upcast = ({ first, second }) => ({
      address: ((first ?? second) as string).trim(),
    });
    const payload = { first: "Bilbao", second: "Bilbao" };
    expect(found(either, payload, "address", ["first", "second"])).toEqual({
      fields: [],
      selectors: [],
      unread: true,
      held: true,
    });
    expect(found(either, payload, "address")).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      held: true,
    });
    expect(found(either, payload, "address", ["first"]).unread).toBe(true);
    const joined: Upcast = ({ first, second }) => ({
      address:
        first === null && second === null
          ? (null as unknown as string).trim()
          : `${first ?? ""}${second ?? ""}`,
    });
    expect(found(joined, { first: "Bil", second: "bao" }, "address")).toEqual({
      fields: ["first", "second"],
      selectors: [],
      unread: true,
      held: true,
    });
  });

  it("takes the stored fields that hold the value together, as either stands in for the other", () => {
    expect(
      sources(
        ({ contact, email }) => ({ email: contact ?? email }),
        { id: "c-1", email: "ann@example.com", contact: "ann@example.com" },
        "email",
      ),
    ).toEqual(["email", "contact"]);
    expect(
      found(
        ({ contact, email }) => ({ email: contact ?? email }),
        { id: "c-1", email: "ann@example.com", contact: "ann@example.com" },
        "email",
      ).held,
    ).toBe(false);
  });

  it("takes the stored field that holds the value, sealed, marked or neither, never one that only selects or guards it", () => {
    const selected: Upcast = ({ channel, contact }) => ({
      email: channel === "email" ? contact : undefined,
    });
    expect(sources(selected, { channel: "email", contact: "ann@example.com" }, "email")).toEqual([
      "contact",
    ]);
    const lowered: Upcast = ({ channel, contact }) => ({
      email: channel === "email" && typeof contact === "string" ? contact.toLowerCase() : null,
    });
    const payload = { channel: "email", contact: "Ann@Example.com" };
    expect(found(lowered, payload, "email", ["contact"])).toEqual({
      fields: ["contact"],
      selectors: [],
      unread: false,
      held: false,
    });
    expect(found(lowered, payload, "email", [], ["contact"]).fields).toEqual(["contact"]);
    expect(sources(lowered, payload, "email")).toEqual(["contact"]);
  });

  it("takes the stored field whose null leaves the upcasts no shape to hold the field", () => {
    const shapeless: Upcast = ({ value }) => (value === null ? null : { address: value });
    expect(found(shapeless, { value: "Bilbao" }, "address")).toEqual({
      fields: ["value"],
      selectors: [],
      unread: false,
      held: false,
    });
  });

  it("takes a sealed stored field alone where it empties the field, though another holds the same value", () => {
    const cities: Upcast = ({ billingCity, shippingCity }) => ({
      address: billingCity,
      shipping: shippingCity,
    });
    expect(
      found(cities, { billingCity: "Bilbao", shippingCity: "Bilbao" }, "address", [
        "billingCity",
        "shippingCity",
      ]),
    ).toEqual({ fields: ["billingCity"], selectors: [], unread: false, held: false });
    const flags: Upcast = ({ consent, active }) => ({ address: consent, active });
    expect(found(flags, { consent: true, active: true }, "address", ["consent"]).fields).toEqual([
      "consent",
    ]);
  });

  it("takes a sealed value alone, never the kind in the clear that tells where it goes", () => {
    const trimmed: Upcast = ({ value, kind }) =>
      kind === "home"
        ? { address: (value as string | null)?.trim(), label: kind }
        : { phone: value, label: kind };
    expect(
      found(trimmed, { value: " Bilbao ", kind: "home" }, "address", ["value"]).fields,
    ).toEqual(["value"]);
  });

  it("takes the sealed stored field that holds the value, never one that only guards it, and every one a value is made of", () => {
    const consented: Upcast = ({ consent, email }) => ({ email: consent ? email : null });
    for (const payload of [
      { consent: true, email: "ann@example.com" },
      { email: "ann@example.com", consent: true },
    ]) {
      expect(found(consented, payload, "email", ["consent", "email"]).fields).toEqual(["email"]);
    }
    const named: Upcast = ({ firstName, lastName }) => ({
      fullName: firstName === null || lastName === null ? null : `${firstName} ${lastName}`,
    });
    expect(
      found(named, { firstName: "Ann", lastName: "Smith" }, "fullName", ["firstName", "lastName"])
        .fields,
    ).toEqual(["firstName", "lastName"]);
  });

  it("takes the sealed stored field the upcasts make the value of, never one that only guards it, whatever the value's kind", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload)).fields;
    const normalised: Upcast = ({ consent, email }) => ({
      email: consent ? (email === null ? null : (email as string).trim().toLowerCase()) : null,
    });
    expect(sealed(normalised, { consent: true, email: " Ann@Example.com " }, "email")).toEqual([
      "email",
    ]);
    // A date its upcast parses, and the part of an email before the `@`.
    const born: Upcast = ({ consent, date }) => ({
      born: consent && date !== null ? new Date(date as string).toISOString() : null,
    });
    expect(sealed(born, { consent: true, date: "2026-06-01" }, "born")).toEqual(["date"]);
    const user: Upcast = ({ consent, email }) => ({
      user: consent && email !== null ? (email as string).split("@")[0] : null,
    });
    for (const email of ["ann@example.com", "zz@example.com", "ZZ@example.com", "99@example.com"]) {
      expect(sealed(user, { consent: true, email }, "user")).toEqual(["email"]);
    }
    const signed: Upcast = ({ consent, sign }) => ({
      sign: consent && sign !== null ? (sign as string).trim() : null,
    });
    expect(sealed(signed, { consent: true, sign: " - " }, "sign")).toEqual(["sign"]);
    const level: Upcast = ({ consent, floor }) => ({
      level: consent && floor !== null ? (floor as number) * 10 : null,
    });
    expect(sealed(level, { consent: true, floor: 3 }, "level")).toEqual(["floor"]);
    const risk: Upcast = ({ consent, smoker }) => ({
      risk: consent && smoker !== null ? (smoker ? "high" : "low") : null,
    });
    expect(sealed(risk, { consent: true, smoker: true }, "risk")).toEqual(["smoker"]);
    const placed: Upcast = ({ consent, contact, lines }) => ({
      address: consent
        ? ((contact as { address?: string } | null)?.address?.toUpperCase() ?? null)
        : null,
      street: consent ? ((lines as string[] | null)?.join(", ").toUpperCase() ?? null) : null,
    });
    const contact = { consent: true, contact: { address: "Bilbao" }, lines: ["Gran Vía 1"] };
    expect(sealed(placed, contact, "address")).toEqual(["contact"]);
    expect(sealed(placed, contact, "street")).toEqual(["lines"]);
    // Of two that hold an equal value, the one the field takes, not the one that guards it.
    const active: Upcast = ({ consent, active }) => ({ address: consent ? active : null });
    expect(sealed(active, { consent: true, active: true }, "address")).toEqual(["active"]);
  });

  it("takes, once it took what holds the value, never the guard whose null empties what is left, joined, nested or nested two deep", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload));
    const joined: Upcast = ({ consent, first, last }) => ({
      fullName: consent ? `${first} ${last}` : null,
    });
    expect(sealed(joined, { consent: true, first: "Ann", last: "Lee" }, "fullName")).toEqual({
      fields: ["first", "last"],
      selectors: [],
      unread: false,
      held: true,
    });
    const nested: Upcast = ({ consent, street, city }) => ({
      address: consent ? { street, city } : null,
    });
    const deeper: Upcast = ({ consent, street, city }) => ({
      address: consent ? { home: { street, city } } : null,
    });
    for (const upcast of [nested, deeper]) {
      expect(
        sealed(upcast, { consent: true, street: "Gran Vía", city: "Bilbao" }, "address").fields,
      ).toEqual(["street", "city"]);
    }
    // Where a value it falls back to is left, that value, held in the clear, not the guard.
    const fallback: Upcast = ({ consent, email, backup }) => ({
      email: consent ? (email ?? backup) : null,
    });
    expect(
      found(
        fallback,
        { consent: true, email: "ann@example.com", backup: "lee@example.com" },
        "email",
        ["consent", "email"],
      ).fields,
    ).toEqual(["email", "backup"]);
  });

  it("takes no guard that sends the value to a branch that holds another, of any kind, but a value of two that the field holds as it is", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload)).fields;
    const anonymous: Upcast = ({ consent, first, last }) => ({
      fullName: consent ? `${first} ${last}` : "anonymous",
    });
    expect(sealed(anonymous, { consent: true, first: "Ann", last: "Lee" }, "fullName")).toEqual([
      "first",
      "last",
    ]);
    const elsewhere: Upcast = ({ kind, value }) => ({
      address: kind === "home" ? ((value as string | null)?.trim() ?? null) : "elsewhere",
    });
    expect(sealed(elsewhere, { kind: "home", value: " Bilbao " }, "address")).toEqual(["value"]);
    const adult: Upcast = ({ age, name }) => ({
      label: (age as number) >= 18 ? `${name}, adult` : "a minor",
    });
    expect(sealed(adult, { age: 33, name: "Ann" }, "label")).toEqual(["name"]);
    const verified: Upcast = ({ email, verified }) => ({ contact: { email, verified } });
    expect(sealed(verified, { email: "ann@example.com", verified: true }, "contact")).toEqual([
      "email",
      "verified",
    ]);
    const labelled: Upcast = ({ name, verified }) => ({ label: `${name} (${verified})` });
    expect(sealed(labelled, { name: "Ann", verified: false }, "label")).toEqual([
      "name",
      "verified",
    ]);
  });

  it("tells it cannot take a sealed stored field the value comes from whose null the upcasts cannot read, though a guard empties the field, and none that gives another", () => {
    const born: Upcast = ({ consent, dob }) => ({
      born: consent ? (dob as string).slice(0, 4) : null,
    });
    const payload = { consent: true, dob: "1990-05-01" };
    expect(found(born, payload, "born", ["consent", "dob"]).unread).toBe(true);
    expect(found(born, payload, "born", ["dob"], ["consent"]).unread).toBe(true);
    const greeted: Upcast = ({ name, dob }) => ({
      greeting: name ? `${name} ${(dob as string).slice(0, 4)}` : null,
    });
    expect(
      found(greeted, { name: "Ann", dob: "1990-05-01" }, "greeting", ["name", "dob"]).unread,
    ).toBe(true);
    const keyed: Upcast = ({ id, value }) => ({
      address: `Hi ${value}`,
      key: (id as string).trim(),
    });
    expect(found(keyed, { id: "c-1", value: "Ann" }, "address", ["id", "value"])).toEqual({
      fields: ["value"],
      selectors: [],
      unread: false,
      held: true,
    });
  });

  it("takes, past the sealed stored fields a value is made of, none in the clear that only guards what is left, joined, nested or nested two deep", () => {
    const greeted: Upcast = ({ optIn, name }) => ({ greeting: optIn ? `Hi ${name}` : null });
    expect(found(greeted, { optIn: true, name: "Ann" }, "greeting", ["name"])).toEqual({
      fields: ["name"],
      selectors: [],
      unread: false,
      held: true,
    });
    const nested: Upcast = ({ optIn, street }) => ({ address: optIn ? { street } : null });
    const deeper: Upcast = ({ optIn, street }) => ({
      address: optIn ? { home: { street } } : null,
    });
    for (const upcast of [nested, deeper]) {
      expect(
        found(upcast, { optIn: true, street: "Gran Vía" }, "address", ["street"]).fields,
      ).toEqual(["street"]);
    }
    const prefixed: Upcast = ({ locale, phone }) => ({
      phone: locale === "es" ? `+34 ${phone}` : phone,
    });
    expect(found(prefixed, { locale: "es", phone: "600" }, "phone", ["phone"]).fields).toEqual([
      "phone",
    ]);
  });

  it("takes, past the sealed stored fields a value is made of, none in the clear that is only a part of it", () => {
    const titled: Upcast = ({ title, name }) => ({ fullName: `${title} ${name}` });
    expect(found(titled, { title: "Dr", name: "Ann" }, "fullName", ["name"])).toEqual({
      fields: ["name"],
      selectors: [],
      unread: false,
      held: true,
    });
    const nested: Upcast = ({ street, country }) => ({ address: { street, country } });
    expect(
      found(nested, { street: "Gran Vía", country: "ES" }, "address", ["street"]).fields,
    ).toEqual(["street"]);
    // Whole, as the value the field falls back to, it is taken.
    const either: Upcast = ({ value, previous }) => ({ address: value ?? previous });
    expect(
      found(either, { value: "Bilbao", previous: "Getxo" }, "address", ["value"]).fields,
    ).toEqual(["value", "previous"]);
    const listed: Upcast = ({ street, city, kind }) => ({
      address:
        kind === null ? null : [street, city].filter((part) => part !== null).join(", ") || null,
    });
    expect(
      found(listed, { street: "Gran Vía", city: "Bilbao", kind: "home" }, "address", ["street"])
        .fields,
    ).toEqual(["street", "city"]);
  });

  it("takes, of those nothing marks, the value alone where it empties the field, and the kind whose null moves it elsewhere only where nothing else does", () => {
    const payload = { value: " Bilbao ", kind: "home" };
    const placed: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: (value as string | null)?.trim() } : { phone: value };
    expect(found(placed, payload, "address")).toEqual({
      fields: ["value"],
      selectors: [],
      unread: false,
      held: false,
    });
    const careless: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: (value as string).trim() } : { phone: value };
    expect(found(careless, payload, "address")).toEqual({
      fields: ["kind"],
      selectors: ["kind"],
      unread: false,
      held: false,
    });
  });

  it("takes sealed stored fields together where none alone empties the field, and falls back to those nothing marks while it still holds what they give", () => {
    const either: Upcast = ({ value, previous }) => ({ address: value ?? previous });
    expect(
      found(either, { previous: "Getxo", value: "Bilbao" }, "address", ["value"]).fields,
    ).toEqual(["value", "previous"]);
    const composed: Upcast = ({ street, city }) => ({ address: `${street}, ${city}` });
    expect(
      found(composed, { street: "Gran Vía", city: "Bilbao" }, "address", ["street", "city"]),
    ).toEqual({ fields: ["street", "city"], selectors: [], unread: false, held: true });
    const joined: Upcast = ({ street, city, kind }) => ({
      address:
        kind === "home" ? [street, city].filter((part) => part !== null).join(", ") || null : null,
    });
    expect(
      found(joined, { street: "Gran Vía", city: "Bilbao", kind: "home" }, "address", [
        "street",
        "city",
      ]),
    ).toEqual({ fields: ["street", "city"], selectors: [], unread: false, held: false });
  });
});

describe("changedBy", () => {
  it("names every field of the shape that nulling the stored fields changes, none where the upcasts cannot read it either way", () => {
    const split: Upcast = ({ contact }) => {
      const held = contact as { address?: string; phone?: string } | null;
      return { address: held?.address ?? null, phone: held?.phone ?? null, floor: 2 };
    };
    const payload = { contact: { address: "Bilbao", phone: "600" } };
    const shape = olderShapeOf({
      event: stored(payload),
      aggregates: aggregatesOf(registryOf(split)),
    });
    if (shape === null) throw new Error("not older");
    expect(changedBy({ shape, payload, at: 1, nulled: new Set(["contact"]) })).toEqual([
      "address",
      "phone",
    ]);
    expect(changedBy({ shape, payload, at: 0, nulled: new Set(["contact"]) })).toEqual(["contact"]);
    expect(changedBy({ shape, payload, at: 1, nulled: new Set() })).toEqual([]);
    const flipped = olderShapeOf({
      event: stored({ value: "Bilbao" }),
      aggregates: aggregatesOf(
        registryOf(({ value }) => (value === null ? { phone: "none" } : { address: value })),
      ),
    });
    if (flipped === null) throw new Error("not older");
    expect(
      changedBy({
        shape: flipped,
        payload: { value: "Bilbao" },
        at: 1,
        nulled: new Set(["value"]),
      }),
    ).toEqual(["address", "phone"]);
    const placed = olderShapeOf({
      event: stored({ value: "Bilbao", kind: "home" }),
      aggregates: aggregatesOf(
        registryOf(({ value, kind }) => (kind === "home" ? { address: value } : { phone: value })),
      ),
    });
    if (placed === null) throw new Error("not older");
    // The phone appears, though as `null`.
    expect(
      changedBy({
        shape: placed,
        payload: { value: "Bilbao", kind: "home" },
        at: 1,
        nulled: new Set(["value", "kind"]),
      }),
    ).toEqual(["address", "phone"]);
    const noted = olderShapeOf({
      event: stored({ value: "Bilbao" }),
      aggregates: aggregatesOf(
        registryOf(({ value }) => (value === null ? {} : { address: value, note: null })),
      ),
    });
    if (noted === null) throw new Error("not older");
    // The note goes, though it was `null`.
    expect(
      changedBy({ shape: noted, payload: { value: "Bilbao" }, at: 1, nulled: new Set(["value"]) }),
    ).toEqual(["address", "note"]);
    const throwing = olderShapeOf({
      event: stored({ value: "Bilbao" }),
      aggregates: aggregatesOf(registryOf(({ value }) => ({ address: (value as string).trim() }))),
    });
    if (throwing === null) throw new Error("not older");
    expect(
      changedBy({
        shape: throwing,
        payload: { value: "Bilbao" },
        at: 1,
        nulled: new Set(["value"]),
      }),
    ).toEqual([]);
    expect(
      changedBy({ shape: throwing, payload: { value: 3 }, at: 1, nulled: new Set(["value"]) }),
    ).toEqual([]);
  });
});

describe("redactionSeals of an event stored in an older shape", () => {
  const found = testPersonalKey("k-1").fingerprint;
  const seals = async (
    upcasts: Upcast | readonly Upcast[],
    payload: Record<string, unknown> | null,
    fields: string[],
    // The fields each set the store recorded under the former name marks, `null` for one that
    // marks nothing.
    sets: readonly (readonly string[] | null)[] = [],
  ) => {
    const storage = await memory().createStorage();
    if (sets.length > 0) {
      await storage.eventStore.recordMarks({
        marks: sets.map((recorded, index) => ({
          aggregateType: "customer",
          type: "AddressSet",
          fingerprint: `then-${index}`,
          marks: recorded === null ? null : { person: null, fields: recorded, categories: {} },
        })),
        at: "2026-01-01T00:00:00.000Z",
      });
    }
    await storage.eventStore.append({
      aggregateType: "customer",
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: "customer",
          aggregateId: "c-1",
          version: 1,
          type: "ContactSet",
          id: "e-1",
          person: "c-1",
          payload,
        }),
      ],
    });
    return redactionSeals({
      eventStore: storage.eventStore,
      keys: { find: async (_person, fingerprint) => (fingerprint === found ? {} : null) as never },
      aggregates: aggregatesOf(
        registryOf(...(typeof upcasts === "function" ? [upcasts] : upcasts)),
      ),
      processes: { byName: {} },
      personId: "c-1",
      targets: [
        { aggregateType: "customer", aggregateId: "c-1", type: "ContactSet", id: "e-1", fields },
      ],
    });
  };
  const moved: Upcast = ({ value }) => ({ address: value, floor: 2 });

  it("seals a field of the current shape by the stored field it comes from, while a key the person holds opens it", async () => {
    expect(await seals(moved, { value: testSealedValue("c-1", "k-1") }, ["address"])).toBe(true);
    expect(await seals(moved, { value: testSealedValue("c-1", "k-2") }, ["address"])).toBe(false);
    expect(await seals(moved, { value: testSealedValue("c-2", "k-1") }, ["address"])).toBe(false);
  });

  it("seals a value held in the clear that a field the current shape marks comes from, and none it leaves unmarked", async () => {
    expect(await seals(moved, { value: "Bilbao" }, ["address"])).toBe(true);
    expect(await seals(moved, { value: "Bilbao" }, ["floor"])).toBe(false);
  });

  it("seals, where the upcasts cannot read the envelopes, any value a key the person holds opens, or held in the clear", async () => {
    const reading: Upcast = ({ value }) => ({ address: (value as string).toUpperCase() });
    expect(await seals(reading, { value: testSealedValue("c-1", "k-1") }, ["address"])).toBe(true);
    expect(await seals(reading, { value: testSealedValue("c-1", "k-2") }, ["address"])).toBe(false);
    // An envelope they read as text, but not its `null`.
    const texting: Upcast = ({ value }) => ({ address: (value as object).toString() });
    expect(await seals(texting, { value: testSealedValue("c-1", "k-1") }, ["address"])).toBe(true);
    // In the clear, what the upcasts make of it is what they read.
    expect(await seals(reading, { value: "Bilbao" }, ["address"])).toBe(false);
  });

  it("takes a value held in the clear alone, marked by the marks of now, a set the store recorded or nothing, never the kind beside it that tells where it goes", async () => {
    const trimmed = (value: unknown) => (value === null ? null : (value as string).trim());
    const named: Upcast = ({ address, kind }) =>
      kind === "home" ? { address: trimmed(address), floor: 1 } : { floor: 0 };
    expect(await seals(named, { address: " Bilbao ", kind: "home" }, ["address"])).toBe(true);
    const valued: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: trimmed(value), floor: 1 } : { floor: 0 };
    const payload = { value: " Bilbao ", kind: "home" };
    expect(await seals(valued, payload, ["address"], [["value"]])).toBe(true);
    expect(await seals(valued, payload, ["address"])).toBe(true);
  });

  it("seals a value held in the clear alone, marked or not, never the kind that guards it, whose null empties another field too", async () => {
    const trimmed = (value: unknown) => (value === null ? null : (value as string).trim());
    // The kind's null empties the floor as well: taken with the value, it would change that too.
    const placed = (stored: string): Upcast => {
      return (payload) => ({
        address: payload.kind === "home" ? trimmed(payload[stored]) : null,
        floor: payload.kind === null ? null : 1,
      });
    };
    expect(await seals(placed("address"), { address: " Bilbao ", kind: "home" }, ["address"])).toBe(
      true,
    );
    const payload = { value: " Bilbao ", kind: "home" };
    expect(await seals(placed("value"), payload, ["address"], [["value"]])).toBe(true);
    expect(await seals(placed("value"), payload, ["address"], [null, ["value"]])).toBe(true);
    expect(await seals(placed("value"), payload, ["address"], [["note"]])).toBe(true);
    expect(await seals(placed("value"), payload, ["address"])).toBe(true);
  });

  it("never seals a value held in the clear under the marks of now for a field only an earlier shape holds", async () => {
    const dropped: Upcast[] = [({ value }) => ({ address: value }), () => ({ floor: 2 })];
    expect(await seals(dropped, { value: "Bilbao" }, ["address"])).toBe(false);
    expect(await seals(dropped, { value: testSealedValue("c-1", "k-1") }, ["address"])).toBe(true);
  });

  it("seals nothing of an event that holds no fields", async () => {
    expect(await seals(moved, null, ["address"])).toBe(false);
  });

  it("never seals a kind held in the clear under the category of the field asked, though nothing else empties it", async () => {
    const careless: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: (value as string).trim() } : { phone: value };
    expect(await seals(careless, { value: " Bilbao ", kind: "home" }, ["address", "phone"])).toBe(
      false,
    );
  });

  it("seals a stored field that feeds a field of the current shape besides those asked once the event is written in that shape, and counts it as waiting where nothing writes it so", async () => {
    const split: Upcast = ({ contact }) => {
      const held = contact as { address?: string; phone?: string } | null;
      return { address: held?.address ?? null, phone: held?.phone ?? null };
    };
    const payload = { contact: { address: "Bilbao", phone: "600" } };
    expect(await seals(split, payload, ["address"])).toBe(true);
    expect(await seals(split, payload, ["address", "phone"])).toBe(true);
    // The phone only a shape between holds: no part of the redaction applies, and it waits.
    const dropped: Upcast[] = [split, ({ address }) => ({ address })];
    expect(await seals(dropped, payload, ["phone"])).toBe(true);
  });

  it("seals a personal object sealed for the person, which the upcasts read as one that holds nothing", async () => {
    const split: Upcast = ({ contact }) => {
      const held = contact as { address?: string; phone?: string } | null;
      return { address: held?.address ?? null, phone: held?.phone ?? null };
    };
    for (const fields of [["address"], ["address", "phone"]]) {
      expect(await seals(split, { contact: testSealedValue("c-1", "k-1") }, fields)).toBe(true);
      expect(await seals(split, { contact: testSealedValue("c-1", "k-2") }, fields)).toBe(false);
    }
  });

  it("never seals a value held in the clear under the category of the field asked where the current shape leaves its own field unmarked", async () => {
    const reused: Upcast = ({ floor }) => ({ address: floor, floor: 2 });
    expect(await seals(reused, { floor: "3B" }, ["address"])).toBe(false);
    expect(
      await seals(({ door }) => ({ address: door, floor: 2 }), { door: "3B" }, ["address"]),
    ).toBe(true);
  });
});
