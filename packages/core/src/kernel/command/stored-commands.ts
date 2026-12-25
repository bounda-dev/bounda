import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore, LineageName } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { CommandAheadError } from "../../contracts/errors.ts";
import { isCommandType } from "../../modules/command-lineage.ts";
import type { CommandUpcastContext } from "../../modules/upcast.ts";
import { COMMAND_LINEAGE } from "../aggregate/command-lineage.ts";
import type { AggregatesRuntime, CommandOf } from "../aggregate/runtime.ts";
import { upcastPayload } from "../aggregate/upcasting.ts";

/**
 * A command as a scheduled entry or the dead letter of one stores it, but its payload.
 */
export interface StoredCommand extends CommandUpcastContext {
  readonly schemaVersion: number;
  /**
   * What it was scheduled under.
   */
  readonly dedupeKey: string;
  /**
   * Whom its payload is sealed for.
   */
  readonly persons: readonly KeyedPerson[];
}

export interface ScheduledCommandOfFunction {
  (entry: ScheduledCommand): StoredCommand;
}

export const scheduledCommandOf: ScheduledCommandOfFunction = (entry) => ({
  type: entry.command.type,
  aggregateId: entry.command.aggregateId,
  timestamp: entry.scheduledAt ?? entry.executeAt,
  schemaVersion: entry.schemaVersion,
  dedupeKey: entry.dedupeKey,
  persons: entry.persons ?? [],
});

export interface LetterCommandOfFunction {
  (letter: StoredDeadLetter): StoredCommand;
}

// A letter filed before Bounda kept when its command was scheduled knows neither that nor when it
// was due: the nearest it keeps is when it was filed, after both.
export const letterCommandOf: LetterCommandOfFunction = (letter) => ({
  type: letter.eventType,
  aggregateId: letter.aggregateId,
  timestamp: letter.scheduledAt ?? letter.firstFailedAt,
  schemaVersion: letter.schemaVersion ?? 1,
  dedupeKey: letter.eventId,
  persons: letter.persons ?? [],
});

export interface StoredCommands {
  /**
   * The command a stored one runs as now, by its name, current or former; `undefined` for a
   * command this code removed, or that it never had. Rejects with `CommandAheadError` for one
   * newer code scheduled: in a schema version past this command's, or under a name this code does
   * not declare that the store recorded for a lineage this code declares, renamed since, or after
   * this instance started.
   */
  of(stored: StoredCommand): Promise<CommandOf | undefined>;
}

export interface CreateStoredCommandsArgs {
  readonly aggregates: Pick<AggregatesRuntime, "commandLineage">;
  // Read again for a name this code does not declare, which may be one recorded since it started.
  readonly eventStore: Pick<EventStore, "lineageNames">;
  // Every lineage name the store recorded when this instance started, of every kind.
  readonly started: readonly LineageName[];
}

export interface CreateStoredCommandsFunction {
  (args: CreateStoredCommandsArgs): StoredCommands;
}

export const createStoredCommands: CreateStoredCommandsFunction = ({
  aggregates,
  eventStore,
  started,
}) => {
  // A name's identity never changes once recorded, so only one recorded since the start is read.
  const startedAs = new Map(
    started
      .filter(({ kind }) => kind === COMMAND_LINEAGE)
      .map(({ name, identity }) => [name, identity]),
  );
  const identities = new Set(
    [...aggregates.commandLineage.values()].map(({ command }) => command.identity),
  );
  return {
    of: async ({ type, schemaVersion }) => {
      const of = aggregates.commandLineage.get(type);
      if (of !== undefined) {
        const known = of.command.schemaVersion;
        if (schemaVersion > known) {
          throw new CommandAheadError({ command: type, schemaVersion, known });
        }
        return of;
      }
      const ahead = () => new CommandAheadError({ command: type, schemaVersion, known: null });
      const identity = startedAs.get(type);
      if (identity !== undefined) {
        if (identities.has(identity)) throw ahead();
        return undefined;
      }
      // The runtime's own commands, `bounda.ProcessDeadline` and the like, are never recorded.
      if (!isCommandType(type)) return undefined;
      const recorded = (await eventStore.lineageNames()).some(
        ({ kind, name }) => kind === COMMAND_LINEAGE && name === type,
      );
      if (recorded) throw ahead();
      return undefined;
    },
  };
};

export interface UpcastCommandArgs {
  readonly of: CommandOf;
  readonly stored: StoredCommand;
  // As stored, its sealed fields opened.
  readonly payload: unknown;
}

export interface UpcastCommandFunction {
  (args: UpcastCommandArgs): unknown;
}

/**
 * The payload of a stored command in the shape its command takes now, through its upcasts from
 * the version it was stored in, each given the stored command as its context.
 */
export const upcastCommand: UpcastCommandFunction = ({ of, stored, payload }) => {
  const { type, aggregateId, timestamp, schemaVersion } = stored;
  return upcastPayload<CommandUpcastContext>(of.command.upcasts, schemaVersion, payload, {
    type,
    aggregateId,
    timestamp,
  });
};
