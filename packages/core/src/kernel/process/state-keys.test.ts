import { describe, expect, it } from "vitest";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { memory } from "../../memory/index.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_FORGOTTEN_EVENT } from "../../modules/bounda-events.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import {
  carryOpening,
  type EnvelopedField,
  envelopesIn,
  openedUnder,
  retainedHidden,
  withPersonalData,
} from "../personal-data/event-store.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { keysOver } from "../test-support.ts";
import type { ProcessRuntime } from "./build-processes.ts";
import { processAggregateType } from "./lifecycle.ts";
import { type DecidedOn, decided, stateKeys } from "./state-keys.ts";

const gives = {
  payload: ({ z, personal }: EventPayloadArgs) =>
    z.object({
      taxId: personal(z.string(), { category: "invoices" as never }).optional(),
      other: personal(z.string(), { category: "invoices" as never }).optional(),
      mail: personal(z.string(), { category: "contact" as never }).optional(),
      offer: personal(z.string(), { category: "offers" as never }).optional(),
      note: z.string().optional(),
    }),
  evolve: () => ({}),
};

const registry = {
  aggregates: {
    customer: { events: { given: gives }, commands: {}, policies: {}, processes: {} },
  },
  readModels: {},
} as unknown as Registry;

const marks = {
  person: null,
  fields: ["first", "last", "mail", "other"],
  categories: { first: "invoices", last: "invoices", mail: "contact", other: "offers" },
} as unknown as PersonalMarks;

const processes = {
  byName: { "customer.following": { personal: marks } as unknown as ProcessRuntime },
};

const FOLLOWING = processAggregateType("customer.following");

