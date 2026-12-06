import type { FieldTypes, FieldTypesOfRow, ReadClient, Table } from "../adapter/storage/table.ts";
import type { EventLineage } from "./lineage.ts";
import { capitalize } from "./naming.ts";

export interface ProjectionModule {
  readonly project: (args: never) => unknown;
  readonly on?: string | readonly string[];
}

/**
 * Arguments of `project`: the event, the typed table of the read model and its client, whose
 * `raw` is the storage adapter's handle on the projection's transaction. `Types` is how the view
 * stores each field, which decides what the table filters it by.
 */
export interface ProjectionArgs<
  Event,
  Row,
  Raw = unknown,
  Types extends FieldTypes<Row> = FieldTypesOfRow<Row>,
> {
  readonly event: Event;
  readonly table: Table<Row, Types>;
  readonly client: ReadClient<Row, Raw, Types>;
}

export interface ProjectionTriggersFunction {
  (key: string, module: Pick<ProjectionModule, "on">): readonly string[];
}

/**
 * The event types a projection reacts to: its `on`, or the event its file names.
 */
export const projectionTriggers: ProjectionTriggersFunction = (key, module) =>
  module.on === undefined
    ? [capitalize(key)]
    : typeof module.on === "string"
      ? [module.on]
      : module.on;

export interface ProjectedTypesFunction {
  (
    key: string,
    module: Pick<ProjectionModule, "on">,
    lineage: ReadonlyMap<string, Pick<EventLineage, "type">>,
  ): readonly string[];
}

/**
 * The event types a projection is handed: its `on`, or the current name of the event its file
 * names, which may be one of its former names.
 */
export const projectedTypes: ProjectedTypesFunction = (key, module, lineage) =>
  projectionTriggers(key, module).map((type) =>
    module.on === undefined ? (lineage.get(type)?.type ?? type) : type,
  );
