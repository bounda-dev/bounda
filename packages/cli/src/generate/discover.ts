import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
  BOUNDA_AGGREGATE,
  commandLineageProblems,
  formerNameProblem,
  type LineageExport,
  lineageProblems,
  mergedNameProblem,
  mergedReactionProblem,
  missingAggregateIdProblem,
  policyTrigger,
  RECIPIENT_HANDLERS,
  type RefusedCommandExport,
  reactionNameProblems,
  refusedCommandExportProblem,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "@bounda-dev/core";
import {
  APP_TYPE_NAMES,
  classificationTypeName,
  createdStateTypeName,
  eventsTypeName,
  forgettingTypeName,
  portsTypeName,
  recipientsTypeName,
  rowTypeName,
  stateTypeName,
} from "./emit/types.ts";
import { BOUNDA_LINEAGE, type Lineage, type LineageEntry, lineageOf } from "./lineage.ts";
import { readExports } from "./literal-export.ts";
import type {
  AggregateModel,
  CommandModel,
  CommandUpcastModel,
  EventModel,
  GenerateWarning,
  ImplementationModel,
  ModuleRef,
  PolicyModel,
  PortModel,
  ProcessDeadlineModel,
  ProcessHandlerModel,
  ProcessModel,
  ProjectionModel,
  ProjectModel,
  QueryModel,
  ReadModelModel,
  RetiredAggregateModel,
  RetiredEventModel,
  RetiredProcessModel,
  StateModel,
  UpcastModel,
} from "./model.ts";
import {
  compareNames,
  isKebabCase,
  joinKeys,
  keyOf,
  processDeadlineOf,
  processHandlerEventOf,
  typeNameOf,
} from "./naming.ts";
import { createProblemCollector, type ProblemCollector } from "./problems.ts";
import {
  checkStreamLineage,
  LONE_CONST,
  readStreamModule,
  retiredFolderProblem,
  retiredSourceProblem,
  type StreamLineageEntry,
} from "./stream-lineage.ts";
import { isFolderMetadata } from "./write.ts";

export interface DiscoverProjectArgs {
  readonly root: string;
  readonly appDir?: string;
}

export interface DiscoveredProject extends ProjectModel {
  readonly warnings: readonly GenerateWarning[];
}

export interface DiscoverProjectFunction {
  (args: DiscoverProjectArgs): Promise<DiscoveredProject>;
}

const TYPES_DIRECTORY = "+types";
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([TYPES_DIRECTORY, "node_modules"]);
const IGNORED_SUFFIXES: readonly string[] = [".test.ts", ".test-d.ts", ".d.ts"];
const DOMAIN = "domain";
const READ = "read";

/**
 * What the generator reads of the application directory, which may be the project root, with
 * `node_modules` in it: it lists, watches and cleans these and nothing beside them.
 */
export const SOURCE_DIRECTORIES: readonly string[] = [DOMAIN, READ];

const STATE = "state";
const VIEW = "view";
const INDEX = "index";
const RENAMED_TIMEOUT_HANDLER = "on-timeout";
const UPCAST_SUFFIX = ".upcast";
const STATE_UPCAST = `${STATE}${UPCAST_SUFFIX}`;

interface Listing {
  readonly directories: readonly string[];
  readonly modules: readonly string[];
  readonly others: readonly string[];
}

const isIgnored = (entry: Dirent): boolean =>
  entry.name.startsWith("_") ||
  entry.name.startsWith(".") ||
  (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) ||
  (entry.isFile() && IGNORED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix)));

// What the generator left behind for modules that are gone: `+types` directories and nothing else
// but folder metadata, at any depth. Such a directory is no aggregate or read model; the run
// removes it.
const holdsOnlyGenerated = async (directory: string): Promise<boolean> => {
  let generated = false;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (isFolderMetadata(entry.name)) continue;
    if (!entry.isDirectory()) return false;
    if (
      entry.name !== TYPES_DIRECTORY &&
      !(await holdsOnlyGenerated(join(directory, entry.name)))
    ) {
      return false;
    }
    generated = true;
  }
  return generated;
};

const list = async (directory: string): Promise<Listing> => {
  const entries = (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => !isIgnored(entry),
  );
  const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));
  const directories = sorted.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const leftovers = await Promise.all(
    directories.map((name) => holdsOnlyGenerated(join(directory, name))),
  );
  return {
    directories: directories.filter((_, index) => !leftovers[index]),
    modules: sorted
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name.slice(0, -".ts".length)),
    others: sorted
      .filter((entry) => entry.isFile() && !entry.name.endsWith(".ts"))
      .map((entry) => entry.name),
  };
};

const byKey = <T extends { readonly key: string }>(a: T, b: T): number =>
  compareNames(a.key, b.key);

interface Context {
  readonly root: string;
  readonly problems: ProblemCollector;
  /**
   * The keys of every aggregate of the app: a folder named after one holds that aggregate's events.
   */
  readonly aggregates: ReadonlySet<string>;
  /**
   * The keys of the retired ones, whose events nothing reacts to.
   */
  readonly retiredAggregates: ReadonlySet<string>;
  // The name each aggregate, current or retired, is now, by every name it had.
  readonly formerAggregates: ReadonlyMap<string, string>;
  readonly warnings: GenerateWarning[];
  /**
   * What each command's upcast module exports as `formerly`, as written, by the module's path: the
   * names are held to every command of the app once all are found.
   */
  readonly commandFormerly: Map<string, string | readonly string[]>;
}

// What is wrong with a folder of reactions or projections named after a name an aggregate had:
// `null` for one that names none.
const formerFolderProblem = (context: Context, folder: string): string | null => {
  const current = context.formerAggregates.get(keyOf(folder));
  if (current === undefined) return null;
  return context.retiredAggregates.has(current)
    ? retiredSourceProblem(current)
    : `"${keyOf(folder)}" is a name the aggregate "${current}" had; name the folder after the aggregate as it is now`;
};

const moduleRef = (context: Context, path: string): ModuleRef => ({
  path,
  relativePath: relative(context.root, path).split("\\").join("/"),
});

const checkName = (context: Context, path: string, name: string, what: string): boolean => {
  if (isKebabCase(name)) return true;
  context.problems.add(
    path,
    `${what} names must be kebab-case (lower-case letters, digits and dashes)`,
  );
  return false;
};

const rejectOthers = (context: Context, directory: string, listing: Listing): void => {
  for (const name of listing.others) {
    context.problems.add(join(directory, name), "only .ts modules are allowed here");
  }
};

const PORTS_HINT =
  "a port is <port>.ts at the aggregate root; its implementations live in infrastructure/<port>/<implementation>.ts";

const rejectPortFile = (context: Context, path: string, name: string): boolean => {
  if (!name.includes(".")) return false;
  context.problems.add(path, PORTS_HINT);
  return true;
};

interface PolicyFolder {
  readonly aggregate: string;
  /**
   * The aggregate whose events the folder's policies react to: the owner for `policies/`, the
   * folder's aggregate for `policies/<aggregate>/`.
   */
  readonly source: string;
}

const discoverPolicyModules = (
  context: Context,
  directory: string,
  listing: Listing,
  names: readonly string[],
  folder: PolicyFolder,
): readonly PolicyModel[] => {
  const foreign = folder.source !== folder.aggregate;
  for (const name of names) {
    context.problems.add(join(directory, name), `a policy is a file; ${PORTS_HINT}`);
  }
  const policies: PolicyModel[] = [];
  for (const name of listing.modules) {
    const path = join(directory, `${name}.ts`);
    if (rejectPortFile(context, path, name)) continue;
    if (!checkName(context, path, name, "Policy")) continue;
    policies.push({
      ...moduleRef(context, path),
      key: foreign ? joinKeys(folder.source, keyOf(name)) : keyOf(name),
      // Read and resolved once every aggregate's events are known: see `resolvePolicyTriggers`.
      on: null,
      triggerKeys: [],
      source: foreign ? folder.source : null,
      ...(foreign ? { localKey: keyOf(name) } : {}),
    });
  }
  return policies;
};

