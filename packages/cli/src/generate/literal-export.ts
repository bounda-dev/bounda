// What a module exports under a name, as far as the generator reads it: not at all, as something
// it cannot read without running the module, or as a string literal or an array of them.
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

const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/y;

// Where the string literal at `from` ends, `null` when none starts there.
const stringEnd = (code: string, from: number): number | null => {
  STRING.lastIndex = from;
  return STRING.exec(code) === null ? null : STRING.lastIndex;
};

// A string literal read as written: one with an escape or a template's `${}` is no name to read.
const stringAt = (code: string, from: number): Parsed<string> | null => {
  const end = stringEnd(code, from);
  if (end === null) return null;
  const value = code.slice(from + 1, end - 1);
  if (value.includes("\\") || (code[from] === "`" && value.includes("${"))) return null;
  return { value, end };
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

const DECLARATION = /^export\s+(?:const|let|var)\s+/gm;
const STATEMENT_START = /^\n\s*(?:export|import|const|let|var|function|class|type|interface)\b/;
const OPENING = new Set(["(", "[", "{"]);
const CLOSING = new Set([")", "]", "}"]);

// Whether an exported declaration names `name` past its first declarator, `export const a = 1,
// on = "X"`, or in a destructuring pattern, `export const { on } = triggers`: either exports it.
const declaredOtherwise = (code: string, name: string): boolean => {
  for (const match of code.matchAll(DECLARATION)) {
    let depth = 0;
    // Before the `=` of a declarator, where its names are.
    let naming = true;
    for (let at = match.index + match[0].length; at < code.length; ) {
      const char = code[at] as string;
      if (depth === 0 && (char === ";" || STATEMENT_START.test(code.slice(at)))) break;
      const string = QUOTES.has(char) ? stringEnd(code, at) : null;
      const word = naming ? /^[A-Za-z_$][\w$]*/.exec(code.slice(at))?.[0] : undefined;
      if (word === name) return true;
      if (OPENING.has(char)) depth += 1;
      else if (CLOSING.has(char)) depth -= 1;
      else if (depth === 0 && char === "=") naming = false;
      else if (depth === 0 && char === ",") naming = true;
      at = string ?? at + (word?.length ?? 1);
    }
  }
  return false;
};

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

// Reads, without running the module, what it exports as `name`: a string literal, or an array of
// string literals, declared with `const` and optionally followed by `as const` or `satisfies` a
// type. Anything else it exports under that name is `computed`.
export const exportedLiteralOf: ExportedLiteralOfFunction = (source, name) => {
  const code = withoutComments(source);
  const declared = new RegExp(
    `^export\\s+const\\s+${escapeRegExp(name)}\\s*(?::[^=]*)?=`,
    "m",
  ).exec(code);
  if (declared !== null) return literalAt(code, declared.index + declared[0].length);
  if (OTHER_DECLARATION(name).test(code) || declaredOtherwise(code, name)) {
    return { kind: "computed" };
  }
  const local = listedLocal(code, name);
  if (local === undefined) return { kind: "absent" };
  if (local === null) return { kind: "computed" };
  const declaration = constDeclaration(local).exec(code);
  return declaration === null
    ? { kind: "computed" }
    : literalAt(code, declaration.index + declaration[0].length);
};
