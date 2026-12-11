import type {
  ClassifiesColumns,
  ClassifiesPayload,
  ClassifiesState,
  CommandPayloadArgs,
  EventPayloadArgs,
  FieldsArgs,
  HoldsText,
  MarksPersonalData,
  NotPersonalSchema,
  PersonalPayloadFieldsOf,
  ProcessStateArgs,
} from "@bounda-dev/core";
import { describe, expectTypeOf, it } from "vitest";
import type { ZodObject, ZodType } from "zod";

describe("HoldsText", () => {
  it("finds free text wherever it can be", () => {
    expectTypeOf<HoldsText<string>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<`order-${string}`>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<string & { readonly brand: "Sku" }>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<unknown>>().toEqualTypeOf<true>();
    // biome-ignore lint/suspicious/noExplicitAny: placeholder
    expectTypeOf<HoldsText<any>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<number | string>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<readonly string[]>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<[number, string]>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<{ readonly a: { readonly b?: string } }>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<Record<string, number>>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<ReadonlyMap<number, string>>>().toEqualTypeOf<true>();
    expectTypeOf<HoldsText<ReadonlySet<string>>>().toEqualTypeOf<true>();
  });

  it("finds none in literals, numbers, booleans and dates", () => {
    expectTypeOf<HoldsText<"placed" | "paid">>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<number | boolean | null | undefined | Date>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<readonly number[]>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<Record<"a" | "b", number>>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<{ readonly total: number; readonly at: Date }>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<Record<number, boolean>>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<() => string>>().toEqualTypeOf<false>();
    expectTypeOf<HoldsText<never>>().toEqualTypeOf<false>();
  });
});

describe("ClassifiesPayload", () => {
  it("passes a payload whose every field that can hold text is marked", () => {
    const module = {
      payload: ({ z, personal, person, notPersonal }: EventPayloadArgs) =>
        z.object({
          customerId: person(z.string()),
          email: personal(z.email()).optional(),
          sku: notPersonal(z.string()).default("x"),
          lines: notPersonal(z.array(z.object({ sku: z.string() }))),
          quantity: z.int(),
          status: z.enum(["placed", "paid"]),
          at: z.date(),
          paid: z.boolean(),
        }),
    };
    expectTypeOf<ClassifiesPayload<"order.OrderPlaced", typeof module>>().toEqualTypeOf<true>();
    expectTypeOf<
      ClassifiesPayload<"order.Ping", { readonly evolve: () => void }>
    >().toEqualTypeOf<true>();
  });

  it("names each field that can hold text and is not marked", () => {
    const module = {
      payload: ({ z }: CommandPayloadArgs) =>
        z.object({
          note: z.string(),
          tags: z.array(z.string()).optional(),
          meta: z.record(z.string(), z.number()),
          code: z.templateLiteral(["A-", z.number()]),
          total: z.number(),
          length: z.string().transform((value) => value.length),
          label: z.number().transform(String),
        }),
    };
    expectTypeOf<ClassifiesPayload<"order.placeOrder", typeof module>>().toEqualTypeOf<
      | "order.placeOrder: field note can hold text; mark it personal(), person() or notPersonal()"
      | "order.placeOrder: field tags can hold text; mark it personal(), person() or notPersonal()"
      | "order.placeOrder: field meta can hold text; mark it personal(), person() or notPersonal()"
      | "order.placeOrder: field code can hold text; mark it personal(), person() or notPersonal()"
      | "order.placeOrder: field length can hold text; mark it personal(), person() or notPersonal()"
      | "order.placeOrder: field label can hold text; mark it personal(), person() or notPersonal()"
    >();
  });

  it("refuses text no mark reaches", () => {
    const loose = { payload: ({ z }: EventPayloadArgs) => z.looseObject({ id: z.number() }) };
    const catchall = {
      payload: ({ z }: EventPayloadArgs) => z.object({ id: z.number() }).catchall(z.number()),
    };
    const flat = { payload: ({ z }: EventPayloadArgs) => z.string() };
    const numbers = { payload: ({ z }: EventPayloadArgs) => z.array(z.number()) };
    expectTypeOf<
      ClassifiesPayload<"a.Loose", typeof loose>
    >().toEqualTypeOf<"a.Loose keeps keys it does not declare, which no mark reaches; use z.object or z.strictObject">();
    expectTypeOf<
      ClassifiesPayload<"a.Catchall", typeof catchall>
    >().toEqualTypeOf<"a.Catchall keeps keys it does not declare, which no mark reaches; use z.object or z.strictObject">();
    expectTypeOf<
      ClassifiesPayload<"a.Flat", typeof flat>
    >().toEqualTypeOf<"a.Flat is not an object, so no mark reaches the text it holds; make it z.object({ ... })">();
    expectTypeOf<ClassifiesPayload<"a.Numbers", typeof numbers>>().toEqualTypeOf<true>();
  });
});

