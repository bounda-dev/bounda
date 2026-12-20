import type { StoredEvent } from "../../contracts/event.ts";
import { everyAggregate } from "../aggregate/build-aggregates.ts";
import type { AggregateRuntime, AggregatesRuntime, CommandOf } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";

// A field the code marks personal: the category its values are sealed in, and how an operator
// reads it, `customer.CustomerRegistered.email`.
export interface DeclaredField {
  readonly name: string;
  readonly category: string;
}

const ofEvent = (aggregate: AggregateRuntime, type: string): string =>
  `event:${aggregate.identity}.${aggregate.lineage.get(type)?.identity ?? type}`;

const ofProcess = ({ identity }: { readonly identity: string }): string => `process:${identity}`;

// What the ids of every command's fields start with.
export const COMMAND_FIELDS = "command:";

// The position a stored command is judged by, as it has none: that of the first event, so a walk
// that ended brought it on.
export const STORED_AT = 1;

export interface CommandOwnerFunction {
  (of: CommandOf): string;
}

// What the ids of a command's fields start with, before `:<field>`.
export const commandOwner: CommandOwnerFunction = ({ aggregate, command }) =>
  `${COMMAND_FIELDS}${aggregate.identity}.${command.identity}`;

export interface EventOwnerArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly processes: Pick<ProcessesRuntime, "byName">;
}

export interface EventOwnerFunction {
  (args: EventOwnerArgs, event: Pick<StoredEvent, "aggregateType" | "type">): string | null;
}

// What the ids of an event's fields start with, those of its process's state for a lifecycle event;
// `null` for one this code does not declare.
export const eventOwner: EventOwnerFunction = ({ aggregates, processes }, event) => {
  const name = processOfStream(event.aggregateType);
  if (name !== null) {
    const process = processes.byName[name];
    return process === undefined ? null : ofProcess(process);
  }
  const aggregate = aggregates.byName[event.aggregateType];
  return aggregate === undefined ? null : ofEvent(aggregate, event.type);
};

export interface DeclaredFieldsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "all">;
}

export interface DeclaredFieldsFunction {
  (args: DeclaredFieldsArgs): ReadonlyMap<string, DeclaredField>;
}

// Every field the code marks personal, by an id no rename of the event, command, aggregate or
// process changes, as the marks' fingerprint names them. A retired type has no marks of today.
export const declaredFields: DeclaredFieldsFunction = ({ aggregates, processes }) => {
  const fields = new Map<string, DeclaredField>();
  const add = (id: string, name: string, marks: PersonalMarks | null): void => {
    for (const field of marks?.fields ?? []) {
      fields.set(`${id}:${field}`, {
        name: `${name}.${field}`,
        category: fieldCategory(marks as PersonalMarks, field),
      });
    }
  };
  for (const aggregate of everyAggregate(aggregates)) {
    for (const event of Object.values(aggregate.eventsByType)) {
      add(ofEvent(aggregate, event.type), `${aggregate.name}.${event.type}`, event.personal);
    }
    for (const command of Object.values(aggregate.commands)) {
      add(
        commandOwner({ aggregate, command }),
        `${aggregate.name}.${command.type}`,
        command.personal,
      );
    }
  }
  for (const process of processes.all) {
    add(ofProcess(process), process.name, process.personal);
  }
  return fields;
};
