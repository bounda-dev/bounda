import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  type LawField,
  NORM_FIELDS,
  type NormField,
  RESTS_ON_ONE_LAW,
} from "../../modules/per-law.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { Law } from "./law.ts";

export interface GivenEachLawArgs {
  // What `bounda.personal-data.ts` gives as the field, unchecked: one value alone, or one per law.
  readonly given: unknown;
  readonly field: LawField;
  // The laws the app is under.
  readonly laws: readonly Law[];
  // What declares it, as a message names it.
  readonly at: string;
  // The laws that answer for the field, where they are not those that have a notion of it, and
  // what a law that does not is said to do, as `takes none in DE`.
  readonly asked?: { readonly laws: readonly Law[]; readonly unasked: string };
}

export interface GivenEachLawFunction {
  (args: GivenEachLawArgs): (law: Law) => unknown;
}

const OTHERWISE = "otherwise";

// The fields whose value is an object, by its one key. Every other field's value is a word.
const OWN_KEY: { readonly [Field in LawField]?: string } = {
  special: "condition",
  criminal: "authority",
};

interface IsPerLawArgs {
  readonly given: Readonly<Record<string, unknown>>;
  readonly own: string | undefined;
  readonly declared: readonly string[];
}

const isPerLaw = ({ given, own, declared }: IsPerLawArgs): boolean =>
  own === undefined ||
  Object.entries(given).some(
    ([key, value]) =>
      key === OTHERWISE ||
      declared.includes(key) ||
      (key !== own && isRecord(value) && (own in value || !(own in given))),
  );

// A law's name as an object's key is written.
const keyOf = (name: string): string => (name.includes("-") ? `"${name}"` : name);

const isNormField = (field: LawField): field is NormField =>
  NORM_FIELDS.some((norm) => norm === field);

const ONE_LAW = `which ${RESTS_ON_ONE_LAW} and answers for no other`;

/**
 * What a declaration gives each law as one field, unchecked: the value under the law's name, the
 * one `otherwise` gives for the laws not named, or the one given alone; `undefined` for a law that
 * has no notion of the field, is not among those `asked`, reads it under its own name alone and is
 * not named, or is left out where it lets the field be or, of an `erasureExemption`, has not the
 * word another law is given.
 * An object is one per law, whatever it names; that of `special` or `criminal`, whose value is an
 * object, when it has a key that is `otherwise` or a law the app is under, or another that holds
 * such a value, or any object where the value's own key is missing.
 * Throws `ConfigurationError`, under two laws or more, for a value given alone, or as `otherwise`,
 * that rests on a rule or a contract of one law, or that a law which asks for the field reads under
 * its own name alone; for one per law while the app is under one; and for one that is also given
 * alone, names a law the app is not under or one that has no such notion, names none, leaves out a
 * law that asks for it, gives `undefined`, or gives an `otherwise` beside no law or that answers for
 * none, which the types would have refused.
 */
