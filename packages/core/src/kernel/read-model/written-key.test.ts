import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalKey } from "../personal-data/crypto.ts";
import { carryOpening } from "../personal-data/event-store.ts";
import { fieldsGiving, type ReadValue, type WrittenKeyArgs, writtenKey } from "./written-key.ts";

const event = (payload: unknown, position = 7): StoredEvent => ({
  ...pendingEvent({ aggregateId: "ana", version: 1 }),
  payload,
  position,
});

const key = (fingerprint: string, retained = false) =>
  ({ fingerprint, ...(retained ? { retained } : {}) }) as unknown as PersonalKey;

// Each answer names what was asked for it.
const keys: WrittenKeyArgs["keys"] = {
  forWrite: async (_, category, of) =>
    key(of === null ? `${category} in force` : `${category} of event ${of.position}`),
  forCopy: async (_, category, { key: { fingerprint } }) =>
    key(`${category} by what kept ${fingerprint}`),
  forOpen: async (_, fingerprint) =>
    [KEPT, OLDER, IN_FORCE].find((held) => held.fingerprint === fingerprint) ?? null,
  inPlaceOf: async (_, reads) =>
    key(`in place of ${reads.map(({ key: { fingerprint } }) => fingerprint).join(" and ")}`),
};

const read = (
  value: unknown,
  of: PersonalKey,
  category = "invoices",
  person = "ana",
): ReadValue => ({
  person,
  category,
  value,
  key: of,
});

// An event whose fields opened as the person's of the category, or as nobody's.
const gives = (
  payload: object,
  category: string | null,
  person = "ana",
  position = 7,
  declared = category,
): StoredEvent => {
  const plain = event(payload, position);
  if (category === null) return plain;
  const fields = Object.keys(payload).map((field) => [field, { person, category, key: "new" }]);
  return carryOpening({
    from: plain,
    to: { ...plain },
    envelopes: () => ({
      envelopes: Object.fromEntries(fields),
      givers: {},
      shared: {},
      untold: [],
    }),
    marks: {
      person: null,
      fields: Object.keys(payload),
      categories: Object.fromEntries(
        Object.keys(payload).map((field) => [field, declared]),
      ) as never,
    },
  });
};

const KEPT = key("kept", true);
const OLDER = key("older", true);
const IN_FORCE = key("new");

const written = async (
  value: unknown,
  reads: readonly ReadValue[],
  { payload = {}, ...args }: Partial<WrittenKeyArgs> & { readonly payload?: unknown } = {},
) => {
  const current = event(payload);
  const { fingerprint } = await writtenKey({
    keys,
    handlings: [{ event: current, reads }],
    event: current,
    person: "ana",
    category: "invoices",
    value,
    ...args,
  });
  return fingerprint;
};

describe("fieldsGiving", () => {
  const address = { street: "12 Old Street", city: "Bilbao", lines: ["12 Old Street", "1 B"] };
  const given = event({
    taxId: "T-1",
    address,
    visits: 3,
    since: new Date("2026-01-01T00:00:00.000Z"),
    until: "2026-12-31T00:00:00.000Z",
    nothing: null,
  });

  it.each([
    ["a field", "T-1"],
    ["a number", 3],
    ["a field that is an object", { ...address }],
    ["an element of a field", "Bilbao"],
    ["an element of an element", "1 B"],
    ["an array of a field", ["12 Old Street", "1 B"]],
    ["a date as its text", "2026-01-01T00:00:00.000Z"],
    ["a text as its date", new Date("2026-12-31T00:00:00.000Z")],
    ["a field trimmed", "T-1 "],
    ["a field in another case", "t-1"],
    ["an element trimmed and in another case", " BILBAO\n"],
  ])("takes %s", (_, value) => {
    expect(fieldsGiving(given, value)).toHaveLength(1);
  });

  it.each([
    ["a text that quotes one", "Tax id T-1"],
    ["a piece of one", "T-"],
    ["two of them in one text", "T-1 Bilbao"],
    ["one of them in a list", ["T-1"]],
    ["an object short of a field", { street: "12 Old Street" }],
    ["an object with a field in another case", { ...address, city: "BILBAO" }],
    ["a number as text", "3"],
    ["the name of a field", "taxId"],
  ])("does not take %s", (_, value) => {
    expect(fieldsGiving(given, value)).toEqual([]);
  });

  it("takes nothing of an event without a payload of fields", () => {
    expect(fieldsGiving(event(null), "T-1")).toEqual([]);
    expect(fieldsGiving(event("T-1"), "T-1")).toEqual([]);
  });

  it("answers the fields equal to the value, and only without one those that hold it otherwise", () => {
    const city = { city: "Bilbao" };
    const several = event({ name: " bilbao", town: "Bilbao", address: city, again: "Bilbao" });
    expect(fieldsGiving(several, "Bilbao")).toEqual(["Bilbao", "Bilbao"]);
    expect(fieldsGiving(several, "BILBAO")).toEqual([" bilbao", "Bilbao", city, "Bilbao"]);
  });
});

