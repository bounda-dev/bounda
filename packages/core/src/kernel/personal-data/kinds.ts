import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { PERSONAL_DATA_KINDS, type PersonalDataKind } from "../../modules/personal-data-kind.ts";

const KNOWN = describeNames(PERSONAL_DATA_KINDS);

export interface KindsArgs {
  readonly named: unknown;
  // What names them, for the message: `bounda.personal-data.ts: category "profile"`.
  readonly at: string;
}

interface KnownKindsArgs extends KindsArgs {
  readonly property: "holds" | "isNot";
  // What to say of a value that is no list.
  readonly unlisted: string;
}

const knownKinds = ({ named, at, property, unlisted }: KnownKindsArgs): PersonalDataKind[] => {
  if (!Array.isArray(named)) throw new ConfigurationError(`${at} ${unlisted} ${KNOWN}`);
  return named.map((kind: unknown) => {
    if (!PERSONAL_DATA_KINDS.includes(kind as PersonalDataKind)) {
      throw new ConfigurationError(
        `${at} names ${JSON.stringify(kind)} in ${property}, a kind of data Bounda does not know; it knows ${KNOWN}`,
      );
    }
    return kind as PersonalDataKind;
  });
};

export interface HoldsOfFunction {
  (args: KindsArgs): readonly PersonalDataKind[];
}

// The kinds a category's `holds` names, each once; throws `ConfigurationError` for what it cannot
// read.
export const holdsOf: HoldsOfFunction = (args) => [
  ...new Set(
    knownKinds({
      ...args,
      property: "holds",
      unlisted: "must say in holds which kinds of personal data it contains, [] for none of",
    }),
  ),
];

export interface CheckIsNotFunction {
  (args: KindsArgs): void;
}

// Throws `ConfigurationError` for an `isNot` the types refuse, for a project that skipped the type
// check: the record would say the field was found not to hold what nobody knows.
export const checkIsNot: CheckIsNotFunction = (args) => {
  knownKinds({
    ...args,
    property: "isNot",
    unlisted: "must list in isNot the kinds of personal data it does not hold, any of",
  });
};
