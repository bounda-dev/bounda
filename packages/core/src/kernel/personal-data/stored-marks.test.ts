import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { StoredEventTypeMarks } from "../../adapter/storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { PROCESS_STATE_EVENTS } from "../process/lifecycle.ts";
import type { PersonalMarks } from "./marks.ts";
import {
  canonicalMarks,
  categoriesTodayOf,
  currentMarkSets,
  eventMarksOf,
  marksAgree,
  marksSetFingerprint,
  NO_STORED_MARKS,
  retiredMarksOf,
  storedMarksOf,
  unsettledFields,
} from "./stored-marks.ts";

// The sets of types no rename joined, each named as recorded.
const NO_LINEAGE = { byName: {} };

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
  begins: false,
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
    const marks = storedMarksOf(
      [
        stored("MessagePosted", first),
        stored("MessagePosted", null, "inbox"),
        stored("MessagePosted", second),
      ],
      NO_LINEAGE,
    );
    expect(marks.of("conversation", "MessagePosted")).toEqual([first, second]);
    expect(marks.of("inbox", "MessagePosted")).toEqual([null]);
    expect(marks.of("conversation", "Other")).toEqual([]);
  });

  it("tells whether a set marks a field personal, or only whom its events name, or nothing", () => {
    const of = (marks: PersonalMarks | null) =>
      storedMarksOf([stored("MessagePosted", marks)], NO_LINEAGE);
    expect(of(set(null, { body: "default" }))).toMatchObject({
      personalFields: true,
      personalData: true,
    });
    expect(of(set("authorId", {}))).toMatchObject({ personalFields: false, personalData: true });
    expect(of(null)).toMatchObject({ personalFields: false, personalData: false });
    expect(NO_STORED_MARKS).toMatchObject({ personalFields: false, personalData: false });
    expect(NO_STORED_MARKS.of("conversation", "MessagePosted")).toEqual([]);
  });

  it("names as authority the set sealed through the furthest, the newest of two as far, and none before a walk sealed under one", () => {
    const first = set(null, { body: "default" });
    const second = set(null, { body: "invoices" });
    const third = set(null, { body: "contact" });
    const sealedAt = (marks: PersonalMarks | null, sealedThrough: number | null) => ({
      ...stored("MessagePosted", marks),
      sealedThrough,
      begins: false,
    });
    const authority = (...sets: StoredEventTypeMarks[]) =>
      storedMarksOf(sets, NO_LINEAGE).authority("conversation", "MessagePosted");
    expect(authority(sealedAt(first, null), sealedAt(second, null))).toBeNull();
    expect(authority(sealedAt(first, 9), sealedAt(second, 4), sealedAt(third, null))).toBe(first);
    expect(authority(sealedAt(first, 4), sealedAt(second, 4))).toBe(second);
    expect(authority(sealedAt(first, 2), sealedAt(null, 4))).toBeNull();
    expect(
      storedMarksOf([sealedAt(first, 9)], NO_LINEAGE).authority("conversation", "Other"),
    ).toBeNull();
    expect(NO_STORED_MARKS.authority("conversation", "MessagePosted")).toBeNull();
  });

  describe("of a renamed type", () => {
    // `MessagePosted` was `MessageSent`, then `MessageWritten`; `inbox.MessageSent` is another
    // type of its own.
    const of = { type: "MessagePosted", retired: false, identity: "MessageSent" };
    const renamed = {
      byName: {
        conversation: {
          lineage: new Map([
            ["MessageSent", of],
            ["MessageWritten", of],
            ["MessagePosted", of],
          ]),
        },
        inbox: {
          lineage: new Map([
            ["MessageSent", { type: "MessageSent", retired: false, identity: "MessageSent" }],
          ]),
        },
      },
    } as unknown as Pick<AggregatesRuntime, "byName">;
    const sealedAt = (
      type: string,
      marks: PersonalMarks | null,
      sealedThrough: number | null,
      begins = false,
      aggregateType = "conversation",
    ): StoredEventTypeMarks => ({
      ...stored(type, marks, aggregateType),
      sealedThrough,
      begins,
    });
    const first = set(null, { body: "default" });
    const second = set(null, { body: "invoices" });
    const third = set("authorId", { body: "contact" });

    it("gives, under any of its names, every set of all of them, in the order recorded", () => {
      const marks = storedMarksOf(
        [
          sealedAt("MessageSent", first, null),
          sealedAt("MessageSent", null, null, false, "inbox"),
          sealedAt("MessagePosted", third, null),
          sealedAt("MessageWritten", second, null),
        ],
        renamed,
      );
      for (const name of ["MessageSent", "MessageWritten", "MessagePosted"]) {
        expect(marks.of("conversation", name)).toEqual([first, third, second]);
      }
      expect(marks.of("inbox", "MessageSent")).toEqual([null]);
    });

    it("names as authority the set of any name sealed through the furthest, the newest of two as far", () => {
      const authority = (...sets: StoredEventTypeMarks[]) =>
        storedMarksOf(sets, renamed).authority("conversation", "MessagePosted");
      expect(
        authority(sealedAt("MessageSent", first, 9), sealedAt("MessagePosted", second, 4)),
      ).toBe(first);
      expect(
        authority(sealedAt("MessageWritten", first, 4), sealedAt("MessagePosted", second, 4)),
      ).toBe(second);
      expect(
        authority(sealedAt("MessagePosted", second, 4), sealedAt("MessageWritten", first, 4)),
      ).toBe(first);
      expect(
        storedMarksOf([sealedAt("MessageSent", first, 9)], renamed).authority(
          "conversation",
          "MessageWritten",
        ),
      ).toBe(first);
    });

    it("begins when a set of any of its names says so, and not for another aggregate's type of a name it had", () => {
      const marks = storedMarksOf(
        [sealedAt("MessageSent", null, null, true), sealedAt("MessagePosted", first, null)],
        renamed,
      );
      expect(marks.begins("conversation", "MessagePosted")).toBe(true);
      expect(marks.begins("conversation", "MessageWritten")).toBe(true);
      expect(marks.begins("inbox", "MessageSent")).toBe(false);
    });
  });
});

