/**
 * Below this length a value is matched as a whole word, never inside a longer one: `Ana` inside
 * `Banana` or `metadata` is a coincidence, not her name.
 */
export const MIN_SUBSTRING_LENGTH = 6;

export interface Needle {
  readonly value: string;
  readonly lower: string;
  readonly word: RegExp | null;
  /**
   * Whether it is a JSON document held as text, looked for whole. One without a text or a number in
   * it is not: it says nothing of anyone, and turns up anywhere.
   */
  readonly document: boolean;
}

export interface NeedlesOfArgs {
  readonly values: readonly unknown[];
  /**
   * Never searched: ids stay by design, so a value equal to a person's id is everywhere.
   */
  readonly personId: string | readonly string[];
}

export interface NeedlesOfFunction {
  (args: NeedlesOfArgs): readonly Needle[];
}

export interface LiteralFunction {
  (text: string): string;
}

// `text` as a pattern that matches it alone.
export const literal: LiteralFunction = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const leavesOf = (value: unknown, into: string[]): void => {
  if (typeof value === "string") into.push(value);
  else if (typeof value === "number" || typeof value === "bigint") into.push(String(value));
  else if (Array.isArray(value)) for (const item of value) leavesOf(item, into);
  else if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    for (const item of Object.values(value)) leavesOf(item, into);
  } else if (value instanceof Date) into.push(value.toISOString());
};

export interface WordPatternFunction {
  (text: string, flags: string): RegExp;
}

// The text as a word of its own, never inside another.
export const wordPattern: WordPatternFunction = (text, flags) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${literal(text)}(?![\\p{L}\\p{N}])`, flags);

/**
 * The texts to look for: every string and number in `values`, however deep, once each whatever
 * its case. Object keys are a schema's, not a person's, so only values count. A JSON document held
 * as text is one text: a word in it, a country or a status, is not the value.
 */
export const needlesOf: NeedlesOfFunction = ({ values, personId }) => {
  const leaves: string[] = [];
  for (const value of values) leavesOf(value, leaves);
  const ids = new Set(
    (typeof personId === "string" ? [personId] : personId).map((id) => id.toLowerCase()),
  );
  const byLower = new Map<string, Needle>();
  for (const value of leaves) {
    const lower = value.toLowerCase();
    if (lower.trim() === "" || ids.has(lower) || byLower.has(lower)) continue;
    byLower.set(lower, {
      value,
      lower,
      word: value.length < MIN_SUBSTRING_LENGTH ? wordPattern(value, "iu") : null,
      document: isDocument(value),
    });
  }
  return [...byLower.values()];
};

/**
 * A text found somewhere, with the path to it from where the search began.
 */
export interface Leaf {
  readonly path: readonly string[];
  readonly text: string;
  readonly lower: string;
  /**
   * Key material or ciphertext: compared whole, never searched inside.
   */
  readonly opaque: boolean;
  /**
   * Set on a whole JSON document held as text, whose parts are leaves of their own: compared whole.
   */
  readonly document?: true;
}

// What a sealed value holds besides the person's id: a fingerprint, a nonce and the ciphertext.
const ENVELOPE_OPAQUE = new Set(["key", "iv", "data"]);
const OPAQUE_NAMES = new Set(["fingerprint", "fingerprints"]);

const decoder = new TextDecoder();

const isEnvelope = (value: Record<string, unknown>): boolean => {
  const envelope: unknown = value.$personal;
  return typeof envelope === "object" && envelope !== null && !Array.isArray(envelope);
};

export interface ParsedJsonFunction {
  (text: string): unknown;
}

// The object or list a text holds as JSON, `undefined` for any other text.
export const parsedJson: ParsedJsonFunction = (text) => {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

// Without recursion: a person's text may nest deeper than the stack.
const isDocument = (text: string): boolean => {
  const pending = [parsedJson(text)];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "number") return true;
    if (typeof value === "string" && value.trim() !== "") return true;
    if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  return false;
};

const walk = (
  value: unknown,
  path: readonly string[],
  opaque: boolean,
  into: Leaf[],
  seen: WeakSet<object>,
): void => {
  if (value === null || value === undefined || typeof value === "boolean") return;
  if (typeof value === "string") {
    const parsed = opaque ? undefined : parsedJson(value);
    const leaf = { path, text: value, lower: value.toLowerCase(), opaque };
    if (parsed === undefined) {
      into.push(leaf);
      return;
    }
    into.push({ ...leaf, document: true });
    walk(parsed, path, opaque, into, seen);
    return;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const text = String(value);
    into.push({ path, text, lower: text, opaque });
    return;
  }
  if (typeof value !== "object") return;
  if (value instanceof Date) {
    const text = Number.isNaN(value.getTime()) ? "" : value.toISOString();
    into.push({ path, text, lower: text.toLowerCase(), opaque });
    return;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    walk(decoder.decode(bytes), path, opaque, into, seen);
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walk(item, [...path, `[${index}]`], opaque, into, seen);
    });
    return;
  }
  const record = value as Record<string, unknown>;
  if (isEnvelope(record)) {
    const envelope = record.$personal as Record<string, unknown>;
    for (const [field, inner] of Object.entries(envelope)) {
      walk(inner, [...path, "$personal", field], opaque || ENVELOPE_OPAQUE.has(field), into, seen);
    }
    return;
  }
  for (const [field, inner] of Object.entries(record)) {
    into.push({ path: [...path, field], text: field, lower: field.toLowerCase(), opaque });
    walk(inner, [...path, field], opaque || OPAQUE_NAMES.has(field), into, seen);
  }
};

export interface LeavesInFunction {
  (value: unknown, opaque?: boolean): readonly Leaf[];
}

/**
 * Every text in `value`, however deep, a JSON document held as text included, whole and by its
 * parts. An object's keys are texts too, since a map may be keyed by a person's value.
 */
export const leavesIn: LeavesInFunction = (value, opaque = false) => {
  const into: Leaf[] = [];
  walk(value, [], opaque, into, new WeakSet());
  return into;
};

export interface MatchesFunction {
  (needle: Needle, leaf: Leaf): boolean;
}

export const matches: MatchesFunction = (needle, { text, lower, opaque, document }) => {
  if (document) return needle.document && lower === needle.lower;
  if (opaque) return lower === needle.lower;
  if (needle.word !== null) return needle.word.test(text);
  return lower.includes(needle.lower);
};

export interface CanonicalJsonFunction {
  (value: unknown): unknown;
}

// Object keys in code-unit order at every depth, so two equal JSON values compare and index alike.
export const canonicalJson: CanonicalJsonFunction = (value) => {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value !== "object" || value === null || value instanceof Date) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((key) => [key, canonicalJson(Reflect.get(value, key))]),
  );
};

export interface SameValueTextFunction {
  (value: unknown): string;
}

// What tells two values apart as JSON keeps them: a date as its ISO string, object keys in any
// order alike.
export const sameValueText: SameValueTextFunction = (value) =>
  JSON.stringify(canonicalJson(value)) ?? "undefined";
