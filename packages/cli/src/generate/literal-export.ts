/**
 * What a module exports under a name, as far as the generator reads it: not at all, as something
 * it cannot read without running the module, or as a string literal or an array of them.
 */
export type ExportedLiteral =
  | { readonly kind: "absent" }
  | { readonly kind: "computed" }
  | { readonly kind: "literal"; readonly value: string | readonly string[] };

export interface ExportedLiteralOfFunction {
  (source: string, name: string): ExportedLiteral;
}

// String literals first, so that a `//` or `/*` inside one is kept; comments become a space.
const TOKENS =
  /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const withoutComments = (source: string): string =>
  source.replace(TOKENS, (token) => (token.startsWith("/") ? " " : token));

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const QUOTES = new Set(['"', "'", "`"]);

interface Parsed<T> {
  readonly value: T;
  readonly end: number;
}

const skipBlank = (code: string, from: number): number => {
  let at = from;
  while (at < code.length && /\s/.test(code[at] as string)) at += 1;
  return at;
};

const stringAt = (code: string, from: number): Parsed<string> | null => {
  const quote = code[from];
  if (quote === undefined || !QUOTES.has(quote)) return null;
  const close = code.indexOf(quote, from + 1);
  if (close === -1) return null;
  const value = code.slice(from + 1, close);
  if (quote === "`" && value.includes("${")) return null;
  return { value, end: close + 1 };
};

const arrayAt = (code: string, from: number): Parsed<readonly string[]> | null => {
  if (code[from] !== "[") return null;
  const values: string[] = [];
  let at = skipBlank(code, from + 1);
  while (code[at] !== "]") {
    const element = stringAt(code, at);
    if (element === null) return null;
    values.push(element.value);
    at = skipBlank(code, element.end);
    if (code[at] === ",") at = skipBlank(code, at + 1);
    else if (code[at] !== "]") return null;
  }
  return { value: values, end: at + 1 };
};

// What may follow the literal to the end of its statement: `as const`, `satisfies` a type, or an
// `as` cast, and no operator that would make it part of a larger expression.
const TYPE_CLAUSE = /^(?:as|satisfies)\b[^;\n]*/;
const CONTINUATION = /^(?:[.?+\-*/%|&^,[(<>=!]|(?:in|instanceof)\b)/;

const endsStatement = (code: string, from: number): boolean => {
  let at = from;
  let crossedLine = false;
  for (;;) {
    const next = skipBlank(code, at);
    crossedLine ||= code.slice(at, next).includes("\n");
    const clause = TYPE_CLAUSE.exec(code.slice(next));
    if (clause === null) {
      at = next;
      break;
    }
    at = next + clause[0].length;
  }
  if (at >= code.length || code[at] === ";") return true;
  return crossedLine && !CONTINUATION.test(code.slice(at));
};

const literalAt = (code: string, from: number): ExportedLiteral => {
  const start = skipBlank(code, from);
  const parsed = stringAt(code, start) ?? arrayAt(code, start);
  return parsed !== null && endsStatement(code, parsed.end)
    ? { kind: "literal", value: parsed.value }
    : { kind: "computed" };
};

// A `const` declaration of `local`, exported or not, up to its `=`; a type annotation is skipped.
const constDeclaration = (local: string): RegExp =>
  new RegExp(`^[ \\t]*(?:export\\s+)?const\\s+${escapeRegExp(local)}\\s*(?::[^=]*)?=`, "m");

const OTHER_DECLARATION = (name: string): RegExp =>
  new RegExp(
    `^export\\s+(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:let|var|function\\*?|class|enum)\\s+${escapeRegExp(name)}\\b`,
    "m",
  );

const LISTED = /^export\s*\{([^}]*)\}(\s*from\b)?/gm;

// The local name a list exports as `name`, `null` for a re-export from another module, and
// `undefined` when no list exports it.
const listedLocal = (code: string, name: string): string | null | undefined => {
  for (const match of code.matchAll(LISTED)) {
    for (const entry of (match[1] ?? "").split(",").map((part) => part.trim())) {
      if (entry === "" || entry.startsWith("type ")) continue;
      const [local, exported = local] = entry.split(/\s+as\s+/);
      if (exported !== name || local === undefined) continue;
      return match[2] === undefined ? local : null;
    }
  }
  return undefined;
};

/**
 * Reads, without running the module, what it exports as `name`: a string literal, or an array of
 * string literals, declared with `const` and optionally followed by `as const` or `satisfies` a
 * type. Anything else it exports under that name is `computed`.
 */
export const exportedLiteralOf: ExportedLiteralOfFunction = (source, name) => {
  const code = withoutComments(source);
  const declared = new RegExp(
    `^export\\s+const\\s+${escapeRegExp(name)}\\s*(?::[^=]*)?=`,
    "m",
  ).exec(code);
  if (declared !== null) return literalAt(code, declared.index + declared[0].length);
  if (OTHER_DECLARATION(name).test(code)) return { kind: "computed" };
  const local = listedLocal(code, name);
  if (local === undefined) return { kind: "absent" };
  if (local === null) return { kind: "computed" };
  const declaration = constDeclaration(local).exec(code);
  return declaration === null
    ? { kind: "computed" }
    : literalAt(code, declaration.index + declaration[0].length);
};