describe("unsettledFields", () => {
  it("names each field the sets mark in different categories, whomever they name, with the categories in code points", () => {
    const sets = [
      set(null, { body: "invoices", phone: "default" }),
      null,
      set("authorId", { body: "default", phone: "default" }),
      set(null, { body: "contact" }),
    ];
    expect(unsettledFields({ sets, authority: null })).toEqual([
      { field: "body", categories: ["contact", "default", "invoices"] },
    ]);
    expect(unsettledFields({ sets: [], authority: null })).toEqual([]);
  });

  it("leaves out a field the set a walk sealed under last marks, whatever person field the other sets name", () => {
    const first = set(null, { body: "default", phone: "default" });
    const second = set(null, { body: "invoices", phone: "invoices" });
    expect(unsettledFields({ sets: [first, second], authority: first })).toEqual([]);
    const narrower = set(null, { body: "invoices" });
    expect(unsettledFields({ sets: [first, second, narrower], authority: narrower })).toEqual([
      { field: "phone", categories: ["default", "invoices"] },
    ]);
    const elsewhere = set("authorId", { body: "contact" });
    expect(unsettledFields({ sets: [first, elsewhere], authority: first })).toEqual([]);
    expect(unsettledFields({ sets: [first, elsewhere], authority: elsewhere })).toEqual([]);
  });

  it("leaves out a field no set may have written in the clear: one each set marks, or says it holds no such field, whatever a walk sealed", () => {
    const asDefault = set(null, { body: "default" });
    const asInvoice = set(null, { body: "invoices" });
    const holding = (holds: readonly string[]) => ({ ...set(null, { phone: "default" }), holds });
    expect(unsettledFields({ sets: [asDefault, asInvoice], authority: null })).toEqual([]);
    expect(
      unsettledFields({ sets: [asDefault, asInvoice, holding(["phone"])], authority: null }),
    ).toEqual([]);
    const narrower = holding(["phone", "topic"]);
    expect(
      unsettledFields({ sets: [asDefault, narrower, asInvoice], authority: narrower }),
    ).toEqual([]);
  });

  it("names one a set holds without marking it, one that predates sets saying what they hold, or one that marks nothing may have written in the clear", () => {
    const asDefault = set(null, { body: "default" });
    const asInvoice = set(null, { body: "invoices" });
    const unsettled = [{ field: "body", categories: ["default", "invoices"] }];
    const phone = set(null, { phone: "default" });
    expect(
      unsettledFields({
        sets: [asDefault, asInvoice, { ...phone, holds: ["body", "phone"] }],
        authority: null,
      }),
    ).toEqual(unsettled);
    expect(unsettledFields({ sets: [asDefault, asInvoice, phone], authority: null })).toEqual(
      unsettled,
    );
    expect(unsettledFields({ sets: [asDefault, null, asInvoice], authority: null })).toEqual(
      unsettled,
    );
  });
});

