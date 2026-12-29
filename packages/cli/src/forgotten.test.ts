import {
  type GlobalStream,
  type ReadEventsArgs,
  SchemaAheadError,
  type StoredEvent,
} from "@bounda-dev/core";
import { InvalidArgumentError } from "commander";
import { describe, expect, it } from "vitest";
import { parseForgetList, parseSince, readForgotten } from "./forgotten.ts";

const event = (
  position: number,
  aggregateType: string,
  aggregateId: string,
  type: string,
  timestamp = "2026-11-01T00:00:00.000Z",
  payload: unknown = {},
): StoredEvent => ({
  id: `e-${position}`,
  aggregateType,
  aggregateId,
  version: 1,
  type,
  payload,
  timestamp,
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: false },
  person: null,
  position,
});

// The event, as asked by an actor.
const asked = (stored: StoredEvent): StoredEvent => ({
  ...stored,
  metadata: { ...stored.metadata, actor: "officer-1" },
});

const streamOf = (events: readonly StoredEvent[]) => {
  const reads: ReadEventsArgs[] = [];
  const stream: GlobalStream = {
    read: async (args = {}) => {
      reads.push(args);
      const { after = 0, limit = 100 } = args;
      return events.filter(({ position }) => position > after).slice(0, limit);
    },
  };
  return { stream, reads };
};

describe("parseSince", () => {
  it("takes a whole number as a position and a date as a time", () => {
    expect(parseSince(" 42 ")).toEqual({ kind: "position", value: 42 });
    expect(parseSince("2026-11-01")).toEqual({ kind: "date", value: Date.UTC(2026, 10, 1) });
    expect(parseSince(" 2026-11-01T03:00:00Z ")).toEqual({
      kind: "date",
      value: Date.UTC(2026, 10, 1, 3),
    });
  });

  it("refuses anything else", () => {
    for (const value of ["", "yesterday", "-3", "4.5", "2026-13-45"]) {
      expect(() => parseSince(value)).toThrow(InvalidArgumentError);
    }
  });
});

