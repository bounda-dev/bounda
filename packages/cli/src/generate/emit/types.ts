import { BOUNDA_AGGREGATE } from "@bounda-dev/core";
import type { AggregateModel, ProjectModel, ReadModelModel } from "../model.ts";
import { typeNameOf } from "../naming.ts";
import { type GeneratedFile, importPath } from "./paths.ts";

export interface StateTypeSource {
  /**
   * The literal type the generator inferred for an aggregate without `initialState`, as TypeScript
   * source (`{ readonly status?: "placed" | "paid"; }`), or `null` to fall back to
   * `core.UnknownState`.
   */
  readonly inferred: string | null;
  /**
   * Whether one of the aggregate's events exports `begin`: `inferred` is then the state of the
   * created aggregate, and the state a command handler sees is that or `core.NotCreated` of it.
   */
  readonly created?: boolean;
}

export interface EmitTypesArgs {
  readonly model: ProjectModel;
  /**
   * Absolute path the file will be written to; `typeof import(...)` paths are relative to it.
   */
  readonly path: string;
  /**
   * By aggregate name; an aggregate whose `state.ts` declares `initialState` ignores its entry.
   */
  readonly inferredStates?: Readonly<Record<string, StateTypeSource>>;
}

export interface EmitTypesFunction {
  (args: EmitTypesArgs): GeneratedFile;
}

export interface StateTypeNameFunction {
  (aggregateName: string): string;
}

export const stateTypeName: StateTypeNameFunction = (aggregateName) =>
  `${typeNameOf(aggregateName)}State`;

export interface CreatedStateTypeNameFunction {
  (aggregateName: string): string;
}

export const createdStateTypeName: CreatedStateTypeNameFunction = (aggregateName) =>
  `${typeNameOf(aggregateName)}CreatedState`;

export interface EventsTypeNameFunction {
  (aggregateName: string): string;
}

export const eventsTypeName: EventsTypeNameFunction = (aggregateName) =>
  `${typeNameOf(aggregateName)}Events`;

export interface RowTypeNameFunction {
  (readModelName: string): string;
}

export const rowTypeName: RowTypeNameFunction = (readModelName) =>
  `${typeNameOf(readModelName)}Row`;

export interface FieldTypesTypeNameFunction {
  (readModelName: string): string;
}

export const fieldTypesTypeName: FieldTypesTypeNameFunction = (readModelName) =>
  `${typeNameOf(readModelName)}FieldTypes`;

export interface ForgettingTypeNameFunction {
  (readModelName: string): string;
}

export const forgettingTypeName: ForgettingTypeNameFunction = (readModelName) =>
  `${typeNameOf(readModelName)}Forgetting`;

export interface ClassificationTypeNameFunction {
  (moduleName: string): string;
}

export const classificationTypeName: ClassificationTypeNameFunction = (moduleName) =>
  `${typeNameOf(moduleName)}Classification`;

export interface PortReturnsTypeNameFunction {
  (moduleName: string): string;
}

export const portReturnsTypeName: PortReturnsTypeNameFunction = (moduleName) =>
  `${typeNameOf(moduleName)}PortReturns`;

export interface RecipientsTypeNameFunction {
  (moduleName: string): string;
}

export const recipientsTypeName: RecipientsTypeNameFunction = (moduleName) =>
  `${typeNameOf(moduleName)}Recipients`;

export interface PortsTypeNameFunction {
  (moduleName: string): string;
}

export const portsTypeName: PortsTypeNameFunction = (moduleName) =>
  `${typeNameOf(moduleName)}Ports`;

export const PORTS_CONFIG_TYPE_NAME = "PortsConfig";

const EVENTS_TYPE_NAME = "Events";
const COMMANDS_TYPE_NAME = "Commands";
const REACTION_COMMANDS_TYPE_NAME = "ReactionCommands";
const QUERIES_TYPE_NAME = "Queries";

export const TEST_PORTS_TYPE_NAME = "TestPorts";

export const PERSONAL_CATEGORY_TYPE_NAME = "PersonalCategory";

export const RETIRED_PERSONAL_CATEGORY_TYPE_NAME = "RetiredPersonalCategory";

export const FORGETTING_READ_MODEL_TYPE_NAME = "ForgettingReadModel";

export const DECLARED_LAWS_TYPE_NAME = "DeclaredLaws";

const PERSONAL_DATA_CHECK_TYPE_NAME = "PersonalDataDeclaration";

