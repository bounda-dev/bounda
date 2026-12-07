// A TypeScript module as tokens, as far as the generator reads one: no comment and no white space,
// and every string, template and regular expression literal a single token, a template's `${}`
// included.

export type TokenKind = "name" | "string" | "template" | "number" | "regex" | "punctuator";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  // The string a string or template literal evaluates to, when that is its text between the
  // quotes: `null` for one with an escape or a `${}`, for any other token, and for a template
  // holding a carriage return, which it reads as a line feed.
  readonly value: string | null;
  // Whether a line break comes before it, where a statement may end without a `;`.
  readonly newline: boolean;
}

export interface TokenizeFunction {
  (source: string): readonly Token[];
}

// `\s` takes a byte order mark too, so one at the start is white space.
const BLANK = /\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const HASHBANG = /#![^\n\r\u2028\u2029]*/y;
const NAME = /#?[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/uy;
const NUMBER =
  /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
const STRING = /"(?:[^"\\\n\r]|\\(?:\r\n|[\s\S]))*"?|'(?:[^'\\\n\r]|\\(?:\r\n|[\s\S]))*'?/y;
const REGEX =
  /\/(?:[^\\/[\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029]|\[(?:[^\\\]\n\r\u2028\u2029]|\\[^\n\r\u2028\u2029])*\])+\/[A-Za-z]*/y;
