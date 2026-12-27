import type { LawVocabularies, PrivacyLaw } from "./law.ts";
import type { PersonalDataKind } from "./personal-data-kind.ts";
import type { CountryCode, EeaCountry, NoSafeguard } from "./recipient.ts";

/**
 * What a law has a say on in a declaration: in `bounda.personal-data.ts`, a category's `basis`,
 * `special`, `criminal` and `erasureExemption`, and an automated decision's `ground` and `about`; in an
 * implementation's `recipient`, its `kind` and its `safeguard`; in a store's options, its
 * `safeguard`.
 */
export type LawField = DecisionField | CategoryField | "kind" | "safeguard";

// Those an automated decision gives.
export type DecisionField = "ground" | "about";

// Those a category gives.
export type CategoryField = "basis" | "special" | "criminal" | "erasureExemption";

// The fields whose every value rests on a rule or a contract of one law. Of the others, a law says in
// its `norms` which of its words do.
export const NORM_FIELDS = ["criminal", "erasureExemption", "safeguard"] as const;

export type NormField = (typeof NORM_FIELDS)[number];

// Those a law may let a declaration leave out, as its `optional` says.
export type OptionalField = "basis" | "ground";

// Those a law may read under its own name alone, never from a value given alone nor by `otherwise`,
// as its `ownName` says.
export type OwnNameField = "basis" | "kind";

// Why such a value is given under two laws or more by the law's name alone, as the types, the
// generated check and the start say it.
export const RESTS_ON_ONE_LAW = "rests on a rule or a contract of one law";

// What a law takes where it has a decision for some recipients of the country alone.
type OrItsOwn<Country extends string = string> = `a safeguard or its own decision for ${Country}`;

// Where data goes: the country a recipient is in or a store is kept in, the European Economic Area
// for a store kept in it as a whole, or anywhere for one kept in no single country.
export type Destination = CountryCode | "EEA" | "anywhere";

// What a law takes of a transfer there, in words the compiler prints: no safeguard, one of those
// any country takes, or one of those or the one that names its own decision for the country. The
// European Economic Area takes none where each of its countries does, and anywhere takes one.
type Taken<Law extends PrivacyLaw, Where extends Destination> = LawVocabularies[Law] extends {
  readonly transfer: infer Transfer extends TransferVocabulary;
}
  ? Where extends "anywhere"
    ? "a safeguard"
    : Where extends "EEA"
      ? [EeaCountry] extends [Transfer["within"] | Transfer["adequate"]]
        ? "none"
        : "a safeguard"
      : Where extends Transfer["within"] | Transfer["adequate"]
        ? "none"
        : Where extends keyof Transfer["partial"] & string
          ? OrItsOwn<Where>
          : "a safeguard"
  : "none";

// What each law takes of a transfer there, as `gdpr takes a safeguard, second takes none`: the
// places every law takes the same of are told as one.
export type Transfers<
  Laws extends readonly PrivacyLaw[],
  Where extends Destination,
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? More extends readonly []
    ? `${Law} takes ${Taken<Law, Where>}`
    : `${Law} takes ${Taken<Law, Where>}, ${Transfers<More, Where>}`
  : "";

// A recipient's safeguard as the types ask for it, by what each law takes of a transfer to its
// country, which the compiler prints with the field where it refuses a value.
export type SafeguardTo<Taking extends string = string> = `safeguard in a country where ${Taking}`;

// A store's, by what each law takes of keeping data where it is.
export type SafeguardAt<Taking extends string = string> =
  `safeguard of a store kept where ${Taking}`;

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
export type AskedField = Exclude<LawField, "safeguard"> | SafeguardTo | SafeguardAt;

// The field as a declaration writes it, and as the start names it.
export type Written<Field extends AskedField> = Field extends SafeguardTo | SafeguardAt
  ? "safeguard"
  : Field;

