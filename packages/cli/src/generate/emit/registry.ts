import type {
  AggregateModel,
  ModuleRef,
  ProjectModel,
  ReadModelModel,
  RetiredAggregateModel,
} from "../model.ts";
import { compareNames, joinKeys, keyOf, uniqueAliases } from "../naming.ts";
import { type GeneratedFile, importPath } from "./paths.ts";

interface ImportEntry {
  readonly alias: string;
  readonly owner: string;
  readonly path: string;
  readonly kind: "namespace" | "type";
}

interface Aliases {
  readonly of: (path: string) => string;
  readonly lines: readonly string[];
  // Of the modules the registry imports as values.
  readonly specifiers: readonly string[];
}

const collectImports = (model: ProjectModel): readonly ImportEntry[] => {
  const entries: ImportEntry[] = [];
  const add = (
    alias: string,
    owner: string,
    path: string,
    kind: ImportEntry["kind"] = "namespace",
  ) => {
    entries.push({ alias, owner, path, kind });
  };
  // The port is the owner, not the module: an event or a query named `<module>-<port>` would
  // otherwise share both the alias and the prefix that makes aliases unique.
  const addPorts = ({ name, ports }: Pick<AggregateModel | ReadModelModel, "name" | "ports">) => {
    for (const port of ports) {
      // A port that says what its calls send or return is read at run time.
      add(
        joinKeys(name, port.key),
        port.key,
        port.path,
        port.sends || port.returns ? "namespace" : "type",
      );
      for (const implementation of port.implementations) {
        add(joinKeys(name, port.key, keyOf(implementation.name)), port.key, implementation.path);
      }
    }
  };
  for (const aggregate of model.aggregates) {
    if (aggregate.state !== null)
      add(joinKeys(aggregate.name, "state"), aggregate.name, aggregate.state.path);
    for (const event of aggregate.events) {
      add(event.key, aggregate.name, event.path);
      if (event.upcasts !== null) {
        add(joinKeys(event.key, "upcasts"), aggregate.name, event.upcasts.path);
      }
    }
    for (const event of aggregate.retired) {
      add(event.key, aggregate.name, event.path);
      if (event.upcasts !== null) {
        add(joinKeys(event.key, "upcasts"), aggregate.name, event.upcasts.path);
      }
    }
    addPorts(aggregate);
    for (const command of aggregate.commands) {
      add(command.key, aggregate.name, command.path);
      if (command.upcasts !== null) {
        add(joinKeys(command.key, "upcasts"), aggregate.name, command.upcasts.path);
      }
    }
    for (const policy of aggregate.policies) add(policy.key, aggregate.name, policy.path);
    for (const process of aggregate.processes) {
      add(process.key, aggregate.name, process.path);
      for (const handler of process.handlers) {
        add(
          handler.aggregate === aggregate.name
            ? joinKeys(process.key, "on", handler.eventKey)
            : joinKeys(process.key, "on", handler.aggregate, handler.eventKey),
          aggregate.name,
          handler.path,
        );
      }
      for (const deadline of process.deadlines) {
        add(joinKeys(process.key, "at", deadline.field), aggregate.name, deadline.path);
      }
      if (process.stateUpcasts !== null) {
        add(joinKeys(process.key, "state", "upcasts"), aggregate.name, process.stateUpcasts.path);
      }
    }
    for (const process of aggregate.retiredProcesses) {
      add(process.key, aggregate.name, process.path);
    }
  }
  for (const retired of model.retiredAggregates) {
    add(joinKeys(retired.name, "state"), retired.name, retired.state.path);
  }
  for (const readModel of model.readModels) {
    add(joinKeys(readModel.name, "view"), readModel.name, readModel.view.path);
    addPorts(readModel);
    for (const projection of readModel.projections) {
      add(
        joinKeys(readModel.name, "on", projection.aggregate, projection.eventKey),
        readModel.name,
        projection.path,
      );
    }
    for (const query of readModel.queries) add(query.key, readModel.name, query.path);
  }
  if (model.audit !== undefined) add("audit", "app", model.audit.path);
  if (model.personalData !== undefined) add("personalData", "app", model.personalData.path);
  return entries;
};

