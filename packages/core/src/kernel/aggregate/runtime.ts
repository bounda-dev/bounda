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

export interface AggregateRuntime {
  readonly name: string;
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
  // Every type the aggregate's events may be stored under, current, retired, former and merged, by
  // name: what an event stored under it is read as now. `eventsByType` and `retired` hold only
  // current names, for what writes.
  readonly lineage: ReadonlyMap<string, EventLineage>;
  readonly eventBuilders: Readonly<Record<string, (payload?: unknown) => NewEvent>>;
  readonly commands: Readonly<Record<string, CommandRuntime>>;
  // By process key, each process's state as the lifecycle events that carry it are written and read
  // in: here, since what reads the store knows only the aggregates. Its schema takes `null` for a
  // personal field, as a forgetting leaves it.
  readonly processStates: Readonly<Record<string, ShapeRuntime>>;
}

/**
 * Compiled aggregates keyed by name, with a lookup of commands by type name.
 */
export interface AggregatesRuntime {
  readonly byName: Readonly<Record<string, AggregateRuntime>>;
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
   * The categories of personal data `bounda.personal-data.ts` declares or retired, and the default
   * one: those a set of marks recorded for a retired type may seal its values under.
   */
  readonly categories: ReadonlySet<string>;
}
