import { codePointOrder } from "../../adapter/sql/order.ts";
import type { EventStore, LineageName } from "../../adapter/storage/event-store.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  type DeclaredLineage,
  type DeclaredName,
  type LineageConflict,
  resolveLineages,
} from "../shared/stored-lineages.ts";
import { indexCommands } from "./build-aggregates.ts";
import { COMMAND_LINEAGE, commandProblemOf, declaredCommandsOf } from "./command-lineage.ts";
import type { AggregateRuntime, AggregatesRuntime } from "./runtime.ts";

// What the names of an event type's lineage are recorded as, scoped by their aggregate.
export const EVENT_LINEAGE = "event";

// Each event's lineage, current or retired, its own name first, then its former names in the order
// `formerly` lists them, then those `merged` lists.
const declaredOf = (aggregate: AggregateRuntime): readonly DeclaredLineage[] => {
  const others = new Map<string, DeclaredName[]>();
  for (const [name, of] of aggregate.lineage) {
    if (name === of.type) continue;
    others.set(of.type, [
      ...(others.get(of.type) ?? []),
      { name, role: of.merged ? "merged" : "former" },
    ]);
  }
  return [...aggregate.lineage]
    .filter(([name, of]) => name === of.type)
    .map(([type, of]) => ({
      kind: EVENT_LINEAGE,
      scope: aggregate.name,
      names: [
        { name: type, role: of.retired ? "retired" : "current" },
        ...(others.get(type) ?? []),
      ],
    }));
};

const listed = (names: readonly string[]): string => {
  const quoted = names.map((name) => `"${name}"`);
  const last = quoted.pop();
  return quoted.length === 0 ? (last ?? "") : `${quoted.join(", ")} and ${last}`;
};

// What the store holds names as, of the event `of`.
const heldAs = (names: readonly string[], of: readonly string[]): string =>
  `${listed(names)}, which the store holds as ${names.length === 1 ? "a name" : "names"} of the event ${listed(of)}`;

const ROLL_FORWARD = "deploy the newer code: roll forward, never back";

const problemOf = (conflict: LineageConflict): string => {
  const at = `${conflict.scope}.${conflict.head}`;
  switch (conflict.conflict) {
    case "split":
      return `${conflict.heads.map((head) => `${conflict.scope}.${head}`).join(", ")}: the store holds ${listed(conflict.names)} as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, ${ROLL_FORWARD}`;
    case "joined":
      return `${at}: the store holds ${listed(conflict.names)} as names of different events: list in merged the names of an event it takes in, and in formerly only those it had itself`;
    case "headless":
      return conflict.absorbed
        ? `${at}: merged takes in ${heldAs(conflict.names, conflict.missing)}: list ${listed(conflict.missing)} in merged too, since a merge takes in a whole event`
        : `${at}: it takes ${heldAs(conflict.names, conflict.missing)}, which this code does not declare: if ${conflict.head} is that event renamed back, list ${listed(conflict.missing)} in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, ${ROLL_FORWARD}`;
    case "unretired":
      return `${at}: "${conflict.name}" was retired, so no event takes its name again: give the event another, with "${conflict.name}" in its formerly if it reads the events retired under it`;
    case "remerged":
      return conflict.stored === "merged"
        ? `${at}: the store holds "${conflict.name}" as merged into "${conflict.into}", so it stays in merged: list it there, never in formerly nor as an event's name`
        : `${at}: the store holds "${conflict.name}" as a name of this event itself, not of one merged into it: list it in formerly, not in merged`;
  }
};

export interface StoredLineageOfArgs {
  readonly aggregates: AggregatesRuntime;
  // Every lineage name the store recorded, of every kind.
  readonly names: readonly LineageName[];
}

export interface StoredLineage {
  /**
   * With the identity the store recorded for each event's lineage, which every mark and walk of it
   * is keyed by, and for each command's.
   */
  readonly aggregates: AggregatesRuntime;
  /**
   * What of the events' lineages refuses the start, as `checkStoredTypes` lists it.
   */
  readonly problems: readonly string[];
  /**
   * What of the commands' lineages refuses the start, as `checkStoredCommands` lists it.
   */
  readonly commandProblems: readonly string[];
  /**
   * What a start that passes records: none when the store holds the lineages as declared.
   */
  readonly changes: readonly LineageName[];
}

