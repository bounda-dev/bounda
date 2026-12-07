import { type Token, tokenize } from "./tokens.ts";

// What a module exports under a name, as far as the generator reads it: not at all, as something
// it cannot read without running the module, or as a string literal or an array of them.
export type ExportedLiteral =
  | { readonly kind: "absent" }
  | { readonly kind: "computed" }
  | { readonly kind: "literal"; readonly value: string | readonly string[] };

export interface ModuleExports {
  // Whether it re-exports every export of another module, `export * from`, which may be any name.
  readonly reExportsAll: boolean;
  // What it exports by name at run time.
  readonly names: ReadonlySet<string>;
  // What it exports as `name`: a literal only for a lone `const` declarator, not `declare`d,
  // exported or listed, whose initializer is a string literal or an array of them, in parentheses
  // or after a type assertion too, followed by nothing but `as` and `satisfies` clauses, and that the
  // module, outside the scopes that bind the name again, only reads. Anything else that may export
  // the name is `computed`, and so is every name of a module the reader cannot read whole: one whose
  // brackets it cannot pair up, or that spells a name with an escape.
  readonly literalOf: (name: string) => ExportedLiteral;
}

export interface ReadExportsFunction {
  (source: string): ModuleExports;
}

const ABSENT: ExportedLiteral = { kind: "absent" };
const COMPUTED: ExportedLiteral = { kind: "computed" };

interface Span {
  readonly start: number;
  readonly end: number;
}

// The span of a lone `const` declarator's initializer, and where the declarator names its binding.
interface Initializer extends Span {
  readonly name: number;
}

// What a name a module declares or exports stands for: its initializer, which the reader reads
// only for a lone `const` declarator and is `null` otherwise, or the local an export list names.
type Binding = { readonly value: Initializer | null } | { readonly local: string };

interface Exported {
  // `null` for a name written as a string with an escape, which may be any name.
  readonly name: string | null;
  readonly binding: Binding;
}

const UNREAD: Binding = { value: null };

interface Declarator {
  // Every name its binding holds, since the reader does not tell a pattern's keys from its bindings.
  readonly names: readonly string[];
  readonly value: Initializer | null;
}

interface Brackets {
  // Where each opening bracket closes: `tokens.length` for one never closed.
  readonly closers: readonly number[];
  // Where each closing bracket opens; any other token, and one that closes none, at its own index.
  readonly openers: readonly number[];
  // Where the innermost bracket that holds each token opens, a closing one its own: `-1` for none.
  readonly parents: readonly number[];
  // Whether every bracket pairs up, so that the top level is where the reader takes it to be.
  readonly balanced: boolean;
}

// An entry of an export or import list: what it exports or imports, and as what.
interface ListEntry {
  readonly first: Token;
  readonly last: Token;
  readonly type: boolean;
}

const CLOSER_OF: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const CLOSERS: ReadonlySet<string> = new Set(CLOSER_OF.values());

