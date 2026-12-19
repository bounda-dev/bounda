import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_PERSONAL_CATEGORY } from "../adapter/storage/personal-key-store.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import { notPersonal, person, personal, personalMarkOf } from "./personal.ts";

describe("personal and person", () => {
  it("validate as the schema they wrap and hand the value through", () => {
    const schema = z.object({
      customerId: person(z.string().min(1)),
      email: personal(z.email()),
      note: personal(z.string()).optional(),
    });
    expect(schema.parse({ customerId: "c-1", email: "ana@example.com" })).toEqual({
      customerId: "c-1",
      email: "ana@example.com",
    });
    expect(schema.safeParse({ customerId: "", email: "ana@example.com" }).success).toBe(false);
    expect(schema.safeParse({ customerId: "c-1", email: "ana" }).success).toBe(false);
  });

  it("mark the schema they return, found through any wrapper and never on the one they took", () => {
    const email = z.email();
    const marked = { mark: "personal", category: DEFAULT_PERSONAL_CATEGORY, isNot: [] };
    expect(personalMarkOf(personal(email))).toEqual(marked);
    expect(personalMarkOf(personal(email).optional().nullable())).toEqual(marked);
    expect(personalMarkOf(person(z.string()))).toEqual({ mark: "person" });
    expect(personalMarkOf(person(z.string()).default("x").readonly())).toEqual({
      mark: "person",
    });
    expect(personalMarkOf(personal(email).transform((value) => value?.toLowerCase()))).toEqual(
      marked,
    );
    expect(personalMarkOf(z.string().pipe(z.email()))).toBeNull();
    expect(personalMarkOf(email)).toBeNull();
    expect(personalMarkOf(z.object({ email: personal(email) }))).toBeNull();
  });

  it("mark a personal field with the category it is given, the default one without", () => {
    expect(personalMarkOf(personal(z.email(), { category: "profile" }).optional())).toEqual({
      mark: "personal",
      category: "profile",
      isNot: [],
    });
    expect(personalMarkOf(personal(z.email(), {}))).toEqual({
      mark: "personal",
      category: DEFAULT_PERSONAL_CATEGORY,
      isNot: [],
    });
    expect(DEFAULT_PERSONAL_CATEGORY).toBe("default");
  });

  it("keep the kinds of data a personal field was found not to hold", () => {
    const passportColor = personal(z.string(), { isNot: ["government-ids"] });
    expect(personalMarkOf(passportColor.optional())).toEqual({
      mark: "personal",
      category: DEFAULT_PERSONAL_CATEGORY,
      isNot: ["government-ids"],
    });
  });

  it("mark a field not personal on a copy, so a schema it shares stays unmarked", () => {
    const sku = z.string().min(1);
    const marked = notPersonal(sku);
    expect(personalMarkOf(marked.optional())).toEqual({ mark: "not-personal" });
    expect(personalMarkOf(sku)).toBeNull();
    expect(marked.parse("a-1")).toBe("a-1");
    expect(marked.safeParse("").success).toBe(false);
    expect(personalMarkOf(notPersonal(notPersonal(sku)))).toEqual({ mark: "not-personal" });
  });

  it("refuse a field marked both personal and not", () => {
    expect(() => notPersonal(personal(z.string()))).toThrow(
      new ConfigurationError("notPersonal() was given a schema marked personal(); keep one mark"),
    );
    expect(() => notPersonal(person(z.string()).optional())).toThrow(
      new ConfigurationError("notPersonal() was given a schema marked person(); keep one mark"),
    );
    expect(() => personal(notPersonal(z.string()))).toThrow(
      new ConfigurationError("personal() was given a schema marked notPersonal(); keep one mark"),
    );
    expect(() => person(notPersonal(z.string()))).toThrow(
      new ConfigurationError("person() was given a schema marked notPersonal(); keep one mark"),
    );
    expect(() => notPersonal(personal(z.string()).describe("an email"))).toThrow(
      new ConfigurationError("notPersonal() was given a schema marked personal(); keep one mark"),
    );
    expect(() => personal(notPersonal(z.string()).min(1))).toThrow(
      new ConfigurationError("personal() was given a schema marked notPersonal(); keep one mark"),
    );
  });
});

type Method = readonly [string, (schema: z.ZodType) => z.ZodType];

