import { basename, dirname, join } from "node:path";
import { BOUNDA_AGGREGATE, BOUNDA_EVENTS } from "@bounda-dev/core";
import type { AggregateModel, ProjectModel, ReadModelModel } from "../model.ts";
import { type GeneratedFile, importPath } from "./paths.ts";
import {
  createdStateTypeName,
  eventsTypeName,
  fieldTypesTypeName,
  portsTypeName,
  rowTypeName,
  stateTypeName,
} from "./types.ts";

export interface EmitPlusTypesArgs {
  readonly model: ProjectModel;
  /**
   * Absolute path of `.bounda/types.ts`.
   */
  readonly typesPath: string;
}

export interface EmitPlusTypesFunction {
  (args: EmitPlusTypesArgs): readonly GeneratedFile[];
}

export interface PlusTypesPathFunction {
  (modulePath: string): string;
}

/**
 * Where the `+types` file of a module goes: `commands/pay-order.ts` → `commands/+types/pay-order.ts`.
 */
export const plusTypesPath: PlusTypesPathFunction = (modulePath) =>
  join(dirname(modulePath), "+types", basename(modulePath));

const TIMEOUT_DEADLINE = "timeout";

const generic = (name: string, args: readonly string[]): string =>
  `${name}<\n${args.map((arg) => `    ${arg}`).join(",\n")}\n  >`;

interface Template {
  readonly imports: {
    readonly generated: boolean;
    readonly module: string | null;
    readonly moduleAlias?: string;
  };
  readonly extraTypes?: readonly string[];
  readonly namespace: string;
  readonly members: readonly (readonly [string, string])[];
}

const render = (path: string, typesPath: string, template: Template): GeneratedFile => {
  const lines: string[] = [];
  lines.push('import type * as core from "@bounda-dev/core";');
  if (template.imports.generated) {
    lines.push(`import type * as generated from "${importPath({ from: path, to: typesPath })}";`);
  }
  lines.push("");
  if (template.imports.module !== null) {
    lines.push(
      `type ${template.imports.moduleAlias ?? "Module"} = typeof import("${importPath({ from: path, to: template.imports.module })}");`,
    );
  }
  for (const extra of template.extraTypes ?? []) lines.push(extra);
  if (template.imports.module !== null || (template.extraTypes?.length ?? 0) > 0) lines.push("");
  lines.push(`export declare namespace ${template.namespace} {`);
  for (const [member, type] of template.members) lines.push(`  type ${member} = ${type};`);
  lines.push("}", "");
  return { path, content: lines.join("\n") };
};

const eventFiles = (aggregate: AggregateModel, typesPath: string): GeneratedFile[] =>
  aggregate.events.map((event) => {
    // A module that only renames the event has no chain to check.
    const upcasts = event.upcasts?.chain === true ? event.upcasts : null;
    const typesFile = plusTypesPath(event.path);
    return render(typesFile, typesPath, {
      imports: { generated: true, module: event.path },
      extraTypes:
        upcasts === null
          ? []
          : [
              `type UpcastModule = typeof import("${importPath({ from: typesFile, to: upcasts.path })}");`,
            ],
      namespace: "Event",
      members: [
        ["PayloadArgs", "core.EventPayloadArgs"],
        [
          "BeginArgs",
          generic("core.EventBeginArgs", [`"${event.typeName}"`, "core.PayloadOf<Module>"]),
        ],
        [
          "EvolveArgs",
          generic("core.EventEvolveArgs", [
            `generated.${createdStateTypeName(aggregate.name)}`,
            `"${event.typeName}"`,
            "core.PayloadOf<Module>",
          ]),
        ],
        ["Upcasts", "core.Upcasts<core.PayloadOf<Module>>"],
        ...(upcasts === null
          ? []
          : ([
              ["UpcastsCheck", "core.UpcastsCheck<core.PayloadOf<Module>, UpcastModule>"],
            ] as const)),
      ],
    });
  });

