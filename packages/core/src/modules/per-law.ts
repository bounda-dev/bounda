import type { LawVocabularies, PrivacyLaw } from "./law.ts";
import type { CountryCode } from "./recipient.ts";

/**
 * What a law has a say on in a declaration: in `bounda.personal-data.ts`, a category's `basis`,
 * `special`, `criminal` and `erasureExemption`, and an automated decision's `ground`; in an
 * implementation's `recipient`, its `kind` and its `safeguard`.
 */
export type LawField = CategoryField | "ground" | "kind" | "safeguard";

// Those a category gives.
export type CategoryField = "basis" | "special" | "criminal" | "erasureExemption";

// What a law takes where it has a decision for some recipients of the country alone.
type OrItsOwn<Country extends string = string> = `a safeguard or its own decision for ${Country}`;

// What a law takes of a transfer to the country, in words the compiler prints: no safeguard, one
// of those any country takes, or one of those or the one that names its own decision for the
// country.
type Taken<Law extends PrivacyLaw, Country extends CountryCode> = LawVocabularies[Law] extends {
  readonly transfer: infer Transfer extends TransferVocabulary;
}
  ? Country extends Transfer["within"] | Transfer["adequate"]
    ? "none"
    : Country extends keyof Transfer["partial"]
      ? OrItsOwn<Country>
      : "a safeguard"
  : "none";

// What each law takes of a transfer to the country, as `gdpr takes a safeguard, second takes
// none`: the countries every law takes the same of are told as one.
export type Transfers<
  Laws extends readonly PrivacyLaw[],
  Country extends CountryCode,
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? More extends readonly []
    ? `${Law} takes ${Taken<Law, Country>}`
    : `${Law} takes ${Taken<Law, Country>}, ${Transfers<More, Country>}`
  : "";

// A recipient's safeguard as the types ask for it, by what each law takes of a transfer to its
// country, which the compiler prints with the field where it refuses a value.
export type SafeguardTo<Taking extends string = string> = `safeguard in a country where ${Taking}`;

// What `Transfers` says the law takes.
type TakenIn<
  Law extends PrivacyLaw,
  Taking extends string,
> = `, ${Taking}` extends `${string}, ${Law} takes ${infer Rest}`
  ? Rest extends `${infer Mark}, ${string}`
    ? Mark
    : Rest
  : never;

// A field as the types ask for it.
export type AskedField = Exclude<LawField, "safeguard"> | SafeguardTo;

// The field as a declaration writes it, and as the start names it.
export type Written<Field extends AskedField> = Field extends SafeguardTo ? "safeguard" : Field;

// What a law says of transfers, in its vocabulary: the countries sending data to is no transfer
// under it (`within`), those it takes for adequate as a whole, the safeguard that names a decision
// for some recipients of a country alone, by the country, and those any other country takes.
export interface TransferVocabulary {
  readonly within: CountryCode;
  readonly adequate: CountryCode;
  readonly partial: { readonly [Country in CountryCode]?: string };
  readonly safeguard: string;
}

// The safeguards a law admits where it takes `Mark`, as `Taken` gives it.
type SafeguardsAt<Law extends PrivacyLaw, Mark extends string> = LawVocabularies[Law] extends {
  readonly transfer: infer Transfer extends TransferVocabulary;
}
  ? Mark extends "a safeguard"
    ? Transfer["safeguard"]
    : Mark extends OrItsOwn<infer Country extends keyof Transfer["partial"] & string>
      ? Transfer["partial"][Country] | Transfer["safeguard"]
      : never
  : never;

export type Admits<Law extends PrivacyLaw, Field extends AskedField> =
  Field extends SafeguardTo<infer Taking>
    ? SafeguardsAt<Law, TakenIn<Law, Taking>>
    : Field extends keyof LawVocabularies[Law]
      ? LawVocabularies[Law][Field]
      : never;

// The laws among `Laws` that have a notion of `Field`, in the order the app declares them.
export type Having<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? [Admits<Law, Field>] extends [never]
    ? Having<More, Field>
    : [Law, ...Having<More, Field>]
  : [];

// What every law of `Law` admits: the intersection of their vocabularies.
type EveryLawAdmits<Law extends PrivacyLaw, Field extends AskedField> = (
  Law extends unknown
    ? (value: Admits<Law, Field>) => void
    : never
) extends (value: infer Value) => void
  ? Value
  : never;

declare const unwritable: unique symbol;

// A word of `special` or `criminal` given alone under several laws. `_Says` is there to be
// printed where the compiler refuses a word; the symbol's type, which nothing can write, keeps the
// alias's name on a single word, which alone would be printed bare.
type AdmittedByEveryLaw<Words, _Says extends string> = Words | typeof unwritable;

// What to write, as `Write`, where the value is an object and the word refused is inside it.
type WriteWhole<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
> = `a ${Declaring<Field>}'s ${Field} alone takes the words every law admits; to give one per law, give the whole of it under each: ${Field}: { ${Listed<Laws, "{ … }">} } or { ${Laws[0]}: { … }, otherwise: { … } }`;

