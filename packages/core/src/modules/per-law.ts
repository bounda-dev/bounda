import type { LawVocabularies, PrivacyLaw } from "./law.ts";

/**
 * What a law has a say on in `bounda.personal-data.ts`: a category's `basis`, `special`, `criminal`
 * and `erasureExemption`, and an automated decision's `ground`.
 */
export type LawField = "basis" | "special" | "criminal" | "erasureExemption" | "ground";

// The laws among `Laws` that have a notion of `Field`, in the order the app declares them.
export type Having<
  Laws extends readonly PrivacyLaw[],
  Field extends LawField,
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? Field extends keyof LawVocabularies[Law]
    ? [Law, ...Having<More, Field>]
    : Having<More, Field>
  : [];

export type Admits<
  Law extends PrivacyLaw,
  Field extends LawField,
> = Field extends keyof LawVocabularies[Law] ? LawVocabularies[Law][Field] : never;

// What every law of `Law` admits: the intersection of their vocabularies.
type EveryLawAdmits<Law extends PrivacyLaw, Field extends LawField> = (
  Law extends unknown
    ? (value: Admits<Law, Field>) => void
    : never
) extends (value: infer Value) => void
  ? Value
  : never;

// `special` and `criminal` are objects, as the object that gives one per law is: alone, one is
// refused a law's name and `otherwise`, so a declaration cannot be both.
type Alone<Law extends PrivacyLaw, Field extends LawField> =
  EveryLawAdmits<Law, Field> extends object
    ? EveryLawAdmits<Law, Field> & { readonly [Key in Law | "otherwise"]?: never }
    : EveryLawAdmits<Law, Field>;

// Through a conditional type, which leaves the object without the alias's name: the compiler
// prints its members.
type Named<Law extends PrivacyLaw, Field extends LawField> = [Law] extends [never]
  ? never
  : { readonly [Each in Law]: Admits<Each, Field> };

type Answering<Law extends PrivacyLaw, Rest extends PrivacyLaw, Field extends LawField> = Named<
  Law,
  Field
> & {
  readonly otherwise: EveryLawAdmits<Rest, Field>;
} & { readonly [Each in Rest]?: never };

// The compiler explains an object it refuses by the last member, sorted by name, that shares the
// most keys with it, single objects before intersections. So both members are single objects,
// `EachLaw` sorts after `AndOtherwise`, and an object that leaves a law unanswered is told the law
// it lacks: `law-errors.test.ts` pins it. `_Or` is there to be printed.
type AndOtherwise<Law extends PrivacyLaw, Rest extends PrivacyLaw, Field extends LawField> = {
  readonly [Key in keyof Answering<Law, Rest, Field>]: Answering<Law, Rest, Field>[Key];
};

type EachLaw<
  Law extends PrivacyLaw,
  Field extends LawField,
  _Or extends string = "or otherwise, for the laws not named",
> = { readonly [Key in keyof Named<Law, Field>]: Named<Law, Field>[Key] };

// Every way to name some of the laws and leave the rest, at least one, to `otherwise`.
type Otherwise<
  Laws extends readonly PrivacyLaw[],
  Field extends LawField,
  Law extends PrivacyLaw = never,
  Rest extends PrivacyLaw = never,
> = Laws extends readonly [
  infer Next extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? Otherwise<More, Field, Law | Next, Rest> | Otherwise<More, Field, Law, Rest | Next>
  : [Law] extends [never]
    ? never
    : [Rest] extends [never]
      ? never
      : AndOtherwise<Law, Rest, Field>;

// The laws as an object that gives one value under each would name them.
export type Listed<Laws extends readonly string[]> = Laws extends readonly [
  infer First extends string,
  ...infer More extends readonly string[],
]
  ? More extends readonly []
    ? `${First}: …`
    : `${First}: …, ${Listed<More>}`
  : never;

// What to write, which the compiler prints where it names the type a value is refused by.
type Write<
  Laws extends readonly PrivacyLaw[],
  Field extends LawField,
> = `a ${Field extends "ground" ? "decision" : "category"}'s ${Field} is one of those, which every law admits, or one per law: { ${Listed<Laws>} } or { ${Laws[0]}: …, otherwise: … }`;

// `Every` and `_Says` are there to be printed: the words every law admits, and what to write.
type UnderSeveralLaws<
  Laws extends readonly PrivacyLaw[],
  Field extends LawField,
  Every = Alone<Laws[number], Field>,
  _Says extends string = Write<Laws, Field>,
> = Every | EachLaw<Laws[number], Field> | Otherwise<Laws, Field>;

/**
 * A value of a law's vocabulary as `bounda.personal-data.ts` gives it under `Laws`: alone, when
 * every law that has such a notion admits it, or one per law, under each law's name, where
 * `otherwise` answers for the laws not named. A law that has no such notion is not named.
 */
export type PerLaw<Laws extends readonly PrivacyLaw[], Field extends LawField> =
  Having<Laws, Field> extends infer Has extends readonly PrivacyLaw[]
    ? Has extends readonly [PrivacyLaw]
      ? Alone<Has[0], Field> | Named<Has[0], Field>
      : UnderSeveralLaws<Has, Field>
    : never;

/**
 * What one law reads of a value given as `PerLaw`: the one under its name, the one `otherwise`
 * gives, or the one given alone.
 */
export type Said<Value, Law extends string> = Value extends { readonly [Key in Law]: infer Own }
  ? Own
  : Value extends { readonly otherwise: infer Rest }
    ? Rest
    : Value;
