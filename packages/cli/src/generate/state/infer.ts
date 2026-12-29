import { dirname, resolve } from "node:path";
import { createdStateTypeName, type StateTypeSource, stateTypeName } from "../emit/types.ts";
import type { EventModel, ProjectModel } from "../model.ts";
import { asProjectReadsIt } from "./project-config.ts";

export interface StateWarning {
  readonly aggregate: string;
  readonly message: string;
}

export interface InferStatesArgs {
  readonly model: ProjectModel;
  readonly tsconfigPath: string;
  // Absolute: TypeScript's reads are matched against it. The file must exist on disk so the
  // project includes it, though its content is served from memory.
  readonly typesPath: string;
  // Types every state to infer as `core.UnknownState`, which is what makes each `evolve` return
  // only the fields it sets.
  readonly typesContent: string;
  readonly renderTypes: (states: Readonly<Record<string, StateTypeSource>>) => string;
}

export interface InferStatesResult {
  readonly states: Readonly<Record<string, StateTypeSource>>;
  readonly warnings: readonly StateWarning[];
}

export interface InferStatesFunction {
  (args: InferStatesArgs): Promise<InferStatesResult>;
}

interface FieldTypes {
  // Each type an event gives the field, printed, with the members it has in a union.
  readonly types: Map<string, readonly string[]>;
  readonly events: Set<string>;
}

type Fields = Map<string, FieldTypes>;

interface AggregateFields {
  readonly fields: Fields;
  /**
   * The fields every `begin` always sets, required once the aggregate exists; `null` when no
   * event exports `begin`.
   */
  readonly required: ReadonlySet<string> | null;
}

interface Checkers {
  readonly api: import("typescript/unstable/async").API;
  readonly project: import("typescript/unstable/async").Project;
  readonly enclosing: import("typescript/unstable/ast").Node;
}

const UNKNOWN = "unknown";

const renderState = ({ fields, required }: AggregateFields): string => {
  const names = [...fields.keys()].sort();
  if (names.length === 0) return "Record<never, never>";
  const lines = names.map((name) => {
    const { types } = fields.get(name) as FieldTypes;
    const printed = [...types.keys()].sort();
    // A lone function type prints without the parentheses it takes next to others, so several
    // types are joined by their members, each listed once.
    const members =
      printed.length === 1
        ? printed
        : [...new Set(printed.flatMap((type) => types.get(type) as readonly string[]))];
    const type = members
      .join(" | ")
      .split("\n")
      .map((line, index) => (index === 0 || line.startsWith(" ") ? line : `  ${line}`))
      .join("\n");
    return `  readonly ${name}${required?.has(name) === true ? "" : "?"}: ${type};`;
  });
  return `{\n${lines.join("\n")}\n}`;
};

const statesOf = (
  fields: ReadonlyMap<string, AggregateFields>,
): Readonly<Record<string, StateTypeSource>> =>
  Object.fromEntries(
    [...fields.entries()].map(([name, aggregateFields]) => [
      name,
      { inferred: renderState(aggregateFields), created: aggregateFields.required !== null },
    ]),
  );

// Enough for a field computed from another field computed from the state, and so on: each pass
// types one more link of the chain.
const MAX_PASSES = 5;

