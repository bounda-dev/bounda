import { ConfigurationError } from "../../contracts/errors.ts";
import type { DeclaredLineage, LineageConflict } from "../shared/stored-lineages.ts";
import type { AggregatesRuntime } from "./runtime.ts";

// What the names of a command's lineage are recorded as.
export const COMMAND_LINEAGE = "command";

// The scope of every command's lineage: `app.commands` is one namespace across the app, so a
// command moved to another aggregate keeps its lineage.
const COMMAND_SCOPE = "";

export interface DeclaredCommandsOfFunction {
  (aggregates: Pick<AggregatesRuntime, "commandsByType">): readonly DeclaredLineage[];
}

// Each command's lineage, its own name first, then its former names in the order `formerly` lists
// them.
export const declaredCommandsOf: DeclaredCommandsOfFunction = ({ commandsByType }) =>
  Object.values(commandsByType).map(({ command }) => ({
    kind: COMMAND_LINEAGE,
    scope: COMMAND_SCOPE,
    names: [
      { name: command.type, role: "current" },
      ...command.formerly.map((name) => ({ name, role: "former" as const })),
    ],
  }));

const listed = (names: readonly string[]): string => {
  const quoted = names.map((name) => `"${name}"`);
  const last = quoted.pop();
  return quoted.length === 0 ? (last ?? "") : `${quoted.join(", ")} and ${last}`;
};

const ROLL_FORWARD = "deploy the newer code: roll forward, never back";

export interface CommandProblemOfFunction {
  (conflict: LineageConflict): string;
}

// A command is never retired nor merged, so a conflict over either means a newer Bounda recorded it.
export const commandProblemOf: CommandProblemOfFunction = (conflict) => {
  const at = conflict.head;
  switch (conflict.conflict) {
    case "split":
      return `${conflict.heads.join(", ")}: the store holds ${listed(conflict.names)} as names of one command, so two commands cannot take them: keep each in the formerly of one command, and give a new command a name the store never held; if this code is older than a rename of them, ${ROLL_FORWARD}`;
    case "joined":
      return `${at}: the store holds ${listed(conflict.names)} as names of different commands: list in formerly only the names the command had itself`;
    case "headless":
      return `${at}: it takes ${listed(conflict.names)}, which the store holds as ${conflict.names.length === 1 ? "a name" : "names"} of the command ${listed(conflict.missing)}, which this code does not declare: if ${at} is that command renamed back, list ${listed(conflict.missing)} in its formerly; if it is a new command, give it a name the store never held; if this code is older than the rename, ${ROLL_FORWARD}`;
    case "unretired":
    case "remerged":
      return `${at}: the store holds "${conflict.name}" as ${conflict.conflict === "unretired" ? "retired" : "merged"}, which only a newer Bounda records of a command: ${ROLL_FORWARD}`;
  }
};

export interface CheckStoredCommandsArgs {
  /**
   * What the store's record of each command's lineage refuses, as `storedLineageOf` lists it.
   */
  readonly commandProblems: readonly string[];
}

export interface CheckStoredCommandsFunction {
  (args: CheckStoredCommandsArgs): void;
}

/**
 * Refuses, with a `ConfigurationError` naming each, code whose commands' names the store recorded
 * otherwise: a name of one command's lineage that two commands take, one command that takes names
 * of two, or one that takes names of a command whose current name it does not declare. A name the
 * store recorded that no command declares any more refuses nothing: a command may be removed.
 */
export const checkStoredCommands: CheckStoredCommandsFunction = ({ commandProblems }) => {
  if (commandProblems.length > 0) {
    throw new ConfigurationError(
      `The store holds names of commands this code does not account for:\n${commandProblems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
};
