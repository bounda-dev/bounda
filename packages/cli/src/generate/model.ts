export interface ModuleRef {
  readonly path: string;
  // Relative to the project root, with forward slashes.
  readonly relativePath: string;
}

// An event's `<event>.upcast.ts`.
export interface UpcastModel extends ModuleRef {
  // Whether it exports `upcasts`: one that only renames its event, or takes other types in,
  // exports `formerly` or `merged` alone.
  readonly chain: boolean;
  // The types the event was stored under before, oldest first; empty without `formerly`, since an
  // empty one is refused.
  readonly formerly: readonly string[];
  // The types merged into the event; empty without `merged`, as `formerly`.
  readonly merged: readonly string[];
}

export interface EventModel extends ModuleRef {
  readonly key: string;
  readonly typeName: string;
  readonly upcasts: UpcastModel | null;
}

// A module at the aggregate's root that exports only `retired`: its events stay in the store, read
// as stored, but nothing folds, projects or reacts to them.
export interface RetiredEventModel extends ModuleRef {
  readonly key: string;
  readonly typeName: string;
  // Only ever `formerly` and `merged`: the names its events had before it was retired.
  readonly upcasts: UpcastModel | null;
}

export interface ImplementationModel extends ModuleRef {
  // The file name as the configuration names it: `in-memory`.
  readonly name: string;
}

export interface PortModel extends ModuleRef {
  // Also the name every handler receives the port as.
  readonly key: string;
  // The interface the port's module exports.
  readonly typeName: string;
  // Never empty.
  readonly implementations: readonly ImplementationModel[];
  // Whether its module exports `sendsPersonalData`: the module exports then the handlers that tell
  // its recipient of a forgetting, a restriction or a redaction, and each implementation `recipient`.
  readonly sends: boolean;
  // Whether its module exports `returnsPersonalData`: whose personal data its calls return.
  readonly returns: boolean;
}

// A command's `commands/<command>.upcast.ts`.
export interface CommandUpcastModel extends ModuleRef {
  // Whether it exports `upcasts`: one that only renames its command exports `formerly` alone.
  readonly chain: boolean;
  // The types the command was stored under before, oldest first; empty without `formerly`, since an
  // empty one is refused.
  readonly formerly: readonly string[];
}

export interface CommandModel extends ModuleRef {
  readonly key: string;
  readonly typeName: string;
  readonly upcasts: CommandUpcastModel | null;
}

export interface PolicyModel extends ModuleRef {
  readonly key: string;
  // Its `on` as written, `null` for one that exports none.
  readonly on: string | readonly string[] | null;
  // The events of the source aggregate it reacts to, by current key: those its `on` names, or the
  // one its file name ends with after `-on-`, a former name standing for the event it became;
  // empty when no event matches, which boot refuses.
  readonly triggerKeys: readonly string[];
  // The aggregate of `policies/<aggregate>/`, whose key then prefixes the policy's; `null` for the
  // owner's own events.
  readonly source: string | null;
  // With `source`, its key within that folder, which the registry carries for what keys its runs.
  readonly localKey?: string;
}

export interface ProcessHandlerModel extends ModuleRef {
  // The process's own aggregate for `on-<event>.ts`, the folder's for `<aggregate>/on-<event>.ts`.
  readonly aggregate: string;
  // As the file names it, which may be a former name of the event.
  readonly eventKey: string;
  // The event it handles, by current key.
  readonly triggerKey: string;
}

export interface ProcessDeadlineModel extends ModuleRef {
  // The state field from `at-<field>.ts`, camelCase.
  readonly field: string;
}

export interface ProcessModel extends ModuleRef {
  readonly key: string;
  readonly typeName: string;
  readonly directory: string;
  readonly handlers: readonly ProcessHandlerModel[];
  readonly deadlines: readonly ProcessDeadlineModel[];
  // Its `state.upcast.ts`: the schema history of its state.
  readonly stateUpcasts: ModuleRef | null;
  // The keys the process had before, oldest first; empty without `formerly`, since an empty one is
  // refused.
  readonly formerly: readonly string[];
}

// A process whose folder holds only an index.ts exporting `retired`: its instances stay in the
// store, read as stored, but nothing runs it.
export interface RetiredProcessModel extends ModuleRef {
  readonly key: string;
  readonly directory: string;
  // As a current process's.
  readonly formerly: readonly string[];
}

// An aggregate's `state.ts`.
export interface StateModel extends ModuleRef {
  // Whether it exports `initialState`; without it the state is inferred, as for an aggregate with
  // no state.ts.
  readonly initialState: boolean;
  // The names the aggregate had before, oldest first; empty without `formerly`, since an empty one
  // is refused.
  readonly formerly: readonly string[];
}

// An aggregate whose folder holds only a state.ts exporting `retired`: its events stay in the
// store, read as stored, but nothing folds, projects or reacts to them.
export interface RetiredAggregateModel {
  readonly name: string;
  readonly directory: string;
  readonly state: ModuleRef;
  // As a current aggregate's.
  readonly formerly: readonly string[];
}

export interface AggregateModel {
  readonly name: string;
  readonly directory: string;
  readonly state: StateModel | null;
  readonly events: readonly EventModel[];
  readonly retired: readonly RetiredEventModel[];
  readonly ports: readonly PortModel[];
  readonly commands: readonly CommandModel[];
  readonly policies: readonly PolicyModel[];
  readonly processes: readonly ProcessModel[];
  readonly retiredProcesses: readonly RetiredProcessModel[];
}

export interface ProjectionModel extends ModuleRef {
  readonly aggregate: string;
  // As the file names it, which may be a former name of the event.
  readonly eventKey: string;
  // Its `on` as written, `null` for one that exports none.
  readonly on: string | readonly string[] | null;
  // The events it is handed, by current key: those its `on` names, or the one its file names;
  // empty when no event matches, which boot refuses.
  readonly triggerKeys: readonly string[];
}

export interface QueryModel extends ModuleRef {
  readonly key: string;
  readonly typeName: string;
}

export interface ReadModelModel {
  readonly name: string;
  readonly directory: string;
  readonly view: ModuleRef;
  // Only the read model's query handlers receive them.
  readonly ports: readonly PortModel[];
  readonly projections: readonly ProjectionModel[];
  readonly queries: readonly QueryModel[];
}

/**
 * Something the generator went on despite: a layout that is most likely a mistake without
 * breaking a convention, such as a module that looks like an event and is not one, or something
 * state inference could not do.
 */
export interface GenerateWarning {
  /**
   * The aggregate or read model, by key.
   */
  readonly module: string;
  readonly message: string;
}

export interface ProjectModel {
  readonly root: string;
  readonly appDir: string;
  readonly aggregates: readonly AggregateModel[];
  readonly retiredAggregates: readonly RetiredAggregateModel[];
  readonly readModels: readonly ReadModelModel[];
  // `bounda.audit.ts` at the project root, when the project has one.
  readonly audit?: ModuleRef;
  // `bounda.personal-data.ts` at the project root, when the project has one.
  readonly personalData?: ModuleRef;
}
