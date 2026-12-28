import { z } from "zod";
import { DEFAULT_PERSONAL_CATEGORY } from "../adapter/storage/personal-key-store.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { AppPersonalCategory } from "../register/index.ts";
import type { PersonalDataKind } from "./personal-data-kind.ts";
import type { FieldMark } from "./view.ts";

declare const personalBrand: unique symbol;
declare const personBrand: unique symbol;
declare const notPersonalBrand: unique symbol;

/**
 * The schema `personal(schema)` returns: what `schema` takes when the event is written, and what
 * it gives or `null` when read, since the field reads as `null` once its person is forgotten.
 */
export interface PersonalSchema<Schema extends z.ZodType>
  extends z.ZodPipe<Schema, z.ZodTransform<z.output<Schema> | null, z.output<Schema>>> {
  readonly [personalBrand]: true;
}

/**
 * The schema `person(schema)` returns: `schema`, marked as the field that identifies the person
 * the event's personal fields belong to.
 */
export interface PersonSchema<Schema extends z.ZodType>
  extends z.ZodPipe<Schema, z.ZodTransform<z.output<Schema>, z.output<Schema>>> {
  readonly [personBrand]: true;
}

/**
 * The schema `personal(schema)` returns in a command's payload: `schema`, marked as personal data.
 * A command whose person is forgotten never runs, so its handler reads the field as `schema` gives
 * it, never `null`.
 */
export interface CommandPersonalSchema<Schema extends z.ZodType>
  extends z.ZodPipe<Schema, z.ZodTransform<z.output<Schema>, z.output<Schema>>> {
  readonly [personalBrand]: true;
}

/**
 * The schema `notPersonal(schema)` returns: `schema` itself, validating and reading as it does,
 * marked as a field reviewed and found to hold no personal data.
 */
export type NotPersonalSchema<Schema extends z.ZodType> = Schema & {
  readonly [notPersonalBrand]: true;
};

/**
 * What `personal` takes besides the schema.
 */
export interface PersonalOptions {
  /**
   * One of the categories `bounda.personal-data.ts` declares: the field is sealed under the
   * person's key of that category, kept for that category's retention and forgotten with it.
   * Without it, the field is in the default category, `DEFAULT_PERSONAL_CATEGORY`.
   */
  readonly category?: AppPersonalCategory;
  /**
   * Kinds of data the field's name suggests and the field does not hold, as a `passportColor` holds
   * no `government-ids`: what someone decided on reading it, so `bounda personal-data inventory`
   * lists it as reviewed instead of reporting that the category's `holds` does not name them.
   */
  readonly isNot?: readonly PersonalDataKind[];
}

/**
 * Marks a field of an event's payload, or of a process's state, as personal data: it is stored
 * encrypted with the key of the person the event or the state names in the field's category, and
 * reads as `null` once that category of that person is forgotten. Any schema works, an object or
 * an array included, at the top level of the payload or the state. A query payload cannot use it;
 * a command's has its own, `CommandPersonalFunction`.
 */
export interface PersonalFunction {
  <Schema extends z.ZodType>(schema: Schema, options?: PersonalOptions): PersonalSchema<Schema>;
}

/**
 * Marks a field of a command's payload as personal data: wherever the command is stored, scheduled
 * with `delay` or dead-lettered, the field is encrypted with the key of the person the command
 * names in the field's category, and forgetting that category cancels the command or removes its
 * dead letter. A command dispatched at once stores nothing, so the mark changes nothing for it.
 * Same placement rules and options as an event's.
 */
export interface CommandPersonalFunction {
  <Schema extends z.ZodType>(
    schema: Schema,
    options?: PersonalOptions,
  ): CommandPersonalSchema<Schema>;
}

/**
 * Marks the field of an event's or a command's payload, or of a process's state, that identifies
 * the person its personal fields belong to, such as the customer's id in an order's event.
 * Without it, the aggregate's id is the person, or the process instance's. A payload or a state
 * has at most one.
 */
export interface PersonFunction {
  <Schema extends z.ZodType>(schema: Schema): PersonSchema<Schema>;
}

/**
 * Marks a field of an event's or a command's payload, or of a process's state, as holding no
 * personal data: what someone decided on reading it, so `bounda personal-data inventory` records it
 * as reviewed instead of reporting it. Nothing changes at rest: the field is stored as it comes.
 * Same placement rules as `personal`.
 */