// The files at the project root have no `+types` folder: they import these from `.bounda/types.ts`.
const PERSONAL_DATA_CONTRACT_NAME = "PersonalData";
const AUDIT_CONTRACT_NAME = "Audit";

/**
 * The types `.bounda/types.ts` declares once for the whole app, next to those of each aggregate
 * and read model.
 */
export const APP_TYPE_NAMES: readonly string[] = [
  EVENTS_TYPE_NAME,
  COMMANDS_TYPE_NAME,
  REACTION_COMMANDS_TYPE_NAME,
  QUERIES_TYPE_NAME,
  PORTS_CONFIG_TYPE_NAME,
  TEST_PORTS_TYPE_NAME,
  PERSONAL_CATEGORY_TYPE_NAME,
  RETIRED_PERSONAL_CATEGORY_TYPE_NAME,
  FORGETTING_READ_MODEL_TYPE_NAME,
  DECLARED_LAWS_TYPE_NAME,
  PERSONAL_DATA_CHECK_TYPE_NAME,
  PERSONAL_DATA_CONTRACT_NAME,
  AUDIT_CONTRACT_NAME,
];

const typeofImport = (from: string, to: string): string =>
  `typeof import("${importPath({ from, to })}")`;

const emitState = (
  aggregate: AggregateModel,
  path: string,
  inferred: StateTypeSource | undefined,
): string => {
  const name = stateTypeName(aggregate.name);
  const created = createdStateTypeName(aggregate.name);
  const whole = (type: string): string =>
    `export type ${name} = ${type};\nexport type ${created} = ${name};`;
  if (aggregate.state?.initialState === true) {
    return whole(`core.StateOf<${typeofImport(path, aggregate.state.path)}>`);
  }
  if (inferred?.inferred === undefined || inferred.inferred === null) {
    return whole("core.UnknownState");
  }
  if (inferred.created !== true) return whole(inferred.inferred);
  return [
    `export type ${created} = ${inferred.inferred};`,
    `export type ${name} = core.NotCreated<${created}> | ${created};`,
  ].join("\n");
};

const emitEvents = (aggregate: AggregateModel, path: string): string =>
  aggregate.events.length === 0
    ? `export type ${eventsTypeName(aggregate.name)} = Record<never, never>;`
    : [
        `export type ${eventsTypeName(aggregate.name)} = {`,
        ...aggregate.events.map(
          (event) => `  readonly ${event.key}: ${typeofImport(path, event.path)};`,
        ),
        "};",
      ].join("\n");

type PortsOwner = Pick<AggregateModel | ReadModelModel, "name" | "ports">;

const portsOwners = (model: ProjectModel): readonly PortsOwner[] =>
  [...model.aggregates, ...model.readModels].filter((owner) => owner.ports.length > 0);

const emitPorts = (owner: PortsOwner, path: string): string =>
  owner.ports.length === 0
    ? `export type ${portsTypeName(owner.name)} = core.EmptyPayload;`
    : [
        `export type ${portsTypeName(owner.name)} = {`,
        ...owner.ports.map(
          (port) =>
            `  readonly ${port.key}: import("${importPath({ from: path, to: port.path })}").${port.typeName};`,
        ),
        "};",
      ].join("\n");

/**
 * One check per port whose module exports `sendsPersonalData`, failing to compile while the module
 * lacks a handler or the port a method that answers a promise, and one per implementation of it,
 * failing while it does not say who receives the data; nothing for an owner without one.
 */
const emitRecipients = (owner: PortsOwner, path: string): readonly string[] => {
  const ports = owner.ports.filter((port) => port.sends);
  if (ports.length === 0) return [];
  return [
    [
      `export type ${recipientsTypeName(owner.name)} = [`,
      ...ports.flatMap((port) => {
        const name = `${owner.name}.${port.key}`;
        const specifier = importPath({ from: path, to: port.path });
        return [
          `  ${EXPECT_TYPE_NAME}<core.NotifiesRecipient<"${name}", typeof import("${specifier}"), import("${specifier}").${port.typeName}>>,`,
          ...port.implementations.map(
            (implementation) =>
              `  ${EXPECT_TYPE_NAME}<core.NamesRecipient<"${name}.${implementation.name}", ${typeofImport(path, implementation.path)}>>,`,
          ),
        ];
      }),
      "];",
    ].join("\n"),
  ];
};

/**
 * One check per port, failing to compile while a call or a method of it answers what can hold text
 * and its module does not say, in `returnsPersonalData`, whose personal data it returns; nothing for
 * an owner without ports.
 */
