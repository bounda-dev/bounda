import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import { notPersonal, person, personal } from "../../modules/personal.ts";
import type { ProcessStateArgs } from "../../modules/process.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder as f } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { processStateArgs } from "../process/deadlines.ts";
import { checkClassification, classifySchema, classifyView, holdsText } from "./classification.ts";

const HEADER =
  "Every field that can hold text is marked personal, person or notPersonal, and every mark is where it is read:";

describe("holdsText", () => {
  it.each([
    ["a string", z.string()],
    ["a string of a format", z.email()],
    ["a template literal", z.templateLiteral(["order-", z.string()])],
    ["unknown", z.unknown()],
    ["any", z.any()],
    ["JSON", z.json()],
    ["an optional string", z.string().optional()],
    ["a string with a default", z.string().default("x")],
    ["a string in an array", z.array(z.string())],
    ["a string in a nested object", z.object({ inner: z.object({ note: z.string() }) })],
    ["a string next to a number", z.object({ total: z.number(), note: z.string() })],
    ["a string in a tuple", z.tuple([z.number(), z.string()])],
    ["a string as the rest of a tuple", z.tuple([z.number()], z.string())],
    ["a string in a union", z.union([z.number(), z.string()])],
    ["the string keys of a record", z.record(z.string(), z.number())],
    ["the string values of a record", z.record(z.enum(["a"]), z.string())],
    ["a string in a map", z.map(z.number(), z.string())],
    ["a string in a set", z.set(z.string())],
    ["a string on one side of an intersection", z.intersection(z.object({}), z.string())],
    ["a string a transform reads", z.string().transform((value) => value.length)],
    ["a string piped into another", z.string().pipe(z.email())],
    ["an object that keeps keys it does not declare", z.looseObject({ id: z.number() })],
    ["the keys an object does not declare, whatever they hold", z.object({}).catchall(z.number())],
    [
      "the keys a wrapped object does not declare",
      z.object({ n: z.number() }).catchall(z.boolean()).readonly(),
    ],
    [
      "the keys a lazy object does not declare",
      z.lazy(() => z.object({}).catchall(z.custom<number>())),
    ],
    ["the keys a nested object does not declare", z.object({ extra: z.looseObject({}) })],
    ["a string through a lazy schema", z.lazy(() => z.string())],
  ])("finds text in %s", (_, schema) => {
    expect(holdsText(schema)).toBe(true);
  });

  it.each([
    ["a number", z.number()],
    ["a boolean", z.boolean()],
    ["a date", z.date()],
    ["a literal", z.literal("paid")],
    ["an enum", z.enum(["placed", "paid"])],
    ["a union of literals", z.union([z.literal("a"), z.literal("b")])],
    ["an array of numbers", z.array(z.int())],
    ["a tuple of numbers", z.tuple([z.number(), z.int()])],
    ["a tuple of numbers with a rest of booleans", z.tuple([z.number()], z.boolean())],
    ["a strict object of numbers", z.strictObject({ total: z.number() })],
    ["a record keyed by an enum", z.record(z.enum(["a", "b"]), z.number())],
    ["a moment of a process", processStateArgs.instant()],
    ["a deadline of a process", processStateArgs.deadline()],
    ["what a transform gives", z.number().transform(String)],
    ["a custom schema", z.custom<string>()],
  ])("finds none in %s", (_, schema) => {
    expect(holdsText(schema)).toBe(false);
  });

  it("ends on a schema that contains itself", () => {
    const node: z.ZodType = z.lazy(() => z.object({ children: z.array(node) }));
    expect(holdsText(node)).toBe(false);
  });
});