// What a law says of transfers, in its vocabulary: the countries sending data to is no transfer
// under it (`within`), those it takes for adequate as a whole, the safeguard that names a decision
// for some recipients of a country alone, by the country, those any other country takes, and those
// of them that allow an occasional transfer alone, never keeping a store.
export interface TransferVocabulary {
  readonly within: CountryCode;
  readonly adequate: CountryCode;
  readonly partial: { readonly [Country in CountryCode]?: string };
  readonly safeguard: string;
  readonly occasional: string;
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

// Those of its safeguards a law has for an occasional transfer alone.
type Occasional<Law extends PrivacyLaw> = LawVocabularies[Law] extends {
  readonly transfer: { readonly occasional: infer Words };
}
  ? Words
  : never;

export type Admits<Law extends PrivacyLaw, Field extends AskedField> =
  Field extends SafeguardTo<infer Taking>
    ? SafeguardsAt<Law, TakenIn<Law, Taking>>
    : Field extends SafeguardAt<infer Taking>
      ? Exclude<SafeguardsAt<Law, TakenIn<Law, Taking>>, Occasional<Law>>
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

// The kinds of data the laws of `Law` ask a category's `special` for.
export type SpecialKindTo<Law extends PrivacyLaw> = Law extends unknown
  ? LawVocabularies[Law] extends {
      readonly specialKinds: infer Kind extends PersonalDataKind;
    }
    ? Kind
    : never
  : never;

// The kinds of data the laws of `Law` never let an export disclose.
export type UndisclosedKindTo<Law extends PrivacyLaw> = Law extends unknown
  ? LawVocabularies[Law] extends {
      readonly undisclosedKinds: infer Kind extends PersonalDataKind;
    }
    ? Kind
    : never
  : never;

// The laws among `Law` an export is asked under alone.
export type ExportedAlone<Law extends PrivacyLaw> = Law extends unknown
  ? LawVocabularies[Law] extends { readonly exportedAlone: true }
    ? Law
    : never
  : never;

type SpecialTo<Law extends PrivacyLaw, Kind> = Law extends unknown
  ? [Extract<Kind, SpecialKindTo<Law>>] extends [never]
    ? never
    : Law
  : never;

// The laws of `Laws` that ask a category that holds `Kind` for its `special`.
export type AskingSpecial<Laws extends readonly PrivacyLaw[], Kind> = Among<
  Laws,
  SpecialTo<Having<Laws, "special">[number], Kind>
>;

// The laws among `Law` whose condition stands in for a category's basis.
export type ConditionForBasis<Law extends PrivacyLaw> = Law extends unknown
  ? LawVocabularies[Law] extends { readonly conditionForBasis: true }
    ? Law
    : never
  : never;

// The laws of `Laws` that ask a category for its `basis` where those of `OnSpecial` ask for its
// `special`.
export type AskingBasis<Laws extends readonly PrivacyLaw[], OnSpecial extends PrivacyLaw> = Among<
  Having<Laws, "basis">,
  Exclude<Laws[number], ConditionForBasis<OnSpecial>>
>;

// The laws among `Law` that let a declaration leave the field out.
type Excusing<Law extends PrivacyLaw, Field extends AskedField> = Law extends unknown
  ? LawVocabularies[Law] extends { readonly optional: infer Optional }
    ? Field extends Optional
      ? Law
      : never
    : never
  : never;

// The laws among `Law` that read the field under their own name alone.
type OwnName<Law extends PrivacyLaw, Field extends AskedField> = Law extends unknown
  ? LawVocabularies[Law] extends { readonly ownName: infer Own }
    ? Field extends Own
      ? Law
      : never
    : never
  : never;

// Those that read one given for others too.
export type Sharing<Law extends PrivacyLaw, Field extends AskedField> = Exclude<
  Law,
  OwnName<Law, Field>
>;

// The laws among `Law` a value that does not name them leaves unanswered, whatever it gives the rest.
export type OwnNameAsked<Law extends PrivacyLaw, Field extends AskedField> = Exclude<
  OwnName<Law, Field>,
  Excusing<Law, Field>
>;

// The laws of `Laws` that read the field under their own name alone, where no value given alone will
// do: one of them asks for it, or none of `Laws` reads another. `[]` where one may.
export type NeedingNames<Laws extends readonly PrivacyLaw[], Field extends AskedField> = [
  OwnNameAsked<Laws[number], Field>,
] extends [never]
  ? [Sharing<Laws[number], Field>] extends [never]
    ? Laws
    : []
  : Among<Laws, OwnName<Laws[number], Field>>;

// Why such a value is given under the law's name, as the types and the start say it.
export type OwnNameOnly<Laws extends readonly string[]> =
  `${Joined<Laws>} ${Laws extends readonly [string] ? "reads one under its" : "read one under their"} own name only`;

// ` but ccpa`, of the laws a message speaks of, where some of them read none given for others.
export type ButOwnName<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  Among<Laws, OwnName<Laws[number], Field>> extends infer Own extends readonly [string, ...string[]]
    ? ` but ${Joined<Own>}`
    : "";

// An object that gives one by `otherwise`, as a message adds it to one that names every law.
export type OrOtherwise<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  Among<Laws, OwnName<Laws[number], Field>> extends infer Own extends readonly [string, ...string[]]
    ? [Sharing<Laws[number], Field>] extends [never]
      ? ""
      : ` or { ${Listed<Own>}, otherwise: … }`
    : ` or { ${Key<Laws[0]>}: …, otherwise: … }`;

// The laws of `Laws` that do not, in their order.
export type Demanding<Laws extends readonly PrivacyLaw[], Field extends AskedField> = Among<
  Laws,
  Exclude<Laws[number], Excusing<Laws[number], Field>>
>;

// The laws among `Law` that have not `Word` among what a category may claim as its
// `erasureExemption`.
type Wordless<Law extends PrivacyLaw, Word> = Law extends unknown
  ? Word extends Admits<Law, "erasureExemption">
    ? never
    : Law
  : never;

// The words some law of `Law` has there and another has not.
type Unshared<Law extends PrivacyLaw> =
  Admits<Law, "erasureExemption"> extends infer Word
    ? Word extends unknown
      ? [Wordless<Law, Word>] extends [never]
        ? never
        : Word
      : never
    : never;

// The laws of `Laws` that are to be named beside what `Value` names: of an `erasureExemption`, not
// one that has not a word another law is given.
export type Lacking<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
  Value,
> = Field extends "erasureExemption"
  ? Demanding<Among<Laws, Exclude<Laws[number], Wordless<Laws[number], Claimed<Value>>>>, Field>
  : Demanding<Laws, Field>;

// The words `Value` gives a law that has them.
type Claimed<Value> = {
  [Law in keyof Value & PrivacyLaw]: Extract<Value[Law], Admits<Law, "erasureExemption">>;
}[keyof Value & PrivacyLaw];

// What a message that says to give one per law adds of those that may be left out.
export type MayLeave<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  Among<Laws, Excusing<Laws[number], Field>> extends infer Excused extends readonly [
    string,
    ...string[],
  ]
    ? `, where ${Joined<Excused>} may be left out`
    : Field extends "erasureExemption"
      ? [Unshared<Laws[number]>] extends [never]
        ? ""
        : ", where a law without the word may be left out"
      : "";

// The values of the field that rest on a rule of the law, by its `norms`.
export type NormsOf<
  Law extends PrivacyLaw,
  Field extends AskedField,
> = LawVocabularies[Law] extends { readonly norms: { readonly [Key in Field]: infer Norms } }
  ? Norms
  : never;

type Without<Admitted, Norms> = Admitted extends object
  ? {
      readonly [Key in keyof Admitted]: Key extends keyof Norms
        ? Exclude<Admitted[Key], Norms[Key]>
        : Admitted[Key];
    }
  : Exclude<Admitted, Norms>;

// What a law admits of a value given for others too: none that rests on a rule or a contract of one.
type AdmitsForOthers<Law extends PrivacyLaw, Field extends AskedField> =
  Written<Field> extends NormField ? never : Without<Admits<Law, Field>, NormsOf<Law, Field>>;

// What every law of `Law` that reads one given for others admits of it: the intersection of theirs.
type EveryLawAdmits<Law extends PrivacyLaw, Field extends AskedField> = (
  Sharing<Law, Field> extends infer Each extends PrivacyLaw
    ? Each extends unknown
      ? (value: AdmitsForOthers<Each, Field>) => void
      : never
    : never
) extends (value: infer Value) => void
  ? Value
  : never;

declare const unwritable: unique symbol;

// A word given for several laws, inside `special` or under `otherwise`. `_Says` is there to be
// printed where the compiler refuses a word; the symbol's type, which nothing can write, keeps the
// alias's name on a single word, which alone would be printed bare.
type AdmittedByEveryLaw<Words, _Says extends string> = Words | typeof unwritable;

// What to write, as `Write`, where the value is an object and the word refused is inside it.
type WriteWhole<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
> = `a ${Declaring<Field>}'s ${Field} alone takes the words every law admits, and none that ${typeof RESTS_ON_ONE_LAW}; to give one per law, give the whole of it under each: ${Field}: { ${Listed<Laws, "{ … }">} } or { ${Key<Laws[0]>}: { … }, otherwise: { … } }`;

// `Admitted` with each word inside it, where it is an object, told by what to write.
type Told<Admitted, Says extends string> = Admitted extends object
  ? { readonly [Key in keyof Admitted]: AdmittedByEveryLaw<Admitted[Key], Says> }
  : Admitted;

// What every law of `Laws` admits as `Field`, given alone.
type Alone<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  NeedingNames<Laws, Field> extends readonly []
    ? Told<EveryLawAdmits<Laws[number], Field>, WriteWhole<Laws, Field>>
    : never;

// What `otherwise` gives the laws of `Law`. Of a field with words that rest on one law, each is told
// why it is not among them; `kind` has none.
type Rest<Law extends PrivacyLaw, Field extends AskedField> = Field extends "kind"
  ? EveryLawAdmits<Law, Field>
  : EveryLawAdmits<Law, Field> extends infer Admitted
    ? [Admitted] extends [object]
      ? Told<Admitted, OtherwiseSays>
      : AdmittedByEveryLaw<Admitted, OtherwiseSays>
    : never;

type OtherwiseSays =
  `otherwise takes the words every law it answers for admits, and none that ${typeof RESTS_ON_ONE_LAW}: that goes under the law's name`;

// The laws `Transfers` says take none.
type TakingNone<Taking extends string> =
  Taking extends `${infer Law} takes ${infer What}, ${infer More}`
    ? (What extends "none" ? Law : never) | TakingNone<More>
    : Taking extends `${infer Law} takes none`
      ? Law
      : never;

// The laws that take no safeguard of a store kept where it is, each under its name with why: a
// store that names one is told so there. No other field names a law it is not given for.
type Untaken<Field extends AskedField> =
  Field extends SafeguardAt<infer Taking>
    ? {
        readonly [Law in TakingNone<Taking>]?: NoSafeguard<`none: ${Law} takes none for a store kept there`>;
      }
    : unknown;

// Through a conditional type, which leaves the object without the alias's name: the compiler
// prints its members.
type Named<Law extends PrivacyLaw, Field extends AskedField> = [Law] extends [never]
  ? never
  : keyof Untaken<Field> extends never
    ? { readonly [Each in Law]: Admits<Each, Field> }
    : { readonly [Each in Law]: Admits<Each, Field> } & Untaken<Field> extends infer Whole
      ? { readonly [Key in keyof Whole]: Whole[Key] }
      : never;

type Answering<
  Law extends PrivacyLaw,
  Unnamed extends PrivacyLaw,
  Field extends AskedField,
> = Named<Law, Field> & {
  readonly otherwise: Rest<Unnamed, Field>;
} & { readonly [Each in Unnamed]?: never };

// `Named`, where a law that lets the field be left out need not be.
type NamedOrLeft<Law extends PrivacyLaw, Field extends AskedField> = [
  Excusing<Law, Field>,
] extends [never]
  ? Named<Law, Field>
  : Omit<Named<Law, Field>, Excusing<Law, Field>> &
      Partial<Pick<Named<Law, Field>, Extract<keyof Named<Law, Field>, Excusing<Law, Field>>>>;

// The compiler explains an object it refuses by the last member, sorted by name, that shares the
// most keys with it, single objects before intersections. So both members are single objects,
// `EachLaw` sorts after `AndOtherwise`, and an object that leaves a law unanswered is told the law
// it lacks: `law-errors.test.ts` pins it. `_Says` is there to be printed: an object that
// gives a law `undefined` is told by `AndOtherwise` that `otherwise` is missing, since the compiler
// takes it for one that leaves the law out, and `_Says` is what it can be told there.
type AndOtherwise<
  Law extends PrivacyLaw,
  Unnamed extends PrivacyLaw,
  Field extends AskedField,
  _Says extends
    string = "otherwise answers for the laws left out, and a law named is given a value, never undefined",
> = {
  readonly [Key in keyof Answering<Law, Unnamed, Field>]: Answering<Law, Unnamed, Field>[Key];
};

type EachLaw<
  Law extends PrivacyLaw,
  Field extends AskedField,
  _Says extends string = "a key is a law the app is under, or otherwise for the laws not named",
> = { readonly [Key in keyof NamedOrLeft<Law, Field>]: NamedOrLeft<Law, Field>[Key] };

// Every way to name some of the laws and leave the rest, at least one that reads it, to `otherwise`.
type Otherwise<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
  Law extends PrivacyLaw = never,
  Unnamed extends PrivacyLaw = never,
> = Laws extends readonly [
  infer Next extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? Otherwise<More, Field, Law | Next, Unnamed> | Otherwise<More, Field, Law, Unnamed | Next>
  : [Law] extends [never]
    ? never
    : [Sharing<Unnamed, Field>] extends [never]
      ? never
      : [OwnNameAsked<Unnamed, Field>] extends [never]
        ? AndOtherwise<Law, Unnamed, Field>
        : never;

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

// A law's name as an object's key is written.
export type Key<Name extends string> = Name extends `${string}-${string}` ? `"${Name}"` : Name;

// The laws as an object that gives one value under each would name them.
export type Listed<
  Laws extends readonly string[],
  Value extends string = "…",
> = Laws extends readonly [infer First extends string, ...infer More extends readonly string[]]
  ? More extends readonly []
    ? `${Key<First>}: ${Value}`
    : `${Key<First>}: ${Value}, ${Listed<More, Value>}`
  : never;

// What declares the field.
type Declaring<Field extends AskedField> = Field extends DecisionField
  ? "decision"
  : Field extends "kind" | SafeguardTo
    ? "recipient"
    : Field extends SafeguardAt
      ? "store"
      : "category";

// What to write, which the compiler prints where it names the type a value is refused by.
type Write<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  NeedingNames<Laws, Field> extends infer Own extends readonly [string, ...string[]]
    ? `${OwnNameOnly<Own>}: give a ${Declaring<Field>}'s ${Written<Field>} per law, { ${Listed<Laws>} }${OrOtherwise<Laws, Field>}${MayLeave<Laws, Field>}`
    : `a ${Declaring<Field>}'s ${Written<Field>} is one of those, which every law${ButOwnName<Laws, Field>} admits${Field extends "kind" ? "" : ` and none of which ${typeof RESTS_ON_ONE_LAW}`}, or one per law: { ${Listed<Laws>} }${OrOtherwise<Laws, Field>}${MayLeave<Laws, Field>}`;

// The same of a field whose every value rests on one law.
type WriteEach<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
> = `a ${Declaring<Field>}'s ${Written<Field>} ${typeof RESTS_ON_ONE_LAW}: give one per law, { ${Listed<Laws>} }${MayLeave<Laws, Field>}`;

// `Every` and `_Says` are there to be printed: the words every law admits, and what to write. Where
// there is no such word, the last member keeps one given alone that word, as in `UnderEachName`.
type UnderSeveralLaws<
  Laws extends readonly PrivacyLaw[],
  Field extends AskedField,
  Every = Alone<Laws, Field>,
  _Says extends string = Write<Laws, Field>,
> =
  | Every
  | EachLaw<Laws[number], Field>
  | Otherwise<Laws, Field>
  | ([Every] extends [never] ? NoSafeguard<_Says> : never);

// A category's `erasureExemption` given a law as a word another has not, which may then be left out:
// one object per word and law that has it.
type Claiming<
  Law extends PrivacyLaw,
  Word = Unshared<Law>,
  Claimant extends PrivacyLaw = Law,
> = Word extends unknown
  ? Claimant extends Exclude<Law, Wordless<Law, Word>>
    ? ClaimedAlone<Law, Claimant, Word>
    : never
  : never;

type ClaimedAlone<Law extends PrivacyLaw, Claimant extends PrivacyLaw, Word> = {
  readonly [Each in Law as Each extends Claimant | Wordless<Law, Word> ? never : Each]: Admits<
    Each,
    "erasureExemption"
  >;
} & { readonly [Each in Claimant]: Word } & {
  readonly [Each in Wordless<Law, Word>]?: Admits<Each, "erasureExemption">;
} extends infer Whole
  ? { readonly [Key in keyof Whole]: Whole[Key] }
  : never;

// What a field whose every value rests on one law takes. The second member takes nothing: beside it
// the compiler reads a word given alone as that word, never as any `string`, so that the generated
// check, which reads no store's options, can quote it. `_Says` is there to be printed.
type UnderEachName<
  Has extends readonly PrivacyLaw[],
  Field extends AskedField,
  _Says extends string = WriteEach<Has, Field>,
> =
  | EachLaw<Has[number], Field, _Says>
  | (Field extends "erasureExemption" ? Claiming<Has[number]> : never)
  | (Field extends SafeguardAt ? never : NoSafeguard<_Says>);

// Where one law of several has such a notion.
type UnderOneOfThem<Has extends readonly PrivacyLaw[], Field extends AskedField> =
  Written<Field> extends NormField
    ? UnderEachName<Has, Field>
    : NeedingNames<Has, Field> extends readonly []
      ? AdmitsForOthers<Has[number], Field> | Named<Has[number], Field>
      : EachLaw<Has[number], Field> | NoSafeguard<Write<Has, Field>>;

/**
 * A value of a law's vocabulary as a declaration gives it under `Laws`: alone, when
 * every law that has such a notion admits it, or, under two laws or more, one per law, under each
 * law's name, where `otherwise` answers for the laws not named. Under two laws or more, one that
 * rests on a rule or a contract of one law is given under that law's name alone, and a law may read
 * the field under its own name alone, which neither a value given alone nor `otherwise` answers for.
 * A law that has no such notion is not named.
 */
export type PerLaw<Laws extends readonly PrivacyLaw[], Field extends AskedField> =
  Having<Laws, Field> extends infer Has extends readonly PrivacyLaw[]
    ? Has extends readonly []
      ? NoSafeguard<`none: no law the app is under has a ${Written<Field>} of its own`>
      : AnsweredBy<Laws, Has, Field>
    : never;

// The same, where the laws of `Has` alone answer for the field.
export type AnsweredBy<
  Laws extends readonly PrivacyLaw[],
  Has extends readonly PrivacyLaw[],
  Field extends AskedField,
> = Has extends readonly [PrivacyLaw]
  ? Laws extends readonly [PrivacyLaw]
    ? Admits<Has[0], Field>
    : UnderOneOfThem<Has, Field>
  : Written<Field> extends NormField
    ? UnderEachName<Has, Field>
    : UnderSeveralLaws<Has, Field>;

// The laws of `Laws` that take a decision's ground: all that have such a notion where it is on
// special categories of data under each law of `OnSpecial`, and without it those that always do.
export type AskingGround<
  Laws extends readonly PrivacyLaw[],
  OnSpecial extends PrivacyLaw = never,
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? Law extends OnSpecial
    ? [...Having<[Law], "ground">, ...AskingGround<More, OnSpecial>]
    : LawVocabularies[Law] extends { readonly grounds: "special" }
      ? AskingGround<More, OnSpecial>
      : [...Having<[Law], "ground">, ...AskingGround<More, OnSpecial>]
  : [];

// A decision's `ground` under `Laws`, whatever it decides on: as every law that has such a notion
// takes it, or as those take it that take one of every decision.
export type GroundGiven<Laws extends readonly PrivacyLaw[]> =
  AskingGround<Laws> extends infer Asking extends readonly PrivacyLaw[]
    ? Asking extends readonly [] | Having<Laws, "ground">
      ? PerLaw<Laws, "ground">
      : PerLaw<Laws, "ground"> | AnsweredBy<Laws, Asking, "ground">
    : never;

/**
 * What one law of several reads of a value given as `PerLaw`: the one under its name, or, unless it
 * reads the field under its name alone, the one `otherwise` gives or the one given alone;
 * `undefined` for a law that is left out.
 */
export type Said<Value, Law extends PrivacyLaw, Field extends AskedField> = Value extends {
  readonly [Key in Law]: infer Own;
}
  ? Own
  : [Sharing<Law, Field>] extends [never]
    ? undefined
    : Value extends { readonly otherwise: infer Rest }
      ? Rest
      : Value extends string | { readonly condition: unknown } | { readonly authority: unknown }
        ? Value
        : undefined;