const discoverPolicies = async (
  context: Context,
  directory: string,
  aggregate: string,
): Promise<readonly PolicyModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  const isAggregate = (name: string): boolean =>
    context.aggregates.has(keyOf(name)) ||
    context.retiredAggregates.has(keyOf(name)) ||
    context.formerAggregates.has(keyOf(name)) ||
    keyOf(name) === BOUNDA_AGGREGATE;
  const policies = [
    ...discoverPolicyModules(
      context,
      directory,
      listing,
      listing.directories.filter((name) => !isAggregate(name)),
      { aggregate, source: aggregate },
    ),
  ];
  for (const name of listing.directories.filter(isAggregate)) {
    const folder = join(directory, name);
    if (context.retiredAggregates.has(keyOf(name))) {
      context.problems.add(folder, retiredSourceProblem(keyOf(name)));
      continue;
    }
    const former = formerFolderProblem(context, name);
    if (former !== null) {
      context.problems.add(folder, former);
      continue;
    }
    if (keyOf(name) === aggregate) {
      context.problems.add(
        folder,
        `these are ${aggregate}'s own policies; put them in policies/ directly`,
      );
      continue;
    }
    const inner = await list(folder);
    rejectOthers(context, folder, inner);
    if (inner.modules.includes(INDEX)) {
      context.problems.add(
        join(folder, `${INDEX}.ts`),
        `"${keyOf(name)}" is an aggregate, so policies/${name}/ holds policies for its events; name the policy differently`,
      );
    }
    for (const child of inner.directories.filter(isAggregate)) {
      context.problems.add(
        join(folder, child),
        "a folder of another aggregate's policies holds policies, not more aggregates",
      );
    }
    policies.push(
      ...discoverPolicyModules(
        context,
        folder,
        inner,
        inner.directories.filter((child) => !isAggregate(child)),
        { aggregate, source: keyOf(name) },
      ),
    );
  }
  return policies.sort(byKey);
};

// The event a process handler's file names, by the name it has now, or what is wrong with it:
// `of` says whose events, "this aggregate" or "the aggregate "<name>"", and `siblings` the event
// keys of the process's other handlers of that aggregate.
const handledEvent = (
  lineage: Lineage,
  eventKey: string,
  aggregate: string,
  of: string,
  siblings: readonly string[],
): { readonly event: LineageEntry } | { readonly problem: string } => {
  const event = lineage.get(typeNameOf(eventKey));
  if (event === undefined) return { problem: `"${eventKey}" is not an event of ${of}` };
  if (event.retired) {
    return {
      problem:
        event.key === eventKey
          ? `"${eventKey}" is a retired event of ${of}, which nothing reacts to; delete the handler`
          : `"${eventKey}" is now "${event.key}", a retired event of ${of}, which nothing reacts to; delete the handler`,
    };
  }
  if (!event.merged) return { event };
  return {
    problem: mergedReactionProblem({
      name: typeNameOf(eventKey),
      type: event.typeName,
      aggregate,
      reaction: "handler",
      handledBy: siblings.find((sibling) => {
        const other = lineage.get(typeNameOf(sibling));
        return other?.key === event.key && !other.retired && !other.merged;
      }),
    }),
  };
};

// A process's `state.upcast.ts`: the schema history of its state, and nothing else.
const discoverStateUpcast = async (context: Context, path: string): Promise<ModuleRef | null> => {
  const exports = readExports(await readFile(path, "utf8"));
  if (exports.reExportsAll) {
    context.problems.add(path, reExportProblem(`${UPCASTS_EXPORT}" and "${DEADLINES_EXPORT}`));
    return null;
  }
  const besides = [...exports.names].filter((name) => !STATE_UPCAST_EXPORTS.has(name));
  if (besides.length > 0) {
    context.problems.add(
      path,
      `exports ${quoted(besides)}: state.upcast.ts exports only "${UPCASTS_EXPORT}" and "${DEADLINES_EXPORT}", the schema history of the process's state`,
    );
    return null;
  }
  if (!exports.names.has(UPCASTS_EXPORT)) {
    context.problems.add(
      path,
      `exports no "${UPCASTS_EXPORT}": state.upcast.ts holds the schema history of the process's state`,
    );
    return null;
  }
  return moduleRef(context, path);
};

type DiscoveredProcess = (
  | { readonly current: ProcessModel }
  | { readonly retired: RetiredProcessModel }
) & { readonly lineage: StreamLineageEntry };

const discoverProcess = async (
  context: Context,
  directory: string,
  name: string,
  aggregate: string,
  lineage: Lineage,
): Promise<DiscoveredProcess | null> => {
  const index = join(directory, `${INDEX}.ts`);
  if (!(await exists(index))) {
    context.problems.add(directory, "a process directory needs an index.ts with its config");
    return null;
  }
  const declared = readStreamModule({
    problems: context.problems,
    path: index,
    text: await readFile(index, "utf8"),
    of: "process",
  });
  if (declared === null) return null;
  const listing = await list(directory);
  const streamLineage: StreamLineageEntry = {
    path: index,
    ...(declared.declared === undefined ? {} : { declared: declared.declared }),
  };
  if (declared.retired) {
    if (listing.directories.length > 0 || listing.modules.some((module) => module !== INDEX)) {
      context.problems.add(directory, retiredFolderProblem("process"));
      return null;
    }
    return {
      retired: {
        ...moduleRef(context, index),
        key: keyOf(name),
        directory,
        formerly: declared.formerly,
      },
      lineage: streamLineage,
    };
  }
  rejectOthers(context, directory, listing);
  const handlers: ProcessHandlerModel[] = [];
  for (const child of listing.directories) {
    const folder = join(directory, child);
    if (context.retiredAggregates.has(keyOf(child))) {
      context.problems.add(folder, retiredSourceProblem(keyOf(child)));
      continue;
    }
    const former = formerFolderProblem(context, child);
    if (former !== null) {
      context.problems.add(folder, former);
      continue;
    }
    if (!context.aggregates.has(keyOf(child)) || keyOf(child) === aggregate) {
      context.problems.add(
        folder,
        keyOf(child) === aggregate
          ? `these are ${aggregate}'s own events; put their handlers in the process directory`
          : "a process directory holds only index.ts, state.upcast.ts, on-*.ts and at-*.ts handlers, and folders named after other aggregates",
      );
      continue;
    }
    const inner = await list(folder);
    rejectOthers(context, folder, inner);
    for (const nested of inner.directories) {
      context.problems.add(
        join(folder, nested),
        "a folder of another aggregate's handlers holds only on-<event>.ts",
      );
    }
    for (const module of inner.modules) {
      const path = join(folder, `${module}.ts`);
      const eventKey = processHandlerEventOf(module);
      if (eventKey === null) {
        context.problems.add(path, "process handlers are named on-<event>.ts");
        continue;
      }
      // Told apart once every aggregate's events are known: see `resolveHandlers`.
      handlers.push({
        ...moduleRef(context, path),
        aggregate: keyOf(child),
        eventKey,
        triggerKey: eventKey,
      });
    }
  }
  const deadlines: ProcessDeadlineModel[] = [];
  let stateUpcasts: ModuleRef | null = null;
  const ownHandlers = listing.modules
    .map((module) => processHandlerEventOf(module))
    .filter((eventKey) => eventKey !== null);
  for (const module of listing.modules) {
    if (module === INDEX) continue;
    const path = join(directory, `${module}.ts`);
    if (module === STATE_UPCAST) {
      stateUpcasts = await discoverStateUpcast(context, path);
      continue;
    }
    if (rejectPortFile(context, path, module)) continue;
    if (module === RENAMED_TIMEOUT_HANDLER && !lineage.has(typeNameOf("timeout"))) {
      context.problems.add(path, "the timeout handler is at-timeout.ts now; rename the file");
      continue;
    }
    const field = processDeadlineOf(module);
    if (field !== null) {
      deadlines.push({ ...moduleRef(context, path), field });
      continue;
    }
    const eventKey = processHandlerEventOf(module);
    if (eventKey === null) {
      context.problems.add(path, "process handlers are named on-<event>.ts or at-<deadline>.ts");
      continue;
    }
    const handled = handledEvent(lineage, eventKey, aggregate, "this aggregate", ownHandlers);
    if ("problem" in handled) {
      context.problems.add(path, handled.problem);
      continue;
    }
    handlers.push({
      ...moduleRef(context, path),
      aggregate,
      eventKey,
      triggerKey: handled.event.key,
    });
  }
  return {
    current: {
      ...moduleRef(context, index),
      key: keyOf(name),
      typeName: typeNameOf(keyOf(name)),
      directory,
      handlers: handlers.sort(
        (a, b) =>
          Number(a.aggregate !== aggregate) - Number(b.aggregate !== aggregate) ||
          compareNames(a.aggregate, b.aggregate) ||
          compareNames(a.eventKey, b.eventKey),
      ),
      deadlines,
      stateUpcasts,
      formerly: declared.formerly,
    },
    lineage: streamLineage,
  };
};

interface DiscoveredProcesses {
  readonly processes: readonly ProcessModel[];
  readonly retiredProcesses: readonly RetiredProcessModel[];
}