// What every law of `Laws` admits as `Field`, given alone.
type Alone<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  EveryLawAdmits<Laws[number], Field> extends infer Admitted
    ? Admitted extends object
      ? {
          readonly [Key in keyof Admitted]: AdmittedByEveryLaw<
            Admitted[Key],
            WriteWhole<Laws, Field>
          >;
        }
      : Admitted
    : never;

// Through a conditional type, which leaves the object without the alias's name: the compiler
// prints its members.
type Named<Law extends PrivacyLaw, Field extends AskedField> = [Law] extends [never]
  ? never
  : { readonly [Each in Law]: Admits<Each, Field> };

type Answering<Law extends PrivacyLaw, Rest extends PrivacyLaw, Field extends AskedField> = Named<
  Law,
  Field
> & {
  readonly otherwise: EveryLawAdmits<Rest, Field>;
} & { readonly [Each in Rest]?: never };

// The compiler explains an object it refuses by the last member, sorted by name, that shares the
// most keys with it, single objects before intersections. So both members are single objects,
// `EachLaw` sorts after `AndOtherwise`, and an object that leaves a law unanswered is told the law
// it lacks: `law-errors.test.ts` pins it. `_Or` and `_Says` are there to be printed: an object that
// gives a law `undefined` is told by `AndOtherwise` that `otherwise` is missing, since the compiler
// takes it for one that leaves the law out, and `_Says` is what it can be told there.
type AndOtherwise<
  Law extends PrivacyLaw,
  Rest extends PrivacyLaw,
  Field extends AskedField,
  _Says extends
    string = "otherwise answers for the laws left out, and a law named is given a value, never undefined",
> = {
  readonly [Key in keyof Answering<Law, Rest, Field>]: Answering<Law, Rest, Field>[Key];
};

type EachLaw<
  Law extends PrivacyLaw,
  Field extends AskedField,
  _Or extends string = "a key is a law the app is under, or otherwise for the laws not named",
> = { readonly [Key in keyof Named<Law, Field>]: Named<Law, Field>[Key] };

// Every way to name some of the laws and leave the rest, at least one, to `otherwise`.
type Otherwise<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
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

// The names of `Names` that are among `Name`, in their order.
export type Among<Names extends readonly string[], Name> = Names extends readonly [
  infer First extends string,
  ...infer More extends readonly string[],
]
  ? First extends Name
    ? [First, ...Among<More, Name>]
    : Among<More, Name>
  : [];

// The names as a message lists them, as the start joins them.
export type Joined<Names extends readonly string[]> = Names extends readonly [
  infer First extends string,
  ...infer More extends readonly string[],
]
  ? More extends readonly []
    ? First
    : `${First} and ${Joined<More>}`
  : never;

// The names quoted, as the start lists the laws the app is under.
export type Described<Names extends readonly string[]> = Names extends readonly [
  infer First extends string,
  ...infer More extends readonly string[],
]
  ? More extends readonly []
    ? `"${First}"`
    : `"${First}", ${Described<More>}`
  : never;

// The laws as an object that gives one value under each would name them.
export type Listed<
  Laws extends readonly string[],
  Value extends string = "…",
> = Laws extends readonly [infer First extends string, ...infer More extends readonly string[]]
  ? More extends readonly []
    ? `${First}: ${Value}`
    : `${First}: ${Value}, ${Listed<More, Value>}`
  : never;

// What declares the field.
type Declaring<Field extends AskedField> = Field extends "ground"
  ? "decision"
  : Field extends "kind" | SafeguardTo
    ? "recipient"
    : "category";

// What to write, which the compiler prints where it names the type a value is refused by.
type Write<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
> = `a ${Declaring<Field>}'s ${Written<Field>} is one of those, which every law admits, or one per law: { ${Listed<Laws>} } or { ${Laws[0]}: …, otherwise: … }`;

// `Every` and `_Says` are there to be printed: the words every law admits, and what to write.
type UnderSeveralLaws<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
  Every = Alone<Laws, Field>,
  _Says extends string = Write<Laws, Field>,
> = Every | EachLaw<Laws[number], Field> | Otherwise<Laws, Field>;

/**
 * A value of a law's vocabulary as a declaration gives it under `Laws`: alone, when
 * every law that has such a notion admits it, or, under two laws or more, one per law, under each
 * law's name, where `otherwise` answers for the laws not named. A law that has no such notion is
 * not named.
 */
export type PerLaw<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  Having<Laws, Field> extends infer Has extends readonly PrivacyLaw[]
    ? Has extends readonly [PrivacyLaw]
      ? Laws extends readonly [PrivacyLaw]
        ? Admits<Has[0], Field>
        : Admits<Has[0], Field> | Named<Has[0], Field>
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
