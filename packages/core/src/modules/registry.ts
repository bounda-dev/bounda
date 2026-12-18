import type {
  DispatchOptions,
  ReactionDispatchResult,
  ScheduledDispatch,
  StoredDispatch,
} from "../contracts/command.ts";
import type { DurationInput } from "../contracts/duration.ts";
import type { RetiredStateModule, StateModule } from "./aggregate.ts";
import type { AuditModule } from "./audit.ts";
import type { CommandEntry, CommandModule, RejectionCodeOf } from "./command.ts";
import type { EventModules, RetiredEventModule } from "./event.ts";
import type { Simplify, UnionToIntersection } from "./naming.ts";
import type { HasPayload, PayloadInputOf } from "./payload.ts";
import type { PersonalDataModule } from "./personal-data.ts";
import type { PolicyEntry } from "./policy.ts";
import type { PortModules } from "./port.ts";
import type { PortReturnsModule } from "./port-returns.ts";
import type { ProcessEntry, RetiredProcessModule } from "./process.ts";
import type { ProjectionModule } from "./projection.ts";
import type { QueryModule, QueryOptions, QueryResultOf } from "./query.ts";
import type { RecipientModule } from "./recipient.ts";
import type { UpcastsModule } from "./upcast.ts";
import type { ViewModule } from "./view.ts";

/**
 * What `bounda generate` read of a policy's or a projection's `on`: the string or the strings it
 * declares, `null` for a module that exports none.
 */
export interface OnLiteral {
  readonly on: string | readonly string[] | null;
}

/**
 * What `bounda generate` read of an `<event>.upcast.ts` module's `formerly` and `merged`, `null`
 * for one it does not export.
 */
export interface LineageLiterals {
  readonly formerly: readonly string[] | null;
  readonly merged: readonly string[] | null;
}

/**
 * What `bounda generate` read of the `formerly` of an aggregate's `state.ts`, of a process's
 * `index.ts` or of a `commands/<command>.upcast.ts` module, `null` for one that exports none.
 */
export interface FormerlyLiteral {
  readonly formerly: readonly string[] | null;
}

export interface AggregateLiterals {
  readonly state?: FormerlyLiteral;
  readonly upcasts?: Readonly<Record<string, LineageLiterals>>;
  // Keyed like `commands`; only commands with an upcast module have one.
  readonly commands?: Readonly<Record<string, FormerlyLiteral>>;
  readonly policies?: Readonly<Record<string, OnLiteral>>;
  // Keyed like `processes` or `retiredProcesses`.
  readonly processes?: Readonly<Record<string, FormerlyLiteral>>;
}

export interface ReadModelLiterals {
  // Keyed like `projections`.
  readonly projections?: Readonly<Record<string, Readonly<Record<string, OnLiteral>>>>;
}