const discoverProcesses = async (
  context: Context,
  directory: string,
  aggregate: string,
  lineage: Lineage,
): Promise<DiscoveredProcesses> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.modules) {
    context.problems.add(
      join(directory, `${name}.ts`),
      "a process is a directory with an index.ts",
    );
  }
  const processes: ProcessModel[] = [];
  const retiredProcesses: RetiredProcessModel[] = [];
  const current = new Map<string, StreamLineageEntry>();
  const retired = new Map<string, StreamLineageEntry>();
  for (const name of listing.directories) {
    const processDirectory = join(directory, name);
    if (!checkName(context, processDirectory, name, "Process")) continue;
    const process = await discoverProcess(context, processDirectory, name, aggregate, lineage);
    if (process === null) continue;
    if ("current" in process) {
      processes.push(process.current);
      current.set(process.current.key, process.lineage);
    } else {
      retiredProcesses.push(process.retired);
      retired.set(process.retired.key, process.lineage);
    }
  }
  checkStreamLineage({
    problems: context.problems,
    of: "process",
    within: aggregate,
    current,
    retired,
    reserved: [],
  });
  return { processes: processes.sort(byKey), retiredProcesses: retiredProcesses.sort(byKey) };
};

const INFRASTRUCTURE = "infrastructure";

/**
 * What differs between the two kinds of module that hold ports.
 */
interface ModuleKind {
  readonly noun: "aggregate" | "read model";
  /**
   * The directories at the module's root the generator reads, with the other names someone might
   * give them; any other directory there is the app's own.
   */
  readonly directories: ReadonlyMap<string, readonly string[]>;
  /**
   * Names a port cannot take: what the handlers that receive the ports already receive, since the
   * ports are spread next to it, and the root modules that are not ports.
   */
  readonly reservedPortKeys: ReadonlySet<string>;
}

const AGGREGATE: ModuleKind = {
  noun: "aggregate",
  directories: new Map([
    ["commands", ["command"]],
    ["policies", ["policy"]],
    ["processes", ["process"]],
    [INFRASTRUCTURE, ["infra"]],
  ]),
  reservedPortKeys: new Set([
    "state",
    "command",
    "commands",
    "events",
    "idempotencyKey",
    "event",
    "signal",
    "aggregateId",
    "after",
    "reject",
    "forget",
  ]),
};

const READ_MODEL: ModuleKind = {
  noun: "read model",
  directories: new Map([
    ["projections", ["projection"]],
    ["queries", ["query"]],
    [INFRASTRUCTURE, ["infra"]],
  ]),
  reservedPortKeys: new Set(["view", "query", "repositoryData", "table", "queries", "actor"]),
};

// Past the first difference, the rest must match once one character is skipped in the longer
// string, or in both when they are as long; that also rules out a length apart by more than one.
const withinOneEdit = (a: string, b: string): boolean => {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) i += 1;
  const rest = shorter.length === longer.length ? i + 1 : i;
  return shorter.slice(rest) === longer.slice(i + 1);
};

const readDirectoryLike = (kind: ModuleKind, name: string): string | undefined =>
  [...kind.directories].find(([directory, others]) =>
    [directory, ...others].some((candidate) => withinOneEdit(name, candidate)),
  )?.[0];

const warnAbout = (context: Context, module: string, path: string, message: string): void => {
  context.warnings.push({
    module,
    message: `${moduleRef(context, path).relativePath}: ${message}`,
  });
};

/**
 * A directory at the root that is not one the generator reads, but whose name is one edit away
 * from one, is most likely that directory misspelled, and what it holds would go unregistered.
 */
const checkMisspelledDirectories = (
  context: Context,
  kind: ModuleKind,
  module: string,
  directory: string,
  directories: readonly string[],
): void => {
  for (const name of directories) {
    if (kind.directories.has(name)) continue;
    const meant = readDirectoryLike(kind, name);
    if (meant === undefined) continue;
    warnAbout(
      context,
      module,
      join(directory, name),
      `the generator does not read this directory; rename it to ${meant} if that is what it holds`,
    );
  }
};

// A module has `+types` only while it is an event, so one that imports its own was an event and
// lost the export that made it one.
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const OWN_TYPES_IMPORT = (module: string): RegExp =>
  new RegExp(
    `^\\s*import\\b[^;]*?from\\s*["']\\./\\+types/${escapeRegExp(module)}(?:\\.[jt]s)?["']`,
    "m",
  );

const PORT_DECLARATION = (typeName: string): RegExp =>
  new RegExp(`^export\\s+(?:type|interface)\\s+${typeName}\\b`, "m");

// An event is the module at the aggregate's root that exports one of these. They are an event's
// alone, so the `create` of a value object or the `apply` of a domain service next to it never
// makes one.
const EVENT_EXPORTS: ReadonlySet<string> = new Set(["payload", "begin", "evolve"]);

// What a module at the aggregate's root exports, and only that, for an event type it retires.
const RETIRED_EXPORT = "retired";

// What a port's module says its calls send out with.
const SENDS_EXPORT = "sendsPersonalData";
// What an implementation says who receives what its port sends with.
const RECIPIENT_EXPORT = "recipient";
// What a port's module says its calls return of whom with.
const RETURNS_EXPORT = "returnsPersonalData";

const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;

const DECLARED_EXPORT =
  /^export\s+(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum)\s+([\w$]+)/gm;

const LISTED_EXPORTS = /^export\s*\{([^}]*)\}/gm;

// What else a module can export at run time, under the name the error reports it by.
const UNNAMED_EXPORTS: readonly (readonly [RegExp, string])[] = [
  [/^export\s+default\b/m, "default"],
  [/^export\s*\*/m, "*"],
];

const runtimeExportsOf = (source: string): readonly string[] => {
  const text = source.replace(BLOCK_COMMENT, "");
  return [
    ...[...text.matchAll(DECLARED_EXPORT)].map((match) => match[1] as string),
    ...[...text.matchAll(LISTED_EXPORTS)].flatMap((match) =>
      (match[1] as string)
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "" && !entry.startsWith("type "))
        .map((entry) => entry.split(/\s+as\s+/).at(-1) as string),
    ),
    ...UNNAMED_EXPORTS.filter(([pattern]) => pattern.test(text)).map(([, name]) => name),
  ];
};

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

/**
 * Whether a module at the aggregate's root is an event. One that exports an event's function next
 * to something else is reported rather than guessed at.
 */
const isEvent = (context: Context, path: string, text: string): boolean => {
  const exported = runtimeExportsOf(text);
  const own = exported.filter((name) => EVENT_EXPORTS.has(name));
  const others = exported.filter((name) => !EVENT_EXPORTS.has(name));
  if (own.length > 0 && others.length > 0) {
    context.problems.add(
      path,
      `exports ${quoted(own)}, an event's, and ${quoted(others)} besides: an event exports only payload, begin and evolve`,
    );
  }
  return own.length > 0;
};

const discoverPort = async (
  context: Context,
  path: string,
  text: string,
  directory: string,
  name: string,
): Promise<PortModel | null> => {
  const key = keyOf(name);
  const typeName = typeNameOf(key);
  const exported = runtimeExportsOf(text);
  const sends = exported.includes(SENDS_EXPORT);
  const handlers = exported.filter((name) => Object.hasOwn(RECIPIENT_HANDLERS, name));
  if (exported.includes(RECIPIENT_EXPORT)) {
    context.problems.add(
      path,
      `exports "${RECIPIENT_EXPORT}", which each implementation in ${INFRASTRUCTURE}/${name} exports: the port exports ${SENDS_EXPORT}, the categories it sends`,
    );
  } else if (!sends && handlers.length > 0) {
    context.problems.add(
      path,
      `exports ${quoted(handlers)}, which tell a recipient, and no ${SENDS_EXPORT}: export const ${SENDS_EXPORT}, the categories of personal data the port sends`,
    );
  }
  if (!PORT_DECLARATION(typeName).test(text)) {
    context.problems.add(
      path,
      `must export the port's interface, named after the file: export interface ${typeName}`,
    );
    return null;
  }
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const child of listing.directories) {
    context.problems.add(
      join(directory, child),
      "a port's directory in infrastructure holds only its implementations",
    );
  }
  const implementations: ImplementationModel[] = [];
  for (const module of listing.modules) {
    const implementation = join(directory, `${module}.ts`);
    if (!checkName(context, implementation, module, "Implementation")) continue;
    const exports = readExports(await readFile(implementation, "utf8"));
    const recipient = exports.names.has(RECIPIENT_EXPORT);
    // `export * from` may export it: `.bounda/types.ts` tells.
    if (sends && !recipient && !exports.reExportsAll) {
      context.problems.add(
        implementation,
        `exports no "${RECIPIENT_EXPORT}", and its port sends personal data: export const ${RECIPIENT_EXPORT}, who receives it, or null when nothing leaves the app through it`,
      );
    }
    if (!sends && recipient) {
      context.problems.add(
        implementation,
        `exports "${RECIPIENT_EXPORT}", and its port sends no personal data: export ${SENDS_EXPORT} from ${name}.ts, or remove it`,
      );
    }
    implementations.push({ ...moduleRef(context, implementation), name: module });
  }
  if (implementations.length === 0) {
    context.problems.add(
      directory,
      `a port needs at least one implementation: ${INFRASTRUCTURE}/${name}/<implementation>.ts`,
    );
    return null;
  }
  return {
    ...moduleRef(context, path),
    key,
    typeName,
    implementations,
    sends,
    returns: exported.includes(RETURNS_EXPORT),
  };
};

