/**
 * Identity and version the runtime adds to the state a command handler sees.
 */
export interface AggregateMeta {
  readonly id: string;
  readonly version: number;
}

/**
 * The shape of an aggregate's `state.ts`: its `initialState`, without which the generator infers
 * the state from the events' folds, the payload field that identifies the aggregate, `<aggregate>Id`
 * when it exports none, and the names it had before.
 */
export interface StateModule<State extends object = object> {
  readonly initialState?: State;
  readonly aggregateId?: string;
  /**
   * The names the aggregate's folder had before, oldest first, as camelCase keys: its streams stay
   * stored under the first, and read under its name now. With it, `aggregateId` is required, since
   * the default field follows the name.
   */
  readonly formerly?: readonly string[];
}

/**
 * The `state.ts` of an aggregate the app retired, the only module its folder keeps: its streams
 * stay in the store, read as stored, and nothing commands, folds, projects or reacts to them.
 */
export interface RetiredStateModule {
  readonly retired: true;
  /**
   * The names the aggregate had before it was retired, oldest first, as `StateModule` lists them.
   */
  readonly formerly?: readonly string[];
}

/**
 * The state type declared by a state module.
 */
export type StateOf<Module> = Module extends { readonly initialState: infer State extends object }
  ? State
  : never;

/**
 * The state a command handler receives: the aggregate state plus identity and version.
 */
export type HandlerState<State extends object> = Readonly<State> & AggregateMeta;

/**
 * The state of an aggregate whose shape the generator could not determine: no `state.ts` and no
 * inference result. Every field is unknown; add a `state.ts` with `initialState` to fix it.
 */
export type UnknownState = Record<string, unknown>;

/**
 * The state of an aggregate that does not exist yet, when one of its events opens it with
 * `begin`: every field of the created state, `undefined`. A command handler tells the two apart
 * by any field `begin` always sets, so `state.status === undefined` means "not created".
 */
export type NotCreated<State extends object> = { readonly [Key in keyof State]?: undefined };