const portsType = (owner: AggregateModel | ReadModelModel): string =>
  `generated.${portsTypeName(owner.name)}`;

// A command's upcasts end at its payload as the caller gives it, which is what a scheduled command
// stores.
const commandFiles = (aggregate: AggregateModel, typesPath: string): GeneratedFile[] =>
  aggregate.commands.map((command) => {
    // A module that only renames the command has no chain to check.
    const upcasts = command.upcasts?.chain === true ? command.upcasts : null;
    const typesFile = plusTypesPath(command.path);
    return render(typesFile, typesPath, {
      imports: { generated: true, module: command.path },
      extraTypes:
        upcasts === null
          ? []
          : [
              `type UpcastModule = typeof import("${importPath({ from: typesFile, to: upcasts.path })}");`,
            ],
      namespace: "Command",
      members: [
        ["PayloadArgs", "core.CommandPayloadArgs"],
        [
          "RejectionsArgs",
          generic("core.CommandRejectionsArgs", [
            `"${command.typeName}"`,
            "core.PayloadOf<Module>",
            `generated.${stateTypeName(aggregate.name)}`,
          ]),
        ],
        [
          "HandlerArgs",
          generic("core.CommandHandlerArgs", [
            `"${command.typeName}"`,
            "core.PayloadOf<Module>",
            `generated.${stateTypeName(aggregate.name)}`,
            `generated.${eventsTypeName(aggregate.name)}`,
            portsType(aggregate),
            "core.RejectionCodeOf<Module>",
          ]),
        ],
        ["Upcasts", "core.CommandUpcasts<core.PayloadInputOf<Module>>"],
        ...(upcasts === null
          ? []
          : ([
              [
                "UpcastsCheck",
                "core.CommandUpcastsCheck<core.PayloadInputOf<Module>, UpcastModule>",
              ],
            ] as const)),
      ],
    });
  });

const storedEvent = (aggregate: AggregateModel, eventKey: string): string =>
  `core.StoredEventOf<generated.${eventsTypeName(aggregate.name)}, "${eventKey}">`;

const anyEvent = (aggregate: AggregateModel): string =>
  `core.StoredEventOf<generated.${eventsTypeName(aggregate.name)}, keyof generated.${eventsTypeName(aggregate.name)}>`;

// Core declares each of the runtime's events as `<Type>Event`; discovery only lets known keys
// through, so none here is a policy that names no event and gets them all.
const boundaEventOf = (eventKeys: readonly string[]): string => {
  const types = eventKeys.map((key) => BOUNDA_EVENTS[key] as string);
  return (types.length === 0 ? Object.values(BOUNDA_EVENTS) : types)
    .map((typeName) => `core.${typeName}Event`)
    .join(" | ");
};

// The events a reaction is handed, one member each, so its `type` tells their payloads apart;
// every event of the aggregate for one that names none, which boot refuses.
const eventOf = (
  model: ProjectModel,
  aggregateName: string,
  eventKeys: readonly string[],
): string => {
  if (aggregateName === BOUNDA_AGGREGATE) return boundaEventOf(eventKeys);
  // Discovery only lets an aggregate of the model through.
  const aggregate = model.aggregates.find(
    (candidate) => candidate.name === aggregateName,
  ) as AggregateModel;
  return eventKeys.length === 0
    ? anyEvent(aggregate)
    : eventKeys.map((key) => storedEvent(aggregate, key)).join(" | ");
};

const policyFiles = (
  model: ProjectModel,
  aggregate: AggregateModel,
  typesPath: string,
): GeneratedFile[] =>
  aggregate.policies.map((policy) =>
    render(plusTypesPath(policy.path), typesPath, {
      imports: { generated: true, module: null },
      namespace: "Policy",
      members: [
        [
          "HandlerArgs",
          generic("core.PolicyHandlerArgs", [
            eventOf(model, policy.source ?? aggregate.name, policy.triggerKeys),
            "generated.ReactionCommands",
            portsType(aggregate),
          ]),
        ],
      ],
    }),
  );