export interface NotPersonalFunction {
  <Schema extends z.ZodType>(schema: Schema): NotPersonalSchema<Schema>;
}

// The mark of each schema `personal`, `person` or `notPersonal` returned. A zod registry, so the
// copies zod makes of a schema by a method typed to return `this` (`.describe()`, `.refine()`,
// `.min()`...) keep its mark as their type keeps it, while `.extend()`, `.pick()` and the other
// methods typed to return another schema drop it.
const MARKS = z.registry<PersonalMark>();

const refuseNotPersonal = (schema: z.ZodType, by: string): void => {
  if (personalMarkOf(schema)?.mark === "not-personal") {
    throw new ConfigurationError(`${by}() was given a schema marked notPersonal(); keep one mark`);
  }
};

export const personal: PersonalFunction = <Schema extends z.ZodType>(
  schema: Schema,
  options?: PersonalOptions,
) => {
  refuseNotPersonal(schema, "personal");
  const marked = schema.transform((value): z.output<Schema> | null => value);
  MARKS.add(marked, {
    mark: "personal",
    category: options?.category ?? DEFAULT_PERSONAL_CATEGORY,
    isNot: options?.isNot ?? [],
  });
  return marked as PersonalSchema<Schema>;
};

export const person: PersonFunction = <Schema extends z.ZodType>(schema: Schema) => {
  refuseNotPersonal(schema, "person");
  const marked = schema.transform((value): z.output<Schema> => value);
  MARKS.add(marked, { mark: "person" });
  return marked as PersonSchema<Schema>;
};

// A copy, so marking a schema shared between fields marks only the field it is given to.
export const notPersonal: NotPersonalFunction = <Schema extends z.ZodType>(schema: Schema) => {
  const mark = personalMarkOf(schema)?.mark;
  if (mark !== undefined && mark !== "not-personal") {
    throw new ConfigurationError(
      `notPersonal() was given a schema marked ${mark}(); keep one mark`,
    );
  }
  const marked = schema.clone();
  MARKS.add(marked, { mark: "not-personal" });
  return marked as NotPersonalSchema<Schema>;
};

/**
 * How a field is marked: `personal` with the category it is sealed under and the kinds of data it
 * was found not to hold, `person`, or `not-personal`.
 */
export type PersonalMark =
  | {
      readonly mark: "personal";
      readonly category: string;
      readonly isNot: readonly PersonalDataKind[];
    }
  | { readonly mark: "person" }
  | { readonly mark: "not-personal" };

export interface PersonalMarkOfFunction {
  (schema: z.ZodType): PersonalMark | null;
}

// The mark on this very schema, not on one it wraps.
export const markOn: PersonalMarkOfFunction = (schema) => MARKS.get(schema) ?? null;

interface Wrapper {
  readonly innerType?: z.ZodType;
  readonly in?: z.ZodType;
}

export interface MarkedSchemaOfFunction {
  (schema: z.ZodType): z.ZodType | undefined;
}

// The schema `personal`, `person` or `notPersonal` returned, or a copy of it, however wrapped:
// `.optional()`, `.nullable()`, `.default()` and the like keep what they wrap in `innerType`,
// and a `.transform()` or `.pipe()` in `in`. Its mark is the only one read on a field.
export const markedSchemaOf: MarkedSchemaOfFunction = (schema) => {
  let current: z.ZodType | undefined = schema;
  while (current !== undefined && markOn(current) === null) {
    const def = current._zod.def as Wrapper;
    current = def.innerType ?? def.in;
  }
  return current;
};

export const personalMarkOf: PersonalMarkOfFunction = (schema) => {
  const marked = markedSchemaOf(schema);
  return marked === undefined ? null : markOn(marked);
};

type Unwrapped<Schema> = Schema extends {
  readonly _zod: { readonly def: { readonly innerType: infer Inner } };
}
  ? Inner
  : Schema extends { readonly _zod: { readonly def: { readonly in: infer Inner } } }
    ? Inner
    : never;

type IsPersonal<Schema> = Schema extends { readonly [personalBrand]: true }
  ? true
  : IsPersonalInside<Unwrapped<Schema>>;

// Apart so a schema without `innerType` ends the recursion instead of instantiating it on `never`.
type IsPersonalInside<Inner> = [Inner] extends [never] ? false : IsPersonal<Inner>;

type SchemaOf<Module> = Module extends { readonly payload: (args: never) => infer Schema }
  ? Schema
  : never;