// Events and states as the store hands them out, and the key each field of a state decided on them
// goes under, told by its category and by the order its forgetting kept it.
const setUp = async () => {
  const moves = { keptAsMuch: async () => () => true, waits: async () => false };
  const storage = await memory().createStorage();
  const keys = keysOver(storage.personalKeys);
  // Runs once, between the sealing of the next append and its write.
  let meanwhile = async (): Promise<unknown> => undefined;
  const eventStore: EventStore = {
    ...storage.eventStore,
    append: async (args) => {
      const run = meanwhile;
      meanwhile = async () => undefined;
      await run();
      return storage.eventStore.append(args);
    },
  };
  const store = withPersonalData({
    eventStore,
    aggregates: buildAggregates({ registry, ports: {} }),
    processes,
    keys,
    moves,
  });
  const append = async (
    aggregateType: string,
    aggregateId: string,
    type: string,
    payload: unknown,
    persons?: readonly KeyedPerson[],
  ): Promise<string> => {
    const stream = { aggregateType, aggregateId };
    const { events } = await storage.eventStore.load(stream);
    const event = pendingEvent({ ...stream, version: events.length + 1, type, payload });
    await (aggregateType === BOUNDA_AGGREGATE ? storage.eventStore : store).append({
      ...stream,
      expectedVersion: events.length,
      events: [event],
      ...(persons === undefined ? {} : { persons }),
    });
    return event.id;
  };
  const read = async (id: string): Promise<StoredEvent> =>
    (await store.readAll({ afterPosition: 0, limit: 100 })).find(
      (event) => event.id === id,
    ) as StoredEvent;
  const names = new Map<string, string>();
  const told: KeyedPerson[] = [];
  const sealing: string[] = [];
  const inForce = async () =>
    (await storage.personalKeys.list("ana")).flatMap(({ category, key, retainedSince }) =>
      retainedSince === null ? [{ category, fingerprint: key.fingerprint }] : [],
    );
  return {
    told,
    // The categories new data of a step was sealed in, which a restriction beside it refuses.
    sealing,
    read,
    give: (payload: object, person = "ana") => append("customer", person, "Given", payload),
    // What a step decided to hold.
    hold: (state: object, on: DecidedOn, persons?: readonly KeyedPerson[]) =>
      append(FOLLOWING, "ana", "ProcessHandled", { state: decided(state, on) }, persons),
    forget: async ({ kept = [], forgot = [] }: Partial<Record<"kept" | "forgot", string[]>>) => {
      const since = new Date(Date.UTC(2026, 0, 1 + names.size)).toISOString();
      const fingerprints: string[] = [];
      for (const { category, fingerprint } of await inForce()) {
        if (forgot.includes(category)) await storage.personalKeys.remove("ana", fingerprint);
        if (!kept.includes(category)) continue;
        await storage.personalKeys.retain("ana", fingerprint, { since, lastActiveAt: since });
        names.set(fingerprint, `${category} kept ${names.size + 1}`);
        fingerprints.push(fingerprint);
      }
      await append(BOUNDA_AGGREGATE, "ana", PERSONAL_DATA_FORGOTTEN_EVENT, {
        personId: "ana",
        whole: false,
        categories: forgot,
        retained: kept,
        fingerprints,
      });
    },
    sealedUnder: async (
      on: DecidedOn | null,
      field: string,
      value: unknown,
      category = "invoices",
      // What its `first` and `last` are marked in now, as what they held waits where it was.
      waiting?: string,
    ): Promise<string | null> => {
      const state = { [field]: value };
      const under = await stateKeys({
        state: on === null ? state : decided(state, on),
        marks:
          waiting === undefined
            ? marks
            : { ...marks, categories: { ...marks.categories, first: waiting, last: waiting } },
        keys,
        eventStore,
        ...(waiting === undefined
          ? moves
          : { keptAsMuch: async () => () => false, waits: async () => true }),
        inForce: async (person, of) => {
          sealing.push(of);
          return (await keys.held(person, of)) ?? keys.create(person, of);
        },
        onHeld: (one) => told.push(one),
      })("ana", category, field);
      if (under === null) return null;
      const { fingerprint } = under.key;
      const held = (await inForce()).find((one) => one.fingerprint === fingerprint);
      const name = names.get(fingerprint) ?? `${held?.category} in force`;
      return under.category === name.split(" ")[0] ? name : `${name}, as ${under.category}`;
    },
    sealedIn: async (
      on: DecidedOn,
      field: string,
      value: unknown,
      moved: Readonly<Record<string, string>> = {},
    ) => {
      const under = await stateKeys({
        state: decided({ [field]: value }, on),
        marks: { ...marks, categories: { ...marks.categories, ...moved } },
        keys,
        eventStore,
        ...moves,
        inForce: async (person, of) => (await keys.held(person, of)) ?? keys.create(person, of),
        onHeld: () => undefined,
      })("ana", "contact", field);
      return under?.sealedIn ?? [];
    },
    categoriesOf: async (persons: readonly KeyedPerson[]) =>
      (await inForce())
        .filter((held) => persons.some(({ fingerprint }) => fingerprint === held.fingerprint))
        .map(({ category }) => category)
        .sort(),
    inForce: async () => (await inForce()).map(({ category }) => category).sort(),
    endRetentionBeforeNextWrite: () => {
      meanwhile = () =>
        Promise.all(
          [...names.keys()].map((fingerprint) => storage.personalKeys.remove("ana", fingerprint)),
        );
    },
  };
};

type World = Awaited<ReturnType<typeof setUp>>;

const NOTHING: DecidedOn = { carrier: null, event: null };

// A state whose `first` a forgetting kept, as the person's mail was destroyed.
const keptState = async () => {
  const world = await setUp();
  const held = await world.hold({ first: "Spain", mail: "a@x" }, NOTHING);
  await world.forget({ kept: ["invoices"], forgot: ["contact"] });
  return { ...world, carrier: await world.read(held) };
};

const given = async ({ give, read }: World, payload: object, person?: string) =>
  read(await give(payload, person));

