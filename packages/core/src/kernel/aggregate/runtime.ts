import type { z } from "zod";
import type { NewEvent, StoredEvent } from "../../contracts/event.ts";
import type { EventLineage } from "../../modules/lineage.ts";
import type { CommandUpcast, Upcast } from "../../modules/upcast.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import type { StoredMarks } from "../personal-data/stored-marks.ts";

// The schema history of what an event carries: its payload, or a process's state.
export interface SchemaHistory {
  /**
   * Oldest first; empty for one that never changed.
   */
  readonly upcasts: readonly Upcast<never, unknown>[];
  /**
   * `upcasts.length + 1`: what new events are written with.
   */
  readonly schemaVersion: number;
}

// What this code reads an event's payload, or a process's state, in.
export interface ShapeRuntime extends SchemaHistory {
  readonly schema: z.ZodType | null;
  /**
   * `null` for one without personal marks.
   */
  readonly personal: PersonalMarks | null;
}

export interface EventRuntime extends ShapeRuntime {
  readonly key: string;
  readonly type: string;
  readonly begin: ((args: { readonly event: StoredEvent }) => unknown) | null;
  readonly evolve:
    | ((args: { readonly state: object; readonly event: StoredEvent }) => unknown)
    | null;
}

export interface CommandRuntime {
  readonly key: string;
  readonly type: string;
  readonly schema: z.ZodType | null;
  readonly handler: (args: Record<string, unknown>) => unknown;
  readonly rejections:
    | ((args: Record<string, unknown>) => Readonly<Record<string, string | undefined>>)
    | null;
  /**
   * `null` for a command without personal marks.
   */
  readonly personal: PersonalMarks | null;
  /**
   * The command's schema history, oldest first; empty for a command whose payload never changed.
   */
  readonly upcasts: readonly CommandUpcast<never, unknown>[];
  /**
   * `upcasts.length + 1`: what the command is scheduled with.
   */
  readonly schemaVersion: number;
  /**
   * The names it was stored under before, oldest first, as its upcast module's `formerly` lists
   * them.
   */
  readonly formerly: readonly string[];
  // What keys the command across renames, so what is keyed by it survives them: the identity the
  // store recorded for its lineage, as `storedLineageOf` gives it, and until one is recorded the
  // first of its `formerly`, or its current name when it has none.
  readonly identity: string;
}

/**
 * A command with the aggregate it belongs to.
 */
export interface CommandOf {
  readonly aggregate: AggregateRuntime;
  readonly command: CommandRuntime;
}

/**
 * The snapshot settings of an aggregate that takes them, with the fingerprint its snapshots are
 * valid for: the registry's state fingerprint and the configured version.
 */
export interface AggregateSnapshotRuntime {
  readonly every: number;
  readonly verify: number;
  readonly fingerprint: string;
}

/**
 * What names an aggregate of the app, current or retired, and what its streams are stored under.
 */
export interface AggregateLineage {
  readonly name: string;
  /**
   * What the aggregate's streams, snapshots, catalogue and marks are stored under across renames:
   * the identity the store recorded for its lineage; until one is recorded, the name of it the
   * store holds streams under, else the first of `formerly`, or `name`. Nothing above the storage
   * sees it: what reads hands out `name`.
   */
  readonly identity: string;
  // The names it had before, oldest first.
  readonly formerly: readonly string[];
}

export interface AggregateRuntime extends AggregateLineage {
  readonly aggregateIdField: string;
  readonly initialState: object;
  readonly opensWithBegin: boolean;
  readonly snapshot: AggregateSnapshotRuntime | null;
  /**
   * The chosen implementation of every port, spread into the arguments of every handler of the
   * aggregate: its commands, policies and processes.
   */
  readonly ports: Readonly<Record<string, unknown>>;
  /**
   * Keyed by module key, `orderPlaced`; `eventsByType` by event type, `OrderPlaced`.
   */
  readonly events: Readonly<Record<string, EventRuntime>>;
  readonly eventsByType: Readonly<Record<string, EventRuntime>>;
  /**
   * The event types the aggregate retired, `OrderNoteAdded`: read as stored, never folded.
   */
  readonly retired: ReadonlySet<string>;
  // The keys of the processes the aggregate retired, with every key each had: the state their
  // lifecycle events carry is marked by the sets the store recorded for it, as a retired type is.
  readonly retiredProcesses: ReadonlySet<string>;
  // Every type the aggregate's events may be stored under, current, retired, former and merged, by
  // name: what an event stored under it is read as now. `eventsByType` and `retired` hold only
  // current names, for what writes.
  readonly lineage: ReadonlyMap<string, EventLineage>;
  readonly eventBuilders: Readonly<Record<string, (payload?: unknown) => NewEvent>>;
  readonly commands: Readonly<Record<string, CommandRuntime>>;
  // By every key of its process's lineage, its current one first, each process's state as the
  // lifecycle events that carry it are written and read in: here, since what reads the store knows
  // only the aggregates; `everyProcessState` gives each once. Its schema takes `null` for a personal
  // field, as a forgetting leaves it.
  readonly processStates: Readonly<Record<string, ShapeRuntime>>;
}

/**
 * Compiled aggregates keyed by name, with a lookup of commands by type name.
 */
export interface AggregatesRuntime {
  // By every name of its lineage, its current one first, its former ones and its identity, so a
  // name copied before a rename finds it too: `everyAggregate` gives each once.
  readonly byName: Readonly<Record<string, AggregateRuntime>>;
  // The aggregates the app retired: their streams stay stored under their identity, read as stored.
  readonly retiredAggregates: readonly AggregateLineage[];
  readonly commandsByType: Readonly<Record<string, CommandOf>>;
  // Every type a command may be stored under, current and former, by name: what one scheduled
  // under it runs as now. `commandsByType` holds only current names, for what dispatches.
  readonly commandLineage: ReadonlyMap<string, CommandOf>;
  /**
   * The marks the store recorded for event types, read at the start: none until the store is open.
   * What a retired type marks, which no schema says any more.
   */
  readonly storedMarks: StoredMarks;
  /**
   * What the store keeps a stream under, named by any name of its aggregate's or process's lineage,
   * as `withLineage` keeps it: what a sealed value of its events is bound to, which a rename leaves.
   */
  readonly storedStream: (aggregateType: string) => string;
  /**
   * The categories of personal data `bounda.personal-data.ts` declares or retired, and the default
   * one: those a set of marks recorded for a retired type may seal its values under.
   */
  readonly categories: ReadonlySet<string>;
}
