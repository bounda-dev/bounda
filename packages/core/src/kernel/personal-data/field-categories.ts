import { everyAggregate } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";

/**
 * A field the code marks personal: the category its values are sealed in, and how an operator
 * reads it, `customer.CustomerRegistered.email`.
 */
export interface DeclaredField {
  readonly name: string;
  readonly category: string;
}

export interface DeclaredFieldsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "all">;
}

export interface DeclaredFieldsFunction {
  (args: DeclaredFieldsArgs): ReadonlyMap<string, DeclaredField>;
}

/**
 * Every field the events, commands and process states of the code mark personal, by an id that no
 * rename of the event, command, aggregate or process changes, as the marks' fingerprint names
 * them. A retired type has no marks of today, and is left out.
 */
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
      const identity = aggregate.lineage.get(event.type)?.identity ?? event.type;
      add(
        `event:${aggregate.identity}.${identity}`,
        `${aggregate.name}.${event.type}`,
        event.personal,
      );
    }
    for (const command of Object.values(aggregate.commands)) {
      add(
        `command:${aggregate.identity}.${command.identity}`,
        `${aggregate.name}.${command.type}`,
        command.personal,
      );
    }
  }
  for (const process of processes.all) {
    add(`process:${process.identity}`, process.name, process.personal);
  }
  return fields;
};