/**
 * Whether an event module marks any top-level field of its payload with `personal`. Distributes
 * over a union of modules.
 */
export type HasPersonalFields<Module> = Module extends unknown
  ? SchemaOf<Module> extends z.ZodObject<infer Shape>
    ? true extends { [Key in keyof Shape]: IsPersonal<Shape[Key]> }[keyof Shape]
      ? true
      : false
    : false
  : never;

type PersonalKeysOf<Schema> =
  Schema extends z.ZodObject<infer Shape>
    ? Extract<
        { [Key in keyof Shape]: IsPersonal<Shape[Key]> extends true ? Key : never }[keyof Shape],
        string
      >
    : never;

/**
 * The top-level fields an event module's payload marks with `personal`, `never` for none.
 */
export type PersonalPayloadFieldsOf<Module> = PersonalKeysOf<SchemaOf<Module>>;

type StateSchemaOf<Module> = Module extends { readonly state: (args: never) => infer Schema }
  ? Schema
  : never;

/**
 * The top-level fields a process module's `state` marks with `personal`, `never` for none.
 */
export type PersonalStateFieldsOf<Module> = PersonalKeysOf<StateSchemaOf<Module>>;

type FieldsOf<View> = View extends { readonly fields: (args: never) => infer Fields }
  ? Fields
  : never;

type MarkedKeys<Fields, Mark> = {
  [Key in keyof Fields]: Fields[Key] extends { readonly mark: Mark } ? Key : never;
}[keyof Fields];

type ClearKeys<Fields> = {
  [Key in keyof Fields]: Fields[Key] extends { readonly mark: "personal"; readonly clear: true }
    ? Key
    : never;
}[keyof Fields];

type IsUnion<Type, All = Type> = Type extends unknown
  ? [All] extends [Type]
    ? false
    : true
  : never;

type DeclaresNoPersonalData<View> = View extends { readonly holdsPersonalData: false }
  ? true
  : false;

type ForgettingMessage<Name extends string> =
  `Read model ${Name} projects personal data, so it needs fields marked .personal() or a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts`;

/**
 * `true` when the read model `Name`, whose view module is `View`, may project `Modules`: when it
 * marks at most one field with `.person()`, has one as soon as it marks a field with `.personal()`
 * or projects one of `Modules` with a personal field, unless its view exports `holdsPersonalData =
 * false` and marks nothing; and projects `PersonalDataForgotten` (`Handles`) as soon as it keeps a
 * field in the clear with `.personal({ clear: true })`, or marks no field `.personal()` while one of
 * `Modules` has a personal field. Fields sealed at rest need no such projection: forgetting leaves
 * them unreadable. Otherwise a message saying what to add, which the generator's
 * `.bounda/types.ts` fails to compile on.
 */
export type ForgetsPersonalData<
  Name extends string,
  Modules,
  Handles extends boolean,
  View = never,
> =
  true extends IsUnion<MarkedKeys<FieldsOf<View>, "person">>
    ? `Read model ${Name} marks more than one field with .person(); keep the one that names whose the row is`
    : true extends DeclaresNoPersonalData<View>
      ? [MarkedKeys<FieldsOf<View>, "person" | "personal">] extends [never]
        ? true
        : `Read model ${Name} exports holdsPersonalData = false, so it marks no field with .personal() or .person()`
      : [MarkedKeys<FieldsOf<View>, "personal">] extends [never]
        ? true extends HasPersonalFields<Modules>
          ? [View] extends [never]
            ? Handles extends true
              ? true
              : ForgettingMessage<Name>
            : [MarkedKeys<FieldsOf<View>, "person">] extends [never]
              ? `Read model ${Name} projects personal data, so it needs a field marked .person(), the id of the person each row is about, or export const holdsPersonalData = false from its view.ts when it keeps nothing derived from that data`
              : Handles extends true
                ? true
                : ForgettingMessage<Name>
          : true
        : [MarkedKeys<FieldsOf<View>, "person">] extends [never]
          ? `Read model ${Name} has fields marked .personal(), so it needs a field marked .person(): the id of the person they belong to`
          : Handles extends true
            ? true
            : [ClearKeys<FieldsOf<View>>] extends [never]
              ? true
              : `Read model ${Name} keeps fields marked .personal({ clear: true }), so it needs a projection of PersonalDataForgotten, such as projections/bounda/personal-data-forgotten.ts`;