describe("classifySchema", () => {
  it("classifies each top-level field by its mark, a moment as one, and says which hold text", () => {
    const classified = classifySchema(
      z.object({
        customerId: person(z.string()),
        email: personal(z.email(), { category: "contact" }).optional(),
        sku: notPersonal(z.string()),
        note: z.string(),
        total: z.number(),
        at: processStateArgs.instant(),
        due: processStateArgs.deadline().optional(),
        lines: z.array(z.object({ sku: z.string() })),
      }),
    );
    expect(classified).toEqual({
      fields: [
        {
          name: "customerId",
          classification: { mark: "person" },
          holdsText: true,
          unreadMark: false,
        },
        {
          name: "email",
          classification: { mark: "personal", category: "contact", isNot: [] },
          holdsText: true,
          unreadMark: false,
        },
        {
          name: "sku",
          classification: { mark: "not-personal" },
          holdsText: true,
          unreadMark: false,
        },
        { name: "note", classification: null, holdsText: true, unreadMark: false },
        { name: "total", classification: null, holdsText: false, unreadMark: false },
        { name: "at", classification: { mark: "instant" }, holdsText: false, unreadMark: false },
        { name: "due", classification: { mark: "instant" }, holdsText: false, unreadMark: false },
        { name: "lines", classification: null, holdsText: true, unreadMark: false },
      ],
      unmarkableText: false,
      unreadMarks: false,
    });
  });

  it("reads a moment marked personal as personal", () => {
    const [field] = classifySchema(z.object({ born: personal(processStateArgs.instant()) })).fields;
    expect(field?.classification).toEqual({ mark: "personal", category: "default", isNot: [] });
  });

  it("tells text no mark reaches: a payload that is not an object, or keys it does not declare", () => {
    expect(classifySchema(z.string())).toEqual({
      fields: [],
      unmarkableText: true,
      unreadMarks: false,
    });
    expect(classifySchema(z.array(z.number()))).toEqual({
      fields: [],
      unmarkableText: false,
      unreadMarks: false,
    });
    expect(classifySchema(z.looseObject({})).unmarkableText).toBe(true);
    expect(classifySchema(z.object({}).catchall(z.number())).unmarkableText).toBe(true);
    expect(classifySchema(z.object({ id: z.number() })).unmarkableText).toBe(false);
    expect(classifySchema(z.strictObject({})).unmarkableText).toBe(false);
  });

  it("tells a mark the runtime never reads: any in a schema that is not an object", () => {
    const born = z.object({ born: personal(z.number()) });
    expect(classifySchema(born.readonly()).unreadMarks).toBe(true);
    expect(classifySchema(z.union([born, z.null()])).unreadMarks).toBe(true);
    expect(classifySchema(z.object({ at: z.number() }).readonly()).unreadMarks).toBe(false);
    expect(classifySchema(born).unreadMarks).toBe(false);
  });

  it("ends on a schema that contains itself, with a mark it never reads or without one", () => {
    const tree: z.ZodType = z.lazy(() => z.object({ children: z.array(tree) }));
    expect(classifySchema(tree).unreadMarks).toBe(false);
    const born: z.ZodType = z.lazy(() =>
      z.object({ children: z.array(born), at: personal(z.number()) }),
    );
    expect(classifySchema(born).unreadMarks).toBe(true);
  });

  it("tells a mark the runtime never reads: in a field, any but the first its wrappers reach", () => {
    const [read, hidden, nested, twice] = classifySchema(
      z.object({
        read: personal(z.number()).nullable().transform(String),
        hidden: z.number().pipe(personal(z.number())),
        nested: z.object({ born: person(z.number()) }),
        twice: personal(z.object({ id: person(z.number()) })),
      }),
    ).fields;
    expect(read).toMatchObject({ classification: { mark: "personal" }, unreadMark: false });
    expect(hidden).toMatchObject({ classification: null, unreadMark: true });
    expect(nested).toMatchObject({ classification: null, unreadMark: true });
    expect(twice).toMatchObject({ classification: { mark: "personal" }, unreadMark: true });
  });
});

describe("classifyView", () => {
  it("counts every string column as text, whatever its projections write", () => {
    expect(
      classifyView({
        id: f.string().primaryKey().notPersonal(),
        customerId: f.string().person(),
        email: f.string().personal(),
        status: f.string(),
        total: f.number(),
        lines: f.json<string[]>(),
      }),
    ).toEqual([
      { name: "id", mark: "not-personal", holdsText: true },
      { name: "customerId", mark: "person", holdsText: true },
      { name: "email", mark: "personal", holdsText: true },
      { name: "status", mark: null, holdsText: true },
      { name: "total", mark: null, holdsText: false },
      { name: "lines", mark: null, holdsText: false },
    ]);
  });
});