// The same table as `test-types/classification.test-d.ts`: what the runtime reads of a mark after
// each method of zod is what the type says of it.
describe("a mark through zod's methods", () => {
  const marks = [
    [
      "personal",
      () => personal(z.number(), { category: "contact" }),
      { mark: "personal", category: "contact", isNot: [] },
    ],
    ["person", () => person(z.number()), { mark: "person" }],
    ["notPersonal", () => notPersonal(z.number()), { mark: "not-personal" }],
  ] as const;

  // Typed to return `this`, so the type keeps the mark on the schema they return.
  const same: readonly Method[] = [
    [".describe()", (schema) => schema.describe("a field")],
    [".meta()", (schema) => schema.meta({ title: "a field" })],
    [".refine()", (schema) => schema.refine(() => true)],
    [
      ".refine() with a type predicate",
      (schema) => schema.refine((value): value is 1 => value === 1),
    ],
    [".superRefine()", (schema) => schema.superRefine(() => undefined)],
    [".check()", (schema) => schema.check(() => undefined)],
    [".with()", (schema) => schema.with(() => undefined)],
    [".overwrite()", (schema) => schema.overwrite((value) => value)],
    [".clone()", (schema) => schema.clone()],
    [".brand()", (schema) => schema.brand<"Field">()],
    [".register()", (schema) => schema.register(z.registry<{ title: string }>(), { title: "a" })],
    [
      ".describe(), .refine() and .meta()",
      (schema) =>
        schema
          .describe("a")
          .refine(() => true)
          .meta({ title: "a" }),
    ],
  ];

  // Typed to wrap `this`, where the type finds the mark through `innerType` or `in`.
  const wrapping: readonly Method[] = [
    [".optional()", (schema) => schema.optional()],
    [".exactOptional()", (schema) => schema.exactOptional()],
    [".nullable()", (schema) => schema.nullable()],
    [".nullish()", (schema) => schema.nullish()],
    [".nonoptional()", (schema) => schema.nonoptional()],
    [".default()", (schema) => schema.default(1)],
    [".prefault()", (schema) => schema.prefault(1)],
    [".catch()", (schema) => schema.catch(1)],
    [".readonly()", (schema) => schema.readonly()],
    [".transform()", (schema) => schema.transform((value) => value)],
    [".pipe()", (schema) => schema.pipe(z.number())],
    [".describe() after .optional()", (schema) => schema.optional().describe("a field")],
  ];

  // Typed to hold `this` where neither the type nor the runtime reads a mark.
  const hiding: readonly Method[] = [
    [".array()", (schema) => schema.array()],
    [".or()", (schema) => schema.or(z.null())],
    [".and()", (schema) => schema.and(z.number())],
  ];

  const cases = (methods: readonly Method[]) =>
    marks.flatMap(([maker, mark, read]) =>
      methods.map(([method, apply]) => [maker, method, mark, apply, read] as const),
    );

  it.each(cases([...same, ...wrapping]))("reads %s() after %s", (_, __, mark, apply, read) => {
    expect(personalMarkOf(apply(mark()))).toEqual(read);
  });

  it.each(cases(hiding))("reads no %s() after %s", (_, __, mark, apply) => {
    expect(personalMarkOf(apply(mark()))).toBeNull();
  });

  it.each<readonly [string, (schema: z.ZodString) => z.ZodString]>([
    ["min", (schema) => schema.min(1)],
    ["max", (schema) => schema.max(9)],
    ["regex", (schema) => schema.regex(/a/)],
    ["email", (schema) => schema.email()],
    ["uuid", (schema) => schema.uuid()],
    ["datetime", (schema) => schema.datetime()],
    ["trim", (schema) => schema.trim()],
    ["toLowerCase", (schema) => schema.toLowerCase()],
  ])("reads a string's mark after .%s()", (_, apply) => {
    expect(personalMarkOf(apply(notPersonal(z.string())))).toEqual({ mark: "not-personal" });
  });

  it("reads the mark of a number, an array, a date, a set or a map after the checks on it", () => {
    const marked = { mark: "not-personal" };
    expect(personalMarkOf(notPersonal(z.number()).int().positive().multipleOf(2))).toEqual(marked);
    expect(personalMarkOf(notPersonal(z.bigint()).min(1n))).toEqual(marked);
    expect(personalMarkOf(notPersonal(z.array(z.number())).nonempty().max(3))).toEqual(marked);
    expect(personalMarkOf(notPersonal(z.date()).min(new Date(0)))).toEqual(marked);
    expect(personalMarkOf(notPersonal(z.set(z.number())).size(2))).toEqual(marked);
    expect(personalMarkOf(notPersonal(z.map(z.number(), z.number())).min(1))).toEqual(marked);
  });

  it.each<readonly [string, () => z.ZodType]>([
    ["extend", () => notPersonal(z.object({ a: z.string() })).extend({ b: z.number() })],
    ["safeExtend", () => notPersonal(z.object({ a: z.string() })).safeExtend({ b: z.number() })],
    ["merge", () => notPersonal(z.object({ a: z.string() })).merge(z.object({ b: z.number() }))],
    ["pick", () => notPersonal(z.object({ a: z.string() })).pick({ a: true })],
    ["omit", () => notPersonal(z.object({ a: z.string(), b: z.number() })).omit({ b: true })],
    ["partial", () => notPersonal(z.object({ a: z.string() })).partial()],
    ["required", () => notPersonal(z.object({ a: z.string().optional() })).required()],
    ["strict", () => notPersonal(z.object({ a: z.string() })).strict()],
    ["strip", () => notPersonal(z.object({ a: z.string() })).strip()],
    ["loose", () => notPersonal(z.object({ a: z.string() })).loose()],
    ["catchall", () => notPersonal(z.object({ a: z.string() })).catchall(z.number())],
    ["keyof", () => notPersonal(z.object({ a: z.string() })).keyof()],
    ["extract", () => notPersonal(z.enum(["a", "b"])).extract(["a"])],
    ["exclude", () => notPersonal(z.enum(["a", "b"])).exclude(["a"])],
    ["rest", () => notPersonal(z.tuple([z.string()])).rest(z.string())],
  ])("reads no mark after .%s(), typed to return another schema", (_, derived) => {
    expect(personalMarkOf(derived())).toBeNull();
  });

  it("leaves the schemas personal and person return without object methods to drop the mark with", () => {
    expect("extend" in personal(z.object({ a: z.string() }))).toBe(false);
    expect("pick" in person(z.object({ a: z.string() }))).toBe(false);
  });
});
