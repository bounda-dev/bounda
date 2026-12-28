import { hashOf, randomFrom, standInOf } from "../samples/redaction.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { literal, MIN_SUBSTRING_LENGTH } from "../shared/value-search.ts";

const TRIES = 64;
const SPARE_NUMBERS = 1_000_000_000;

// Below it a personal value found in another field is a coincidence: a country, a size, an age.
const MIN_COPY_LENGTH = 3;

const DATE =
  /^(\d{2})\d{2}-\d{2}-\d{2}(?:([T ])\d{2}:\d{2}(:\d{2})?(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/;

const isNumeric = (text: string): boolean =>
  text.trim() !== "" && Number.isFinite(Number(text)) && String(Number(text)) === text;

const dateStandIn = (
  [, century, separator, seconds, fraction, zone = ""]: RegExpExecArray,
  ordinal: number,
  salt: number,
): string => {
  const random = randomFrom(hashOf(String(ordinal), salt));
  const part = (from: number, count: number): string =>
    String(from + Math.floor(random() * count)).padStart(2, "0");
  // The century stays, since a check of a birth date turns on it; every month has 28 days.
  const day = `${century}${part(0, 100)}-${part(1, 12)}-${part(1, 28)}`;
  if (separator === undefined) return day;
  return [
    `${day}${separator}${part(0, 24)}:${part(0, 60)}`,
    seconds === undefined ? "" : `:${part(0, 60)}`,
    fraction === undefined ? "" : `.${standInOf(fraction, ordinal, salt)}`,
    zone,
  ].join("");
};

const candidateOf = (text: string, ordinal: number, salt: number, isId: boolean): string => {
  const date = DATE.exec(text);
  return date !== null && !Number.isNaN(Date.parse(text))
    ? dateStandIn(date, ordinal, salt)
    : standInOf(text, ordinal, salt, isId);
};

export interface FieldNames {
  (key: string): boolean;
}

export interface StandIns {
  /**
   * What stands in for a person's id wherever a record holds it.
   */
  person(id: string): string;
  /**
   * What stands in for a personal value: of the same form where it has one, `null` where none can
   * be made up without telling it, as for a boolean. A key of an object that `isField` does not
   * take for a field's name is a value too.
   */
  value(personal: unknown, isField: FieldNames): unknown;
  /**
   * Text no mark tells is personal, with every person's id and personal value given so far, the
   * copies it quotes included, replaced by what stands in for it.
   */
  text(clear: string): string;
  /**
   * The same of an error's message, which quotes short values too.
   */
  message(clear: string): string;
  /**
   * `text` undone: the id a stream has in the store, by the one it has in the file.
   */
  original(standIn: string): string;
  /**
   * A value no mark tells is personal, with `text` in every string and key of it, and every number
   * that is a person's id, or a personal one too long to be there by chance, replaced.
   */
  clean(clear: unknown): unknown;
}

export interface CreateStandInsFunction {
  (): StandIns;
}

type Pair = readonly [from: string, to: string];

const replacing = (pairs: readonly Pair[]): ((text: string) => string) => {
  if (pairs.length === 0) return (text) => text;
  const whole = new Map(pairs);
  const lower = new Map(pairs.map(([from, to]) => [from.toLowerCase(), to]));
  const longestFirst = pairs.map(([from]) => from).sort((a, b) => b.length - a.length);
  // Digits inside longer ones are another number.
  const anywhere = (text: string): boolean =>
    text.length >= MIN_SUBSTRING_LENGTH && !/^\d+$/.test(text);
  const inside = longestFirst.filter(anywhere).map(literal);
  const words = longestFirst.filter((text) => !anywhere(text)).map(literal);
  const pattern = new RegExp(
    [
      ...(inside.length === 0 ? [] : [`(?:${inside.join("|")})`]),
      ...(words.length === 0
        ? []
        : [`(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`]),
    ].join("|"),
    "giu",
  );
  return (text) =>
    whole.get(text) ??
    text.replace(pattern, (found) => whole.get(found) ?? lower.get(found.toLowerCase()) ?? "");
};

/**
 * What stands in for the persons and the personal values of one file: the same for the same value
 * wherever it is, made from the order in which each was given and never from the value.
 */
export const createStandIns: CreateStandInsFunction = () => {
  const persons = new Map<string, string>();
  const values = new Map<string, string | null>();
  const taken = new Set<string>();
  let replacers: Record<"text" | "message" | "original", (text: string) => string> | undefined;

  // `null` when no other text of its form is left: for a value, one that already stands in for
  // another will do.
  const made = (text: string, isId: boolean): string | null => {
    replacers = undefined;
    const ordinal = persons.size + values.size + 1;
    let repeated: string | null = null;
    for (let salt = 0; salt < TRIES; salt += 1) {
      const candidate = candidateOf(text, ordinal, salt, isId);
      // Zero is often a case of its own.
      if (candidate === text || (isNumeric(text) && (!isNumeric(candidate) || +candidate === 0)))
        continue;
      if (!taken.has(candidate)) {
        taken.add(candidate);
        return candidate;
      }
      repeated = candidate;
    }
    return isId ? null : repeated;
  };

  const person = (id: string): string => {
    const known = persons.get(id);
    if (known !== undefined) return known;
    // Two persons never share one: an id with no other of its form left takes a longer one.
    const ordinal = persons.size + 1;
    const standIn =
      made(id, true) ?? (isNumeric(id) ? String(SPARE_NUMBERS + ordinal) : `person-${ordinal}`);
    persons.set(id, standIn);
    return standIn;
  };

  const ofText = (text: string): string | null => {
    if (text === "") return text;
    const known = persons.get(text) ?? values.get(text);
    if (known !== undefined) return known;
    const standIn = made(text, false);
    values.set(text, standIn);
    return standIn;
  };

  const value = (personal: unknown, isField: FieldNames): unknown => {
    if (typeof personal === "string") return ofText(personal);
    if (typeof personal === "number") {
      const standIn = ofText(String(personal));
      return standIn === null || !isNumeric(standIn) ? null : Number(standIn);
    }
    if (Array.isArray(personal)) return personal.map((item) => value(item, isField));
    if (!isRecord(personal)) return null;
    return Object.fromEntries(
      Object.entries(personal).map(([key, item], index) => [
        isField(key) ? key : (ofText(key) ?? `key-${index + 1}`),
        value(item, isField),
      ]),
    );
  };

  const replacer = (): NonNullable<typeof replacers> => {
    if (replacers !== undefined) return replacers;
    // Nothing stands in for a copy of what has no other form to take: it goes.
    const everyValue = [...values].map(([from, to]): Pair => [from, to ?? ""]);
    const all: readonly Pair[] = [...everyValue, ...persons];
    const copied: readonly Pair[] = [
      ...everyValue.filter(([from]) => from.length >= MIN_COPY_LENGTH),
      ...persons,
    ];
    replacers = {
      text: replacing(copied),
      message: replacing(all),
      original: replacing(copied.flatMap(([from, to]) => (to === "" ? [] : [[to, from]]))),
    };
    return replacers;
  };

  const text = (clear: string): string => replacer().text(clear);

  const clean = (clear: unknown): unknown => {
    if (typeof clear === "string") return text(clear);
    if (typeof clear === "number") {
      const digits = String(clear);
      const standIn =
        persons.get(digits) ??
        (digits.length >= MIN_SUBSTRING_LENGTH ? values.get(digits) : undefined);
      return typeof standIn === "string" && isNumeric(standIn) ? Number(standIn) : clear;
    }
    if (Array.isArray(clear)) return clear.map(clean);
    if (!isRecord(clear)) return clear;
    return Object.fromEntries(Object.entries(clear).map(([key, item]) => [text(key), clean(item)]));
  };

  return {
    person,
    value,
    text,
    message: (clear) => replacer().message(clear),
    original: (standIn) => replacer().original(standIn),
    clean,
  };
};