interface RootModule {
  readonly path: string;
  readonly text: string;
}

const discoverPorts = async (
  context: Context,
  kind: ModuleKind,
  directory: string,
  modules: ReadonlyMap<string, RootModule>,
  eventNames: ReadonlySet<string>,
): Promise<readonly PortModel[]> => {
  const infrastructure = join(directory, INFRASTRUCTURE);
  const listing = await list(infrastructure);
  rejectOthers(context, infrastructure, listing);
  for (const name of listing.modules) {
    context.problems.add(
      join(infrastructure, `${name}.ts`),
      `${INFRASTRUCTURE} holds one directory per port: ${INFRASTRUCTURE}/<port>/<implementation>.ts`,
    );
  }
  const ports: PortModel[] = [];
  for (const name of listing.directories) {
    const portDirectory = join(infrastructure, name);
    if (!checkName(context, portDirectory, name, "Port")) continue;
    if (kind.reservedPortKeys.has(keyOf(name))) {
      context.problems.add(
        portDirectory,
        `"${keyOf(name)}" is reserved; give the port another name`,
      );
      continue;
    }
    if (eventNames.has(name)) {
      context.problems.add(
        portDirectory,
        `${name}.ts is an event of this aggregate; give the port another name`,
      );
      continue;
    }
    const module = modules.get(name);
    if (module === undefined) {
      context.problems.add(
        portDirectory,
        `has no port: add ${name}.ts at the ${kind.noun} root exporting interface ${typeNameOf(keyOf(name))}`,
      );
      continue;
    }
    const port = await discoverPort(context, module.path, module.text, portDirectory, name);
    if (port !== null) ports.push(port);
  }
  return ports.sort(byKey);
};

// A module whose `on`, `formerly` or `merged` the generator reads names what it exports:
// `export *` hides it.
const reExportProblem = (names: string): string =>
  `re-exports a module with "export *", whose exports bounda generate cannot read: export "${names}" by name`;

const UPCASTS_EXPORT = "upcasts";
const DEADLINES_EXPORT = "deadlines";
// A name a process's state.upcast.ts exports besides these may be a misspelled `deadlines`, which
// would leave a renamed deadline unmapped.
const STATE_UPCAST_EXPORTS: ReadonlySet<string> = new Set([UPCASTS_EXPORT, DEADLINES_EXPORT]);
const FORMERLY_EXPORT = "formerly";
const MERGED_EXPORT = "merged";
const LINEAGE_EXPORTS: readonly LineageExport[] = [FORMERLY_EXPORT, MERGED_EXPORT];

interface DiscoveredUpcast {
  readonly model: UpcastModel;
  // What the module exports as `formerly` and `merged`, as written, for the rules boot holds them
  // to.
  readonly declared: Readonly<Partial<Record<LineageExport, string | readonly string[]>>>;
}

const UNREADABLE: Readonly<Record<LineageExport, string>> = {
  formerly: `export "${FORMERLY_EXPORT}" as an array of string literals, oldest first, ${LONE_CONST}, so bounda generate can read it: export const formerly = ["OrderCreated"]`,
  merged: `export "${MERGED_EXPORT}" as an array of string literals, ${LONE_CONST}, so bounda generate can read it: export const merged = ["OrderCreated"]`,
};

// An event's `<event>.upcast.ts`: its schema history, its former names and the types merged into
// it as literals, or any of them; a retired event's holds only names.
const discoverUpcast = (
  context: Context,
  path: string,
  text: string,
  of: { readonly event: string; readonly retired: boolean },
): DiscoveredUpcast | null => {
  const exports = readExports(text);
  if (exports.reExportsAll) {
    context.problems.add(
      path,
      reExportProblem(`${UPCASTS_EXPORT}", "${FORMERLY_EXPORT}" and "${MERGED_EXPORT}`),
    );
    return null;
  }
  const chain = exports.names.has(UPCASTS_EXPORT);
  if (of.retired && chain) {
    context.problems.add(
      path,
      `${of.event}.ts is retired, and a retired event is read as stored: its upcast module exports only "${FORMERLY_EXPORT}" and "${MERGED_EXPORT}"`,
    );
    return null;
  }
  const literals = {
    formerly: exports.literalOf(FORMERLY_EXPORT),
    merged: exports.literalOf(MERGED_EXPORT),
  };
  const unreadable = LINEAGE_EXPORTS.filter((exported) => literals[exported].kind === "computed");
  for (const exported of unreadable) context.problems.add(path, UNREADABLE[exported]);
  if (unreadable.length > 0) return null;
  const declared: Partial<Record<LineageExport, string | readonly string[]>> = {};
  for (const exported of LINEAGE_EXPORTS) {
    const literal = literals[exported];
    if (literal.kind === "literal") declared[exported] = literal.value;
  }
  if (declared.formerly === undefined && declared.merged === undefined && !chain) {
    context.problems.add(
      path,
      of.retired
        ? `exports neither "${FORMERLY_EXPORT}" nor "${MERGED_EXPORT}": the upcast module of a retired event names the types its events were stored under`
        : `exports none of "${UPCASTS_EXPORT}", "${FORMERLY_EXPORT}" and "${MERGED_EXPORT}": an upcast module holds the event's schema history, its former names, the types merged into it, or any of them`,
    );
    return null;
  }
  // `checkLineage` refuses a string.
  const names = (value: string | readonly string[] | undefined): readonly string[] =>
    Array.isArray(value) ? value : [];
  return {
    model: {
      ...moduleRef(context, path),
      chain,
      formerly: names(declared.formerly),
      merged: names(declared.merged),
    },
    declared,
  };
};

// Holds the former and merged names of an aggregate's events to boot's rules, in the order the
// registry lists them: current events, then retired ones, each by key.
const checkLineage = (
  context: Context,
  aggregate: string,
  events: readonly EventModel[],
  retired: readonly RetiredEventModel[],
  upcastOf: ReadonlyMap<string, DiscoveredUpcast>,
): void => {
  const declared: Record<string, DiscoveredUpcast["declared"]> = {};
  for (const { key } of [...events, ...retired]) {
    const upcast = upcastOf.get(key);
    if (upcast !== undefined) declared[key] = upcast.declared;
  }
  for (const { key, message } of lineageProblems({
    aggregate,
    declared,
    events: events.map((event) => event.key),
    retired: retired.map((event) => event.key),
    reserved: [SCHEDULED_COMMAND_FAILED_EVENT],
  })) {
    // Only a module that exports `formerly` or `merged` has a problem with them.
    context.problems.add((upcastOf.get(key) as DiscoveredUpcast).model.path, message);
  }
};

const REFUSED_COMMAND_EXPORTS: readonly RefusedCommandExport[] = ["merged", "retired"];

// A command's `commands/<command>.upcast.ts`: its schema history, its former names as a literal,
// or both.
const discoverCommandUpcast = (
  context: Context,
  path: string,
  text: string,
): CommandUpcastModel | null => {
  const exports = readExports(text);
  if (exports.reExportsAll) {
    context.problems.add(path, reExportProblem(`${UPCASTS_EXPORT}" and "${FORMERLY_EXPORT}`));
    return null;
  }
  const refused = REFUSED_COMMAND_EXPORTS.filter((exported) => exports.names.has(exported));
  for (const exported of refused) context.problems.add(path, refusedCommandExportProblem(exported));
  const formerly = exports.literalOf(FORMERLY_EXPORT);
  if (formerly.kind === "computed") {
    context.problems.add(
      path,
      `export "${FORMERLY_EXPORT}" as an array of string literals, oldest first, ${LONE_CONST}, so bounda generate can read it: export const formerly = ["PlaceOrder"]`,
    );
  }
  if (refused.length > 0 || formerly.kind === "computed") return null;
  const chain = exports.names.has(UPCASTS_EXPORT);
  if (formerly.kind === "absent" && !chain) {
    context.problems.add(
      path,
      `exports neither "${UPCASTS_EXPORT}" nor "${FORMERLY_EXPORT}": an upcast module holds the command's schema history, its former names, or both`,
    );
    return null;
  }
  if (formerly.kind === "literal") context.commandFormerly.set(path, formerly.value);
  return {
    ...moduleRef(context, path),
    chain,
    // `checkCommandLineage` refuses a string.
    formerly: formerly.kind === "literal" && Array.isArray(formerly.value) ? formerly.value : [],
  };
};