export interface AggregateEntry {
  readonly state?: StateModule;
  /**
   * Written by the generator: a digest of the modules that shape the state and of the type it
   * inferred, which a snapshot of the state is valid for. An aggregate configured with
   * `snapshot` needs it.
   */
  readonly stateFingerprint?: string;
  readonly events: EventModules;
  // Keyed like `events` or `retired`; only events whose payload changed shape, that were renamed
  // or that took other types in have one, and a retired event's holds only `formerly` and
  // `merged`.
  readonly upcasts?: Readonly<Record<string, UpcastsModule>>;
  /**
   * The event types the aggregate retired, keyed like `events`: each module exports
   * `retired = true` and nothing else. Their events stay in the store and are read as stored,
   * but nothing folds, projects or reacts to them.
   */
  readonly retired?: Readonly<Record<string, RetiredEventModule>>;
  readonly ports?: PortModules;
  /**
   * The modules of the ports that export `sendsPersonalData`, by port.
   */
  readonly recipients?: Readonly<Record<string, RecipientModule>>;
  /**
   * The modules of the ports that export `returnsPersonalData`, by port.
   */
  readonly returns?: Readonly<Record<string, PortReturnsModule>>;
  readonly commands: Readonly<Record<string, CommandEntry>>;
  readonly policies: Readonly<Record<string, PolicyEntry>>;
  readonly processes: Readonly<Record<string, ProcessEntry>>;
  /**
   * The processes the aggregate retired, by key: each folder keeps only an `index.ts` exporting
   * `retired = true`, and `formerly` when it had other names.
   */
  readonly retiredProcesses?: Readonly<Record<string, RetiredProcessModule>>;
  /**
   * Written by the generator on every entry: what it read of the `formerly` of `state.ts`, of each
   * process's `index.ts` and of each command's upcast module, of each event's upcast module's
   * `formerly` and `merged` and of each policy's `on`, keyed like `processes`, `commands`,
   * `upcasts` and `policies`. The app refuses to start, with `ConfigurationError`, while a module
   * exports anything else: one changed since the generator ran, or that declares one of them in a
   * form it did not read as the module runs, and builds from what it compared whatever the modules
   * hold later. Every start, `createApp` and `createTestApp` included, refuses a registry with an
   * entry that lacks it, as `checkGeneratedRegistry` does; a module it leaves out is not compared,
   * so one built by hand gives each entry `literals: {}`.
   */
  readonly literals: AggregateLiterals;
}

/**
 * An aggregate the app retired: its folder keeps only a `state.ts` exporting `retired = true`, and
 * `formerly` when it had other names.
 */
export interface RetiredAggregateEntry {
  readonly state: RetiredStateModule;
  /**
   * Written by the generator, as an aggregate's are: what it read of `formerly`.
   */
  readonly literals: Pick<AggregateLiterals, "state">;
}

export interface ReadModelEntry {
  readonly view: ViewModule;
  readonly ports?: PortModules;
  readonly recipients?: Readonly<Record<string, RecipientModule>>;
  readonly returns?: Readonly<Record<string, PortReturnsModule>>;
  // By the aggregate whose events they project, then by event: `projections.order.orderPlaced`.
  readonly projections: Readonly<Record<string, Readonly<Record<string, ProjectionModule>>>>;
  readonly queries: Readonly<Record<string, QueryModule>>;
  /**
   * Written by the generator: what it read of each projection's `on`, keyed like `projections`,
   * held to what the modules export as an aggregate's `literals` are.
   */
  readonly literals: ReadModelLiterals;
}

/**
 * The registry the generator writes to `.bounda/registry.ts`: every module of the app, grouped by
 * folder, with what the generator read of the `on`, `formerly` and `merged` it typed the app by,
 * which the start holds the modules to. `createApp` takes it as the single description of the
 * domain.
 */
export interface Registry {
  readonly aggregates: Readonly<Record<string, AggregateEntry>>;
  /**
   * The aggregates the app retired, by name.
   */
  readonly retiredAggregates?: Readonly<Record<string, RetiredAggregateEntry>>;
  readonly readModels: Readonly<Record<string, ReadModelEntry>>;
  /**
   * `bounda.audit.ts`, when the project has one.
   */
  readonly audit?: AuditModule;
  /**
   * `bounda.personal-data.ts`, when the project has one.
   */
  readonly personalData?: PersonalDataModule;
}

// One overload per kind of call, so a result is typed by whether `options` carries `delay`. The
// one taking any `DispatchOptions` goes last: `ReturnType` and `Parameters` read the last overload.
interface PayloadInvoker<Payload, Now, Later> {
  (payload: Payload, options?: DispatchOptions & { readonly delay?: never }): Promise<Now>;
  (payload: Payload, options: DispatchOptions & { readonly delay: DurationInput }): Promise<Later>;
  (payload: Payload, options?: DispatchOptions): Promise<Now | Later>;
}