const handlerModuleType = (path: string): string =>
  `type HandlerModule = typeof import("${importPath({ from: plusTypesPath(path), to: path })}");`;

const deadlineField = (field: string): string =>
  `core.ProcessDeadlineField<ProcessModule, ${JSON.stringify(field)}>`;

const returnCheck = (field: string | null): readonly [string, string] => [
  "ReturnCheck",
  field === null
    ? "core.ProcessHandlerReturnCheck<core.ProcessStateOf<ProcessModule>, HandlerModule>"
    : generic("core.ProcessHandlerReturnCheck", [
        "core.ProcessStateOf<ProcessModule>",
        "HandlerModule",
        deadlineField(field),
      ]),
];

const processFiles = (
  model: ProjectModel,
  aggregate: AggregateModel,
  typesPath: string,
): GeneratedFile[] =>
  aggregate.processes.flatMap((process) => {
    const indexTypes = plusTypesPath(process.path);
    const { stateUpcasts } = process;
    const files = [
      render(indexTypes, typesPath, {
        imports: { generated: true, module: process.path },
        extraTypes:
          stateUpcasts === null
            ? []
            : [
                `type StateUpcastModule = typeof import("${importPath({ from: indexTypes, to: stateUpcasts.path })}");`,
              ],
        namespace: "Process",
        members: [
          ["ConfigArgs", "core.ProcessConfigArgs<generated.Events>"],
          ["StateArgs", "core.ProcessStateArgs"],
          ["CorrelateArgs", "core.ProcessCorrelateArgs<generated.Events>"],
          ["StateUpcasts", "core.Upcasts<core.ProcessStateInputOf<Module>>"],
          ["RenamedDeadlines", "core.ProcessRenamedDeadlines<Module>"],
          ...(stateUpcasts === null
            ? []
            : ([
                [
                  "StateUpcastsCheck",
                  generic("core.StateUpcastsCheck", [
                    "core.ProcessStateInputOf<Module>",
                    "StateUpcastModule",
                    "core.ProcessDeadlineFields<Module>",
                  ]),
                ],
              ] as const)),
        ],
      }),
      ...process.handlers.map((handler) =>
        render(plusTypesPath(handler.path), typesPath, {
          imports: { generated: true, module: process.path, moduleAlias: "ProcessModule" },
          extraTypes: [handlerModuleType(handler.path)],
          namespace: "Process",
          members: [
            returnCheck(null),
            [
              "HandlerArgs",
              generic("core.ProcessHandlerArgs", [
                eventOf(model, handler.aggregate, [handler.triggerKey]),
                "core.ProcessStateOf<ProcessModule>",
                "generated.ReactionCommands",
                portsType(aggregate),
              ]),
            ],
          ],
        }),
      ),
    ];
    for (const deadline of process.deadlines) {
      files.push(
        render(plusTypesPath(deadline.path), typesPath, {
          imports: { generated: true, module: process.path, moduleAlias: "ProcessModule" },
          extraTypes: [handlerModuleType(deadline.path)],
          namespace: "Process",
          members: [
            returnCheck(deadline.field === TIMEOUT_DEADLINE ? null : deadline.field),
            [
              "DeadlineArgs",
              generic("core.ProcessDeadlineArgs", [
                "core.ProcessStateOf<ProcessModule>",
                deadline.field === TIMEOUT_DEADLINE ? "never" : deadlineField(deadline.field),
                "generated.ReactionCommands",
                portsType(aggregate),
              ]),
            ],
          ],
        }),
      );
    }
    return files;
  });