const discoverCommands = async (
  context: Context,
  directory: string,
): Promise<readonly CommandModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.directories) {
    context.problems.add(join(directory, name), `a command is a file; ${PORTS_HINT}`);
  }
  const names = new Set(listing.modules);
  const upcasts = new Map<string, CommandUpcastModel>();
  for (const module of listing.modules.filter((name) => name.endsWith(UPCAST_SUFFIX))) {
    const path = join(directory, `${module}.ts`);
    const name = module.slice(0, -UPCAST_SUFFIX.length);
    if (!checkName(context, path, name, "Command")) continue;
    if (!names.has(name)) {
      context.problems.add(path, `an upcast module needs the command ${name}.ts next to it`);
      continue;
    }
    const upcast = discoverCommandUpcast(context, path, await readFile(path, "utf8"));
    if (upcast !== null) upcasts.set(name, upcast);
  }
  const commands: CommandModel[] = [];
  for (const name of listing.modules) {
    if (name.endsWith(UPCAST_SUFFIX)) continue;
    const path = join(directory, `${name}.ts`);
    if (rejectPortFile(context, path, name)) continue;
    if (!checkName(context, path, name, "Command")) continue;
    commands.push({
      ...moduleRef(context, path),
      key: keyOf(name),
      typeName: typeNameOf(keyOf(name)),
      upcasts: upcasts.get(name) ?? null,
    });
  }
  return commands.sort(byKey);
};

const discoverAggregate = async (
  context: Context,
  directory: string,
  name: string,
): Promise<AggregateModel & { readonly stateLineage: StreamLineageEntry }> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  const events: Omit<EventModel, "upcasts">[] = [];
  const retired: Omit<RetiredEventModel, "upcasts">[] = [];
  const others = new Map<string, RootModule>();
  const upcasts: string[] = [];
  let state: StateModel | null = null;
  // Without a state.ts it declares no former name, and is still one no `formerly` may name.
  let stateLineage: StreamLineageEntry = { path: directory };
  const rest: string[] = [];
  for (const module of listing.modules) {
    if (module === STATE) {
      const path = join(directory, `${module}.ts`);
      const declared = readStreamModule({
        problems: context.problems,
        path,
        text: await readFile(path, "utf8"),
        of: "aggregate",
      });
      if (declared === null) continue;
      if (declared.declared !== undefined && !declared.aggregateId) {
        context.problems.add(path, missingAggregateIdProblem(name, declared.formerly));
      }
      state = {
        ...moduleRef(context, path),
        initialState: declared.initialState,
        formerly: declared.formerly,
      };
      stateLineage = {
        path,
        ...(declared.declared === undefined ? {} : { declared: declared.declared }),
      };
    } else if (module.endsWith(UPCAST_SUFFIX)) upcasts.push(module);
    else rest.push(module);
  }
  const texts = await Promise.all(
    rest.map((module) => readFile(join(directory, `${module}.ts`), "utf8")),
  );
  for (const [index, module] of rest.entries()) {
    const path = join(directory, `${module}.ts`);
    const text = texts[index] as string;
    const exported = runtimeExportsOf(text);
    if (exported.includes(RETIRED_EXPORT)) {
      const besides = exported.filter((name) => name !== RETIRED_EXPORT);
      if (besides.length > 0) {
        context.problems.add(
          path,
          `exports "${RETIRED_EXPORT}" and ${quoted(besides)} besides: a retired event exports only retired`,
        );
      } else if (checkName(context, path, module, "Event")) {
        retired.push({
          ...moduleRef(context, path),
          key: keyOf(module),
          typeName: typeNameOf(keyOf(module)),
        });
      }
      continue;
    }
    if (!isEvent(context, path, text)) {
      // A port imports its own types for what it declares.
      if (
        OWN_TYPES_IMPORT(module).test(text) &&
        !exported.includes(SENDS_EXPORT) &&
        !exported.includes(RETURNS_EXPORT)
      ) {
        warnAbout(
          context,
          name,
          path,
          `imports ./+types/${module} but exports no payload, begin or evolve, so it is not an event`,
        );
      }
      others.set(module, { path, text });
      continue;
    }
    if (!checkName(context, path, module, "Event")) continue;
    if (typeNameOf(keyOf(module)) === SCHEDULED_COMMAND_FAILED_EVENT) {
      context.problems.add(
        path,
        `"${SCHEDULED_COMMAND_FAILED_EVENT}" is the runtime's own event; give yours another name`,
      );
      continue;
    }
    events.push({
      ...moduleRef(context, path),
      key: keyOf(module),
      typeName: typeNameOf(keyOf(module)),
    });
  }
  const eventNames = new Set(events.map((event) => basename(event.path, ".ts")));
  const retiredNames = new Set(retired.map((event) => basename(event.path, ".ts")));
  const upcastTexts = await Promise.all(
    upcasts.map((module) => readFile(join(directory, `${module}.ts`), "utf8")),
  );
  const upcastOf = new Map<string, DiscoveredUpcast>();
  for (const [index, module] of upcasts.entries()) {
    const path = join(directory, `${module}.ts`);
    const eventName = module.slice(0, -UPCAST_SUFFIX.length);
    if (!checkName(context, path, eventName, "Event")) continue;
    if (eventNames.has(eventName) || retiredNames.has(eventName)) {
      const upcast = discoverUpcast(context, path, upcastTexts[index] as string, {
        event: eventName,
        retired: retiredNames.has(eventName),
      });
      if (upcast !== null) upcastOf.set(keyOf(eventName), upcast);
    } else if (others.has(eventName)) {
      context.problems.add(
        path,
        `${eventName}.ts is not an event: an event exports payload, begin or evolve`,
      );
    } else {
      context.problems.add(path, `an upcast module needs the event ${eventName}.ts next to it`);
    }
  }
  const withUpcasts = <T extends { readonly key: string }>(
    owned: readonly T[],
  ): (T & { readonly upcasts: UpcastModel | null })[] =>
    owned
      .map((event) => ({ ...event, upcasts: upcastOf.get(event.key)?.model ?? null }))
      .sort(byKey);
  const ownEvents = withUpcasts(events);
  const ownRetired = withUpcasts(retired);
  checkLineage(context, name, ownEvents, ownRetired, upcastOf);
  const has = (child: string): boolean => listing.directories.includes(child);
  checkMisspelledDirectories(context, AGGREGATE, name, directory, listing.directories);
  return {
    name,
    directory,
    state,
    events: ownEvents,
    retired: ownRetired,
    ports: has(INFRASTRUCTURE)
      ? await discoverPorts(context, AGGREGATE, directory, others, eventNames)
      : [],
    commands: has("commands") ? await discoverCommands(context, join(directory, "commands")) : [],
    policies: has("policies")
      ? await discoverPolicies(context, join(directory, "policies"), name)
      : [],
    ...(has("processes")
      ? await discoverProcesses(
          context,
          join(directory, "processes"),
          name,
          lineageOf({ events: ownEvents, retired: ownRetired }),
        )
      : { processes: [], retiredProcesses: [] }),
    stateLineage,
  };
};

// Whether an aggregate's folder retires it, and the names its state.ts says it had, as far as they
// read; what is wrong with them is reported once its folder is discovered.
const stateLineageOf = async (
  directory: string,
): Promise<{ readonly retired: boolean; readonly formerly: readonly string[] }> => {
  const path = join(directory, `${STATE}.ts`);
  if (!(await exists(path))) return { retired: false, formerly: [] };
  const exports = readExports(await readFile(path, "utf8"));
  const formerly = exports.literalOf("formerly");
  return {
    retired: exports.names.has("retired"),
    formerly: formerly.kind === "literal" && Array.isArray(formerly.value) ? formerly.value : [],
  };
};

