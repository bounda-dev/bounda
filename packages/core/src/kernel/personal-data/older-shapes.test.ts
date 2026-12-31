import { describe, expect, it } from "vitest";
import {
  pendingEvent,
  testMetadata,
  testPersonalKey,
  testSealedValue,
} from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { testWrapping } from "../test-support.ts";
import { isSealed } from "./crypto.ts";
import {
  changedBy,
  fedBy,
  fedEnvelopes,
  fedFrom,
  namesThrough,
  olderShapeOf,
  redactedFeeds,
  shapeHolding,
  sourcesOf,
} from "./older-shapes.ts";
import { checkReachable, currentNamingOf, redactionSeals, redactWithin } from "./redaction.ts";
import { blockedRowOf } from "./redaction-parts.ts";
import { waitsRowOf } from "./redaction-waits.ts";

type Upcast = (payload: Record<string, unknown>, context: UpcastContext) => unknown;

// `customer.ContactSet`, in the version after its upcasts, which `contactSet` is stored in: its
// address is personal there, its floor is not.
const registryMarking = (marked: boolean, upcasts: readonly Upcast[]): Registry =>
  ({
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          contactSet: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                address: (marked ? personal(z.string()) : notPersonal(z.string())).optional(),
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

const registryOf = (...upcasts: readonly Upcast[]): Registry => registryMarking(true, upcasts);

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

describe("currentFrom", () => {
  it("runs a shape through the upcasts after the one it is read as, and nothing where one throws", () => {
    const shape = olderShapeOf({
      event: stored({ value: "Bilbao" }),
      aggregates: aggregatesOf(
        registryOf(
          ({ value }) => ({ address: value }),
          ({ address }) => ({ address, floor: 2 }),
        ),
      ),
    });
    expect(shape?.currentFrom(0, { value: "Bilbao" })).toEqual({ address: "Bilbao", floor: 2 });
    expect(shape?.currentFrom(1, { address: "Getxo" })).toEqual({ address: "Getxo", floor: 2 });
    expect(shape?.currentFrom(1, null)).toBeNull();
  });
});

describe("fedBy", () => {
  const fed = (upcasts: readonly Upcast[], payload: Record<string, unknown>, field: string) => {
    const shape = olderShapeOf({
      event: stored(payload),
      aggregates: aggregatesOf(registryOf(...upcasts)),
    });
    if (shape === null) throw new Error("not older");
    return fedBy({ shape, payload, at: 0, field });
  };

  it("names the fields of the current shape that change once the field reads otherwise, its null or another value", () => {
    const twice: Upcast[] = [
      ({ value }) => ({ address: value }),
      ({ address }) => ({ address, floor: 2 }),
    ];
    expect(fed(twice, { value: "Bilbao" }, "value")).toEqual(["address"]);
    // Its null gives the field what it holds, another value does not.
    const defaulted: Upcast[] = [({ value }) => ({ address: value ?? "Bilbao" })];
    expect(fed(defaulted, { value: "Bilbao" }, "value")).toEqual(["address"]);
  });

  it("is nothing where the upcasts read neither the event, nor any other value of the field, as a shape", () => {
    const trimmed: Upcast[] = [({ value }) => ({ address: (value as string).trim() })];
    expect(fed(trimmed, { value: 3 }, "value")).toBeNull();
    const CITIES: Readonly<Record<string, string>> = { BIO: "Bilbao" };
    const looked: Upcast[] = [
      ({ code }) => ({ address: (CITIES[code as string] as string).toUpperCase() }),
    ];
    expect(fed(looked, { code: "BIO" }, "code")).toBeNull();
    const unshaped: Upcast[] = [({ value }) => (value === null ? { address: null } : value)];
    expect(fed(unshaped, { value: "Bilbao" }, "value")).toBeNull();
  });
});

describe("fedFrom", () => {
  const fed = (payload: Record<string, unknown>, upcast: Upcast) => {
    const shape = olderShapeOf({
      event: stored(payload),
      aggregates: aggregatesOf(registryOf(upcast)),
    });
    if (shape === null) throw new Error("not older");
    return fedFrom({ shape, payload, fields: Object.keys(payload) });
  };

  it("tells by each current field every stored one whose value gives it", () => {
    expect(
      fed({ street: "Main", town: "Oz", note: "x" }, ({ street, town, note }) => ({
        address: `${street}, ${town}`,
        note,
      })),
    ).toEqual(
      new Map([
        ["address", ["street", "town"]],
        ["note", ["note"]],
      ]),
    );
  });

  it("tells nothing of an event the upcasts make no object of", () => {
    expect(fed({ street: "Main" }, () => null)).toEqual(new Map());
  });

  it("takes every current field as given by one the upcasts cannot tell of", () => {
    const strict: Upcast = ({ street }) => {
      if (street !== "Main") throw new Error("another street");
      return { address: street, country: "Oz" };
    };
    expect(fed({ street: "Main" }, strict)).toEqual(
      new Map([
        ["address", ["street"]],
        ["country", ["street"]],
      ]),
    );
  });
});

describe("namesThrough", () => {
  const names = (stored1: string, field: string, ...upcasts: readonly Upcast[]) => {
    const payload = { addr: "Main", note: "x" };
    const shape = olderShapeOf({
      event: stored(payload),
      aggregates: aggregatesOf(registryOf(...upcasts)),
    });
    if (shape === null) throw new Error("not older");
    return namesThrough({ shape, payload, stored: stored1, field });
  };

  it("tells the name a value had in each shape, once where it kept it", () => {
    expect(
      names(
        "addr",
        "address",
        ({ addr, note }) => ({ street: addr, note }),
        ({ street, note }) => ({ street, remark: note }),
        ({ street, remark }) => ({ address: street, remark }),
      ),
    ).toEqual(["addr", "street", "address"]);
  });

  it("tells none where the upcasts throw", () => {
    expect(
      names("addr", "address", () => {
        throw new Error("the upcast reads no such value");
      }),
    ).toBeNull();
  });

  it("follows the one of those a value was split in that gives the field", () => {
    expect(
      names(
        "addr",
        "town",
        ({ addr }) => ({ street: addr, city: addr }),
        ({ street, city }) => ({ address: street, town: city }),
      ),
    ).toEqual(["addr", "city", "town"]);
  });

  it("tells none where a shape in between does not tell, nor of a name another value had before", () => {
    expect(
      names(
        "addr",
        "address",
        ({ addr, note }) => ({ street: String(addr).slice(0), note }),
        ({ note }) => ({ address: note }),
      ),
    ).toBe(null);
    expect(names("addr", "note", ({ addr }) => ({ note: addr }))).toBe(null);
    expect(
      names(
        "addr",
        "address",
        ({ addr, note }) => ({ street: addr, address: note }),
        ({ street }) => ({ address: street }),
      ),
    ).toBe(null);
  });

  it("goes on past a name another value took once this one left it", () => {
    expect(names("addr", "address", ({ addr, note }) => ({ address: addr, addr: note }))).toEqual([
      "addr",
      "address",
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
      unsure: false,
      held: true,
    });
    expect(found(upper, payload, "address", ["value"])).toEqual({
      fields: [],
      selectors: [],
      unread: true,
      unsure: false,
      held: true,
    });
    expect(found(() => ({ floor: 2 }), { value: "Bilbao" }, "floor").held).toBe(true);
    expect(
      found(({ value }) => ({ address: null, floor: value }), { value: "Bilbao" }, "address", [
        "value",
      ]),
    ).toEqual({ fields: [], selectors: [], unread: false, unsure: false, held: false });
    // Read as `null`, as a sealed one whose key is gone reads, it gives no value.
    expect(
      found(({ value }) => ({ address: value }), { value: null }, "address", ["value"]),
    ).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
    expect(
      found(({ value }) => ({ address: value ?? undefined }), { value: "Bilbao" }, "address"),
    ).toEqual({ fields: ["value"], selectors: [], unread: false, unsure: false, held: false });
    // Nor one that holds the value as it is, whose null the upcasts cannot read.
    const trimmed: Upcast = ({ value }) => ({ address: (value as string).trim() });
    expect(found(trimmed, { value: "Bilbao" }, "address", ["value"])).toEqual({
      fields: [],
      selectors: [],
      unread: true,
      unsure: false,
      held: true,
    });
    expect(found(trimmed, { value: "Bilbao" }, "address").unread).toBe(false);
    // A stored field that holds the value the upcasts ignore is not where it comes from.
    expect(found(() => ({ floor: 2 }), { value: 2 }, "floor")).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      unsure: false,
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
      unsure: false,
      held: true,
    });
    expect(found(either, payload, "address")).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      unsure: false,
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
      unsure: false,
      held: true,
    });
  });

  it("takes the stored fields that hold the value together, as either stands in for the other, never the consent that guards the default they leave", () => {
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
    const defaulted: Upcast = ({ consent, contact, email }) => ({
      email: consent ? (contact ?? email ?? "unknown") : null,
    });
    const payload = { consent: true, contact: "ann@example.com", email: "ann@example.com" };
    expect(found(defaulted, payload, "email", Object.keys(payload))).toEqual({
      fields: ["contact", "email"],
      selectors: [],
      unread: false,
      unsure: false,
      held: true,
    });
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
      unsure: false,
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
      unsure: false,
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
    ).toEqual({
      fields: ["billingCity"],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
    const flags: Upcast = ({ consent, active }) => ({ address: consent, active });
    expect(found(flags, { consent: true, active: true }, "address", ["consent"]).fields).toEqual([
      "consent",
    ]);
    // A list whose only flag the field holds.
    const subscribed: Upcast = ({ consent, optIns }) => ({
      newsletter: consent && (optIns as boolean[] | null)?.[0],
    });
    expect(
      found(subscribed, { consent: true, optIns: [true] }, "newsletter", ["optIns"]).fields,
    ).toEqual(["optIns"]);
  });

  it("takes the stored field the field holds as it is alone where it empties the field, never an empty one beside it that would add to it", () => {
    const flat: Upcast = ({ street, flat }) => ({
      address: flat === "" ? street : `${street}, ${flat}`,
    });
    expect(found(flat, { street: "Gran Vía", flat: "" }, "address")).toEqual({
      fields: ["street"],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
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
      unsure: false,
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
    // Told though what is left once the name is taken no longer reads the date.
    const anonymous: Upcast = ({ name, dob }) => ({
      greeting: name ? `${name} ${(dob as string).slice(0, 4)}` : "anonymous",
    });
    expect(
      found(anonymous, { name: "Ann", dob: "1990-05-01" }, "greeting", ["name", "dob"]),
    ).toEqual({ fields: ["name"], selectors: [], unread: true, unsure: false, held: true });
    const keyed: Upcast = ({ id, value }) => ({
      address: `Hi ${value}`,
      key: (id as string).trim(),
    });
    expect(found(keyed, { id: "c-1", value: "Ann" }, "address", ["id", "value"])).toEqual({
      fields: ["value"],
      selectors: [],
      unread: false,
      unsure: false,
      held: true,
    });
  });

  it("takes, past the sealed stored fields a value is made of, none in the clear that only guards what is left, joined, nested or nested two deep", () => {
    const greeted: Upcast = ({ optIn, name }) => ({ greeting: optIn ? `Hi ${name}` : null });
    expect(found(greeted, { optIn: true, name: "Ann" }, "greeting", ["name"])).toEqual({
      fields: ["name"],
      selectors: [],
      unread: false,
      unsure: false,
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
      unsure: false,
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
    const trimmed: Upcast = ({ value, previous }) => ({
      address: value ?? (previous as string | null)?.trim() ?? null,
    });
    expect(
      found(trimmed, { value: "Bilbao", previous: " Getxo " }, "address", ["value"]).fields,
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

  it("takes, of those nothing marks, the value alone where it empties the field, never the kind whose null moves it elsewhere in place of a value the upcasts cannot read as null, sealed or not", () => {
    const payload = { value: " Bilbao ", kind: "home" };
    const placed: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: (value as string | null)?.trim() } : { phone: value };
    expect(found(placed, payload, "address")).toEqual({
      fields: ["value"],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
    const careless: Upcast = ({ value, kind }) =>
      kind === "home" ? { address: (value as string).trim() } : { phone: value };
    for (const sealed of [[], ["kind"]]) {
      expect(found(careless, payload, "address", sealed)).toEqual({
        fields: [],
        selectors: [],
        unread: false,
        unsure: false,
        held: true,
      });
    }
  });

  it("takes sealed stored fields together where none alone empties the field, and falls back to those nothing marks while it still holds what they give", () => {
    const either: Upcast = ({ value, previous }) => ({ address: value ?? previous });
    expect(
      found(either, { previous: "Getxo", value: "Bilbao" }, "address", ["value"]).fields,
    ).toEqual(["value", "previous"]);
    const composed: Upcast = ({ street, city }) => ({ address: `${street}, ${city}` });
    expect(
      found(composed, { street: "Gran Vía", city: "Bilbao" }, "address", ["street", "city"]),
    ).toEqual({
      fields: ["street", "city"],
      selectors: [],
      unread: false,
      unsure: false,
      held: true,
    });
    const joined: Upcast = ({ street, city, kind }) => ({
      address:
        kind === "home" ? [street, city].filter((part) => part !== null).join(", ") || null : null,
    });
    expect(
      found(joined, { street: "Gran Vía", city: "Bilbao", kind: "home" }, "address", [
        "street",
        "city",
      ]),
    ).toEqual({
      fields: ["street", "city"],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
  });

  it("takes every part a value is joined from, whatever letters, digits or marks each holds", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload)).fields;
    // A letter or a digit at either end of its range, or none at all.
    const labelled: Upcast = ({ name, suffix }) => ({ label: `${name} ${suffix}` });
    for (const suffix of ["a", "z", "A", "Z", "0", "9", "-"]) {
      expect(sealed(labelled, { name: "Ann", suffix }, "label")).toEqual(["name", "suffix"]);
    }
    const tagged: Upcast = ({ name, tags }) => ({
      label: `${name}: ${(tags as string[] | null)?.join(", ")}`,
    });
    expect(sealed(tagged, { name: "Ann", tags: ["a", "b"] }, "label")).toEqual(["name", "tags"]);
    // Two flags the field holds as they are, alike.
    const flagged: Upcast = ({ active, verified }) => ({ contact: { active, verified } });
    expect(sealed(flagged, { active: true, verified: true }, "contact")).toEqual([
      "active",
      "verified",
    ]);
    const nested: Upcast = ({ contact }) => ({
      address: (contact as { address?: string } | null)?.address ?? null,
    });
    expect(sealed(nested, { contact: { address: "Bilbao", phone: null } }, "address")).toEqual([
      "contact",
    ]);
  });

  it("takes no guard on a mark beside the letters, on a text at all, or a little past its threshold, nor the consent beside a digit read for what it tells", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload)).fields;
    const mentioned: Upcast = ({ mention, name }) => ({
      greeting: (mention as string | null)?.startsWith("@") ? `Hi ${name}` : "guest",
    });
    expect(sealed(mentioned, { mention: "@ann1", name: "Ann" }, "greeting")).toEqual(["name"]);
    const answered: Upcast = ({ answer, name }) => ({
      greeting: (answer as string | null)?.endsWith("!") ? `Hi ${name}` : "guest",
    });
    expect(sealed(answered, { answer: "yes!", name: "Ann" }, "greeting")).toEqual(["name"]);
    const opted: Upcast = ({ optIn, name }) => ({ greeting: optIn ? `Hi ${name}` : "guest" });
    expect(sealed(opted, { optIn: "yes", name: "Ann" }, "greeting")).toEqual(["name"]);
    const adult: Upcast = ({ age, name }) => ({
      label: (age as number) >= 18 ? `${name}, adult` : "a minor",
    });
    expect(sealed(adult, { age: 19, name: "Ann" }, "label")).toEqual(["name"]);
    // The sex a personal number tells by the parity of a digit.
    const sex: Upcast = ({ consent, number }) => ({
      sex:
        consent && number !== null
          ? Number((number as string).at(-2)) % 2 === 0
            ? "female"
            : "male"
          : null,
    });
    expect(sealed(sex, { consent: true, number: "19900501-1234" }, "sex")).toEqual(["number"]);
  });

  it("takes no flag that only guards the value, whatever the field holds in its place, nor one whose change leaves the field as it is", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload)).fields;
    const verified: Upcast = ({ consent, verified }) => ({
      contact: consent ? { verified } : { verified: null },
    });
    expect(sealed(verified, { consent: true, verified: true }, "contact")).toEqual(["verified"]);
    const withheld: Upcast = ({ consent, active }) => ({
      address: consent === null ? null : consent ? active : "withheld",
    });
    expect(sealed(withheld, { consent: true, active: true }, "address")).toEqual(["active"]);
    const risk: Upcast = ({ consent, smoker }) => ({
      risk: consent !== null && smoker !== null ? (smoker ? "high" : "low") : null,
    });
    expect(sealed(risk, { consent: true, smoker: true }, "risk")).toEqual(["smoker"]);
  });

  it("takes the value held in the clear that a sealed or marked field only guards, never the guard, whatever the field holds in its place", () => {
    const consented: Upcast = ({ consent, value }) => ({ address: consent ? value : null });
    for (const [sealed, marked] of [
      [["consent"], []],
      [[], ["consent"]],
      [[], []],
    ]) {
      expect(
        found(consented, { consent: true, value: "Bilbao" }, "address", sealed, marked),
      ).toEqual({ fields: ["value"], selectors: [], unread: false, unsure: false, held: false });
    }
    // A flag that holds what the guard does.
    const active: Upcast = ({ consent, active }) => ({ address: consent ? active : null });
    expect(found(active, { consent: true, active: true }, "address", ["consent"]).fields).toEqual([
      "active",
    ]);
    const answered: Upcast = ({ optIn, answer }) => ({ answer: optIn === "yes" ? answer : null });
    expect(found(answered, { optIn: "yes", answer: "yes" }, "answer", ["optIn"]).fields).toEqual([
      "answer",
    ]);
    const anonymous: Upcast = ({ consent, first, last }) => ({
      fullName: consent ? `${first} ${last}` : "anonymous",
    });
    expect(
      found(anonymous, { consent: true, first: "Ann", last: "Lee" }, "fullName", ["consent"])
        .fields,
    ).toEqual(["first", "last"]);
    const adult: Upcast = ({ age, name }) => ({
      label: (age as number) >= 18 ? `${name}, adult` : "a minor",
    });
    expect(found(adult, { age: 33, name: "Ann" }, "label", ["age"]).fields).toEqual(["name"]);
    const fallback: Upcast = ({ consent, email, backup }) => ({
      email: consent ? (email ?? backup) : null,
    });
    const emails = { consent: true, email: "ann@example.com", backup: "lee@example.com" };
    expect(found(fallback, emails, "email", ["consent"]).fields).toEqual(["email", "backup"]);
    // Nor the kind that tells where it goes.
    const placed: Upcast = ({ kind, value }) =>
      kind === "home" ? { address: value } : { phone: value };
    expect(found(placed, { kind: "home", value: "Bilbao" }, "address", ["kind"]).fields).toEqual([
      "value",
    ]);
    // Nor in place of one the upcasts cannot read as null.
    const trimmed: Upcast = ({ consent, value }) => ({
      address: consent ? (value as string).trim() : null,
    });
    expect(found(trimmed, { consent: true, value: " Bilbao " }, "address", ["consent"])).toEqual({
      fields: [],
      selectors: [],
      unread: false,
      unsure: false,
      held: true,
    });
  });

  it("takes one that does not hold the value only where nothing else moves the field, and tells where it cannot tell the value from what guards it", () => {
    const CITIES: Readonly<Record<string, string>> = { BIO: "Bilbao" };
    const classified: Upcast = ({ score }) => ({
      risk: score === null ? null : (score as number) > 5 ? "high" : "low",
    });
    expect(found(classified, { score: 10 }, "risk", ["score"])).toEqual({
      fields: ["score"],
      selectors: [],
      unread: false,
      unsure: false,
      held: false,
    });
    const looked: Upcast = ({ code }) => ({ address: CITIES[code as string] ?? null });
    expect(found(looked, { code: "BIO" }, "address", ["code"]).fields).toEqual(["code"]);
    const consented: Upcast = ({ consent, code }) => ({
      address: consent ? (CITIES[code as string] ?? null) : null,
    });
    const payload = { consent: true, code: "BIO" };
    for (const sealed of [["consent"], ["code"], ["consent", "code"], []]) {
      expect(found(consented, payload, "address", sealed)).toEqual({
        fields: [],
        selectors: [],
        unread: false,
        unsure: true,
        held: true,
      });
    }
    // Beside one another value of which moves the field, though its null does not, or whose null
    // the upcasts cannot read.
    const defaulted: Upcast = ({ consent, code }) => ({
      address: consent ? (CITIES[(code ?? "BIO") as string] ?? null) : null,
    });
    const trimmed: Upcast = ({ consent, code }) => ({
      address: consent ? (CITIES[(code as string).trim()] ?? null) : null,
    });
    for (const upcast of [defaulted, trimmed]) {
      expect(found(upcast, payload, "address", ["consent"])).toMatchObject({
        fields: [],
        unsure: true,
      });
    }
    // Though only one of its other values moves it.
    const scored: Upcast = ({ consent, score }) => ({
      risk: consent ? (((score as number | null) ?? 0) > 5 ? "high" : "low") : null,
    });
    expect(found(scored, { consent: true, score: 4 }, "risk", ["consent"])).toMatchObject({
      fields: [],
      unsure: true,
    });
    // Though one taken before it gives what is left.
    const tiered: Upcast = ({ plan, consent, code }) => ({
      address: plan === "pro" ? "premium" : consent ? (CITIES[code as string] ?? null) : null,
    });
    expect(found(tiered, { plan: "pro", ...payload }, "address", ["plan"])).toEqual({
      fields: ["plan"],
      selectors: [],
      unread: false,
      unsure: true,
      held: true,
    });
  });

  it("takes every stored field what is left of a value comes from, and the kind that moves it elsewhere only once nothing else empties it", () => {
    const sealed = (upcast: Upcast, payload: Record<string, unknown>, field: string) =>
      found(upcast, payload, field, Object.keys(payload));
    const tier: Upcast = ({ plan, discount }) => ({
      tier: plan === "pro" ? "premium" : discount ? "discounted" : "basic",
    });
    expect(sealed(tier, { plan: "pro", discount: true }, "tier")).toEqual({
      fields: ["plan", "discount"],
      selectors: [],
      unread: false,
      unsure: false,
      held: true,
    });
    const placed: Upcast = ({ kind, plan }) =>
      kind === "home" ? { address: plan === "pro" ? "premium" : "basic" } : { note: "elsewhere" };
    expect(sealed(placed, { kind: "home", plan: "pro" }, "address")).toEqual({
      fields: ["plan", "kind"],
      selectors: ["kind"],
      unread: false,
      unsure: false,
      held: false,
    });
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
    // Whether the current type marks its address.
    marked = true,
    // The schema version of the shape the target names its fields in, where it records one.
    schemaVersion?: number,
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
        registryMarking(marked, typeof upcasts === "function" ? [upcasts] : upcasts),
      ),
      processes: { byName: {} },
      personId: "c-1",
      redaction: "r-1",
      targets: [
        {
          aggregateType: "customer",
          aggregateId: "c-1",
          type: "ContactSet",
          id: "e-1",
          fields,
          ...(schemaVersion === undefined ? {} : { schemaVersion }),
        },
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
    // Named as the stored shape holds it, whose null they cannot read either.
    expect(await seals(texting, { value: testSealedValue("c-1", "k-1") }, ["value"])).toBe(true);
    expect(await seals(texting, { value: testSealedValue("c-1", "k-2") }, ["value"])).toBe(false);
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
    // Nor once the current type marks nothing, which nothing will write the event in: code that
    // can apply it whole may come.
    expect(await seals(split, payload, ["address"], [], false)).toBe(true);
  });

  it("seals any value held in the clear where the upcasts cannot read as null an envelope the value comes from", async () => {
    const listed: Upcast = ({ value, floor }) => ({
      address: JSON.stringify(Object.values(value as object)),
      floor,
    });
    expect(
      await seals(listed, { value: testSealedValue("c-1", "k-2"), floor: 3 }, ["address"]),
    ).toBe(true);
  });

  it("counts as waiting a target named in an earlier shape whose stored field feeds another field of that shape too", async () => {
    const split: Upcast[] = [
      ({ contact }) => {
        const held = contact as { street?: string; phone?: string } | null;
        return { street: held?.street ?? null, phone: held?.phone ?? null };
      },
      ({ street, phone }) => ({ address: street, floor: 2, phone }),
    ];
    const payload = { contact: { street: "Gran Via", phone: "600" } };
    expect(await seals(split, payload, ["street"], [], true, 2)).toBe(true);
  });

  it("counts, of an event that waits, no value held in the clear that the current shape holds unmarked under its own name", async () => {
    const copied: Upcast = ({ contact, floor }) => ({ address: contact, phone: contact, floor });
    for (const [key, sealed] of [
      ["k-1", true],
      ["k-2", false],
    ] as const) {
      const payload = { contact: testSealedValue("c-1", key), floor: 3 };
      expect(await seals(copied, payload, ["address"])).toBe(sealed);
    }
  });

  it("waits on a sealed stored field whose name the current shape gives a field of its own that taking it changes, while a key the person holds seals it", async () => {
    const reused: Upcast = ({ floor }) => ({ address: floor, floor: floor === null ? null : 2 });
    expect(await seals(reused, { floor: testSealedValue("c-1", "k-1") }, ["address"])).toBe(true);
    expect(await seals(reused, { floor: testSealedValue("c-1", "k-2") }, ["address"])).toBe(false);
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
    // Asked for as well, and marked by a set the store recorded, it is still left where it stands.
    const kept: Upcast = ({ floor }) => ({ address: floor, floor });
    expect(await seals(kept, { floor: "3B" }, ["address", "floor"], [["floor"]])).toBe(false);
    expect(
      await seals(({ door }) => ({ address: door, floor: 2 }), { door: "3B" }, ["address"]),
    ).toBe(true);
  });
});

