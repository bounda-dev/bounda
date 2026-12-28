import { hashOf, randomFrom, standInOf } from "../samples/redaction.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { MIN_SUBSTRING_LENGTH } from "../shared/value-search.ts";
import type { ValueShape } from "./value-shape.ts";

const TRIES = 64;
const SPARE_NUMBERS = 1_000_000_000;

// Below it a personal value found in another field is a coincidence: a country, a size, an age.
const MIN_COPY_LENGTH = 3;

const DATE =
  /^(\d{2})\d{2}-\d{2}-\d{2}(?:([T ])\d{2}:\d{2}(:\d{2})?(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/;

const isNumeric = (text: string): boolean =>
  text.trim() !== "" && Number.isFinite(Number(text)) && String(Number(text)) === text;

// A year of the same century, and as past or as future: a check of a birth date or of an expiry
// turns on both.
const yearsOf = (text: string, now: Date): readonly [from: number, count: number] => {
  const current = now.getUTCFullYear();
  if (text.slice(0, 2) !== String(current).slice(0, 2)) return [0, 100];
  const year = current % 100;
  const [from, count] = Date.parse(text) <= now.getTime() ? [0, year] : [year + 1, 99 - year];
  return count > 0 ? [from, count] : [0, 100];
};

const dateStandIn = (
  [text, century, separator, seconds, fraction, zone = ""]: RegExpExecArray,
  ordinal: number,
  salt: number,
  now: Date,
): string => {
  const random = randomFrom(hashOf(String(ordinal), salt));
  const part = (from: number, count: number): string =>
    String(from + Math.floor(random() * count)).padStart(2, "0");
  // Every month has 28 days.
  const day = `${century}${part(...yearsOf(text, now))}-${part(1, 12)}-${part(1, 28)}`;
  if (separator === undefined) return day;
  return [
    `${day}${separator}${part(0, 24)}:${part(0, 60)}`,
    seconds === undefined ? "" : `:${part(0, 60)}`,
    fraction === undefined ? "" : `.${standInOf(fraction, ordinal, salt)}`,
    zone,
  ].join("");
};

interface CandidateArgs {
  readonly text: string;
  readonly ordinal: number;
  readonly salt: number;
  readonly isId: boolean;
  readonly now: Date;
}

const candidateOf = ({ text, ordinal, salt, isId, now }: CandidateArgs): string => {
  const date = DATE.exec(text);
  return date !== null && !Number.isNaN(Date.parse(text))
    ? dateStandIn(date, ordinal, salt, now)
    : standInOf(text, ordinal, salt, isId);
};

export interface CreateStandInsArgs {
  /**
   * When the failure was: a date before it stands for one before it.
   */
  readonly now: Date;
}

export interface StandIns {
  /**
   * What stands in for a person's id wherever a record holds it.
   */
  person(id: string): string;
  /**
   * What stands in for a personal value: of the same form where it has one, `null` where none can
   * be made up without telling it, as for a boolean. One of a closed list gets any of the list,
   * drawn without looking at it, so it may get itself. A key that is no field's name is a value too.
   * One of a few digits is a person's id only under a `key` that names an id, as for `clean`.
   */
  value(personal: unknown, shape: ValueShape, key?: string): unknown;
  /**
   * The same for a personal value that is not in the file, so that its copies there are replaced.
   * One that others share by chance is left alone: one of a closed list, of a few digits or of
   * signs alone.
   */
  copied(personal: unknown, shape: ValueShape): void;
  /**
   * Text no mark tells is personal, with every person's id and personal value given so far, the
   * copies it quotes included, replaced by what stands in for it. For an id: one of a closed list
   * stays in it, since what stands in for it is as likely in another id of the file.
   */
  text(clear: string): string;
  /**
   * The same of an error's message, which quotes short values too.
   */
  message(clear: string): string;
  /**
   * `message` where a text is both a person's id and a value, or a value of two kinds, read as the
   * other of the two.
   */
  otherMessage(clear: string): string;
  /**
   * `text` undone: the id a stream has in the store, by the one it has in the file.
   */
  original(standIn: string): string;
  /**
   * A value no mark tells is personal, with `text` in every string and key of it, and every number
   * that is a person's id, or a personal one too long to be there by chance, replaced. A person's
   * id of a few digits is one only under a `key` that names an id: elsewhere it is a quantity. A key
   * that `shape` names as a field stays, and so does one of a closed list: they are code.
   */
  clean(clear: unknown, key?: string, shape?: ValueShape): unknown;
  /**
   * Whether a value no mark tells is personal is one all the same, or holds one as an item, rather
   * than quoting it in a longer text. One `clean` leaves as it is for its `shape` is not.
   */
  holdsValue(clear: unknown, shape?: ValueShape): boolean;
}

export interface CreateStandInsFunction {
  (args: CreateStandInsArgs): StandIns;
}

type Pair = readonly [from: string, to: string];

const FEW_DIGITS = /^\d{1,5}$/;
const DIGITS = /^\d+$/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
// From here on, digits inside longer ones are a copy with a prefix, and not another number.
const MIN_DIGITS_ANYWHERE = 9;

const ID_KEY = /(?:^|[_-])ids?$|I[dD]s?$/;

export interface NamesIdFunction {
  (key: string): boolean;
}

/**
 * Whether a field of that name holds an id: `customerId`, `order_id`, `ids`.
 */
export const namesId: NamesIdFunction = (key) => ID_KEY.test(key);

type Form = (text: string) => string;

const same: Form = (text) => text;

// A copy is not always written as the value is: without the spaces around it, its accents composed
// or apart, inside JSON or a URL, or several of these.
const FORMS: readonly Form[] = [same, (text: string) => text.trim()].flatMap((trimmed) =>
  [same, (text: string) => text.normalize("NFC"), (text: string) => text.normalize("NFD")].flatMap(
    (composed) =>
      [
        same,
        (text: string) => JSON.stringify(text).slice(1, -1),
        (text: string) => encodeURIComponent(text.toWellFormed()),
      ].map(
        (written): Form =>
          (text) =>
            written(composed(trimmed(text))),
      ),
  ),
);

const inEveryForm = (pairs: readonly Pair[]): readonly Pair[] => {
  const all = new Map(pairs);
  for (const [from, to] of pairs) {
    for (const form of FORMS) {
      const copy = form(from);
      if (copy.length >= MIN_COPY_LENGTH && !all.has(copy)) all.set(copy, form(to));
    }
  }
  return [...all];
};

const WORD_BEFORE = /[\p{L}\p{N}]$/u;
const WORD_AFTER = /^[\p{L}\p{N}]/u;
const NUMBER_BEFORE = /\p{N}$/u;
const NUMBER_AFTER = /^\p{N}/u;

// Whether what is found from `from` to `to` is a copy, and no part of another word or number.
const isApart = (text: string, from: number, to: number): boolean => {
  const found = text.slice(from, to);
  // Two units hold any character.
  const before = text.slice(Math.max(0, from - 2), from);
  const after = text.slice(to, to + 2);
  if (found.length < MIN_SUBSTRING_LENGTH) {
    return !WORD_BEFORE.test(before) && !WORD_AFTER.test(after);
  }
  if (!DIGITS.test(found) || found.length >= MIN_DIGITS_ANYWHERE) return true;
  return !NUMBER_BEFORE.test(before) && !NUMBER_AFTER.test(after);
};

// Looks each stretch of the text up by its length, so its cost does not grow with the pairs: a long
// history has thousands of them.
const replacing = (pairs: readonly Pair[]): ((text: string) => string) => {
  if (pairs.length === 0) return (text) => text;
  const whole = new Map(pairs);
  const lower = new Map(pairs.map(([from, to]) => [from.toLowerCase(), to]));
  const longestFirst = [...new Set(pairs.map(([from]) => from.length))].sort((a, b) => b - a);
  return (text) => {
    const known = whole.get(text);
    if (known !== undefined) return known;
    const copyAt = (at: number): readonly [length: number, standIn: string] | null => {
      for (const length of longestFirst) {
        if (at + length > text.length) continue;
        const found = text.slice(at, at + length);
        const standIn = whole.get(found) ?? lower.get(found.toLowerCase());
        if (standIn !== undefined && isApart(text, at, at + length)) return [length, standIn];
      }
      return null;
    };
    let replaced = "";
    let at = 0;
    while (at < text.length) {
      const copy = copyAt(at);
      replaced += copy === null ? text[at] : copy[1];
      at += copy === null ? 1 : copy[0];
    }
    return replaced;
  };
};

/**
 * What stands in for the persons and the personal values of one file: the same for the same value
 * wherever it is, made from the order in which each was given and never from the value.
 */
export const createStandIns: CreateStandInsFunction = ({ now }) => {
  const persons = new Map<string, string>();
  const values = new Map<string, string | null>();
  // What stands in for each value of a closed list, by the list.
  const listed = new Map<string, Map<string, string>>();
  const taken = new Set<string>();
  let replacers:
    | Record<"text" | "beside" | "message" | "otherMessage" | "original", (text: string) => string>
    | undefined;

  // `null` when no other text of its form is left: for a value, one that already stands in for
  // another will do.
  const made = (text: string, isId: boolean): string | null => {
    replacers = undefined;
    const ordinal = persons.size + values.size + 1;
    let repeated: string | null = null;
    for (let salt = 0; salt < TRIES; salt += 1) {
      const candidate = candidateOf({ text, ordinal, salt, isId, now });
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
    // Two persons never share one: an id with no other of its form left takes a longer one, and so
    // does one of a few digits, whose every other may be the id of something else in the file.
    const ordinal = persons.size + 1;
    const spare = String(SPARE_NUMBERS + ordinal);
    const isShort = FEW_DIGITS.test(id);
    if (isShort) replacers = undefined;
    const standIn = isShort
      ? spare
      : (made(id, true) ?? (isNumeric(id) ? spare : `person-${ordinal}`));
    persons.set(id, standIn);
    return standIn;
  };

  const ofText = (text: string, key: string): string | null => {
    if (text === "") return text;
    const isPerson = !FEW_DIGITS.test(text) || namesId(key);
    const known = (isPerson ? persons.get(text) : undefined) ?? values.get(text);
    if (known !== undefined) return known;
    const standIn = made(text, false);
    values.set(text, standIn);
    return standIn;
  };

  const ofList = (text: string, list: readonly string[]): string => {
    const key = JSON.stringify(list);
    const given = listed.get(key) ?? new Map<string, string>();
    listed.set(key, given);
    const known = given.get(text);
    if (known !== undefined) return known;
    const used = new Set(given.values());
    const left = list.filter((member) => !used.has(member));
    // By the order alone: one that is never the value would tell the value of a list of two.
    const random = randomFrom(hashOf(key, given.size));
    const standIn = left[Math.floor(random() * left.length)] ?? text;
    given.set(text, standIn);
    replacers = undefined;
    return standIn;
  };

  const value = (personal: unknown, shape: ValueShape, key = ""): unknown => {
    if (typeof personal === "string") {
      return shape.list?.includes(personal) === true
        ? ofList(personal, shape.list)
        : ofText(personal, key);
    }
    if (typeof personal === "number") {
      const standIn = ofText(String(personal), key);
      return standIn === null || !isNumeric(standIn) ? null : Number(standIn);
    }
    if (Array.isArray(personal))
      return personal.map((item, index) => value(item, shape.item(index), key));
    if (!isRecord(personal)) return null;
    return Object.fromEntries(
      Object.entries(personal).map(([name, item], index) => [
        shape.isField(name) ? name : (ofText(name, "") ?? `key-${index + 1}`),
        value(item, shape.at(name), name),
      ]),
    );
  };

  const copied = (personal: unknown, shape: ValueShape): void => {
    if (typeof personal === "string" || typeof personal === "number") {
      const text = String(personal);
      const isShared =
        text.length < MIN_COPY_LENGTH || FEW_DIGITS.test(text) || !LETTER_OR_DIGIT.test(text);
      if (!isShared && shape.list?.includes(text) !== true) ofText(text, "");
    } else if (Array.isArray(personal)) {
      for (const [index, item] of personal.entries()) copied(item, shape.item(index));
    } else if (isRecord(personal)) {
      for (const [name, item] of Object.entries(personal)) {
        if (!shape.isField(name)) copied(name, shape.at(name));
        copied(item, shape.at(name));
      }
    }
  };

  const replacer = (): NonNullable<typeof replacers> => {
    if (replacers !== undefined) return replacers;
    // Nothing stands in for a copy of what has no other form to take: it goes.
    const drawn: readonly Pair[] = [...listed.values()].flatMap((given) => [...given]);
    const made = [...values].map(([from, to]): Pair => [from, to ?? ""]);
    const isCopied = ([from]: Pair): boolean => from.length >= MIN_COPY_LENGTH;
    const short = [...persons].filter(([id]) => FEW_DIGITS.test(id));
    const long = [...persons].filter(([id]) => !FEW_DIGITS.test(id));
    const inIds = [...inEveryForm([...made.filter(isCopied), ...long]), ...short];
    replacers = {
      text: replacing(inIds),
      beside: replacing(
        inEveryForm([...drawn.filter(isCopied), ...made.filter(isCopied), ...long]),
      ),
      message: replacing([...drawn, ...made, ...persons]),
      otherMessage: replacing([...persons, ...made, ...drawn.toReversed()]),
      // The last of two alike wins: the id as given, and not a form of it that reads the same.
      original: replacing(
        [...inIds, ...made.filter(isCopied), ...long].flatMap(([from, to]) =>
          to === "" ? [] : [[to, from]],
        ),
      ),
    };
    return replacers;
  };

  const text = (clear: string): string => replacer().text(clear);

  const clean = (clear: unknown, key = "", shape?: ValueShape): unknown => {
    const isId = namesId(key);
    if (typeof clear === "string" && shape?.list?.includes(clear) === true) return clear;
    if (typeof clear === "string") return isId ? text(clear) : replacer().beside(clear);
    if (typeof clear === "number") {
      const digits = String(clear);
      const standIn =
        (isId || !FEW_DIGITS.test(digits) ? persons.get(digits) : undefined) ??
        (digits.length >= MIN_SUBSTRING_LENGTH ? values.get(digits) : undefined);
      return typeof standIn === "string" && isNumeric(standIn) ? Number(standIn) : clear;
    }
    if (Array.isArray(clear))
      return clear.map((item, index) => clean(item, key, shape?.item(index)));
    if (!isRecord(clear)) return clear;
    return Object.fromEntries(
      Object.entries(clear).map(([name, item]) => [
        shape?.isField(name) === true ? name : replacer().beside(name),
        clean(item, name, shape?.at(name)),
      ]),
    );
  };

  const holdsValue = (clear: unknown, shape?: ValueShape): boolean => {
    if (typeof clear === "string" || typeof clear === "number") {
      const text = String(clear);
      const isValue = values.has(text) || [...listed.values()].some((given) => given.has(text));
      return isValue && !persons.has(text) && clean(clear, "", shape) !== clear;
    }
    if (Array.isArray(clear)) return clear.some((item, at) => holdsValue(item, shape?.item(at)));
    if (!isRecord(clear)) return false;
    return Object.entries(clear).some(([name, item]) => holdsValue(item, shape?.at(name)));
  };

  return {
    person,
    value,
    copied,
    text,
    message: (clear) => replacer().message(clear),
    otherMessage: (clear) => replacer().otherMessage(clear),
    original: (standIn) => replacer().original(standIn),
    clean,
    holdsValue,
  };
};