// What a state holds as an upcast hands it out: each value, with the fields of the stored state it is
// made of, its own envelope's first. `kept` is under the key a forgetting kept, `back` under the one
// in force the person was given on their return.
const upcastState = async (
  fields: Readonly<
    Record<string, { readonly value: string; readonly of: readonly ("kept" | "back")[] }>
  >,
) => {
  const world = await keptState();
  const event = await given(world, { taxId: "France" });
  const held = { first: "Spain", last: "France" };
  const from = await world.read(await world.hold(held, { carrier: world.carrier, event }));
  const { first, last } = envelopesIn(from) as Record<"first" | "last", EnvelopedField>;
  const givers = Object.fromEntries(
    Object.entries(fields).map(([field, { of }]) => [
      field,
      of.map((one) => (one === "kept" ? first : last)),
    ]),
  );
  const state = Object.fromEntries(
    Object.entries(fields).map(([field, { value }]) => [field, value]),
  );
  const carrier = carryOpening({
    from,
    to: { ...from, payload: { state } },
    envelopes: () => ({
      envelopes: Object.fromEntries(
        Object.entries(givers).map(([field, [own]]) => [field, own as EnvelopedField]),
      ),
      givers,
      shared: {},
      untold: [],
    }),
  });
  return { ...world, carrier };
};