const readModelFiles = (
  model: ProjectModel,
  readModel: ReadModelModel,
  typesPath: string,
): GeneratedFile[] => {
  const row = `generated.${rowTypeName(readModel.name)}`;
  const fieldTypes = `generated.${fieldTypesTypeName(readModel.name)}`;
  return [
    render(plusTypesPath(readModel.view.path), typesPath, {
      imports: { generated: false, module: null },
      namespace: "View",
      members: [["FieldsArgs", "core.FieldsArgs"]],
    }),
    ...readModel.projections.map((projection) => {
      const event = eventOf(model, projection.aggregate, projection.triggerKeys);
      return render(plusTypesPath(projection.path), typesPath, {
        imports: { generated: true, module: null },
        namespace: "Projection",
        members: [["Args", generic("core.ProjectionArgs", [event, row, "unknown", fieldTypes])]],
      });
    }),
    ...readModel.queries.map((query) =>
      render(plusTypesPath(query.path), typesPath, {
        imports: { generated: true, module: query.path },
        extraTypes: [`type Row = ${row};`, `type FieldTypes = ${fieldTypes};`],
        namespace: "Query",
        members: [
          ["PayloadArgs", "core.PayloadArgs"],
          [
            "RepositoryArgs",
            generic("core.QueryRepositoryArgs", [
              "core.PayloadOf<Module>",
              "Row",
              "unknown",
              "FieldTypes",
            ]),
          ],
          [
            "HandlerArgs",
            generic("core.QueryHandlerArgs", [
              `"${query.typeName}"`,
              "core.PayloadOf<Module>",
              "core.RepositoryDataOf<Module>",
              "Row",
              "generated.Queries",
              portsType(readModel),
              "FieldTypes",
            ]),
          ],
        ],
      }),
    ),
  ];
};

const RECIPIENT_ARGS: readonly (readonly [string, string])[] = [
  ["OnPersonalDataForgottenArgs", "core.RecipientForgottenArgs"],
  ["OnProcessingRestrictedArgs", "core.RecipientRestrictedArgs"],
  ["OnProcessingRestrictionLiftAnnouncedArgs", "core.RecipientLiftAnnouncedArgs"],
  ["OnProcessingRestrictionLiftedArgs", "core.RecipientLiftedArgs"],
  ["OnPersonalDataRedactedArgs", "core.RecipientRedactedArgs"],
  ["OnTenantForgottenArgs", "core.RecipientTenantForgottenArgs"],
];

// Every port module: what its calls return of whom, and, for one that sends personal data, what it
// sends, what each handler receives, the port itself under its name, and who receives it, which its
// implementations declare.
const portFiles = (owner: AggregateModel | ReadModelModel, typesPath: string): GeneratedFile[] =>
  owner.ports.map((port) =>
    render(plusTypesPath(port.path), typesPath, {
      imports: { generated: true, module: null },
      extraTypes: port.sends
        ? [`type Ports = { readonly ${port.key}: ${portsType(owner)}["${port.key}"] };`]
        : [],
      namespace: "Port",
      members: [
        ["ReturnsPersonalData", `core.ReturnsPersonalData<${portsType(owner)}["${port.key}"]>`],
        ...(port.sends
          ? [
              ["SendsPersonalData", "core.SendsPersonalData"] as const,
              ["Recipient", "core.AppRecipientDeclaration"] as const,
              ...RECIPIENT_ARGS.map(([name, type]) => [name, `${type}<Ports>`] as const),
            ]
          : []),
      ],
    }),
  );

/**
 * One `+types/<name>.ts` next to every module under the app directory, instantiating the generic
 * argument types of core with the maps from `.bounda/types.ts`. The same template always renders
 * the same way: these files are canonical output, not subject to the project's formatter.
 */
export const emitPlusTypes: EmitPlusTypesFunction = ({ model, typesPath }) => [
  ...model.aggregates.flatMap((aggregate) => [
    ...eventFiles(aggregate, typesPath),
    ...commandFiles(aggregate, typesPath),
    ...policyFiles(model, aggregate, typesPath),
    ...processFiles(model, aggregate, typesPath),
    ...portFiles(aggregate, typesPath),
  ]),
  ...model.readModels.flatMap((readModel) => [
    ...readModelFiles(model, readModel, typesPath),
    ...portFiles(readModel, typesPath),
  ]),
];