describe("checkClassification", () => {
  const registry = (aggregates: object, readModels: object = {}): Registry =>
    stamped({ aggregates, readModels } as unknown as Registry);
  const aggregate = (parts: object) => ({
    events: {},
    commands: {},
    policies: {},
    processes: {},
    ...parts,
  });

  it("lets an app whose every field that can hold text is marked start", () => {
    expect(() =>
      checkClassification(
        registry(
          {
            order: aggregate({
              events: {
                orderPlaced: {
                  payload: ({ z, notPersonal, person }: EventPayloadArgs) =>
                    z.object({ sku: notPersonal(z.string()), customerId: person(z.string()) }),
                },
                orderPaid: {},
              },
              commands: { cancelOrder: { module: {} } },
              processes: {
                lifecycle: {
                  module: {
                    state: ({ z, deadline }: ProcessStateArgs) =>
                      z.object({ due: deadline(), total: z.number() }),
                  },
                },
                quiet: { module: {} },
              },
            }),
          },
          {
            orders: {
              view: {
                fields: ({ f: fields }: FieldsArgs) => ({
                  id: fields.string().primaryKey().notPersonal(),
                  lines: fields.json<string[]>(),
                }),
              },
              queries: {
                getOrder: { payload: ({ z }: EventPayloadArgs) => z.object({ id: z.string() }) },
              },
            },
          },
        ),
      ),
    ).not.toThrow();
  });

  it("refuses to start while a field that can hold text is left undecided, naming each", () => {
    expect(() =>
      checkClassification(
        registry(
          {
            order: aggregate({
              events: {
                orderNoted: {
                  payload: ({ z }: EventPayloadArgs) =>
                    z.object({ note: z.string(), total: z.number() }),
                },
                orderTagged: { payload: ({ z }: EventPayloadArgs) => z.string() },
                orderFlagged: {
                  payload: ({ z }: EventPayloadArgs) => z.looseObject({ flag: z.boolean() }),
                },
              },
              commands: {
                noteOrder: {
                  module: {
                    payload: ({ z }: CommandPayloadArgs) => z.object({ orderId: z.uuid() }),
                  },
                },
              },
              processes: {
                lifecycle: {
                  module: {
                    state: ({ z }: ProcessStateArgs) =>
                      z.object({ step: z.string().nullable().default(null) }),
                  },
                },
              },
            }),
          },
          {
            orders: {
              view: {
                fields: ({ f: fields }: FieldsArgs) => ({ id: fields.string().primaryKey() }),
              },
            },
          },
        ),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          HEADER,
          "  order.OrderNoted: field note can hold text; mark it personal(), person() or notPersonal()",
          "  order.OrderTagged is not an object, so no mark reaches the text it holds; make it z.object({ ... })",
          "  order.OrderFlagged keeps keys it does not declare, which no mark reaches; use z.object or z.strictObject",
          "  order.noteOrder: field orderId can hold text; mark it personal(), person() or notPersonal()",
          "  order.lifecycle: field step can hold text; mark it personal(), person() or notPersonal()",
          "  Read model orders: column id can hold text; mark it .personal(), .person() or .notPersonal()",
        ].join("\n"),
      ),
    );
  });

  it("refuses to start while a process's state keeps keys it does not declare, however it keeps them", () => {
    const kept = (state: z.ZodObject) => ({ module: { state: () => state } });
    expect(() =>
      checkClassification(
        registry({
          order: aggregate({
            processes: {
              loose: kept(z.object({ count: z.number() }).loose()),
              passing: kept(z.object({ count: z.number() }).passthrough()),
              caught: kept(z.object({ count: z.number() }).catchall(z.number())),
            },
          }),
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          HEADER,
          ...["loose", "passing", "caught"].map(
            (key) =>
              `  order.${key} keeps keys it does not declare, which no mark reaches; use z.object or z.strictObject`,
          ),
        ].join("\n"),
      ),
    );
  });

  it("refuses to start while a wrapped state keeps keys it does not declare, whatever they hold", () => {
    const kept = (state: z.ZodType) => ({ module: { state: () => state } });
    const numbers = z.object({ count: z.number() }).catchall(z.number());
    expect(() =>
      checkClassification(
        registry({
          order: aggregate({
            processes: {
              readonly: kept(numbers.readonly()),
              defaulted: kept(z.object({}).catchall(z.boolean()).default({})),
              optional: kept(z.object({}).catchall(z.custom<number>()).optional()),
              lazy: kept(z.lazy(() => numbers)),
              nested: kept(z.object({ extra: z.object({}).catchall(z.number()) })),
            },
          }),
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          HEADER,
          ...["readonly", "defaulted", "optional", "lazy"].map(
            (key) =>
              `  order.${key} is not an object, so no mark reaches the text it holds; make it z.object({ ... })`,
          ),
          "  order.nested: field extra can hold text; mark it personal(), person() or notPersonal()",
        ].join("\n"),
      ),
    );
  });

  describe("on a mark under a root that is not a z.object", () => {
    const born = ({ z, personal }: ProcessStateArgs) =>
      z.object({ born: personal(z.number()).nullable().default(null) });
    const wrappers: readonly (readonly [string, (args: ProcessStateArgs) => z.ZodType])[] = [
      ["readonly", (args) => born(args).readonly()],
      ["default", (args) => born(args).default({ born: null })],
      ["prefault", (args) => born(args).prefault({})],
      ["optional", (args) => born(args).optional()],
      ["nullable", (args) => born(args).nullable()],
      ["catch", (args) => born(args).catch({ born: null })],
      ["transform", (args) => born(args).transform((value) => value)],
      ["preprocess", (args) => args.z.preprocess((value) => value, born(args))],
      ["lazy", (args) => args.z.lazy(() => born(args))],
      ["union", (args) => args.z.union([born(args), args.z.object({ at: args.z.number() })])],
      [
        "discriminatedUnion",
        ({ z, personal }) =>
          z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("born"), born: personal(z.number()) }),
            z.object({ kind: z.literal("unknown") }),
          ]),
      ],
      ["and", (args) => born(args).and(args.z.object({ at: args.z.number() }))],
    ];
    const unread = (name: string) =>
      `  ${name} is not a z.object, so no mark in it is read; make it a z.object({ ... }) that nothing wraps, and mark its fields`;

    it.each(wrappers)(
      "refuses to start on %s, in a process's state, an event's payload or a command's",
      (key, wrapped) => {
        expect(() =>
          checkClassification(
            registry({
              order: aggregate({
                events: { orderBorn: { payload: wrapped } },
                commands: { noteBirth: { module: { payload: wrapped } } },
                processes: { [key]: { module: { state: wrapped } } },
              }),
            }),
          ),
        ).toThrow(
          new ConfigurationError(
            [
              HEADER,
              unread("order.OrderBorn"),
              unread("order.noteBirth"),
              unread(`order.${key}`),
            ].join("\n"),
          ),
        );
      },
    );

    it("refuses to start on a person() alone, which names whose the data is", () => {
      expect(() =>
        checkClassification(
          registry({
            order: aggregate({
              commands: {
                noteBirth: {
                  module: {
                    payload: ({ z, person }: CommandPayloadArgs) =>
                      z.object({ orderId: z.enum(["o-1"]), by: person(z.int()) }).readonly(),
                  },
                },
              },
            }),
          }),
        ),
      ).toThrow(new ConfigurationError([HEADER, unread("order.noteBirth")].join("\n")));
    });

    it("starts on a root that is still a z.object, and on a wrapped one without marks or text", () => {
      const roots: readonly ((args: ProcessStateArgs) => z.ZodType)[] = [
        ({ z, personal }) => z.strictObject({ born: personal(z.number()) }),
        (args) => born(args).strict(),
        (args) => born(args).refine(() => true),
        (args) => born(args).brand<"Born">(),
        (args) => born(args).describe("born"),
        (args) => born(args).partial(),
        (args) => born(args).extend({ at: args.z.number() }),
        ({ z }) => z.object({ at: z.number() }).readonly(),
        ({ z }) => z.union([z.object({ at: z.number() }), z.null()]),
      ];
      expect(() =>
        checkClassification(
          registry({
            order: aggregate({
              processes: Object.fromEntries(
                roots.map((state, index) => [`p${index}`, { module: { state } }]),
              ),
            }),
          }),
        ),
      ).not.toThrow();
    });
  });

  it("reads a mark on the copy zod makes of a marked schema, as the types do", () => {
    const placed = (payload: (args: EventPayloadArgs) => z.ZodType) =>
      registry({ order: aggregate({ events: { orderPlaced: { payload } } }) });
    expect(() =>
      checkClassification(
        placed(({ z, personal, person, notPersonal }) =>
          z.object({
            email: personal(z.string()).describe("where the customer is written to"),
            customerId: person(z.string()).meta({ title: "customer" }),
            sku: notPersonal(z.string()).min(1),
            note: personal(z.string()).refine((value) => value !== ""),
          }),
        ),
      ),
    ).not.toThrow();
    expect(() =>
      checkClassification(
        placed(({ z, personal }) =>
          z.object({ nested: z.object({ born: personal(z.number()).describe("born") }) }),
        ),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          HEADER,
          "  order.OrderPlaced: field nested has a mark inside it, which is never read; keep one mark, around the whole field",
        ].join("\n"),
      ),
    );
  });

  it("refuses to start on a mark a field holds besides the first its wrappers reach, whatever hides it", () => {
    expect(() =>
      checkClassification(
        registry({
          order: aggregate({
            processes: {
              lifecycle: {
                module: {
                  state: ({ z, personal, person }: ProcessStateArgs) =>
                    z.object({
                      preprocessed: z.preprocess((value) => value, personal(z.number())),
                      either: z.union([personal(z.number()), z.null()]),
                      later: z.lazy(() => personal(z.number())),
                      both: z.intersection(personal(z.number()), z.number()),
                      piped: z.number().pipe(personal(z.number())),
                      nested: z.object({ born: personal(z.number()) }),
                      listed: z.array(personal(z.number())),
                      whose: z.union([person(z.number()), z.null()]),
                      twice: personal(z.object({ id: person(z.number()) })),
                      note: z.preprocess((value) => value, personal(z.string())),
                      read: personal(z.number()).nullable().default(null),
                    }),
                },
              },
            },
          }),
        }),
      ),
    ).toThrow(
      new ConfigurationError(
        [
          HEADER,
          ...[
            "preprocessed",
            "either",
            "later",
            "both",
            "piped",
            "nested",
            "listed",
            "whose",
            "twice",
            "note",
          ].map(
            (field) =>
              `  order.lifecycle: field ${field} has a mark inside it, which is never read; keep one mark, around the whole field`,
          ),
        ].join("\n"),
      ),
    );
  });
});