// The delayed overload takes the payload, even `undefined`: a required parameter cannot follow an
// optional one.
interface OptionalPayloadInvoker<Now, Later> {
  (payload?: unknown, options?: DispatchOptions & { readonly delay?: never }): Promise<Now>;
  (payload: unknown, options: DispatchOptions & { readonly delay: DurationInput }): Promise<Later>;
  (payload?: unknown, options?: DispatchOptions): Promise<Now | Later>;
}

interface PayloadlessInvoker<Now, Later> {
  (options?: DispatchOptions & { readonly delay?: never }): Promise<Now>;
  (options: DispatchOptions & { readonly delay: DurationInput }): Promise<Later>;
  (options?: DispatchOptions): Promise<Now | Later>;
}

type InvokerOf<Module, Now, Later> =
  HasPayload<Module> extends true
    ? PayloadInvoker<PayloadInputOf<Module>, Now, Later>
    : "payload" extends keyof Module
      ? OptionalPayloadInvoker<Now, Later>
      : PayloadlessInvoker<Now, Later>;

/**
 * The function `app.commands.<name>` exposes for one command. It resolves with `StoredDispatch`,
 * or with `ScheduledDispatch` when `options` has `delay`.
 */
export type CommandInvoker<Module> = InvokerOf<Module, StoredDispatch, ScheduledDispatch>;

/**
 * `app.commands` typed from a map of command modules.
 */
export type CommandsFacadeOf<Modules extends Readonly<Record<string, CommandModule>>> = {
  readonly [Name in keyof Modules]: CommandInvoker<Modules[Name]>;
};

/**
 * The function a policy or process handler's `commands.<name>` exposes for one command: as
 * `CommandInvoker`, resolving with the decision instead of what was stored, or with the rejection,
 * typed by the codes the command declares.
 */
export type ReactionCommandInvoker<Module> = InvokerOf<
  Module,
  Exclude<ReactionResultOf<Module>, { readonly scheduled: true }>,
  Extract<ReactionResultOf<Module>, { readonly scheduled: true }>
>;

type ReactionResultOf<Module> = ReactionDispatchResult<RejectionCodeOf<Module>>;

/**
 * The `commands` of policy and process handlers, typed from a map of command modules.
 */
export type ReactionCommandsFacadeOf<Modules extends Readonly<Record<string, CommandModule>>> = {
  readonly [Name in keyof Modules]: ReactionCommandInvoker<Modules[Name]>;
};

type CommandModulesOf<Aggregate extends AggregateEntry> = {
  readonly [Name in keyof Aggregate["commands"]]: Aggregate["commands"][Name]["module"];
};

/**
 * `app.commands`: every command of every aggregate, typed from the registry.
 */
export type CommandsFacade<R extends Registry> = Simplify<
  UnionToIntersection<
    {
      [Name in keyof R["aggregates"]]: CommandsFacadeOf<CommandModulesOf<R["aggregates"][Name]>>;
    }[keyof R["aggregates"]]
  >
>;

/**
 * The function `app.queries.<name>` exposes for one query.
 */
export type QueryInvoker<Module> =
  HasPayload<Module> extends true
    ? (payload: PayloadInputOf<Module>, options?: QueryOptions) => Promise<QueryResultOf<Module>>
    : "payload" extends keyof Module
      ? (payload?: unknown, options?: QueryOptions) => Promise<QueryResultOf<Module>>
      : (payload?: undefined, options?: QueryOptions) => Promise<QueryResultOf<Module>>;

/**
 * `app.queries` typed from a map of query modules.
 */
export type QueriesFacadeOf<Modules extends Readonly<Record<string, QueryModule>>> = {
  readonly [Name in keyof Modules]: QueryInvoker<Modules[Name]>;
};

/**
 * `app.queries`: every query of every read model, typed from the registry.
 */
export type QueriesFacade<R extends Registry> = Simplify<
  UnionToIntersection<
    {
      [Name in keyof R["readModels"]]: QueriesFacadeOf<R["readModels"][Name]["queries"]>;
    }[keyof R["readModels"]]
  >
>;