describe("checkReachable of an event stored in an older shape", () => {
  // `customer.ProfileSet`, once `ProfileGiven`: a full name and a nickname, personal, and the
  // salutation kept in the clear.
  const profiles = {
    aggregates: {
      customer: {
        state: { initialState: {} },
        events: {
          profileSet: {
            payload: ({ z, personal, notPersonal }: EventPayloadArgs) =>
              z.object({
                fullName: personal(z.string()).optional(),
                salutation: notPersonal(z.string()).nullable().optional(),
                nickname: personal(z.string()).optional(),
              }),
            evolve: ({ state }: { state: object }) => state,
          },
        },
        retired: { customerLeft: { retired: true } },
        upcasts: {
          profileSet: {
            formerly: ["ProfileGiven"],
            upcasts: [
              ({ title, name, nickname }: Record<string, unknown>) => ({
                fullName: `${title} ${name}`,
                salutation: title,
                nickname,
              }),
            ],
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry;
  // Resolves to the refusal, `null` for none; the event is held in the clear, and code before
  // the change of shape still runs.
  const refusal = async (
    fields: readonly string[],
    sets: readonly (readonly string[] | null)[] = [],
  ): Promise<string | null> => {
    const storage = await memory().createStorage();
    if (sets.length > 0) {
      await storage.eventStore.recordMarks({
        marks: sets.map((recorded, index) => ({
          aggregateType: "customer",
          type: "ProfileGiven",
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
          type: "ProfileSet",
          id: "e-1",
          person: "c-1",
          payload: { title: "Dr", name: "Ann", nickname: "annie" },
        }),
      ],
    });
    try {
      await checkReachable({
        eventStore: storage.eventStore,
        checkpoints: storage.checkpointStore,
        acceptedDeclaration: storage.acceptedDeclaration,
        personalKeys: storage.personalKeys,
        keys: { opened: async () => null },
        aggregates: aggregatesOf(profiles),
        processes: { byName: {} },
        rewrites: async () => false,
        personId: "c-1",
        targets: [
          { aggregateType: "customer", aggregateId: "c-1", type: "ProfileSet", id: "e-1", fields },
        ],
      });
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };

  it("takes a value held in the clear that a set the store recorded marks before one nothing marks, which is only a part of it", async () => {
    // The name alone: the title beside it, in the clear, is the salutation too.
    expect(await refusal(["fullName"], [null, ["name"]])).toBeNull();
    expect(await refusal(["fullName"])).toBe(
      'redact cannot reach the event e-1: redacting "fullName" would also change "salutation"',
    );
  });

  it("takes a value held in the clear that the current shape marks under its own name", async () => {
    expect(await refusal(["nickname"])).toBeNull();
  });
});

describe("checkReachable of a target that names its fields in a shape between the stored one and the current one", () => {
  // Resolves to the refusal, `null` for none; the event is held in the clear, in the first of three
  // shapes, and is written in its current one first.
  const refusal = async (
    upcasts: readonly Upcast[],
    payload: Record<string, unknown>,
    fields: readonly string[],
  ): Promise<string | null> => {
    const storage = await memory().createStorage();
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
    const target = {
      aggregateType: "customer",
      aggregateId: "c-1",
      type: "ContactSet",
      id: "e-1",
      fields,
      schemaVersion: 2,
    };
    try {
      await checkReachable({
        eventStore: storage.eventStore,
        checkpoints: storage.checkpointStore,
        acceptedDeclaration: storage.acceptedDeclaration,
        personalKeys: storage.personalKeys,
        keys: { opened: async () => null },
        aggregates: aggregatesOf(registryOf(...upcasts)),
        processes: { byName: {} },
        rewrites: async () => true,
        personId: "c-1",
        targets: [target],
      });
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const CITIES: Readonly<Record<string, string>> = { BIO: "Bilbao" };

  it("takes the fields of the current shape the fields it names give, beside one that gives nothing", async () => {
    const moved: Upcast = ({ street }) => ({ address: street, floor: 2 });
    expect(
      await refusal([({ value }) => ({ street: value }), moved], { value: "Bilbao" }, ["street"]),
    ).toBeNull();
    expect(
      await refusal(
        [({ value, note }) => ({ street: value, note }), moved],
        { value: "Bilbao", note: "ring" },
        ["street"],
      ),
    ).toBeNull();
  });

  it("reaches the stored fields instead where a field it leaves gives what they give too, or cannot be told, or where it names none that shape holds", async () => {
    const coded: Upcast[] = [
      ({ value, code }) => ({ street: value, code }),
      ({ street, code }) => ({ address: street, floor: (CITIES[code as string] as string).length }),
    ];
    expect(await refusal(coded, { value: "Bilbao", code: "BIO" }, ["street"])).toBe(
      'redact cannot reach the event e-1: it holds "value", which "street" comes from, in the clear',
    );
    const moved: Upcast[] = [
      ({ value }) => ({ street: value }),
      ({ street }) => ({ address: street, floor: 2 }),
    ];
    expect(await refusal(moved, { value: "Bilbao" }, ["phone"])).toBe(
      'redact cannot reach the event e-1: it holds no "phone"',
    );
    // A shape that is no record holds nothing either.
    const dropped: Upcast[] = [() => null, () => ({ address: "Bilbao", floor: 2 })];
    expect(await refusal(dropped, { value: "Bilbao" }, ["value"])).toBe(
      'redact cannot reach the event e-1: it holds "value" in the clear',
    );
  });
});

describe("a redaction of events whose targets name other schema versions than they are stored in", () => {
  interface Held {
    readonly id: string;
    readonly payload: Record<string, unknown>;
    readonly type?: string;
    readonly schemaVersion?: number;
  }
  const storageOf = async (events: readonly Held[]) => {
    const storage = await memory().createStorage();
    // What the retired type marked while it was current.
    await storage.eventStore.recordMarks({
      marks: [
        {
          aggregateType: "customer",
          type: "CustomerLeft",
          fingerprint: "then",
          marks: { person: null, fields: ["value"], categories: {} },
        },
      ],
      at: "2026-01-01T00:00:00.000Z",
    });
    for (const [
      index,
      { id, payload, type = "ContactSet", schemaVersion = 1 },
    ] of events.entries()) {
      await storage.eventStore.append({
        aggregateType: "customer",
        aggregateId: "c-1",
        expectedVersion: index,
        events: [
          {
            ...pendingEvent({
              aggregateType: "customer",
              aggregateId: "c-1",
              version: index + 1,
              type,
              id,
              person: "c-1",
              payload,
            }),
            metadata: { ...testMetadata, schemaVersion },
          },
        ],
      });
    }
    return storage;
  };
  const targetOf = (
    id: string,
    fields: readonly string[],
    schemaVersion?: number,
    type = "ContactSet",
  ) => ({
    aggregateType: "customer",
    aggregateId: "c-1",
    type,
    id,
    fields,
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
  });
  const moved: Upcast = ({ value }) => ({ address: value, floor: 2 });
  const sealed = testSealedValue("c-1", "k-1");
  const seals = async (
    events: readonly Held[],
    targets: readonly ReturnType<typeof targetOf>[],
  ) => {
    const storage = await storageOf(events);
    return redactionSeals({
      eventStore: storage.eventStore,
      keys: {
        find: async (_person, fingerprint) =>
          (fingerprint === testPersonalKey("k-1").fingerprint ? {} : null) as never,
      },
      aggregates: aggregatesOf(registryOf(moved)),
      processes: { byName: {} },
      personId: "c-1",
      targets,
      redaction: "r-1",
    });
  };

  it("reaches a retired type's fields as stored, whatever schema version a target names them in", async () => {
    const left = { id: "e-1", type: "CustomerLeft", schemaVersion: 2, payload: { value: sealed } };
    expect(await seals([left], [targetOf("e-1", ["value"], 1, "CustomerLeft")])).toBe(true);
  });

  it("counts, of a target that names its fields in a shape older than its event's, what that event holds sealed for the person, beside what the others seal", async () => {
    const current = { id: "e-1", schemaVersion: 2, payload: { address: sealed, floor: 2 } };
    expect(await seals([current], [targetOf("e-1", ["address"], 1)])).toBe(true);
    const cleared = { id: "e-1", schemaVersion: 2, payload: { address: null, floor: 2 } };
    expect(await seals([cleared], [targetOf("e-1", ["address"], 1)])).toBe(false);
  });

  it("counts, of a target newer code is to apply, only what its event holds of the person: sealed under a key they hold, or in the clear where marks tie it to them", async () => {
    const theirs = { id: "e-1", schemaVersion: 2, payload: { address: "Bilbao", floor: 2 } };
    expect(await seals([theirs], [targetOf("e-1", ["address"], 3)])).toBe(true);
    const gone = { id: "e-1", schemaVersion: 2, payload: { address: null, floor: 2 } };
    expect(await seals([gone], [targetOf("e-1", ["address"], 3)])).toBe(false);
    const written = { id: "e-1", schemaVersion: 3, payload: { floor: 2 } };
    expect(await seals([written], [targetOf("e-1", ["address"])])).toBe(false);
  });

  it("counts, of a type this code has no module for in another schema version than its event's, only what the marks the store recorded tie to the person", async () => {
    const left = (payload: Record<string, unknown>) => ({
      id: "e-1",
      type: "CustomerLeft",
      schemaVersion: 2,
      payload,
    });
    const target = targetOf("e-1", ["note"], 1, "CustomerLeft");
    expect(await seals([left({ value: "Bilbao", note: "ring" })], [target])).toBe(true);
    expect(await seals([left({ value: null, note: "ring" })], [target])).toBe(false);
  });

  it("seals, of a type this code has no module for in another schema version than its event's, every field the marks the store recorded tie to the person, whichever it names, and tells them", async () => {
    const storage = await storageOf([
      {
        id: "e-1",
        type: "CustomerLeft",
        schemaVersion: 2,
        payload: { value: "Bilbao", note: "ring" },
      },
    ]);
    const at = "2026-01-01T00:00:00.000Z";
    const done = await storage.transact((transaction) =>
      redactWithin({
        transaction,
        keys: testWrapping().over(transaction.personalKeys),
        aggregates: aggregatesOf(registryOf(moved)),
        processes: { byName: {} },
        ids: { next: () => "id" },
        clock: { now: () => new Date(at), after: () => () => undefined },
        personId: "c-1",
        targets: [targetOf("e-1", ["note"], 1, "CustomerLeft")],
        identity: { id: "r-1", timestamp: at },
        context: { correlationId: "c", causationId: "c", depth: 0 } as never,
        strict: false,
        kept: true,
        addressOf: (address) => address,
        rewrites: async () => true,
      }),
    );

    expect(done).toMatchObject({
      payload: { events: [{ type: "CustomerLeft", fields: ["value"], schemaVersion: 2 }] },
      widened: [{ eventId: "e-1", fields: ["value"] }],
      blocked: null,
    });
    const [left] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
    const { value, note } = (left?.payload ?? {}) as Record<string, unknown>;
    expect(isSealed(value)).toBe(true);
    expect(note).toBe("ring");
  });

  it("tells no field it left beside those it sealed, as one sealed for another person, of a type this code has no module for", async () => {
    const storage = await storageOf([
      {
        id: "e-1",
        type: "CustomerLeft",
        schemaVersion: 2,
        payload: { value: "Bilbao", note: testSealedValue("c-2", "k-9") },
      },
    ]);
    await storage.eventStore.recordMarks({
      marks: [
        {
          aggregateType: "customer",
          type: "CustomerLeft",
          fingerprint: "later",
          marks: { person: null, fields: ["value", "note"], categories: {} },
        },
      ],
      at: "2026-01-02T00:00:00.000Z",
    });
    const at = "2026-01-03T00:00:00.000Z";
    const done = await storage.transact((transaction) =>
      redactWithin({
        transaction,
        keys: testWrapping().over(transaction.personalKeys),
        aggregates: aggregatesOf(registryOf(moved)),
        processes: { byName: {} },
        ids: { next: () => "id" },
        clock: { now: () => new Date(at), after: () => () => undefined },
        personId: "c-1",
        targets: [targetOf("e-1", ["value"], 1, "CustomerLeft")],
        identity: { id: "r-1", timestamp: at },
        context: { correlationId: "c", causationId: "c", depth: 0 } as never,
        strict: false,
        kept: true,
        addressOf: (address) => address,
        rewrites: async () => true,
      }),
    );

    expect(done).toMatchObject({
      payload: { events: [{ type: "CustomerLeft", fields: ["value"] }] },
      widened: [],
    });
  });

  it("tells no field the target named itself among those it sealed beside, of a type this code has no module for", async () => {
    const storage = await storageOf([
      {
        id: "e-1",
        type: "CustomerLeft",
        schemaVersion: 2,
        payload: { value: "Bilbao", note: "ring" },
      },
    ]);
    const at = "2026-01-01T00:00:00.000Z";
    const done = await storage.transact((transaction) =>
      redactWithin({
        transaction,
        keys: testWrapping().over(transaction.personalKeys),
        aggregates: aggregatesOf(registryOf(moved)),
        processes: { byName: {} },
        ids: { next: () => "id" },
        clock: { now: () => new Date(at), after: () => () => undefined },
        personId: "c-1",
        targets: [targetOf("e-1", ["value"], 1, "CustomerLeft")],
        identity: { id: "r-1", timestamp: at },
        context: { correlationId: "c", causationId: "c", depth: 0 } as never,
        strict: false,
        kept: true,
        addressOf: (address) => address,
        rewrites: async () => true,
      }),
    );

    expect(done).toMatchObject({
      payload: { events: [{ type: "CustomerLeft", fields: ["value"] }] },
      widened: [],
    });
  });

  describe("applied in a transaction that cannot apply it whole", () => {
    // Nothing marked, so no walk ever writes an event in its current shape: a contact split since
    // into its address and its floor.
    const split: Upcast = ({ contact }) => {
      const held = contact as { address?: string; floor?: number } | null;
      return { address: held?.address ?? null, floor: held?.floor ?? null };
    };
    const events: readonly Held[] = [
      { id: "older", payload: { contact: { address: "Bilbao", floor: 3 } } },
      { id: "current", schemaVersion: 2, payload: { address: "Getxo", floor: 1 } },
    ];
    const redacted = async (targets: readonly ReturnType<typeof targetOf>[]) => {
      const storage = await storageOf(events);
      const at = "2026-01-01T00:00:00.000Z";
      return storage.transact((transaction) =>
        redactWithin({
          transaction,
          keys: testWrapping().over(transaction.personalKeys),
          aggregates: aggregatesOf(registryMarking(false, [split])),
          processes: { byName: {} },
          ids: { next: () => "id" },
          clock: { now: () => new Date(at), after: () => () => undefined },
          personId: "c-1",
          targets,
          identity: { id: "r-1", timestamp: at },
          context: { correlationId: "c", causationId: "c", depth: 0 } as never,
          strict: false,
          kept: true,
          addressOf: (address) => address,
          rewrites: async () => false,
        }),
      );
    };
    // Its address alone, which would take the floor with it.
    const blocked = targetOf("older", ["address"]);
    // Named in a shape older than its event's, which holds nothing of the person's sealed or marked.
    const outdated = targetOf("current", ["address"], 1);
    const ahead = targetOf("current", ["address"], 3);
    const why = (id: string, text: string) => `redact cannot reach the event ${id}: ${text}`;

    it("tells first the one newer code applies wherever it stands, then one this code never can, and passes over one that holds nothing of the person's", async () => {
      expect(await redacted([outdated, blocked])).toEqual({
        waiting: true,
        blocked: expect.objectContaining({
          message: why("older", 'redacting "address" would also change "floor"'),
        }),
        ahead: null,
      });
      expect(await redacted([outdated])).toBeNull();
      expect(await redacted([ahead, blocked])).toMatchObject({
        waiting: true,
        blocked: { message: why("older", 'redacting "address" would also change "floor"') },
        ahead: { code: "SCHEMA_AHEAD", redaction: "r-1", schemaVersion: 3 },
      });
      expect(await redacted([blocked, ahead])).toMatchObject({
        ahead: { code: "SCHEMA_AHEAD", redaction: "r-1", schemaVersion: 3 },
      });
    });

    it("applies every other target, keeps the redaction for that one, applies nothing twice, and completes it in a part of its own once code that can apply that one runs", async () => {
      const storage = await storageOf([
        ...events,
        { id: "left", type: "CustomerLeft", payload: { value: "Bilbao" } },
      ]);
      const at = "2026-01-01T00:00:00.000Z";
      const applied = (marked: boolean) =>
        storage.transact((transaction) =>
          redactWithin({
            transaction,
            keys: testWrapping().over(transaction.personalKeys),
            aggregates: aggregatesOf(registryMarking(marked, [split])),
            processes: { byName: {} },
            ids: { next: () => "id" },
            clock: { now: () => new Date(at), after: () => () => undefined },
            personId: "c-1",
            targets: [blocked, targetOf("left", ["value"], undefined, "CustomerLeft")],
            identity: { id: "r-1", timestamp: at },
            context: { correlationId: "c", causationId: "c", depth: 0 } as never,
            strict: false,
            kept: true,
            addressOf: (address) => address,
            rewrites: async () => true,
          }),
        );
      const parts = async () =>
        (await storage.eventStore.readAll({ afterPosition: 0, limit: 20 }))
          .filter(({ type }) => type === "PersonalDataRedacted")
          .map(({ id, payload }) => [
            id,
            (payload as PersonalDataRedactedPayload).events.map(({ id: event }) => event),
          ]);
      const blockedRow = async () => storage.checkpointStore.get(blockedRowOf("r-1"));

      expect(await applied(false)).toMatchObject({
        blocked: { message: why("older", 'redacting "address" would also change "floor"') },
      });
      expect(await parts()).toEqual([["r-1", ["left"]]]);
      expect(await blockedRow()).toBe(Date.parse(at));
      expect(await applied(false)).toMatchObject({ waiting: true, ahead: null });
      expect(await parts()).toEqual([["r-1", ["left"]]]);

      expect(await applied(true)).toMatchObject({ blocked: null });
      expect(await parts()).toEqual([
        ["r-1", ["left"]],
        ["r-1:2", ["older"]],
      ]);
      expect(await blockedRow()).toBe(0);
      expect(await applied(true)).toMatchObject({ held: { id: "r-1" } });
      expect(await parts()).toHaveLength(2);
    });

    it("completes it with no part more once another redaction sealed what the target it kept it for held", async () => {
      const storage = await storageOf([
        ...events,
        { id: "left", type: "CustomerLeft", payload: { value: "Bilbao" } },
      ]);
      const at = "2026-01-01T00:00:00.000Z";
      const applied = (id: string, marked: boolean) =>
        storage.transact((transaction) =>
          redactWithin({
            transaction,
            keys: testWrapping().over(transaction.personalKeys),
            aggregates: aggregatesOf(registryMarking(marked, [split])),
            processes: { byName: {} },
            ids: { next: () => `${id}:part` },
            clock: { now: () => new Date(at), after: () => () => undefined },
            personId: "c-1",
            targets: [blocked, targetOf("left", ["value"], undefined, "CustomerLeft")],
            identity: { id, timestamp: at },
            context: { correlationId: "c", causationId: "c", depth: 0 } as never,
            strict: false,
            kept: true,
            addressOf: (address) => address,
            rewrites: async () => true,
          }),
        );

      expect(await applied("r-1", false)).toMatchObject({
        blocked: { message: expect.any(String) },
      });
      expect(await storage.checkpointStore.get(blockedRowOf("r-1"))).toBe(Date.parse(at));
      expect(await applied("r-2", true)).toMatchObject({ blocked: null });
      expect(await applied("r-1", false)).toMatchObject({ held: { id: "r-1" } });
      expect(await storage.checkpointStore.get(blockedRowOf("r-1"))).toBe(0);
    });

    it("keeps the redaction for a target still left once a later part applies another", async () => {
      const storage = await storageOf([
        ...events,
        { id: "left", type: "CustomerLeft", payload: { value: "Bilbao" } },
      ]);
      const at = "2026-01-01T00:00:00.000Z";
      // Unmarked, the address it names in a shape older than its event's holds nothing of the
      // person's; marked, it does, and no upcaster reads it back.
      const applied = (marked: boolean) =>
        storage.transact((transaction) =>
          redactWithin({
            transaction,
            keys: testWrapping().over(transaction.personalKeys),
            aggregates: aggregatesOf(registryMarking(marked, [split])),
            processes: { byName: {} },
            ids: { next: () => "id" },
            clock: { now: () => new Date(at), after: () => () => undefined },
            personId: "c-1",
            targets: [blocked, outdated, targetOf("left", ["value"], undefined, "CustomerLeft")],
            identity: { id: "r-1", timestamp: at },
            context: { correlationId: "c", causationId: "c", depth: 0 } as never,
            strict: false,
            kept: true,
            addressOf: (address) => address,
            rewrites: async () => true,
          }),
        );

      expect(await applied(false)).toMatchObject({
        blocked: { message: why("older", 'redacting "address" would also change "floor"') },
      });
      expect(await applied(true)).toMatchObject({
        payload: { events: [{ id: "older" }] },
        blocked: {
          message: why(
            "current",
            "it names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster reads back",
          ),
        },
      });
      expect(await storage.checkpointStore.get(blockedRowOf("r-1"))).toBe(Date.parse(at));
    });
  });

  describe("applied in a transaction while code before it runs", () => {
    // The contact split since, by an upcast that cannot read it as `null`.
    const trimmed: Upcast = ({ contact }) => {
      const held = contact as { address: string; floor: number };
      return { address: held.address.trim(), floor: held.floor };
    };
    const applied = async (targets: readonly ReturnType<typeof targetOf>[], kept: boolean) => {
      const storage = await storageOf([
        { id: "older", payload: { contact: { address: "Bilbao", floor: 3 } } },
        { id: "current", schemaVersion: 2, payload: { address: "Getxo", floor: 1 } },
      ]);
      const at = "2026-01-01T00:00:00.000Z";
      const outcome = await storage
        .transact((transaction) =>
          redactWithin({
            transaction,
            keys: testWrapping().over(transaction.personalKeys),
            aggregates: aggregatesOf(registryOf(trimmed)),
            processes: { byName: {} },
            ids: { next: () => "id" },
            clock: { now: () => new Date(at), after: () => () => undefined },
            personId: "c-1",
            targets,
            identity: { id: "r-1", timestamp: at },
            context: { correlationId: "c", causationId: "c", depth: 0 } as never,
            strict: false,
            kept,
            addressOf: (address) => address,
            rewrites: async () => false,
          }),
        )
        .catch((error: unknown) => error);
      const rows = (await storage.checkpointStore.list()).filter(({ subscriber }) =>
        subscriber.startsWith("redaction-waits:"),
      );
      return { outcome, rows };
    };
    // As code before recorded it, in the shape the event is stored in.
    const waiting = targetOf("older", ["contact"], 1);

    it("holds the walk off the event of a target that waits where a forget ledger keeps it, which applies it later", async () => {
      expect(await applied([waiting], true)).toEqual({
        outcome: { waiting: true, blocked: null, ahead: null },
        rows: [
          {
            subscriber: waitsRowOf(
              { eventId: "r-1", forgottenAt: "2026-01-01T00:00:00.000Z" },
              "older",
            ),
            position: 1,
          },
        ],
      });
    });

    it("holds the walk off no event stored in its current shape, though a target beside one that waits names it", async () => {
      const { outcome, rows } = await applied([waiting, targetOf("current", ["address"])], true);
      expect(outcome).toEqual({ waiting: true, blocked: null, ahead: null });
      expect(rows.map(({ subscriber }) => subscriber)).toEqual([
        waitsRowOf({ eventId: "r-1", forgottenAt: "2026-01-01T00:00:00.000Z" }, "older"),
      ]);
    });

    it("rejects, holding the walk off nothing, where no forget ledger keeps it to apply later", async () => {
      expect(await applied([waiting], false)).toEqual({
        outcome: expect.objectContaining({
          name: "ValidationError",
          message:
            "The redaction r-1 waits to apply to an event stored in an older shape, while an instance of the previous code runs, and no forget ledger keeps it to apply once that instance stops: it applies nothing now, so ask for it again once the deploy has finished",
          issues: [{ path: [], message: "Expected no instance of the previous code running" }],
        }),
        rows: [],
      });
      expect(await applied([targetOf("current", ["address"], 3)], false)).toEqual({
        outcome: expect.objectContaining({ code: "SCHEMA_AHEAD", redaction: "r-1" }),
        rows: [],
      });
    });

    it("tells as waiting one that waits beside a target this code can never apply", async () => {
      const outdated = targetOf("current", ["address"], 1);
      expect((await applied([outdated, waiting], true)).outcome).toEqual({
        waiting: true,
        blocked: null,
        ahead: null,
      });
    });
  });

  describe("applied in a transaction that may write the event in its current shape", () => {
    const applied = async (
      events: readonly Held[],
      targets: readonly RedactedEvent[],
      registry: Registry,
    ) => {
      const storage = await storageOf(events);
      const at = "2026-01-01T00:00:00.000Z";
      const done = await storage.transact((transaction) =>
        redactWithin({
          transaction,
          keys: testWrapping().over(transaction.personalKeys),
          aggregates: aggregatesOf(registry),
          processes: { byName: {} },
          ids: { next: () => "id" },
          clock: { now: () => new Date(at), after: () => () => undefined },
          personId: "c-1",
          targets,
          identity: { id: "r-1", timestamp: at },
          context: { correlationId: "c", causationId: "c", depth: 0 } as never,
          strict: false,
          kept: true,
          addressOf: (address) => address,
          rewrites: async () => true,
        }),
      );
      const [first] = await storage.eventStore.readAll({ afterPosition: 0, limit: 10 });
      return { done, payload: (first?.payload ?? {}) as Record<string, unknown> };
    };

    it("reads a target by the names of the current shape it keeps beside, once its event is stored at that version", async () => {
      const target = {
        ...targetOf("e-1", ["value"], 1),
        current: { schemaVersion: 2, fields: ["address"] },
      } as RedactedEvent;
      const { done, payload } = await applied(
        [{ id: "e-1", schemaVersion: 2, payload: { address: "Bilbao", floor: 2 } }],
        [target],
        registryOf(moved),
      );

      expect(done).toMatchObject({
        payload: { events: [{ id: "e-1", fields: ["address"], schemaVersion: 2 }] },
        blocked: null,
      });
      expect(isSealed(payload.address)).toBe(true);
    });

    it("reads a target by the names it keeps for the stored shape while its event is stored before the version of those it keeps beside, newer code's included", async () => {
      const target = {
        ...targetOf("e-1", ["value"], 1),
        current: { schemaVersion: 3, fields: ["address"] },
      } as RedactedEvent;
      const { done, payload } = await applied(
        [{ id: "e-1", payload: { value: "Bilbao" } }],
        [target],
        registryOf(moved),
      );

      expect(done).toMatchObject({ payload: { events: [{ id: "e-1" }] }, blocked: null });
      expect(isSealed(payload.address)).toBe(true);
    });

    it("seals every field of the current shape a field named in the stored one gives, one nothing marks too, where another gives them as well", async () => {
      // The name joined since, and the code of its initial, which nothing marks.
      const joined: Upcast = ({ first, last }) => ({
        address: `${(first as string).trim()} ${(last as string).trim()}`,
        floor: (first as string).trim().charCodeAt(0),
      });
      const { done, payload } = await applied(
        [{ id: "e-1", payload: { first: "Ann", last: "Lee" } }],
        [targetOf("e-1", ["first"], 1) as RedactedEvent],
        registryOf(joined),
      );

      expect(done).toMatchObject({
        payload: { events: [{ id: "e-1", fields: ["address", "floor"], schemaVersion: 2 }] },
        widened: [{ eventId: "e-1", fields: ["address"] }],
      });
      expect([isSealed(payload.address), isSealed(payload.floor)]).toEqual([true, true]);
    });
  });

  it("counts nothing of a target a part of the redaction applied already", async () => {
    const storage = await storageOf([
      { id: "e-1", schemaVersion: 2, payload: { address: sealed, floor: 2 } },
    ]);
    const payload: PersonalDataRedactedPayload = {
      personId: "c-1",
      events: [targetOf("e-1", ["address"])],
      categories: [],
      cancelledCommands: [],
      removedDeadLetters: [],
    };
    await storage.eventStore.append({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: "c-1",
      expectedVersion: 0,
      events: [
        pendingEvent({
          aggregateType: BOUNDA_AGGREGATE,
          aggregateId: "c-1",
          version: 1,
          type: "PersonalDataRedacted",
          id: "r-1",
          person: "c-1",
          payload,
        }),
      ],
    });
    const counts = (redaction: string) =>
      redactionSeals({
        eventStore: storage.eventStore,
        keys: { find: async () => ({}) as never },
        aggregates: aggregatesOf(registryOf(moved)),
        processes: { byName: {} },
        personId: "c-1",
        targets: [targetOf("e-1", ["address"])],
        redaction,
      });

    expect(await counts("r-2")).toBe(true);
    expect(await counts("r-1")).toBe(false);
  });

  describe("of a type this code has no module for, named in another schema version than its event's", () => {
    const gone = (payload: Record<string, unknown>): Held => ({
      id: "e-1",
      type: "CustomerGone",
      schemaVersion: 2,
      payload,
    });
    const target = targetOf("e-1", ["note"], 1, "CustomerGone");

    it("counts every value its event holds where no marks speak of any of its fields, in the clear too, and nothing once it holds none", async () => {
      expect(await seals([gone({ note: "ring" })], [target])).toBe(true);
      expect(await seals([gone({ note: null })], [target])).toBe(false);
    });

    it("keeps it, applying nothing of it, while its event holds a value in the clear", async () => {
      const storage = await storageOf([gone({ note: "ring" })]);
      const at = "2026-01-01T00:00:00.000Z";
      const done = await storage.transact((transaction) =>
        redactWithin({
          transaction,
          keys: testWrapping().over(transaction.personalKeys),
          aggregates: aggregatesOf(registryOf(moved)),
          processes: { byName: {} },
          ids: { next: () => "id" },
          clock: { now: () => new Date(at), after: () => () => undefined },
          personId: "c-1",
          targets: [target],
          identity: { id: "r-1", timestamp: at },
          context: { correlationId: "c", causationId: "c", depth: 0 } as never,
          strict: false,
          kept: true,
          addressOf: (address) => address,
          rewrites: async () => true,
        }),
      );

      expect(done).toEqual({
        waiting: true,
        blocked: expect.objectContaining({
          message:
            "redact cannot reach the event e-1: it names its fields as schema version 1 held them, is stored in version 2, which this code has no module for, and no marks tell which of its fields hold the person's data",
        }),
        ahead: null,
      });
    });
  });
  it("keeps it, applying nothing of it, while the marks recorded for its type tie the person to no field its event holds", async () => {
    const storage = await storageOf([
      { id: "e-1", type: "CustomerLeft", schemaVersion: 2, payload: { note: "ring" } },
    ]);
    const at = "2026-01-01T00:00:00.000Z";
    const done = await storage.transact((transaction) =>
      redactWithin({
        transaction,
        keys: testWrapping().over(transaction.personalKeys),
        aggregates: aggregatesOf(registryOf(moved)),
        processes: { byName: {} },
        ids: { next: () => "id" },
        clock: { now: () => new Date(at), after: () => () => undefined },
        personId: "c-1",
        targets: [targetOf("e-1", ["note"], 1, "CustomerLeft")],
        identity: { id: "r-1", timestamp: at },
        context: { correlationId: "c", causationId: "c", depth: 0 } as never,
        strict: false,
        kept: true,
        addressOf: (address) => address,
        rewrites: async () => true,
      }),
    );

    expect(done).toEqual({
      waiting: true,
      blocked: expect.objectContaining({
        message:
          "redact cannot reach the event e-1: it names its fields as schema version 1 held them, is stored in version 2, which this code has no module for, and no marks tell which of its fields hold the person's data",
      }),
      ahead: null,
    });
  });
});

describe("currentNamingOf", () => {
  // The name joined since from two stored fields.
  const joined = registryOf(({ first, last }) => ({
    address: `${String(first)} ${String(last)}`,
    floor: 2,
  }));
  const event = stored({ first: "Ann", last: "Lee" });
  const namingOf = (fields: readonly string[]) =>
    currentNamingOf({
      aggregates: aggregatesOf(joined),
      event,
      payload: event.payload as Record<string, unknown>,
      fields,
    });

  it("names the fields of the current shape stored fields give, only where no other field gives them too", () => {
    expect(namingOf(["first", "last"])).toEqual({ schemaVersion: 2, fields: ["address"] });
    expect(namingOf(["first"])).toBeNull();
  });

  it("names none where the upcasts cannot read the event, or where it is stored in its current shape", () => {
    const throwing = registryOf(({ first }) => ({ address: (first as string).toUpperCase() }));
    const unread = stored({ first: null });
    expect(
      currentNamingOf({
        aggregates: aggregatesOf(throwing),
        event: unread,
        payload: unread.payload as Record<string, unknown>,
        fields: ["first"],
      }),
    ).toBeNull();
    const current = stored({ address: "Bilbao" }, { schemaVersion: 2 });
    expect(
      currentNamingOf({
        aggregates: aggregatesOf(joined),
        event: current,
        payload: current.payload as Record<string, unknown>,
        fields: ["address"],
      }),
    ).toBeNull();
  });
});

describe("redactedFeeds", () => {
  type Shape = Readonly<Record<string, unknown>>;
  const fedBy = (
    upcast: (payload: Shape) => unknown,
    payload: Shape,
    marked: readonly string[] = [],
  ) =>
    redactedFeeds({
      upcast,
      payload,
      current: upcast(payload),
      redacted: ["value"],
      marked,
    });

  it("tells the marked fields of the current shape a redacted field gives, as it is, made over, or read into", () => {
    const stored = { value: null, kind: "home" };
    const marked = ["address", "copy", "label"];
    expect(fedBy(({ value, kind }) => ({ address: value, kind }), stored, marked)).toEqual({
      fields: ["address"],
      guessed: false,
    });
    expect(
      fedBy(
        ({ value }) => ({
          address: value === null ? null : String(value).toUpperCase(),
          floors: 2,
        }),
        stored,
        marked,
      ),
    ).toEqual({ fields: ["address"], guessed: false });
    // Read only once a text.
    expect(
      fedBy(
        ({ value }) => ({ address: typeof value === "string" ? value.trim() : null }),
        stored,
        marked,
      ),
    ).toEqual({ fields: ["address"], guessed: false });
    // Read only as a contact, which no text is.
    expect(
      fedBy(
        ({ value }) => ({
          address: (value as { address?: unknown } | null)?.address ?? null,
          copy: value,
        }),
        stored,
        marked,
      ),
    ).toEqual({ fields: ["copy", "address"], guessed: false });
    // A value made of it and of a field in the clear.
    expect(fedBy(({ value, kind }) => ({ label: `${kind}: ${value}` }), stored, marked)).toEqual({
      fields: ["label"],
      guessed: false,
    });
    // Never a field the current shape does not mark, though made of it.
    expect(
      fedBy(({ value, kind }) => ({ address: value, kind, held: value !== null }), stored, marked),
    ).toEqual({ fields: ["address"], guessed: false });
    // Nor a marked one that holds the same whatever it held.
    expect(
      fedBy(({ value }) => ({ address: value, country: "ES" }), stored, [...marked, "country"]),
    ).toEqual({ fields: ["address"], guessed: false });
  });

  it("tells them by text alone where the upcasts never end on what they read of a value that takes any read", () => {
    const unpadded = ({ value }: Shape) => {
      let phone = (value as string | null) ?? "";
      while (phone.startsWith("0")) phone = phone.slice(1);
      return { phone };
    };
    expect(fedBy(unpadded, { value: null }, ["phone"])).toEqual({
      fields: ["phone"],
      guessed: false,
    });
  });

  it("takes every marked field left null where the upcasts do not tell, and none for a shape that is no record", () => {
    const guarded = ({ value }: Shape) => ({
      address: typeof value === "object" && value !== null ? "kept" : null,
      phone: null,
      floors: 2,
    });
    expect(fedBy(guarded, { value: null }, ["address", "phone", "floors"])).toEqual({
      fields: ["address", "phone"],
      guessed: true,
    });
    const unreadable = ({ value }: Shape) => {
      if (value !== null) throw new Error("unreadable");
      return { address: null };
    };
    expect(fedBy(unreadable, { value: null }, ["address"])).toEqual({
      fields: ["address"],
      guessed: true,
    });
    expect(fedBy(() => [null], { value: null }, ["address"])).toEqual({
      fields: [],
      guessed: false,
    });
    expect(
      fedBy(({ value }) => (value === null ? { address: null } : [value]), { value: null }, [
        "address",
      ]),
    ).toEqual({ fields: ["address"], guessed: true });
  });
});

describe("fedEnvelopes", () => {
  type Shape = Readonly<Record<string, unknown>>;
  const ANN = { person: "ann", category: "contact" };
  const BOB = { person: "bob", category: "default" };
  const fedWith = (
    upcast: (payload: Shape) => Shape,
    payload: Shape,
    envelopes: Readonly<Record<string, typeof ANN>>,
  ) => fedEnvelopes({ upcast, payload, current: upcast(payload), personal: ["note"], envelopes });
  const fed = (...args: Parameters<typeof fedWith>) => fedWith(...args).envelopes;
  const joined = ({ remark, gift, note, ...payload }: Shape) => ({
    ...payload,
    note: [remark, gift, note].filter((part) => part !== undefined).join(" / "),
  });

  it("gives a personal field the envelope of the stored field whose value gives it, though it reads null, and keeps each under its stored name", () => {
    const renamed = ({ remark, ...payload }: Shape) => ({ ...payload, note: remark });
    for (const remark of ["ring twice", null]) {
      expect(fed(renamed, { remark, total: 10 }, { remark: ANN })).toEqual({
        note: ANN,
        remark: ANN,
      });
    }
  });

  it("gives a field several give the envelope of its own name, or else the first, and none a stored name whose value gives it nothing", () => {
    expect(fed(joined, { remark: "ring", note: "twice" }, { remark: ANN, note: BOB })).toEqual({
      note: BOB,
      remark: ANN,
    });
    expect(fed(joined, { remark: "ring", gift: "twice" }, { remark: ANN, gift: BOB })).toEqual({
      note: ANN,
      remark: ANN,
      gift: BOB,
    });
    const overwritten = ({ remark, ...payload }: Shape) => ({ ...payload, note: remark });
    expect(fed(overwritten, { note: "twice", remark: "ring" }, { note: BOB, remark: ANN })).toEqual(
      { note: ANN, remark: ANN },
    );
  });

  it("lists every envelope that gives a field the values of several persons give, and no field one person's alone give", () => {
    const given = { remark: "ring", gift: "twice" };
    expect(fedWith(joined, given, { remark: ANN, gift: BOB }).shared).toEqual({
      note: [ANN, BOB],
    });
    const again = { person: "ann", category: "default" };
    const one = fedWith(joined, given, { remark: ANN, gift: again });
    expect(one.shared).toEqual({});
    expect(one.givers).toEqual({ note: [ANN, again] });
  });

  it("tells a field is made of the values it copies, and not of those that only decide whether it is there", () => {
    const told = ({ gift, remark }: Shape) => ({ note: gift === "ring" ? remark : null });
    const given = { gift: "ring", remark: "twice" };
    expect(fedWith(told, given, { gift: BOB, remark: ANN }).givers).toEqual({ note: [ANN] });
    const alike = { gift: "ring", remark: "ring" };
    expect(fedWith(told, alike, { gift: BOB, remark: ANN }).givers).toEqual({ note: [BOB, ANN] });
  });

  it("lists what the upcasts hide the fields of, and not what they tell gives none", () => {
    const choosy = ({ remark, ...payload }: Shape) => {
      if (remark !== "ring") throw new Error("not that one");
      return { ...payload, note: "called" };
    };
    expect(fedWith(choosy, { remark: "ring" }, { remark: ANN }).untold).toEqual([ANN]);
    const dropped = ({ remark: _, ...payload }: Shape) => ({ ...payload, note: null });
    expect(fedWith(dropped, { remark: "ring" }, { remark: ANN }).untold).toEqual([]);
    expect(fedWith(joined, { remark: "ring" }, { remark: ANN }).untold).toEqual([]);
  });

  it("gives no personal field the upcasts leave null what gives no personal field", () => {
    const passed = ({ remark, ...payload }: Shape) => ({ ...payload, note: remark ?? null });
    expect(fed(passed, { gift: "flowers" }, { gift: BOB })).toEqual({ gift: BOB });
  });
});