// What reading a field off a state with no type yet leaves in a printed type: `any` once it is
// computed with, `unknown` when it is taken as it is. Not inside a string literal, nor as the name
// of a property.
const UNTYPED = /(?<![\w"'`.])(?:any|unknown)(?![\w"'`]|\??:)/;
const TAINTED = /(?<![\w"'`.])any(?![\w"'`]|\??:)/;

// What the next pass reads the state as: each field without the types that reading the state
// leaves untyped, and without the field when nothing else is left.
const seedOf = (
  fields: ReadonlyMap<string, AggregateFields>,
): ReadonlyMap<string, AggregateFields> =>
  new Map(
    [...fields].map(([name, { fields: aggregateFields, required }]) => [
      name,
      {
        required,
        fields: new Map(
          [...aggregateFields].flatMap(([field, { types, events }]) => {
            const typed = [...types].filter(([type]) => !UNTYPED.test(type));
            return typed.length > 0 ? [[field, { types: new Map(typed), events }] as const] : [];
          }),
        ),
      },
    ]),
  );

// The fields, by aggregate, whose types differ between two passes.
const changedFields = (
  before: ReadonlyMap<string, AggregateFields>,
  after: ReadonlyMap<string, AggregateFields>,
): Map<string, readonly string[]> => {
  const typeOf = (fields: AggregateFields | undefined, name: string): string =>
    [...(fields?.fields.get(name)?.types.keys() ?? [])].sort().join(" | ");
  const changed = new Map<string, readonly string[]>();
  for (const [aggregate, fields] of after) {
    const names = [...fields.fields.keys()].filter(
      (name) => typeOf(fields, name) !== typeOf(before.get(aggregate), name),
    );
    if (names.length > 0) changed.set(aggregate, names);
  }
  return changed;
};

// The fields an `evolve` that reads the state returns with a type that `pattern` matches.
const readFromState = (events: readonly EventReturns[], pattern: RegExp): string[] =>
  events
    .filter(({ readsState }) => readsState)
    .flatMap(({ evolve }) => [...(evolve ?? [])])
    .filter(([, { type }]) => pattern.test(type))
    .map(([name]) => name);

// Serves `content` as `.bounda/types.ts` and returns the checkers of the project that reads it.
const serveTypes = async (
  checkers: Checkers,
  typesPath: string,
  types: TypesInMemory,
  content: string,
): Promise<Checkers> => {
  types.content = content;
  const snapshot = await checkers.api.updateSnapshot({ fileChanges: { changed: [typesPath] } });
  const project =
    snapshot.getProject(checkers.project.configFileName) ??
    snapshot.getProjects()[0] ??
    checkers.project;
  const typesFile = await project.program.getSourceFile(typesPath);
  const enclosing = typesFile?.statements[typesFile.statements.length - 1] ?? checkers.enclosing;
  return { api: checkers.api, project, enclosing };
};

// The node naming a top-level `const` or `function` called `name`; only an exported one when
// `exported` is set.
const declaredName = (
  ts: typeof import("typescript/unstable/ast"),
  file: import("typescript/unstable/ast").SourceFile,
  name: string,
  exported: boolean,
): import("typescript/unstable/ast").Node | null => {
  for (const statement of file.statements) {
    const isExported = (statement as { modifiers?: readonly { kind: number }[] }).modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (exported && !isExported) continue;
    if (statement.kind === ts.SyntaxKind.VariableStatement) {
      for (const declaration of (statement as import("typescript/unstable/ast").VariableStatement)
        .declarationList.declarations) {
        if (declaration.name.getText(file) === name) return declaration.name;
      }
    }
    if (statement.kind === ts.SyntaxKind.FunctionDeclaration) {
      const declared = (statement as import("typescript/unstable/ast").FunctionDeclaration).name;
      if (declared !== undefined && declared.getText(file) === name) return declared;
    }
  }
  return null;
};

/**
 * The declaration a module exports under `exportName`, as `export const`, `export function` or
 * an `export { local as exportName }` list, which discovery counts as an export too.
 */
const exportedFunction = (
  ts: typeof import("typescript/unstable/ast"),
  file: import("typescript/unstable/ast").SourceFile,
  exportName: "evolve" | "begin",
): import("typescript/unstable/ast").Node | null => {
  const declared = declaredName(ts, file, exportName, true);
  if (declared !== null) return declared;
  for (const statement of file.statements) {
    if (statement.kind !== ts.SyntaxKind.ExportDeclaration) continue;
    const declaration = statement as import("typescript/unstable/ast").ExportDeclaration;
    const clause = declaration.exportClause;
    if (declaration.moduleSpecifier !== undefined || clause?.kind !== ts.SyntaxKind.NamedExports) {
      continue;
    }
    for (const element of (clause as import("typescript/unstable/ast").NamedExports).elements) {
      if (element.name.getText(file) !== exportName) continue;
      return declaredName(ts, file, (element.propertyName ?? element.name).getText(file), false);
    }
  }
  return null;
};

// Whether the function a declaration names can read the state: not when it takes no argument or
// destructures its argument without `state`.
const mayReadState = (
  ts: typeof import("typescript/unstable/ast"),
  file: import("typescript/unstable/ast").SourceFile,
  name: import("typescript/unstable/ast").Node,
): boolean => {
  const declaration = name.parent;
  const fn =
    declaration.kind === ts.SyntaxKind.VariableDeclaration
      ? (declaration as import("typescript/unstable/ast").VariableDeclaration).initializer
      : declaration;
  const parameters = (
    fn as {
      readonly parameters?: readonly import("typescript/unstable/ast").ParameterDeclaration[];
    }
  )?.parameters;
  if (parameters === undefined) return true;
  const [argument] = parameters;
  if (argument === undefined) return false;
  if (argument.name.kind !== ts.SyntaxKind.ObjectBindingPattern) return true;
  return (argument.name as import("typescript/unstable/ast").ObjectBindingPattern).elements.some(
    (element) =>
      element.dotDotDotToken !== undefined ||
      (element.propertyName ?? element.name)?.getText(file) === "state",
  );
};

interface PrintedType {
  readonly type: string;
  // As each prints next to others in a union.
  readonly members: readonly string[];
}

const UNKNOWN_TYPE: PrintedType = { type: UNKNOWN, members: [UNKNOWN] };

interface ReturnedField extends PrintedType {
  readonly absent: boolean;
}

// What a `begin` or an `evolve` returns, by field.
type Returned = ReadonlyMap<string, ReturnedField>;

interface EventReturns {
  readonly event: EventModel;
  readonly begin: Returned | null;
  readonly evolve: Returned | null;
  // Whether what `evolve` returns depends on the types of the state: it came out untyped from the
  // first pass, which reads it against `core.UnknownState`. Only such an `evolve` is read again.
  readonly readsState: boolean;
}

// Reads what an event's `begin` and `evolve` return, or, given what an earlier pass read, only
// its `evolve` again when that one reads the state.
const readReturns = async (
  typescript: typeof import("typescript/unstable/async"),
  ts: typeof import("typescript/unstable/ast"),
  factory: typeof import("typescript/unstable/ast/factory"),
  checkers: Checkers,
  event: EventModel,
  previous: EventReturns | undefined,
  warn: (message: string) => void,
): Promise<EventReturns | null> => {
  if (previous !== undefined && !previous.readsState) return previous;
  const { checker, program, emitter } = checkers.project;
  const file = await program.getSourceFile(event.path);
  if (file === undefined) {
    warn(
      `${event.relativePath} is not part of the TypeScript project, so its begin and evolve were skipped`,
    );
    return null;
  }
  const flags =
    typescript.NodeBuilderFlags.NoTruncation | typescript.NodeBuilderFlags.UseFullyQualifiedType;
  const maybeAbsent =
    typescript.TypeFlags.Any |
    typescript.TypeFlags.Unknown |
    typescript.TypeFlags.Undefined |
    typescript.TypeFlags.Void;
  // Each member is printed inside a union of its own, so it takes the parentheses the printer gives
  // it next to others, and `boolean` or an enum stays whole.
  const print = async (type: import("typescript/unstable/async").Type): Promise<PrintedType> => {
    const node = await checker.typeToTypeNode(type, checkers.enclosing, flags);
    if (node === undefined) return UNKNOWN_TYPE;
    const members = await Promise.all(
      (node.kind === ts.SyntaxKind.UnionType
        ? (node as import("typescript/unstable/ast").UnionTypeNode).types
        : [node]
      ).map((member) => emitter.printNode(factory.createUnionTypeNode([member]))),
    );
    const unique = [...new Set(members)];
    // Spreading a state field whose type is a union, `{ ...state.prices, [zone]: price }`, gives a
    // union of objects that print the same; kept apart, they would grow the type on every pass.
    return {
      type: unique.length === members.length ? await emitter.printNode(node) : unique.join(" | "),
      members: unique,
    };
  };
  const read = async (exportName: "evolve" | "begin"): Promise<Returned | null> => {
    const name = exportedFunction(ts, file, exportName);
    if (name === null) return null;
    const symbol = await checker.getSymbolAtLocation(name);
    const type = symbol === undefined ? undefined : await checker.getTypeOfSymbol(symbol);
    const signature =
      type === undefined
        ? undefined
        : (await checker.getSignaturesOfType(type, typescript.SignatureKind.Call))[0];
    const returned =
      signature === undefined ? undefined : await checker.getReturnTypeOfSignature(signature);
    if (returned === undefined) {
      warn(`${event.relativePath}: ${exportName} has no call signature, so it was skipped`);
      return null;
    }
    return new Map(
      await Promise.all(
        (await checker.getPropertiesOfType(returned)).map(async (property) => {
          const propertyType = await checker.getTypeOfSymbol(property);
          const absent =
            (property.flags & typescript.SymbolFlags.Optional) !== 0 ||
            propertyType === undefined ||
            [
              propertyType,
              ...(propertyType.isUnionType() ? ((await propertyType.getTypes()) ?? []) : []),
            ].some((member) => (member.flags & maybeAbsent) !== 0);
          return [
            property.name,
            { ...(propertyType === undefined ? UNKNOWN_TYPE : await print(propertyType)), absent },
          ] as const;
        }),
      ),
    );
  };
  if (previous !== undefined) return { ...previous, evolve: await read("evolve") };
  const begin = await read("begin");
  const evolve = await read("evolve");
  const evolveName = exportedFunction(ts, file, "evolve");
  const readsState =
    evolveName !== null &&
    mayReadState(ts, file, evolveName) &&
    [...(evolve?.values() ?? [])].some(({ type }) => UNTYPED.test(type));
  return { event, begin, evolve, readsState };
};

const fieldsOf = (returns: readonly EventReturns[]): AggregateFields => {
  const fields: Fields = new Map();
  // What each `begin` always sets.
  const opening: ReadonlySet<string>[] = [];
  for (const { event, begin, evolve } of returns) {
    for (const returned of [begin, evolve]) {
      for (const [name, { type, members }] of returned ?? []) {
        const field = fields.get(name) ?? {
          types: new Map<string, readonly string[]>(),
          events: new Set<string>(),
        };
        field.types.set(type, members);
        field.events.add(event.key);
        fields.set(name, field);
      }
    }
    if (begin !== null) {
      opening.push(new Set([...begin].filter(([, { absent }]) => !absent).map(([name]) => name)));
    }
  }
  const [first, ...rest] = opening;
  const required =
    first === undefined
      ? null
      : new Set([...first].filter((name) => rest.every((always) => always.has(name))));
  return { fields, required };
};

interface FieldLocation {
  readonly aggregate: string;
  readonly field: string;
}

// `aggregates` maps every state alias the generator writes, `OrderState` and `OrderCreatedState`,
// to its aggregate.
const fieldAtOffset = (
  content: string,
  offset: number,
  aggregates: ReadonlyMap<string, string>,
): FieldLocation | null => {
  const before = content.slice(0, offset);
  const line = before.split("\n").length - 1;
  const lines = content.split("\n");
  let aggregate: string | null = null;
  // A field's type may run over several lines: what is diagnosed on any of them is the field's.
  let field: string | null = null;
  for (let index = 0; index <= line && index < lines.length; index += 1) {
    const current = lines[index] ?? "";
    const start = /^export type (\w+) = \{$/.exec(current);
    if (start?.[1] !== undefined) {
      aggregate = aggregates.get(start[1]) ?? null;
      field = null;
    }
    const own = /^ {2}readonly (\w+)\??: /.exec(current);
    if (own?.[1] !== undefined) field = own[1];
    if (current.startsWith("}")) {
      aggregate = null;
      field = null;
    }
    if (index === line) {
      return aggregate !== null && field !== null ? { aggregate, field } : null;
    }
  }
  return null;
};

// What TypeScript reads as `.bounda/types.ts`, in place of the file on disk.
interface TypesInMemory {
  content: string;
}

// The configs TypeScript reads that are not on disk, by absolute path.
type ConfigsInMemory = Map<string, string>;

// The checkers of the project, or why there are none.
const openTypes = async (
  api: Checkers["api"],
  tsconfigPath: string,
  typesPath: string,
  configs: ConfigsInMemory,
): Promise<Checkers | string> => {
  const { path: configPath, files } = await asProjectReadsIt({
    tsconfigPath,
    parse: async (path) => (await api.parseConfigFile(path)).options,
  });
  for (const [path, content] of files) configs.set(path, content);
  const snapshot = await api.updateSnapshot({ openProjects: [configPath] });
  const project = snapshot.getProject(configPath) ?? snapshot.getProjects()[0];
  if (project === undefined) return `no TypeScript project could be opened from ${tsconfigPath}`;
  const typesFile = await project.program.getSourceFile(typesPath);
  if (typesFile === undefined) {
    return `${typesPath} is not part of the TypeScript project at ${tsconfigPath}; include it so state can be inferred`;
  }
  const enclosing = typesFile.statements[typesFile.statements.length - 1] ?? typesFile;
  return { api, project, enclosing };
};

interface CompilerProcess {
  // Rejects when TypeScript's process ends.
  readonly ended: Promise<never>;
  close(): Promise<void>;
}

// The client throws a write that fails where nothing can catch it, which ends the whole process, a
// dev server included. What was not written stays unanswered instead, and the end of TypeScript's
// process, the reason it failed, is what says so.
const endQuietly = (stdin: import("node:stream").Writable): void => {
  const { write } = stdin;
  stdin.on("error", () => {});
  stdin.write = (...args: unknown[]): boolean => {
    const written = args.at(-1);
    return Reflect.apply(
      write,
      stdin,
      typeof written === "function" ? [...args.slice(0, -1), () => written()] : args,
    );
  };
};

// TypeScript answers from a process of its own, and a request it dies without answering stays
// pending: `generate` would end without a word, and a dev server would wait for good. Its API does
// not tell, so this watches the process its client holds.
const watchProcess = async (
  api: import("typescript/unstable/async").API,
): Promise<CompilerProcess> => {
  const { client } = api as unknown as {
    readonly client: {
      connect(): Promise<void>;
      readonly process?: import("node:child_process").ChildProcess;
    };
  };
  await client.connect();
  const child = client.process;
  if (child?.stdin) endQuietly(child.stdin);
  const ended = new Promise<never>((_, reject) => {
    child?.once("exit", (code, signal) =>
      reject(new Error(`TypeScript ended before it answered (${signal ?? `code ${code}`})`)),
    );
  });
  // It ends once closed too, when nobody waits on it.
  ended.catch(() => {});
  return {
    ended,
    // Closing asks the process first, which one that is gone does not answer either.
    close: () => Promise.race([ended, api.close()]).catch(() => {}),
  };
};

const openProject = async (
  root: string,
  tsconfigPath: string,
  typesPath: string,
  types: TypesInMemory,
): Promise<
  | {
      readonly checkers: Checkers;
      readonly typescript: typeof import("typescript/unstable/async");
      readonly ts: typeof import("typescript/unstable/ast");
      readonly factory: typeof import("typescript/unstable/ast/factory");
      readonly compiler: CompilerProcess;
    }
  | string
> => {
  let typescript: typeof import("typescript/unstable/async");
  let ts: typeof import("typescript/unstable/ast");
  let factory: typeof import("typescript/unstable/ast/factory");
  try {
    typescript = await import("typescript/unstable/async");
    ts = await import("typescript/unstable/ast");
    factory = await import("typescript/unstable/ast/factory");
  } catch {
    return 'the TypeScript 7.0 that @bounda-dev/cli depends on is not the one it finds, as when the project overrides the version of "typescript" for every package; let @bounda-dev/cli keep its own';
  }
  const configs: ConfigsInMemory = new Map();
  const api = new typescript.API({
    cwd: root,
    fs: {
      readFile: (fileName) => {
        const path = resolve(fileName);
        return path === typesPath ? types.content : configs.get(path);
      },
      fileExists: (fileName) => configs.has(resolve(fileName)) || undefined,
    },
  });
  let compiler: CompilerProcess | undefined;
  try {
    compiler = await watchProcess(api);
    const checkers = await Promise.race([
      compiler.ended,
      openTypes(api, tsconfigPath, typesPath, configs),
    ]);
    if (typeof checkers !== "string") return { checkers, typescript, ts, factory, compiler };
    await compiler.close();
    return checkers;
  } catch (error) {
    await compiler?.close();
    return `TypeScript could not open ${tsconfigPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
};

export const inferStates: InferStatesFunction = async ({
  model,
  tsconfigPath,
  typesPath,
  typesContent,
  renderTypes,
}) => {
  const warnings: StateWarning[] = [];
  const pending = model.aggregates.filter((aggregate) => aggregate.state?.initialState !== true);
  if (pending.length === 0) return { states: {}, warnings };

  const types: TypesInMemory = { content: typesContent };
  const opened = await openProject(model.root, resolve(tsconfigPath), typesPath, types);
  if (typeof opened === "string") {
    for (const aggregate of pending) {
      warnings.push({
        aggregate: aggregate.name,
        message: `${opened}. State stays core.UnknownState; declare initialState in ${dirname(aggregate.events[0]?.relativePath ?? aggregate.directory)}/state.ts to type it`,
      });
    }
    return { states: {}, warnings };
  }
  const { typescript, ts, factory, compiler } = opened;
  let checkers = opened.checkers;
  const aliases = new Map(
    pending.flatMap((aggregate) => [
      [stateTypeName(aggregate.name), aggregate.name],
      [createdStateTypeName(aggregate.name), aggregate.name],
    ]),
  );
  const infer = async (): Promise<InferStatesResult> => {
    type Returns = ReadonlyMap<string, readonly EventReturns[]>;
    // Every event is read at once, and what each warns of is kept until all have been, so the
    // warnings come in the order of the events and not of the answers.
    const readAll = async (previous: Returns | null): Promise<Returns> => {
      const read = await Promise.all(
        pending.map(async ({ name, events }) => {
          const before = previous?.get(name);
          return {
            name,
            events: await Promise.all(
              events.map(async (event) => {
                const messages: string[] = [];
                const returns = await readReturns(
                  typescript,
                  ts,
                  factory,
                  checkers,
                  event,
                  before?.find((earlier) => earlier.event === event),
                  (message) => messages.push(message),
                );
                return { returns, messages };
              }),
            ),
          };
        }),
      );
      for (const { name, events } of read) {
        for (const message of events.flatMap(({ messages }) => messages)) {
          warnings.push({ aggregate: name, message });
        }
      }
      return new Map(
        read.map(({ name, events }) => [
          name,
          events.flatMap(({ returns }) => (returns === null ? [] : [returns])),
        ]),
      );
    };
    const fieldsOfAll = (returns: Returns): Map<string, AggregateFields> =>
      new Map([...returns].map(([name, events]) => [name, fieldsOf(events)]));
    // The first pass reads every `evolve` against `core.UnknownState`, so a field it computes from
    // the state comes out as `any` or `unknown`. Each later pass reads those again against what
    // the one before inferred, until a pass learns nothing new.
    let returns = await readAll(null);
    let fields = fieldsOfAll(returns);
    let unsettled = new Map<string, readonly string[]>();
    if ([...returns.values()].some((events) => events.some(({ readsState }) => readsState))) {
      for (let pass = 1; pass < MAX_PASSES; pass += 1) {
        const seed = seedOf(fields);
        checkers = await serveTypes(checkers, typesPath, types, renderTypes(statesOf(seed)));
        returns = await readAll(returns);
        fields = fieldsOfAll(returns);
        unsettled = changedFields(seed, seedOf(fields));
        if (unsettled.size === 0) break;
      }
      // What still reads a field with no type is as unsettled as what changed on the last pass.
      for (const [aggregateName, changed] of unsettled) {
        const untyped = readFromState(returns.get(aggregateName) ?? [], UNTYPED);
        unsettled.set(aggregateName, [...new Set([...changed, ...untyped])].sort());
      }
    }
    for (const [aggregateName, { fields: aggregateFields }] of fields) {
      // Types `name` as unknown and says which events set it.
      const unknownFrom = (name: string): string => {
        const events = aggregateFields.get(name)?.events ?? new Set<string>();
        aggregateFields.set(name, { types: new Map([[UNKNOWN, UNKNOWN_TYPE.members]]), events });
        return [...events].join(", ");
      };
      const notSettled = unsettled.get(aggregateName) ?? [];
      if (notSettled.length > 0) {
        const events = new Set(notSettled.flatMap((name) => unknownFrom(name).split(", ")));
        warnings.push({
          aggregate: aggregateName,
          message: `fields ${notSettled.map((name) => `"${name}"`).join(", ")} (set by ${[...events].join(", ")}) did not settle within ${MAX_PASSES} passes over the events that read the state; they are typed as unknown. Give them a type where the aggregate begins, or declare initialState in state.ts`,
        });
      }
      // Only an `evolve` that reads the state can leave `any` behind; one a module sets on purpose,
      // `JSON.parse(...)` or a `z.any()` payload, stays.
      const tainted = readFromState(returns.get(aggregateName) ?? [], TAINTED);
      for (const name of new Set(tainted)) {
        if (notSettled.includes(name)) continue;
        warnings.push({
          aggregate: aggregateName,
          message: `field "${name}" (set by ${unknownFrom(name)}) is computed from the state in a way its type could not be inferred from; it is typed as unknown. Give it a type where the aggregate begins, or declare initialState in state.ts`,
        });
      }
    }

    let states = statesOf(fields);
    const content = renderTypes(states);
    if (content !== types.content) checkers = await serveTypes(checkers, typesPath, types, content);
    const diagnostics = await checkers.project.program.getSemanticDiagnostics(typesPath);
    const downgraded = new Set<string>();
    for (const diagnostic of diagnostics) {
      const location = fieldAtOffset(content, diagnostic.pos, aliases);
      if (location === null) continue;
      const aggregateName = location.aggregate;
      const aggregateFields = fields.get(aggregateName)?.fields;
      const field = aggregateFields?.get(location.field);
      if (aggregateFields === undefined || field === undefined) continue;
      const key = `${aggregateName}.${location.field}`;
      if (downgraded.has(key)) continue;
      downgraded.add(key);
      warnings.push({
        aggregate: aggregateName,
        message: `field "${location.field}" (set by ${[...field.events].join(", ")}) has a type that is not visible from .bounda/types.ts (${diagnostic.text}); it is typed as unknown. Export the type or declare initialState in state.ts`,
      });
      aggregateFields.set(location.field, {
        types: new Map([[UNKNOWN, UNKNOWN_TYPE.members]]),
        events: field.events,
      });
    }
    if (downgraded.size > 0) states = statesOf(fields);
    return { states, warnings };
  };
  try {
    return await Promise.race([compiler.ended, infer()]);
  } finally {
    await compiler.close();
  }
};