describe("readForgotten", () => {
  it("keeps the runtime's PersonalDataForgotten after a position, reading every page", async () => {
    const events = Array.from({ length: 1_003 }, (_, index) =>
      event(index + 1, "order", `o-${index}`, "OrderPlaced"),
    );
    events.push(
      event(1_004, "bounda", "c-1", "ProcessingRestricted"),
      event(1_005, "order", "o-x", "PersonalDataForgotten"),
      asked(
        event(1_006, "bounda", "c-1", "PersonalDataForgotten", "2026-11-02T00:00:00.000Z", {
          reason: "retention",
          fingerprints: ["k-1"],
        }),
      ),
      event(1_007, "bounda", "c-2", "PersonalDataForgotten", "1970-01-01T00:00:00.001Z", {
        whole: false,
        categories: ["marketing"],
        retained: ["invoices"],
      }),
      event(1_008, "bounda", "c-3", "PersonalDataForgotten", undefined, {
        reason: "restored",
        fingerprints: [1],
        whole: false,
        categories: "marketing",
      }),
      event(1_009, "bounda", "c-4", "PersonalDataForgotten", undefined, null),
      event(1_010, "bounda", "c-5", "PersonalDataForgotten", undefined, "text"),
    );
    const { stream, reads } = streamOf([
      event(0, "bounda", "c-0", "PersonalDataForgotten"),
      ...events,
    ]);
    const lines = await readForgotten({ events: stream, since: { kind: "position", value: 2 } });
    expect(lines).toStrictEqual([
      {
        personId: "c-1",
        eventId: "e-1006",
        forgottenAt: "2026-11-02T00:00:00.000Z",
        categories: null,
        reason: "retention",
        fingerprints: ["k-1"],
        actor: "officer-1",
      },
      {
        personId: "c-2",
        eventId: "e-1007",
        forgottenAt: "1970-01-01T00:00:00.001Z",
        categories: ["marketing", "invoices"],
        reason: "requested",
        outcome: { forgotten: ["marketing"], retained: ["invoices"] },
      },
      {
        personId: "c-3",
        eventId: "e-1008",
        forgottenAt: "2026-11-01T00:00:00.000Z",
        categories: [],
        reason: "requested",
      },
      ...["c-4", "c-5"].map((personId, index) => ({
        personId,
        eventId: `e-${1_009 + index}`,
        forgottenAt: "2026-11-01T00:00:00.000Z",
        categories: null,
        reason: "requested",
      })),
    ]);
    expect(reads).toEqual([
      { after: 2, limit: 1_000 },
      { after: 1_002, limit: 1_000 },
    ]);
  });

  it("reads the whole stream for a date, keeping what came at it or later", async () => {
    const { stream, reads } = streamOf([
      event(1, "bounda", "c-1", "PersonalDataForgotten", "2026-10-31T23:59:59.999Z"),
      event(2, "bounda", "c-2", "PersonalDataForgotten", "2026-11-01T00:00:00.000Z"),
      event(3, "bounda", "c-3", "PersonalDataForgotten", "2026-11-03T00:00:00.000Z"),
    ]);
    const since = parseSince("2026-11-01");
    expect(
      (await readForgotten({ events: stream, since })).map(({ personId }) => personId),
    ).toEqual(["c-2", "c-3"]);
    expect(reads).toEqual([{ after: 0, limit: 1_000 }]);
  });

  it("refuses a PersonalDataForgotten a newer Bounda wrote, naming it, rather than read its payload, and passes one it skips", async () => {
    const newer = (position: number, timestamp: string): StoredEvent => {
      const written = event(position, "bounda", "c-2", "PersonalDataForgotten", timestamp);
      return { ...written, metadata: { ...written.metadata, schemaVersion: 2, system: true } };
    };
    const { stream } = streamOf([
      newer(1, "2026-10-01T00:00:00.000Z"),
      event(2, "bounda", "c-1", "PersonalDataForgotten"),
      newer(3, "2026-11-02T00:00:00.000Z"),
    ]);
    const reading = readForgotten({ events: stream, since: parseSince("2026-11-01") });
    await expect(reading).rejects.toBeInstanceOf(SchemaAheadError);
    await expect(reading).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      eventId: "e-3",
      aggregateType: "bounda",
      aggregateId: "c-2",
      type: "PersonalDataForgotten",
      position: 3,
      schemaVersion: 2,
      known: 1,
    });
  });
});