// Node needs the `.ts` of an import, and TypeScript refuses it, but for a type, in a project that does
// not set `allowImportingTsExtensions`. Line by line and not `@ts-nocheck`, which would also silence
// the check of each implementation against its port. What else it hides on its line, a module that is
// gone or empty, `emitModules` brings back.
const IGNORE_EXTENSION = "// @ts-ignore";

const resolveAliases = (model: ProjectModel, registryPath: string): Aliases => {
  const entries = collectImports(model);
  const aliases = uniqueAliases({ entries });
  const byPath = new Map(entries.map((entry, index) => [entry.path, aliases[index] as string]));
  const imports = entries
    .map(({ path, kind }, index) => ({
      path,
      kind,
      alias: aliases[index] as string,
      specifier: importPath({ from: registryPath, to: path }),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    of: (path) => byPath.get(path) as string,
    lines: imports.flatMap(({ kind, alias, specifier }) =>
      kind === "type"
        ? [`import type * as ${alias} from "${specifier}";`]
        : [IGNORE_EXTENSION, `import * as ${alias} from "${specifier}";`],
    ),
    specifiers: imports.filter(({ kind }) => kind !== "type").map(({ specifier }) => specifier),
  };
};

// A type may name a module with its `.ts` in any project, so TypeScript says here which one is not
// there or exports nothing.
const emitModules = ({ specifiers }: Aliases): readonly string[] =>
  specifiers.length === 0
    ? ["export type Modules = [];"]
    : [
        "export type Modules = [",
        ...specifiers.map((specifier) => `  typeof import("${specifier}"),`),
        "];",
      ];

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const propertyKey = (key: string): string => (IDENTIFIER.test(key) ? key : JSON.stringify(key));

const record = (pairs: readonly (readonly [string, string])[]): string =>
  pairs.length === 0
    ? "{}"
    : `{ ${pairs.map(([key, value]) => (key === value ? key : `${propertyKey(key)}: ${value}`)).join(", ")} }`;

interface OwnerEntry extends ModuleRef {
  readonly key: string;
  readonly source?: string | null;
  readonly localKey?: string;
}

const sourceOf = (owner: OwnerEntry): string =>
  (owner.source === undefined || owner.source === null ? "" : `, source: "${owner.source}"`) +
  (owner.localKey === undefined ? "" : `, key: "${owner.localKey}"`);

const emitEntries = (owners: readonly OwnerEntry[], aliases: Aliases): string =>
  record(
    owners.map((owner) => [owner.key, `{ module: ${aliases.of(owner.path)}${sourceOf(owner)} }`]),
  );

// A command's upcast module sits in its entry, next to the module it upcasts for.
const emitCommands = (aggregate: AggregateModel, aliases: Aliases): string =>
  record(
    aggregate.commands.map((command) => [
      command.key,
      `{ module: ${aliases.of(command.path)}${command.upcasts === null ? "" : `, upcasts: ${aliases.of(command.upcasts.path)}`} }`,
    ]),
  );

/**
 * Every implementation is checked against the port's interface here, so `tsc` fails on one that
 * does not fulfil it whether or not the module says `satisfies` itself.
 */
const emitPorts = (
  owner: Pick<AggregateModel | ReadModelModel, "ports">,
  aliases: Aliases,
  indent: string,
): string[] => {
  if (owner.ports.length === 0) return [];
  const inner = `${indent}  `;
  return [
    `${indent}ports: {`,
    ...owner.ports.flatMap((port) => [
      `${inner}${port.key}: {`,
      ...port.implementations.map(
        (implementation) =>
          `${inner}  ${propertyKey(implementation.name)}: ${aliases.of(implementation.path)} satisfies ImplementationModule<${aliases.of(port.path)}.${port.typeName}>,`,
      ),
      `${inner}},`,
    ]),
    `${indent}},`,
  ];
};

/**
 * The modules of the ports that export `sendsPersonalData`, checked against `RecipientModule` by the
 * registry's type.
 */
const emitRecipients = (
  owner: Pick<AggregateModel | ReadModelModel, "ports">,
  aliases: Aliases,
  indent: string,
): string[] => {
  const ports = owner.ports.filter((port) => port.sends);
  if (ports.length === 0) return [];
  return [
    `${indent}recipients: ${record(ports.map((port) => [port.key, aliases.of(port.path)]))},`,
  ];
};

/**
 * The modules of the ports that export `returnsPersonalData`, checked against `PortReturnsModule`
 * by the registry's type.
 */
const emitReturns = (
  owner: Pick<AggregateModel | ReadModelModel, "ports">,
  aliases: Aliases,
  indent: string,
): string[] => {
  const ports = owner.ports.filter((port) => port.returns);
  if (ports.length === 0) return [];
  return [`${indent}returns: ${record(ports.map((port) => [port.key, aliases.of(port.path)]))},`];
};

const emitProcesses = (aggregate: AggregateModel, aliases: Aliases, indent: string): string => {
  if (aggregate.processes.length === 0) return "{}";
  const inner = `${indent}  `;
  const lines = aggregate.processes.map((process) => {
    const byAggregate = new Map<string, (readonly [string, string])[]>();
    for (const handler of process.handlers) {
      const pairs = byAggregate.get(handler.aggregate) ?? [];
      pairs.push([handler.eventKey, aliases.of(handler.path)]);
      byAggregate.set(handler.aggregate, pairs);
    }
    const handlers = record(
      [...byAggregate.entries()].map(([source, pairs]) => [source, record(pairs)]),
    );
    return [
      `${inner}${process.key}: {`,
      `${inner}  module: ${aliases.of(process.path)},`,
      `${inner}  handlers: ${handlers},`,
      ...(process.deadlines.length === 0
        ? []
        : [
            `${inner}  deadlines: ${record(
              process.deadlines.map((deadline) => [deadline.field, aliases.of(deadline.path)]),
            )},`,
          ]),
      ...(process.stateUpcasts === null
        ? []
        : [`${inner}  stateUpcasts: ${aliases.of(process.stateUpcasts.path)},`]),
      `${inner}},`,
    ].join("\n");
  });
  return `{\n${lines.join("\n")}\n${indent}}`;
};

// A retired event's upcast module holds only its former and merged names; it is listed after the
// current events', in the order the generator checks `formerly` and `merged` in.
const emitUpcasts = (aggregate: AggregateModel, aliases: Aliases, indent: string): string[] => {
  const upcast = [...aggregate.events, ...aggregate.retired].filter(
    (event) => event.upcasts !== null,
  );
  if (upcast.length === 0) return [];
  return [
    `${indent}upcasts: ${record(
      upcast.map((event) => [event.key, aliases.of((event.upcasts as ModuleRef).path)]),
    )},`,
  ];
};

// A string or the strings a module declares, as the generator read them, `null` for none.
const literal = (value: string | readonly string[] | null): string =>
  value === null || typeof value === "string"
    ? JSON.stringify(value)
    : `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;

const onLiteral = (on: string | readonly string[] | null): string => `{ on: ${literal(on)} }`;

// Written on every entry, empty when there is nothing to record: its presence tells the hosts the
// registry is one the start compares.
const literalsOf = (parts: readonly string[], indent: string): string[] =>
  parts.length === 0
    ? [`${indent}literals: {},`]
    : [`${indent}literals: {`, ...parts.map((part) => `${indent}  ${part},`), `${indent}},`];

// An empty `formerly` or `merged` is refused, so one left empty is one the module does not export.
const names = (value: readonly string[]): string => literal(value.length === 0 ? null : value);

const formerlyLiteral = ({ formerly }: { readonly formerly: readonly string[] }): string =>
  `{ formerly: ${names(formerly)} }`;

// What the generator read of the state module's `formerly`, of each upcast module's `formerly` and
// `merged`, an event's or a command's, of each policy's `on` and of each process's `formerly`,
// retired ones included, which the start holds the modules to.
const emitAggregateLiterals = (aggregate: AggregateModel, indent: string): string[] => {
  const upcasts = [...aggregate.events, ...aggregate.retired].flatMap(({ key, upcasts }) =>
    upcasts === null ? [] : [[key, upcasts] as const],
  );
  const commands = aggregate.commands.flatMap(({ key, upcasts }) =>
    upcasts === null ? [] : [[key, upcasts] as const],
  );
  const processes = [...aggregate.processes, ...aggregate.retiredProcesses].sort((a, b) =>
    compareNames(a.key, b.key),
  );
  return literalsOf(
    [
      ...(aggregate.state === null ? [] : [`state: ${formerlyLiteral(aggregate.state)}`]),
      ...(upcasts.length === 0
        ? []
        : [
            `upcasts: ${record(
              upcasts.map(([key, { formerly, merged }]) => [
                key,
                `{ formerly: ${names(formerly)}, merged: ${names(merged)} }`,
              ]),
            )}`,
          ]),
      ...(commands.length === 0
        ? []
        : [
            `commands: ${record(
              commands.map(([key, upcasts]) => [key, formerlyLiteral(upcasts)]),
            )}`,
          ]),
      ...(aggregate.policies.length === 0
        ? []
        : [
            `policies: ${record(aggregate.policies.map((policy) => [policy.key, onLiteral(policy.on)]))}`,
          ]),
      ...(processes.length === 0
        ? []
        : [
            `processes: ${record(processes.map((process) => [process.key, formerlyLiteral(process)]))}`,
          ]),
    ],
    indent,
  );
};

const emitRetiredAggregate = (retired: RetiredAggregateModel, aliases: Aliases): string => {
  const indent = "      ";
  return [
    `    ${retired.name}: {`,
    `${indent}state: ${aliases.of(retired.state.path)},`,
    ...literalsOf([`state: ${formerlyLiteral(retired)}`], indent),
    "    },",
  ].join("\n");
};

// What the generator read of each projection's `on`, keyed like `projections`.
const emitReadModelLiterals = (readModel: ReadModelModel, indent: string): string[] => {
  if (readModel.projections.length === 0) return literalsOf([], indent);
  const byAggregate = new Map<string, (readonly [string, string])[]>();
  for (const projection of readModel.projections) {
    const pairs = byAggregate.get(projection.aggregate) ?? [];
    pairs.push([projection.eventKey, onLiteral(projection.on)]);
    byAggregate.set(projection.aggregate, pairs);
  }
  return literalsOf(
    [
      `projections: ${record([...byAggregate.entries()].map(([aggregate, pairs]) => [aggregate, record(pairs)]))}`,
    ],
    indent,
  );
};

const emitRetired = (aggregate: AggregateModel, aliases: Aliases, indent: string): string[] =>
  aggregate.retired.length === 0
    ? []
    : [
        `${indent}retired: ${record(aggregate.retired.map((event) => [event.key, aliases.of(event.path)]))},`,
      ];

const emitRetiredProcesses = (
  aggregate: AggregateModel,
  aliases: Aliases,
  indent: string,
): string[] =>
  aggregate.retiredProcesses.length === 0
    ? []
    : [
        `${indent}retiredProcesses: ${record(aggregate.retiredProcesses.map((process) => [process.key, aliases.of(process.path)]))},`,
      ];

const emitAggregate = (
  aggregate: AggregateModel,
  aliases: Aliases,
  fingerprint: string | undefined,
): string => {
  const indent = "      ";
  return [
    `    ${aggregate.name}: {`,
    ...(aggregate.state === null ? [] : [`${indent}state: ${aliases.of(aggregate.state.path)},`]),
    ...(fingerprint === undefined
      ? []
      : [`${indent}stateFingerprint: ${JSON.stringify(fingerprint)},`]),
    `${indent}events: ${record(aggregate.events.map((event) => [event.key, aliases.of(event.path)]))},`,
    ...emitUpcasts(aggregate, aliases, indent),
    ...emitRetired(aggregate, aliases, indent),
    ...emitPorts(aggregate, aliases, indent),
    ...emitRecipients(aggregate, aliases, indent),
    ...emitReturns(aggregate, aliases, indent),
    `${indent}commands: ${emitCommands(aggregate, aliases)},`,
    `${indent}policies: ${emitEntries(aggregate.policies, aliases)},`,
    `${indent}processes: ${emitProcesses(aggregate, aliases, indent)},`,
    ...emitRetiredProcesses(aggregate, aliases, indent),
    ...emitAggregateLiterals(aggregate, indent),
    "    },",
  ].join("\n");
};

const emitProjections = (readModel: ReadModelModel, aliases: Aliases): string => {
  const byAggregate = new Map<string, (readonly [string, string])[]>();
  for (const projection of readModel.projections) {
    const pairs = byAggregate.get(projection.aggregate) ?? [];
    pairs.push([projection.eventKey, aliases.of(projection.path)]);
    byAggregate.set(projection.aggregate, pairs);
  }
  return record([...byAggregate.entries()].map(([aggregate, pairs]) => [aggregate, record(pairs)]));
};

const emitReadModel = (readModel: ReadModelModel, aliases: Aliases): string => {
  const indent = "      ";
  return [
    `    ${readModel.name}: {`,
    `${indent}view: ${aliases.of(readModel.view.path)},`,
    ...emitPorts(readModel, aliases, indent),
    ...emitRecipients(readModel, aliases, indent),
    ...emitReturns(readModel, aliases, indent),
    `${indent}projections: ${emitProjections(readModel, aliases)},`,
    `${indent}queries: ${record(readModel.queries.map((query) => [query.key, aliases.of(query.path)]))},`,
    ...emitReadModelLiterals(readModel, indent),
    "    },",
  ].join("\n");
};

const group = (name: string, entries: readonly string[]): readonly string[] =>
  entries.length === 0 ? [`  ${name}: {},`] : [`  ${name}: {`, ...entries, "  },"];

export interface EmitRegistryArgs {
  readonly model: ProjectModel;
  /**
   * Absolute path the registry will be written to; imports are relative to it.
   */
  readonly path: string;
  /**
   * By aggregate name; left out for an aggregate without one.
   */
  readonly fingerprints?: Readonly<Record<string, string>>;
}

export interface EmitRegistryFunction {
  (args: EmitRegistryArgs): GeneratedFile;
}

/**
 * `.bounda/registry.ts`: one namespace import per module, a type import per port, and the
 * structured registry `createApp` consumes, with what the generator read of each `on`, `formerly`
 * and `merged`, its retired aggregates and processes, and `bounda.audit.ts` and
 * `bounda.personal-data.ts` when the project has them.
 */
export const emitRegistry: EmitRegistryFunction = ({ model, path, fingerprints = {} }) => {
  const aliases = resolveAliases(model, path);
  const hasPorts = [...model.aggregates, ...model.readModels].some(
    (owner) => owner.ports.length > 0,
  );
  const content = [
    hasPorts
      ? 'import type { ImplementationModule, Registry } from "@bounda-dev/core";'
      : 'import type { Registry } from "@bounda-dev/core";',
    ...aliases.lines,
    "",
    "export const registry = {",
    ...group(
      "aggregates",
      model.aggregates.map((aggregate) =>
        emitAggregate(aggregate, aliases, fingerprints[aggregate.name]),
      ),
    ),
    ...(model.retiredAggregates.length === 0
      ? []
      : group(
          "retiredAggregates",
          model.retiredAggregates.map((retired) => emitRetiredAggregate(retired, aliases)),
        )),
    ...group(
      "readModels",
      model.readModels.map((readModel) => emitReadModel(readModel, aliases)),
    ),
    ...(model.audit === undefined
      ? []
      : [`  ${record([["audit", aliases.of(model.audit.path)]]).slice(2, -2)},`]),
    ...(model.personalData === undefined
      ? []
      : [`  ${record([["personalData", aliases.of(model.personalData.path)]]).slice(2, -2)},`]),
    "} as const satisfies Registry;",
    "",
    ...emitModules(aliases),
    "",
  ].join("\n");
  return { path, content };
};
