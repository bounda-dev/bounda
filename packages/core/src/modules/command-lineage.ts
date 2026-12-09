import { capitalize } from "./naming.ts";

// The shape of a command's type, which its file name gives: `place-order.ts` is `PlaceOrder`.
const COMMAND_TYPE = /^[A-Z][A-Za-z0-9]*$/;

export interface IsCommandTypeFunction {
  (name: string): boolean;
}

// Whether a name is one a command of an app can take, which none of the runtime's own does.
export const isCommandType: IsCommandTypeFunction = (name) => COMMAND_TYPE.test(name);

/**
 * A command of the app, as `commandLineageProblems` reads it.
 */
export interface DeclaredCommand {
  readonly aggregate: string;
  readonly key: string;
  /**
   * What its `commands/<command>.upcast.ts` exports as `formerly`; undefined when it exports none,
   * or the command has no upcast module.
   */
  readonly formerly: unknown;
}

/**
 * A problem with what a command's upcast module exports as `formerly`.
 */
export interface CommandLineageProblem {
  readonly aggregate: string;
  /**
   * The key of the command whose upcast module it is.
   */
  readonly key: string;
  readonly message: string;
}

export interface CommandLineageProblemsArgs {
  /**
   * Every command of the app, those without an upcast module included.
   */
  readonly commands: readonly DeclaredCommand[];
}

export interface CommandLineageProblemsFunction {
  (args: CommandLineageProblemsArgs): readonly CommandLineageProblem[];
}

/**
 * What is wrong with the names the app's commands declare in `formerly`: each must be the name of a
 * command type, listed once, and no command's current name nor a name another command claims,
 * across the whole app, since `app.commands` is one namespace and each name a command was stored
 * under must run as one command. Boot and `bounda generate` both report these, in the same words.
 */
export const commandLineageProblems: CommandLineageProblemsFunction = ({ commands }) => {
  const current = new Map<string, string>();
  for (const { aggregate, key } of commands) {
    if (!current.has(capitalize(key))) current.set(capitalize(key), aggregate);
  }
  // By name, the key of the command that claimed it first.
  const claimed = new Map<string, string>();
  const problems: CommandLineageProblem[] = [];
  for (const { aggregate, key, formerly } of commands) {
    if (formerly === undefined) continue;
    const problem = (message: string) => problems.push({ aggregate, key, message });
    if (!Array.isArray(formerly) || formerly.length === 0) {
      problem(
        'export "formerly" must be a non-empty array of the command types it was stored under, oldest first',
      );
      continue;
    }
    const seen = new Set<string>();
    for (const name of formerly as readonly unknown[]) {
      if (typeof name !== "string" || !isCommandType(name)) {
        problem(
          `formerly names ${JSON.stringify(name)}, which is no command type such as "PlaceOrder"`,
        );
        continue;
      }
      if (seen.has(name)) {
        problem(`formerly names "${name}" twice`);
        continue;
      }
      seen.add(name);
      const owner = current.get(name);
      const other = claimed.get(name);
      if (owner !== undefined) {
        problem(
          `formerly names "${name}", which is a command of the aggregate "${owner}" now; a name is current or former`,
        );
      } else if (other !== undefined) {
        problem(
          `formerly names "${name}", which ${capitalize(other)} names too; a stored command runs as one command`,
        );
      } else {
        claimed.set(name, key);
      }
    }
  }
  return problems;
};

/**
 * The exports an event's upcast module may have, or an event module, that a command's upcast
 * module may not.
 */
export type RefusedCommandExport = "merged" | "retired";

export interface RefusedCommandExportProblemFunction {
  (exported: RefusedCommandExport): string;
}

/**
 * Why a `commands/<command>.upcast.ts` module may not export `merged` or `retired`: commands are
 * renamed and change shape, but are never merged or retired. Boot and `bounda generate` both
 * report it, in the same words.
 */
export const refusedCommandExportProblem: RefusedCommandExportProblemFunction = (exported) =>
  `exports "${exported}", but ${exported === "merged" ? "commands are not merged" : "commands are not retired, only removed with their module"}: a command's upcast module exports "upcasts", "formerly" or both`;