describe("marksAgree", () => {
  it("agrees on a type while its sets, in the order recorded, and the set a walk sealed under last are the same, whatever another type holds", () => {
    const first = set(null, { body: "default" });
    const second = set("authorId", { body: "invoices" });
    const sealedAt = (
      marks: PersonalMarks | null,
      sealedThrough: number | null,
      type = "MessagePosted",
    ) => ({
      ...stored(type, marks),
      sealedThrough,
      begins: false,
    });
    const agree = (read: readonly StoredEventTypeMarks[], now: readonly StoredEventTypeMarks[]) =>
      marksAgree({
        read: storedMarksOf(read, NO_LINEAGE),
        now: storedMarksOf(now, NO_LINEAGE),
        aggregateType: "conversation",
        type: "MessagePosted",
      });
    const recorded = [sealedAt(first, null), sealedAt(second, 4)];
    expect(agree(recorded, [sealedAt(first, null), sealedAt(second, 9)])).toBe(true);
    expect(agree(recorded, [...recorded, sealedAt(null, null, "Other")])).toBe(true);
    expect(agree(recorded, [sealedAt(first, null)])).toBe(false);
    expect(agree(recorded, [...recorded, sealedAt(null, null)])).toBe(false);
    expect(agree(recorded, [sealedAt(second, 4), sealedAt(first, null)])).toBe(false);
    expect(agree(recorded, [sealedAt(first, 9), sealedAt(second, 4)])).toBe(false);
    expect(agree(recorded, [sealedAt(first, null), sealedAt(second, null)])).toBe(false);
  });
});

