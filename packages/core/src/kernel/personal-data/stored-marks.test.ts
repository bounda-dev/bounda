import { describe, expect, it } from "vitest";
import type { StoredEventTypeMarks } from "../../adapter/storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { PersonalMarks } from "./marks.ts";
import {
  currentMarkSets,
  eventMarksOf,
  marksSetFingerprint,
  NO_STORED_MARKS,
  retiredMarksOf,
  storedMarksOf,
} from "./stored-marks.ts";

const set = (
  person: string | null,
  categories: Readonly<Record<string, string>>,
): PersonalMarks => ({ person, fields: Object.keys(categories), categories });

const stored = (
  type: string,
  marks: PersonalMarks | null,
  aggregateType = "conversation",
): StoredEventTypeMarks => ({
  aggregateType,
  type,
  fingerprint: marksSetFingerprint(marks),
  marks,
  firstSeenAt: "2026-01-01T00:00:00.000Z",
  sealedThrough: null,
});

const sealed = (person: string) => ({
  $personal: { person, category: DEFAULT_PERSONAL_CATEGORY, key: "k", iv: "i", data: "d" },
});

const event = (payload: object, person: string | null = null): StoredEvent => ({
  id: "e-1",
  aggregateType: "conversation",
  aggregateId: "c-1",
  version: 1,
  position: 1,
  type: "MessagePosted",
  payload,
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: false },
  person,
});

describe("storedMarksOf", () => {
  it("keeps every set of a type in the order recorded, apart from another type's of the same name elsewhere", () => {
    const first = set(null, { body: "default" });
    const second = set("authorId", { body: "invoices" });
    const marks = storedMarksOf([
      stored("MessagePosted", first),
      stored("MessagePosted", null, "inbox"),
      stored("MessagePosted", second),
    ]);
    expect(marks.of("conversation", "MessagePosted")).toEqual([first, second]);
    expect(marks.of("inbox", "MessagePosted")).toEqual([null]);
    expect(marks.of("conversation", "Other")).toEqual([]);
  });

  it("tells whether a set marks a field personal, or only whom its events name, or nothing", () => {
    const of = (marks: PersonalMarks | null) => storedMarksOf([stored("MessagePosted", marks)]);
    expect(of(set(null, { body: "default" }))).toMatchObject({
      personalFields: true,
      personalData: true,
    });
    expect(of(set("authorId", {}))).toMatchObject({ personalFields: false, personalData: true });
    expect(of(null)).toMatchObject({ personalFields: false, personalData: false });
    expect(NO_STORED_MARKS).toMatchObject({ personalFields: false, personalData: false });
    expect(NO_STORED_MARKS.of("conversation", "MessagePosted")).toEqual([]);
  });
});

describe("marksSetFingerprint", () => {
  it("is equal for equal marks in any order of fields, and tells a category, a person and no marks apart", () => {
    const fingerprint = marksSetFingerprint(set(null, { body: "default", phone: "invoices" }));
    expect(marksSetFingerprint(set(null, { phone: "invoices", body: "default" }))).toBe(
      fingerprint,
    );
    expect(
      marksSetFingerprint({
        person: null,
        fields: ["body", "phone"],
        categories: { phone: "invoices" },
      }),
    ).toBe(fingerprint);
    const others = [
      marksSetFingerprint(set(null, { body: "invoices", phone: "invoices" })),
      marksSetFingerprint(set("authorId", { body: "default", phone: "invoices" })),
      marksSetFingerprint(set(null, {})),
      marksSetFingerprint(null),
    ];
    expect(new Set([fingerprint, ...others]).size).toBe(5);
  });
});

describe("currentMarkSets", () => {
  it("lists every event type of every aggregate, one that marks nothing too, its fields sorted with their categories", () => {
    const aggregates = {
      byName: {
        conversation: {
          name: "conversation",
          eventsByType: {
            MessagePosted: {
              type: "MessagePosted",
              personal: {
                person: "authorId",
                fields: ["phone", "body"],
                categories: { phone: "invoices" },
              },
            },
            ConversationOpened: { type: "ConversationOpened", personal: null },
          },
        },
        inbox: { name: "inbox", eventsByType: {} },
      },
    } as unknown as AggregatesRuntime;
    expect(currentMarkSets(aggregates)).toEqual([
      {
        aggregateType: "conversation",
        type: "MessagePosted",
        fingerprint: marksSetFingerprint(set("authorId", { body: "default", phone: "invoices" })),
        marks: {
          person: "authorId",
          fields: ["body", "phone"],
          categories: { body: DEFAULT_PERSONAL_CATEGORY, phone: "invoices" },
        },
      },
      {
        aggregateType: "conversation",
        type: "ConversationOpened",
        fingerprint: marksSetFingerprint(null),
        marks: null,
      },
    ]);
  });
});

