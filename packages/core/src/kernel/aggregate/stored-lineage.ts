import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  EventStore,
  LineageName,
  StoredEventType,
} from "../../adapter/storage/event-store.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { ProcessLineages } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import {
  type DeclaredLineage,
  type DeclaredName,
  type ForkedLineage,
  type HeldName,
  type LineageConflict,
  resolveLineages,
} from "../shared/stored-lineages.ts";
import { byEveryName, everyAggregate, indexCommands } from "./build-aggregates.ts";
import { COMMAND_LINEAGE, commandProblemOf, declaredCommandsOf } from "./command-lineage.ts";
import type { AggregateRuntime, AggregatesRuntime } from "./runtime.ts";

// What the names of an event type's lineage are recorded as, scoped by their aggregate's identity.
export const EVENT_LINEAGE = "event";

// What the names of an aggregate's lineage are recorded as, under no scope.
export const AGGREGATE_LINEAGE = "aggregate";

// What the keys of a process's lineage are recorded as, scoped by its aggregate's identity.
export const PROCESS_LINEAGE = "process";

// Each event's lineage, current or retired, its own name first, then its former names in the order
// `formerly` lists them, then those `merged` lists.
const declaredOf = (aggregate: AggregateRuntime, scope: string): readonly DeclaredLineage[] => {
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
      scope,
      names: [
        { name: type, role: of.retired ? "retired" : "current" },
        ...(others.get(type) ?? []),
      ],
    }));
};

// An aggregate's or a process's lineage: its name, then those it had, oldest first.
const streamDeclared = (
  kind: string,
  scope: string,
  name: string,
  formerly: readonly string[],
  retired: boolean,
): DeclaredLineage => ({
  kind,
  scope,
  names: [
    { name, role: retired ? "retired" : "current" },
    ...formerly.map((former) => ({ name: former, role: "former" as const })),
  ],
});

// The names the store keeps streams under: an aggregate's, its own streams' and its processes',
// and a process's key, scoped by that name of its aggregate.
const heldOf = (types: readonly StoredEventType[]): readonly HeldName[] =>
  types.flatMap(({ aggregateType }) => {
    const process = processOfStream(aggregateType);
    if (process === null) return [{ kind: AGGREGATE_LINEAGE, scope: "", name: aggregateType }];
    const dot = process.indexOf(".");
    const aggregate = process.slice(0, dot);
    return [
      { kind: AGGREGATE_LINEAGE, scope: "", name: aggregate },
      { kind: PROCESS_LINEAGE, scope: aggregate, name: process.slice(dot + 1) },
    ];
  });

const listed = (names: readonly string[]): string => {
  const quoted = names.map((name) => `"${name}"`);
  const last = quoted.pop();
  return quoted.length === 0 ? (last ?? "") : `${quoted.join(", ")} and ${last}`;
};

// What the store holds names as, of the event `of`.
const heldAs = (names: readonly string[], of: readonly string[]): string =>
  `${listed(names)}, which the store holds as ${names.length === 1 ? "a name" : "names"} of the event ${listed(of)}`;

const ROLL_FORWARD = "deploy the newer code: roll forward, never back";

// Where a stream lineage is declared and what it is, for the messages that name them.
const OWNERS: Readonly<Record<string, { readonly noun: string; readonly file: string }>> = {
  [AGGREGATE_LINEAGE]: { noun: "aggregate", file: "state.ts" },
  [PROCESS_LINEAGE]: { noun: "process", file: "index.ts" },
};

const wordsOf = (kind: string) => {
  const { noun, file } = OWNERS[kind] ?? { noun: kind, file: "module" };
  return { noun, file, plural: noun === "process" ? "processes" : `${noun}s` };
};

const streamProblemOf = (conflict: LineageConflict, at: string): string => {
  const { noun, file, plural } = wordsOf(conflict.kind);
  const held = (names: readonly string[], of: readonly string[]): string =>
    `${listed(names)}, which the store holds as ${names.length === 1 ? "a name" : "names"} of the ${noun} ${listed(of)}`;
  switch (conflict.conflict) {
    case "split":
      return `${conflict.heads.join(", ")}: the store holds ${listed(conflict.names)} as names of one ${noun}, so two ${plural} cannot take them: keep each in the formerly of one ${noun}'s ${file}, and give a new ${noun} a name the store never held; if this code is older than a rename of them, ${ROLL_FORWARD}`;
    case "joined":
      return `${at}: the store holds ${listed(conflict.names)} as names of different ${plural}: list in formerly only the names it had itself`;
    case "headless":
      return `${at}: it takes ${held(conflict.names, conflict.missing)}, which this code does not declare: if ${conflict.head} is that ${noun} renamed back, list ${listed(conflict.missing)} in the formerly of its ${file}; if it is a new ${noun}, give it a name the store never held; if this code is older than the rename, ${ROLL_FORWARD}`;
    case "unretired":
      return `${at}: "${conflict.name}" was retired, so no ${noun} takes its name again: give the ${noun} another, with "${conflict.name}" in the formerly of its ${file} if it reads the streams retired under it`;
    case "remerged":
      return `${at}: the store holds "${conflict.name}" as merged, which no ${noun} is`;
  }
};