// Words that start a declaration wherever they stand at the top level, so that a statement there
// never goes on past one.
const DECLARATION_WORDS: ReadonlySet<string> = new Set(["export", "import", "const", "let", "var"]);
// Words that declare the names of the binding after them, a pattern's too, in the block they stand
// in.
const VARIABLE_WORDS: ReadonlySet<string> = new Set(["const", "let", "var"]);
// After these `const` declares nothing: `x.const`, `<const T>`, `<A, const B>`, `as const`.
const NOT_DECLARING_AFTER: ReadonlySet<string> = new Set([".", "?.", "<", ",", "as"]);
// What a statement, and so a `function` or a `class` declaration, starts after on its line.
const STATEMENT_AFTER: ReadonlySet<string> = new Set(["{", "}", ";"]);
// Words before a `(` that opens a statement's head, which a block follows as a body follows a
// function's parameters: `for await (`, `if (`.
const HEAD_WORDS: ReadonlySet<string> = new Set(["if", "for", "while", "switch", "with", "await"]);
// Where a name before `=>` is an arrow's lone parameter, never the end of a return type, as after
// `:`, `|`, `typeof` or `=>`.
const PARAMETER_AFTER: ReadonlySet<string | undefined> = new Set([
  undefined,
  "(",
  "[",
  ",",
  "=",
  "?",
  "async",
  "return",
]);
// What no return type holds at its top level.
const RETURN_TYPE_ENDS: ReadonlySet<string> = new Set([",", ";", "=", ":", "?"]);
// What ends an arrow's body that is no block, besides a closing bracket and a line break that ends
// its statement, and what may follow the return type of a function type, which reads like one:
// `f<(on: T) => R>(on)`, `(): (on: T) => R => on`, `function f(): (on: T) => R {`.
const ARROW_BODY_ENDS: ReadonlySet<string> = new Set([",", ";", ":", "=", "=>", ">", "{"]);
// Before a function's parameters in their expression, these may make `(…):` a conditional's branch
// or a case rather than parameters and a return type, and `(…) {` a class's heritage.
const AMBIGUOUS_WORDS: ReadonlySet<string> = new Set(["?", "case", "extends"]);
// What makes the name after it a property's.
const NAMING_BEFORE: ReadonlySet<string | undefined> = new Set([".", "?."]);
// What makes the name before it a method or a call, a condition or an optional key.
const READING_AFTER: ReadonlySet<string | undefined> = new Set(["(", "?"]);
// Members of an array that hand their callback the array itself, past this many other arguments:
// `(type, index, all) => …`.
const CALLBACK_ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ["every", 2],
  ["filter", 2],
  ["find", 2],
  ["findIndex", 2],
  ["findLast", 2],
  ["findLastIndex", 2],
  ["flatMap", 2],
  ["forEach", 2],
  ["map", 2],
  ["some", 2],
  ["reduce", 3],
  ["reduceRight", 3],
]);
// Members of an array that change nothing, whether read or called.
const READ_MEMBERS: ReadonlySet<string> = new Set([
  ...CALLBACK_ARGUMENTS.keys(),
  "at",
  "concat",
  "entries",
  "flat",
  "includes",
  "indexOf",
  "join",
  "keys",
  "lastIndexOf",
  "length",
  "slice",
  "toLocaleString",
  "toReversed",
  "toSorted",
  "toSpliced",
  "toString",
  "values",
  "with",
]);
// What updates the reference after it: `++on[0]`, `delete on[0]`.
const UPDATES_BEFORE: ReadonlySet<string | undefined> = new Set(["++", "--", "delete"]);
// What assigns to the reference before it, besides `++` and `--` on its line and the compound
// assignments the tokens spell in parts.
const ASSIGNMENTS: ReadonlySet<string> = new Set(["=", "+=", "-=", "*=", "%=", "&=", "|=", "^="]);
// What spells a compound assignment before an `=`: `**=`, `/=`, `&&=`, `||=`, `??=`.
const ASSIGNMENT_PARTS: ReadonlySet<string> = new Set(["**", "/", "&&", "||", "??"]);
// What makes the pattern before it a target: `[on[0]] = …`, `for ([on[0]] of …)`.
const PATTERN_ENDS: ReadonlySet<string | undefined> = new Set(["=", "of", "in"]);
// What a reference may stand in parentheses with, as an assignment's target too: `(on[0] as T) = …`.
const TYPE_CLAUSES: ReadonlySet<string | undefined> = new Set(["as", "satisfies"]);
// What a `(` never calls, so that it groups what it holds: `{}\n(on[0]) = …`, `++(on[0])`.
const NEVER_CALLED: ReadonlySet<string> = new Set(["}", "++", "--"]);
const COMPARISONS: ReadonlySet<string | undefined> = new Set(["===", "!==", "==", "!="]);
// What stands around a property of an object literal, when the name is its value.
const PROPERTY_BEFORE: ReadonlySet<string | undefined> = new Set(["{", ",", ":"]);
const PROPERTY_AFTER: ReadonlySet<string | undefined> = new Set(["}", ","]);
// Words that end a type, and so may end a statement, only after these: `() => void`, `): void`,
// `as const`. Anywhere else what comes after them goes on with them.
const ENDING_AFTER: ReadonlyMap<string, ReadonlySet<string | undefined>> = new Map([
  ["void", new Set(["=>", ":", "|", "&", "as", "satisfies"])],
  ["const", new Set(["as"])],
]);
// Where they end a type for sure: after `=>`, `:`, `|` and `&` a `void` may be the operator too,
// which goes on with the next line: `paid ? 1 : void`.
const SURELY_ENDING_AFTER: ReadonlyMap<string, ReadonlySet<string | undefined>> = new Map([
  ["void", new Set(["as", "satisfies"])],
  ["const", new Set(["as"])],
]);
// Words after which an expression or a type goes on, past a line break too.
const OPERAND_WORDS: ReadonlySet<string> = new Set([
  "typeof",
  "instanceof",
  "in",
  "new",
  "delete",
  "await",
  "yield",
  "throw",
  "case",
  "extends",
  "as",
  "satisfies",
  "keyof",
  "readonly",
  "unique",
  "infer",
  "is",
  "asserts",
  "return",
  "default",
  "else",
  "do",
  ...DECLARATION_WORDS,
]);
// Words that go on with the expression before them, from the start of a line too.
const OPERATOR_WORDS: ReadonlySet<string> = new Set(["in", "instanceof", "as", "satisfies"]);
const OPERAND_ENDS: ReadonlySet<string> = new Set([")", "]", "}", "++", "--"]);
// Punctuators that, first on a line, start a statement rather than go on with the one before.
const STATEMENT_PUNCTUATORS: ReadonlySet<string> = new Set([
  "{",
  "}",
  ";",
  "!",
  "++",
  "--",
  "~",
  "@",
]);
// What a type holds besides names, literals, brackets and a number's sign: at its top level, and
// between `<` and `>`.
const TYPE_PUNCTUATORS: ReadonlySet<string> = new Set([".", "|", "&", "=>"]);
const TYPE_ARGUMENT_PUNCTUATORS: ReadonlySet<string> = new Set([
  ...TYPE_PUNCTUATORS,
  ",",
  "=",
  "?",
  ":",
  "...",
]);
// After these a type goes on past a line break; first on a line, `|` and `&` go on with it too.
const TYPE_OPERANDS: ReadonlySet<string> = new Set([
  ...TYPE_PUNCTUATORS,
  "keyof",
  "typeof",
  "readonly",
  "unique",
  "infer",
  "extends",
  "is",
  "asserts",
  "new",
]);
// Punctuators a type may end with, besides a name or a literal.
const TYPE_ENDS: ReadonlySet<string> = new Set([")", "]", "}", ">"]);
// What type arguments in an expression hold: no `?` or `:`, which make `a < b ? c : d > (e)` a
// conditional, and `=` only for an arrow's type parameters.
const TYPE_ARGUMENT_LIST_PUNCTUATORS: ReadonlySet<string> = new Set([
  ...TYPE_PUNCTUATORS,
  ",",
  "...",
]);
const TYPE_PARAMETER_LIST_PUNCTUATORS: ReadonlySet<string> = new Set([
  ...TYPE_ARGUMENT_LIST_PUNCTUATORS,
  "=",
]);

