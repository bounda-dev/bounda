import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
  BOUNDA_AGGREGATE,
  BOUNDA_EVENTS,
  policyTrigger,
  RECIPIENT_HANDLERS,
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
import type {
  AggregateModel,
  CommandModel,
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
  RetiredEventModel,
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
const STATE = "state";
const VIEW = "view";
const INDEX = "index";
const RENAMED_TIMEOUT_HANDLER = "on-timeout";
const UPCAST_SUFFIX = ".upcast";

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
  readonly warnings: GenerateWarning[];
}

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

const discoverCommands = async (
  context: Context,
  directory: string,
): Promise<readonly CommandModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.directories) {
    context.problems.add(join(directory, name), `a command is a file; ${PORTS_HINT}`);
  }
  const commands: CommandModel[] = [];
  for (const name of listing.modules) {
    const path = join(directory, `${name}.ts`);
    if (rejectPortFile(context, path, name)) continue;
    if (!checkName(context, path, name, "Command")) continue;
    commands.push({
      ...moduleRef(context, path),
      key: keyOf(name),
      typeName: typeNameOf(keyOf(name)),
    });
  }
  return commands.sort(byKey);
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
      // Resolved once every aggregate's events are known: see `resolvePolicyTriggers`.
      triggerKey: null,
      source: foreign ? folder.source : null,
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
    context.aggregates.has(keyOf(name)) || keyOf(name) === BOUNDA_AGGREGATE;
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

// What a handler `on-<event>.ts` of the aggregate's own events reports when no event is named so.
const ownEventProblem = (eventKey: string, retiredKeys: ReadonlySet<string>): string =>
  retiredKeys.has(eventKey)
    ? `"${eventKey}" is a retired event of this aggregate, which nothing reacts to; delete the handler`
    : `"${eventKey}" is not an event of this aggregate`;