describe("writtenKey", () => {
  it("is the key the event gives when nothing kept of the person was read", async () => {
    expect(await written("T-1", [])).toBe("invoices of event 7");
    expect(await written("T-1", [read("T-1", KEPT, "invoices", "bo")])).toBe("invoices of event 7");
    expect(await written("T-1", [read("T-1", KEPT)], { person: null })).toBe("invoices of event 7");
    expect(await written("T-1", [], { handlings: [] })).toBe("invoices of event 7");
  });

  it("takes a date that is none for no value of the event or of a row", async () => {
    const reads = [read("T-1", KEPT)];
    expect(await written(new Date(Number.NaN), reads)).toBe("in place of kept");
  });

  it("is the key the event gives for what the event gives, whatever else was read", async () => {
    const payload = { taxId: "T-1" };
    for (const reads of [
      [read("T-0", KEPT)],
      [read("T-1", IN_FORCE)],
      [read("T-1", KEPT, "contact")],
      [read("T-1", KEPT, "invoices", "bo")],
    ]) {
      expect(await written("T-1", reads, { payload })).toBe("invoices of event 7");
    }
  });

  it("leaves kept a value read of the category that the event gives in no field of it", async () => {
    const reads = [read("T-1", KEPT)];
    for (const [payload, category, person] of [
      [{ said: "T-1" }, null, "ana"],
      [{ mail: "T-1" }, "contact", "ana"],
      [{ taxId: "T-1" }, "invoices", "bo"],
    ] as const) {
      const giving = gives(payload, category, person);
      const args = { event: giving, handlings: [{ event: giving, reads }] };
      expect(await written("T-1", reads, args)).toBe("in place of kept");
      // In another letter case it is no value read, and may come of the kept one all the same.
      expect(await written("t-1 ", reads, args)).toBe("in place of kept");
      expect(
        await written("T-1", reads, {
          ...args,
          handlings: [{ event: giving, reads: [...reads, read("T-1", IN_FORCE)] }],
        }),
      ).toBe("invoices in force");
    }
    // One whose key is gone, read in the clear, is not given again either.
    const giving = gives({ said: "T-2" }, null);
    const gone = [{ event: giving, reads: [read("T-2", key("gone"))] }];
    expect(await written("T-2", [], { event: giving, handlings: gone })).toBe("in place of ");
  });

  it("is the key the event gives for a kept value the person gives again in a field of its category", async () => {
    const reads = [read("T-1", KEPT)];
    const giving = gives({ taxId: "T-1" }, "invoices");
    const args = { event: giving, handlings: [{ event: giving, reads }] };
    expect(await written("T-1", [], args)).toBe("invoices of event 7");
    expect(await written(" t-1", [], args)).toBe("invoices of event 7");
  });

  it("takes a field that moves to the category, or from it, for one of it until what it holds has moved", async () => {
    const reads = [read("T-1", KEPT)];
    const of = async (category: string, declared: string) => {
      const giving = gives({ taxId: "T-1" }, category, "ana", 7, declared);
      return written("T-1", [], { event: giving, handlings: [{ event: giving, reads }] });
    };
    expect(await of("contracts", "invoices")).toBe("invoices of event 7");
    expect(await of("invoices", "contracts")).toBe("invoices of event 7");
    expect(await of("contracts", "contact")).toBe("in place of kept");
  });

  it("takes a kept value for that of the last of several events that gives it again in its category", async () => {
    const reads = [read("T-1", KEPT)];
    const handlings = [
      { event: gives({ taxId: "T-1" }, "invoices", "ana", 3), reads: [] },
      { event: gives({ said: "T-1" }, null, "ana", 5), reads },
    ];
    expect(await written("T-1", [], { handlings, event: event({}, 9) })).toBe(
      "invoices of event 3",
    );
  });

  it("asks the event's key for the field that gives the value, the kept one of fields under different keys", async () => {
    const address = { city: "Bilbao" };
    const payload = { taxId: "T-1", address, town: "bilbao" };
    const asked: unknown[] = [];
    const telling = {
      ...keys,
      forWrite: async (...[, , , field]: Parameters<WrittenKeyArgs["keys"]["forWrite"]>) => {
        asked.push(field);
        return field === address ? KEPT : IN_FORCE;
      },
    };
    expect(await written(" t-1", [], { payload, keys: telling })).toBe("new");
    expect(await written("Bilbao", [], { payload, keys: telling })).toBe("kept");
    expect(await written("bilbao", [], { payload, keys: telling })).toBe("new");
    expect(asked).toEqual(["T-1", address, "bilbao", "bilbao"]);
    // Of no field: the value as it is, for the key ring to tell.
    asked.length = 0;
    await written("Tax id T-1", [], { payload, keys: telling });
    expect(asked).toEqual(["Tax id T-1"]);
  });

  it("is the key in force for a value read in force in the category, nothing kept having been read", async () => {
    const reads = [read("T-1", IN_FORCE)];
    expect(await written("T-1", reads)).toBe("invoices in force");
    expect(await written("T-1", reads, { payload: { taxId: "T-1" } })).toBe("invoices of event 7");
    expect(await written("T-1", reads, { category: "contact" })).toBe("contact of event 7");
    expect(await written("Tax id T-1", reads)).toBe("invoices of event 7");
  });

  it("goes by the person's keys for a value whose row names as in force one a forgetting kept since, or destroyed", async () => {
    const reads = [read("T-1", key("kept")), read("T-2", key("gone"))];
    for (const also of [[], [read("T-0", OLDER)]]) {
      expect(await written("T-1", [...reads, ...also])).toBe("in place of kept");
      expect(await written("T-2", [...reads, ...also])).toBe("in place of ");
    }
    expect(await written("T-1", [...reads, read("T-1", IN_FORCE)])).toBe("invoices in force");
  });

  it("is the key a value of the category was read under, the one in force when read under both", async () => {
    const reads = [read("T-1", KEPT), read("T-2", IN_FORCE), read("T-0", OLDER)];
    expect(await written("T-1", reads)).toBe("in place of kept");
    expect(await written("T-2", reads)).toBe("invoices in force");
    expect(await written("T-1", [...reads, read("T-1", OLDER)])).toBe("in place of kept and older");
    expect(await written("T-1", [...reads, read("T-1", IN_FORCE)])).toBe("invoices in force");
    expect(await written({ a: 1, b: 2 }, [read({ b: 2, a: 1 }, KEPT)])).toBe("in place of kept");
  });

  it("is the key a value was read under in someone else's row it had been copied to, and none a read only says whose it is by", async () => {
    const copied = {
      ...read("the address", IN_FORCE, "invoices", "bo"),
      from: [{ person: "ana", category: "invoices", fingerprint: KEPT.fingerprint, key: KEPT }],
    };
    expect(await written("the address", [copied])).toBe(
      await written("the address", [read("the address", KEPT)]),
    );
    const [theirs] = copied.from;
    const both = { ...copied, from: [{ ...theirs, fingerprint: "f", key: IN_FORCE }, theirs] };
    expect(await written("the address", [both as ReadValue])).toBe(
      await written("the address", [read("the address", KEPT)]),
    );
    const older = { ...theirs, fingerprint: OLDER.fingerprint, key: OLDER };
    expect(await written("the address", [{ ...copied, from: [theirs, older] } as ReadValue])).toBe(
      "in place of kept and older",
    );
    const other = { ...theirs, category: "contact", fingerprint: "g" };
    const apart = {
      ...copied,
      from: [other, { ...theirs, fingerprint: "f", key: IN_FORCE }],
    };
    expect(await written("the address", [apart as ReadValue])).toBe("invoices in force");
    const gone = { ...copied, from: copied.from.map((source) => ({ ...source, key: null })) };
    const whose = { ...read("the address", KEPT), whoseOnly: true as const };
    for (const one of [gone, whose]) {
      expect(await written("the address", [one])).toBe(await written("the address", []));
    }
  });

  it("is the kept key a value was copied from in the category to another of the person's own rows", async () => {
    const copy: ReadValue = {
      ...read("T-1", IN_FORCE, "contact"),
      from: [{ person: "ana", category: "invoices", fingerprint: "kept", key: KEPT }],
    };
    expect(await written("T-1", [copy])).toBe("in place of kept");
    expect(await written("made of T-1", [copy])).toBe("in place of kept");
    expect(await written("T-1", [copy], { category: "contact" })).toBe("contact in force");
  });

  it("takes one value under several keys of the person for kept once one of them is", async () => {
    const under = (category: string, of: PersonalKey, from: string): ReadValue => ({
      ...read("T-1", of, category),
      from: [{ person: "ana", category: from, fingerprint: "new", key: IN_FORCE }],
    });
    expect(await written("T-1", [under("invoices", KEPT, "invoices")])).toBe("in place of kept");
    const elsewhere = under("contact", KEPT, "contracts");
    expect(await written("T-1", [elsewhere])).toBe("invoices by what kept kept");
    const alone = read("T-1", IN_FORCE, "contracts");
    expect(await written("T-1", [elsewhere, alone])).toBe("invoices of event 7");
  });

  it("follows the forgetting that kept a value read in another category, unless it is in force in one", async () => {
    const reads = [read("T-1", KEPT, "contracts"), read("T-0", OLDER)];
    expect(await written("T-1", reads)).toBe("invoices by what kept kept");
    expect(await written("T-1", [...reads, read("T-1", IN_FORCE, "contact")])).toBe(
      "invoices of event 7",
    );
    // Read in the category too, that says it.
    expect(await written("T-1", [...reads, read("T-1", OLDER)])).toBe("in place of older");
  });

  it("is in place of every kept key read of the category for anything else, and the event's in a category none was read of", async () => {
    const reads = [read("T-1", KEPT), read("T-0", OLDER), read("T-2", IN_FORCE)];
    for (const value of ["1", "Tax id T-1", "T-1; T-3", ["T-1"], "1-T"]) {
      expect(await written(value, reads, { payload: { taxId: "T-3" } })).toBe(
        "in place of kept and older",
      );
    }
    expect(await written("Tax id T-1", [read("T-1", KEPT, "contracts")])).toBe(
      "invoices of event 7",
    );
  });

  it("takes what several events' projections wrote around the runtime for that of the event that gives it", async () => {
    const first = { event: event({ taxId: "T-1" }, 3), reads: [] };
    const handlings = [
      first,
      { event: event({ taxId: "T-2" }, 5), reads: [read("T-0", KEPT)] },
      { event: event({ taxId: "T-2" }, 6), reads: [] },
    ];
    const last = { handlings, event: event({}, 9) };
    expect(await written("T-1", [], last)).toBe("invoices of event 3");
    expect(await written("T-2", [], last)).toBe("invoices of event 6");
    expect(await written("T-0", [], last)).toBe("in place of kept");
    // None gives it, and none read a kept value: that of the last that may have written it, never
    // the last of the batch.
    expect(await written("T-9", [], { ...last, handlings: [first] })).toBe("invoices of event 3");
    expect(
      await written("T-9", [], { ...last, handlings: [handlings[0], handlings[2]] as never }),
    ).toBe("invoices of event 6");
  });
});