const emitPortReturns = (owner: PortsOwner, path: string): readonly string[] => {
  if (owner.ports.length === 0) return [];
  return [
    [
      `export type ${portReturnsTypeName(owner.name)} = [`,
      ...owner.ports.map((port) => {
        const specifier = importPath({ from: path, to: port.path });
        return `  ${EXPECT_TYPE_NAME}<core.ClassifiesReturns<"${owner.name}.${port.key}", typeof import("${specifier}"), import("${specifier}").${port.typeName}>>,`;
      }),
      "];",
    ].join("\n"),
  ];
};

/**
 * One check per event, command and process state of the aggregate, failing to compile while a
 * field that can hold text is marked neither `personal`, `person` nor `notPersonal`.
 */
const emitAggregateClassification = (aggregate: AggregateModel, path: string): string => {
  const checks = [
    ...aggregate.events.map(
      (event) =>
        `core.ClassifiesPayload<"${aggregate.name}.${event.typeName}", ${typeofImport(path, event.path)}>`,
    ),
    ...aggregate.commands.map(
      (command) =>
        `core.ClassifiesPayload<"${aggregate.name}.${command.key}", ${typeofImport(path, command.path)}>`,
    ),
    ...aggregate.processes.map(
      (process) =>
        `core.ClassifiesState<"${aggregate.name}.${process.key}", ${typeofImport(path, process.path)}>`,
    ),
  ];
  return checks.length === 0
    ? `export type ${classificationTypeName(aggregate.name)} = [];`
    : [
        `export type ${classificationTypeName(aggregate.name)} = [`,
        ...checks.map((check) => `  ${EXPECT_TYPE_NAME}<${check}>,`),
        "];",
      ].join("\n");
};

const implementationNames = (names: readonly string[]): string =>
  names.map((name) => JSON.stringify(name)).join(" | ");

/**
 * A port with one implementation may be left out of the configuration; one with several must be
 * named, and so must the aggregate or read model that has such a port.
 */
const emitPortsConfig = (model: ProjectModel): string => {
  const owners = portsOwners(model);
  if (owners.length === 0) {
    return `export type ${PORTS_CONFIG_TYPE_NAME} = Readonly<Record<string, never>>;`;
  }
  return [
    `export type ${PORTS_CONFIG_TYPE_NAME} = {`,
    ...owners.flatMap((owner) => {
      const required = owner.ports.some((port) => port.implementations.length > 1);
      return [
        `  readonly ${owner.name}${required ? "" : "?"}: {`,
        ...owner.ports.map(
          (port) =>
            `    readonly ${port.key}${port.implementations.length > 1 ? "" : "?"}: ${implementationNames(
              port.implementations.map((implementation) => implementation.name),
            )};`,
        ),
        "  };",
      ];
    }),
    "};",
  ].join("\n");
};

/**
 * Everything is optional, since a test only passes the ports it exercises, and each port takes a
 * double of its interface as well as an implementation name, and one that sends personal data
 * doubles standing in for its implementations.
 */
const emitTestPorts = (model: ProjectModel): string => {
  const owners = portsOwners(model);
  if (owners.length === 0) {
    return `export type ${TEST_PORTS_TYPE_NAME} = Readonly<Record<string, never>>;`;
  }
  return [
    `export type ${TEST_PORTS_TYPE_NAME} = {`,
    ...owners.flatMap((owner) => [
      `  readonly ${owner.name}?: {`,
      ...owner.ports.map((port) => {
        const names = implementationNames(
          port.implementations.map((implementation) => implementation.name),
        );
        const type = `${portsTypeName(owner.name)}["${port.key}"]`;
        return `    readonly ${port.key}?: ${names} | ${type}${port.sends ? ` | core.StandIns<${names}, ${type}>` : ""};`;
      }),
      "  };",
    ]),
    "};",
  ].join("\n");
};

const FORGOTTEN_EVENT_KEY = "personalDataForgotten";
const EXPECT_TYPE_NAME = "Expect";

/**
 * The event modules a read model projects: each event its projections are handed, or every event
 * of the aggregate for one handed none, which boot refuses. The runtime's own events carry no
 * personal data, and no aggregate of the model is theirs.
 */