const is = (token: Token | undefined, text: string): boolean => token?.text === text;

const nameOf = (token: Token | undefined): string | null =>
  token?.kind === "name" ? token.text : (token?.value ?? null);

const isOpener = (token: Token): boolean => CLOSER_OF.has(token.text);

const NEVER = (): boolean => false;

// Whether an expression, or a type, may end with the token at `index` of `list`.
interface CanEndFunction {
  (list: readonly Token[], index: number): boolean;
}

const endingAfter = (
  ending: ReadonlyMap<string, ReadonlySet<string | undefined>>,
): CanEndFunction => {
  const ends: CanEndFunction = (list, index) => {
    const token = list[index] as Token;
    if (token.kind === "name") {
      const after = ending.get(token.text);
      return after === undefined
        ? !OPERAND_WORDS.has(token.text)
        : after.has(list[index - 1]?.text);
    }
    if (token.kind !== "punctuator") return true;
    // On its operand's line a `!` asserts it is not null, as the tokenizer reads it.
    if (token.text === "!") return !token.newline && index > 0 && ends(list, index - 1);
    return OPERAND_ENDS.has(token.text);
  };
  return ends;
};

const canEnd = endingAfter(ENDING_AFTER);
// Whether an expression, or a type, ends for sure with the token at `index` of `list`.
const surelyEnds = endingAfter(SURELY_ENDING_AFTER);

const continues = (token: Token): boolean => {
  if (token.kind === "punctuator") return !STATEMENT_PUNCTUATORS.has(token.text);
  if (token.kind === "name") return OPERATOR_WORDS.has(token.text);
  return token.kind === "template";
};

// Whether a type may end with the token at `index`, after which a `-` subtracts rather than signs a
// number, and a line break ends it.
const endsType: CanEndFunction = (list, index) => {
  const token = list[index] as Token;
  return token.kind === "punctuator" ? TYPE_ENDS.has(token.text) : !TYPE_OPERANDS.has(token.text);
};

const holdsThis = (tokens: readonly Token[]): boolean =>
  tokens.some((token) => token.text === "this" || token.placeholders.some(holdsThis));

const bracketsOf = (tokens: readonly Token[]): Brackets => {
  const closers = tokens.map(() => tokens.length);
  const openers = tokens.map((_, index) => index);
  const parents: number[] = [];
  const open: { readonly index: number; readonly closer: string }[] = [];
  let balanced = true;
  tokens.forEach((token, index) => {
    parents.push(open.at(-1)?.index ?? -1);
    const closer = CLOSER_OF.get(token.text);
    if (closer !== undefined) {
      open.push({ index, closer });
    } else if (CLOSERS.has(token.text)) {
      const last = open.at(-1);
      if (last?.closer === token.text) {
        closers[last.index] = index;
        openers[index] = last.index;
        open.pop();
      } else {
        balanced = false;
      }
    }
  });
  return { closers, openers, parents, balanced: balanced && open.length === 0 };
};

// Whether the reader can read `tokens` whole, their templates' placeholders too: every bracket pairs
// up, and no `\` outside a literal escapes a name, which may then spell any name.
const isReadable = (tokens: readonly Token[]): boolean =>
  bracketsOf(tokens).balanced &&
  tokens.every((token) => token.text !== "\\" && token.placeholders.every(isReadable));