export const givenEachLaw: GivenEachLawFunction = ({ given, field, laws, at, asked }) => {
  const having = asked?.laws ?? laws.filter((law) => law.fields.includes(field));
  const own = OWN_KEY[field];
  const optional = having
    .filter((law) => law.optional.some((left) => left === field))
    .map(({ name }) => name as string);
  // Under two laws or more, those a value given for others does not answer for, and those it does.
  const isOwnName = (law: Law): boolean =>
    laws.length > 1 && law.ownName.some((named) => named === field);
  const ownName = having.filter(isOwnName).map(({ name }) => name as string);
  const sharing = having.filter((law) => !isOwnName(law));
  // As `NeedingNames` says it in the types.
  const needsNames =
    ownName.length > 0 &&
    (sharing.length === 0 || ownName.some((name) => !optional.includes(name)));
  const wordless = (word: unknown): readonly Law[] =>
    field === "erasureExemption"
      ? having.filter(({ claims }) => !claims.includes(word as string))
      : [];
  // As `MayLeave` says it in the types.
  const mayLeave =
    optional.length > 0
      ? `, where ${optional.join(" and ")} may be left out`
      : having.some(({ claims }) => claims.some((word) => wordless(word).length > 0))
        ? ", where a law without the word may be left out"
        : "";
  const eachOf = (value: string): string =>
    `{ ${having.map(({ name }) => `${keyOf(name)}: ${value}`).join(", ")} }${mayLeave}`;
  // As `OrOtherwise` and `OwnNameOnly` say them in the types.
  const inEachWay = (): string =>
    `{ ${having.map(({ name }) => `${keyOf(name)}: …`).join(", ")} }${sharing.length === 0 ? "" : ` or { ${ownName.map((name) => `${keyOf(name)}: …`).join(", ")}, otherwise: … }`}${mayLeave}`;
  const ownNameOnly = (names: readonly string[]): string =>
    `${names.join(" and ")} ${names.length === 1 ? "reads one under its" : "read one under their"} own name only`;
  const whole = own === undefined ? "…" : "{ … }";
  const wordOf = (value: unknown): unknown => {
    if (own === undefined) return value;
    return isRecord(value) ? value[own] : undefined;
  };
  const quoted = (value: unknown): string => {
    const word = wordOf(value);
    return typeof word === "string" ? ` "${word}"` : "";
  };
  const restsOnOneLaw = (value: unknown, answering: readonly Law[]): boolean =>
    isNormField(field) ||
    answering.some(({ norms }) => norms[field]?.some((word) => word === wordOf(value)) ?? false);
  const alone = (law: Law): unknown => (sharing.includes(law) ? given : undefined);
  const givenAlone = (): typeof alone => {
    if (
      laws.length > 1 &&
      having.length > 0 &&
      given !== undefined &&
      restsOnOneLaw(given, sharing)
    ) {
      throw new ConfigurationError(
        `${at} gives its ${field}${quoted(given)} alone, ${ONE_LAW}: give one per law, ${eachOf(whole)}`,
      );
    }
    if (needsNames && given !== undefined) {
      throw new ConfigurationError(
        `${at} gives its ${field}${quoted(given)} alone, while ${ownNameOnly(ownName)}: give one per law, ${inEachWay()}`,
      );
    }
    return alone;
  };
  if (!isRecord(given)) return givenAlone();
  const names = Object.keys(given).filter((key) => key !== OTHERWISE);
  const declared = laws.map(({ name }) => name as string);
  if (!isPerLaw({ given, own, declared })) return givenAlone();
  if (laws.length === 1) {
    throw new ConfigurationError(
      `${at} gives its ${field} per law, and the app is under one: give the value alone`,
    );
  }
  if (own !== undefined && own in given) {
    throw new ConfigurationError(
      `${at} gives its ${field} both alone, by ${own}, and per law: give the whole of it under each law's name, ${eachOf("{ … }")}`,
    );
  }
  const unknown = names.find((name) => !declared.includes(name));
  if (unknown !== undefined) {
    throw new ConfigurationError(
      `${at} gives its ${field} for "${unknown}", which is not a law the app is under: laws names ${describeNames(declared)}`,
    );
  }
  const answering = new Map(having.map((law) => [law.name as string, law]));
  const without = names.find((name) => !answering.has(name));
  if (without !== undefined) {
    // `safeguard` is among no law's `fields`: each has a notion of it by its transfers.
    const known =
      field === "safeguard" ||
      laws.some(({ name, fields }) => name === without && fields.includes(field));
    throw new ConfigurationError(
      `${at} gives its ${field} for ${without}, which ${known && asked !== undefined ? asked.unasked : `has no ${field} of its own`}: leave ${without} out`,
    );
  }
  const said = new Map(Object.entries(given));
  const empty = names.find((name) => said.get(name) === undefined);
  if (empty !== undefined) {
    throw new ConfigurationError(
      optional.includes(empty)
        ? `${at} gives its ${field} under ${empty} as undefined: give ${empty} a value, or leave ${empty} out`
        : `${at} gives its ${field} under ${empty} as undefined, which leaves ${empty} unanswered: give ${empty} a value`,
    );
  }
  const unanswered = having.filter(({ name }) => !names.includes(name));
  const unnamed = unanswered.map(({ name }) => name);
  // A word a law named is given and another has not is that law's alone to claim: whether the other
  // keeps the category without it, `unkept` tells.
  const excused = new Set(
    names.flatMap((name) => {
      const word = said.get(name);
      return answering.get(name)?.claims.some((known) => known === word) ? wordless(word) : [];
    }),
  );
  const lacking = unanswered
    .filter((law) => !optional.includes(law.name) && !excused.has(law))
    .map(({ name }) => name);
  const resting = unanswered.filter((law) => !isOwnName(law));
  const ownNameLacking = lacking.filter((name) => ownName.includes(name));
  if (OTHERWISE in given && resting.length > 0 && restsOnOneLaw(said.get(OTHERWISE), resting)) {
    throw new ConfigurationError(
      `${at} gives otherwise${quoted(said.get(OTHERWISE))} for its ${field}, ${ONE_LAW}: give one per law, ${eachOf(whole)}`,
    );
  }
  if (OTHERWISE in given && names.length > 0 && ownNameLacking.length > 0) {
    throw new ConfigurationError(
      `${at} gives its ${field} under ${names.join(" and ")} and otherwise, and leaves ${ownNameLacking.join(" and ")} unanswered, while ${ownNameOnly(ownNameLacking)}: add ${ownNameLacking.join(" and ")}${resting.length === 0 ? " in place of otherwise" : ""}`,
    );
  }
  if (names.length === 0 && !(OTHERWISE in given)) {
    throw new ConfigurationError(
      `${at} gives its ${field} per law and names no law: give one under ${having.map(({ name }) => name).join(" and ")}`,
    );
  }
  if (names.length === 0 && needsNames) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field} and names no law, while ${ownNameOnly(ownName)}: give one per law, ${inEachWay()}`,
    );
  }
  if (names.length === 0) {
    const but = ownName.length === 0 ? "" : ` but ${ownName.join(" and ")}`;
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field} and names no law: give the value alone${having.length > 1 ? ` if every law${but} admits it, or one per law, ${eachOf("…")}` : ""}`,
    );
  }
  if (OTHERWISE in given && unnamed.length === 0) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field}, while it names every law that has one: leave otherwise out`,
    );
  }
  if (OTHERWISE in given && resting.length === 0) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field}, which answers for no law left, since ${ownNameOnly(unnamed)}: leave otherwise out`,
    );
  }
  if (!(OTHERWISE in given) && lacking.length > 0) {
    // As `AddFault` says it in the types.
    const but = ownNameLacking.length === 0 ? "" : ` but ${ownNameLacking.join(" and ")}`;
    const orOtherwise =
      isNormField(field) || ownNameLacking.length === lacking.length
        ? ""
        : `, or otherwise for the laws not named${but}`;
    throw new ConfigurationError(
      `${at} gives its ${field} under ${names.join(" and ")} and leaves ${lacking.join(" and ")} unanswered: add ${lacking.join(" and ")}${orOtherwise}`,
    );
  }
  if (OTHERWISE in given && said.get(OTHERWISE) === undefined) {
    throw new ConfigurationError(
      lacking.length === 0
        ? `${at} gives otherwise for its ${field} as undefined: give otherwise a value, or leave otherwise out`
        : `${at} gives otherwise for its ${field} as undefined, which leaves ${lacking.join(" and ")} unanswered: give otherwise a value`,
    );
  }
  return (law) => {
    if (!answering.has(law.name)) return undefined;
    if (said.has(law.name)) return said.get(law.name);
    return isOwnName(law) ? undefined : said.get(OTHERWISE);
  };
};