const projectedModules = (model: ProjectModel, readModel: ReadModelModel, path: string) => {
  const sources = new Set<string>();
  for (const projection of readModel.projections) {
    const aggregate = model.aggregates.find((candidate) => candidate.name === projection.aggregate);
    if (aggregate === undefined) continue;
    const events = aggregate.events.filter((candidate) =>
      projection.triggerKeys.includes(candidate.key),
    );
    const all = eventsTypeName(aggregate.name);
    if (events.length === 0) sources.add(`${all}[keyof ${all}]`);
    for (const event of events) sources.add(typeofImport(path, event.path));
  }
  return [...sources];
};

// Whether a projection of the read model is handed `PersonalDataForgotten`, by what its `on` names
// as the generator read it, or else by its file's name.
const handlesForgetting = (readModel: ReadModelModel): boolean =>
  readModel.projections.some(
    (projection) =>
      projection.aggregate === BOUNDA_AGGREGATE &&
      projection.triggerKeys.includes(FORGOTTEN_EVENT_KEY),
  );

/**
 * A type that fails to compile while the read model marks more than one field with `.person()`,
 * marks fields with `.personal()` and none with `.person()`, or projects an event with personal
 * fields or marks fields with `.personal()` and has no projection of `PersonalDataForgotten`.
 */
const emitForgetting = (model: ProjectModel, readModel: ReadModelModel, path: string): string => {
  const modules = projectedModules(model, readModel, path);
  const handles = handlesForgetting(readModel);
  return [
    `export type ${forgettingTypeName(readModel.name)} = ${EXPECT_TYPE_NAME}<`,
    "  core.ForgetsPersonalData<",
    `    "${readModel.name}",`,
    ...(modules.length === 0
      ? ["    never,"]
      : modules.length === 1
        ? [`    ${modules[0]},`]
        : modules.map(
            (module, index) => `    | ${module}${index === modules.length - 1 ? "," : ""}`,
          )),
    `    ${handles},`,
    `    ${typeofImport(path, readModel.view.path)}`,
    "  >",
    ">;",
  ].join("\n");
};

const contract = (name: string, members: readonly (readonly [string, string])[]): string =>
  [
    `export declare namespace ${name} {`,
    ...members.map(([member, type]) => `  type ${member} = ${type};`),
    "}",
  ].join("\n");

/**
 * The categories `bounda.personal-data.ts` declares in use and those it retired, `never` without
 * it, the laws it names, the GDPR alone without it, and a type that fails to compile while it
 * declares `default` or a category that is not one.
 */
const emitPersonalData = (model: ProjectModel, path: string): string =>
  model.personalData === undefined
    ? [
        `export type ${PERSONAL_CATEGORY_TYPE_NAME} = never;`,
        `export type ${RETIRED_PERSONAL_CATEGORY_TYPE_NAME} = never;`,
        `export type ${DECLARED_LAWS_TYPE_NAME} = ["gdpr"];`,
      ].join("\n")
    : [
        `export type ${PERSONAL_CATEGORY_TYPE_NAME} = core.PersonalCategoriesOf<${typeofImport(path, model.personalData.path)}>;`,
        `export type ${RETIRED_PERSONAL_CATEGORY_TYPE_NAME} = core.RetiredPersonalCategoriesOf<${typeofImport(path, model.personalData.path)}>;`,
        `export type ${DECLARED_LAWS_TYPE_NAME} = core.PersonalDataLawsOf<${typeofImport(path, model.personalData.path)}>;`,
        `export type ${PERSONAL_DATA_CHECK_TYPE_NAME} = ${EXPECT_TYPE_NAME}<core.DeclaresPersonalData<${typeofImport(path, model.personalData.path)}>>;`,
      ].join("\n");

/**
 * The read models handed `PersonalDataForgotten`, `never` without one, which the registry's types
 * cannot tell from an `on` typed as any string: registered, they decide whether the app declares
 * personal data.
 */
const emitForgettingReadModels = (model: ProjectModel): string => {
  const names = model.readModels.filter(handlesForgetting).map(({ name }) => `"${name}"`);
  return `export type ${FORGETTING_READ_MODEL_TYPE_NAME} = ${names.length === 0 ? "never" : names.join(" | ")};`;
};