// An aggregate folder whose state.ts exports `retired`, which holds nothing else.
const discoverRetiredAggregate = async (
  context: Context,
  directory: string,
  name: string,
): Promise<(RetiredAggregateModel & { readonly stateLineage: StreamLineageEntry }) | null> => {
  const path = join(directory, `${STATE}.ts`);
  const declared = readStreamModule({
    problems: context.problems,
    path,
    text: await readFile(path, "utf8"),
    of: "aggregate",
  });
  if (declared === null) return null;
  const listing = await list(directory);
  if (listing.directories.length > 0 || listing.modules.some((module) => module !== STATE)) {
    context.problems.add(directory, retiredFolderProblem("aggregate"));
    return null;
  }
  return {
    name,
    directory,
    state: moduleRef(context, path),
    formerly: declared.formerly,
    stateLineage: {
      path,
      ...(declared.declared === undefined ? {} : { declared: declared.declared }),
    },
  };
};

const discoverProjections = async (
  context: Context,
  directory: string,
): Promise<readonly ProjectionModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.modules) {
    context.problems.add(
      join(directory, `${name}.ts`),
      "a projection lives in a folder named after the aggregate whose event it projects: projections/<aggregate>/<event>.ts",
    );
  }
  const projections: ProjectionModel[] = [];
  for (const folder of listing.directories) {
    const folderPath = join(directory, folder);
    const ofBounda = keyOf(folder) === BOUNDA_AGGREGATE;
    if (context.retiredAggregates.has(keyOf(folder))) {
      context.problems.add(folderPath, retiredSourceProblem(keyOf(folder)));
      continue;
    }
    const former = formerFolderProblem(context, folder);
    if (former !== null) {
      context.problems.add(folderPath, former);
      continue;
    }
    if (!ofBounda && !context.aggregates.has(keyOf(folder))) {
      context.problems.add(folderPath, `"${keyOf(folder)}" is not an aggregate of the app`);
      continue;
    }
    const inner = await list(folderPath);
    rejectOthers(context, folderPath, inner);
    for (const name of inner.directories) {
      context.problems.add(
        join(folderPath, name),
        "projections are single modules; directories are not allowed here",
      );
    }
    for (const name of inner.modules) {
      const path = join(folderPath, `${name}.ts`);
      if (!checkName(context, path, name, "Projection")) continue;
      if (ofBounda && !BOUNDA_LINEAGE.has(typeNameOf(keyOf(name)))) {
        context.problems.add(
          path,
          `"${typeNameOf(keyOf(name))}" is not an event the runtime emits; it emits ${[
            ...BOUNDA_LINEAGE.keys(),
          ].join(", ")}`,
        );
        continue;
      }
      projections.push({
        ...moduleRef(context, path),
        aggregate: keyOf(folder),
        eventKey: keyOf(name),
        // Read and resolved once every aggregate's events are known: see
        // `resolveProjectionTriggers`.
        on: null,
        triggerKeys: [],
      });
    }
  }
  return projections;
};

const discoverQueries = async (
  context: Context,
  directory: string,
): Promise<readonly QueryModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.directories) {
    context.problems.add(
      join(directory, name),
      "queries are single modules; directories are not allowed here",
    );
  }
  return listing.modules
    .filter((name) => checkName(context, join(directory, `${name}.ts`), name, "Query"))
    .map((name) => ({
      ...moduleRef(context, join(directory, `${name}.ts`)),
      key: keyOf(name),
      typeName: typeNameOf(keyOf(name)),
    }))
    .sort(byKey);
};

const NO_EVENTS: ReadonlySet<string> = new Set();

// What a projection or a query exports: one of them at a read model's root was put in the wrong
// place, and would go unregistered.
const MISPLACED_EXPORTS: ReadonlySet<string> = new Set(["project", "repository", "handler"]);

const discoverReadModel = async (
  context: Context,
  directory: string,
  name: string,
): Promise<ReadModelModel | null> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  if (!listing.modules.includes(VIEW)) {
    context.problems.add(directory, "a read model needs a view.ts with its fields");
    return null;
  }
  // `view` is a reserved port name, so view.ts never ends up a port's module.
  const texts = await Promise.all(
    listing.modules.map((module) => readFile(join(directory, `${module}.ts`), "utf8")),
  );
  const modules = new Map(
    listing.modules.map((module, index) => [
      module,
      { path: join(directory, `${module}.ts`), text: texts[index] as string },
    ]),
  );
  for (const [module, { path, text }] of modules) {
    const misplaced = runtimeExportsOf(text).filter((name) => MISPLACED_EXPORTS.has(name));
    if (misplaced.length === 0) continue;
    warnAbout(
      context,
      name,
      path,
      `exports ${quoted(misplaced)}, which only a projection or a query does, so it is neither: move it to projections/<aggregate>/${module}.ts or queries/${module}.ts`,
    );
  }
  checkMisspelledDirectories(context, READ_MODEL, name, directory, listing.directories);
  const has = (child: string): boolean => listing.directories.includes(child);
  return {
    name,
    directory,
    view: moduleRef(context, join(directory, `${VIEW}.ts`)),
    ports: has(INFRASTRUCTURE)
      ? await discoverPorts(context, READ_MODEL, directory, modules, NO_EVENTS)
      : [],
    projections: has("projections")
      ? await discoverProjections(context, join(directory, "projections"))
      : [],
    queries: has("queries") ? await discoverQueries(context, join(directory, "queries")) : [],
  };
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

const discoverGroup = async <T>(
  context: Context,
  directory: string,
  what: string,
  discoverOne: (directory: string, name: string) => Promise<T | null>,
): Promise<readonly T[]> => {
  if (!(await exists(directory))) return [];
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.modules) {
    context.problems.add(join(directory, `${name}.ts`), `${what}s are directories, not modules`);
  }
  const found: T[] = [];
  for (const name of listing.directories) {
    const child = join(directory, name);
    if (!checkName(context, child, name, what)) continue;
    const one = await discoverOne(child, keyOf(name));
    if (one !== null) found.push(one);
  }
  return found;
};

// Two reactions named after two names of one event would both run on it, so each is refused but the
// first in the order of their files.
const reactsTwice = (eventKey: string, reacted: string, other: string): string =>
  `"${eventKey}" is ${reacted} by ${other} too, named after another of its names; keep one of them`;

// Resolves a process's handlers against their aggregates' names, a former one standing for the
// event it became, and refuses two files of one process for one event.
const resolveHandlers = (
  context: Context,
  aggregates: readonly AggregateModel[],
): readonly AggregateModel[] => {
  const lineages = new Map(aggregates.map((aggregate) => [aggregate.name, lineageOf(aggregate)]));
  return aggregates.map((aggregate) => ({
    ...aggregate,
    processes: aggregate.processes.map((process) => {
      const handlers: ProcessHandlerModel[] = [];
      const files = new Map<string, string>();
      for (const handler of process.handlers) {
        // Its own aggregate's were checked with the process; this resolves them again, alike.
        const handled = handledEvent(
          lineages.get(handler.aggregate) ?? new Map(),
          handler.eventKey,
          handler.aggregate,
          `the aggregate "${handler.aggregate}"`,
          process.handlers
            .filter((other) => other.aggregate === handler.aggregate)
            .map((other) => other.eventKey),
        );
        if ("problem" in handled) {
          context.problems.add(handler.path, handled.problem);
          continue;
        }
        const resolved = { ...handler, triggerKey: handled.event.key };
        const event = `${resolved.aggregate}.${resolved.triggerKey}`;
        const other = files.get(event);
        if (other !== undefined) {
          context.problems.add(resolved.path, reactsTwice(resolved.triggerKey, "handled", other));
          continue;
        }
        files.set(event, resolved.relativePath);
        handlers.push(resolved);
      }
      return { ...process, handlers };
    }),
  }));
};

// A reaction's qualified name is its identity in the inbox, which records that it handled an event,
// so two reactions of one aggregate sharing a key would each skip what the other handled; a name a
// process had, or a policy under a name its source had, still keys what it handled.
const checkUniqueReactions = (
  context: Context,
  aggregate: AggregateModel,
  formerlyOf: (aggregate: string) => readonly string[],
): void => {
  const seen = new Map<string, string>();
  const claim = (key: string, relativePath: string, what: string, at: string): void => {
    const other = seen.get(key);
    if (other === undefined) {
      seen.set(key, relativePath);
      return;
    }
    context.problems.add(
      at,
      `"${key}" is also the name of ${other}; the policies and processes of an aggregate need distinct names, so give the ${what} another name`,
    );
  };
  for (const policy of aggregate.policies) {
    claim(policy.key, policy.relativePath, "policy", policy.path);
  }
  for (const process of aggregate.processes) {
    claim(process.key, process.relativePath, "process", process.directory);
  }
  const paths = new Map(aggregate.policies.map((policy) => [policy.key, policy.path]));
  for (const { key, message } of reactionNameProblems({
    policies: Object.fromEntries(
      aggregate.policies.map(({ key, source, localKey }) => [
        key,
        source === null || localKey === undefined
          ? null
          : { local: localKey, formerly: formerlyOf(source) },
      ]),
    ),
    processes: Object.fromEntries(aggregate.processes.map(({ key, formerly }) => [key, formerly])),
    retiredProcesses: Object.fromEntries(
      aggregate.retiredProcesses.map(({ key, formerly }) => [key, formerly]),
    ),
  })) {
    context.problems.add(paths.get(key) as string, message);
  }
};