describe("canonicalMarks", () => {
  it("names whom the marks name and each field in order, one of the default category bare, as before categories existed", () => {
    expect(
      canonicalMarks(set("authorId", { phone: "invoices", body: DEFAULT_PERSONAL_CATEGORY })),
    ).toEqual(["authorId", ["body", ["phone", "invoices"]]]);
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
  it("lists every event type of every aggregate, one that marks nothing too, its fields sorted with their categories, the fields its schema holds, outside the fingerprint, and whether its module exports begin", () => {
    const aggregates = {
      byName: {
        conversation: {
          name: "conversation",
          eventsByType: {
            MessagePosted: {
              type: "MessagePosted",
              begin: null,
              schema: z.object({
                sentAt: z.string(),
                phone: z.string(),
                authorId: z.string(),
                Body: z.string(),
                body: z.string(),
              }),
              personal: {
                person: "authorId",
                fields: ["phone", "body"],
                categories: { phone: "invoices" },
              },
            },
            ConversationOpened: {
              type: "ConversationOpened",
              begin: () => ({}),
              personal: null,
            },
          },
        },
        inbox: { name: "inbox", eventsByType: {} },
      },
    } as unknown as AggregatesRuntime;
    expect(currentMarkSets(aggregates, { all: [] })).toEqual([
      {
        aggregateType: "conversation",
        type: "MessagePosted",
        fingerprint: marksSetFingerprint(set("authorId", { body: "default", phone: "invoices" })),
        marks: {
          person: "authorId",
          fields: ["body", "phone"],
          categories: { body: DEFAULT_PERSONAL_CATEGORY, phone: "invoices" },
          holds: ["Body", "authorId", "body", "phone", "sentAt"],
        },
        begins: false,
      },
      {
        aggregateType: "conversation",
        type: "ConversationOpened",
        fingerprint: marksSetFingerprint(null),
        marks: null,
        begins: true,
      },
    ]);
  });

  it("records the marks of the state a process's lifecycle events carry, under each of their types", () => {
    const contact = { person: null, fields: ["email"], categories: {} };
    const sets = currentMarkSets(
      { byName: {} } as unknown as AggregatesRuntime,
      {
        all: [
          {
            name: "customer.onboarding",
            personal: contact,
            stateSchema: z.object({ email: z.string(), step: z.string() }),
          },
        ],
      } as never,
    );
    expect(sets.map(({ aggregateType, type }) => [aggregateType, type])).toEqual(
      PROCESS_STATE_EVENTS.map((type) => ["process:customer.onboarding", type]),
    );
    expect(sets[0]).toMatchObject({
      begins: false,
      marks: { person: null, fields: ["email"], holds: ["email", "step"] },
    });
  });
});

describe("retiredMarksOf", () => {
  it("marks nothing of a type no set marked anything of", () => {
    expect(retiredMarksOf({ sets: [], authority: null, event: event({ body: "hi" }) })).toEqual({
      marks: null,
      elsewhere: [],
    });
    expect(
      retiredMarksOf({ sets: [null, null], authority: null, event: event({ body: "hi" }) }),
    ).toEqual({
      marks: null,
      elsewhere: [],
    });
  });

  it("marks every field the sets give one category in it, and leaves in the clear one they give different categories, whatever order instances started in", () => {
    const sets = [
      set(null, { body: "default" }),
      null,
      set(null, { body: "invoices", phone: "invoices" }),
      set(null, { topic: "default" }),
    ];
    const posted = event({ body: "hi", topic: "lunch" });
    expect(retiredMarksOf({ sets, authority: null, event: posted })).toEqual({
      marks: {
        person: null,
        fields: ["topic", "phone"],
        categories: { topic: "default", phone: "invoices" },
      },
      elsewhere: ["body"],
    });
    expect(
      retiredMarksOf({ sets, authority: null, event: event({ body: sealed("c-1") }) }).elsewhere,
    ).toEqual([]);
  });

  it("takes a field's category from the set a walk last sealed every value under, not the newest recorded, so marks that went A, B and back to A seal as A", () => {
    const a = set(null, { body: "default", phone: "invoices" });
    const b = set(null, { body: "invoices" });
    const posted = event({ body: "hi", phone: "555" });
    expect(retiredMarksOf({ sets: [a, b], authority: a, event: posted })).toEqual({
      marks: a,
      elsewhere: [],
    });
    expect(retiredMarksOf({ sets: [a, b], authority: b, event: posted })).toEqual({
      marks: {
        person: null,
        fields: ["body", "phone"],
        categories: { body: "invoices", phone: "invoices" },
      },
      elsewhere: [],
    });
    // One that marks nothing settles no field.
    expect(retiredMarksOf({ sets: [a, b, null], authority: null, event: posted })).toEqual({
      marks: { person: null, fields: ["phone"], categories: { phone: "invoices" } },
      elsewhere: ["body"],
    });
  });

  it("leaves in the clear a field the set a walk sealed under last marks for another person than the event names, whatever its own sets give", () => {
    const own = set("authorId", { body: "default", phone: "default" });
    const other = set(null, { body: "invoices" });
    const again = set("authorId", { body: "default" });
    const posted = event({ authorId: "ana", body: "hi", phone: "555" }, "ana");
    expect(retiredMarksOf({ sets: [own, other, again], authority: other, event: posted })).toEqual({
      marks: { person: "authorId", fields: ["phone"], categories: { phone: "default" } },
      elsewhere: ["body"],
    });
    expect(retiredMarksOf({ sets: [own, other, again], authority: own, event: posted })).toEqual({
      marks: {
        person: "authorId",
        fields: ["body", "phone"],
        categories: { body: "default", phone: "default" },
      },
      elsewhere: [],
    });
  });

  it("names, for an event stored naming nobody, the person the set a walk sealed under last names, before the newest set's", () => {
    const other = set(null, { body: "invoices" });
    const own = set("authorId", { body: "default" });
    const posted = event({ authorId: "ana", body: "hi" });
    expect(retiredMarksOf({ sets: [other, own], authority: other, event: posted })).toEqual({
      marks: { person: null, fields: ["body"], categories: { body: "invoices" } },
      elsewhere: [],
    });
    expect(retiredMarksOf({ sets: [other, own], authority: null, event: posted })).toEqual({
      marks: { person: "authorId", fields: ["body"], categories: { body: "default" } },
      elsewhere: [],
    });
    // It names nobody in this event: the newest set that names somebody decides.
    const absent = set("reviewerId", { body: "contact" });
    expect(retiredMarksOf({ sets: [own, absent], authority: absent, event: posted })).toEqual({
      marks: { person: "authorId", fields: [], categories: {} },
      elsewhere: ["body"],
    });
  });

  it("keeps the person the event names, and tells apart the fields a set marks for somebody else that hold a value in the clear", () => {
    const sets = [
      set(null, { motto: "default" }),
      set("authorId", { body: "default", phone: "invoices" }),
    ];
    const payload = { authorId: "ana", body: "hi", phone: sealed("ana"), motto: "carpe diem" };
    expect(retiredMarksOf({ sets, authority: null, event: event(payload, "ana") })).toEqual({
      marks: {
        person: "authorId",
        fields: ["body", "phone"],
        categories: { body: "default", phone: "invoices" },
      },
      elsewhere: ["motto"],
    });
    const sealedMotto = { ...payload, motto: sealed("c-1") };
    expect(
      retiredMarksOf({ sets, authority: null, event: event(sealedMotto, "ana") }).elsewhere,
    ).toEqual([]);
    for (const noMotto of [
      { authorId: "ana", body: "hi", motto: null },
      { authorId: "ana", body: "hi" },
    ]) {
      expect(
        retiredMarksOf({ sets, authority: null, event: event(noMotto, "ana") }).elsewhere,
      ).toEqual([]);
    }
  });

  it("names, for an event stored naming nobody, the person of the newest set that names somebody", () => {
    const sets = [set(null, { motto: "default" }), set("authorId", { body: "default" })];
    expect(
      retiredMarksOf({ sets, authority: null, event: event({ body: "hi", motto: "carpe" }) }),
    ).toEqual({
      marks: { person: null, fields: ["motto"], categories: { motto: "default" } },
      elsewhere: ["body"],
    });
    expect(
      retiredMarksOf({
        sets,
        authority: null,
        event: event({ authorId: "bo", body: "hi", motto: "carpe" }),
      }),
    ).toEqual({
      marks: { person: "authorId", fields: ["body"], categories: { body: "default" } },
      elsewhere: ["motto"],
    });
  });

  it("marks, of an event that names nobody whom no set names either, what every set settles, leaving in the clear what they give different categories", () => {
    const sets = [
      set("authorId", { body: "default", phone: "invoices" }),
      set("authorId", { body: "invoices", phone: "invoices" }),
    ];
    const settledPhone = {
      person: "authorId",
      fields: ["phone"],
      categories: { phone: "invoices" },
    };
    expect(
      retiredMarksOf({ sets, authority: null, event: event({ body: "hi", phone: "555" }) }),
    ).toEqual({ marks: settledPhone, elsewhere: ["body"] });
    expect(retiredMarksOf({ sets, authority: null, event: event({ phone: "555" }) })).toEqual({
      marks: settledPhone,
      elsewhere: [],
    });
  });

  it("marks nothing of an event whose person no set names, leaving every clear field it marks elsewhere", () => {
    const sets = [set("authorId", { body: "default" })];
    expect(
      retiredMarksOf({
        sets,
        authority: null,
        event: event({ authorId: "bo", body: "hi" }, "ana"),
      }),
    ).toEqual({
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
        retiredProcesses: new Set(),
        eventsByType: { ParticipantJoined: { personal: current } },
      },
    },
    storedMarks: storedMarksOf(
      [stored("MessagePosted", set(null, { body: "invoices" }))],
      NO_LINEAGE,
    ),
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

describe("categoriesTodayOf", () => {
  const current = set(null, { body: "invoices" });
  const aggregates = {
    byName: {
      conversation: {
        retired: new Set(["MessagePosted"]),
        retiredProcesses: new Set(),
        eventsByType: { ParticipantJoined: { personal: current } },
      },
    },
    storedMarks: storedMarksOf(
      [
        stored("ParticipantJoined", set(null, { body: "contact", phone: "contact" })),
        stored("ParticipantJoined", null),
        stored("MessagePosted", set(null, { body: "contact", title: "news" })),
        stored("MessagePosted", set(null, { text: "cards", title: "news" })),
      ],
      NO_LINEAGE,
    ),
  } as unknown as AggregatesRuntime;
  const of = (type: string) =>
    categoriesTodayOf({
      aggregates,
      event: { ...event({}), type },
      marks: type === "ParticipantJoined" ? current : null,
    });

  it("is where the code marks a field, and where any recorded set did for one it marks no more", () => {
    const joined = of("ParticipantJoined");
    expect(["body", "phone", "other"].map(joined)).toEqual([["invoices"], ["contact"], []]);
  });

  it("counts a retired type's field as every one no set marks beside it, whose former name it may be", () => {
    const posted = of("MessagePosted");
    expect(["body", "title"].map(posted)).toEqual([["contact", "cards"], ["news"]]);
  });
});
