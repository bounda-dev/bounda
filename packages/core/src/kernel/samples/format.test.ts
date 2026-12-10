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
});