/**
 * `.bounda/types.ts` declares types named after each aggregate and read model next to its own:
 * an aggregate `test` would declare `TestPorts` twice, one named `order-created` would meet the
 * `OrderCreatedState` of `order`.
 */
const checkTypeNames = (
  context: Context,
  aggregates: readonly AggregateModel[],
  readModels: readonly ReadModelModel[],
): void => {
  const app = new Set(APP_TYPE_NAMES);
  const owners = new Map<string, string>();
  const declare = (names: readonly string[], directory: string): void => {
    const owner = moduleRef(context, directory).relativePath;
    for (const name of names) {
      const other = owners.get(name);
      if (!app.has(name) && other === undefined) {
        owners.set(name, owner);
        continue;
      }
      context.problems.add(
        directory,
        `its generated type ${name} is also ${other === undefined ? "one of Bounda's own" : `that of ${other}`}; give it another name`,
      );
      return;
    }
  };
  for (const aggregate of aggregates) {
    declare(
      [
        stateTypeName(aggregate.name),
        createdStateTypeName(aggregate.name),
        eventsTypeName(aggregate.name),
        portsTypeName(aggregate.name),
        classificationTypeName(aggregate.name),
        recipientsTypeName(aggregate.name),
      ],
      aggregate.directory,
    );
  }
  const names = new Set(aggregates.map((aggregate) => aggregate.name));
  for (const readModel of readModels) {
    // One named like an aggregate is reported as such.
    if (names.has(readModel.name)) continue;
    declare(
      [
        rowTypeName(readModel.name),
        portsTypeName(readModel.name),
        forgettingTypeName(readModel.name),
        classificationTypeName(readModel.name),
        recipientsTypeName(readModel.name),
      ],
      readModel.directory,
    );
  }
};

// Holds the former names of the app's commands to boot's rules, in the order the registry lists
// them: by aggregate, then by key.
const checkCommandLineage = (context: Context, aggregates: readonly AggregateModel[]): void => {
  const paths = new Map<string, string>();
  const commands = aggregates.flatMap((aggregate) =>
    aggregate.commands.map((command) => {
      const at = JSON.stringify([aggregate.name, command.key]);
      if (command.upcasts !== null) paths.set(at, command.upcasts.path);
      return {
        aggregate: aggregate.name,
        key: command.key,
        formerly:
          command.upcasts === null ? undefined : context.commandFormerly.get(command.upcasts.path),
      };
    }),
  );
  for (const { aggregate, key, message } of commandLineageProblems({ commands })) {
    // Only a module that exports `formerly` has a problem with it.
    context.problems.add(paths.get(JSON.stringify([aggregate, key])) as string, message);
  }
};

const checkUniqueNames = (
  context: Context,
  aggregates: readonly AggregateModel[],
  readModels: readonly ReadModelModel[],
): void => {
  const formerly = new Map(
    aggregates.map(({ name, state }) => [name, state?.formerly ?? []] as const),
  );
  for (const aggregate of aggregates) {
    checkUniqueReactions(context, aggregate, (source) => formerly.get(source) ?? []);
  }
  // `app.commands` and `app.queries` are one namespace each, across aggregates and read models.
  const claimed = new Map<string, string>();
  const claim = (key: string, path: string, what: "command" | "query"): void => {
    const first = claimed.get(`${what}:${key}`);
    if (first === undefined) {
      claimed.set(`${what}:${key}`, moduleRef(context, path).relativePath);
      return;
    }
    context.problems.add(
      path,
      `the ${what} "${key}" is also ${first}; ${what === "command" ? "commands" : "queries"} share one namespace across the app, so give one of them another name`,
    );
  };
  for (const aggregate of aggregates) {
    for (const command of aggregate.commands) claim(command.key, command.path, "command");
  }
  checkCommandLineage(context, aggregates);
  for (const readModel of readModels) {
    for (const query of readModel.queries) claim(query.key, query.path, "query");
  }
  checkTypeNames(context, aggregates, readModels);
  const names = new Set(aggregates.map((aggregate) => aggregate.name));
  for (const readModel of readModels) {
    if (names.has(readModel.name)) {
      context.problems.add(
        readModel.directory,
        `"${readModel.name}" is also an aggregate; give the read model another name`,
      );
    }
  }
};

const ON_EXPORT = "on";

// Whose events a reaction names, and every name they answer to.
interface TriggerSource {
  readonly name: string;
  readonly lineage: Lineage;
}

const uncapitalize = (name: string): string => `${name.charAt(0).toLowerCase()}${name.slice(1)}`;

interface Triggers {
  // By current key.
  readonly keys: readonly string[];
  readonly problems: readonly string[];
}

// `on` names events as they are named now: boot refuses a former name, a merged one, a retired one
// and one that is none, and a reaction to nothing never runs.
const triggersOfOn = (
  source: TriggerSource,
  on: string | readonly string[],
  reaction: "policy" | "projection",
): Triggers => {
  const nothing = reaction === "policy" ? "reacts to" : "projects";
  const names = typeof on === "string" ? [on] : on;
  const keys: string[] = [];
  const repeated = new Set(names.filter((name, index) => names.indexOf(name) !== index));
  const problems = [...repeated].map((name) => `"${ON_EXPORT}" names "${name}" more than once`);
  if (names.length === 0) {
    problems.push(`"${ON_EXPORT}" names no event, so nothing ever triggers it; name at least one`);
  }
  const of = `the aggregate "${source.name}"`;
  for (const name of new Set(names)) {
    const event = source.lineage.get(name);
    if (event === undefined) {
      problems.push(
        source.name === BOUNDA_AGGREGATE
          ? `"${name}" is not an event the runtime emits; it emits ${[...source.lineage.keys()].join(", ")}`
          : `"${name}" is not an event of ${of}`,
      );
    } else if (event.retired) {
      problems.push(
        event.typeName === name
          ? `"${name}" is a retired event of ${of}, which nothing ${nothing}; take it out of "${ON_EXPORT}"`
          : `"${name}" is now "${event.typeName}", a retired event of ${of}, which nothing ${nothing}; take it out of "${ON_EXPORT}"`,
      );
    } else if (event.typeName !== name) {
      const naming = {
        name,
        type: event.typeName,
        aggregate: source.name,
        reaction,
        named: names.includes(event.typeName),
      };
      problems.push(event.merged ? mergedNameProblem(naming) : formerNameProblem(naming));
    } else {
      keys.push(event.key);
    }
  }
  return { keys, problems };
};

// What a module's `on` gives, or the problem with it, `null` for a module that exports none.
const declaredOn = (
  context: Context,
  path: string,
  text: string,
): string | readonly string[] | null | undefined => {
  const exports = readExports(text);
  if (exports.reExportsAll) {
    context.problems.add(path, reExportProblem(ON_EXPORT));
    return undefined;
  }
  const on = exports.literalOf(ON_EXPORT);
  if (on.kind === "absent") return null;
  if (on.kind === "literal") return on.value;
  context.problems.add(
    path,
    `export "${ON_EXPORT}" as a string literal or an array of them, ${LONE_CONST}, so bounda generate can type the handler with the events it names: export const on = ["OrderPlaced"]`,
  );
  return undefined;
};

// Read before any is checked, so the problems come in the modules' order whatever the disk does.
const readAll = async (modules: readonly ModuleRef[]): Promise<ReadonlyMap<string, string>> =>
  new Map(
    await Promise.all(
      modules.map(async ({ path }) => [path, await readFile(path, "utf8")] as const),
    ),
  );

const addAll = (context: Context, path: string, problems: readonly string[]): void => {
  for (const problem of problems) context.problems.add(path, problem);
};