describe("an app whose process state wraps its marks", () => {
  it("does not start", async () => {
    await expect(
      createTestApp({
        registry: stamped({
          aggregates: {
            order: {
              events: { orderPlaced: { evolve: () => ({}) } },
              commands: {},
              policies: {},
              processes: {
                birth: {
                  module: {
                    config: ({ events }: { events: { order: { OrderPlaced: string } } }) => ({
                      startedBy: [events.order.OrderPlaced],
                    }),
                    state: ({ z, personal }: ProcessStateArgs) =>
                      z.object({ born: personal(z.number()).nullable().default(null) }).readonly(),
                  },
                  handlers: {},
                },
              },
            },
          },
          readModels: {},
        } as unknown as Registry),
      }),
    ).rejects.toThrow(
      "order.birth is not a z.object, so no mark in it is read; make it a z.object({ ... }) that nothing wraps, and mark its fields",
    );
  });
});

describe("an app with a field left undecided", () => {
  it("does not start", async () => {
    await expect(
      createTestApp({
        registry: stamped({
          aggregates: {
            order: {
              events: {
                orderNoted: {
                  payload: ({ z }: EventPayloadArgs) => z.object({ note: z.string() }),
                  evolve: () => ({}),
                },
              },
              commands: {},
              policies: {},
              processes: {},
            },
          },
          readModels: {},
        } as unknown as Registry),
      }),
    ).rejects.toThrow(
      "order.OrderNoted: field note can hold text; mark it personal(), person() or notPersonal()",
    );
  });
});
