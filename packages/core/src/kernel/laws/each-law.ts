import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { LawField } from "../../modules/per-law.ts";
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
  // For a field no value of which is an object: an object is one per law whatever its keys.
  readonly everyObjectPerLaw?: boolean;
}

export interface GivenEachLawFunction {
  (args: GivenEachLawArgs): (law: Law) => unknown;
}

const OTHERWISE = "otherwise";

/**
 * What a declaration gives each law as one field, unchecked: the value under the law's name, the
 * one `otherwise` gives for the laws not named, or the one given alone; `undefined` for a law that
 * has no notion of the field, or is not among those `asked`. An object is one per law when it has a
 * key that is `otherwise` or a law the app is under, or when `everyObjectPerLaw` says so. Throws
 * `ConfigurationError` for one given while the app is under one law, and for one that names a law
 * the app is not under or one that has no such notion, names none, leaves a law unanswered, by
 * leaving it out or by giving `undefined` for it, or gives an `otherwise` beside no law or that
 * answers for none, which the types would have refused.
 */
export const givenEachLaw: GivenEachLawFunction = ({
  given,
  field,
  laws,
  at,
  asked,
  everyObjectPerLaw = false,
}) => {
  const having = asked?.laws ?? laws.filter((law) => law.fields.includes(field));
  const alone = (law: Law): unknown => (having.includes(law) ? given : undefined);
  if (!isRecord(given)) return alone;
  const names = Object.keys(given).filter((key) => key !== OTHERWISE);
  const declared = laws.map(({ name }) => name as string);
  const perLaw = OTHERWISE in given || names.some((name) => declared.includes(name));
  if (!perLaw && !everyObjectPerLaw) return alone;
  if (laws.length === 1) {
    throw new ConfigurationError(
      `${at} gives its ${field} per law, and the app is under one: give the value alone`,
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
    throw new ConfigurationError(
      `${at} gives its ${field} for ${without}, which ${asked?.unasked ?? `has no ${field} of its own`}: leave ${without} out`,
    );
  }
  const said = new Map(Object.entries(given));
  const empty = names.find((name) => said.get(name) === undefined);
  if (empty !== undefined) {
    throw new ConfigurationError(
      `${at} gives its ${field} under ${empty} as undefined, which leaves ${empty} unanswered: give ${empty} a value`,
    );
  }
  if (names.length === 0 && !(OTHERWISE in given)) {
    throw new ConfigurationError(
      `${at} gives its ${field} per law and names no law: give one under ${having.map(({ name }) => name).join(" and ")}`,
    );
  }
  if (names.length === 0) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field} and names no law: give the value alone`,
    );
  }
  const unnamed = having.filter(({ name }) => !names.includes(name)).map(({ name }) => name);
  if (OTHERWISE in given && unnamed.length === 0) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field}, while it names every law that has one: leave otherwise out`,
    );
  }
  if (!(OTHERWISE in given) && unnamed.length > 0) {
    throw new ConfigurationError(
      `${at} gives its ${field} under ${names.join(" and ")} and leaves ${unnamed.join(" and ")} unanswered: add ${unnamed.join(" and ")}, or otherwise for the laws not named`,
    );
  }
  if (OTHERWISE in given && said.get(OTHERWISE) === undefined) {
    throw new ConfigurationError(
      `${at} gives otherwise for its ${field} as undefined, which leaves ${unnamed.join(" and ")} unanswered: give otherwise a value`,
    );
  }
  return (law) => {
    if (!answering.has(law.name)) return undefined;
    return said.has(law.name) ? said.get(law.name) : said.get(OTHERWISE);
  };
};