describe("ClassifiesState", () => {
  it("needs no mark on a moment, and one on any other field that can hold text", () => {
    const module = {
      state: ({ z, deadline, instant, notPersonal, personal }: ProcessStateArgs) =>
        z.object({
          reminder: deadline(),
          seenAt: instant().optional(),
          bornAt: personal(instant()),
          step: notPersonal(z.string()).nullable().default(null),
          note: z.string().nullable().default(null),
        }),
    };
    expectTypeOf<
      ClassifiesState<"order.lifecycle", typeof module>
    >().toEqualTypeOf<"order.lifecycle: field note can hold text; mark it personal(), person() or notPersonal()">();
  });
});

declare const stateArgs: ProcessStateArgs;
declare const eventArgs: EventPayloadArgs;
declare const commandArgs: CommandPayloadArgs;

interface StateModule<Schema> {
  readonly state: () => Schema;
}

interface PayloadModule<Schema> {
  readonly payload: () => Schema;
}

type Unread<Name extends string> =
  `${Name} is not a z.object, so no mark in it is read; make it a z.object({ ... }) that nothing wraps, and mark its fields`;

type UnreadField<
  Name extends string,
  Field extends string,
> = `${Name}: field ${Field} has a mark inside it, which is never read; keep one mark, around the whole field`;