describe("stateKeys", () => {
  it("puts in force what comes of nothing kept, and tells of no key kept", async () => {
    const world = await setUp();
    const { sealedUnder, told } = world;
    expect(await sealedUnder(null, "first", "T-1")).toBe("invoices in force");
    const event = await given(world, { taxId: "T-1" });
    const carrier = await world.read(await world.hold({ first: "T-1" }, NOTHING));
    for (const on of [NOTHING, { carrier: null, event }, { carrier, event: null }]) {
      expect(await sealedUnder(on, "first", "T-1")).toBe("invoices in force");
      expect(await sealedUnder(on, "mail", "T-2", "contact")).toBe("contact in force");
    }
    expect(told).toEqual([]);
  });

  it("tells what a field left as it was, and no other, was sealed in before its category", async () => {
    const world = await setUp();
    const event = await given(world, { taxId: "T-1" });
    const carrier = await world.read(await world.hold({ first: "T-1" }, NOTHING));
    expect(await world.sealedIn({ carrier, event }, "first", "T-1")).toEqual(["invoices"]);
    expect(await world.sealedIn({ carrier, event }, "first", "T-2")).toEqual([]);
    expect(await world.sealedIn({ carrier, event }, "mail", "T-1")).toEqual([]);
    expect(await world.sealedIn({ carrier: null, event }, "first", "T-1")).toEqual([]);
    // Into another field, once the one the state had it in moved.
    const on = { carrier, event };
    expect(await world.sealedIn(on, "mail", "T-1", { first: "contact" })).toEqual([
      "invoices",
      "contact",
    ]);
  });

  it("leaves what waits to move where it is, and a copy of it there, told as held", async () => {
    const world = await setUp();
    const { sealedUnder, told, sealing } = world;
    const carrier = await world.read(await world.hold({ first: "T-1" }, NOTHING));
    const on = { carrier, event: null };
    for (const field of ["first", "mail"]) {
      told.length = 0;
      sealing.length = 0;
      expect(await sealedUnder(on, field, "T-1", "contact", "contact")).toBe("invoices in force");
      expect(told).toEqual([{ person: "ana", fingerprint: expect.any(String) }]);
      expect(sealing).toEqual(["invoices"]);
      expect(await sealedUnder(on, field, "T-2", "contact", "contact")).toBe("contact in force");
    }
    const event = await given(world, { mail: "T-1" });
    expect(await sealedUnder({ carrier, event }, "mail", "T-1", "contact", "contact")).toBe(
      "contact in force",
    );
  });

  it("has the append refused once a forgetting kept what waits as the step ran", async () => {
    const world = await setUp();
    const { sealedUnder, told, inForce } = world;
    const carrier = await world.read(await world.hold({ first: "T-1" }, NOTHING));
    await world.forget({ kept: ["invoices"] });
    const on = { carrier, event: null };
    expect(await sealedUnder(on, "mail", "T-1", "contact", "contact")).toBeNull();
    expect(told).toEqual([{ person: "ana", fingerprint: expect.any(String) }]);
    expect(await inForce()).toEqual([]);
  });

  it("tells what each that waits was copied from, until the person gives it again", async () => {
    const world = await setUp();
    const { sealedUnder, told, categoriesOf } = world;
    const offered = await given(world, { offer: "T-1" });
    const one = await world.hold({ first: "T-1" }, { carrier: null, event: offered });
    const mailed = {
      carrier: await world.read(one),
      event: await given(world, { mail: "T-1" }),
    };
    const both = await world.hold({ first: "T-1", last: "T-1" }, mailed);
    const carrier = await world.read(both);
    const from = async (field: string, event: StoredEvent | null) => {
      told.length = 0;
      const on = { carrier, event };
      expect(await sealedUnder(on, field, "T-1", "contact", "contact")).toBe("invoices in force");
      return categoriesOf(told);
    };
    expect(await from("first", null)).toEqual(["invoices", "offers"]);
    expect(await from("last", null)).toEqual(["contact", "invoices"]);
    expect(await from("first", await given(world, { taxId: "T-1" }))).toEqual(["invoices"]);
  });

  it("copies what a forgetting kept of it as any other kept value", async () => {
    const world = await setUp();
    const held = await world.hold({ first: "Spain", mail: "a@x" }, NOTHING);
    await world.forget({ kept: ["invoices"], forgot: ["contact"] });
    const on = { carrier: await world.read(held), event: null };
    expect(await world.sealedUnder(on, "first", "Spain", "contact", "contact")).toBe(
      "invoices kept 1",
    );
    expect(await world.sealedUnder(on, "mail", "Spain", "contact", "contact")).toBeNull();
  });

  it("leaves kept what a step left as it was, whatever else the event says the same of", async () => {
    const world = await keptState();
    const { carrier, sealedUnder, inForce } = world;
    expect(await sealedUnder({ carrier, event: null }, "first", "Spain")).toBe("invoices kept 1");
    for (const event of [
      await given(world, {}),
      await given(world, { note: "Spain" }),
      await given(world, { mail: "Spain" }),
      await given(world, { taxId: "Spain" }, "bo"),
    ]) {
      expect(await sealedUnder({ carrier, event }, "first", "Spain")).toBe("invoices kept 1");
    }
    expect(await inForce()).toEqual(["contact"]);
  });

  it("puts in force what the person gives again in a field of its category", async () => {
    const world = await keptState();
    const { carrier, sealedUnder } = world;
    for (const payload of [{ taxId: "Spain" }, { other: " spain" }]) {
      const event = await given(world, payload);
      expect(await sealedUnder({ carrier, event }, "first", "Spain")).toBe("invoices in force");
      expect(await sealedUnder({ carrier, event }, "last", "Spain")).toBe("invoices in force");
    }
  });

  it("keeps what a step makes or copies of it in its category, also when the event says the same", async () => {
    const world = await keptState();
    const { carrier, sealedUnder } = world;
    const event = await given(world, { note: "Spain", mail: "Spain" });
    for (const on of [
      { carrier, event },
      { carrier, event: null },
    ]) {
      expect(await sealedUnder(on, "last", "Spain")).toBe("invoices kept 1");
      expect(await sealedUnder(on, "last", "From Spain")).toBe("invoices kept 1");
    }
  });

  it("puts in force a copy of what is both kept and in force, and leaves each field as it was", async () => {
    const { carrier, sealedUnder } = await upcastState({
      first: { value: "Spain", of: ["kept"] },
      last: { value: "Spain", of: ["back"] },
    });
    const on = { carrier, event: null };
    expect(await sealedUnder(on, "first", "Spain")).toBe("invoices kept 1");
    expect(await sealedUnder(on, "last", "Spain")).toBe("invoices in force");
    expect(await sealedUnder(on, "other", "Spain")).toBe("invoices in force");
  });

  it("copies it to another category as the forgetting left that one", async () => {
    const copied = async (forgetting: Parameters<World["forget"]>[0]) => {
      const world = await setUp();
      const held = await world.hold({ first: "Spain", mail: "a@x" }, NOTHING);
      await world.forget(forgetting);
      const on = { carrier: await world.read(held), event: null };
      return world.sealedUnder(on, "mail", "Spain", "contact");
    };
    expect(await copied({ kept: ["invoices"], forgot: ["contact"] })).toBeNull();
    expect(await copied({ kept: ["invoices"] })).toBe("contact in force");
    expect(await copied({ kept: ["invoices", "contact"] })).toMatch(/^contact kept/);
  });

  it("puts in force what the event gives, in a category whose key the forgetting destroyed too", async () => {
    const world = await keptState();
    const { carrier, sealedUnder } = world;
    const event = await given(world, { taxId: "France" });
    expect(await sealedUnder({ carrier, event }, "last", "France")).toBe("invoices in force");
    expect(await sealedUnder({ carrier, event }, "mail", "France", "contact")).toBe(
      "contact in force",
    );
  });

  it("keeps what an event from before the forgetting gives, and copies it as the forgetting left the category", async () => {
    const world = await setUp();
    const id = await world.give({ taxId: "Spain", mail: "a@x" });
    await world.forget({ kept: ["invoices"], forgot: ["contact"] });
    const on = { carrier: null, event: await world.read(id) };
    expect(await world.sealedUnder(on, "first", "Spain")).toBe("invoices kept 1");
    expect(await world.sealedUnder(on, "first", "From Spain")).toBe("invoices kept 1");
    expect(await world.sealedUnder(on, "mail", "Spain", "contact")).toBeNull();
    expect(await world.inForce()).toEqual([]);
  });

  it("keeps a field an upcast makes of one kept and one in force, whichever its envelope names", async () => {
    for (const of of [
      ["kept", "back"],
      ["back", "kept"],
    ] as const) {
      const { carrier, sealedUnder } = await upcastState({ both: { value: "Spain, France", of } });
      const on = { carrier, event: null };
      expect(await sealedUnder(on, "both", "Spain, France")).toBe("invoices kept 1");
      expect(await sealedUnder(on, "copy", "Spain, France")).toBe("invoices kept 1");
      expect(await sealedUnder(on, "made", "Spain")).toBe("invoices kept 1");
    }
  });

  it("leaves a field in the category it was read in while it waits to move to another", async () => {
    const { carrier, sealedUnder } = await keptState();
    expect(await sealedUnder({ carrier, event: null }, "first", "Spain", "contact")).toBe(
      "invoices kept 1",
    );
  });

  it("puts it in force when the person gives it again in the category it waits to move to", async () => {
    const world = await keptState();
    const on = { carrier: world.carrier, event: await given(world, { mail: "Spain" }) };
    expect(await world.sealedUnder(on, "first", "Spain", "contact")).toBe("contact in force");
  });

  it("puts it in force when the person gives it again in the category it waits to leave", async () => {
    const world = await keptState();
    const on = { carrier: world.carrier, event: await given(world, { taxId: "Spain" }) };
    expect(await world.sealedUnder(on, "first", "Spain", "contact")).toBe("contact in force");
  });

  describe("of a value copied from another category", () => {
    const stateOf = async (world: World, id: string) =>
      ((await world.read(id)).payload as { readonly state: unknown }).state;

    // The state holds in `invoices` the address the event gives in `contact`.
    const copiedState = async () => {
      const world = await setUp();
      const event = await given(world, { mail: "a@x" });
      const held = await world.hold({ first: "a@x" }, { carrier: null, event });
      return { ...world, held, event };
    };

    it("is read by nobody once either category is forgotten", async () => {
      for (const forgot of ["contact", "invoices"]) {
        const world = await copiedState();
        expect(await stateOf(world, world.held)).toEqual({ first: "a@x" });
        await world.forget({ forgot: [forgot] });
        expect(await stateOf(world, world.held)).toEqual({ first: null });
      }
    });

    it("is still of both once a later step leaves it, copies it on or makes a text of it", async () => {
      for (const state of [{ first: "a@x" }, { last: "a@x" }, { last: "To a@x" }]) {
        const world = await copiedState();
        const carrier = await world.read(world.held);
        const event = await given(world, { taxId: "T-1" });
        const later = await world.hold(state, { carrier, event });
        await world.forget({ forgot: ["contact"] });
        expect(Object.values((await stateOf(world, later)) as object)).toEqual([null]);
      }
    });

    it("is of the field's alone once the person gives it there", async () => {
      const world = await copiedState();
      const carrier = await world.read(world.held);
      const event = await given(world, { taxId: "a@x" });
      const later = await world.hold({ first: "a@x" }, { carrier, event });
      await world.forget({ forgot: ["contact"] });
      expect(await stateOf(world, later)).toEqual({ first: "a@x" });
    });

    it("is kept once either category is, and ends with the first", async () => {
      for (const kept of ["contact", "invoices"]) {
        const world = await copiedState();
        await world.forget({ kept: [kept] });
        const carrier = await world.read(world.held);
        expect(retainedHidden(carrier)?.payload).toEqual({ state: { first: null } });
        const later = await world.hold({ first: "a@x" }, { carrier, event: null });
        const read = await world.read(later);
        expect(read.payload).toEqual({ state: { first: "a@x" } });
        expect(retainedHidden(read)?.payload).toEqual({ state: { first: null } });
        const [other] = ["contact", "invoices"].filter((one) => one !== kept);
        await world.forget({ forgot: [other as string] });
        expect(await stateOf(world, later)).toEqual({ first: null });
      }
    });

    it("has the append refused once the category it comes from is forgotten meanwhile", async () => {
      const world = await copiedState();
      await world.forget({ kept: ["contact"] });
      const carrier = await world.read(world.held);
      world.endRetentionBeforeNextWrite();
      await expect(world.hold({ first: "a@x" }, { carrier, event: null })).rejects.toThrow(
        ForgottenSinceLoadError,
      );
    });

    it("goes on being of where it came from while a step leaves it, whatever reads the same", async () => {
      const world = await copiedState();
      const carrier = await world.read(world.held);
      // A copy beside it in another field, then the same text in a category of its own.
      const both = await world.hold(
        { first: "a@x", other: "a@x" },
        { carrier, event: world.event },
      );
      const event = await given(world, { offer: "a@x" });
      const later = await world.hold(
        { first: "a@x", other: "a@x" },
        { carrier: await world.read(both), event },
      );
      await world.forget({ forgot: ["offers"] });
      expect(await stateOf(world, later)).toEqual({ first: "a@x", other: null });
      await world.forget({ forgot: ["contact"] });
      expect(await stateOf(world, later)).toEqual({ first: null, other: null });
    });

    it("is in force again once the person gives it again in the category it came from", async () => {
      const world = await copiedState();
      await world.forget({ kept: ["contact"] });
      const carrier = await world.read(world.held);
      const event = await given(world, { mail: "a@x" });
      const later = await world.read(await world.hold({ first: "a@x" }, { carrier, event }));
      expect(retainedHidden(later)).toBeNull();
    });

    it("has the append refused once a key of the event it is copied from is gone", async () => {
      const world = await setUp();
      const event = await given(world, { mail: "a@x" });
      await world.forget({ forgot: ["contact"] });
      await expect(world.hold({ first: "a@x" }, { carrier: null, event })).rejects.toThrow(
        ForgottenSinceLoadError,
      );
    });

    it("has the append refused once a category read in force is kept meanwhile", async () => {
      const world = await copiedState();
      await world.forget({ kept: ["invoices"] });
      const carrier = await world.read(world.held);
      const read = openedUnder(carrier);
      await world.forget({ kept: ["contact"] });
      await expect(world.hold({ first: "a@x" }, { carrier, event: null }, read)).rejects.toThrow(
        ForgottenSinceLoadError,
      );
    });

    it("says nothing of a value of someone else", async () => {
      const world = await setUp();
      const event = await given(world, { mail: "b@x" }, "bo");
      const held = await world.hold({ first: "b@x" }, { carrier: null, event });
      expect(await stateOf(world, held)).toEqual({ first: "b@x" });
    });
  });

  // Sealed under a key gone or replaced meanwhile, as by a reseal that went past the stream, it
  // would be lost before its retention ends.
  it("has the append refused once the kept key it seals under is gone", async () => {
    const world = await keptState();
    const on = { carrier: world.carrier, event: null };
    await world.sealedUnder(on, "first", "Spain");
    expect(world.told).toEqual([
      { person: "ana", fingerprint: expect.any(String), retained: true },
    ]);
    world.endRetentionBeforeNextWrite();
    await expect(world.hold({ first: "Spain" }, on)).rejects.toThrow(ForgottenSinceLoadError);
  });
});