// The contracts the files at the project root import, for those the project has.
const emitRootContracts = (model: ProjectModel, path: string): readonly string[] => [
  ...(model.personalData === undefined
    ? []
    : [
        contract(PERSONAL_DATA_CONTRACT_NAME, [
          ["Laws", "core.PersonalDataLaws"],
          [
            "Categories",
            `core.PersonalDataCategoriesOf<${typeofImport(path, model.personalData.path)}>`,
          ],
          [
            "AutomatedDecisions",
            `core.AutomatedDecisionsOf<${typeofImport(path, model.personalData.path)}>`,
          ],
        ]),
      ]),
  ...(model.audit === undefined
    ? []
    : [
        contract(AUDIT_CONTRACT_NAME, [
          ["OnPersonalDataAccess", "core.OnPersonalDataAccess"],
          ["OnHostRejection", "core.OnHostRejection"],
        ]),
      ]),
];

const emitMap = (
  name: string,
  wrapper: string,
  entries: readonly (readonly [string, string])[],
): string =>
  entries.length === 0
    ? `export type ${name} = core.${wrapper}<Record<never, never>>;`
    : [
        `export type ${name} = core.${wrapper}<{`,
        ...entries.map(([key, source]) => `  readonly ${key}: ${source};`),
        "}>;",
      ].join("\n");

/**
 * Renders `.bounda/types.ts`: each aggregate's `State`, `Events` and `Ports`, the app's
 * `Events`, the types of the `ports` of the configuration and of `createTestApp`, each
 * read model's `Row` and `Ports`, the `Commands` and `Queries` facade types, and the contracts the
 * files at the project root import. Modules are referenced only through `import(...)` types, and the
 * registry only through `register.d.ts`, which brings the registration to whoever imports this file.
 */
export const emitTypes: EmitTypesFunction = ({ model, path, inferredStates = {} }) => {
  const sections: string[] = [
    // A tsconfig's `include` skips `.bounda`, and every module's `+types` leads here.
    '/// <reference path="./register.d.ts" />\nimport type * as core from "@bounda-dev/core";',
  ];
  for (const aggregate of model.aggregates) {
    sections.push(
      [
        emitState(aggregate, path, inferredStates[aggregate.name]),
        emitEvents(aggregate, path),
        emitPorts(aggregate, path),
        emitAggregateClassification(aggregate, path),
        ...emitRecipients(aggregate, path),
        ...emitPortReturns(aggregate, path),
      ].join("\n"),
    );
  }
  sections.push(
    model.aggregates.length === 0
      ? `export type ${EVENTS_TYPE_NAME} = Record<never, never>;`
      : [
          `export type ${EVENTS_TYPE_NAME} = {`,
          ...model.aggregates.map(
            (aggregate) => `  readonly ${aggregate.name}: ${eventsTypeName(aggregate.name)};`,
          ),
          "};",
        ].join("\n"),
  );
  sections.push(emitPortsConfig(model));
  sections.push(emitTestPorts(model));
  const commandModules = model.aggregates.flatMap((aggregate) =>
    aggregate.commands.map((command) => [command.key, typeofImport(path, command.path)] as const),
  );
  sections.push(emitMap(COMMANDS_TYPE_NAME, "CommandsFacadeOf", commandModules));
  sections.push(emitMap(REACTION_COMMANDS_TYPE_NAME, "ReactionCommandsFacadeOf", commandModules));
  if (
    model.aggregates.length > 0 ||
    model.readModels.length > 0 ||
    model.personalData !== undefined
  ) {
    sections.push(`type ${EXPECT_TYPE_NAME}<Check extends true> = Check;`);
  }
  sections.push(emitPersonalData(model, path));
  sections.push(...emitRootContracts(model, path));
  sections.push(emitForgettingReadModels(model));
  for (const readModel of model.readModels) {
    sections.push(
      [
        `export type ${rowTypeName(readModel.name)} = core.RowOf<${typeofImport(path, readModel.view.path)}>;`,
        `export type ${fieldTypesTypeName(readModel.name)} = core.FieldTypesOf<${typeofImport(path, readModel.view.path)}>;`,
        emitPorts(readModel, path),
        emitForgetting(model, readModel, path),
        `export type ${classificationTypeName(readModel.name)} = ${EXPECT_TYPE_NAME}<core.ClassifiesColumns<"${readModel.name}", ${typeofImport(path, readModel.view.path)}>>;`,
        ...emitRecipients(readModel, path),
        ...emitPortReturns(readModel, path),
      ].join("\n"),
    );
  }
  sections.push(
    emitMap(
      QUERIES_TYPE_NAME,
      "QueriesFacadeOf",
      model.readModels.flatMap((readModel) =>
        readModel.queries.map((query) => [query.key, typeofImport(path, query.path)] as const),
      ),
    ),
  );
  return { path, content: `${sections.join("\n\n")}\n` };
};