const discoverProcess = async (
  context: Context,
  directory: string,
  name: string,
  aggregate: string,
  eventKeys: ReadonlySet<string>,
  retiredKeys: ReadonlySet<string>,
): Promise<ProcessModel | null> => {
  const index = join(directory, `${INDEX}.ts`);
  if (!(await exists(index))) {
    context.problems.add(directory, "a process directory needs an index.ts with its config");
    return null;
  }
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  const handlers: ProcessHandlerModel[] = [];
  for (const child of listing.directories) {
    const folder = join(directory, child);
    if (!context.aggregates.has(keyOf(child)) || keyOf(child) === aggregate) {
      context.problems.add(
        folder,
        keyOf(child) === aggregate
          ? `these are ${aggregate}'s own events; put their handlers in the process directory`
          : "a process directory holds only index.ts, on-*.ts and at-*.ts handlers and folders named after other aggregates",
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
      handlers.push({ ...moduleRef(context, path), aggregate: keyOf(child), eventKey });
    }
  }
  const deadlines: ProcessDeadlineModel[] = [];
  for (const module of listing.modules) {
    if (module === INDEX) continue;
    const path = join(directory, `${module}.ts`);
    if (rejectPortFile(context, path, module)) continue;
    if (
      module === RENAMED_TIMEOUT_HANDLER &&
      !eventKeys.has("timeout") &&
      !retiredKeys.has("timeout")
    ) {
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
    if (!eventKeys.has(eventKey)) {
      context.problems.add(path, ownEventProblem(eventKey, retiredKeys));
      continue;
    }
    handlers.push({ ...moduleRef(context, path), aggregate, eventKey });
  }
  return {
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
  };
};

const discoverProcesses = async (
  context: Context,
  directory: string,
  aggregate: string,
  eventKeys: ReadonlySet<string>,
  retiredKeys: ReadonlySet<string>,
): Promise<readonly ProcessModel[]> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  for (const name of listing.modules) {
    context.problems.add(
      join(directory, `${name}.ts`),
      "a process is a directory with an index.ts",
    );
  }
  const processes: ProcessModel[] = [];
  for (const name of listing.directories) {
    const processDirectory = join(directory, name);
    if (!checkName(context, processDirectory, name, "Process")) continue;
    const process = await discoverProcess(
      context,
      processDirectory,
      name,
      aggregate,
      eventKeys,
      retiredKeys,
    );
    if (process !== null) processes.push(process);
  }
  return processes.sort(byKey);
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

// What makes a port's module declare a recipient.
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
    ...[...text.matchAll(DECLARED_EXPORT)].map((match) => match[1] ?? ""),
    ...[...text.matchAll(LISTED_EXPORTS)].flatMap((match) =>
      (match[1] ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "" && !entry.startsWith("type "))
        .map((entry) => entry.split(/\s+as\s+/).at(-1) ?? entry),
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
  const recipient = exported.includes(RECIPIENT_EXPORT);
  const handlers = exported.filter((name) => Object.hasOwn(RECIPIENT_HANDLERS, name));
  if (!recipient && handlers.length > 0) {
    context.problems.add(
      path,
      `exports ${quoted(handlers)}, a recipient's handlers, and no recipient: export const recipient, who the port sends personal data to`,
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
    recipient,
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

const discoverAggregate = async (
  context: Context,
  directory: string,
  name: string,
): Promise<AggregateModel> => {
  const listing = await list(directory);
  rejectOthers(context, directory, listing);
  const events: EventModel[] = [];
  const retired: RetiredEventModel[] = [];
  const others = new Map<string, RootModule>();
  const upcasts: string[] = [];
  let state: ModuleRef | null = null;
  const rest: string[] = [];
  for (const module of listing.modules) {
    if (module === STATE) state = moduleRef(context, join(directory, `${module}.ts`));
    else if (module.endsWith(UPCAST_SUFFIX)) upcasts.push(module);
    else rest.push(module);
  }
  const texts = await Promise.all(
    rest.map((module) => readFile(join(directory, `${module}.ts`), "utf8")),
  );
  for (const [index, module] of rest.entries()) {
    const path = join(directory, `${module}.ts`);
    const text = texts[index] ?? "";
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
        !exported.includes(RECIPIENT_EXPORT) &&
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
      upcasts: null,
    });
  }
  const eventNames = new Set(events.map((event) => basename(event.path, ".ts")));
  const retiredNames = new Set(retired.map((event) => basename(event.path, ".ts")));
  const upcastOf = new Map<string, ModuleRef>();
  for (const module of upcasts) {
    const path = join(directory, `${module}.ts`);
    const eventName = module.slice(0, -UPCAST_SUFFIX.length);
    if (!checkName(context, path, eventName, "Event")) continue;
    if (eventNames.has(eventName)) {
      upcastOf.set(keyOf(eventName), moduleRef(context, path));
    } else if (retiredNames.has(eventName)) {
      context.problems.add(
        path,
        `${eventName}.ts is retired, and a retired event is read as stored; delete its upcasts`,
      );
    } else if (others.has(eventName)) {
      context.problems.add(
        path,
        `${eventName}.ts is not an event: an event exports payload, begin or evolve`,
      );
    } else {
      context.problems.add(path, `an upcast module needs the event ${eventName}.ts next to it`);
    }
  }
  const has = (child: string): boolean => listing.directories.includes(child);
  checkMisspelledDirectories(context, AGGREGATE, name, directory, listing.directories);
  const eventKeys = new Set(events.map((event) => event.key));
  return {
    name,
    directory,
    state,
    events: events
      .map((event) => ({ ...event, upcasts: upcastOf.get(event.key) ?? null }))
      .sort(byKey),
    retired: retired.sort(byKey),
    ports: has(INFRASTRUCTURE)
      ? await discoverPorts(context, AGGREGATE, directory, others, eventNames)
      : [],
    commands: has("commands") ? await discoverCommands(context, join(directory, "commands")) : [],
    policies: has("policies")
      ? await discoverPolicies(context, join(directory, "policies"), name)
      : [],
    processes: has("processes")
      ? await discoverProcesses(
          context,
          join(directory, "processes"),
          name,
          eventKeys,
          new Set(retired.map((event) => event.key)),
        )
      : [],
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
      if (ofBounda && !boundaEvents().some((event) => event.key === keyOf(name))) {
        context.problems.add(
          path,
          `"${typeNameOf(keyOf(name))}" is not an event the runtime emits; it emits ${boundaEvents()
            .map((event) => event.typeName)
            .join(", ")}`,
        );
        continue;
      }
      projections.push({
        ...moduleRef(context, path),
        aggregate: keyOf(folder),
        eventKey: keyOf(name),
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
      { path: join(directory, `${module}.ts`), text: texts[index] ?? "" },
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

const checkForeignHandlers = (context: Context, aggregates: readonly AggregateModel[]): void => {
  const byName = new Map(aggregates.map((aggregate) => [aggregate.name, aggregate]));
  for (const aggregate of aggregates) {
    for (const process of aggregate.processes) {
      for (const handler of process.handlers) {
        const source = byName.get(handler.aggregate);
        if (source?.events.some((event) => event.key === handler.eventKey) === true) continue;
        context.problems.add(
          handler.path,
          source?.retired.some((event) => event.key === handler.eventKey) === true
            ? `"${handler.eventKey}" is a retired event of the aggregate "${handler.aggregate}", which nothing reacts to; delete the handler`
            : `"${handler.eventKey}" is not an event of the aggregate "${handler.aggregate}"`,
        );
      }
    }
  }
};

const exportsOn = async (path: string): Promise<boolean> =>
  runtimeExportsOf(await readFile(path, "utf8")).includes("on");

/**
 * A policy or a projection whose file name triggers it on a retired event, which nothing reacts
 * to: one that exports `on` is triggered by that instead, which boot checks.
 */
const checkRetiredTriggers = async (
  context: Context,
  aggregates: readonly AggregateModel[],
  readModels: readonly ReadModelModel[],
): Promise<void> => {
  const byName = new Map(aggregates.map((aggregate) => [aggregate.name, aggregate]));
  for (const aggregate of aggregates) {
    for (const policy of aggregate.policies) {
      const source = byName.get(policy.source ?? aggregate.name);
      if (source === undefined || source.retired.length === 0) continue;
      const type = policyTrigger({
        key: policy.key,
        events: [...source.events, ...source.retired].map((event) => event.typeName),
      });
      const retired = source.retired.find((event) => event.typeName === type);
      if (retired === undefined || (await exportsOn(policy.path))) continue;
      context.problems.add(
        policy.path,
        `its name ends with "${retired.key}", a retired event of "${source.name}", which nothing reacts to; delete the policy or export "on"`,
      );
    }
  }
  for (const readModel of readModels) {
    for (const projection of readModel.projections) {
      const retired = byName
        .get(projection.aggregate)
        ?.retired.some((event) => event.key === projection.eventKey);
      if (retired !== true || (await exportsOn(projection.path))) continue;
      context.problems.add(
        projection.path,
        `"${projection.eventKey}" is a retired event of "${projection.aggregate}", which nothing projects; delete the projection or export "on"`,
      );
    }
  }
};

// A reaction's qualified name is its identity in the inbox, which records that it handled an event,
// so two reactions of one aggregate sharing a key would each skip what the other handled.
const checkUniqueReactions = (context: Context, aggregate: AggregateModel): void => {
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

const checkUniqueNames = (
  context: Context,
  aggregates: readonly AggregateModel[],
  readModels: readonly ReadModelModel[],
): void => {
  for (const aggregate of aggregates) checkUniqueReactions(context, aggregate);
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

/**
 * Types each policy with the event it reacts to: the one its name gives by core's rule, or, for a
 * module that exports `on`, any event of the aggregate, since `on` is not read. Warns about one
 * that has neither, which boot refuses.
 */
// The runtime's events, shaped as an aggregate's for what resolves policies and projections.
const boundaEvents = (): readonly Pick<EventModel, "key" | "typeName">[] =>
  Object.entries(BOUNDA_EVENTS).map(([key, typeName]) => ({ key, typeName }));

const resolvePolicyTriggers = async (
  context: Context,
  aggregates: readonly AggregateModel[],
): Promise<readonly AggregateModel[]> => {
  const byName = new Map(aggregates.map((aggregate) => [aggregate.name, aggregate]));
  return Promise.all(
    aggregates.map(async (aggregate) => ({
      ...aggregate,
      policies: await Promise.all(
        aggregate.policies.map(async (policy) => {
          const source = policy.source ?? aggregate.name;
          if (runtimeExportsOf(await readFile(policy.path, "utf8")).includes("on")) {
            return { ...policy, triggerKey: null };
          }
          const events =
            source === BOUNDA_AGGREGATE ? boundaEvents() : (byName.get(source)?.events ?? []);
          const type = policyTrigger({
            key: policy.key,
            events: events.map((event) => event.typeName),
          });
          if (type === null) {
            warnAbout(
              context,
              aggregate.name,
              policy.path,
              `its name ends with no event of "${source}" after "-on-" and it exports no "on", so boot refuses it; is the event misspelled?`,
            );
          }
          return {
            ...policy,
            triggerKey: events.find((event) => event.typeName === type)?.key ?? null,
          };
        }),
      ),
    })),
  );
};

/**
 * Warns about a projection named after no event of its aggregate that does not declare `on`
 * either: it would compile against every event and never run.
 */
const checkProjectionEvents = async (
  context: Context,
  aggregates: readonly AggregateModel[],
  readModels: readonly ReadModelModel[],
): Promise<void> => {
  for (const readModel of readModels) {
    for (const projection of readModel.projections) {
      const events = aggregates.find(
        (aggregate) => aggregate.name === projection.aggregate,
      )?.events;
      if (events === undefined || events.some((event) => event.key === projection.eventKey)) {
        continue;
      }
      const source = await readFile(projection.path, "utf8");
      if (runtimeExportsOf(source).includes("on")) continue;
      warnAbout(
        context,
        readModel.name,
        projection.path,
        `"${projection.eventKey}" is not an event of "${projection.aggregate}" and the module exports no "on"; is the event misspelled?`,
      );
    }
  }
};

export const AUDIT_FILE = "bounda.audit.ts";

export const PERSONAL_DATA_FILE = "bounda.personal-data.ts";

// No module is imported: the only text read is what the modules at an aggregate's or a read
// model's root export, whether a policy or a projection exports `on`, and the interface a port
// declares.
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
  const context: Context = {
    root,
    problems,
    warnings: [],
    aggregates: new Set(
      (await exists(domain)) ? (await list(domain)).directories.map((name) => keyOf(name)) : [],
    ),
  };
  const aggregates = await discoverGroup(context, domain, "Aggregate", (directory, name) => {
    if (name === BOUNDA_AGGREGATE) {
      context.problems.add(
        directory,
        `"${BOUNDA_AGGREGATE}" is the runtime's own aggregate; give yours another name`,
      );
      return Promise.resolve(null);
    }
    return discoverAggregate(context, directory, name);
  });
  const readModels = await discoverGroup(
    context,
    join(app, READ),
    "Read model",
    (directory, name) => discoverReadModel(context, directory, name),
  );
  checkForeignHandlers(context, aggregates);
  checkUniqueNames(context, aggregates, readModels);
  await checkRetiredTriggers(context, aggregates, readModels);
  problems.throwIfAny();
  await checkProjectionEvents(context, aggregates, readModels);
  const audit = join(root, AUDIT_FILE);
  const personalData = join(root, PERSONAL_DATA_FILE);
  return {
    root,
    appDir,
    aggregates: await resolvePolicyTriggers(context, aggregates),
    readModels,
    ...((await exists(audit)) ? { audit: moduleRef(context, audit) } : {}),
    ...((await exists(personalData)) ? { personalData: moduleRef(context, personalData) } : {}),
    warnings: context.warnings,
  };
};