// The spans of `list` that a scope with a `local` of its own takes, where no `local` is the
// module's: a function's whose parameters bind one, and a block's that declares one. What the
// reader cannot tell for sure is no such scope, so that a doubt refuses the literal.
const innerScopes = (list: readonly Token[], local: string): readonly Span[] => {
  const { closers, openers } = bracketsOf(list);
  const next = (index: number): number =>
    isOpener(list[index] as Token) ? (closers[index] as number) + 1 : index + 1;

  // Whether a statement may end before `index`, as automatic semicolon insertion has it, after an
  // expression or, by `ends`, a type. Where an end would bind `local`, `ends` is `surelyEnds`.
  const breaks = (index: number, ends: CanEndFunction = canEnd): boolean => {
    const token = list[index] as Token;
    return token.newline && index > 0 && ends(list, index - 1) && !continues(token);
  };

  // Where an element of a parameter list or a pattern names its binding: past `...`, and past an
  // object pattern's key and its `:`.
  const target = (start: number, object: boolean): number => {
    const element = is(list[start], "...") ? start + 1 : start;
    if (!object) return element;
    const key = next(element);
    return is(list[key], ":") ? key + 1 : element;
  };

  // Whether the parameters or the pattern that `open` opens bind `local`. A `,` between type
  // arguments, `Map<K, V>`, `make<A, B>()`, parts no element.
  const binds = (open: number): boolean => {
    const close = closers[open] as number;
    const starts = [open + 1];
    let angles = 0;
    for (let index = open + 1; index < close; index = next(index)) {
      const text = (list[index] as Token).text;
      if (text === "<") angles += 1;
      else if (text === ">" && angles > 0) angles -= 1;
      else if (text === "," && angles === 0) starts.push(index + 1);
    }
    return starts.some((start) => bindsAt(target(start, is(list[open], "{"))));
  };

  const bindsAt = (index: number): boolean =>
    is(list[index], local) || ((is(list[index], "{") || is(list[index], "[")) && binds(index));

  // Past the body of the arrow whose `=>` is at `arrow`.
  const arrowEnd = (arrow: number): number => {
    if (is(list[arrow + 1], "{")) return next(arrow + 1);
    for (let index = arrow + 1; index < list.length; index = next(index)) {
      const text = (list[index] as Token).text;
      if (ARROW_BODY_ENDS.has(text) || CLOSERS.has(text) || breaks(index)) return index;
    }
    return list.length;
  };

  // Past a return type, if any, after parameters that close at `close`: the arrow's `=>`, or the
  // body's `{` when `body`, on its line or, after a return type, on the next; `null` when anything
  // else comes first.
  const functionStart = (close: number, body: boolean): number | null => {
    for (let index = close + 1; index < list.length; index = next(index)) {
      const token = list[index] as Token;
      const text = token.text;
      const returnType = index > close + 1;
      if (text === "=>" || (body && text === "{" && (returnType || !token.newline))) return index;
      if (breaks(index, endsType)) return null;
      const typed = returnType ? !CLOSERS.has(text) && !RETURN_TYPE_ENDS.has(text) : text === ":";
      if (!typed) return null;
    }
    return null;
  };

  // Whether a word of `AMBIGUOUS_WORDS` may stand before `index` in its expression.
  const ambiguous = (index: number): boolean => {
    for (let at = index - 1; at >= 0; at -= 1) {
      const token = list[at] as Token;
      if (CLOSERS.has(token.text)) at = openers[at] as number;
      else if (AMBIGUOUS_WORDS.has(token.text)) return true;
      else if (isOpener(token) || is(token, ",") || is(token, ";")) return false;
      if (breaks(at, surelyEnds)) return false;
    }
    return false;
  };

  // The span of the function whose parameters `open` opens, from them past its body, when they bind
  // `local`. A body follows the parameters of a function or a method after its name or its type
  // parameters, never a statement's head.
  const functionScope = (open: number): Span | null => {
    if (!is(list[open], "(") || !binds(open)) return null;
    const close = closers[open] as number;
    const before = list[open - 1];
    const named = before?.kind === "name" ? !HEAD_WORDS.has(before.text) : is(before, ">");
    const start = functionStart(close, named);
    if (start === null || (!is(list[close + 1], "=>") && ambiguous(open))) return null;
    return { start: open, end: is(list[start], "{") ? next(start) : arrowEnd(start) };
  };

  // Whether the word at `index` declares `local` in the block that `block` opens. A function or a
  // class that an expression names, a `for` head's too, binds its name inside itself alone.
  const declares = (index: number, block: number): boolean => {
    const token = list[index] as Token;
    const previous = list[index - 1] as Token;
    if (VARIABLE_WORDS.has(token.text)) {
      return !NOT_DECLARING_AFTER.has(previous.text) && bindsAt(index + 1);
    }
    if (!is(token, "function") && !is(token, "class")) return false;
    const name = is(list[index + 1], "*") ? index + 2 : index + 1;
    const start = is(previous, "async") ? index - 1 : index;
    return (
      is(list[block], "{") &&
      is(list[name], local) &&
      (STATEMENT_AFTER.has((list[start - 1] as Token).text) || breaks(start, surelyEnds))
    );
  };

  const spans: Span[] = [];
  const blocks: number[] = [];
  for (const [index, token] of list.entries()) {
    if (CLOSERS.has(token.text)) blocks.pop();
    const block = blocks.at(-1);
    if (block !== undefined && declares(index, block)) {
      spans.push({ start: block, end: next(block) });
    }
    const scope = functionScope(index);
    if (scope !== null) spans.push(scope);
    const parameter = PARAMETER_AFTER.has(list[index - 1]?.text) && is(list[index + 1], "=>");
    if (token.text === local && parameter) spans.push({ start: index, end: arrowEnd(index + 1) });
    if (isOpener(token)) blocks.push(index);
  }
  return spans;
};

