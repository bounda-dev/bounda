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
  // or after a type assertion too, followed by nothing but `as` and `satisfies` clauses. Anything
  // else that may export the name is `computed`, and so is every name of a module the reader cannot
  // read whole: one whose brackets it cannot pair up, or that spells a name with an escape. What the
  // module does with the literal after declaring it is not read: the start holds the module to what
  // the generator read.
  readonly literalOf: (name: string) => ExportedLiteral;
}

export interface ReadExportsFunction {
  (source: string): ModuleExports;
}

const ABSENT: ExportedLiteral = { kind: "absent" };
const COMPUTED: ExportedLiteral = { kind: "computed" };

// The span of a lone `const` declarator's initializer.
interface Initializer {
  readonly start: number;
  readonly end: number;
}

// What a name a module declares or exports stands for: its initializer, which the reader reads
// only for a lone `const` declarator and is `null` otherwise, or the local an export list names.
type Binding = { readonly value: Initializer | null } | { readonly local: string };

interface Exported {
  // `null` for a name written as a string with an escape, which may be any name.
  readonly name: string | null;
  readonly binding: Binding;
  // Whether a destructuring pattern holds the name, which may be a key or a default's.
  readonly pattern: boolean;
}

const UNREAD: Binding = { value: null };

interface Declarator {
  // Every name its binding holds, since the reader does not tell a pattern's keys from its bindings.
  readonly names: readonly string[];
  readonly pattern: boolean;
  readonly value: Initializer | null;
}

interface Brackets {
  // Where each opening bracket closes: `tokens.length` for one never closed.
  readonly closers: readonly number[];
  // Whether every bracket pairs up, so that the top level is where the reader takes it to be.
  readonly balanced: boolean;
}

// What a type's `<` leads to: the `>` that closes it, or where the type ends within it, `null` for
// one that holds no type.
type TypeAngle = { readonly closes: number } | { readonly ends: number | null };