const forkedProblemOf = ({ kind, names }: ForkedLineage, at: string): string => {
  const { noun, file, plural } = wordsOf(kind);
  return `${at}: the store holds streams under ${listed(names)}, and has recorded no name of this ${noun}: they are the streams of different ${plural}, not of one renamed. Take out of formerly each name whose streams it does not read, and retire that ${noun}: a folder of its name holding only its ${file}, exporting \`export const retired = true\``;
};

// `qualified` names a head of the conflict's kind and scope as the app does.
const problemOf = (conflict: LineageConflict, qualified: (head: string) => string): string => {
  const named =
    conflict.conflict === "split"
      ? { ...conflict, heads: conflict.heads.map(qualified) }
      : conflict;
  const at = qualified(conflict.head);
  return conflict.kind === EVENT_LINEAGE ? eventProblemOf(named, at) : streamProblemOf(named, at);
};

const eventProblemOf = (conflict: LineageConflict, at: string): string => {
  switch (conflict.conflict) {
    case "split":
      return `${conflict.heads.join(", ")}: the store holds ${listed(conflict.names)} as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, ${ROLL_FORWARD}`;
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
  readonly processes: ProcessLineages;
  // Every lineage name the store recorded, of every kind.
  readonly names: readonly LineageName[];
  // The store's catalogue as it keeps it, under no lineage: what tells the names its streams are
  // kept under.
  readonly types: readonly StoredEventType[];
}

export interface StoredLineage {
  /**
   * With the identity the store recorded for each aggregate's lineage, for each of its events',
   * which every stream, mark and walk of them is keyed by, and for each command's.
   */
  readonly aggregates: AggregatesRuntime;
  /**
   * The identity of each process, current or retired, by name, as `ProcessLineage.identity` is.
   */
  readonly processes: ReadonlyMap<string, string>;
  /**
   * What of the lineages of the aggregates, their processes and their events refuses the start, as
   * `checkStoredTypes` lists it.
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

const byKindScopeName = (a: LineageName, b: LineageName): number =>
  codePointOrder(a.kind, b.kind) ||
  codePointOrder(a.scope, b.scope) ||
  codePointOrder(a.name, b.name);

/**
 * The lineages of the aggregates, of their processes, of their events and of their commands against
 * those the store recorded: the identity each keeps across renames, retirements and merges, what of
 * them the store refuses, and what to record. A process's and an event's are scoped by their
 * aggregate's identity, so renaming the aggregate moves none of them; a command's by none, as
 * `app.commands` is one namespace. An aggregate or a process none of whose names the store recorded
 * is read where the store holds its streams, and refused when that is under two of its names.
 */
export const storedLineageOf: StoredLineageOfFunction = ({
  aggregates,
  processes,
  names,
  types,
}) => {
  const held = heldOf(types);
  const every = everyAggregate(aggregates);
  const owners = [
    ...every.map((aggregate) => ({ aggregate, retired: false })),
    ...aggregates.retiredAggregates.map((aggregate) => ({ aggregate, retired: true })),
  ];
  const commands = declaredCommandsOf(aggregates);
  const ofUnscoped = resolveLineages({
    declared: [
      ...owners.map(({ aggregate, retired }) =>
        streamDeclared(AGGREGATE_LINEAGE, "", aggregate.name, aggregate.formerly, retired),
      ),
      ...commands,
    ],
    stored: names,
    held,
  });
  const commandIdentityOf = new Map(
    commands.map((lineage, index) => [
      lineage.names[0]?.name,
      ofUnscoped.identities[owners.length + index],
    ]),
  );
  const identityOf = new Map(
    owners.map(({ aggregate }, index) => [
      aggregate.name,
      ofUnscoped.identities[index] ?? aggregate.identity,
    ]),
  );
  const scope = (aggregate: string): string => identityOf.get(aggregate) ?? aggregate;
  const steps = [
    ...processes.all.map((process) => ({ process, retired: false })),
    ...processes.retired.map((process) => ({ process, retired: true })),
  ];
  const events = every.flatMap((aggregate) =>
    declaredOf(aggregate, scope(aggregate.name)).map((lineage) => ({
      aggregate: aggregate.name,
      lineage,
    })),
  );
  const ofScoped = resolveLineages({
    declared: [
      ...steps.map(({ process, retired }) =>
        streamDeclared(
          PROCESS_LINEAGE,
          scope(process.aggregate),
          process.key,
          process.formerly,
          retired,
        ),
      ),
      ...events.map(({ lineage }) => lineage),
    ],
    stored: names,
    held,
  });
  const eventIdentityOf = new Map(
    events.map(({ aggregate, lineage }, index) => [
      JSON.stringify([aggregate, lineage.names[0]?.name]),
      ofScoped.identities[steps.length + index],
    ]),
  );
  // The aggregate of each process and event by kind, scope and head: a scope names no aggregate
  // when two take the names of one, a split this start refuses too.
  const ownerOf = new Map<string, string>([
    ...steps.map(({ process }): [string, string] => [
      JSON.stringify([PROCESS_LINEAGE, scope(process.aggregate), process.key]),
      process.aggregate,
    ]),
    ...events.map(({ aggregate, lineage }): [string, string] => [
      JSON.stringify([EVENT_LINEAGE, lineage.scope, lineage.names[0]?.name]),
      aggregate,
    ]),
  ]);
  // A head of the kind and scope, named as the app names it.
  const qualified =
    (kind: string, scope: string) =>
    (head: string): string =>
      kind === AGGREGATE_LINEAGE
        ? head
        : `${ownerOf.get(JSON.stringify([kind, scope, head])) ?? scope}.${head}`;
  const problems = [
    ...[
      ...ofUnscoped.conflicts.filter(({ kind }) => kind === AGGREGATE_LINEAGE),
      ...ofScoped.conflicts,
    ].map((conflict) => problemOf(conflict, qualified(conflict.kind, conflict.scope))),
    ...[...ofUnscoped.forked, ...ofScoped.forked].map((forked) =>
      forkedProblemOf(forked, qualified(forked.kind, forked.scope)(forked.head)),
    ),
  ].sort(codePointOrder);
  const commandProblems = ofUnscoped.conflicts
    .filter(({ kind }) => kind === COMMAND_LINEAGE)
    .map(commandProblemOf)
    .sort(codePointOrder);
  const changes = [...ofUnscoped.changes, ...ofScoped.changes].sort(byKindScopeName);
  const all = every.map((aggregate) => {
    const identity = scope(aggregate.name);
    const lineage = [...aggregate.lineage].map(([name, of]) => {
      const recorded = eventIdentityOf.get(JSON.stringify([aggregate.name, of.type]));
      const same = recorded === undefined || recorded === of.identity;
      return [name, same ? of : { ...of, identity: recorded }] as const;
    });
    const commandsOf = Object.entries(aggregate.commands).map(([key, command]) => {
      const recorded = commandIdentityOf.get(command.type);
      const same = recorded === undefined || recorded === command.identity;
      return [key, same ? command : { ...command, identity: recorded }] as const;
    });
    const same =
      identity === aggregate.identity &&
      lineage.every(([name, of]) => aggregate.lineage.get(name) === of) &&
      commandsOf.every(([key, command]) => aggregate.commands[key] === command);
    return same
      ? aggregate
      : {
          ...aggregate,
          identity,
          lineage: new Map(lineage),
          commands: Object.fromEntries(commandsOf),
        };
  });
  const processIdentities = new Map(
    steps.map(({ process }, index) => [
      process.name,
      `${scope(process.aggregate)}.${ofScoped.identities[index] ?? process.key}`,
    ]),
  );
  const unchanged =
    all.every((aggregate, index) => aggregate === every[index]) &&
    aggregates.retiredAggregates.every(({ name, identity }) => scope(name) === identity);
  if (unchanged) {
    return { aggregates, processes: processIdentities, problems, commandProblems, changes };
  }
  return {
    aggregates: {
      ...aggregates,
      byName: byEveryName(all),
      retiredAggregates: aggregates.retiredAggregates.map((aggregate) => ({
        ...aggregate,
        identity: scope(aggregate.name),
      })),
      ...indexCommands(all),
    },
    processes: processIdentities,
    problems,
    commandProblems,
    changes,
  };
};

export interface RecordLineagesArgs {
  // As the store keeps it, under no lineage.
  readonly eventStore: Pick<EventStore, "lineageNames" | "recordLineage" | "types">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessLineages;
  readonly logger: Logger;
}

export interface RecordLineagesFunction {
  (args: RecordLineagesArgs): Promise<void>;
}

// What a start records of the lineages of its aggregates, processes, events and commands, from the
// store read again: another start may have recorded since this one read it, a frozen tenant's long
// before the thaw, and what refuses this code stays as recorded, or a new one could take a name a
// retirement or a rename left.
export const recordLineages: RecordLineagesFunction = async ({
  eventStore,
  aggregates,
  processes,
  logger,
}) => {
  const now = storedLineageOf({
    aggregates,
    processes,
    names: await eventStore.lineageNames(),
    types: await eventStore.types(),
  });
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