// Whether `list` may change the value `local` names, past the tokens `skip` takes and outside the
// scopes with a `local` of their own: whether it names it where it does more than read it. A name
// that stands for something else reads nothing: a property (after `.` or `?.`), a method or a call,
// which would throw (before `(`), a condition or an optional key (before `?`), and a key or a
// parameter (before a `:` that ends no conditional's branch). What the reader cannot tell for sure
// is no read, so that a doubt refuses the literal.
const changes = (
  list: readonly Token[],
  local: string,
  skip: (index: number) => boolean,
): boolean => {
  const { closers, openers, parents } = bracketsOf(list);
  const next = (index: number): number =>
    isOpener(list[index] as Token) ? (closers[index] as number) + 1 : index + 1;
  const openerOf = (index: number): number => parents[index] as number;

  // Whether the `(` at `open` groups what it holds rather than calls what comes before it or opens
  // a `for await` head.
  const groups = (open: number): boolean =>
    is(list[open], "(") &&
    !(is(list[open - 1], "await") && is(list[open - 2], "for")) &&
    (open === 0 || !canEnd(list, open - 1) || NEVER_CALLED.has((list[open - 1] as Token).text));

  // Whether the token at `index` stands in a pattern that is assigned to: `[on[0]] = …`.
  const inPattern = (index: number): boolean => {
    for (let open = openerOf(index); open >= 0; open = openerOf(open)) {
      const after = list[(closers[open] as number) + 1]?.text;
      if (!is(list[open], "(") && PATTERN_ENDS.has(after)) return true;
    }
    return false;
  };

  // Whether the token at `index` assigns to the reference before it, or updates it on its line.
  const assigns = (index: number): boolean => {
    const token = list[index];
    if (token === undefined) return false;
    if (ASSIGNMENTS.has(token.text)) return true;
    if (token.text === "++" || token.text === "--") return !token.newline;
    if (ASSIGNMENT_PARTS.has(token.text)) return is(list[index + 1], "=");
    if (token.text !== "<" && token.text !== ">") return false;
    // `<<=`, `>>=` and `>>>=` assign, where `<=` and `>=` compare.
    let after = index + 1;
    while (is(list[after], token.text)) after += 1;
    return after > index + 1 && is(list[after], "=");
  };

  // What stands for the same value as the tokens from `start` up to `end`, `on` or `on[0]`: they,
  // past a `!` on their line and the parentheses and type assertions they stand in, `(on as T)`.
  const extent = (start: number, end: number): Span => {
    let from = start;
    let to = end;
    for (;;) {
      const token = list[to];
      if (is(token, "!") && !(token as Token).newline) {
        to += 1;
      } else if (TYPE_CLAUSES.has(token?.text) && groups(openerOf(from))) {
        from = openerOf(from);
        to = (closers[from] as number) + 1;
      } else if (is(token, ")") && groups(openers[to] as number)) {
        from = openers[to] as number;
        to += 1;
      } else {
        return { start: from, end: to };
      }
    }
  };

  // Whether the reference from `start` up to `end`, `on[0]` or `on.length`, is assigned to or
  // updated, in parentheses, after `!` or a type assertion too: `(on[0] as T) = …`, `on[0]! = …`.
  const assigned = (start: number, end: number): boolean => {
    const { start: from, end: to } = extent(start, end);
    const loop = is(list[to], "of") || (is(list[to], "in") && is(list[openerOf(from) - 1], "for"));
    return UPDATES_BEFORE.has(list[from - 1]?.text) || assigns(to) || loop || inPattern(from);
  };

  // Whether the call that `open` opens hands its callback no more than `limit` arguments: its first
  // argument is an arrow function that takes no more parameters, none of them a rest.
  const takesAtMost = (open: number, limit: number): boolean => {
    const arrow = is(list[open + 1], "async") && !is(list[open + 2], "=>") ? open + 2 : open + 1;
    if (is(list[arrow + 1], "=>")) return true;
    const close = closers[arrow] as number;
    if (!is(list[arrow], "(") || !is(list[close + 1], "=>")) return false;
    let parameters = 0;
    for (let at = arrow + 1; at < close; at = next(at)) {
      if (is(list[at], "...")) return false;
      if (at === arrow + 1 || is(list[at - 1], ",")) parameters += 1;
    }
    return parameters <= limit;
  };

  // Whether the value that stands from `start` up to `end` is read whole: spread, compared, its
  // type taken, looped over, or a property of the object `export default` exports, which no code of
  // the module reaches but through `this`.
  const readsWhole = ({ start, end }: Span): boolean => {
    const previous = list[start - 1]?.text;
    const following = list[end]?.text;
    if (previous === "...") return !inPattern(start);
    if (previous === "typeof" || COMPARISONS.has(previous) || COMPARISONS.has(following)) {
      return true;
    }
    // A loop goes over the value, past a type clause or a `??` too: `of on ?? []`.
    if (previous === "of") {
      return following === ")" || following === "??" || TYPE_CLAUSES.has(following);
    }
    const open = openerOf(start);
    const exported =
      is(list[open], "{") && is(list[open - 1], "default") && is(list[open - 2], "export");
    return (
      exported &&
      PROPERTY_BEFORE.has(previous) &&
      PROPERTY_AFTER.has(following) &&
      !holdsThis(list.slice(open, closers[open]))
    );
  };

  // Whether the name at `index` only reads the value: an element or a member that changes nothing,
  // neither assigned to nor called through an element, whose callback, if any, cannot get the
  // array; or the value whole.
  const reads = (index: number): boolean => {
    const value = extent(index, index + 1);
    const optional = is(list[value.end], "?.");
    const access = optional ? value.end + 1 : value.end;
    if (is(list[access], "[")) {
      const end = (closers[access] as number) + 1;
      const after = list[end];
      // An element may be any member, `on["push"]`, which a call may change the value through.
      const called =
        is(after, "(") ||
        is(after, "<") ||
        after?.kind === "template" ||
        (is(after, "?.") && is(list[end + 1], "("));
      return !called && !assigned(value.start, end);
    }
    if (!optional && !is(list[access], ".")) return readsWhole(value);
    const member = value.end + 1;
    const name = list[member];
    if (name?.kind !== "name" || !READ_MEMBERS.has(name.text)) return false;
    const call = is(list[member + 1], "?.") ? member + 2 : member + 1;
    const limit = CALLBACK_ARGUMENTS.get(name.text);
    if (is(list[call], "(")) return limit === undefined || takesAtMost(call, limit);
    return limit === undefined && !assigned(value.start, member + 1);
  };

  const inner = list.map(() => false);
  for (const { start, end } of innerScopes(list, local)) inner.fill(true, start, end);
  for (const [index, token] of list.entries()) {
    if (inner[index]) continue;
    if (token.placeholders.some((tokens) => changes(tokens, local, NEVER))) return true;
    if (token.text !== local || skip(index)) continue;
    const previous = list[index - 1]?.text;
    const following = list[index + 1]?.text;
    if (NAMING_BEFORE.has(previous) || READING_AFTER.has(following)) continue;
    if ((following === ":" && previous !== "?") || reads(index)) continue;
    return true;
  }
  return false;
};