export interface StoredLineageOfFunction {
  (args: StoredLineageOfArgs): StoredLineage;
}

/**
 * The lineages of the aggregates' events and commands against those the store recorded: the
 * identity each keeps across renames, retirements and merges, what of them the store refuses, and
 * what to record. The aggregates as given when no identity differs, as on a store that recorded
 * none.
 */
export const storedLineageOf: StoredLineageOfFunction = ({ aggregates, names }) => {
  const declared = Object.values(aggregates.byName).flatMap((aggregate) =>
    declaredOf(aggregate).map((lineage) => ({ aggregate: aggregate.name, lineage })),
  );
  const commands = declaredCommandsOf(aggregates);
  const { identities, conflicts, changes } = resolveLineages({
    declared: [...declared.map(({ lineage }) => lineage), ...commands],
    stored: names,
  });
  const identityOf = new Map(
    declared.map(({ aggregate, lineage }, index) => [
      JSON.stringify([aggregate, lineage.names[0]?.name]),
      identities[index],
    ]),
  );
  const commandIdentityOf = new Map(
    commands.map((lineage, index) => [lineage.names[0]?.name, identities[declared.length + index]]),
  );
  const problemsOf = (kind: string, of: (conflict: LineageConflict) => string) =>
    conflicts
      .filter((conflict) => conflict.kind === kind)
      .map(of)
      .sort(codePointOrder);
  const problems = problemsOf(EVENT_LINEAGE, problemOf);
  const commandProblems = problemsOf(COMMAND_LINEAGE, commandProblemOf);
  const changed =
    Object.values(aggregates.byName).some((aggregate) =>
      [...aggregate.lineage.values()].some(
        (of) => identityOf.get(JSON.stringify([aggregate.name, of.type])) !== of.identity,
      ),
    ) ||
    Object.values(aggregates.commandsByType).some(
      ({ command }) => commandIdentityOf.get(command.type) !== command.identity,
    );
  if (!changed) return { aggregates, problems, commandProblems, changes };
  const byName = Object.fromEntries(
    Object.values(aggregates.byName).map((aggregate) => [
      aggregate.name,
      {
        ...aggregate,
        lineage: new Map(
          [...aggregate.lineage].map(([name, of]) => [
            name,
            {
              ...of,
              identity: identityOf.get(JSON.stringify([aggregate.name, of.type])) ?? of.identity,
            },
          ]),
        ),
        commands: Object.fromEntries(
          Object.entries(aggregate.commands).map(([key, command]) => [
            key,
            { ...command, identity: commandIdentityOf.get(command.type) ?? command.identity },
          ]),
        ),
      },
    ]),
  );
  return {
    aggregates: { ...aggregates, byName, ...indexCommands(byName) },
    problems,
    commandProblems,
    changes,
  };
};

export interface RecordLineagesArgs {
  readonly eventStore: Pick<EventStore, "lineageNames" | "recordLineage">;
  readonly aggregates: AggregatesRuntime;
  readonly logger: Logger;
}

export interface RecordLineagesFunction {
  (args: RecordLineagesArgs): Promise<void>;
}

// What a start records of its events' and commands' lineages, from the store read again: another
// start may have recorded since this one read it, a frozen tenant's long before the thaw, and what
// refuses this code stays as recorded, or a new event or command could take a name a retirement
// or a rename left.
export const recordLineages: RecordLineagesFunction = async ({
  eventStore,
  aggregates,
  logger,
}) => {
  const now = storedLineageOf({ aggregates, names: await eventStore.lineageNames() });
  const problems = [...now.problems, ...now.commandProblems];
  if (problems.length > 0) {
    logger.warn(
      "the lineages recorded since this instance started refuse its code, which records none of its own: deploy the newer code",
      { problems },
    );
    return;
  }
  if (now.changes.length > 0) await eventStore.recordLineage({ names: now.changes });
};
