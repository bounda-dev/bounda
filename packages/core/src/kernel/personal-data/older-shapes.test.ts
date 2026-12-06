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
import { olderShapeOf, shapeHolding, sourcesOf } from "./older-shapes.ts";
import { redactionSeals } from "./redaction.ts";

type Upcast = (payload: Record<string, unknown>, context: UpcastContext) => unknown;

// `customer.ContactSet`, in the version after `upcast`, which `contactSet` is stored in: its
// address is personal there, its floor is not.
const registryOf = (upcast: Upcast): Registry =>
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
        upcasts: { contactSet: { formerly: ["AddressSet"], upcasts: [upcast] } },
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
    const registry = registryOf(({ value }) => ({ address: value }));
    const twice = {
      ...registry,
      aggregates: {
        customer: {
          ...registry.aggregates.customer,
          upcasts: {
            contactSet: {
              formerly: ["AddressSet"],
              upcasts: [
                ({ value }: Record<string, unknown>) => ({ address: value }),
                ({ address }: Record<string, unknown>) => ({ address, floor: 2 }),
              ],
            },
          },
        },
      },
    } as unknown as Registry;
    const event = stored({ address: "Bilbao" }, { schemaVersion: 2 });
    const shape = olderShapeOf({ event, aggregates: aggregatesOf(twice) });
    expect(shape?.shapesOf(event.payload)).toEqual([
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
  ) => {
    const event = stored(payload);
    const shape = olderShapeOf({ event, aggregates: aggregatesOf(registryOf(upcast)) });
    if (shape === null) throw new Error("not older");
    return sourcesOf({
      shape,
      payload,
      candidates: Object.keys(payload),
      sealed: new Set(sealed),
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
    expect(found(upper, payload, "address")).toEqual({ fields: [], unread: false, held: true });
    expect(found(upper, payload, "address", ["value"])).toEqual({
      fields: [],
      unread: true,
      held: true,
    });
    expect(found(() => ({ floor: 2 }), { value: "Bilbao" }, "floor").held).toBe(true);
    expect(found(({ value }) => ({ address: value }), { value: null }, "address").held).toBe(false);
    expect(
      found(({ value }) => ({ address: value ?? undefined }), { value: "Bilbao" }, "address"),
    ).toEqual({ fields: ["value"], unread: false, held: false });
    // A stored field that holds the value the upcasts ignore is not where it comes from.
    expect(found(() => ({ floor: 2 }), { value: 2 }, "floor")).toEqual({
      fields: [],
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
      unread: true,
      held: true,
    });
    expect(found(either, payload, "address")).toEqual({ fields: [], unread: false, held: true });
    expect(found(either, payload, "address", ["first"]).unread).toBe(true);
    const joined: Upcast = ({ first, second }) => ({
      address:
        first === null && second === null
          ? (null as unknown as string).trim()
          : `${first ?? ""}${second ?? ""}`,
    });
    expect(found(joined, { first: "Bil", second: "bao" }, "address")).toEqual({
      fields: ["first", "second"],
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

  it("takes the stored field that holds the value before one that only selects it, and one that selects with what it selects", () => {
    const selected: Upcast = ({ channel, contact }) => ({
      email: channel === "email" ? contact : undefined,
    });
    expect(sources(selected, { channel: "email", contact: "ann@example.com" }, "email")).toEqual([
      "contact",
    ]);
    const lowered: Upcast = ({ channel, contact }) => ({
      email: channel === "email" && typeof contact === "string" ? contact.toLowerCase() : null,
    });
    expect(sources(lowered, { channel: "email", contact: "Ann@Example.com" }, "email")).toEqual([
      "channel",
      "contact",
    ]);
  });
});

describe("redactionSeals of an event stored in an older shape", () => {
  const found = testPersonalKey("k-1").fingerprint;
  const seals = async (upcast: Upcast, payload: Record<string, unknown>, fields: string[]) => {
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
    return redactionSeals({
      eventStore: storage.eventStore,
      keys: { find: async (_person, fingerprint) => (fingerprint === found ? {} : null) as never },
      aggregates: aggregatesOf(registryOf(upcast)),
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
});