// What follows a regular expression that starts a statement, past white space on its line: a member
// access, an element access, a `;`, a comment or the end of the line, where a division goes on with
// its divisor. A divisor that starts with `[` or `.5` is the rarer case, and read wrong.
const STATEMENT_REGEX_FOLLOWED = /[^\S\n\r\u2028\u2029]*(?:[.;[\n\r\u2028\u2029]|\/[/*]|$)/y;
// `<` and `>` stand alone, so that `Array<Array<string>>` closes twice and `Map<string>=` assigns.
const PUNCTUATOR =
  /\.\.\.|\?\.(?!\d)|[=!]==?|=>|\*\*|&&|\|\||\?\?|\+\+|--|[-+*%&|^]=|[{}()[\];,<>~?:.@=!/+\-*%&|^]/y;

// After these a `/` divides; after any other punctuator but `)`, `}` and `>`, which may end an
// operand or not, it starts a regular expression.
const OPERAND_ENDS: ReadonlySet<string> = new Set(["]", "++", "--"]);
// What a `{` opens a block after, where it opens an object or a type anywhere else that no operand
// comes before; the start of the code is `undefined`.
const BLOCK_AFTER: ReadonlySet<string | undefined> = new Set([
  undefined,
  ")",
  ";",
  "{",
  "}",
  "=>",
  "else",
]);
// After these words a `/` starts a regular expression, unless a `.` or `?.` makes them a property;
// after any other name it divides.
const REGEX_AFTER_WORDS: ReadonlySet<string> = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
  "default",
  "extends",
]);

// Words whose parenthesized head a statement follows, so that a `/` after its `)` starts a regular
// expression: `if (note) /[(]/.test(note)`. It takes the text of a token that may not be there.
const HEAD_WORDS: ReadonlySet<string | undefined> = new Set(["if", "while", "for"]);

const isMember = (token: Token | undefined): boolean => token?.text === "." || token?.text === "?.";

// Whether a `(` after `tokens` opens a statement's head, `for await (` included.
const opensHead = (tokens: readonly Token[]): boolean => {
  const word = tokens.at(-1)?.text === "await" ? tokens.length - 2 : tokens.length - 1;
  return HEAD_WORDS.has(tokens[word]?.text) && !isMember(tokens[word - 1]);
};

const matchEnd = (pattern: RegExp, source: string, at: number): number | null => {
  pattern.lastIndex = at;
  return pattern.exec(source) === null ? null : pattern.lastIndex;
};

interface Scanned {
  readonly tokens: readonly Token[];
  readonly end: number;
}

interface Template {
  readonly end: number;
  readonly value: string | null;
}

const stringValue = (text: string): string | null => {
  const closed = text.length > 1 && text.endsWith(text.charAt(0));
  return closed && !text.includes("\\") ? text.slice(1, -1) : null;
};

// Scans code from `from` and, when `closing`, stops past the `}` that closes a template's `${`.
const scan = (source: string, from: number, closing: boolean): Scanned => {
  const tokens: Token[] = [];
  // For each `(` still open, whether it opens a statement's head.
  const heads: boolean[] = [];
  // For each `{` still open, whether it opens an object or a type, whose `}` ends an operand, rather
  // than a block, after which a statement starts.
  const braces: boolean[] = [];
  // For each `<` not yet closed, whether an operand comes before it: one that none does opens a type
  // assertion, `<RegExp>/[(]/`, or an arrow's type parameters, whose `>` ends no operand, where
  // type arguments' `>` does: `as Cents<2> / 100`. Nothing compares with a regular expression.
  const angles: boolean[] = [];
  let at = from === 0 ? (matchEnd(HASHBANG, source, 0) ?? 0) : from;
  let newline = false;
  // Whether the last token ends an operand, after which a `/` divides.
  let operand = false;
  const push = (kind: TokenKind, end: number, ends: boolean, value: string | null = null): void => {
    tokens.push({ kind, text: source.slice(at, end), value, newline });
    operand = ends;
    newline = false;
    at = end;
  };
  const endsOperand = (punctuator: string): boolean => {
    if (punctuator === ")") return heads.pop() !== true;
    if (punctuator === "}") return braces.pop() === true;
    if (punctuator === ">") return angles.pop() !== false;
    // On an operand's line a `!` asserts it non-null; after a line break it starts a statement.
    if (punctuator === "!") return operand && !newline;
    return OPERAND_ENDS.has(punctuator);
  };
  while (at < source.length) {
    const blank = matchEnd(BLANK, source, at);
    if (blank !== null) {
      newline ||= LINE_BREAK.test(source.slice(at, blank));
      at = blank;
      continue;
    }
    const char = source.charAt(at);
    if (char === "`") {
      const template = templateAt(source, at);
      push("template", template.end, true, template.value);
      continue;
    }
    const string = matchEnd(STRING, source, at);
    if (string !== null) {
      push("string", string, true, stringValue(source.slice(at, string)));
      continue;
    }
    const name = matchEnd(NAME, source, at);
    if (name !== null) {
      const word = source.slice(at, name);
      push("name", name, isMember(tokens.at(-1)) || !REGEX_AFTER_WORDS.has(word));
      continue;
    }
    const number = matchEnd(NUMBER, source, at);
    if (number !== null) {
      push("number", number, true);
      continue;
    }
    // After an operand a `/` divides; first on its line, though, it may start a statement after a
    // type, a block or an import, which tokens cannot tell from an expression, and it does when a
    // regular expression closes on the line followed as one that starts a statement is.
    const regex = operand && !newline ? null : matchEnd(REGEX, source, at);
    if (
      regex !== null &&
      (!operand || matchEnd(STATEMENT_REGEX_FOLLOWED, source, regex) !== null)
    ) {
      push("regex", regex, true);
      continue;
    }
    const end = matchEnd(PUNCTUATOR, source, at) ?? at + 1;
    if (closing && char === "}" && braces.length === 0) return { tokens, end: at + 1 };
    if (char === "(") heads.push(opensHead(tokens));
    if (char === "{") braces.push(!operand && !BLOCK_AFTER.has(tokens.at(-1)?.text));
    if (char === "<") angles.push(operand);
    push("punctuator", end, endsOperand(source.slice(at, end)));
  }
  return { tokens, end: at };
};

// A placeholder's code is scanned only to find where it closes, past the strings, templates and
// braces it holds.
const templateAt = (source: string, from: number): Template => {
  let plain = true;
  for (let at = from + 1; at < source.length; ) {
    const char = source.charAt(at);
    if (char === "`") return { end: at + 1, value: plain ? source.slice(from + 1, at) : null };
    if (char === "\\" || char === "\r") {
      plain = false;
      at += char === "\\" ? 2 : 1;
    } else if (char === "$" && source.charAt(at + 1) === "{") {
      plain = false;
      at = scan(source, at + 2, true).end;
    } else {
      at += 1;
    }
  }
  return { end: source.length, value: null };
};

export const tokenize: TokenizeFunction = (source) => scan(source, 0, false).tokens;