type MarkBrand = { readonly [personalBrand]: true } | { readonly [personBrand]: true };

type IsMarked<Schema> = Schema extends MarkBrand ? true : IsMarkedInside<Unwrapped<Schema>>;

// Apart so a schema without `innerType` ends the recursion instead of instantiating it on `never`.
type IsMarkedInside<Inner> = [Inner] extends [never] ? false : IsMarked<Inner>;

type ShapeMarks<Schema> =
  Schema extends z.ZodObject<infer Shape>
    ? true extends { [Key in keyof Shape]: IsMarked<Shape[Key]> }[keyof Shape]
      ? true
      : false
    : false;

/**
 * Whether a module marks a top-level field of its payload, or of its state, with `personal` or
 * `person`. Distributes over a union of modules.
 */
export type MarksPersonalData<Module> = Module extends unknown
  ? true extends ShapeMarks<SchemaOf<Module>> | ShapeMarks<StateSchemaOf<Module>>
    ? true
    : false
  : never;

/**
 * Whether a read model's view module marks a field `.personal()` or `.person()`. Distributes over
 * a union of views.
 */
export type ViewMarksPersonalData<View> = View extends unknown
  ? [MarkedKeys<FieldsOf<View>, "personal" | "person">] extends [never]
    ? false
    : true
  : never;