describe("a schema whose root is not a z.object", () => {
  it("is refused once it holds a mark, which no wrapper lets the runtime read, in a process's state", () => {
    const { z, personal } = stateArgs;
    const born = z.object({ born: personal(z.number()).nullable().default(null) });
    const roots = {
      readonly: born.readonly(),
      default: born.default({ born: null }),
      prefault: born.prefault({}),
      optional: born.optional(),
      nullable: born.nullable(),
      catch: born.catch({ born: null }),
      transform: born.transform((value) => value),
      preprocess: z.preprocess((value) => value, born),
      lazy: z.lazy(() => born),
      union: z.union([born, z.object({ at: z.number() })]),
      discriminatedUnion: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("born"), born: personal(z.number()) }),
        z.object({ kind: z.literal("unknown") }),
      ]),
      intersection: born.and(z.object({ at: z.number() })),
    };
    expectTypeOf<{
      [Key in keyof typeof roots]: ClassifiesState<"o.p", StateModule<(typeof roots)[Key]>>;
    }>().toEqualTypeOf<{ [Key in keyof typeof roots]: Unread<"o.p"> }>();
  });

  it("is refused once it holds a mark in an event's payload or a command's", () => {
    const event = {
      payload: ({ z, personal }: EventPayloadArgs) =>
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("born"), born: personal(z.number()) }),
          z.object({ kind: z.literal("unknown") }),
        ]),
    };
    const command = {
      payload: ({ z, personal, person }: CommandPayloadArgs) =>
        z
          .object({ orderId: z.enum(["o-1"]), born: personal(z.number()), by: person(z.int()) })
          .readonly(),
    };
    expectTypeOf<ClassifiesPayload<"o.Born", typeof event>>().toEqualTypeOf<Unread<"o.Born">>();
    expectTypeOf<ClassifiesPayload<"o.note", typeof command>>().toEqualTypeOf<Unread<"o.note">>();
  });

  it("passes without marks or text, and is refused for its text without marks", () => {
    const { z } = eventArgs;
    const paid = z.object({ total: z.number(), at: z.date() }).readonly();
    expectTypeOf<ClassifiesPayload<"o.Paid", PayloadModule<typeof paid>>>().toEqualTypeOf<true>();
    const kept = z.object({ total: z.number() }).catchall(z.number()).readonly();
    expectTypeOf<
      ClassifiesPayload<"o.Kept", PayloadModule<typeof kept>>
    >().toEqualTypeOf<"o.Kept is not an object, so no mark reaches the text it holds; make it z.object({ ... })">();
  });

  it("is read as an object, its marks with it, when it is one: strict, refined, branded, described, partial or extended", () => {
    const { z, personal } = commandArgs;
    const born = z.object({ born: personal(z.number()) });
    const roots = {
      strictObject: z.strictObject({ born: personal(z.number()) }),
      strict: born.strict(),
      refine: born.refine(() => true),
      brand: born.brand<"Born">(),
      describe: born.describe("born"),
      partial: born.partial(),
      extend: born.extend({ at: z.number() }),
    };
    expectTypeOf<{
      [Key in keyof typeof roots]: ClassifiesPayload<"o.born", PayloadModule<(typeof roots)[Key]>>;
    }>().toEqualTypeOf<{ [Key in keyof typeof roots]: true }>();
  });
});

describe("a field whose mark is not the first its wrappers reach", () => {
  it("is refused, alone, whatever hides the mark", () => {
    const { z, personal, person } = stateArgs;
    const module = {
      state: () =>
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
        }),
    };
    expectTypeOf<ClassifiesState<"o.p", typeof module>>().toEqualTypeOf<
      UnreadField<
        "o.p",
        | "preprocessed"
        | "either"
        | "later"
        | "both"
        | "piped"
        | "nested"
        | "listed"
        | "whose"
        | "twice"
        | "note"
      >
    >();
  });

  it("passes when the mark is the first its wrappers reach", () => {
    const { z, personal, person, notPersonal } = eventArgs;
    const module = {
      payload: () =>
        z.object({
          born: personal(z.number()).nullable().default(null),
          at: personal(z.number()).transform(String),
          code: personal(z.number()).pipe(z.number()),
          whose: person(z.number()).optional(),
          kept: notPersonal(z.array(z.number())),
        }),
    };
    expectTypeOf<ClassifiesPayload<"o.Born", typeof module>>().toEqualTypeOf<true>();
  });
});

type Field<Schema extends ZodType> = PayloadModule<ZodObject<{ readonly field: Schema }>>;

// What the types read of a field: whether it is sealed, whether it marks personal data, and
// whether the text it holds is classified.
type Read<Schema> = Schema extends ZodType
  ? readonly [
      PersonalPayloadFieldsOf<Field<Schema>>,
      MarksPersonalData<Field<Schema>>,
      ClassifiesPayload<"o.F", Field<Schema>>,
    ]
  : never;

type Branded<Schema> = Schema extends NotPersonalSchema<ZodType> ? true : false;

type Unclassified = "o.F: field field can hold text; mark it personal(), person() or notPersonal()";

