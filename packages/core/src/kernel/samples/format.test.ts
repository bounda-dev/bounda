import { describe, expect, it } from "vitest";
import { serializeStoredSamples, storedSamplesSchema } from "./format.ts";

const event = (
  aggregateType: string,
  type: string,
  schemaVersion: number,
  aggregateId: string,
) => ({
  aggregateType,
  type,
  schemaVersion,
  aggregateId,
  timestamp: "2026-01-01T00:00:00.000Z",
  version: 1,
  payload: { n: null },
});

const held = {
  type: "ProcessStarted",
  aggregateId: "o-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  version: 1,
};

describe("serializeStoredSamples", () => {
  const text = serializeStoredSamples({
    events: [
      event("order", "placed", 2, "first"),
      event("order", "placed", 1, "second"),
      event("order", "placed", 2, "third"),
      event("cart", "opened", 1, "fourth"),
    ],
    processStates: [
      { aggregateType: "order", process: "b", schemaVersion: 1, ...held, state: null },
      { aggregateType: "order", process: "a", schemaVersion: 1, ...held, state: null },
    ],
    scheduledCommands: [
      { type: "z", schemaVersion: 1, aggregateId: "x", timestamp: "t", payload: {} },
      { type: "a", schemaVersion: 1, aggregateId: "x", timestamp: "t", payload: {} },
    ],
  });
  const parsed = storedSamplesSchema.parse(JSON.parse(text));

  it("sorts groups and keeps capture order inside one", () => {
    expect(parsed.events.map((sample) => sample.aggregateId)).toEqual([
      "fourth",
      "second",
      "first",
      "third",
    ]);
    expect(parsed.processStates.map((sample) => sample.process)).toEqual(["a", "b"]);
    expect(parsed.scheduledCommands.map((sample) => sample.type)).toEqual(["a", "z"]);
  });

  it("writes two-space JSON with a trailing newline and the format first", () => {
    expect(text.startsWith('{\n  "format": "bounda-stored-samples",\n  "version": 1,')).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("sorts the keys inside payloads and states, whatever order the store returned", () => {
    const sample = (payload: unknown) => ({
      events: [{ ...event("a", "b", 1, "x"), payload }],
      processStates: [],
      scheduledCommands: [],
    });
    const left = serializeStoredSamples(sample({ b: [{ z: 1, a: 2 }], a: { y: 1, x: 2 } }));
    const right = serializeStoredSamples(sample({ a: { x: 2, y: 1 }, b: [{ a: 2, z: 1 }] }));
    expect(left).toBe(right);
    expect(left.indexOf('"a"', left.indexOf('"payload"'))).toBeLessThan(
      left.indexOf('"b"', left.indexOf('"payload"')),
    );
  });

  it("is the same text for the same samples", () => {
    expect(serializeStoredSamples(parsed)).toBe(text);
  });

  it("writes only the fields of an entry, in the schema's order", () => {
    const stray = { extra: "x", secret: 1 };
    const out = JSON.parse(
      serializeStoredSamples({
        events: [{ ...stray, ...event("a", "b", 1, "x") }],
        processStates: [
          { ...stray, aggregateType: "a", process: "p", schemaVersion: 1, ...held, state: null },
        ],
        scheduledCommands: [
          { ...stray, payload: {}, timestamp: "t", aggregateId: "x", schemaVersion: 1, type: "c" },
        ],
      }),
    );
    expect(Object.keys(out.events[0])).toEqual([
      "aggregateType",
      "type",
      "schemaVersion",
      "aggregateId",
      "version",
      "timestamp",
      "payload",
    ]);
    expect(Object.keys(out.processStates[0])).toEqual([
      "aggregateType",
      "process",
      "schemaVersion",
      "type",
      "aggregateId",
      "version",
      "timestamp",
      "state",
    ]);
    expect(Object.keys(out.scheduledCommands[0])).toEqual([
      "type",
      "schemaVersion",
      "aggregateId",
      "timestamp",
      "payload",
    ]);
  });
});

describe("storedSamplesSchema", () => {
  it("refuses another format, a missing group and an unknown key", () => {
    const valid = {
      format: "bounda-stored-samples",
      version: 1,
      events: [],
      processStates: [],
      scheduledCommands: [],
    };
    expect(storedSamplesSchema.safeParse(valid).success).toBe(true);
    expect(storedSamplesSchema.safeParse({ ...valid, format: "other" }).success).toBe(false);
    expect(storedSamplesSchema.safeParse({ ...valid, version: 2 }).success).toBe(false);
    expect(storedSamplesSchema.safeParse({ ...valid, events: undefined }).success).toBe(false);
    expect(storedSamplesSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
  });

  const entries = {
    events: event("order", "placed", 1, "o-1"),
    processStates: {
      aggregateType: "order",
      process: "p",
      schemaVersion: 1,
      ...held,
      state: null,
    },
    scheduledCommands: {
      type: "c",
      schemaVersion: 1,
      aggregateId: "o-1",
      timestamp: "t",
      payload: {},
    },
  } as const;
  const withEntry = (group: keyof typeof entries, entry: object) => ({
    format: "bounda-stored-samples",
    version: 1,
    events: [],
    processStates: [],
    scheduledCommands: [],
    [group]: [entry],
  });

  describe.each(Object.keys(entries) as (keyof typeof entries)[])("a %s entry", (group) => {
    const entry = entries[group];
    const accepts = (changed: object) =>
      storedSamplesSchema.safeParse(withEntry(group, changed)).success;

    it("is accepted as written", () => {
      expect(accepts(entry)).toBe(true);
    });

    it("refuses an unknown key", () => {
      expect(accepts({ ...entry, extra: 1 })).toBe(false);
    });

    it.each(Object.keys(entry))("refuses a missing %s", (field) => {
      const { [field as keyof typeof entry]: _removed, ...rest } = entry;
      expect(accepts(rest)).toBe(false);
    });

    it.each([0, 1.5, -1])("refuses a schemaVersion of %s", (schemaVersion) => {
      expect(accepts({ ...entry, schemaVersion })).toBe(false);
    });

    it("refuses a payload that is not JSON", () => {
      const field = group === "processStates" ? "state" : "payload";
      expect(accepts({ ...entry, [field]: undefined })).toBe(false);
      expect(accepts({ ...entry, [field]: () => 1 })).toBe(false);
      expect(accepts({ ...entry, [field]: { at: new Date() } })).toBe(false);
    });
  });

  it.each([0, 1.5])("refuses a version of %s on an event and on a process state", (version) => {
    expect(
      storedSamplesSchema.safeParse(withEntry("events", { ...entries.events, version })).success,
    ).toBe(false);
    expect(
      storedSamplesSchema.safeParse(
        withEntry("processStates", { ...entries.processStates, version }),
      ).success,
    ).toBe(false);
  });
});
