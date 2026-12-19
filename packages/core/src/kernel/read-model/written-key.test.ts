import { describe, expect, it } from "vitest";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { PersonalKey } from "../personal-data/crypto.ts";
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

  it("is the key the event gives for what the event gives, also when the row read held the same", async () => {
    const payload = { taxId: "T-1" };
    expect(await written("T-1", [read("T-0", KEPT)], { payload })).toBe("invoices of event 7");
    expect(await written("T-1", [read("T-1", KEPT)], { payload })).toBe("invoices of event 7");
    expect(await written(" t-1", [read("T-1", KEPT)], { payload })).toBe("invoices of event 7");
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