// A `<` that may open type arguments, after an operand, or type parameters, which may hold a
// default.
interface OpenAngle {
  readonly index: number;
  readonly call: boolean;
  // After `async`, which a call's type arguments or an async arrow's type parameters may follow.
  readonly async: boolean;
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
// What makes the name after it a property's.
const NAMING_BEFORE: ReadonlySet<string | undefined> = new Set([".", "?."]);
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

const is = (token: Token | undefined, text: string): boolean => token?.text === text;

const nameOf = (token: Token | undefined): string | null =>
  token?.kind === "name" ? token.text : (token?.value ?? null);

const isOpener = (token: Token): boolean => CLOSER_OF.has(token.text);

// Whether the token at `index` is a property's name, which ends what it stands in like any name
// whatever word it spells: `lib.default`, `guards.is`.
const isProperty = (list: readonly Token[], index: number): boolean =>
  NAMING_BEFORE.has(list[index - 1]?.text);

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
      if (isProperty(list, index)) return true;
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

// Neither a call, an element access nor a tag applies to an `as` or `satisfies` expression, and a
// type takes no `[` past a line break, so a line that starts with one starts a statement.
const continuesClause = (token: Token): boolean =>
  !is(token, "(") && !is(token, "[") && token.kind !== "template" && continues(token);

// Whether a type may end with the token at `index`, after which a `-` subtracts rather than signs a
// number, and a line break ends it.
const endsType: CanEndFunction = (list, index) => {
  const token = list[index] as Token;
  if (token.kind === "punctuator") return TYPE_ENDS.has(token.text);
  return isProperty(list, index) || !TYPE_OPERANDS.has(token.text);
};

const bracketsOf = (tokens: readonly Token[]): Brackets => {
  const closers = tokens.map(() => tokens.length);
  const open: { readonly index: number; readonly closer: string }[] = [];
  let balanced = true;
  tokens.forEach((token, index) => {
    const closer = CLOSER_OF.get(token.text);
    if (closer !== undefined) {
      open.push({ index, closer });
    } else if (CLOSERS.has(token.text)) {
      const last = open.at(-1);
      if (last?.closer === token.text) {
        closers[last.index] = index;
        open.pop();
      } else {
        balanced = false;
      }
    }
  });
  return { closers, balanced: balanced && open.length === 0 };
};

// Reads the module's top-level statements, a bracket's content skipped whole, so that only what
// stands at the top level declares or exports.
export const readExports: ReadExportsFunction = (source) => {
  const tokens = tokenize(source);
  const { closers, balanced } = bracketsOf(tokens);
  // Read whole only where every bracket pairs up and no `\` outside a literal escapes a name, which
  // may then spell any name.
  const readable = balanced && tokens.every((token) => token.text !== "\\");
  const exported: Exported[] = [];
  // What each name the module declares outside a destructuring pattern stands for: a name a
  // pattern holds may be a key or a default's, and binds only where nothing else declares it, as
  // two top-level bindings of one name do not compile.
  const locals = new Map<
    string,
    { readonly value: Initializer | null; readonly declarations: number }
  >();
  let reExportsAll = false;

  const bind = (
    name: string | null,
    value: Initializer | null,
    exports: boolean,
    pattern = false,
  ): void => {
    if (name === null) return;
    if (!pattern) {
      locals.set(name, { value, declarations: (locals.get(name)?.declarations ?? 0) + 1 });
    }
    if (exports) exported.push({ name, binding: { value }, pattern });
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

  // What a type's scan found past each `<` it met: the `>` that closes it, or where a type that
  // holds it ends, `null` when that type holds none. Within angles a type ends alike wherever it
  // started, so a later scan takes it from here and no `<` is scanned twice.
  const typeAngles = new Map<number, TypeAngle>();

  // Past the type of an `as` or `satisfies` clause, or of an arrow's return, that starts at `start`:
  // at the first token a type cannot hold, or at `start` itself when it holds a `<` that does not
  // close before its statement ends: that `<` compares, so the clause holds no type.
  const typeEnd = (start: number): number => {
    // Every `<` met and not closed yet.
    const open: number[] = [];
    const endsWithin = (end: number | null): number => {
      for (const angle of open) typeAngles.set(angle, { ends: end });
      return end ?? start;
    };
    const stop = (index: number): number => (open.length === 0 ? index : endsWithin(null));
    for (let index = start; index < tokens.length; index = next(index)) {
      const token = tokens[index] as Token;
      const previous = tokens[index - 1] as Token;
      if (index > start && startsDeclaration(index)) return stop(index);
      if (index > start && open.length === 0) {
        const goesOn =
          is(token, "|") ||
          is(token, "&") ||
          (TYPE_OPERANDS.has(previous.text) && !isProperty(tokens, index - 1));
        if (token.newline && !goesOn) return index;
      }
      if (is(token, "<")) {
        const known = typeAngles.get(index);
        if (known === undefined) open.push(index);
        else if ("closes" in known) index = known.closes;
        else return endsWithin(known.ends);
      } else if (is(token, ">")) {
        if (open.length === 0) return index;
        typeAngles.set(open.pop() as number, { closes: index });
      } else if (open.length === 0 && OPERATOR_WORDS.has(token.text)) {
        return index;
      } else if (is(token, "=>") && !is(previous, ")")) {
        // A type holds a `=>` only after a function type's parameters: this one is an arrow's.
        return endsWithin(index);
      } else if (token.kind === "punctuator" && !isOpener(token)) {
        const allowed = open.length === 0 ? TYPE_PUNCTUATORS : TYPE_ARGUMENT_PUNCTUATORS;
        // A type holds a `-` only as a number's sign: after an operand it subtracts.
        const sign = is(token, "-") && (index === start || !endsType(tokens, index - 1));
        if (!allowed.has(token.text) && !sign) return stop(index);
      }
    }
    return stop(tokens.length);
  };

  // Where the type arguments or parameters each `<` a scan met end, as `typeArgumentsEnd` gives
  // it: a scan settles every `<` it meets, so that no `<` is scanned twice and reading stays linear
  // however many go unclosed.
  const typeArguments = new Map<number, number | null>();

  // Past the type arguments or parameters a `<` opens in an expression, which a call or an arrow's
  // parameters follow: `null` when it compares, as one that does not close before its statement
  // ends does. After an operand they are a call's arguments, which hold no default as parameters
  // may.
  const typeArgumentsEnd = (start: number): number | null => {
    const known = typeArguments.get(start);
    if (known !== undefined) return known;
    // Every `<` met and not closed yet, innermost last; those from `defaulted` on have met no `=`.
    const open: OpenAngle[] = [];
    let defaulted = 0;
    // Each `<` after `async` that met a `=`: an async arrow's type parameters if an arrow follows.
    const defaultedAsync = new Set<number>();
    const arrowAfter = (parameters: number): boolean => {
      const after = next(parameters);
      return (
        is(tokens[after], "=>") || (is(tokens[after], ":") && is(tokens[typeEnd(after + 1)], "=>"))
      );
    };
    const settle = (index: number, end: number | null): void => {
      if (!typeArguments.has(index)) typeArguments.set(index, end);
    };
    for (let index = start; index < tokens.length; index = next(index)) {
      const token = tokens[index] as Token;
      if (startsDeclaration(index)) break;
      if (is(token, "<")) {
        const call = canEnd(tokens, index - 1);
        open.push({ index, call, async: call && is(tokens[index - 1], "async") });
      } else if (is(token, ">")) {
        const closed = open.pop() as OpenAngle;
        defaulted = Math.min(defaulted, open.length);
        const leads =
          is(tokens[index + 1], "(") &&
          (!defaultedAsync.has(closed.index) || arrowAfter(index + 1));
        settle(closed.index, leads ? index + 1 : null);
        if (open.length === 0) break;
      } else if (
        token.kind === "punctuator" &&
        !isOpener(token) &&
        !TYPE_ARGUMENT_LIST_PUNCTUATORS.has(token.text) &&
        // A number's sign, as in a literal type: `<T extends -1>`, as `typeEnd` tells it.
        !(is(token, "-") && !endsType(tokens, index - 1))
      ) {
        if (!is(token, "=")) break;
        for (const angle of open.slice(defaulted)) {
          if (angle.async) defaultedAsync.add(angle.index);
          else if (angle.call) settle(angle.index, null);
        }
        defaulted = open.length;
      }
    }
    for (const angle of open) settle(angle.index, null);
    return typeArguments.get(start) ?? null;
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
        let clause = !is(token, ":");
        index = typeEnd(type);
        // A clause may follow a type that ends like no operand does: `as const satisfies T`.
        while (is(tokens[index], "as") || is(tokens[index], "satisfies")) {
          type = index + 1;
          clause = true;
          index = typeEnd(type);
        }
        // A type that ends at a line break ends the statement there unless the next line goes on
        // with it, though it may end like no operand does: `as const`, `satisfies Array<T>`.
        const following = tokens[index];
        const goesOn = clause ? continuesClause : continues;
        if (index > type && following?.newline && !goesOn(following)) return index;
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
      const pattern = is(tokens[at], "{") || is(tokens[at], "[");
      const names = namesIn(at, next(at));
      at = declaratorEnd(next(at), start);
      let value: Initializer | null = null;
      if (is(tokens[at], "=")) {
        const end = expressionEnd(at + 1, start);
        value = pattern ? null : { start: at + 1, end };
        at = end;
      }
      declarators.push({ names, pattern, value });
      if (!is(tokens[at], ",")) break;
      at += 1;
    }
    // A `declare`d one is left out at run time, whatever its initializer says, even where the
    // statement before, going on in a doubt, took its `declare`.
    const ambient = is(tokens[index - 1], "declare") && !isProperty(tokens, index - 1);
    const lone = declarators.length === 1 && is(tokens[index], "const") && !ambient;
    for (const { names, pattern, value } of declarators) {
      for (const name of names) bind(name, lone ? value : null, exports, pattern);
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
    if (types !== null) return types;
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
    const end = statementEnd(start);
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
        exported.push({ name: nameOf(tokens[index + 2]), binding: UNREAD, pattern: false });
      } else {
        reExportsAll = true;
      }
      return statementEnd(start);
    }
    if (is(token, "{")) {
      const from = is(tokens[next(index)], "from");
      for (const { first, last, type } of listEntries(index)) {
        if (type) continue;
        const local = from ? null : nameOf(first);
        exported.push({
          name: nameOf(last),
          binding: local === null ? UNREAD : { local },
          pattern: false,
        });
      }
      return statementEnd(start);
    }
    if (is(token, "default")) {
      exported.push({ name: "default", binding: UNREAD, pattern: false });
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

  const literalIn = (initializer: Initializer | null): ExportedLiteral => {
    if (initializer === null) return COMPUTED;
    const value = literalBetween(initializer.start, initializer.end);
    return value === null ? COMPUTED : { kind: "literal", value };
  };

  return {
    reExportsAll,
    names: new Set(exported.flatMap(({ name }) => (name === null ? [] : [name]))),
    literalOf: (name) => {
      if (!readable) return COMPUTED;
      const all = exported.filter((entry) => entry.name === name || entry.name === null);
      const declared = all.filter((entry) => !entry.pattern);
      const named = declared.length > 0 ? declared : all;
      const [only] = named;
      if (only === undefined) return ABSENT;
      if (named.length > 1 || only.name === null) return COMPUTED;
      if ("value" in only.binding) return literalIn(only.binding.value);
      const local = locals.get(only.binding.local);
      return local?.declarations === 1 ? literalIn(local.value) : COMPUTED;
    },
  };
};