describe("parseForgetList", () => {
  it("reads entries, bare ids and blank lines", () => {
    expect(
      parseForgetList(
        '{"personId":"c-1","eventId":"e-1","forgottenAt":"x"}\r\n\n  c-2  \n{"personId":"c-3"}\n{"personId":"c-4","categories":null}\n{"personId":"c-5","categories":["marketing"]}\n',
      ),
    ).toStrictEqual([
      { personId: "c-1", eventId: "e-1", forgottenAt: "x" },
      { personId: "c-2" },
      { personId: "c-3" },
      { personId: "c-4", categories: null },
      { personId: "c-5", categories: ["marketing"] },
    ]);
  });

  it("reads back what bounda forgotten prints: the reason, the keys and who asked a forgetting names", () => {
    expect(
      parseForgetList(
        '{"personId":"c-1","eventId":"e-1","forgottenAt":"t","reason":"retention","fingerprints":["k-1"],"actor":"officer-1","endedMoves":[{"acceptedAt":"2026-01-02T00:00:00.000Z","category":"contact","records":["e-0"]}],"origins":[{"category":"contact","field":"event:customer.Ordered:address","from":["k-0",null]}]}\n{"personId":"c-2","reason":"requested","fingerprints":[],"outcome":{"forgotten":["contact"],"retained":[]}}',
      ),
    ).toStrictEqual([
      {
        personId: "c-1",
        eventId: "e-1",
        forgottenAt: "t",
        reason: "retention",
        fingerprints: ["k-1"],
        actor: "officer-1",
        endedMoves: [
          { acceptedAt: "2026-01-02T00:00:00.000Z", category: "contact", records: ["e-0"] },
        ],
        origins: [
          { category: "contact", field: "event:customer.Ordered:address", from: ["k-0", null] },
        ],
      },
      {
        personId: "c-2",
        reason: "requested",
        fingerprints: [],
        outcome: { forgotten: ["contact"], retained: [] },
      },
    ]);
  });

  it("refuses a line whose fields are not what bounda forgotten prints, naming it", () => {
    for (const line of [
      '{"personId":3}',
      '{"personId":"c-1","eventId":3}',
      '{"personId":"c-1","forgottenAt":3}',
      '{"personId":"c-1","reason":"restored"}',
      '{"personId":"c-1","reason":"toString"}',
      '{"personId":"c-1","fingerprints":"k-1"}',
      '{"personId":"c-1","endedMoves":["yesterday"]}',
      '{"personId":"c-1","origins":["yesterday"]}',
      '{"personId":"c-1","fingerprints":["k-1",2]}',
      '{"personId":"c-1","categories":"marketing"}',
      '{"personId":"c-1","categories":[1]}',
      '{"personId":"c-1","actor":3}',
      '{"personId":"c-1","outcome":{"forgotten":["contact"]}}',
    ]) {
      expect(() => parseForgetList(`c-0\n${line}`)).toThrow(
        'line 2 needs a "personId" string; "eventId" and "forgottenAt" only as strings, "reason" only as "requested", "objection" or "retention", "fingerprints" only as a list of strings, "categories" only as null or a list of names, "actor" only as a string, "endedMoves" only as a list of moves, each with "acceptedAt" as a time, a "category" and "records" as a list of ids, "origins" only as a list, each with a "category", a "field" and "from" as a list of strings and nulls, and "outcome" only as "forgotten" and "retained", lists of strings',
      );
    }
    expect(() => parseForgetList("{not json")).toThrow("line 1 is neither a person's id nor JSON");
  });

  it("refuses an entry that records a change of restrictions, a redaction or a disclosure, which forgetting would forget the person by", () => {
    for (const kind of ["restriction", "redaction", "disclosure"]) {
      expect(() => parseForgetList(`c-0\n{"personId":"c-1","eventId":"e-1","${kind}":{}}`)).toThrow(
        "line 2 records a change of restrictions, a redaction or a disclosure, not a forgetting: apply it with bounda forget-ledger apply",
      );
    }
  });

  it("refuses a line holding a field, or a change of restrictions, only newer code knows, which forgetting would forget the person by, and reads the tenant a stranded line names", () => {
    expect(() =>
      parseForgetList(`c-0\n{"personId":"c-1","eventId":"e-1","consent":{"purpose":"marketing"}}`),
    ).toThrow(
      'line 2 holds "consent", a field this version of Bounda does not know: newer code wrote it, and only that code applies it',
    );
    expect(() =>
      parseForgetList(
        `c-0\n{"personId":"c-1","eventId":"e-1","restriction":{"type":"ProcessingRestrictionPaused"}}`,
      ),
    ).toThrow(
      'line 2 holds "restriction.type" "ProcessingRestrictionPaused", a change of restrictions this version of Bounda does not know: newer code wrote it, and only that code applies it',
    );
    expect(parseForgetList('{"tenant":"acme","personId":"c-1"}')).toStrictEqual([
      { personId: "c-1" },
    ]);
  });

  it("refuses the record of a forgetting applied again by hand, whose id and time are not the forgetting's", () => {
    expect(() =>
      parseForgetList(
        `c-0\n{"personId":"c-1","eventId":"r-1","appliedAgain":{"eventId":"e-1","forgottenAt":"2026-01-01T00:00:00.000Z"}}`,
      ),
    ).toThrow(
      "line 2 records a forgetting applied again by hand, not the forgetting: apply it with bounda forget-ledger apply",
    );
  });
});
