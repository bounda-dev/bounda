import { isSealed } from "../personal-data/crypto.ts";

export interface RedactArgs {
  readonly value: unknown;
  /** The person ids the record the value belongs to names. */
  readonly persons: readonly string[];
}

export interface RedactFunction {
  (args: RedactArgs): unknown;
}

export interface CreateRedactorFunction {
  (): RedactFunction;
}

const UUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-([0-9a-fA-F])[0-9a-fA-F]{3}-([0-9a-fA-F])[0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const UUID_VERSION_AT = 14;
const UUID_VARIANT_AT = 19;

export const hashOf = (text: string, salt: number): number => {
  let hash = 0x811c9dc5 ^ salt;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  return hash >>> 0;
};

export const randomFrom = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000;
  };
};

const pick = (alphabet: string, random: () => number): string =>
  alphabet[Math.floor(random() * alphabet.length)] ?? alphabet[0] ?? "";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const HEX = /^[0-9a-f]+$/i;
const CUID = /^c[0-9a-z]{24}$/;
const TYPEID = /^([a-z]+_)[0-7][0-9a-hjkmnp-tv-z]{25}$/;
// A type tag such as `cus_` before a base62 id: a long enough alphanumeric run, mixed case.
const TAGGED = /^([a-z]{1,8}_)(?=[0-9A-Za-z]{12,}$)(?=[0-9A-Za-z]*[a-z])(?=[0-9A-Za-z]*[A-Z])/;

const DIGITS = "0123456789";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const UPPER = LOWER.toUpperCase();
const HEX_LOWER = "abcdef";
const HEX_UPPER = "ABCDEF";
const CROCKFORD_LOWER = "abcdefghjkmnpqrstvwxyz";
const CROCKFORD_UPPER = CROCKFORD_LOWER.toUpperCase();
const ULID_FIRST = "01234567";

type Alphabet = "free" | "hex" | "crockford";

const lettersOf = (alphabet: Alphabet, upper: boolean): string => {
  if (alphabet === "hex") return upper ? HEX_UPPER : HEX_LOWER;
  if (alphabet === "crockford") return upper ? CROCKFORD_UPPER : CROCKFORD_LOWER;
  return upper ? UPPER : LOWER;
};

const CLASSES = [/\p{Ll}/u, /\p{Lu}/u, /\p{L}/u, /\p{M}/u, /\p{N}/u];
const DRAWS = 64;

// How many characters around one hold its script: an alphabet, or the thousands of Han and Hangul.
const scriptSpan = (code: number): number => (code >= 0x3400 ? 0x1000 : 0x40);

// For a letter, a mark or a digit outside ASCII, another of its class and its script.
const neighbourOf = (char: string, random: () => number): string => {
  const of = CLASSES.find((each) => each.test(char));
  if (of === undefined) return char;
  const code = char.codePointAt(0) ?? 0;
  const span = scriptSpan(code);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    const candidate = String.fromCodePoint(code - (code % span) + Math.floor(random() * span));
    if (of.test(candidate)) return candidate;
  }
  return char;
};

const standInChar = (char: string, random: () => number, alphabet: Alphabet): string => {
  if (/[0-9]/.test(char)) return pick(DIGITS, random);
  if (/[a-z]/.test(char)) return pick(lettersOf(alphabet, false), random);
  if (/[A-Z]/.test(char)) return pick(lettersOf(alphabet, true), random);
  return neighbourOf(char, random);
};

interface Form {
  readonly alphabet: Alphabet;
  /** How many leading characters stay as they are. */
  readonly kept: number;
  /** Index of a Crockford character that must stay in 0-7, when there is one. */
  readonly bounded?: number | undefined;
}

const FREE: Form = { alphabet: "free", kept: 0 };

const formOf = (id: string): Form => {
  if (UUID.test(id)) return { alphabet: "hex", kept: 0 };
  // An all-hex id of ULID length stays hex, which both `z.hex()` and `z.ulid()` accept.
  if (ULID.test(id)) return { alphabet: HEX.test(id) ? "hex" : "crockford", kept: 0, bounded: 0 };
  const typeId = TYPEID.exec(id)?.[1];
  if (typeId !== undefined) {
    return { alphabet: "crockford", kept: typeId.length, bounded: typeId.length };
  }
  if (CUID.test(id)) return { alphabet: "free", kept: 1 };
  return {
    alphabet: HEX.test(id) ? "hex" : "free",
    kept: TAGGED.exec(id)?.[1]?.length ?? 0,
  };
};

export interface StandInOfFunction {
  (text: string, ordinal: number, salt: number, isId?: boolean): string;
}

/**
 * A text of the same form as `text`, the same for the same ordinal and salt. Only of an id is a
 * prefix that tags its type kept: at the head of any other text it is part of the value.
 */
export const standInOf: StandInOfFunction = (id, ordinal, salt, isId = true) => {
  // Seeded by the ordinal, never by the id, so a stand-in carries nothing of the real value.
  const random = randomFrom(hashOf(String(ordinal), salt));
  const { alphabet, kept, bounded } = isId || UUID.test(id) || ULID.test(id) ? formOf(id) : FREE;
  const uuid = UUID.test(id);
  return [...id]
    .map((char, index) => {
      if (index < kept) return char;
      if (uuid && (index === UUID_VERSION_AT || index === UUID_VARIANT_AT)) return char;
      if (bounded !== undefined && index === bounded) return pick(ULID_FIRST, random);
      return standInChar(char, random, alphabet);
    })
    .join("");
};

/**
 * A redactor for one file: sealed envelopes become `null`, as a forgotten read gives them, and a
 * person id becomes a stand-in of the same form (length, separators, character classes, a type tag
 * such as `cus_` before a base62 id, a cuid's leading `c`, the alphabet of a UUID, ULID or hex id,
 * a TypeID's prefix and alphabet, a UUID's version and variant), the same one wherever the file
 * names it. A number equal to a person id becomes the id's ordinal, the order in which the file
 * named it.
 */
export const createRedactor: CreateRedactorFunction = () => {
  const standIns = new Map<string, string>();
  const taken = new Set<string>();
  const ordinals = new Map<string, number>();

  const standInFor = (id: string): string => {
    const known = standIns.get(id);
    if (known !== undefined) return known;
    const ordinal = ordinals.size + 1;
    let salt = 0;
    let candidate = standInOf(id, ordinal, salt);
    // An id with no digit or letter in it (only separators) can never differ, so the cap ends the
    // loop and it stays as it is; a one-character id may likewise end repeating a stand-in or itself.
    while ((candidate === id || taken.has(candidate)) && salt < 64) {
      salt += 1;
      candidate = standInOf(id, ordinal, salt);
    }
    standIns.set(id, candidate);
    taken.add(candidate);
    ordinals.set(id, ordinal);
    return candidate;
  };

  const walk = (value: unknown, persons: ReadonlySet<string>): unknown => {
    if (isSealed(value)) return null;
    if (typeof value === "string") return persons.has(value) ? standInFor(value) : value;
    if (typeof value === "number") {
      const id = String(value);
      if (!persons.has(id)) return value;
      standInFor(id);
      return ordinals.get(id) ?? value;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, persons));
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, walk(item, persons)]),
      );
    }
    return value;
  };

  return ({ value, persons }) => {
    for (const id of persons) standInFor(id);
    return walk(value, new Set(persons));
  };
};