// Reads the module's top-level statements, a bracket's content skipped whole, so that only what
// stands at the top level declares or exports.
export const readExports: ReadExportsFunction = (source) => {
  const tokens = tokenize(source);
  const { closers } = bracketsOf(tokens);
  const readable = isReadable(tokens);
  const exported: Exported[] = [];
  const locals = new Map<string, (Initializer | null)[]>();
  // Statements whose names stand for no value of the module: imports, export lists and
  // declarations of types alone.
  const quiet: Span[] = [];
  let reExportsAll = false;

  const quietly = (start: number, end: number): number => {
    quiet.push({ start, end });
    return end;
  };

  const bind = (name: string | null, value: Initializer | null, exports: boolean): void => {
    if (name === null) return;
    locals.set(name, [...(locals.get(name) ?? []), value]);
    if (exports) exported.push({ name, binding: { value } });
  };

  const next = (index: number): number =>
    isOpener(tokens[index] as Token) ? (closers[index] as number) + 1 : index + 1;

  const startsDeclaration = (index: number): boolean => {
    if (!DECLARATION_WORDS.has((tokens[index] as Token).text)) return false;
    if ([".", "?.", "<", ","].some((text) => is(tokens[index - 1], text))) return false;
    // `import(` and `import.meta` are expressions.
    return !(is(tokens[index + 1], "(") || is(tokens[index + 1], "."));
  };

  // Whether the statement that began at `start` ends before the token at `index`: at a word that
  // starts a declaration, or at a line break where the token before ends an expression for sure,
  // or by `ends` a type, and the one after cannot go on with it, as automatic semicolon insertion
  // has it. A doubt goes on, so that no declarator hides past a `void` operator: `paid ? 1 : void`.
  const endsBefore = (index: number, start: number, ends: CanEndFunction = surelyEnds): boolean => {
    const token = tokens[index] as Token;
    if (index <= start) return false;
    if (startsDeclaration(index)) return true;
    return token.newline && ends(tokens, index - 1) && !continues(token);
  };

  const statementEnd = (start: number, ends: CanEndFunction = canEnd): number => {
    for (let index = start; index < tokens.length; index = next(index)) {
      if (endsBefore(index, start, ends)) return index;
      if (is(tokens[index], ";")) return index + 1;
    }
    return tokens.length;
  };

  // Past a declaration that ends with its body, or with `;` when it has none, as an overload does.
  const bodyEnd = (start: number): number => {
    for (let index = start; index < tokens.length; index = next(index)) {
      if (endsBefore(index, start)) return index;
      if (is(tokens[index], ";")) return index + 1;
      if (is(tokens[index], "{")) return Math.min(next(index), tokens.length);
    }
    return tokens.length;
  };

  // Past the type of an `as` or `satisfies` clause, or of an arrow's return, that starts at `start`:
  // at the first token a type cannot hold, or at `start` itself when it holds a `<` that does not
  // close before its statement ends: that `<` compares, so the clause holds no type.
  const typeEnd = (start: number): number => {
    let angles = 0;
    const stop = (index: number): number => (angles === 0 ? index : start);
    for (let index = start; index < tokens.length; index = next(index)) {
      const token = tokens[index] as Token;
      const previous = tokens[index - 1] as Token;
      if (index > start && startsDeclaration(index)) return stop(index);
      if (index > start && angles === 0) {
        const goesOn = is(token, "|") || is(token, "&") || TYPE_OPERANDS.has(previous.text);
        if (token.newline && !goesOn) return index;
      }
      if (is(token, "<")) angles += 1;
      else if (is(token, ">")) {
        if (angles === 0) return index;
        angles -= 1;
      } else if (angles === 0 && OPERATOR_WORDS.has(token.text)) {
        return index;
      } else if (is(token, "=>") && !is(previous, ")")) {
        // A type holds a `=>` only after a function type's parameters: this one is an arrow's.
        return index;
      } else if (token.kind === "punctuator" && !isOpener(token)) {
        const allowed = angles === 0 ? TYPE_PUNCTUATORS : TYPE_ARGUMENT_PUNCTUATORS;
        // A type holds a `-` only as a number's sign: after an operand it subtracts.
        const sign = is(token, "-") && (index === start || !endsType(tokens, index - 1));
        if (!allowed.has(token.text) && !sign) return stop(index);
      }
    }
    return stop(tokens.length);
  };

  // Past the type arguments or parameters a `<` opens in an expression, which a call or an arrow's
  // parameters follow: `null` when it compares, as one that does not close before its statement
  // ends does.
  const typeArgumentsEnd = (start: number): number | null => {
    // After an operand they are a call's arguments, which hold no default as parameters may.
    const allowed = canEnd(tokens, start - 1)
      ? TYPE_ARGUMENT_LIST_PUNCTUATORS
      : TYPE_PARAMETER_LIST_PUNCTUATORS;
    let angles = 0;
    for (let index = start; index < tokens.length; index = next(index)) {
      const token = tokens[index] as Token;
      if (startsDeclaration(index)) return null;
      if (is(token, "<")) angles += 1;
      else if (is(token, ">")) {
        angles -= 1;
        if (angles === 0) return is(tokens[index + 1], "(") ? index + 1 : null;
      } else if (token.kind === "punctuator" && !isOpener(token) && !allowed.has(token.text)) {
        return null;
      }
    }
    return null;
  };

  // Past an initializer, at the `,` before the next declarator or where its statement ends.
  const expressionEnd = (start: number, statement: number): number => {
    let index = start;
    while (index < tokens.length) {
      const token = tokens[index];
      if (endsBefore(index, statement) || is(token, ",") || is(token, ";")) return index;
      const typed = is(token, "as") || is(token, "satisfies") || is(token, ":");
      // A `:` after `)` is an arrow's return type, or a conditional's, read as a type alike.
      const after = is(token, ":") ? is(tokens[index - 1], ")") : canEnd(tokens, index - 1);
      if (typed && after) {
        let type = index + 1;
        index = typeEnd(type);
        // A clause may follow a type that ends like no operand does: `as const satisfies T`.
        while (is(tokens[index], "as") || is(tokens[index], "satisfies")) {
          type = index + 1;
          index = typeEnd(type);
        }
        // A type that ends at a line break ends the statement there unless the next line goes on
        // with it, though it may end like no operand does: `as const`, `satisfies Array<T>`.
        const following = tokens[index];
        if (index > type && following?.newline && !continues(following)) return index;
      } else if (is(token, "<")) {
        index = typeArgumentsEnd(index) ?? index + 1;
      } else {
        index = next(index);
      }
    }
    return tokens.length;
  };

  const namesIn = (start: number, end: number): readonly string[] =>
    tokens.slice(start, end).flatMap((token) => (token.kind === "name" ? [token.text] : []));

  // Past what stands between a declarator's binding and its initializer, its `!` and type annotation
  // whatever they hold: at its `=`, at the `,` before the next declarator, or where its statement,
  // which began at `start`, ends. A `>` that closes no `<`, as a `,` in `make<A, B>` leaves one,
  // counts for nothing.
  const declaratorEnd = (from: number, start: number): number => {
    let angles = 0;
    for (let index = from; index < tokens.length; index = next(index)) {
      const token = tokens[index] as Token;
      if (is(token, ";") || endsBefore(index, start)) return index;
      if (angles === 0 && (is(token, "=") || is(token, ","))) return index;
      if (is(token, "<")) angles += 1;
      else if (is(token, ">") && angles > 0) angles -= 1;
    }
    return tokens.length;
  };

  // A `const`, `let` or `var` statement at `index`, which began at `start`. Each declarator binds
  // the names of its binding, never one its type annotation or its initializer holds.
  const variableStatement = (index: number, start: number, exports: boolean): number => {
    const declarators: Declarator[] = [];
    let at = index + 1;
    while (at < tokens.length && !endsBefore(at, start)) {
      const name = at;
      const pattern = is(tokens[at], "{") || is(tokens[at], "[");
      const names = namesIn(at, next(at));
      at = declaratorEnd(next(at), start);
      let value: Initializer | null = null;
      if (is(tokens[at], "=")) {
        const end = expressionEnd(at + 1, start);
        value = pattern ? null : { name, start: at + 1, end };
        at = end;
      }
      declarators.push({ names, value });
      if (!is(tokens[at], ",")) break;
      at += 1;
    }
    // A `declare`d one is left out at run time, whatever its initializer says, even where the
    // statement before, going on in a doubt, took its `declare`.
    const ambient = is(tokens[index - 1], "declare") && !NAMING_BEFORE.has(tokens[index - 2]?.text);
    const lone = declarators.length === 1 && is(tokens[index], "const") && !ambient;
    for (const { names, value } of declarators) {
      for (const name of names) bind(name, lone ? value : null, exports);
    }
    return at;
  };

  // Past a declaration at `index`, of a statement that began at `start`, that declares types alone,
  // so that nothing of it is left at run time: a type alias, an interface, or a namespace whose
  // body holds only such declarations, exported or not. `null` for any other.
  const typesEnd = (index: number, start: number): number | null => {
    const token = tokens[index];
    const following = tokens[index + 1];
    if (following?.kind !== "name" || following.newline) return null;
    if (is(token, "type")) return statementEnd(start, endsType);
    if (is(token, "interface")) return bodyEnd(start);
    if (!is(token, "namespace") && !is(token, "module")) return null;
    let body = index + 2;
    while (is(tokens[body], ".")) body += 2;
    if (!is(tokens[body], "{")) return null;
    const close = closers[body] as number;
    for (let at = body + 1; at < close; ) {
      const end = typesEnd(is(tokens[at], "export") ? at + 1 : at, at);
      if (end === null) return null;
      at = end;
    }
    return close + 1;
  };

  // The `class` that the decorators at `index` decorate, past whatever they hold, or the end of the
  // module, where no declaration starts.
  const decoratedClass = (index: number): number => {
    for (let at = index; at < tokens.length; at = next(at)) {
      if (is(tokens[at], "class") && !is(tokens[at - 1], ".")) return at;
    }
    return tokens.length;
  };

  // A declaration at `index`, past `export` or `declare`, of a statement that began at `start`;
  // `null` when none starts there.
  const declaration = (index: number, start: number, exports: boolean): number | null => {
    const types = typesEnd(index, start);
    if (types !== null) return quietly(start, types);
    const token = tokens[index];
    const following = tokens[index + 1];
    const named = (at: number): number => {
      const name = tokens[at];
      bind(name?.kind === "name" ? name.text : null, null, exports);
      return bodyEnd(start);
    };
    const sameLine = following !== undefined && !following.newline;
    if (is(token, "const") && is(following, "enum")) return named(index + 2);
    if (is(token, "const") || is(token, "let") || is(token, "var")) {
      return variableStatement(index, start, exports);
    }
    if (is(token, "function")) return named(is(following, "*") ? index + 2 : index + 1);
    if (is(token, "class")) return named(index + 1);
    if (is(token, "async") && sameLine && is(following, "function")) {
      return named(is(tokens[index + 2], "*") ? index + 3 : index + 2);
    }
    if (is(token, "abstract") && sameLine && is(following, "class")) return named(index + 2);
    if (is(token, "@")) return declaration(decoratedClass(index), start, exports);
    const namespace = ["enum", "namespace", "module"].some((word) => is(token, word));
    if (namespace && sameLine && following.kind === "name") return named(index + 1);
    return null;
  };

  const listEntries = (open: number): readonly ListEntry[] => {
    const close = closers[open] as number;
    const entries: ListEntry[] = [];
    let parts: Token[] = [];
    for (let index = open + 1; index <= close; index += 1) {
      const token = tokens[index] as Token;
      if (index < close && !is(token, ",")) {
        parts.push(token);
        continue;
      }
      // `type x` and `type x as y` are a type's; `type` alone or before `as` is a name.
      const type = parts.length % 2 === 0 && is(parts[0], "type");
      if (parts.length > 0) {
        entries.push({ first: parts[0] as Token, last: parts.at(-1) as Token, type });
      }
      parts = [];
    }
    return entries;
  };

  const importStatement = (start: number): number => {
    const end = quietly(start, statementEnd(start));
    // `import type` binds no name at run time; before `from`, `,` or `=`, `type` is the name a
    // default import or an `import =` alias binds.
    const types =
      is(tokens[start + 1], "type") &&
      !["from", ",", "="].some((text) => is(tokens[start + 2], text));
    if (types) return end;
    for (let index = start + 1; index < end; index = next(index)) {
      const token = tokens[index] as Token;
      // The module specifier, which only attributes follow.
      if (token.kind === "string") break;
      if (is(token, "{")) {
        for (const { last, type } of listEntries(index)) {
          if (!type) bind(nameOf(last), null, false);
        }
      } else if (["from", ",", "="].some((text) => is(tokens[index + 1], text))) {
        // A default import, a namespace import or an `import =` alias.
        bind(token.text, null, false);
      }
    }
    return end;
  };

  const exportStatement = (start: number): number => {
    const index = is(tokens[start + 1], "declare") ? start + 2 : start + 1;
    const token = tokens[index];
    if (is(token, "*")) {
      if (is(tokens[index + 1], "as")) {
        exported.push({ name: nameOf(tokens[index + 2]), binding: UNREAD });
      } else {
        reExportsAll = true;
      }
      return quietly(start, statementEnd(start));
    }
    if (is(token, "{")) {
      const from = is(tokens[next(index)], "from");
      for (const { first, last, type } of listEntries(index)) {
        if (type) continue;
        const local = from ? null : nameOf(first);
        exported.push({ name: nameOf(last), binding: local === null ? UNREAD : { local } });
      }
      return quietly(start, statementEnd(start));
    }
    if (is(token, "default")) {
      exported.push({ name: "default", binding: UNREAD });
      return declaration(index + 1, start, false) ?? statementEnd(start);
    }
    if (is(token, "import")) {
      bind(nameOf(tokens[index + 1]), null, true);
      return statementEnd(start);
    }
    // `export type`, `export interface`, `export =` and `export as namespace` export no value.
    return declaration(index, start, true) ?? statementEnd(start);
  };

  const statement = (start: number): number => {
    const token = tokens[start];
    if (is(token, "export")) return exportStatement(start);
    if (is(token, "import") && startsDeclaration(start)) return importStatement(start);
    const declared = is(token, "declare");
    return declaration(declared ? start + 1 : start, start, false) ?? statementEnd(start);
  };

  let position = 0;
  while (position < tokens.length) position = statement(position);

  // The strings of the array literal that `open` opens, `null` unless it holds nothing else.
  const elements = (open: number): readonly string[] | null => {
    const close = closers[open] as number;
    const values: string[] = [];
    for (let at = open + 1; at < close; at += 2) {
      const element = (tokens[at] as Token).value;
      if (element === null) return null;
      values.push(element);
      if (at + 1 < close && !is(tokens[at + 1], ",")) return null;
    }
    return values;
  };

  // The literal the tokens from `start` up to `end` hold, in parentheses or after a type assertion
  // too, followed by nothing but `as` and `satisfies` clauses: `null` for anything else.
  const literalBetween = (start: number, end: number): string | readonly string[] | null => {
    const first = tokens[start];
    if (is(first, "<")) {
      const close = typeEnd(start + 1);
      return is(tokens[close], ">") ? literalBetween(close + 1, end) : null;
    }
    let value: string | readonly string[] | null = null;
    let index = start + 1;
    if (typeof first?.value === "string") {
      value = first.value;
    } else if (is(first, "(") || is(first, "[")) {
      index = (closers[start] as number) + 1;
      value = is(first, "(") ? literalBetween(start + 1, index - 1) : elements(start);
    }
    while (is(tokens[index], "as") || is(tokens[index], "satisfies")) index = typeEnd(index + 1);
    return index === end ? value : null;
  };

  // A binding its module does more with than read may be changed before its export is read:
  // `on.push(…)`, `track(on)`.
  const changed = ({ name }: Initializer): boolean =>
    changes(
      tokens,
      (tokens[name] as Token).text,
      (index) => index === name || quiet.some((span) => index >= span.start && index < span.end),
    );

  const literalIn = (initializer: Initializer | null): ExportedLiteral => {
    if (initializer === null) return COMPUTED;
    const value = literalBetween(initializer.start, initializer.end);
    return value === null || changed(initializer) ? COMPUTED : { kind: "literal", value };
  };

  return {
    reExportsAll,
    names: new Set(exported.flatMap(({ name }) => (name === null ? [] : [name]))),
    literalOf: (name) => {
      if (!readable) return COMPUTED;
      const named = exported.filter((entry) => entry.name === name || entry.name === null);
      const [only] = named;
      if (only === undefined) return ABSENT;
      if (named.length > 1 || only.name === null) return COMPUTED;
      if ("value" in only.binding) return literalIn(only.binding.value);
      const values = locals.get(only.binding.local);
      return values?.length === 1 ? literalIn(values[0] ?? null) : COMPUTED;
    },
  };
};