export type Depth = [never, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

// A pattern, as `string` or a template literal, keys a record by any text; a literal or a union
// of literals keys it by those alone.
type StringHoldsText<Text extends string> =
  Record<never, never> extends Record<Text, true> ? true : false;

type HoldsTextIn<Value, Level extends number> = Value extends string
  ? StringHoldsText<Value>
  : Value extends number | bigint | boolean | symbol | null | undefined | Date
    ? false
    : Value extends ReadonlyMap<infer Key, infer Item>
      ? HoldsText<Key, Level> | HoldsText<Item, Level>
      : Value extends ReadonlySet<infer Item>
        ? HoldsText<Item, Level>
        : Value extends readonly (infer Item)[]
          ? HoldsText<Item, Level>
          : Value extends (...args: never) => unknown
            ? false
            :
                | HoldsText<Extract<keyof Value, string>, Level>
                | { [Key in keyof Value]-?: HoldsText<Value[Key], Level> }[keyof Value];

/**
 * Whether a value of type `Value` can hold free text: a string that is not one of a set of
 * literals, `unknown` or `any`, or anything that can contain one, the keys of a record included.
 * A nesting deeper than it reads counts as text.
 */
export type HoldsText<Value, Level extends number = 10> = [Level] extends [never]
  ? true
  : 0 extends 1 & Value
    ? true
    : unknown extends Value
      ? true
      : true extends HoldsTextIn<Value, Depth[Level]>
        ? true
        : false;

type Classified<Schema> = Schema extends
  | { readonly [personalBrand]: true }
  | { readonly [personBrand]: true }
  | { readonly [notPersonalBrand]: true }
  | { readonly "~instant": true }
  ? true
  : ClassifiedInside<Unwrapped<Schema>>;

type ClassifiedInside<Inner> = [Inner] extends [never] ? false : Classified<Inner>;

type SchemaHoldsText<Schema> = Schema extends z.ZodType
  ? true extends HoldsText<z.input<Schema>> | HoldsText<z.output<Schema>>
    ? true
    : false
  : false;

type PartKey =
  | "innerType"
  | "in"
  | "out"
  | "left"
  | "right"
  | "keyType"
  | "valueType"
  | "element"
  | "rest"
  | "catchall";

// The schemas a schema's definition holds, but the one under `Skip`.
type PartsOf<Def, Skip = never> =
  | Def[Exclude<Extract<keyof Def, PartKey>, Skip>]
  | (Def extends { readonly shape: infer Shape } ? Shape[keyof Shape] : never)
  | (Def extends { readonly items: readonly (infer Item)[] } ? Item : never)
  | (Def extends { readonly options: readonly (infer Option)[] } ? Option : never)
  | (Def extends { readonly getter: () => infer Got } ? Got : never);

// Whether a `personal` or `person` mark is anywhere in the schema. Past the depth it reads, none.
type HasMark<Schema, Level extends number = 10> = [Level] extends [never]
  ? false
  : Schema extends MarkBrand
    ? true
    : Schema extends { readonly _zod: { readonly def: infer Def } }
      ? MarkAmong<PartsOf<Def>, Depth[Level]>
      : false;

type MarkAmong<Parts, Level extends number> = true extends (
  Parts extends unknown
    ? HasMark<Parts, Level>
    : never
)
  ? true
  : false;

// The part `Unwrapped` follows, as `markedSchemaOf` does.
type ChainKey<Def> = "innerType" extends keyof Def
  ? "innerType"
  : "in" extends keyof Def
    ? "in"
    : never;

// Whether a field holds a `personal` or `person` mark besides the one read, the first its
// `innerType` and `in` reach: no other is ever applied.
type HasUnreadMark<Schema, Level extends number = 10> = [Level] extends [never]
  ? false
  : Schema extends { readonly _zod: { readonly def: infer Def } }
    ? Schema extends MarkBrand | { readonly [notPersonalBrand]: true }
      ? MarkAmong<PartsOf<Def>, Depth[Level]>
      : true extends
            | MarkAmong<PartsOf<Def, ChainKey<Def>>, Depth[Level]>
            | HasUnreadMark<Def[ChainKey<Def>], Depth[Level]>
        ? true
        : false
    : false;

type UnreadMarkFields<Shape> = {
  [Key in keyof Shape]: HasUnreadMark<Shape[Key]> extends true ? Key : never;
}[keyof Shape];

type UnclassifiedFields<Shape> = {
  [Key in keyof Shape]: Classified<Shape[Key]> extends true
    ? never
    : HasUnreadMark<Shape[Key]> extends true
      ? never
      : SchemaHoldsText<Shape[Key]> extends true
        ? Key
        : never;
}[keyof Shape];

type Classification<Name extends string, Schema> = [Schema] extends [never]
  ? never
  : Schema extends z.ZodObject<infer Shape>
    ?
        | (string extends keyof z.output<Schema>
            ? `${Name} keeps keys it does not declare, which no mark reaches; use z.object or z.strictObject`
            : never)
        | `${Name}: field ${Extract<UnreadMarkFields<Shape>, string>} has a mark inside it, which is never read; keep one mark, around the whole field`
        | `${Name}: field ${Extract<UnclassifiedFields<Shape>, string>} can hold text; mark it personal(), person() or notPersonal()`
    : HasMark<Schema> extends true
      ? `${Name} is not a z.object, so no mark in it is read; make it a z.object({ ... }) that nothing wraps, and mark its fields`
      : SchemaHoldsText<Schema> extends true
        ? `${Name} is not an object, so no mark reaches the text it holds; make it z.object({ ... })`
        : never;

type Checked<Messages> = [Messages] extends [never] ? true : Messages;

/**
 * `true` when every top-level field of an event's or a command's payload that can hold text is
 * marked `personal`, `person` or `notPersonal`, the payload is an object that keeps only the keys
 * it declares, and every mark is one the runtime reads: around a whole top-level field of a
 * `z.object` nothing wraps. Otherwise a message for each problem, which the generator's
 * `.bounda/types.ts` fails to compile on. `Name` names the module in the messages.
 */
export type ClassifiesPayload<Name extends string, Module> = Checked<
  Classification<Name, SchemaOf<Module>>
>;

/**
 * `ClassifiesPayload` for a process module's `state`, where `instant()` and `deadline()` fields
 * need no mark.
 */
export type ClassifiesState<Name extends string, Module> = Checked<
  Classification<Name, StateSchemaOf<Module>>
>;

type UnclassifiedColumns<Fields> = {
  [Key in keyof Fields]: Fields[Key] extends { readonly mark: FieldMark }
    ? never
    : Fields[Key] extends { readonly type: "string" }
      ? Key
      : Fields[Key] extends { readonly type: "json"; readonly _value?: infer Value }
        ? true extends HoldsText<Value>
          ? Key
          : never
        : never;
}[keyof Fields];

/**
 * `true` when every `string` column of a read model's view, and every `json` one whose value can
 * hold text, is marked `.personal()`, `.person()` or `.notPersonal()`; otherwise a message for each
 * column left undecided, which the generator's `.bounda/types.ts` fails to compile on.
 */
export type ClassifiesColumns<
  Name extends string,
  View,
> = Checked<`Read model ${Name}: column ${Extract<UnclassifiedColumns<FieldsOf<View>>, string>} can hold text; mark it .personal(), .person() or .notPersonal()`>;