// What each policy reacts to: what its `on` names, or the event core's rule gives from its name, a
// former name standing for the event it became. Two that do the same before `On` on one event,
// each named after another of its names, are one reaction too many; an `on` is how to have both.
const resolvePolicyTriggers = async (
  context: Context,
  aggregates: readonly AggregateModel[],
  sourceOf: (name: string) => TriggerSource,
): Promise<readonly AggregateModel[]> => {
  const texts = await readAll(aggregates.flatMap((aggregate) => aggregate.policies));
  return aggregates.map((aggregate) => {
    const reactions = new Map<string, string>();
    return {
      ...aggregate,
      policies: aggregate.policies.map((policy): PolicyModel => {
        const source = sourceOf(policy.source ?? aggregate.name);
        const on = declaredOn(context, policy.path, texts.get(policy.path) as string);
        if (on === undefined) return policy;
        if (on !== null) {
          const triggers = triggersOfOn(source, on, "policy");
          addAll(context, policy.path, triggers.problems);
          return { ...policy, on, triggerKeys: triggers.keys };
        }
        const type = policyTrigger({ key: policy.key, events: [...source.lineage.keys()] });
        if (type === null) {
          warnAbout(
            context,
            aggregate.name,
            policy.path,
            `its name ends with no event of "${source.name}" after "-on-" and it exports no "on", so boot refuses it; is the event misspelled?`,
          );
          return policy;
        }
        // A name the rule gives is one of the lineage's.
        const event = source.lineage.get(type) as LineageEntry;
        if (event.retired) {
          context.problems.add(
            policy.path,
            event.typeName === type
              ? `its name ends with "${event.key}", a retired event of "${source.name}", which nothing reacts to; delete the policy or export "on"`
              : `its name ends with "${uncapitalize(type)}", now "${event.key}", a retired event of "${source.name}", which nothing reacts to; delete the policy or export "on"`,
          );
          return policy;
        }
        if (event.merged) {
          context.problems.add(
            policy.path,
            mergedReactionProblem({
              name: type,
              type: event.typeName,
              aggregate: source.name,
              reaction: "policy",
            }),
          );
          return policy;
        }
        const reaction = `${source.name}.${policy.key.slice(0, -`On${type}`.length)}.${event.key}`;
        const other = reactions.get(reaction);
        if (other === undefined) reactions.set(reaction, policy.relativePath);
        else context.problems.add(policy.path, reactsTwice(event.key, "reacted to", other));
        return { ...policy, triggerKeys: [event.key] };
      }),
    };
  });
};

// What each projection is handed: what its `on` names, or the event its file names, a former name
// standing for the event it became. Two of one read model named after two names of one event would
// both apply it; an `on` is how to have both.
const resolveProjectionTriggers = async (
  context: Context,
  readModels: readonly ReadModelModel[],
  sourceOf: (name: string) => TriggerSource,
): Promise<readonly ReadModelModel[]> => {
  const texts = await readAll(readModels.flatMap((readModel) => readModel.projections));
  return readModels.map((readModel) => {
    const projected = new Map<string, string>();
    return {
      ...readModel,
      projections: readModel.projections.map((projection): ProjectionModel => {
        const source = sourceOf(projection.aggregate);
        const on = declaredOn(context, projection.path, texts.get(projection.path) as string);
        if (on === undefined) return projection;
        if (on !== null) {
          const triggers = triggersOfOn(source, on, "projection");
          addAll(context, projection.path, triggers.problems);
          return { ...projection, on, triggerKeys: triggers.keys };
        }
        const event = source.lineage.get(typeNameOf(projection.eventKey));
        if (event === undefined) {
          warnAbout(
            context,
            readModel.name,
            projection.path,
            `"${projection.eventKey}" is not an event of "${projection.aggregate}" and the module exports no "on"; is the event misspelled?`,
          );
          return projection;
        }
        if (event.retired) {
          context.problems.add(
            projection.path,
            event.key === projection.eventKey
              ? `"${projection.eventKey}" is a retired event of "${projection.aggregate}", which nothing projects; delete the projection or export "on"`
              : `"${projection.eventKey}" is now "${event.key}", a retired event of "${projection.aggregate}", which nothing projects; delete the projection or export "on"`,
          );
          return projection;
        }
        if (event.merged) {
          context.problems.add(
            projection.path,
            mergedReactionProblem({
              name: typeNameOf(projection.eventKey),
              type: event.typeName,
              aggregate: projection.aggregate,
              reaction: "projection",
            }),
          );
          return projection;
        }
        const projects = `${projection.aggregate}.${event.key}`;
        const other = projected.get(projects);
        if (other === undefined) projected.set(projects, projection.relativePath);
        else context.problems.add(projection.path, reactsTwice(event.key, "projected", other));
        return { ...projection, triggerKeys: [event.key] };
      }),
    };
  });
};

export const AUDIT_FILE = "bounda.audit.ts";

export const PERSONAL_DATA_FILE = "bounda.personal-data.ts";

// No module is imported: the only text read is what the modules at an aggregate's or a read
// model's root export, the `formerly` and `merged` of an upcast module, an event's or a command's,
// and the `on` of a policy or a projection, as literals, and the interface a port declares.
export const discoverProject: DiscoverProjectFunction = async ({ root, appDir = "app" }) => {
  const problems = createProblemCollector();
  const app = join(root, appDir);
  if (!(await exists(app))) {
    problems.add(
      app,
      `the application directory does not exist; expected ${basename(app)}/ under ${root}`,
    );
    problems.throwIfAny();
  }
  const domain = join(app, DOMAIN);
  const folders = (await exists(domain)) ? (await list(domain)).directories : [];
  const retiredFolders = new Set<string>();
  const formerAggregates = new Map<string, string>();
  for (const folder of folders) {
    const { retired, formerly } = await stateLineageOf(join(domain, folder));
    if (retired) retiredFolders.add(keyOf(folder));
    for (const former of formerly) {
      if (!formerAggregates.has(former)) formerAggregates.set(former, keyOf(folder));
    }
  }
  // A name an aggregate has now is its folder's, whichever had it before.
  for (const folder of folders) formerAggregates.delete(keyOf(folder));
  const context: Context = {
    root,
    problems,
    warnings: [],
    commandFormerly: new Map(),
    aggregates: new Set(
      folders.map((name) => keyOf(name)).filter((name) => !retiredFolders.has(name)),
    ),
    retiredAggregates: retiredFolders,
    formerAggregates,
  };
  const retiredAggregates: (RetiredAggregateModel & {
    readonly stateLineage: StreamLineageEntry;
  })[] = [];
  const discovered = await discoverGroup(context, domain, "Aggregate", async (directory, name) => {
    if (name === BOUNDA_AGGREGATE) {
      context.problems.add(
        directory,
        `"${BOUNDA_AGGREGATE}" is the runtime's own aggregate; give yours another name`,
      );
      return null;
    }
    if (retiredFolders.has(name)) {
      const retired = await discoverRetiredAggregate(context, directory, name);
      if (retired !== null) retiredAggregates.push(retired);
      return null;
    }
    return discoverAggregate(context, directory, name);
  });
  const lineageOfStream = (
    owners: readonly { readonly name: string; readonly stateLineage: StreamLineageEntry }[],
  ): ReadonlyMap<string, StreamLineageEntry> =>
    new Map(owners.map(({ name, stateLineage }) => [name, stateLineage] as const));
  checkStreamLineage({
    problems,
    of: "aggregate",
    current: lineageOfStream(discovered),
    retired: lineageOfStream(retiredAggregates),
    reserved: [BOUNDA_AGGREGATE],
  });
  const aggregates: readonly AggregateModel[] = discovered.map(
    ({ stateLineage: _, ...aggregate }) => aggregate,
  );
  const readModels = await discoverGroup(
    context,
    join(app, READ),
    "Read model",
    (directory, name) => discoverReadModel(context, directory, name),
  );
  const resolved = resolveHandlers(context, aggregates);
  checkUniqueNames(context, resolved, readModels);
  const lineages = new Map(resolved.map((aggregate) => [aggregate.name, lineageOf(aggregate)]));
  const sourceOf = (name: string): TriggerSource => ({
    name,
    lineage: name === BOUNDA_AGGREGATE ? BOUNDA_LINEAGE : (lineages.get(name) ?? new Map()),
  });
  const triggered = await resolvePolicyTriggers(context, resolved, sourceOf);
  const projected = await resolveProjectionTriggers(context, readModels, sourceOf);
  problems.throwIfAny();
  const audit = join(root, AUDIT_FILE);
  const personalData = join(root, PERSONAL_DATA_FILE);
  return {
    root,
    appDir,
    aggregates: triggered,
    retiredAggregates: retiredAggregates
      .map(({ stateLineage: _, ...retired }) => retired)
      .sort((a, b) => compareNames(a.name, b.name)),
    readModels: projected,
    ...((await exists(audit)) ? { audit: moduleRef(context, audit) } : {}),
    ...((await exists(personalData)) ? { personalData: moduleRef(context, personalData) } : {}),
    warnings: context.warnings,
  };
};