// The same table as `src/modules/personal.test.ts`: what the type says of a mark after each method
// of zod is what the runtime reads of it.
describe("a mark through zod's methods", () => {
  const { z, personal, person, notPersonal } = eventArgs;
  const kept = <Schema extends ZodType>(schema: Schema) => ({
    describe: schema.describe("a field"),
    meta: schema.meta({ title: "a field" }),
    refine: schema.refine(() => true),
    refinePredicate: schema.refine((value: unknown): value is string => typeof value === "string"),
    superRefine: schema.superRefine(() => undefined),
    check: schema.check(() => undefined),
    with: schema.with(() => undefined),
    overwrite: schema.overwrite((value) => value),
    clone: schema.clone(),
    brand: schema.brand<"Field">(),
    oneAfterAnother: schema
      .describe("a")
      .refine(() => true)
      .meta({ title: "a" }),
    optional: schema.optional(),
    exactOptional: schema.exactOptional(),
    nullable: schema.nullable(),
    nullish: schema.nullish(),
    nonoptional: schema.nonoptional(),
    readonly: schema.readonly(),
    transform: schema.transform((value) => value),
    describeAfterOptional: schema.optional().describe("a field"),
  });
  const hidden = <Schema extends ZodType>(schema: Schema) => ({
    array: schema.array(),
    or: schema.or(z.null()),
    and: schema.and(z.string()),
  });

  it("is read on what each method typed to return `this` returns, and through what wraps it", () => {
    const personals = {
      ...kept(personal(z.string())),
      register: personal(z.string()).register(z.registry<{ title: string }>(), { title: "a" }),
      default: personal(z.string()).default("a"),
      prefault: personal(z.string()).prefault("a"),
      catch: personal(z.string()).catch("a"),
      pipe: personal(z.string()).pipe(z.string().nullable()),
    };
    const persons = {
      ...kept(person(z.string())),
      register: person(z.string()).register(z.registry<{ title: string }>(), { title: "a" }),
      default: person(z.string()).default("a"),
      prefault: person(z.string()).prefault("a"),
      catch: person(z.string()).catch("a"),
      pipe: person(z.string()).pipe(z.string()),
    };
    const notPersonals = {
      ...kept(notPersonal(z.string())),
      register: notPersonal(z.string()).register(z.registry<{ title: string }>(), { title: "a" }),
      default: notPersonal(z.string()).default("a"),
      prefault: notPersonal(z.string()).prefault("a"),
      catch: notPersonal(z.string()).catch("a"),
      pipe: notPersonal(z.string()).pipe(z.string()),
    };
    expectTypeOf<{
      [Key in keyof typeof personals]: Read<(typeof personals)[Key]>;
    }>().toEqualTypeOf<{
      [Key in keyof typeof personals]: readonly ["field", true, true];
    }>();
    expectTypeOf<{ [Key in keyof typeof persons]: Read<(typeof persons)[Key]> }>().toEqualTypeOf<{
      [Key in keyof typeof persons]: readonly [never, true, true];
    }>();
    expectTypeOf<{
      [Key in keyof typeof notPersonals]: Read<(typeof notPersonals)[Key]>;
    }>().toEqualTypeOf<{ [Key in keyof typeof notPersonals]: readonly [never, false, true] }>();
  });

  it("is never read where a method hides it", () => {
    const personals = hidden(personal(z.string()));
    const persons = hidden(person(z.string()));
    const notPersonals = hidden(notPersonal(z.string()));
    expectTypeOf<{
      [Key in keyof typeof personals]: ClassifiesPayload<"o.F", Field<(typeof personals)[Key]>>;
    }>().toEqualTypeOf<{ [Key in keyof typeof personals]: UnreadField<"o.F", "field"> }>();
    expectTypeOf<{
      [Key in keyof typeof persons]: ClassifiesPayload<"o.F", Field<(typeof persons)[Key]>>;
    }>().toEqualTypeOf<{ [Key in keyof typeof persons]: UnreadField<"o.F", "field"> }>();
    expectTypeOf<{
      [Key in keyof typeof notPersonals]: ClassifiesPayload<
        "o.F",
        Field<(typeof notPersonals)[Key]>
      >;
    }>().toEqualTypeOf<{ [Key in keyof typeof notPersonals]: Unclassified }>();
  });

  it("is read on a string, a number, an array, a date, a set or a map after the checks on it", () => {
    const strings = {
      min: notPersonal(z.string()).min(1),
      max: notPersonal(z.string()).max(9),
      regex: notPersonal(z.string()).regex(/a/),
      email: notPersonal(z.string()).email(),
      uuid: notPersonal(z.string()).uuid(),
      datetime: notPersonal(z.string()).datetime(),
      trim: notPersonal(z.string()).trim(),
      toLowerCase: notPersonal(z.string()).toLowerCase(),
    };
    expectTypeOf<{ [Key in keyof typeof strings]: Read<(typeof strings)[Key]> }>().toEqualTypeOf<{
      [Key in keyof typeof strings]: readonly [never, false, true];
    }>();
    const others = {
      number: notPersonal(z.number()).int().positive().multipleOf(2),
      bigint: notPersonal(z.bigint()).min(1n),
      array: notPersonal(z.array(z.number())).nonempty().max(3),
      date: notPersonal(z.date()).min(new Date(0)),
      set: notPersonal(z.set(z.number())).size(2),
      map: notPersonal(z.map(z.number(), z.number())).min(1),
    };
    expectTypeOf<{ [Key in keyof typeof others]: Branded<(typeof others)[Key]> }>().toEqualTypeOf<{
      [Key in keyof typeof others]: true;
    }>();
  });

  it("is dropped by each method typed to return another schema", () => {
    const object = notPersonal(z.object({ a: z.string(), b: z.number().optional() }));
    const dropped = {
      extend: object.extend({ c: z.number() }),
      safeExtend: object.safeExtend({ c: z.number() }),
      merge: object.merge(z.object({ c: z.number() })),
      pick: object.pick({ a: true }),
      omit: object.omit({ b: true }),
      partial: object.partial(),
      required: object.required(),
      strict: object.strict(),
      strip: object.strip(),
      loose: object.loose(),
      catchall: object.catchall(z.number()),
      keyof: object.keyof(),
      extract: notPersonal(z.enum(["a", "b"])).extract(["a"]),
      exclude: notPersonal(z.enum(["a", "b"])).exclude(["a"]),
      rest: notPersonal(z.tuple([z.string()])).rest(z.string()),
    };
    expectTypeOf<{
      [Key in keyof typeof dropped]: Branded<(typeof dropped)[Key]>;
    }>().toEqualTypeOf<{
      [Key in keyof typeof dropped]: false;
    }>();
    expectTypeOf<Branded<typeof object>>().toEqualTypeOf<true>();
  });

  it("leaves the schemas personal and person return without object methods to drop it with", () => {
    expectTypeOf(personal(z.object({ a: z.string() }))).not.toHaveProperty("extend");
    expectTypeOf(person(z.object({ a: z.string() }))).not.toHaveProperty("pick");
  });
});

describe("ClassifiesColumns", () => {
  it("names each string column, and json column that can hold text, left unmarked", () => {
    const view = {
      fields: ({ f }: FieldsArgs) => ({
        id: f.string().primaryKey().notPersonal(),
        customerId: f.string().person(),
        email: f.string().personal().index(),
        status: f.string().optional(),
        tags: f.json<string[]>(),
        totals: f.json<number[]>(),
        checked: f.json<readonly string[]>().notPersonal(),
        total: f.number(),
        at: f.date(),
      }),
    };
    expectTypeOf<ClassifiesColumns<"orders", typeof view>>().toEqualTypeOf<
      | "Read model orders: column status can hold text; mark it .personal(), .person() or .notPersonal()"
      | "Read model orders: column tags can hold text; mark it .personal(), .person() or .notPersonal()"
    >();
    const classified = {
      fields: ({ f }: FieldsArgs) => ({ id: f.string().primaryKey().notPersonal() }),
    };
    expectTypeOf<ClassifiesColumns<"orders", typeof classified>>().toEqualTypeOf<true>();
  });
});