describe("retiredMarksOf", () => {
  it("marks nothing of a type no set marked anything of", () => {
    expect(retiredMarksOf({ sets: [], event: event({ body: "hi" }) })).toEqual({
      marks: null,
      elsewhere: [],
    });
    expect(retiredMarksOf({ sets: [null, null], event: event({ body: "hi" }) })).toEqual({
      marks: null,
      elsewhere: [],
    });
  });

  it("marks every field any set marked, each in the category of the newest set that marks it, whatever order instances started in", () => {
    const sets = [
      set(null, { body: "default" }),
      null,
      set(null, { body: "invoices", phone: "invoices" }),
      set(null, { topic: "default" }),
    ];
    expect(retiredMarksOf({ sets, event: event({ body: "hi", topic: "lunch" }) })).toEqual({
      marks: {
        person: null,
        fields: ["topic", "body", "phone"],
        categories: { topic: "default", body: "invoices", phone: "invoices" },
      },
      elsewhere: [],
    });
  });

  it("keeps the category of the newest set when marks went A, B and back to A, since A's set was recorded once", () => {
    const a = set(null, { body: "default" });
    const b = set(null, { body: "invoices" });
    expect(retiredMarksOf({ sets: [a, b], event: event({ body: "hi" }) }).marks).toEqual(b);
  });

  it("keeps the person the event names, and tells apart the fields a set marks for somebody else that hold a value in the clear", () => {
    const sets = [
      set(null, { motto: "default" }),
      set("authorId", { body: "default", phone: "invoices" }),
    ];
    const payload = { authorId: "ana", body: "hi", phone: sealed("ana"), motto: "carpe diem" };
    expect(retiredMarksOf({ sets, event: event(payload, "ana") })).toEqual({
      marks: {
        person: "authorId",
        fields: ["body", "phone"],
        categories: { body: "default", phone: "invoices" },
      },
      elsewhere: ["motto"],
    });
    const sealedMotto = { ...payload, motto: sealed("c-1") };
    expect(retiredMarksOf({ sets, event: event(sealedMotto, "ana") }).elsewhere).toEqual([]);
    const noMotto = { authorId: "ana", body: "hi", motto: null };
    expect(retiredMarksOf({ sets, event: event(noMotto, "ana") }).elsewhere).toEqual([]);
  });

  it("names, for an event stored naming nobody, the person of the newest set that names somebody", () => {
    const sets = [set(null, { motto: "default" }), set("authorId", { body: "default" })];
    expect(retiredMarksOf({ sets, event: event({ body: "hi", motto: "carpe" }) })).toEqual({
      marks: { person: null, fields: ["motto"], categories: { motto: "default" } },
      elsewhere: ["body"],
    });
    expect(
      retiredMarksOf({ sets, event: event({ authorId: "bo", body: "hi", motto: "carpe" }) }),
    ).toEqual({
      marks: { person: "authorId", fields: ["body"], categories: { body: "default" } },
      elsewhere: ["motto"],
    });
  });

  it("marks nothing of an event whose person no set names, leaving every clear field it marks elsewhere", () => {
    const sets = [set("authorId", { body: "default" })];
    expect(retiredMarksOf({ sets, event: event({ authorId: "bo", body: "hi" }, "ana") })).toEqual({
      marks: null,
      elsewhere: ["body"],
    });
  });
});

describe("eventMarksOf", () => {
  const current = set("authorId", { body: "default" });
  const aggregates = {
    byName: {
      conversation: {
        retired: new Set(["MessagePosted"]),
        eventsByType: { ParticipantJoined: { personal: current } },
      },
    },
    storedMarks: storedMarksOf([stored("MessagePosted", set(null, { body: "invoices" }))]),
  } as unknown as AggregatesRuntime;

  it("is the schema's marks for a current type, the stored sets' for a retired one, and none for a type or an aggregate the runtime does not know", () => {
    expect(
      eventMarksOf({ aggregates, event: { ...event({}), type: "ParticipantJoined" } }),
    ).toEqual(current);
    expect(eventMarksOf({ aggregates, event: event({ body: "hi" }) })).toEqual(
      set(null, { body: "invoices" }),
    );
    expect(eventMarksOf({ aggregates, event: { ...event({}), type: "Unknown" } })).toBeNull();
    expect(
      eventMarksOf({ aggregates, event: { ...event({}), aggregateType: "elsewhere" } }),
    ).toBeNull();
  });
});
